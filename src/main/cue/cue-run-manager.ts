import {
	isDurableCueEvent,
	authorizePluginCueEvent,
	preparePluginCueEvent,
	finishPluginCueEvent,
} from './triggers/cue-plugin-trigger-source';

/**
 * Cue Run Manager - concurrency control, queue management, and run execution.
 *
 * Manages the lifecycle of Cue run executions:
 * - Concurrency gating (max_concurrent per session, plus an opt-in
 *   max_concurrent_commands lane for `action: command` runs)
 * - Event queuing when at concurrency limit
 * - Queue draining when slots free
 * - Active run tracking and stop controls
 * - Output prompt execution (two-phase runs)
 * - Completion event emission for chain propagation
 */

import * as crypto from 'crypto';
import type { MainLogLevel } from '../../shared/logger-types';
import { humanizeDuration } from '../../shared/duration';
import { errorText } from '../../shared/serializeError';
import type { CueLogPayload, CueQueueDropReason } from '../../shared/cue-log-types';
import type {
	CueAutoRunConfig,
	CueCommand,
	CueEvent,
	CueNotifyConfig,
	CueRunResult,
	CueSettings,
	CueSubscription,
} from './cue-types';
import {
	updateCueEventStatus,
	safeRecordCueEvent,
	safeUpdateCueEventStatus,
	type CueEventCompletionInfo,
} from './cue-db';
import type { AgentWorkItem } from './cue-idle-monitor';
import type {
	CueDispatchPolicyContext,
	CueQueuePersistence,
	PersistableQueueEntry,
} from './cue-queue-persistence';

export type { CueDispatchPolicyContext };
import { resolveSourceOutputMaxChars } from './cue-output-filter';
import { buildCuePersistedOutput, sliceHeadByChars } from './cue-text-utils';
import {
	DEFAULT_CIRCUIT_BREAKER_FAILURES,
	DEFAULT_MAX_CHAIN_RUNS,
	DEFAULT_MAX_RUNS_PER_HOUR,
	extractRunBudgetContribution,
	type CueDailyBudgetLimits,
	type CueRuntimeGuards,
} from './policy/cue-runtime-guards';
import type { CueEscalationGuardKind } from './policy/cue-escalation-gate';
import {
	isUntrustedExternalTrigger,
	type CueBoundaryPresetConfig,
	type CuePermissionMode,
} from '../../shared/cue/policy-contracts';

const DEFAULT_MAX_CHAIN_DEPTH = 10;

const PERMISSION_MODE_RANK: Record<CuePermissionMode, number> = {
	readonly: 0,
	standard: 1,
	full: 2,
};

/**
 * Resolve effective permission_mode for a queued/restored run so a stricter
 * restriction saved after dispatch always applies (never overridden by a looser
 * dispatch-time snapshot), while still preserving a stricter snapshot or
 * cross-project fallback when the live source subscription cannot be loaded.
 */
function resolveEffectivePermissionMode(
	liveSub: CueSubscription | undefined,
	snapshotMode: CuePermissionMode | undefined,
	eventType: string
): CuePermissionMode | undefined {
	if (!liveSub) return snapshotMode;
	const liveMode = liveSub.permission_mode;
	if (liveMode && snapshotMode) {
		return PERMISSION_MODE_RANK[liveMode] <= PERMISSION_MODE_RANK[snapshotMode]
			? liveMode
			: snapshotMode;
	}
	if (liveMode) return liveMode;
	// liveSub exists with no explicit permission_mode: on untrusted external
	// triggers, removing `permission_mode: full` tightens back to the safe
	// default, so never let a stale `'full'` snapshot override it.
	if (snapshotMode === 'full' && isUntrustedExternalTrigger(eventType)) {
		return undefined;
	}
	return snapshotMode;
}
import { captureException } from '../utils/sentry';
import { substituteTemplateVariables, type TemplateContext } from '../../shared/templateVariables';
import { buildCueTemplateContext } from './cue-template-context-builder';
import { runMaestroCliSend } from './cue-cli-executor';
import { buildCallerIdentityEnv } from '../../shared/agentDelegation';
import type { CueTurnSettings } from '../../shared/cue/turn-settings';
import { CUE_DROP_COALESCE_WINDOW_MS, createCueDropCoalescer } from './cue-drop-coalescer';

/** Cap on persisted error_message length - enough to carry an agent error
 *  envelope / stderr tail without bloating the journal DB. */
const MAX_CUE_ERROR_MESSAGE_CHARS = 2000;

/**
 * Map a run result to everything stamped on its `cue_events` row at completion.
 *
 * `errorMessage` is the trimmed/capped stderr, set only for non-completed runs
 * (a success has nothing to explain); `exitCode` is always carried so the
 * activity log can distinguish failure modes - e.g. a maestro-p idle timeout
 * (3) from a first_byte_timeout (5) from a plain non-zero agent exit.
 *
 * `outputExcerpt` / `fullOutput` come from the same derivation the JSONL
 * history writer uses, so the row and the history entry never disagree about
 * what a run said. Both are null for a run that printed nothing - that is the
 * signal the Activity Log and History filter on.
 */
function completionInfoFromResult(
	result: Pick<CueRunResult, 'status' | 'stdout' | 'stderr' | 'exitCode' | 'usage' | 'refusal'>
): CueEventCompletionInfo {
	const trimmed = result.stderr?.trim() ?? '';
	const errorMessage =
		result.status !== 'completed' && trimmed
			? sliceHeadByChars(trimmed, MAX_CUE_ERROR_MESSAGE_CHARS)
			: null;
	const { excerpt, fullOutput } = buildCuePersistedOutput(result);
	return {
		errorMessage,
		exitCode: result.exitCode ?? null,
		outputExcerpt: excerpt,
		fullOutput,
		streamUsageJson: result.usage ? JSON.stringify(result.usage) : null,
		refusal: result.refusal,
	};
}

/** Phase of a run in the state machine: running → stopping | finished */
export type RunPhase = 'running' | 'stopping' | 'finished';

/**
 * Which concurrency counter a run occupies. Everything is `prompt` unless the
 * session opted into `max_concurrent_commands`, in which case `action: command`
 * runs are counted in their own `command` lane.
 */
export type RunLane = 'prompt' | 'command';

/** How many `agent.idle` chain roots are remembered. A chain is long over by then. */
const MAX_IDLE_CHAIN_ROOTS = 500;

/** Active run tracking */
export interface ActiveRun {
	result: CueRunResult;
	/** Lane whose counter this run holds. Recorded at admit time so the slot is
	 *  released from the right counter even if the setting changes mid-run. */
	lane: RunLane;
	abortController?: AbortController;
	phase: RunPhase;
	/** The runId of the currently executing child process (differs from result.runId during output prompt phase) */
	processRunId?: string;
	/** Phase 01 - chain lineage carried for the completion notification. Equals
	 *  `result.runId` for root runs and the inherited value for descendants.
	 *  Persisted to `cue_events.chain_root_id` at write time and propagated to
	 *  the next dispatched run via `AgentCompletionData.chainRootId`. */
	chainRootId?: string;
	/** Self-overlap guard key (`${sessionId}\u0000${subscriptionName}`) for root
	 *  triggers (chainDepth 0). Held while the run is active so the same root
	 *  subscription can't run concurrently with itself; cleared on completion or
	 *  stop. Undefined for chained (depth > 0) runs, which are never guarded. */
	rootKey?: string;
}

/** A queued event waiting for a concurrency slot */
export interface QueuedEvent {
	event: CueEvent;
	subscription: CueSubscription;
	prompt: string;
	outputPrompt?: string;
	subscriptionName: string;
	/** `pipeline_name` from the subscription, for human-friendly run labels.
	 *  Not persisted to the queue DB (no schema column); restored entries
	 *  fall back to undefined and the summary builder degrades to the legacy
	 *  `<base>-chain-N` strip. */
	pipelineName?: string;
	queuedAt: number;
	chainDepth?: number;
	cliOutput?: { target: string };
	action?: CueSubscription['action'];
	command?: CueCommand;
	/** Resolved notify config for `action: notify` runs. The dispatcher
	 *  collapses `subscription.notify` + the message fallback chain into
	 *  `{ message, sticky? }` before enqueueing so the executor doesn't
	 *  need to re-derive anything. Optional - non-notify actions leave
	 *  this undefined. */
	notify?: CueNotifyConfig;
	/** Captured Auto Run payload for `action: autorun` runs. Travels with the
	 *  run so the launch is pinned to the documents chosen when the run was
	 *  scheduled, rather than re-resolved from the agent's (mutable) Auto Run
	 *  folder at fire time. Optional - other actions leave this undefined. */
	autoRun?: CueAutoRunConfig;
	/** The subscription's `tier` / `model` / `effort`, resolved against the
	 *  target agent at spawn time. Undefined when the subscription sets none. */
	turnSettings?: CueTurnSettings;
	/** Phase 12A - DB row id for the persisted copy, when persistence is enabled. */
	persistId?: string;
	/** Phase 01 - chain lineage propagated from the dispatching parent. When
	 *  unset, the resulting run becomes a fresh chain root (its own `runId`
	 *  becomes the `chainRootId` and `parentEventId` stays NULL). */
	chainRootId?: string;
	parentEventId?: string;
	/** True when `execute()` reserved a `max_chain_runs` slot for this queued entry. */
	chainSlotReserved?: boolean;
	/** Epoch ms a timed runtime guard last said this entry may run again. Set while
	 *  a limit holds the entry; the wait it covers does not count toward staleness. */
	guardHeldUntil?: number;
	/** Dispatching subscription's source identity and explicit policy fields (fan-out + restore). */
	dispatchPolicy?: CueDispatchPolicyContext;
}

/** Request passed to managed CLI route admission checks for legacy `cli_output` Phase 3. */
export interface CueCliRouteSupportRequest {
	sessionId: string;
	target: string;
	subscriptionName: string;
	runId: string;
}

/** Admission decision for legacy `cli_output` Phase 3 CLI delivery. */
export interface CueCliRouteSupportResult {
	supported: boolean;
	reason?: string;
}

/**
 * Default managed admission check for legacy `cli_output` Phase 3 delivery.
 * Rejects empty, option-injected (leading `-`), or control-character targets
 * before spawning `maestro-cli`. Callers can inject a stricter
 * `deps.cueCliRouteSupport` hook for runner-mode or enterprise policy gating.
 */
export function cueCliRouteSupport(request: CueCliRouteSupportRequest): CueCliRouteSupportResult {
	if (!request.target || request.target.trim().length === 0) {
		return { supported: false, reason: 'target resolved to empty string' };
	}
	if (request.target.startsWith('-')) {
		return {
			supported: false,
			reason: `target "${request.target}" must not start with "-" (option injection blocked)`,
		};
	}
	if (/[\0\r\n]/.test(request.target)) {
		return {
			supported: false,
			reason: 'target contains invalid control characters',
		};
	}
	return { supported: true };
}

export interface CueRuntimeGuardHit {
	guardKind: Extract<
		CueEscalationGuardKind,
		'max_chain_runs' | 'cost_cap' | 'rate_limit' | 'circuit_breaker'
	>;
	reason: string;
	sessionId: string;
	subscriptionName: string;
	pipelineName?: string;
	event: CueEvent;
	prompt: string;
	outputPrompt?: string;
	cliOutput?: { target: string };
	action?: CueSubscription['action'];
	command?: CueCommand;
	chainDepth?: number;
	chainRootId?: string;
	parentEventId?: string;
	notify?: CueNotifyConfig;
	autoRun?: CueAutoRunConfig;
	turnSettings?: CueTurnSettings;
	dispatchPolicy?: CueDispatchPolicyContext;
}

export interface CueRunManagerDeps {
	getSessions: () => { id: string; name: string; projectRoot?: string }[];
	getSessionSettings: (sessionId: string) => CueSettings | undefined;
	/** Optional live subscription lookup so execution inherits `permission_mode`, `webhook_body_max_chars`, etc. */
	getSubscription?: (sessionId: string, subscriptionName: string) => CueSubscription | undefined;
	/** Live owner and loaded runtime readiness; distinct from current plugin authority. */
	canDrainSession?: (sessionId: string) => boolean;
	/** Queued durable rows retained on disk after live teardown; never retries synchronously. */
	onDurableRowsDetached?: (
		sessionId: string,
		entries: readonly Pick<QueuedEvent, 'persistId' | 'subscriptionName'>[]
	) => void;
	onCueRun: (request: {
		runId: string;
		sessionId: string;
		prompt: string;
		subscriptionName: string;
		event: CueEvent;
		timeoutMs: number;
		action?: CueSubscription['action'];
		command?: CueCommand;
		notify?: CueNotifyConfig;
		/**
		 * Aborted when the run is stopped. A launch that has not spawned its
		 * process yet checks it before spawning and returns `stopped` instead
		 * (see `cue-launch-cancel.ts`); both phases of a two-phase run get it.
		 */
		signal?: AbortSignal;
		autoRun?: CueAutoRunConfig;
		turnSettings?: CueTurnSettings;
		outputPrompt?: string;
		cliOutput?: { target: string };
		pipelineName?: string;
		chainDepth?: number;
		chainRootId?: string;
		parentEventId?: string;
		dispatchPolicy?: CueDispatchPolicyContext;
		permissionMode?: CuePermissionMode;
		webhookBodyMaxChars?: number;
		susfactorEnabled?: boolean;
		susfactorMaxChars?: number;
		sourceSessionId?: string;
		sourceProjectRoot?: string;
	}) => Promise<CueRunResult>;
	onStopCueRun?: (runId: string) => boolean;
	onLog: (level: MainLogLevel, message: string, data?: unknown) => void;
	/** Called when a run finishes naturally (completed/failed/timeout) - pushes to activity log AND triggers chain propagation */
	onRunCompleted: (
		sessionId: string,
		result: CueRunResult,
		subscriptionName: string,
		chainDepth?: number,
		chainRootId?: string
	) => void;
	/** Called when a run is manually stopped - pushes to activity log only (no chain propagation) */
	onRunStopped: (result: CueRunResult) => void;
	/**
	 * Called when an `action: autorun` run's launch was accepted, with that run's
	 * place in its chain. The Auto Run it started reports the run id back when it
	 * ends, and its `autorun.completed` event continues the chain from here.
	 */
	onAutoRunLaunched?: (launch: { runId: string; chainDepth: number; chainRootId: string }) => void;
	/** Optional metadata-only hook fired once when a run starts - threaded to the
	 * plugin event bus to surface `cue.runStarted` to subscribed plugins; ids only. */
	onRunStarted?: (info: { runId: string; sessionId: string; subscriptionName: string }) => void;
	/** Called to prevent system sleep (e.g., when a Cue run starts) */
	onPreventSleep?: (reason: string) => void;
	/** Called to allow system sleep (e.g., when a Cue run ends) */
	onAllowSleep?: (reason: string) => void;
	/**
	 * Phase 12B - called when an event is dropped from the queue due to
	 * overflow (queue already at `queue_size`). The caller is expected to
	 * surface this to the user (toast, log banner) so the drop is visible.
	 */
	onQueueOverflow?: (
		payload: Omit<Extract<CueLogPayload, { type: 'queueOverflow' }>, 'type'>
	) => void;
	/**
	 * Phase 12A - optional queue persistence façade. When provided, every
	 * enqueue writes a row to disk and every drain/drop/clear removes it,
	 * allowing the queue to survive engine shutdown or a hard app crash. Omit
	 * to run entirely in-memory (preserves back-compat for tests and for the
	 * main process if persistence ever needs to be disabled).
	 */
	queuePersistence?: CueQueuePersistence;
	/**
	 * Phase 01 - gate for `pipeline_id` / `chain_root_id` / `parent_event_id`
	 * writes on `cue_events`. When false, every safeRecordCueEvent call from
	 * this manager passes `null` for the three additive columns, leaving the
	 * row's stats fields blank. Independent of the master Cue toggle -
	 * the engine still runs, it just doesn't record stats lineage. Optional
	 * for back-compat with tests that don't construct the run manager via
	 * the engine; when omitted, defaults to off (no stats writes).
	 */
	getUsageStatsEnabled?: () => boolean;
	/**
	 * Optional managed admission gate for legacy `cli_output` Phase 3 delivery.
	 * Runs after the built-in {@link cueCliRouteSupport} validation; returning
	 * `{ supported: false }` blocks spawning `maestro-cli`.
	 */
	cueCliRouteSupport?: (request: CueCliRouteSupportRequest) => CueCliRouteSupportResult;
	/** Inherit only the server-mode env allowlist when spawning legacy `cli_output` CLI calls. */
	isServerMode?: boolean;
	/**
	 * Optional runtime runaway, rate, budget, and circuit-breaker guard store
	 * (`F-05`, `PM-08`). When provided, enforces global concurrency, per-chain
	 * run budgets, per-subscription hourly rate limits, consecutive-failure
	 * circuit breakers, and rolling 24h USD + token caps.
	 */
	runtimeGuards?: CueRuntimeGuards;
	/** Optional engine-wide global concurrent run cap (combined with session `max_global_concurrent`). */
	getGlobalMaxConcurrent?: () => number | undefined;
	/** Optional engine-wide rolling 24h spend/token budget limits (combined with session settings). */
	getDailyBudgetLimits?: () => CueDailyBudgetLimits | undefined;
	/** Optional host boundary preset config used as fallback when settings omit/clear limits. */
	getBoundaryPresetConfig?: () => CueBoundaryPresetConfig;
	/** Fallback maximum chain depth when neither settings nor boundary preset sets one. */
	maxChainDepth?: number;
	/** Optional verifier confirming whether an escalation-approved guard bypass is still backed by an active waiver. */
	isGuardBypassValid?: (info: {
		escalationId?: string;
		waiverId?: string;
		approvedWaiverExpiresAt?: number;
	}) => boolean;
	/** Optional callback fired when a subscription's consecutive-failure circuit breaker trips. */
	onCircuitBreakerTripped?: (info: {
		sessionId: string;
		subscriptionName: string;
		consecutiveFailures: number;
		cooldownUntil: number | null;
	}) => void;
	/**
	 * Fired when a runtime guard refuses a run for good: an untimed limit (the
	 * chain run cap), or any limit while `failClosedOnTimedGuards` is set. The
	 * owner records the block. Runs non-blocking with no concurrency slot held.
	 */
	onRuntimeGuardHit?: (hit: CueRuntimeGuardHit) => void;
	/**
	 * Refuse a run that hits a limit which reopens by itself, instead of holding
	 * it in the queue. Set by the headless engine, whose contract is to block at
	 * once and report it to `--notify-webhook`.
	 */
	failClosedOnTimedGuards?: boolean;
	/**
	 * Fired when a timed `cost_cap` or `rate_limit` guard holds an entry in the
	 * queue or skips a heartbeat tick.
	 * The engine looks for a timed waiver that lifts the guard and drains the
	 * queues again when it finds one. Non-blocking.
	 */
	onQueuedGuardHold?: (hit: CueRuntimeGuardHit) => void;
}

export interface CueRunManager {
	execute(
		sessionId: string,
		prompt: string,
		event: CueEvent,
		subscriptionName: string,
		outputPrompt?: string,
		chainDepth?: number,
		cliOutput?: { target: string },
		action?: CueSubscription['action'],
		command?: CueCommand,
		/**
		 * Phase 12A - optional pre-existing `queuedAt` used by the engine's
		 * restore path so re-queued events retain their ORIGINAL wall-clock
		 * timestamp. Without this, `drainQueue`'s staleness check would
		 * forever see "just now" for entries that had been waiting for hours
		 * before the app crashed, effectively converting staleness into a
		 * free pass across restarts.
		 */
		queuedAtOverride?: number,
		/**
		 * `pipeline_name` from the dispatching subscription, propagated onto
		 * the resulting CueRunResult so list views (history, activity log)
		 * can label the run with the user-facing pipeline name instead of
		 * the legacy `Maestro-chain-2` plumbing name. Optional - undefined
		 * for restored persisted-queue rows, legacy YAML, and ad-hoc tests.
		 * Trailing-positional rather than wedged into the middle so existing
		 * 4-arg `execute(...)` call sites keep working without churn.
		 */
		pipelineName?: string,
		/**
		 * Phase 01 - chain lineage values. `chainRootId` is the inherited
		 * root identity (or undefined when this run is itself a root, in
		 * which case `doExecuteCueRun` snapshots `runId` as the root id at
		 * record time). `parentEventId` is the immediate parent run's
		 * `runId`, or undefined for root events. Both also persisted on
		 * `QueuedEvent` so they survive concurrency-gated buffering.
		 */
		chainRootId?: string,
		parentEventId?: string,
		/**
		 * Resolved notify config for `action: notify` runs (message already
		 * collapsed by the dispatch service). Threaded through the queue so
		 * concurrency-gated notify runs still surface the right toast body
		 * and sticky flag when they drain.
		 */
		notify?: CueNotifyConfig,
		/**
		 * Captured Auto Run payload for `action: autorun` runs. Threaded
		 * through the queue alongside `notify` so a concurrency-gated
		 * scheduled run still launches the documents it was scheduled with.
		 */
		autoRun?: CueAutoRunConfig,
		/** The subscription's model choice, threaded through the queue. */
		turnSettings?: CueTurnSettings,
		exemptFromQueueCap?: boolean,
		/** Dispatching subscription's source identity and explicit policy fields. */
		dispatchPolicy?: CueDispatchPolicyContext
	): void | boolean;
	/**
	 * Record an event that was skipped before anything was spawned (a
	 * subscription's `gate` said no, or the prompt-injection screen refused
	 * it). Writes one `cue_events` row, born in its final status, and returns
	 * the result for the activity log.
	 *
	 * It claims no concurrency slot, holds no self-overlap guard, and raises no
	 * completion: nothing ran, so nothing downstream may fire off it.
	 */
	recordSkippedRun(skipped: {
		sessionId: string;
		event: CueEvent;
		subscriptionName: string;
		pipelineName?: string;
		status: Extract<CueRunResult['status'], 'gated' | 'blocked-injection'>;
		/** Why it was skipped, when a person should read it in History. */
		reason?: string;
		/** When the check that skipped it began (ms). Defaults to now. */
		startedAt?: number;
		chainRootId?: string;
		parentEventId?: string;
	}): CueRunResult;
	stopRun(runId: string): boolean;
	stopAll(): void | boolean;
	/**
	 * Drain gate (`CueEngine.drain`). While on, `execute` never starts a run:
	 * every event is queued and persisted regardless of `queue_size`, and
	 * the queue never drains. Off by default; the desktop never sets it.
	 */
	setDraining(draining: boolean): void;
	/** Resolves once no run is active (immediately when none is). */
	whenIdle(): Promise<void>;
	/**
	 * Runs already stopped (or discarded) whose launch has not returned yet:
	 * one still awaiting its executor, spawn spec or SSH probe, or one whose
	 * process has not exited. Not in `getActiveRuns()`, so the drain waits on
	 * this before it releases the lock.
	 */
	getUnsettledStoppedRunCount(): number;
	/**
	 * Re-persist every queued entry stamped with `drainedAt`, so restore can
	 * tell deferred work from a crash leftover (see cue-queue-persistence).
	 * Returns how many entries were written.
	 */
	persistQueueForRestart(drainedAt: number): number;
	/**
	 * Forget active runs and the queue in memory WITHOUT touching persisted
	 * rows. The drain's last step; `reset()` would delete the rows it just
	 * deferred.
	 */
	discardInMemory(): void;
	getActiveRuns(): CueRunResult[];
	getActiveRunCount(sessionId: string): number;
	getActiveRunMap(): Map<string, ActiveRun>;
	getQueueStatus(): Map<string, number>;
	/** A session's active and queued runs, each with whether its chain began at
	 *  an `agent.idle` event. Feeds the idle monitor's loop guard. */
	getSessionWork(sessionId: string): AgentWorkItem[];
	/**
	 * Drop a session's queued events. `preserveStartup` keeps `app.startup`
	 * entries.
	 */
	clearQueue(sessionId: string, preserveStartup?: boolean): void | boolean;
	/**
	 * Settle a session's queue after a cue.yaml reload. `classify` returns
	 * null to keep an entry, or why it is dropped. A dropped entry loses its
	 * persisted row and is recorded in `cue_events` as never run, the way a
	 * stale drop is, with one `queueDropped` log line per reason. A queued
	 * event can be a webhook delivery already answered 2xx, so it never
	 * disappears without a trace. Returns how many entries were dropped.
	 */
	retainQueue(
		sessionId: string,
		classify: (entry: QueuedEvent) => CueQueueDropReason | null
	): number;
	/**
	 * Admit whatever queued events now fit, for every session with a queue.
	 * Called after a settings change that can free capacity without any run
	 * finishing (turning the command lane on, raising a cap), so queued work
	 * starts at once instead of waiting for an unrelated run to end.
	 */
	drainAllQueues(): void;
	reset(options?: { preservePersisted?: boolean }): void | boolean;
}

export function createCueRunManager(deps: CueRunManagerDeps): CueRunManager {
	const activeRuns = new Map<string, ActiveRun>();
	const activeRunCount = new Map<string, number>();
	// Command lane counter. Only used by sessions that set
	// `max_concurrent_commands`; without it every run counts in activeRunCount.
	const activeCommandRunCount = new Map<string, number>();
	const eventQueue = new Map<string, QueuedEvent[]>();
	/** Chain roots that were `agent.idle` runs, oldest first. A chained run's own
	 *  event is `agent.completed`, so its root is the only trace of its origin. */
	const idleChainRoots = new Set<string>();

	// Self-overlap guard. Holds the rootKey of every root trigger (chainDepth 0)
	// that is currently running. A root subscription must never run concurrently
	// with itself: before max_concurrent could exceed 1 the per-session slot
	// counter happened to serialize runs, which masked this. Once concurrency >
	// 1 the same trigger firing twice would overlap and double its side effects
	// (e.g. a posting pipeline replying twice). This set makes the
	// no-self-overlap rule explicit and independent of the slot count, while
	// still letting DIFFERENT subscriptions run in parallel up to max_concurrent.
	const activeRootKeys = new Set<string>();

	// Per-event queue lines repeat once per trigger during a storm, so each
	// report kind is logged once per agent and then summarized per window.
	const burstLog = createCueDropCoalescer<string>((message, count) =>
		deps.onLog(
			'cue',
			count > 1
				? `${message} (${count} more in the last ${CUE_DROP_COALESCE_WINDOW_MS / 1000}s)`
				: message
		)
	);
	const logBurst = (key: string, message: string) => burstLog.record(key, message);

	/** Set by the drain (see `setDraining`): queue everything, start nothing. */
	let draining = false;
	/**
	 * Runs the drain stopped. Their process exits after `stopRun` already
	 * recorded `stopped`, and a shell or maestro-cli run reports that exit as
	 * its own status (`failed` on a signal), which would overwrite the row. The
	 * drain keeps `stopped`. (A desktop manual stop is left as it was.)
	 */
	const drainStoppedRuns = new Set<string>();
	/**
	 * Runs removed from `activeRuns` by a stop (or a reset) while their
	 * `doExecuteCueRun` is still awaiting `onCueRun`. Their signal is aborted,
	 * so a launch that has not spawned yet will not, but until it returns it
	 * is visible neither to `getActiveRuns()` nor to the process registry.
	 * Deleted when `doExecuteCueRun` returns.
	 */
	const unsettledStoppedRuns = new Set<string>();
	/** Abort a run that is leaving `activeRuns` and cover its launch until it settles. */
	function cancelLaunch(runId: string, run: ActiveRun): void {
		unsettledStoppedRuns.add(runId);
		run.abortController?.abort();
	}
	/** Callers of `whenIdle()` waiting for the last active run to leave. */
	let idleWaiters: Array<() => void> = [];
	function notifyIfIdle(): void {
		if (activeRuns.size > 0 || idleWaiters.length === 0) return;
		const waiters = idleWaiters;
		idleWaiters = [];
		for (const resolve of waiters) resolve();
	}

	/** Stable identity for a root trigger; null for chained (depth > 0) runs,
	 *  which are part of an already-serialized chain and never self-guarded. */
	function rootKeyFor(
		sessionId: string,
		subscriptionName: string,
		chainDepth?: number
	): string | null {
		if ((chainDepth ?? 0) !== 0) return null;
		return `${sessionId}\u0000${subscriptionName}`;
	}

	/**
	 * Lane a run is admitted into. `action: command` gets its own lane only when
	 * the session set `max_concurrent_commands`; unset keeps the shared-slot
	 * behavior. `notify` and prompt runs always use the prompt lane.
	 */
	function laneFor(settings: CueSettings | undefined, action?: CueSubscription['action']): RunLane {
		return action === 'command' && settings?.max_concurrent_commands !== undefined
			? 'command'
			: 'prompt';
	}

	/**
	 * Whether a refused event is a scheduled heartbeat tick stopped by a guard
	 * that reopens by itself (the hourly window slides, the breaker cools down,
	 * the daily spend ages out). The next tick replaces it, so queueing it would
	 * only run stale ticks later. A manual run is a person asking: it is held.
	 */
	function isSkippableHeartbeatTick(
		event: CueEvent,
		guardKind: CueRuntimeGuardHit['guardKind']
	): boolean {
		if (event.type !== 'time.heartbeat' || event.payload?.manual === true) return false;
		// The headless engine reports a spent budget instead of skipping it.
		return guardKind !== 'cost_cap' || deps.failClosedOnTimedGuards !== true;
	}

	/** Look for a waiver that lifts the guard holding this work, when one can. */
	function reportGuardHold(
		sessionId: string,
		entry: DispatchPayload,
		guardKind: CueRuntimeGuardHit['guardKind'],
		reason: string
	): void {
		if (guardKind !== 'cost_cap' && guardKind !== 'rate_limit') return;
		deps.onQueuedGuardHold?.(toGuardHit(sessionId, entry, guardKind, reason));
	}

	function laneCounter(lane: RunLane): Map<string, number> {
		return lane === 'command' ? activeCommandRunCount : activeRunCount;
	}

	function laneCap(settings: CueSettings | undefined, lane: RunLane): number {
		return lane === 'command'
			? (settings?.max_concurrent_commands ?? 1)
			: (settings?.max_concurrent ?? 1);
	}

	function claimLaneSlot(sessionId: string, lane: RunLane): void {
		const counter = laneCounter(lane);
		counter.set(sessionId, (counter.get(sessionId) ?? 0) + 1);
	}

	function releaseLaneSlot(sessionId: string, lane: RunLane): void {
		const counter = laneCounter(lane);
		counter.set(sessionId, Math.max(0, (counter.get(sessionId) ?? 0) - 1));
	}

	function noteIdleChainRoot(chainRootId: string): void {
		idleChainRoots.add(chainRootId);
		if (idleChainRoots.size > MAX_IDLE_CHAIN_ROOTS) {
			idleChainRoots.delete(idleChainRoots.values().next().value!);
		}
	}

	function isFromIdleTrigger(event: CueEvent, chainRootId: string | undefined): boolean {
		return (
			event.type === 'agent.idle' || (chainRootId !== undefined && idleChainRoots.has(chainRootId))
		);
	}

	function getSessionName(sessionId: string): string {
		return deps.getSessions().find((s) => s.id === sessionId)?.name ?? sessionId;
	}

	function subscriptionGuardKey(sessionId: string, subscriptionName: string): string {
		return `${sessionId}\u0000${subscriptionName}`;
	}

	function getTotalActiveRunCount(): number {
		let total = 0;
		for (const count of activeRunCount.values()) {
			total += count;
		}
		for (const count of activeCommandRunCount.values()) {
			total += count;
		}
		return total;
	}

	function asPositiveFinite(value: unknown): number | undefined {
		return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
	}

	function asAtLeastOneFinite(value: unknown): number | undefined {
		return typeof value === 'number' && Number.isFinite(value) && value >= 1
			? Math.floor(value)
			: undefined;
	}

	function getEffectiveGlobalMaxConcurrent(settings?: CueSettings): number | undefined {
		const candidates = [
			asPositiveFinite(deps.getGlobalMaxConcurrent?.()),
			asPositiveFinite(settings?.max_global_concurrent),
		].filter((v): v is number => v !== undefined);
		if (candidates.length > 0) {
			return Math.min(...candidates);
		}
		return asPositiveFinite(deps.getBoundaryPresetConfig?.().max_global_concurrent);
	}

	function getEffectiveDailyBudgetLimits(settings?: CueSettings): CueDailyBudgetLimits | undefined {
		const fromDeps = deps.getDailyBudgetLimits?.();
		const usdCandidates = [
			asPositiveFinite(fromDeps?.maxCostUsdPerDay),
			asPositiveFinite(settings?.max_cost_usd_per_day),
		].filter((v): v is number => v !== undefined);
		const tokenCandidates = [
			asPositiveFinite(fromDeps?.maxTokensPerDay),
			asPositiveFinite(settings?.max_tokens_per_day),
		].filter((v): v is number => v !== undefined);
		const presetConfig =
			usdCandidates.length === 0 || tokenCandidates.length === 0
				? deps.getBoundaryPresetConfig?.()
				: undefined;
		const maxCostUsdPerDay =
			usdCandidates.length > 0
				? Math.min(...usdCandidates)
				: asPositiveFinite(presetConfig?.max_cost_usd_per_day);
		// Explicit user-configured `max_tokens_per_day` applies to ALL tokens.
		// When only the boundary preset supplies `max_tokens_per_day` alongside a
		// USD cap, enforce it strictly against unpriced tokens (`costUsd === null`)
		// so priced runs under the USD cap do not trigger the token fallback when a
		// separate run records unpriced tokens.
		const presetTokenCap = asPositiveFinite(presetConfig?.max_tokens_per_day);
		const explicitTokensPerDay =
			tokenCandidates.length > 0 ? Math.min(...tokenCandidates) : undefined;
		const maxTokensPerDay =
			explicitTokensPerDay ?? (maxCostUsdPerDay === undefined ? presetTokenCap : undefined);
		const maxUnpricedTokensPerDay =
			explicitTokensPerDay === undefined && maxCostUsdPerDay !== undefined
				? presetTokenCap
				: undefined;
		if (
			maxCostUsdPerDay === undefined &&
			maxTokensPerDay === undefined &&
			maxUnpricedTokensPerDay === undefined
		) {
			return undefined;
		}
		return {
			...(maxCostUsdPerDay !== undefined ? { maxCostUsdPerDay } : {}),
			...(maxTokensPerDay !== undefined ? { maxTokensPerDay } : {}),
			...(maxUnpricedTokensPerDay !== undefined ? { maxUnpricedTokensPerDay } : {}),
		};
	}

	function getEffectiveMaxChainDepth(settings?: CueSettings): number {
		return (
			asAtLeastOneFinite(settings?.max_chain_depth) ??
			asAtLeastOneFinite(deps.getBoundaryPresetConfig?.().max_chain_depth) ??
			asAtLeastOneFinite(deps.maxChainDepth) ??
			DEFAULT_MAX_CHAIN_DEPTH
		);
	}

	function getEffectiveMaxChainRuns(settings?: CueSettings): number {
		return (
			asPositiveFinite(settings?.max_chain_runs) ??
			asPositiveFinite(deps.getBoundaryPresetConfig?.().max_chain_runs) ??
			DEFAULT_MAX_CHAIN_RUNS
		);
	}

	/** Per-session wakeup timers scheduled when `drainQueue` leaves an entry waiting on a timed runtime guard. */
	const guardWakeupTimers = new Map<
		string,
		{ timer: ReturnType<typeof setTimeout>; fireAt: number }
	>();

	function clearGuardWakeup(sessionId: string): void {
		const existing = guardWakeupTimers.get(sessionId);
		if (!existing) return;
		clearTimeout(existing.timer);
		guardWakeupTimers.delete(sessionId);
	}

	function clearAllGuardWakeups(): void {
		for (const existing of guardWakeupTimers.values()) {
			clearTimeout(existing.timer);
		}
		guardWakeupTimers.clear();
	}

	function scheduleGuardWakeup(sessionId: string, retryAfterMs: number): void {
		if (draining || !Number.isFinite(retryAfterMs)) return;
		const delayMs = Math.max(1, Math.min(Math.ceil(retryAfterMs), 2_147_483_647));
		const fireAt = Date.now() + delayMs;
		const existing = guardWakeupTimers.get(sessionId);
		if (existing && existing.fireAt <= fireAt) return;
		if (existing) clearTimeout(existing.timer);
		const timer = setTimeout(() => {
			guardWakeupTimers.delete(sessionId);
			if (!draining && eventQueue.has(sessionId)) {
				drainQueue(sessionId);
			}
		}, delayMs);
		timer.unref?.();
		guardWakeupTimers.set(sessionId, { timer, fireAt });
	}

	function releaseQueuedChainSlot(entry: QueuedEvent): void {
		if (entry.chainSlotReserved && entry.chainRootId) {
			deps.runtimeGuards?.releaseChainRun(entry.chainRootId);
			entry.chainSlotReserved = false;
		}
	}

	function resolveActiveApprovedGuard(event: CueEvent): string | null {
		const rawApprovedGuard =
			event.payload?.escalationApproved === true &&
			typeof event.payload?.approvedGuardKind === 'string'
				? event.payload.approvedGuardKind
				: null;
		if (rawApprovedGuard === null) return null;
		const approvedWaiverExpiresAt =
			typeof event.payload?.approvedWaiverExpiresAt === 'number'
				? event.payload.approvedWaiverExpiresAt
				: undefined;
		if (approvedWaiverExpiresAt !== undefined && approvedWaiverExpiresAt <= Date.now()) {
			return null;
		}
		if (deps.isGuardBypassValid) {
			const approvedEscalationId =
				typeof event.payload?.approvedEscalationId === 'string'
					? event.payload.approvedEscalationId
					: undefined;
			const approvedWaiverId =
				typeof event.payload?.waiverId === 'string' ? event.payload.waiverId : undefined;
			if (
				!deps.isGuardBypassValid({
					escalationId: approvedEscalationId,
					waiverId: approvedWaiverId,
					approvedWaiverExpiresAt,
				})
			) {
				return null;
			}
		}
		return rawApprovedGuard;
	}

	/** How long until a guard reopens by itself; undefined when it never does. */
	function timedRetryMs(hit: { retryAfterMs?: number }): number | undefined {
		return asPositiveFinite(hit.retryAfterMs);
	}

	/**
	 * Evaluate hard pause/refusal guards before admitting a run (circuit breaker,
	 * rolling 24h USD/token budget, per-subscription hourly rate limit).
	 * Returns null when admitted, or the guard hit descriptor when paused/refused.
	 */
	function checkExecutionAdmissionGuards(
		sessionId: string,
		subscriptionName: string,
		event: CueEvent,
		settings?: CueSettings,
		dispatchPolicy?: CueDispatchPolicyContext,
		action?: CueSubscription['action'],
		command?: CueCommand,
		pipelineName?: string,
		/** The caller already logged this hold; a drain re-checks held entries often. */
		quiet = false
	): {
		guardKind: 'circuit_breaker' | 'cost_cap' | 'rate_limit';
		reason: string;
		retryAfterMs?: number;
	} | null {
		const guards = deps.runtimeGuards;
		if (!guards) return null;

		const approvedGuard = resolveActiveApprovedGuard(event);
		const denyGuard = (
			guardKind: 'circuit_breaker' | 'cost_cap' | 'rate_limit',
			decision: { reason?: string; retryAfterMs?: number },
			defaultReason: string,
			verb: 'paused' | 'rate limited' = 'paused'
		) => {
			const reason = decision.reason ?? defaultReason;
			if (!quiet) deps.onLog('warn', `[CUE] "${subscriptionName}" ${verb}: ${reason}`);
			return {
				guardKind,
				reason,
				...(decision.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
			};
		};

		const subKey = subscriptionGuardKey(sessionId, subscriptionName);
		// Manual triggers (`Run Now` / `cue trigger`) and explicitly approved escalations
		// bypass circuit-breaker cooldown so operators can probe recovery; terminal outcomes
		// still update the breaker (a manual/approved success resets it).
		if (event.payload?.manual !== true && approvedGuard !== 'circuit_breaker') {
			const breakerDecision = guards.checkCircuitBreaker(subKey);
			if (!breakerDecision.allowed) {
				return denyGuard(
					'circuit_breaker',
					breakerDecision,
					'Subscription paused by circuit breaker'
				);
			}
		}

		// A shell command spawns no model and records no usage, so the rolling 24h
		// USD/token cap cannot apply to it. `mode: cli` stays gated: it can hand
		// work to an agent.
		const spendsNoBudget = action === 'command' && command?.mode === 'shell';
		const policySessionId = dispatchPolicy?.sourceSessionId ?? sessionId;
		const rateSubKey = subscriptionGuardKey(policySessionId, subscriptionName);
		const budgetLimits = spendsNoBudget ? undefined : getEffectiveDailyBudgetLimits(settings);
		if (
			budgetLimits &&
			approvedGuard !== 'cost_cap' &&
			!guards.isGuardLifted('cost_cap', rateSubKey, pipelineName)
		) {
			const budgetDecision = guards.checkDailyBudget(budgetLimits);
			if (!budgetDecision.allowed) {
				return denyGuard('cost_cap', budgetDecision, 'Daily Cue budget cap reached');
			}
		}

		const liveSub = deps.getSubscription?.(policySessionId, subscriptionName);
		const policySettings =
			policySessionId === sessionId ? settings : deps.getSessionSettings(policySessionId);
		const maxRunsPerHour =
			policySettings !== undefined
				? (asPositiveFinite(liveSub?.max_runs_per_hour) ??
					asPositiveFinite(policySettings.max_runs_per_hour) ??
					asPositiveFinite(deps.getBoundaryPresetConfig?.().max_runs_per_hour) ??
					DEFAULT_MAX_RUNS_PER_HOUR)
				: (asPositiveFinite(liveSub?.max_runs_per_hour) ??
					asPositiveFinite(dispatchPolicy?.maxRunsPerHour) ??
					asPositiveFinite(deps.getBoundaryPresetConfig?.().max_runs_per_hour) ??
					DEFAULT_MAX_RUNS_PER_HOUR);
		if (
			approvedGuard !== 'rate_limit' &&
			!guards.isGuardLifted('rate_limit', rateSubKey, pipelineName)
		) {
			const rateDecision = guards.checkRateLimit(rateSubKey, maxRunsPerHour);
			if (!rateDecision.allowed) {
				return denyGuard(
					'rate_limit',
					rateDecision,
					'Subscription hourly rate limit exceeded',
					'rate limited'
				);
			}
		}

		return null;
	}

	/** Drain the completing session first, then any other sessions waiting on a global concurrency slot. */
	function drainQueuesAfterSlotRelease(primarySessionId: string): void {
		drainQueue(primarySessionId);
		if (draining || eventQueue.size === 0) return;
		for (const otherSessionId of [...eventQueue.keys()]) {
			if (otherSessionId === primarySessionId) continue;
			drainQueue(otherSessionId);
		}
	}

	/**
	 * Drop this manager's in-memory queue. Ordinary persisted rows are removed
	 * per row rather than a table wipe: cue.db is shared by every engine on the
	 * data dir, and an engine that has lost its lock (or never held it) must not
	 * delete the queue of the engine that holds it.
	 *
	 * Acknowledged durable plugin events remain on disk and are detached to the
	 * engine so they re-enter the deferred-owner restore set on the next start.
	 * `keepPersisted` (a lost engine lease) leaves every persisted row alone: the
	 * engine that took over owns them now.
	 */
	function forgetQueue(keepPersisted = false): void {
		clearAllGuardWakeups();
		for (const [sessionId, queue] of eventQueue) {
			const durable: QueuedEvent[] = [];
			for (const entry of queue) {
				releaseQueuedChainSlot(entry);
				if (!entry.persistId || keepPersisted) continue;
				if (isDurableCueEvent(entry.event)) {
					durable.push(entry);
				} else {
					deps.queuePersistence?.remove(entry.persistId);
				}
			}
			if (durable.length) deps.onDurableRowsDetached?.(sessionId, durable);
		}
		eventQueue.clear();
	}

	/**
	 * The row a queued entry is persisted as. Both writers use it, the enqueue
	 * in `execute()` and the drain's `persistQueueForRestart()`, so they cannot
	 * drift: the drain used to rewrite the row without `autoRun`, `notify` and
	 * `turnSettings`, and the entry came back as an Auto Run with no documents,
	 * a notify with no config, and a run on the agent's default model.
	 * `pipelineName` is not persisted (no column; see CLAUDE-CUE.md).
	 */
	function toPersistableEntry(entry: QueuedEvent, drainedAt?: number): PersistableQueueEntry {
		return {
			event: entry.event,
			subscriptionName: entry.subscriptionName,
			prompt: entry.prompt,
			outputPrompt: entry.outputPrompt,
			cliOutput: entry.cliOutput,
			action: entry.action,
			command: entry.command,
			chainDepth: entry.chainDepth,
			queuedAt: entry.queuedAt,
			chainRootId: entry.chainRootId,
			parentEventId: entry.parentEventId,
			autoRun: entry.autoRun,
			notify: entry.notify,
			turnSettings: entry.turnSettings,
			...(entry.dispatchPolicy !== undefined ? { dispatchPolicy: entry.dispatchPolicy } : {}),
			...(entry.guardHeldUntil !== undefined ? { guardHeldUntil: entry.guardHeldUntil } : {}),
			...(drainedAt !== undefined ? { drainedAt } : {}),
		};
	}

	/**
	 * Attempt a phase transition on an active run.
	 * Returns the previous phase on success, or null if invalid
	 * (run not found, already finished, or already in target phase).
	 */
	function transitionRun(runId: string, toPhase: 'stopping' | 'finished'): RunPhase | null {
		const run = activeRuns.get(runId);
		if (!run || run.phase === 'finished' || run.phase === toPhase) return null;
		const from = run.phase;
		run.phase = toPhase;
		return from;
	}

	function drainQueue(sessionId: string): void {
		// The drain defers every queued event to the next start.
		if (draining) return;
		const queue = eventQueue.get(sessionId);
		if (!queue || queue.length === 0) return;

		const settings = deps.getSessionSettings(sessionId);
		const maxGlobalConcurrent = getEffectiveGlobalMaxConcurrent(settings);
		const timeoutMs = (settings?.timeout_minutes ?? 30) * 60 * 1000;
		const sessionName = getSessionName(sessionId);
		const lanes: RunLane[] =
			settings?.max_concurrent_commands !== undefined ? ['prompt', 'command'] : ['prompt'];
		const laneFull = (lane: RunLane): boolean =>
			(laneCounter(lane).get(sessionId) ?? 0) >= laneCap(settings, lane);

		// Index scan (not a head-only shift): the lane and same-root guards below
		// may skip over a blocked entry to dispatch a later one, so we walk the
		// queue and splice out whatever we consume rather than always taking
		// queue[0].
		let earliestRetryAfterMs: number | undefined;
		let i = 0;
		while (i < queue.length) {
			if (lanes.every(laneFull)) break;
			if (maxGlobalConcurrent !== undefined && getTotalActiveRunCount() >= maxGlobalConcurrent) {
				break;
			}

			const entry = queue[i];
			if (isDurableCueEvent(entry.event) && deps.canDrainSession?.(sessionId) === false) {
				i++;
				continue;
			}
			const ageMs = Date.now() - Math.max(entry.queuedAt, entry.guardHeldUntil ?? 0);

			// Check for stale events
			if (!isDurableCueEvent(entry.event) && ageMs > timeoutMs) {
				queue.splice(i, 1);
				releaseQueuedChainSlot(entry);
				const ageMinutes = Math.round(ageMs / 60000);
				// Remove the persisted copy - this runtime drain path is the
				// second half of the stale-drop handling (restore has its own).
				if (entry.persistId) deps.queuePersistence?.remove(entry.persistId);
				// Record the dropped event to the activity log so users can see
				// *why* their queued run never fired - previously these events
				// disappeared with only a log line, making it look like a bug.
				recordDroppedEntry(sessionId, entry, { queuedForMs: ageMs });
				// Emit as `queueDropped` (stale reason) rather than `runFinished`
				// with status: 'timeout'. Previously this path incremented
				// `runsTimedOut` via the metric interceptor, confounding real
				// runtime timeouts with queue-drain staleness. The DB row
				// still records status: 'timeout' so the user-facing activity
				// log shows the same symbol as before - only the internal
				// metric accounting differs.
				deps.onLog(
					'cue',
					`[CUE] Dropping stale queued event for "${sessionName}" (queued ${ageMinutes}m ago) - recorded as timeout in activity log`,
					{
						type: 'queueDropped',
						sessionId,
						count: 1,
						reason: 'stale',
					} satisfies CueLogPayload
				);
				continue;
			}

			// Lane guard: an entry whose lane is full stays queued, but it must
			// not hold back a later entry bound for the other lane (a queued
			// command behind a queued prompt while the prompt slot is busy).
			const entryLane = laneFor(settings, entry.action);
			if (laneFull(entryLane)) {
				i++;
				continue;
			}

			// Same-root overlap guard: if another run of this exact root
			// subscription is still active, leave the entry queued and try the
			// next one. A different subscription can still claim the free slot;
			// this entry drains when its in-flight sibling finishes.
			const entryRootKey = rootKeyFor(sessionId, entry.subscriptionName, entry.chainDepth);
			if (entryRootKey && activeRootKeys.has(entryRootKey)) {
				i++;
				continue;
			}

			const guardHit = checkExecutionAdmissionGuards(
				sessionId,
				entry.subscriptionName,
				entry.event,
				settings,
				entry.dispatchPolicy,
				entry.action,
				entry.command,
				entry.pipelineName,
				entry.guardHeldUntil !== undefined
			);
			if (guardHit) {
				const retryAfterMs = timedRetryMs(guardHit);
				if (retryAfterMs !== undefined) {
					if (earliestRetryAfterMs === undefined || retryAfterMs < earliestRetryAfterMs) {
						earliestRetryAfterMs = retryAfterMs;
					}
					const firstHold = entry.guardHeldUntil === undefined;
					entry.guardHeldUntil = Date.now() + retryAfterMs;
					// Keep the hold across a restart, so restore does not drop it as stale.
					if (firstHold && entry.persistId) {
						deps.queuePersistence?.persist(sessionId, entry.persistId, toPersistableEntry(entry));
					}
					// A waiver granted after this entry queued can lift the guard; let
					// the engine look for one instead of holding until the window ends.
					reportGuardHold(sessionId, entry, guardHit.guardKind, guardHit.reason);
					i++;
					continue;
				}
				// Untimed guard hit (no finite positive retryAfterMs): never leave the
				// entry stranded silently in the queue. Remove it from the queue and
				// persistence, then record the block.
				queue.splice(i, 1);
				releaseQueuedChainSlot(entry);
				if (entry.persistId) deps.queuePersistence?.remove(entry.persistId);
				handleUntimedGuardBlock(sessionId, sessionName, entry, guardHit.guardKind, guardHit.reason);
				continue;
			}

			// Dispatch the queued event. Remove from the queue and its persisted
			// row first - the dispatch promise may outlive another drain/reset
			// cycle and we must not leave a ghost row referencing an in-flight run.
			queue.splice(i, 1);
			if (!authorizePluginCueEvent(entry.event, sessionId, entry.subscriptionName)) {
				releaseQueuedChainSlot(entry);
				if (entry.persistId) deps.queuePersistence?.remove(entry.persistId);
				continue;
			}
			// Re-enforce live `max_chain_depth` before launching a queued descendant so
			// tightening the preset or owner depth limit after enqueueing takes effect
			// before the queued run starts.
			if ((entry.chainDepth ?? 0) > 0) {
				const maxChainDepth = getEffectiveMaxChainDepth(settings);
				if ((entry.chainDepth ?? 0) >= maxChainDepth) {
					releaseQueuedChainSlot(entry);
					if (entry.persistId) deps.queuePersistence?.remove(entry.persistId);
					deps.onLog(
						'error',
						`[CUE] Max chain depth (${maxChainDepth}) exceeded - aborting queued run for "${entry.subscriptionName}" to prevent infinite loop`
					);
					continue;
				}
			}
			// Re-enforce `max_chain_runs` against the live cap before launch for both
			// reserved and unreserved queued descendants. A preset downgrade or lower
			// `max_chain_runs` setting must take effect before queued work starts,
			// excluding this entry's own reservation (and other queued reservations)
			// so queued runs that still fit the live cap launch in FIFO order while
			// only those exceeding it are blocked.
			if (deps.runtimeGuards && entry.chainRootId) {
				const approvedMaxChain = resolveActiveApprovedGuard(entry.event) === 'max_chain_runs';
				if (!approvedMaxChain) {
					const maxChainRuns = getEffectiveMaxChainRuns(settings);
					if (entry.chainSlotReserved) {
						releaseQueuedChainSlot(entry);
					}
					const otherReserved: Array<{ queued: QueuedEvent; ownerSessionId: string }> = [];
					for (const [queuedSessionId, sessionQueue] of eventQueue) {
						for (const queued of sessionQueue) {
							if (queued.chainRootId === entry.chainRootId && queued.chainSlotReserved) {
								releaseQueuedChainSlot(queued);
								otherReserved.push({ queued, ownerSessionId: queuedSessionId });
							}
						}
					}
					const chainDecision = deps.runtimeGuards.tryConsumeChainRun(
						entry.chainRootId,
						maxChainRuns
					);
					for (const { queued, ownerSessionId } of otherReserved) {
						const queuedMaxChainRuns =
							ownerSessionId === sessionId
								? maxChainRuns
								: getEffectiveMaxChainRuns(deps.getSessionSettings(ownerSessionId));
						if (
							deps.runtimeGuards.tryConsumeChainRun(entry.chainRootId, queuedMaxChainRuns).allowed
						) {
							queued.chainSlotReserved = true;
						}
					}
					if (!chainDecision.allowed) {
						const reason =
							chainDecision.reason ??
							`Chain "${entry.chainRootId}" reached max_chain_runs (${maxChainRuns})`;
						deps.onLog('error', `[CUE] "${entry.subscriptionName}" blocked: ${reason}`);
						if (entry.persistId) deps.queuePersistence?.remove(entry.persistId);
						handleUntimedGuardBlock(sessionId, sessionName, entry, 'max_chain_runs', reason);
						continue;
					}
				}
			}
			entry.chainSlotReserved = false;
			if (entry.persistId && !isDurableCueEvent(entry.event))
				deps.queuePersistence?.remove(entry.persistId);
			launchDispatchedRun(
				sessionId,
				entryLane,
				entry,
				entry.persistId && isDurableCueEvent(entry.event) ? entry.persistId : undefined
			);
		}

		// Clean up empty queue or schedule a wakeup when an entry is held by a timed guard.
		if (queue.length === 0) {
			eventQueue.delete(sessionId);
			clearGuardWakeup(sessionId);
		} else if (earliestRetryAfterMs !== undefined) {
			scheduleGuardWakeup(sessionId, earliestRetryAfterMs);
		}
	}

	type DispatchPayload = Pick<
		QueuedEvent,
		| 'event'
		| 'subscriptionName'
		| 'pipelineName'
		| 'prompt'
		| 'outputPrompt'
		| 'cliOutput'
		| 'action'
		| 'command'
		| 'chainDepth'
		| 'chainRootId'
		| 'parentEventId'
		| 'notify'
		| 'autoRun'
		| 'turnSettings'
		| 'dispatchPolicy'
	>;

	function toGuardHit(
		sessionId: string,
		entry: DispatchPayload,
		guardKind: CueRuntimeGuardHit['guardKind'],
		reason: string
	): CueRuntimeGuardHit {
		return {
			guardKind,
			reason,
			sessionId,
			subscriptionName: entry.subscriptionName,
			pipelineName: entry.pipelineName,
			event: entry.event,
			prompt: entry.prompt,
			outputPrompt: entry.outputPrompt,
			cliOutput: entry.cliOutput,
			action: entry.action,
			command: entry.command,
			chainDepth: entry.chainDepth,
			chainRootId: entry.chainRootId,
			parentEventId: entry.parentEventId,
			notify: entry.notify,
			autoRun: entry.autoRun,
			turnSettings: entry.turnSettings,
			dispatchPolicy: entry.dispatchPolicy,
		};
	}

	function launchDispatchedRun(
		sessionId: string,
		lane: RunLane,
		entry: DispatchPayload,
		durablePersistId?: string
	): void {
		deps.runtimeGuards?.recordSubscriptionRunStart(
			subscriptionGuardKey(
				entry.dispatchPolicy?.sourceSessionId ?? sessionId,
				entry.subscriptionName
			)
		);
		claimLaneSlot(sessionId, lane);
		const execution = doExecuteCueRun(
			sessionId,
			entry.prompt,
			entry.event,
			entry.subscriptionName,
			entry.pipelineName,
			entry.outputPrompt,
			entry.chainDepth,
			entry.cliOutput,
			entry.action,
			entry.command,
			entry.chainRootId,
			entry.parentEventId,
			entry.notify,
			entry.autoRun,
			entry.turnSettings,
			lane,
			entry.dispatchPolicy
		);
		if (durablePersistId) {
			void execution.then(
				() => deps.queuePersistence?.remove(durablePersistId),
				() => deps.queuePersistence?.remove(durablePersistId)
			);
		}
	}

	function clearInMemoryRuns(): void {
		burstLog.flush();
		clearAllGuardWakeups();
		for (const [runId, run] of activeRuns) {
			cancelLaunch(runId, run);
			deps.onAllowSleep?.(`cue:run:${runId}`);
		}
		activeRuns.clear();
		activeRunCount.clear();
		activeCommandRunCount.clear();
		activeRootKeys.clear();
	}

	/**
	 * Handle an untimed runtime guard denial for accepted/queued work: the owner
	 * records the block, or this records the drop when no owner is wired, so the
	 * entry neither starts unguarded nor strands silently in the queue.
	 */
	function handleUntimedGuardBlock(
		sessionId: string,
		sessionName: string,
		entry: DispatchPayload,
		guardKind: CueRuntimeGuardHit['guardKind'],
		reason: string
	): void {
		if (deps.onRuntimeGuardHit) {
			deps.onRuntimeGuardHit(toGuardHit(sessionId, entry, guardKind, reason));
		} else {
			recordDroppedEntry(sessionId, entry, {
				reason: 'runtime-guard',
				guardKind,
				guardReason: reason,
			});
			deps.onLog(
				'warn',
				`[CUE] Dropped queued event for "${sessionName}" ("${entry.subscriptionName}") blocked by untimed runtime guard (${guardKind}): ${reason}`
			);
		}
	}

	/**
	 * Record a queued event that will never run. The row is born finalized as
	 * `timeout` (no running→timeout flip), with `droppedFromQueue` and `details`
	 * merged into the event payload so the activity log can say why.
	 */
	function recordDroppedEntry(
		sessionId: string,
		entry: Pick<
			QueuedEvent,
			'event' | 'subscriptionName' | 'pipelineName' | 'chainRootId' | 'parentEventId'
		>,
		details: Record<string, unknown>
	): void {
		const droppedRunId = crypto.randomUUID();
		safeRecordCueEvent({
			id: droppedRunId,
			type: entry.event.type,
			triggerName: entry.event.triggerName,
			sessionId,
			subscriptionName: entry.subscriptionName,
			status: 'timeout',
			payload: JSON.stringify({
				...entry.event.payload,
				droppedFromQueue: true,
				...details,
			}),
			...buildLineageColumns({
				runId: droppedRunId,
				chainRootId: entry.chainRootId,
				parentEventId: entry.parentEventId,
				pipelineName: entry.pipelineName,
			}),
		});
	}

	/**
	 * Phase 01 - assemble the three additive `cue_events` columns. Returns
	 * `{ pipelineId, chainRootId, parentEventId }` set to live values when
	 * `getUsageStatsEnabled()` is true, or all-null when disabled (so the
	 * row's stats lineage stays NULL even when we have the data in memory).
	 * Centralized so every safeRecordCueEvent call site honors the same gate
	 * without duplicating the conditional.
	 */
	function buildLineageColumns(args: {
		runId: string;
		chainRootId?: string;
		parentEventId?: string;
		pipelineName?: string;
	}): { pipelineId: string | null; chainRootId: string | null; parentEventId: string | null } {
		if (!deps.getUsageStatsEnabled?.()) {
			return { pipelineId: null, chainRootId: null, parentEventId: null };
		}
		// Root events use their own runId as the chain root; descendants
		// inherit via the explicit chainRootId arg.
		const effectiveChainRootId = args.chainRootId ?? args.runId;
		return {
			pipelineId: args.pipelineName ?? null,
			chainRootId: effectiveChainRootId,
			parentEventId: args.parentEventId ?? null,
		};
	}

	async function doExecuteCueRun(
		sessionId: string,
		prompt: string,
		event: CueEvent,
		subscriptionName: string,
		pipelineName: string | undefined,
		outputPrompt?: string,
		chainDepth?: number,
		cliOutput?: { target: string },
		action?: CueSubscription['action'],
		command?: CueCommand,
		incomingChainRootId?: string,
		parentEventId?: string,
		notify?: CueNotifyConfig,
		autoRun?: CueAutoRunConfig,
		turnSettings?: CueTurnSettings,
		lane: RunLane = 'prompt',
		dispatchPolicy?: CueDispatchPolicyContext
	): Promise<void> {
		if (!authorizePluginCueEvent(event, sessionId, subscriptionName)) {
			releaseLaneSlot(sessionId, lane);
			return;
		}
		const sessionName = getSessionName(sessionId);
		const settings = deps.getSessionSettings(sessionId);
		const runId = crypto.randomUUID();
		const abortController = new AbortController();
		// Snapshot the chain root identity at run-start: descendants inherit it
		// from the dispatching parent; roots become their own root id. Held on
		// ActiveRun so the completion notification can propagate it to the
		// next run in the chain.
		const effectiveChainRootId = incomingChainRootId ?? runId;
		// Reserve slot #1 of a newly created root chain so descendant dispatches
		// sharing `effectiveChainRootId` count accurately against `max_chain_runs`.
		if (!incomingChainRootId && deps.runtimeGuards) {
			const maxChainRuns = getEffectiveMaxChainRuns(settings);
			deps.runtimeGuards.tryConsumeChainRun(effectiveChainRootId, maxChainRuns);
		}

		const result: CueRunResult = {
			runId,
			sessionId,
			sessionName,
			subscriptionName,
			pipelineName,
			event,
			status: 'running',
			stdout: '',
			stderr: '',
			exitCode: null,
			durationMs: 0,
			startedAt: new Date().toISOString(),
			endedAt: '',
		};

		const markAuthorityStopped = (): false => {
			result.status = 'stopped';
			result.stdout = '';
			result.stderr = '';
			return false;
		};

		const retainAuthority = (): boolean =>
			authorizePluginCueEvent(event, sessionId, subscriptionName) ? true : markAuthorityStopped();

		let executorMayHaveStarted = false;
		const prepareAndRetainAuthority = async () => {
			if (!(await preparePluginCueEvent(event, sessionId, subscriptionName, true, runId))) {
				return markAuthorityStopped();
			}
			return !abortController.signal.aborted && retainAuthority();
		};
		const isPluginEvent = event.type === 'plugin.event';
		const finalizeOrphanedRun = (
			status: CueRunResult['status'],
			providerSessionId: string | null | undefined,
			infoSource: Pick<CueRunResult, 'status' | 'exitCode' | 'stdout' | 'stderr' | 'usage'>,
			logDetail: string
		) => {
			safeUpdateCueEventStatus(
				runId,
				status,
				providerSessionId,
				completionInfoFromResult(infoSource)
			);
			deps.onLog(
				'cue',
				`[CUE] Run "${subscriptionName}" ${logDetail} (${status}), result discarded`,
				{
					type: 'runFinished',
					runId,
					sessionId,
					subscriptionName,
					status,
				} satisfies CueLogPayload
			);
		};

		// Claim the self-overlap guard for root triggers, synchronously before
		// the first await, so any concurrent admit/drain sees this run as active
		// and serializes a same-root sibling instead of overlapping it. Released
		// on completion (finally) and on stopRun.
		const myRootKey = rootKeyFor(sessionId, subscriptionName, chainDepth);
		if (myRootKey) activeRootKeys.add(myRootKey);

		activeRuns.set(runId, {
			result,
			abortController,
			phase: 'running',
			lane,
			chainRootId: effectiveChainRootId,
			rootKey: myRootKey ?? undefined,
		});
		if (event.type === 'agent.idle') noteIdleChainRoot(effectiveChainRootId);
		deps.onPreventSleep?.(`cue:run:${runId}`);
		const timeoutMs = (settings?.timeout_minutes ?? 30) * 60 * 1000;
		const parentLineage = buildLineageColumns({
			runId,
			chainRootId: incomingChainRootId,
			parentEventId,
			pipelineName,
		});
		const eventPolicyReceiptId =
			typeof event.payload?.policyReceiptId === 'string' ? event.payload.policyReceiptId : null;
		const eventPolicyId =
			typeof event.payload?.policyId === 'string' ? event.payload.policyId : null;
		const policySessionId = dispatchPolicy?.sourceSessionId ?? sessionId;
		const persistedEventPayload = {
			...(event.payload ?? {}),
			policyOwnerSessionId: policySessionId,
		};
		safeRecordCueEvent({
			id: runId,
			type: event.type,
			triggerName: event.triggerName,
			sessionId,
			subscriptionName,
			status: 'running',
			payload: JSON.stringify(persistedEventPayload),
			...parentLineage,
			...(eventPolicyReceiptId ? { policyReceiptId: eventPolicyReceiptId } : {}),
			...(eventPolicyId ? { policyId: eventPolicyId } : {}),
		});
		deps.onLog('cue', `[CUE] Run started: ${subscriptionName}`, {
			type: 'runStarted',
			runId,
			sessionId,
			subscriptionName,
			...(pipelineName ? { pipelineId: pipelineName } : {}),
		} satisfies CueLogPayload);
		deps.onRunStarted?.({ runId, sessionId, subscriptionName });

		let mainUsageRecorded = false;
		try {
			if (isPluginEvent ? !(await prepareAndRetainAuthority()) : !retainAuthority()) return;
			executorMayHaveStarted = true;
			const liveSub = deps.getSubscription?.(policySessionId, subscriptionName);
			const liveSettings = deps.getSessionSettings(policySessionId);
			const sourceProjectRoot =
				dispatchPolicy?.sourceProjectRoot ??
				deps.getSessions().find((s) => s.id === policySessionId)?.projectRoot;
			const effectivePermissionMode = resolveEffectivePermissionMode(
				liveSub,
				dispatchPolicy?.permissionMode,
				event.type
			);
			const effectiveWebhookBodyMaxChars =
				dispatchPolicy?.webhookBodyMaxChars ?? liveSub?.webhook_body_max_chars;
			const effectiveSusfactorEnabled =
				dispatchPolicy?.susfactorEnabled ?? liveSettings?.susfactor_enabled;
			const effectiveSusfactorMaxChars =
				dispatchPolicy?.susfactorMaxChars ?? liveSettings?.susfactor_max_chars;
			const effectiveDispatchPolicy: CueDispatchPolicyContext | undefined = dispatchPolicy
				? (() => {
						const { permissionMode: _staleMode, ...rest } = dispatchPolicy;
						return {
							...rest,
							...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
						};
					})()
				: undefined;
			const runPolicyHints = {
				...(dispatchPolicy?.sourceSessionId
					? { sourceSessionId: dispatchPolicy.sourceSessionId }
					: {}),
				...(sourceProjectRoot ? { sourceProjectRoot } : {}),
				...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
				...(effectiveWebhookBodyMaxChars !== undefined
					? { webhookBodyMaxChars: effectiveWebhookBodyMaxChars }
					: {}),
				...(effectiveSusfactorEnabled !== undefined
					? { susfactorEnabled: effectiveSusfactorEnabled }
					: {}),
				...(effectiveSusfactorMaxChars !== undefined
					? { susfactorMaxChars: effectiveSusfactorMaxChars }
					: {}),
				...(effectiveDispatchPolicy !== undefined
					? { dispatchPolicy: effectiveDispatchPolicy }
					: {}),
			};
			const runResult = await deps.onCueRun({
				runId,
				sessionId,
				prompt,
				subscriptionName,
				...(pipelineName !== undefined ? { pipelineName } : {}),
				...(outputPrompt !== undefined ? { outputPrompt } : {}),
				...(cliOutput !== undefined ? { cliOutput } : {}),
				...(chainDepth !== undefined ? { chainDepth } : {}),
				...(incomingChainRootId !== undefined ? { chainRootId: incomingChainRootId } : {}),
				...(parentEventId !== undefined ? { parentEventId } : {}),
				event,
				timeoutMs,
				action,
				command,
				notify,
				autoRun,
				turnSettings,
				...runPolicyHints,
				signal: abortController.signal,
			});
			if (runResult.executionStarted === false) executorMayHaveStarted = false;
			if (isPluginEvent ? !(await prepareAndRetainAuthority()) : !retainAuthority()) {
				if (!activeRuns.has(runId))
					safeUpdateCueEventStatus(
						runId,
						'stopped',
						runResult.providerSessionId,
						completionInfoFromResult(result)
					);
				return;
			}
			if (!activeRuns.has(runId)) {
				const stoppedByDrain = drainStoppedRuns.delete(runId);
				const finalStatus = stoppedByDrain ? 'stopped' : runResult.status;
				finalizeOrphanedRun(
					finalStatus,
					runResult.providerSessionId,
					{ ...runResult, status: finalStatus },
					'completed after engine stop - status recorded'
				);
				return;
			}
			result.status = runResult.status;
			result.stdout = runResult.stdout;
			result.stderr = runResult.stderr;
			result.exitCode = runResult.exitCode;
			// An accepted `action: autorun` launch: the Auto Run it started is going
			// now, and its end will name this run. Announced here, at acceptance, and
			// not when this run finishes: an output prompt still runs below, and a
			// short Auto Run could end before it does.
			if (action === 'autorun' && runResult.status === 'completed') {
				deps.onAutoRunLaunched?.({
					runId,
					chainDepth: chainDepth ?? 0,
					chainRootId: effectiveChainRootId,
				});
			}
			// Carry the main task's provider session id and stream-parsed usage
			// for token attribution. The output-prompt phase (below) overwrites
			// stdout but NOT these - it records its own session id/usage on its
			// own event row (outputRunId).
			result.providerSessionId = runResult.providerSessionId;
			// Usage follows the same rule: this is the MAIN task's, and the
			// output phase does not fold its tokens in here.
			result.usage = runResult.usage;
			if (deps.runtimeGuards && result.usage) {
				deps.runtimeGuards.recordUsage(extractRunBudgetContribution(result.usage));
				mainUsageRecorded = true;
			}

			// Execute output prompt if the main task succeeded and an output prompt is configured.
			// Skipped for `action: command` runs - output_prompt is an AI follow-up, not a
			// shell/cli concept.
			if (outputPrompt && result.status === 'completed' && action !== 'command') {
				deps.onLog(
					'cue',
					`[CUE] "${subscriptionName}" executing output prompt for downstream handoff`
				);

				// Compute the sliced output ONCE - used for both the recorded
				// payload's sourceOutput and the context prompt below. Honors
				// subscription-configured `max_output_chars` / `source_output_max_chars`.
				const outputMaxChars = resolveSourceOutputMaxChars(
					dispatchPolicy?.sourceOutputMaxChars !== undefined
						? { source_output_max_chars: dispatchPolicy.sourceOutputMaxChars }
						: liveSub
				);
				const slicedOutput = sliceHeadByChars(result.stdout, outputMaxChars);

				const outputRunId = crypto.randomUUID();
				// Plugin provenance authenticates the exact opaque metadata. Agent output
				// belongs in the output prompt/result, never in the authenticated event payload.
				const outputEvent: CueEvent = isDurableCueEvent(event)
					? event
					: {
							...event,
							id: crypto.randomUUID(),
							payload: {
								...event.payload,
								sourceOutput: slicedOutput,
								outputPromptPhase: true,
							},
						};

				// Output-prompt phase is logically a child of the parent run:
				// inherit the same chain root, point parent at the parent run.
				// This keeps stats queries that walk by chain_root_id from
				// orphaning the second leg of a two-phase run.
				const outputLineage = buildLineageColumns({
					runId: outputRunId,
					chainRootId: effectiveChainRootId,
					parentEventId: runId,
					pipelineName,
				});
				safeRecordCueEvent({
					id: outputRunId,
					type: event.type,
					triggerName: event.triggerName,
					sessionId,
					subscriptionName: `${subscriptionName}:output`,
					status: 'running',
					payload: JSON.stringify(outputEvent.payload),
					...outputLineage,
				});

				// Track the output prompt's process ID so stopRun can kill it
				const run = activeRuns.get(runId);
				if (run) run.processRunId = outputRunId;

				const contextPrompt = `${outputPrompt}\n\n---\n\nContext from completed task:\n${slicedOutput}`;
				// Wrap the output-prompt phase in try/finally so the DB row is
				// ALWAYS finalized - even if both the run and the status-update
				// call fail. Without this, a double-failure leaves the row
				// stuck at `running` and the activity log shows a phantom run.
				let outputResult: CueRunResult | undefined;
				let outputStatus: CueRunResult['status'] = 'failed';
				try {
					if (isPluginEvent ? !(await prepareAndRetainAuthority()) : !retainAuthority()) {
						outputStatus = 'stopped';
						return;
					}
					const startedBeforeOutput = executorMayHaveStarted;
					executorMayHaveStarted = true;
					outputResult = await deps.onCueRun({
						runId: outputRunId,
						sessionId,
						prompt: contextPrompt,
						subscriptionName: `${subscriptionName}:output`,
						...(pipelineName !== undefined ? { pipelineName } : {}),
						...(chainDepth !== undefined ? { chainDepth } : {}),
						chainRootId: effectiveChainRootId,
						parentEventId: runId,
						event: outputEvent,
						timeoutMs,
						// Same agent, same subscription: the follow-up runs on the
						// model the subscription chose for the main task.
						turnSettings,
						...runPolicyHints,
						// The same signal: a stop during this phase cancels its launch too.
						signal: abortController.signal,
					});
					if (outputResult.executionStarted === false) executorMayHaveStarted = startedBeforeOutput;
					if (isPluginEvent ? !(await prepareAndRetainAuthority()) : !retainAuthority()) {
						outputStatus = 'stopped';
						outputResult = { ...outputResult, status: 'stopped', stdout: '', stderr: '' };
						return;
					}
					outputStatus = outputResult.status;
				} finally {
					// Charge output-phase model usage to the daily budget guard
					// regardless of whether the output phase succeeded or failed.
					if (deps.runtimeGuards && outputResult?.usage) {
						deps.runtimeGuards.recordUsage(extractRunBudgetContribution(outputResult.usage));
					}
					// Use the raw (throwing) updateCueEventStatus with our own
					// try/catch so the Sentry `operation` tag is specific to
					// this call site - distinguishing "output-phase finalize
					// failed" from generic "status update failed" when
					// triaging reports. The `safe*` wrappers tag everything
					// as `safeUpdateCueEventStatus`, which is too coarse to
					// tell this failure mode apart from a normal run update.
					try {
						updateCueEventStatus(
							outputRunId,
							outputStatus,
							outputResult?.providerSessionId,
							outputResult ? completionInfoFromResult(outputResult) : undefined
						);
					} catch (finalizeErr) {
						captureException(finalizeErr, {
							operation: 'cue:finalizeOutputRunStatus',
							outputRunId,
							outputStatus,
						});
					}
				}

				if (!activeRuns.has(runId)) {
					finalizeOrphanedRun(
						result.status,
						result.providerSessionId,
						result,
						'output phase completed after engine stop - parent status recorded'
					);
					return;
				}

				if (outputResult && outputResult.status === 'completed') {
					result.stdout = outputResult.stdout;
				} else {
					deps.onLog(
						'cue',
						`[CUE] "${subscriptionName}" output prompt failed (${outputStatus}), using main task output`
					);
				}
			}

			if (isPluginEvent ? !(await prepareAndRetainAuthority()) : !retainAuthority()) return;

			// Phase 3: legacy cli_output delivery - shell out to maestro-cli dispatch.
			// New code should use a downstream `action: command` subscription with
			// `command.mode: 'cli'` instead; this path remains for YAML files that
			// haven't been re-saved through the editor yet. Skipped for command actions
			// (the action itself is the work, not a side effect).
			if (cliOutput && result.status === 'completed' && action !== 'command') {
				if (abortController.signal.aborted || !activeRuns.has(runId)) {
					return;
				}
				deps.onLog(
					'cue',
					`[CUE] "${subscriptionName}" Phase 3: delivering CLI output to target="${cliOutput.target}" (stdout length=${result.stdout.length})`
				);
				try {
					const cueContext = buildCueTemplateContext(
						event,
						{ name: subscriptionName, event: event.type, enabled: true, prompt: '' },
						runId
					);
					const templateContext: TemplateContext = {
						session: {
							id: sessionId,
							name: sessionName,
							toolType: '',
							cwd: '',
						},
						cue: cueContext,
					};
					const resolvedTarget = substituteTemplateVariables(
						cliOutput.target,
						templateContext
					).trim();
					if (!resolvedTarget) {
						deps.onLog(
							'warn',
							`[CUE] "${subscriptionName}" CLI output target resolved to empty string (raw="${cliOutput.target}") - skipping delivery`
						);
					} else {
						const routeRequest: CueCliRouteSupportRequest = {
							sessionId,
							target: resolvedTarget,
							subscriptionName,
							runId,
						};
						const baseAdmission = cueCliRouteSupport(routeRequest);
						const admission = baseAdmission.supported
							? (deps.cueCliRouteSupport?.(routeRequest) ?? baseAdmission)
							: baseAdmission;
						if (!admission.supported) {
							deps.onLog(
								'warn',
								`[CUE] "${subscriptionName}" CLI output delivery refused by admission: ${admission.reason ?? 'CLI route unsupported'}`
							);
						} else {
							if (
								abortController.signal.aborted ||
								!activeRuns.has(runId) ||
								(isPluginEvent ? !(await prepareAndRetainAuthority()) : !retainAuthority())
							)
								return;
							// Track the Phase 3 CLI process under `runId` so Process Monitor
							// lists it and `stopRun(runId)` / `stopAll()` / `drain()` reach it.
							const activeRun = activeRuns.get(runId);
							if (activeRun) activeRun.processRunId = runId;
							const sendResult = await runMaestroCliSend(
								resolvedTarget,
								result.stdout,
								dispatchPolicy?.cliSendTimeoutMs ?? liveSub?.cli_send_timeout_ms,
								runId,
								undefined,
								{
									signal: abortController.signal,
									isServerMode: deps.isServerMode,
									extraEnv: buildCallerIdentityEnv(sessionId),
								}
							);
							if (
								abortController.signal.aborted ||
								!activeRuns.has(runId) ||
								sendResult.cancelled ||
								(isPluginEvent ? !(await prepareAndRetainAuthority()) : !retainAuthority())
							)
								return;
							if (!sendResult.ok) {
								throw new Error(
									`CLI exited with code ${sendResult.exitCode}: ${sendResult.stderr}`
								);
							}
							deps.onLog(
								'cue',
								`[CUE] "${subscriptionName}" CLI output delivered to ${resolvedTarget}`
							);
						}
					}
				} catch (cliError) {
					if (
						abortController.signal.aborted ||
						!activeRuns.has(runId) ||
						(isPluginEvent ? !(await prepareAndRetainAuthority()) : !retainAuthority())
					)
						return;
					captureException(cliError, {
						operation: 'cue:cliOutputDelivery',
						subscriptionName,
						target: cliOutput.target,
					});
					deps.onLog(
						'warn',
						`[CUE] "${subscriptionName}" CLI output delivery failed: ${errorText(cliError)}`
					);
				}
			} else if (cliOutput && result.status !== 'completed') {
				deps.onLog(
					'cue',
					`[CUE] "${subscriptionName}" Phase 3 skipped: run status="${result.status}" (not completed)`
				);
			}
		} catch (error) {
			if (!activeRuns.has(runId)) {
				return;
			}
			result.status = 'failed';
			result.stderr = errorText(error);
		} finally {
			try {
				await finishPluginCueEvent(event, runId, executorMayHaveStarted);
			} catch {
				// A missing ACK never reopens a claimed event. Preserve uncertainty.
			}
			try {
				// A stopped run's launch has returned: nothing of it is left to spawn.
				unsettledStoppedRuns.delete(runId);
				drainStoppedRuns.delete(runId);
				// Only clean up if the run is still tracked. If it was already removed
				// (by stopRun or reset), that caller handled its own cleanup.
				if (activeRuns.has(runId)) {
					// Natural completion - set final timing and perform all cleanup
					result.endedAt = new Date().toISOString();
					result.durationMs = Date.now() - new Date(result.startedAt).getTime();

					if (
						event.type === 'plugin.event' &&
						!(await preparePluginCueEvent(event, sessionId, subscriptionName))
					) {
						markAuthorityStopped();
					}
					retainAuthority();
					if (activeRuns.has(runId)) {
						transitionRun(runId, 'finished');
						activeRuns.delete(runId);
						deps.onAllowSleep?.(`cue:run:${runId}`);

						releaseLaneSlot(sessionId, lane);
						// Release the self-overlap guard BEFORE draining so a same-root
						// sibling that was held back can now be admitted by drainQueue.
						if (myRootKey) activeRootKeys.delete(myRootKey);

						// Update runtime guards (rolling 24h spend/token budget + circuit
						// breaker) BEFORE draining so a tripped breaker or exhausted budget
						// immediately halts queued follow-up runs.
						if (deps.runtimeGuards) {
							if (!mainUsageRecorded && result.usage) {
								const budgetSample = extractRunBudgetContribution(result.usage);
								deps.runtimeGuards.recordUsage(budgetSample);
							}
							const subKey = subscriptionGuardKey(sessionId, subscriptionName);
							const currentSettings = deps.getSessionSettings(sessionId);
							const rawCooldownMinutes = asPositiveFinite(
								currentSettings?.circuit_breaker_cooldown_minutes
							);
							const cooldownMs =
								rawCooldownMinutes !== undefined ? rawCooldownMinutes * 60_000 : undefined;
							const breakerOutcome = deps.runtimeGuards.recordRunOutcome(subKey, result.status, {
								failureThreshold:
									asAtLeastOneFinite(currentSettings?.circuit_breaker_failures) ??
									asAtLeastOneFinite(deps.getBoundaryPresetConfig?.().circuit_breaker_failures) ??
									DEFAULT_CIRCUIT_BREAKER_FAILURES,
								...(cooldownMs !== undefined ? { cooldownMs } : {}),
							});
							if (breakerOutcome.tripped) {
								deps.onLog(
									'error',
									`[CUE] "${subscriptionName}" auto-paused by circuit breaker after ${breakerOutcome.consecutiveFailures} consecutive failures`,
									{
										type: 'circuitBreakerTripped',
										sessionId,
										subscriptionName,
										consecutiveFailures: breakerOutcome.consecutiveFailures,
										cooldownUntil: breakerOutcome.cooldownUntil ?? Date.now(),
									} satisfies CueLogPayload
								);
								deps.onCircuitBreakerTripped?.({
									sessionId,
									subscriptionName,
									consecutiveFailures: breakerOutcome.consecutiveFailures,
									cooldownUntil: breakerOutcome.cooldownUntil,
								});
							}
						}

						drainQueuesAfterSlotRelease(sessionId);

						// Cleanup/drain callbacks can revoke too. Fence the FIRST terminal
						// write and status notification, not only the later chain callback.
						retainAuthority();
						try {
							updateCueEventStatus(
								runId,
								result.status,
								result.providerSessionId,
								completionInfoFromResult(result)
							);
						} catch (err) {
							deps.onLog('warn', `[CUE] Failed to update DB status for run ${runId}`);
							captureException(err, {
								operation: 'cue:updateEventStatus',
								runId,
								status: result.status,
							});
						}
						deps.onLog('cue', `[CUE] Run finished: ${subscriptionName} (${result.status})`, {
							type: 'runFinished',
							runId,
							sessionId,
							subscriptionName,
							status: result.status,
							...(pipelineName ? { pipelineId: pipelineName } : {}),
						} satisfies CueLogPayload);

						// Notify engine of completion (for activity log + chain propagation).
						// Forward this run's chainRootId so the engine can stamp it onto
						// the AgentCompletionData passed to the completion service -
						// the next run dispatched off this completion inherits the
						// same root identity (or this run's runId, if it was itself
						// a root).
						if (!retainAuthority()) {
							safeUpdateCueEventStatus(
								runId,
								'stopped',
								result.providerSessionId,
								completionInfoFromResult(result)
							);
						}
						if (result.status === 'stopped') deps.onRunStopped(result);
						else
							deps.onRunCompleted(
								sessionId,
								result,
								subscriptionName,
								chainDepth,
								effectiveChainRootId
							);
						// After onRunCompleted, which can queue this run's successors: a drain
						// waiting for idleness must see them before it persists the queue.
						notifyIfIdle();
					}
				}
			} finally {
				unsettledStoppedRuns.delete(runId);
				drainStoppedRuns.delete(runId);
				notifyIfIdle();
			}
		}
	}

	return {
		execute(
			sessionId: string,
			prompt: string,
			event: CueEvent,
			subscriptionName: string,
			outputPrompt?: string,
			chainDepth?: number,
			cliOutput?: { target: string },
			action?: CueSubscription['action'],
			command?: CueCommand,
			queuedAtOverride?: number,
			pipelineName?: string,
			chainRootId?: string,
			parentEventId?: string,
			notify?: CueNotifyConfig,
			autoRun?: CueAutoRunConfig,
			turnSettings?: CueTurnSettings,
			exemptFromQueueCap?: boolean,
			dispatchPolicy?: CueDispatchPolicyContext
		): void | boolean {
			if (!authorizePluginCueEvent(event, sessionId, subscriptionName)) return false;
			const settings = deps.getSessionSettings(sessionId);
			if (!draining && (chainDepth ?? 0) > 0) {
				const maxChainDepth = getEffectiveMaxChainDepth(settings);
				if ((chainDepth ?? 0) >= maxChainDepth) {
					deps.onLog(
						'error',
						`[CUE] Max chain depth (${maxChainDepth}) exceeded - aborting to prevent infinite loop`
					);
					return false;
				}
			}
			const lane = laneFor(settings, action);
			const maxConcurrent = laneCap(settings, lane);
			const maxGlobalConcurrent = getEffectiveGlobalMaxConcurrent(settings);
			const queueSize = settings?.queue_size ?? 0;
			// While draining, or for a deferred event restored after a drain, the
			// queue is a deferral rather than a buffer: never cap or drop it.
			const uncapped = draining || exemptFromQueueCap === true;
			const currentCount = laneCounter(lane).get(sessionId) ?? 0;
			const globalCount = getTotalActiveRunCount();
			const globalAtCap = maxGlobalConcurrent !== undefined && globalCount >= maxGlobalConcurrent;

			// Enforce runtime guards before starting (only skipped while actively
			// draining to defer incoming work for restart). A limit never asks: one
			// that reopens by itself holds the work in the queue with a wakeup timer,
			// and one that does not (the chain run cap) refuses it and records why.
			const dispatchEntry: DispatchPayload = {
				event,
				subscriptionName,
				pipelineName,
				prompt,
				outputPrompt,
				cliOutput,
				action,
				command,
				chainDepth,
				chainRootId,
				parentEventId,
				notify,
				autoRun,
				turnSettings,
				dispatchPolicy,
			};
			const reportGuardDenial = (
				guardKind: CueRuntimeGuardHit['guardKind'],
				reason: string
			): false => {
				if (exemptFromQueueCap === true) {
					handleUntimedGuardBlock(
						sessionId,
						getSessionName(sessionId),
						dispatchEntry,
						guardKind,
						reason
					);
				} else {
					deps.onRuntimeGuardHit?.(toGuardHit(sessionId, dispatchEntry, guardKind, reason));
				}
				return false;
			};

			let reservedChainRootId: string | undefined;
			let deferredGuardRetryAfterMs: number | undefined;
			const releaseReservedChain = () => {
				if (reservedChainRootId) {
					deps.runtimeGuards?.releaseChainRun(reservedChainRootId);
					reservedChainRootId = undefined;
				}
			};
			if (!draining && deps.runtimeGuards) {
				const guardHit = checkExecutionAdmissionGuards(
					sessionId,
					subscriptionName,
					event,
					settings,
					dispatchPolicy,
					action,
					command,
					pipelineName
				);
				if (guardHit) {
					const retryAfterMs = timedRetryMs(guardHit);
					// A drained entry was already accepted, so it is held even where a
					// new one is refused.
					const accepted = exemptFromQueueCap === true;
					const skipped = !accepted && isSkippableHeartbeatTick(event, guardHit.guardKind);
					if (
						retryAfterMs === undefined ||
						(deps.failClosedOnTimedGuards === true && !accepted && !skipped)
					) {
						return reportGuardDenial(guardHit.guardKind, guardHit.reason);
					}
					// A waiver that covers the limit lifts it for the work that follows,
					// and for this entry once it is queued.
					reportGuardHold(sessionId, dispatchEntry, guardHit.guardKind, guardHit.reason);
					if (skipped) return false;
					deferredGuardRetryAfterMs = retryAfterMs;
				}
				if (deferredGuardRetryAfterMs === undefined && chainRootId) {
					const approvedMaxChain = resolveActiveApprovedGuard(event) === 'max_chain_runs';
					const maxChainRuns = getEffectiveMaxChainRuns(settings);
					const chainDecision = approvedMaxChain
						? { allowed: true }
						: deps.runtimeGuards.tryConsumeChainRun(chainRootId, maxChainRuns);
					if (!chainDecision.allowed) {
						const reason =
							chainDecision.reason ??
							`Chain "${chainRootId}" reached max_chain_runs (${maxChainRuns})`;
						deps.onLog('error', `[CUE] "${subscriptionName}" blocked: ${reason}`);
						return reportGuardDenial('max_chain_runs', reason);
					}
					if (!approvedMaxChain) {
						reservedChainRootId = chainRootId;
					}
				}
			}

			// Self-overlap guard: a root trigger whose own subscription is already
			// running must queue and wait even when a concurrency slot is free.
			// This is the fix for "pipelines double-fire at max_concurrent > 1" -
			// the same trigger no longer overlaps itself and duplicates its
			// side effects. Different subscriptions are unaffected and still
			// parallelize up to max_concurrent.
			const incomingRootKey = rootKeyFor(sessionId, subscriptionName, chainDepth);
			const sameRootActive = incomingRootKey ? activeRootKeys.has(incomingRootKey) : false;

			if (
				draining ||
				deferredGuardRetryAfterMs !== undefined ||
				currentCount >= maxConcurrent ||
				globalAtCap ||
				sameRootActive
			) {
				// At concurrency limit (or blocked by an in-flight same-root run, or
				// an event held by a timed runtime guard) - queue the event.
				const sessionName = getSessionName(sessionId);

				// Note in the log when the queueing is purely due to the
				// self-overlap guard (a slot was free) so the wait isn't
				// mistaken for a concurrency-limit backlog.
				if (
					!draining &&
					deferredGuardRetryAfterMs === undefined &&
					sameRootActive &&
					currentCount < maxConcurrent
				) {
					logBurst(
						`${sessionId}:serializing:${subscriptionName}`,
						`[CUE] "${subscriptionName}" already running - serializing re-trigger (slot free, same-subscription overlap blocked)`
					);
				}

				const rejectIncoming = (burstKey: string, logMessage: string): false => {
					releaseReservedChain();
					deps.onQueueOverflow?.({
						sessionId,
						sessionName,
						subscriptionName,
						queuedAt: queuedAtOverride ?? Date.now(),
						outcome: 'incoming-rejected',
					});
					logBurst(burstKey, logMessage);
					return false;
				};

				// Held work must not push out work that could run, and a limit that
				// stays shut would raise a drop alert per event: skip it with a log.
				if (
					deferredGuardRetryAfterMs !== undefined &&
					!uncapped &&
					(eventQueue.get(sessionId)?.length ?? 0) >= queueSize
				) {
					logBurst(
						`${sessionId}:guard-skipped:${subscriptionName}`,
						`[CUE] Skipped "${subscriptionName}" for "${sessionName}": a limit is reached and the queue is full (queue_size=${queueSize})`
					);
					return false;
				}

				if (queueSize <= 0 && !uncapped) {
					return rejectIncoming(
						`${sessionId}:queue-disabled`,
						`[CUE] Queue disabled for "${sessionName}" (queue_size=${queueSize}), dropping incoming event`
					);
				}

				if (!eventQueue.has(sessionId)) {
					eventQueue.set(sessionId, []);
				}
				const queue = eventQueue.get(sessionId)!;

				if (queue.length >= queueSize && !uncapped) {
					const dropped = queue[0];
					if (isDurableCueEvent(event) || isDurableCueEvent(dropped.event)) {
						return rejectIncoming(
							`${sessionId}:durable-rejected`,
							`[CUE] Queue full for "${sessionName}" and durable admission prevents eviction, dropping incoming event`
						);
					}
					deps.onQueueOverflow?.({
						sessionId,
						sessionName,
						subscriptionName: dropped.subscriptionName,
						queuedAt: dropped.queuedAt,
						outcome: 'oldest-evicted',
					});
					// Remove the persisted row before shifting from memory so
					// persistence and in-memory stay in lockstep.
					if (dropped.persistId) deps.queuePersistence?.remove(dropped.persistId);
					releaseQueuedChainSlot(dropped);
					queue.shift();
					logBurst(
						`${sessionId}:oldest-evicted`,
						`[CUE] Queue full for "${sessionName}", dropping oldest event`
					);
				}

				const persistId = deps.queuePersistence ? crypto.randomUUID() : undefined;
				// Preserve the original queuedAt when the engine restores a
				// persisted row so the staleness check in drainQueue still
				// behaves correctly relative to the user's actual wait time.
				const queuedAt = queuedAtOverride ?? Date.now();
				const queuedEntry: QueuedEvent = {
					event,
					subscription: { name: subscriptionName, event: event.type, enabled: true, prompt },
					prompt,
					outputPrompt,
					subscriptionName,
					pipelineName,
					queuedAt,
					chainDepth,
					cliOutput,
					action,
					command,
					notify,
					autoRun,
					turnSettings,
					persistId,
					chainRootId,
					parentEventId,
					chainSlotReserved: reservedChainRootId !== undefined,
					...(deferredGuardRetryAfterMs !== undefined
						? { guardHeldUntil: Date.now() + deferredGuardRetryAfterMs }
						: {}),
					...(dispatchPolicy !== undefined ? { dispatchPolicy } : {}),
				};
				queue.push(queuedEntry);

				// Persist AFTER the in-memory push so the row appears only for
				// entries that actually made it into the live queue. Safe
				// wrappers mean a persist failure cannot break the live queue.
				if (deps.queuePersistence && persistId) {
					const persisted = deps.queuePersistence.persist(
						sessionId,
						persistId,
						toPersistableEntry(queuedEntry)
					);
					if (isDurableCueEvent(event) && persisted !== true) {
						queue.splice(queue.indexOf(queuedEntry), 1);
						deps.queuePersistence.remove(persistId);
						releaseQueuedChainSlot(queuedEntry);
						return false;
					}
				}

				if (isDurableCueEvent(event) && !deps.queuePersistence) {
					queue.splice(queue.indexOf(queuedEntry), 1);
					releaseQueuedChainSlot(queuedEntry);
					return false;
				}
				logBurst(
					`${sessionId}:${draining ? 'deferred' : deferredGuardRetryAfterMs !== undefined ? 'guard-deferred' : 'queued'}`,
					draining
						? `[CUE] Event deferred for "${sessionName}" (engine draining, ${queue.length} in queue)`
						: deferredGuardRetryAfterMs !== undefined
							? `[CUE] "${subscriptionName}" is held for "${sessionName}" and runs by itself in about ${humanizeDuration(deferredGuardRetryAfterMs, { style: 'short', maxUnits: 2, round: 'ceil' })} (${queue.length} in queue)`
							: `[CUE] Event queued for "${sessionName}" (${queue.length}/${queueSize} in queue, ${currentCount}/${maxConcurrent} concurrent)`
				);
				if (deferredGuardRetryAfterMs !== undefined) {
					scheduleGuardWakeup(sessionId, deferredGuardRetryAfterMs);
				}
				return true;
			}

			// Slot available - dispatch immediately
			let durablePersistId: string | undefined;
			if (isDurableCueEvent(event)) {
				if (!deps.queuePersistence) {
					releaseReservedChain();
					return false;
				}
				durablePersistId = crypto.randomUUID();
				const persisted = deps.queuePersistence.persist(
					sessionId,
					durablePersistId,
					toPersistableEntry({
						...dispatchEntry,
						subscription: { name: subscriptionName, event: event.type, enabled: true, prompt },
						queuedAt: queuedAtOverride ?? Date.now(),
					})
				);
				if (persisted !== true || !authorizePluginCueEvent(event, sessionId, subscriptionName)) {
					deps.queuePersistence.remove(durablePersistId);
					releaseReservedChain();
					return false;
				}
			}
			launchDispatchedRun(sessionId, lane, dispatchEntry, durablePersistId);
			return true;
		},

		recordSkippedRun(skipped): CueRunResult {
			const runId = crypto.randomUUID();
			const endedAtMs = Date.now();
			const startedAtMs = Math.min(skipped.startedAt ?? endedAtMs, endedAtMs);
			const result: CueRunResult = {
				runId,
				sessionId: skipped.sessionId,
				sessionName: getSessionName(skipped.sessionId),
				subscriptionName: skipped.subscriptionName,
				pipelineName: skipped.pipelineName,
				event: skipped.event,
				status: skipped.status,
				stdout: '',
				// A refusal explains itself where a failed run would: the
				// activity row and History both read `stderr`.
				stderr: skipped.reason ?? '',
				exitCode: null,
				durationMs: endedAtMs - startedAtMs,
				startedAt: new Date(startedAtMs).toISOString(),
				endedAt: new Date(endedAtMs).toISOString(),
			};
			// Born finalized, like a stale queue drop: there is no `running`
			// phase to flip out of. No output columns are written, which is what
			// keeps a skipped event out of History (see
			// CUE_EVENT_WORTH_SHOWING_SQL).
			safeRecordCueEvent({
				id: runId,
				type: skipped.event.type,
				triggerName: skipped.event.triggerName,
				sessionId: skipped.sessionId,
				subscriptionName: skipped.subscriptionName,
				status: skipped.status,
				payload: JSON.stringify(skipped.event.payload),
				...buildLineageColumns({
					runId,
					chainRootId: skipped.chainRootId,
					parentEventId: skipped.parentEventId,
					pipelineName: skipped.pipelineName,
				}),
			});
			if (skipped.reason) {
				// Only a skip with a reason to show writes the completion
				// columns. A `gated` event passes none and keeps them NULL.
				safeUpdateCueEventStatus(runId, skipped.status, null, completionInfoFromResult(result));
			}
			return result;
		},

		stopRun(runId: string): boolean {
			// Phase-validated transition: only running → stopping is valid
			const prevPhase = transitionRun(runId, 'stopping');
			if (prevPhase === null) return false;

			const run = activeRuns.get(runId)!;
			if (draining) drainStoppedRuns.add(runId);

			// Signal the process to stop - kill the currently executing child process.
			// During output prompt phase, processRunId differs from the parent runId.
			deps.onStopCueRun?.(runId);
			if (run.processRunId && run.processRunId !== runId) {
				deps.onStopCueRun?.(run.processRunId);
			}
			// A launch with no process yet is cancelled here: it checks the
			// signal before spawning (see cue-launch-cancel.ts).
			cancelLaunch(runId, run);

			// Finalize the result for immediate UI feedback
			run.result.status = 'stopped';
			run.result.endedAt = new Date().toISOString();
			run.result.durationMs = Date.now() - new Date(run.result.startedAt).getTime();

			// Remove from activeRuns - the finally block in doExecuteCueRun
			// sees this and skips its own cleanup (single ownership).
			activeRuns.delete(runId);
			deps.onAllowSleep?.(`cue:run:${runId}`);

			// Free the concurrency slot immediately so queued events can proceed
			releaseLaneSlot(run.result.sessionId, run.lane);
			// Release the self-overlap guard so a held-back same-root sibling can
			// drain into the slot this stopped run just vacated.
			if (run.rootKey) activeRootKeys.delete(run.rootKey);
			drainQueuesAfterSlotRelease(run.result.sessionId);

			// Record final status in DB and notify
			try {
				updateCueEventStatus(runId, 'stopped');
			} catch (err) {
				deps.onLog('warn', `[CUE] Failed to update DB status for stopped run ${runId}`);
				captureException(err, { operation: 'cue:updateEventStatus', runId, status: 'stopped' });
			}
			deps.onRunStopped(run.result);
			deps.onLog('cue', `[CUE] Run stopped: ${runId}`, {
				type: 'runStopped',
				runId,
				sessionId: run.result.sessionId,
				subscriptionName: run.result.subscriptionName,
				...(run.result.pipelineName ? { pipelineId: run.result.pipelineName } : {}),
			} satisfies CueLogPayload);
			notifyIfIdle();
			return true;
		},

		stopAll(): void {
			// Clear the queue FIRST, then stop active runs. stopRun calls
			// drainQueue internally when it releases a concurrency slot; if
			// the queue still has entries at that point, the drain dispatches
			// a fresh run that escapes this stopAll invocation. Clearing the
			// queue up-front makes every nested drain a no-op, so after this
			// function returns there are zero active runs AND zero queued
			// events - the contract callers (engine shutdown / Cue toggle
			// off) actually need.
			forgetQueue();
			for (const runId of [...activeRuns.keys()]) {
				this.stopRun(runId);
			}
			// Each stopRun above releases its own key; clear defensively so a
			// torn-down engine never leaves a stale guard that would wrongly
			// block the first run after restart.
			activeRootKeys.clear();
		},

		setDraining(on: boolean): void {
			draining = on;
			if (on) clearAllGuardWakeups();
		},

		whenIdle(): Promise<void> {
			if (activeRuns.size === 0) return Promise.resolve();
			return new Promise<void>((resolve) => idleWaiters.push(resolve));
		},

		getUnsettledStoppedRunCount(): number {
			return unsettledStoppedRuns.size;
		},

		persistQueueForRestart(drainedAt: number): number {
			const persistence = deps.queuePersistence;
			if (!persistence) return 0;
			let count = 0;
			for (const [sessionId, queue] of eventQueue) {
				for (const entry of queue) {
					if (!entry.persistId) entry.persistId = crypto.randomUUID();
					persistence.persist(sessionId, entry.persistId, toPersistableEntry(entry, drainedAt));
					count++;
				}
			}
			return count;
		},

		discardInMemory(): void {
			clearInMemoryRuns();
			eventQueue.clear();
			notifyIfIdle();
		},

		getActiveRuns(): CueRunResult[] {
			return [...activeRuns.values()].map((r) => r.result);
		},

		getActiveRunCount(sessionId: string): number {
			return [...activeRuns.values()].filter((r) => r.result.sessionId === sessionId).length;
		},

		getActiveRunMap(): Map<string, ActiveRun> {
			return activeRuns;
		},

		drainAllQueues(): void {
			// Snapshot the keys: drainQueue deletes a session's entry once its
			// queue empties.
			for (const sessionId of [...eventQueue.keys()]) {
				drainQueue(sessionId);
			}
		},

		getQueueStatus(): Map<string, number> {
			const result = new Map<string, number>();
			for (const [sessionId, queue] of eventQueue) {
				if (queue.length > 0) {
					result.set(sessionId, queue.length);
				}
			}
			return result;
		},

		getSessionWork(sessionId: string): AgentWorkItem[] {
			const work: AgentWorkItem[] = [];
			for (const [runId, run] of activeRuns) {
				if (run.result.sessionId !== sessionId) continue;
				work.push({
					key: `cue-run:${runId}`,
					fromIdleTrigger: isFromIdleTrigger(run.result.event, run.chainRootId),
				});
			}
			for (const entry of eventQueue.get(sessionId) ?? []) {
				work.push({
					key: `cue-queued:${entry.event.id}:${entry.subscriptionName}`,
					fromIdleTrigger: isFromIdleTrigger(entry.event, entry.chainRootId),
				});
			}
			return work;
		},

		clearQueue(sessionId: string, preserveStartup = false): void {
			const queue = eventQueue.get(sessionId);
			if (!queue) return;
			const keep = (e: QueuedEvent) => preserveStartup && e.event.type === 'app.startup';
			const kept = queue.filter(keep);
			const detached: QueuedEvent[] = [];
			// Ordinary drops are terminal. Acknowledged durable rows remain on
			// disk and must re-enter the engine's deferred-owner restore set.
			for (const entry of queue) {
				if (keep(entry)) continue;
				releaseQueuedChainSlot(entry);
				if (!entry.persistId) continue;
				if (isDurableCueEvent(entry.event)) detached.push(entry);
				else deps.queuePersistence?.remove(entry.persistId);
			}
			if (kept.length === 0) {
				eventQueue.delete(sessionId);
				clearGuardWakeup(sessionId);
			} else {
				eventQueue.set(sessionId, kept);
			}
			if (detached.length) deps.onDurableRowsDetached?.(sessionId, detached);
		},

		retainQueue(
			sessionId: string,
			classify: (entry: QueuedEvent) => CueQueueDropReason | null
		): number {
			const queue = eventQueue.get(sessionId);
			if (!queue) return 0;
			const kept: QueuedEvent[] = [];
			const droppedByReason = new Map<CueQueueDropReason, number>();
			for (const entry of queue) {
				const reason = classify(entry);
				if (reason === null) {
					kept.push(entry);
					continue;
				}
				if (entry.persistId) deps.queuePersistence?.remove(entry.persistId);
				releaseQueuedChainSlot(entry);
				recordDroppedEntry(sessionId, entry, { reason });
				droppedByReason.set(reason, (droppedByReason.get(reason) ?? 0) + 1);
			}
			if (kept.length === 0) {
				eventQueue.delete(sessionId);
				clearGuardWakeup(sessionId);
			} else {
				eventQueue.set(sessionId, kept);
			}

			const sessionName = getSessionName(sessionId);
			let dropped = 0;
			for (const [reason, count] of droppedByReason) {
				dropped += count;
				const why =
					reason === 'superseded'
						? 'a heartbeat whose timing changed fires on load instead'
						: reason === 'session-missing'
							? 'the agent no longer exists'
							: 'their subscription was removed, renamed or switched off';
				deps.onLog(
					reason === 'superseded' ? 'cue' : 'warn',
					`[CUE] Dropped ${count} queued event(s) for "${sessionName}" on a cue.yaml reload: ${why} - recorded in the activity log`,
					{ type: 'queueDropped', sessionId, count, reason } satisfies CueLogPayload
				);
			}
			// Refresh registers sources synchronously after settling this queue.
			// Recheck the current map/readiness in the next microtask, never a
			// captured entry; stop/reset/deletion can empty it before then.
			if (kept.some((entry) => isDurableCueEvent(entry.event)))
				queueMicrotask(() => {
					if (deps.canDrainSession?.(sessionId) !== false) drainQueue(sessionId);
				});
			return dropped;
		},

		reset(options?: { preservePersisted?: boolean }): void {
			clearInMemoryRuns();
			forgetQueue(options?.preservePersisted === true);
			notifyIfIdle();
		},
	};
}
