import { CUE_EVENT_TYPES } from '../../shared/cue/contracts';
import * as fs from 'fs';
import { errorText } from '../../shared/serializeError';
import { isDurableCueEvent } from './triggers/cue-plugin-trigger-source';
/**
 * Cue Engine Core - thin façade for Maestro Cue event-driven automation.
 *
 * Coordinates a small set of single-responsibility services. The engine itself
 * owns no Cue runtime state - every mutable thing (sessions, dedup keys, run
 * lifecycle, fan-in, etc.) lives behind a service interface.
 *
 * Service map:
 * - CueSessionRegistry      - sole owner of per-session state and dedup keys
 * - CueSessionRuntimeService - session lifecycle (init/refresh/teardown)
 * - CueRunManager           - concurrency, queues, run execution
 * - CueDispatchService      - fan-out routing
 * - CueCompletionService    - agent.completed routing (single + fan-in)
 * - CueFanInTracker         - multi-source agent.completed state machine
 * - CueQueryService         - read-only projections (status, graph, settings)
 * - CueRecoveryService      - DB init, sleep detection, missed-event recovery
 * - CueHeartbeat            - periodic heartbeat write
 * - CueActivityLog          - recent run history
 *
 * Supports agent completion chains:
 * - Fan-out: a subscription fires its prompt against multiple target sessions
 * - Fan-in: a subscription waits for multiple source sessions to complete before firing
 * - Session bridging: completion events from user sessions (non-Cue) trigger Cue subscriptions
 */

import type { MainLogLevel } from '../../shared/logger-types';
import type { CueLogPayload } from '../../shared/cue-log-types';

type QueueOverflowReport = Omit<Extract<CueLogPayload, { type: 'queueOverflow' }>, 'type'>;
import type { SessionInfo } from '../../shared/types';
import type { CueAutoRunCompletion } from '../../shared/cue/contracts';
import {
	createCueEvent,
	DEFAULT_CUE_SETTINGS,
	type AgentCompletionData,
	type CueCommand,
	type CueConfig,
	type CueAutoRunConfig,
	type CueNotifyConfig,
	type CueRunResult,
	type CueEvent,
	type CueSubscription,
} from './cue-types';
import { getCueRunLiveOutput, getCueRunStory } from './cue-executor';
import { normalizeCueYamlRootKey, withCueYamlLocks } from './config/cue-yaml-lock';
import {
	scanTaskFilesNow,
	scanTaskFilesNowDetailed,
	buildTaskPendingPayload,
} from './cue-task-scanner';
import { createCueActivityLog } from './cue-activity-log';
import {
	createCueFailureStreakTracker,
	failureStreakPayload,
	type CueFailureStreakSeed,
	type CueFailureStreakTracker,
} from './cue-failure-streak';
import {
	resolveFailureAlertThreshold,
	type CueFailureStreak,
} from '../../shared/cue/failure-streak';
import {
	CLEARABLE_CUE_SETTING_KEYS,
	withoutPerRootCueSettings,
	type ClearableCueSettingKey,
	type CueSaveSettingsResult,
} from '../../shared/cue/contracts';
import type { CueActivityLog } from './cue-activity-log';
import { createCueHeartbeat } from './cue-heartbeat';
import type { CueHeartbeat } from './cue-heartbeat';
import type { CueEngineLease } from './cue-engine-lease';
import { createCueFanInTracker, parseFanInKey } from './cue-fan-in-tracker';
import type { CueFanInTracker } from './cue-fan-in-tracker';
import {
	CueRuntimeGuards,
	extractRunBudgetContribution,
	type CueBudgetUsageLike,
} from './policy/cue-runtime-guards';
import {
	createSettingsFilePresetStore,
	getDesktopCuePolicyService,
	setCueSusFactorDispatchHandler,
} from './policy/cue-policy-runtime';
import { clampPresetToCeiling, readInstalledCueEnterpriseCeiling } from '../enterprise/cue-policy';
import { resolveUserDataDir } from '../../shared/userDataDir';
import { resolveSyncDir } from '../../shared/syncPath';
import {
	buildRuntimeEscalationViolation,
	type CueEscalationApprovedQueueInfo,
	type CueEscalationGate,
} from './policy/cue-escalation-gate';
import type { AgentWorkItem } from './cue-idle-monitor';
import { createCueRunManager } from './cue-run-manager';
import type {
	CueCliRouteSupportRequest,
	CueCliRouteSupportResult,
	CueRunManager,
	CueRuntimeGuardHit,
} from './cue-run-manager';
import { createCueDispatchService } from './cue-dispatch-service';
import { createCueInjectionQuarantine } from './cue-injection-quarantine';
import type { CueDispatchService, CueDispatchServiceDeps } from './cue-dispatch-service';
import {
	createCueBatteryHold,
	type CueBatteryHold,
	type CueWiredSubscription,
} from './cue-battery-hold';
import { fanOutTargetIds } from '../../shared/cue/fan-out-targets';
import {
	cueEventCanHoldOnBattery,
	writeCueOnBatteryField,
	type CueBatteryStatus,
	type CueOnBattery,
	type CueOnBatteryWriteResult,
} from '../../shared/cue/battery-hold';
import { createCueCompletionService } from './cue-completion-service';
import type { CueCompletionService } from './cue-completion-service';
import type { PipelineConfigSource, PipelineFirstSeen } from './cue-pipeline-first-seen';
import { createCueQueryService } from './cue-query-service';
import type { CueQueryService } from './cue-query-service';
import { createCueSessionRuntimeService } from './cue-session-runtime-service';
import type { CueSessionRuntimeService, SessionInitReason } from './cue-session-runtime-service';
import { createCueSessionRegistry, type CueSessionRegistry } from './cue-session-registry';
import { BACKGROUND_STOP_GRACE_MS } from '../../shared/maestro-lib/control/termination';
import { createCueFanInPersistence, type CueFanInPersistence } from './cue-fan-in-persistence';
import { getMatchingSources } from './cue-completion-service';
import type { SessionState } from './cue-session-state';
import {
	createCueRecoveryService,
	ORPHANED_RUN_MESSAGE,
	type CueRecoveryService,
} from './cue-recovery-service';
import { createCueCleanupService, type CueCleanupService } from './cue-cleanup-service';
import {
	createCueMetrics,
	type CueMetricKey,
	type CueMetrics,
	type CueMetricsCollector,
} from './cue-metrics';
import { CUE_DROP_COALESCE_WINDOW_MS, createCueDropCoalescer } from './cue-drop-coalescer';
import {
	createCueQueuePersistence,
	type CueDispatchPolicyContext,
	type CueQueuePersistence,
	type RestoredQueueEntry,
	type DurableRestoreState,
} from './cue-queue-persistence';
import {
	getCueFailureStreakRecords,
	getCueRuntimeGuardHistory,
	getCueTypicalRuntime,
	getRecentCueEvents,
	isCueDbReady,
	listWebhookPendingScores,
	isCueHistoryReadable,
	type CueSusFactorBlock,
} from './cue-db';
import { CUE_ACTIVITY_LOG_MAX, cueEventRecordsToRunResults } from './cue-activity-entries';
import { loadCueConfigDetailed } from './cue-yaml-loader';
import {
	holdCueWebhookListener,
	replayPendingWebhookScores,
	settleWebhookAsyncScores,
} from './cue-webhook-server';
import type { CueBatteryList } from '../../shared/cue/battery-list';
import type { CueTriggerOrigin, CueTriggerStartedBy } from '../../shared/cue/trigger-origin';
import {
	getCueBatteryList,
	getCueFleetHourRuns,
	getCueFleetSummary,
	type CueFleetSources,
} from './cue-fleet-summary';
import type { CueFleetRunGroup, CueFleetSummary } from '../../shared/cue/fleet-summary';
import {
	summarizeCueRunStory,
	type CueRunProgress,
	type CueRunStory,
} from '../../shared/cue/run-story';
import { resolveCueHistoryRetentionDays } from '../../shared/cue/retention';
import type { ResolveCueRunAttribution } from './stats/cue-run-attribution';
import { readCueConfigFile, writeCueConfigFile } from './config/cue-config-repository';
import { normalizeSettings } from './config/cue-config-normalizer';
import { validateSettings } from './config/cue-config-validator';
import { foldPathCase } from '../utils/real-path-containment';
import { removeSubscriptionFromYaml, type SelfDestructResult } from './cue-self-destruct';
import { CueYamlConflictError, guardedCueYamlWriteSync, updateCueYaml } from './cue-yaml-write';
import { partitionForeignSubscriptions } from '../../shared/cue/foreign-subscriptions';
import * as yaml from 'js-yaml';
import { cueDebugLog } from '../../shared/cueDebug';
import { captureException } from '../utils/sentry';
import { recordRunCompleted as recordTelemetryRunCompleted } from './cue-telemetry';
import type { PluginEvent } from '../../shared/plugins/events';
import {
	parseCueSubscriptionId,
	pipelineKeyForSubscription,
} from '../../shared/cue/subscription-id';
import { isSameTriggerGroup } from '../../shared/cue/trigger-group-key';
import {
	cueGateConditionProblem,
	writeCueGateFields,
	type CueGateEvaluator,
	type CueGateSetting,
	type CueGateWriteResult,
} from '../../shared/cue/gate';
import {
	cueInjectionThresholdProblem,
	writeCueInjectionScreenFields,
	type CueInjectionScorer,
	type CueInjectionScreenSetting,
	type CueInjectionScreenWriteResult,
} from '../../shared/cue/injection-screen';
import {
	acquireCueEngineLock,
	describeCueEngineLockHolder,
	releaseCueEngineLock,
	touchCueEngineLock,
	CUE_ENGINE_LOCK_HEARTBEAT_MS,
	type CueEngineRunnerMode,
} from './cue-engine-lock';
import type { CueTurnSettings } from '../../shared/cue/turn-settings';
import type {
	CueBoundaryPreset,
	CueConcreteBoundaryPreset,
	CuePermissionMode,
} from '../../shared/cue/policy-contracts';
import { getCueBoundaryPresetConfig } from '../../shared/cue/policy-registry';
import { formatCueStartFailureReason } from '../../shared/cue/lease-reason';
import { recordActivityCounter } from '../stats/record-activity';

const MAX_CHAIN_DEPTH = 10;
/**
 * How often an engine that is switched on but locked out re-tries the lease.
 * Matches the heartbeat cadence: taking over a few seconds after the holder
 * quits is soon enough, and the probe is one small file read.
 */
const CUE_LEASE_RETRY_INTERVAL_MS = 30_000;
/**
 * After a queued guard hold finds no waiver, wait this long before asking the
 * policy service again for the same subscription. A waiver granted in between
 * admits the entry within this window instead of at the end of the cap.
 */
const QUEUED_GUARD_LOOKUP_RETRY_MS = 30_000;

class CueSettingsValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'CueSettingsValidationError';
	}
}

/** Dependencies injected into the CueEngine */
export interface CueEngineDeps {
	getSessions: () => SessionInfo[];
	/** Raw persisted membership, never the live/feature-filtered agent list. */
	hasStoredSession?: (sessionId: string) => boolean;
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
		/** Aborted when the run is stopped; see `CueRunManagerDeps.onCueRun`. */
		signal?: AbortSignal;
		autoRun?: CueAutoRunConfig;
		/** The subscription's `tier` / `model` / `effort`; the host resolves it
		 *  against the target agent (see `resolveCueTurnSettings`). */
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
	/** Called to prevent system sleep (e.g., when Cue has active scheduled subscriptions or runs) */
	onPreventSleep?: (reason: string) => void;
	/** Called to allow system sleep (e.g., when Cue scheduled subscriptions or runs end) */
	onAllowSleep?: (reason: string) => void;
	/**
	 * Phase 01 - gate for `pipeline_id` / `chain_root_id` / `parent_event_id`
	 * writes on the `cue_events` table. Wired through to `CueRunManager`. The
	 * production wiring reads `encoreFeatures.usageStats` from the settings
	 * store; tests typically pass `() => true` or omit (defaults to off).
	 */
	getUsageStatsEnabled?: () => boolean;
	/**
	 * Optional metadata-only hook fired once per subscription dispatch with the
	 * source event TYPE only. Threaded to the dispatch service to surface
	 * `cue.fired` to subscribed plugins; never carries prompt text.
	 */
	onTriggerFired?: (eventType: string) => void;
	/** Optional metadata-only plugin event sink. Threaded to surface Cue run
	 * lifecycle (`cue.runStarted` / `cue.runFinished`) to subscribed plugins;
	 * carries ids/status only, never prompt text or output. */
	emitPluginEvent?: (event: PluginEvent) => void;
	/**
	 * The user's `cueHistoryRetentionDays` setting, forwarded to the recovery
	 * service so the engine-start prune uses the window the user chose instead
	 * of a hardcoded one. Read on every start so a change takes effect without
	 * an app restart. Omit (tests) to prune with the default window.
	 */
	getCueHistoryRetentionDays?: () => unknown;
	/**
	 * The user's `cueSaveBattery` setting: hold agent work that starts by itself
	 * while this computer runs on battery. Read on every event, so a change takes
	 * effect at once. Omitted means off; a subscription's own `on_battery: hold`
	 * still applies.
	 */
	isSaveBatteryOn?: () => boolean;
	/**
	 * Whether an agent runs on another computer (an SSH remote, a Maestro host), so
	 * that its work does not drain this one. Omitted means every agent runs here.
	 */
	isAgentElsewhere?: (sessionId: string) => boolean;
	/** Forwarded to the recovery service: tokens and provider of the runs the prune rolls up. */
	resolveRunAttribution?: ResolveCueRunAttribution;
	/**
	 * Answers a subscription's `gate` condition against an event (the `cue-gate`
	 * Local Models task). Injected so the engine never imports the model stack:
	 * the desktop passes `evaluateCueGate`, the standalone runner passes
	 * nothing. Omitted means a gate cannot be checked in this process; the
	 * subscription's `gate_on_unavailable` policy then decides, and the default
	 * is to run with a warning.
	 */
	evaluateGate?: CueGateEvaluator;
	/**
	 * Scores one untrusted value for prompt injection (the `injection-screen`
	 * Local Models task). Injected for the same reason as `evaluateGate`.
	 * Omitted means this process has no screen, which reads as `off`: a
	 * subscription that set `screen_injection: true` has its outside events
	 * held, and one that only got the default runs unscreened (see
	 * `resolveCueInjectionDecision`).
	 */
	scoreInjection?: CueInjectionScorer;
	/**
	 * Reviews a local classifier's hit before it stops a run (the user's
	 * `cueInjectionSecondOpinion` setting). The desktop passes
	 * `askCueSecondOpinion`. Omitted means every hit stands.
	 */
	secondOpinion?: CueDispatchServiceDeps['secondOpinion'];
	/**
	 * The login `gh` is signed in as on a GitHub host, so the injection screen
	 * does not score what the user wrote. The desktop passes `lookupGhLogin`.
	 * Omitted or null means all of an event is scored.
	 */
	lookupGitHubLogin?: (host: string) => Promise<string | null>;
	/**
	 * Which kind of process this engine instance runs in - `'desktop'`
	 * (default, every existing caller) or `'standalone'` (the headless
	 * `maestro-cli cue engine` runner). Stamped onto the cross-process lock
	 * (`cue-engine-lock.ts`) so `start()` can refuse to run a second engine
	 * over the same data directory and a lock conflict message can say WHICH
	 * kind of process is already running.
	 */
	runnerMode?: CueEngineRunnerMode;
	/**
	 * Called once when the lock heartbeat finds another engine has taken the
	 * lock over, just before this engine stops itself. The standalone runner
	 * uses it to fail `/healthz` (see `cue-engine-health.ts`) so a supervisor
	 * learns why the engine went quiet without re-reading the lock file.
	 */
	onLockLost?: () => void;
	/**
	 * How many Cue child processes are still alive (agent, shell and maestro-cli
	 * runs all register in `cue-process-lifecycle.ts`). The drain waits on it
	 * after stopping runs, so the engine never exits with agents running.
	 * Omit (desktop, tests) when the drain is not used.
	 */
	countLiveCueProcesses?: () => number;
	/**
	 * Kill every Cue process tree NOW through the shared stop ladder (immediate
	 * and blocking: `stopAllProcesses`). The drain's last resort, and what a
	 * second shutdown signal runs.
	 */
	killAllCueProcessesNow?: () => void;
	/**
	 * Told each drain phase with its log message (`drain`). The standalone
	 * runner forwards it to its health object, which reports it to systemd as
	 * STATUS=. Metadata only: counts and phase names, no run content.
	 */
	onDrainPhase?: (phase: CueDrainPhase, message: string) => void;
	/** Optional managed admission gate for legacy `cli_output` Phase 3 delivery. */
	cueCliRouteSupport?: (request: CueCliRouteSupportRequest) => CueCliRouteSupportResult;
	/** Forwarded to legacy `cli_output` CLI sends so server-mode env filtering stays active. */
	isServerMode?: boolean;
	/** Optional CP5 non-blocking escalation gate (Desktop parks; standalone fails closed). */
	escalationGate?: CueEscalationGate;
	/**
	 * Cross-process lease that keeps one engine per data directory (see
	 * `cue-engine-lease.ts`). `start()` refuses to run while another live
	 * process holds it, and the engine stops if a peer takes it over. Omit
	 * (tests) to run without cross-process exclusion.
	 */
	engineLease?: CueEngineLease;
	/**
	 * The record of when each pipeline was first seen (see
	 * `cue-pipeline-first-seen.ts`). It lives in the data directory, so tests
	 * omit it to stay off the disk.
	 */
	pipelineFirstSeen?: {
		load: () => PipelineFirstSeen;
		record: (source: PipelineConfigSource, subscriptions: readonly CueSubscription[]) => void;
	};
}

/** One phase of `CueEngine.drain`, as logged (`engineDrain` payload). */
export type CueDrainPhase =
	| 'disarmed'
	| 'waiting'
	| 'stopping'
	| 'persisted'
	| 'finished'
	| 'forced';

/** What `CueEngine.drain` did. */
export interface CueDrainReport {
	/** True when `forceStop()` (a second signal) cut the drain short. */
	forced: boolean;
	/** Runs that finished on their own during the drain. */
	completed: number;
	/** Runs stopped through the stop ladder (timeout or force); recorded as `stopped`. */
	stopped: number;
	/** Queue entries persisted for the next start (deferred triggers and successors included). */
	persistedQueue: number;
	/** Fan-ins still waiting on sources when the engine stopped. */
	partialFanIns: number;
	durationMs: number;
}

/** After stopping runs, how long the drain waits for their processes beyond the ladder's own grace. */
const DRAIN_PROCESS_EXIT_MARGIN_MS = 2_000;
/** Poll period while waiting for processes to exit (they do not report exit to the engine). */
const DRAIN_PROCESS_POLL_MS = 100;

/**
 * Granularity the Conductor level accrues in. Matches Auto Run's 60s progress
 * ticker so both unattended sources credit on the same scale.
 */
const CONDUCTOR_CREDIT_GRANULARITY_MS = 60000;

/**
 * Classify a finished run for telemetry and Conductor credit.
 *
 * `agent.completed` events came from chain propagation (handoff between
 * agents). Subscriptions with `action: command` represent a command node
 * firing. Everything else is a trigger-driven run.
 */
function deriveCueTaskKind(
	result: CueRunResult
): 'agent_handoff' | 'command_node' | 'trigger_action' {
	if (result.event.type === 'agent.completed') return 'agent_handoff';
	if (result.event.payload?.actionKind === 'command') return 'command_node';
	return 'trigger_action';
}

const PAYLOAD_METRIC_MAP: Readonly<Record<string, CueMetricKey>> = {
	runStarted: 'runsStarted',
	runStopped: 'runsStopped',
	runGated: 'runsGated',
	injectionBlocked: 'runsBlocked',
	fanInTimeout: 'fanInTimeouts',
	fanInComplete: 'fanInCompletions',
	rateLimitBackoff: 'rateLimitBackoffs',
	githubPollError: 'githubPollErrors',
	heartbeatFailure: 'heartbeatFailures',
	configReloaded: 'configReloads',
	pathTraversalBlocked: 'pathTraversalsBlocked',
};

const RUN_STATUS_METRIC_MAP: Readonly<Record<string, CueMetricKey>> = {
	completed: 'runsCompleted',
	failed: 'runsFailed',
	timeout: 'runsTimedOut',
	stopped: 'runsStopped',
};

export class CueEngine {
	private enabled = false;
	/** The drain in progress, if any (see `drain`). */
	private drainInProgress: Promise<CueDrainReport> | null = null;
	/** Cuts the drain in progress short (see `forceStop`). */
	private forceDrain: (() => void) | null = null;
	/** `forceStop()` arrived with no drain running: the drain it starts is forced from the outset. */
	private forceNextDrain = false;
	private startGeneration = 0;
	/**
	 * Advanced by Stop All and every engine stop, so a waiver lookup that was in
	 * flight then does not replay its trigger afterwards (issue #2381).
	 */
	private guardReplayEpoch = 0;
	/** Queued guard holds with a waiver lookup in flight or recently answered "none". */
	private readonly queuedGuardLookups = new Map<string, number>();
	/**
	 * Drains the queues again once a "none" waiver answer expires, so a waiver
	 * granted while an entry is held admits it without waiting for other work.
	 */
	private queuedGuardRetryTimer: NodeJS.Timeout | null = null;
	/**
	 * Whether `acquire()` actually succeeded. False while running fail-open after
	 * a lease-file I/O error, which is not the same as holding it.
	 */
	private leaseAcquired = false;
	/**
	 * Why the engine is not running while Cue is switched on, or `null`. Read by
	 * the Cue modal: an engine that is idle because a peer holds the lease looks
	 * identical to a broken one otherwise.
	 */
	private leaseBlockedReason: string | null = null;
	/** Retries the lease while Cue is wanted but a peer holds it. */
	private leaseRetryTimer: NodeJS.Timeout | null = null;
	/** Set to 'system-boot' while the engine is running after a system-boot or
	 * user-toggle-on start. Drives refreshSession() to fire app.startup for
	 * sessions that arrive after start() (the common case at boot). */
	private startReason: 'system-boot' | null = null;
	/** Refreshes the cross-process lock's heartbeat while the engine runs. */
	private lockHeartbeat: ReturnType<typeof setInterval> | null = null;
	private activityLog: CueActivityLog = createCueActivityLog();
	/** Consecutive failed runs per (agent, subscription). See cue-failure-streak.ts. */
	private failureStreaks: CueFailureStreakTracker = createCueFailureStreakTracker((sessionId) =>
		this.failureAlertThresholdFor(sessionId)
	);
	private registry: CueSessionRegistry;
	private fanInTracker!: CueFanInTracker;
	private runManager!: CueRunManager;
	private heartbeat: CueHeartbeat;
	private dispatchService: CueDispatchService;
	private batteryHold: CueBatteryHold;
	private completionService: CueCompletionService;
	private queryService: CueQueryService;
	private sessionRuntimeService: CueSessionRuntimeService;
	private recoveryService: CueRecoveryService;
	private cleanupService: CueCleanupService;
	private runtimeGuards: CueRuntimeGuards;
	/** Tracks projectRoot per active runId so markRunStartedInRoot/Ended always balance. */
	private activeRunRoots = new Map<string, string>();
	private metrics: CueMetricsCollector = createCueMetrics();
	private queuePersistence: CueQueuePersistence;
	/** Only rejected restore rows: accepted live queue rows must never be replayed. */
	private pendingPluginRestoreIds: Set<string> | null = new Set();
	private retryingPluginRestore = false;
	private deferredPluginRestoreOwners = new Map<
		string,
		{ sessionId: string; subscriptionName: string }
	>();
	private confirmedRemovedCueOwners = new Set<string>();
	/** Pending webhook score rows currently being replayed, keyed by (sessionId, subscriptionName, path, deliveryId). */
	private inFlightPendingWebhookReplayKeys = new Set<string>();
	private webhookScoreReplayInFlight: Promise<void> | null = null;
	private webhookScoreReplayQueued = false;
	/** Durable fan-in progress; standalone runner only (see cue-fan-in-persistence.ts). */
	private fanInPersistence: CueFanInPersistence | undefined;
	private deps: CueEngineDeps;
	/**
	 * Intercept all onLog calls to route structured payloads into metrics.
	 * Subsystems stay decoupled from the metrics module - they emit the same
	 * typed CueLogPayload they already do, and the engine translates.
	 *
	 * Arrow-function field so `this` is bound when we pass it into subsystem deps.
	 */
	/**
	 * Sub-minute Conductor credit carried between runs. Credit is emitted in
	 * whole minutes, and this holds the leftover so a long tail of short runs
	 * still accrues instead of being floored away every time.
	 */
	private conductorCreditRemainderMs = 0;

	/**
	 * Credit unattended AI time toward the Conductor level. Only autonomous AI
	 * time advances the podium (badge progression + leaderboard, which read the
	 * same cumulativeTimeMs, so there is no drift). Command nodes are
	 * deterministic shell steps, not agent reasoning, so they never credit.
	 *
	 * Every terminal status credits, not just `completed`: a run that failed,
	 * timed out, or was stopped still consumed unattended machine time, which is
	 * exactly what the metric measures.
	 *
	 * Credit is emitted in whole minutes to match Auto Run's 60s ticker, but the
	 * sub-minute remainder carries forward rather than being dropped - flooring
	 * each run independently meant 60 consecutive 59-second runs credited zero.
	 */
	private creditConductorTime(result: CueRunResult): void {
		if (deriveCueTaskKind(result) === 'command_node') return;
		if (!(result.durationMs > 0)) return;

		const pending = this.conductorCreditRemainderMs + result.durationMs;
		const creditMs =
			Math.floor(pending / CONDUCTOR_CREDIT_GRANULARITY_MS) * CONDUCTOR_CREDIT_GRANULARITY_MS;
		this.conductorCreditRemainderMs = pending - creditMs;

		if (creditMs > 0) {
			this.meteredOnLog('debug', '[CUE] Conductor time credit', {
				type: 'conductorTimeCredit',
				creditMs,
			} satisfies CueLogPayload);
		}
	}

	private readonly overflowCoalescer = createCueDropCoalescer<QueueOverflowReport>(
		(payload, count) => {
			const message =
				count > 1
					? `[CUE] Queue overflow in "${payload.sessionName}": ${count} more "${payload.subscriptionName}" events dropped in the last ${CUE_DROP_COALESCE_WINDOW_MS / 1000}s`
					: `[CUE] Queue overflow in "${payload.sessionName}"`;
			this.meteredOnLog('warn', message, {
				type: 'queueOverflow',
				...payload,
				...(count > 1 ? { droppedCount: count } : {}),
			} satisfies CueLogPayload);
		}
	);

	private reportQueueOverflow(payload: QueueOverflowReport): void {
		this.overflowCoalescer.record(
			`${payload.sessionId}\0${payload.subscriptionName}\0${payload.outcome ?? ''}`,
			payload
		);
	}

	private meteredOnLog: CueEngineDeps['onLog'] = (level, message, data) => {
		this.recordMetricFromPayload(data);
		// Preserve original arity: omit `data` when it's undefined so vi.fn() mocks
		// that assert `toHaveBeenCalledWith(level, msg)` (2 args) still match -
		// this path is hot for every warn/info line the engine emits.
		if (data === undefined) {
			this.deps.onLog(level, message);
		} else {
			this.deps.onLog(level, message, data);
		}
	};

	constructor(deps: CueEngineDeps) {
		this.deps = deps;
		this.registry = createCueSessionRegistry();
		this.runtimeGuards = new CueRuntimeGuards({
			isWaiverActive: deps.escalationGate
				? (waiverId) =>
						typeof deps.escalationGate?.isGuardBypassActive === 'function'
							? deps.escalationGate.isGuardBypassActive({ waiverId })
							: false
				: undefined,
		});
		const meteredOnLog = this.meteredOnLog;

		// Phase 12A - queue persistence façade. Wired up-front so the run
		// manager receives it by construction. Uses the in-process registry +
		// settings for staleness / session-membership checks.
		this.queuePersistence = createCueQueuePersistence({
			onLog: meteredOnLog,
			getSessionTimeoutMs: (sessionId) => this.getSessionTimeoutMs(sessionId),
			knownSessionIds: () => new Set(deps.getSessions().map((s) => s.id)),
			durableSourceState: (id, name) => this.durableRestoreState(id, name),
			knownSubscriptionNames: () => {
				const names = new Set<string>();
				for (const state of this.registry.snapshot().values()) {
					for (const sub of state.config.subscriptions) names.add(sub.name);
				}
				return names;
			},
		});

		const recordRuntimeGuardHit = deps.escalationGate
			? (hit: CueRuntimeGuardHit) => {
					const gate = deps.escalationGate;
					if (!gate) return;
					const session = deps.getSessions().find((s) => s.id === hit.sessionId);
					const effectiveProjectRoot =
						hit.dispatchPolicy?.sourceProjectRoot ?? session?.projectRoot;
					const policyId =
						hit.guardKind === 'max_chain_runs'
							? 'cue.guard.chain-depth'
							: 'cue.risk.cost-or-rate-cap-bypass';
					const tier: 1 | 2 = hit.guardKind === 'max_chain_runs' ? 1 : 2;
					const violation = buildRuntimeEscalationViolation({
						policyId,
						message: hit.reason,
						subscriptionName: hit.subscriptionName,
						sessionName: session?.name ?? hit.sessionId,
						triggerSource: hit.event.type,
					});
					const recordBlock = () =>
						gate.recordBlock({
							policyId,
							tier,
							chokePoint: 'execute',
							sessionId: hit.sessionId,
							sessionName: session?.name ?? hit.sessionId,
							toolType: session?.toolType,
							subscriptionName: hit.subscriptionName,
							pipelineName: hit.pipelineName,
							projectRoot: effectiveProjectRoot,
							event: hit.event,
							dispatchContext: {
								prompt: hit.prompt,
								outputPrompt: hit.outputPrompt,
								cliOutput: hit.cliOutput,
								action: hit.action,
								command: hit.command,
								chainDepth: hit.chainDepth,
								chainRootId: hit.chainRootId,
								parentEventId: hit.parentEventId,
								notify: hit.notify,
								autoRun: hit.autoRun,
								turnSettings: hit.turnSettings,
								projectRoot: effectiveProjectRoot,
								guardKind: hit.guardKind,
								...(hit.dispatchPolicy ? { dispatchPolicy: hit.dispatchPolicy } : {}),
							},
							violation,
							guardKind: hit.guardKind,
						});
					const replayEpoch = this.guardReplayEpoch;
					// A waiver the user already granted for this policy lifts the guard
					// for its TTL; re-run the trigger instead of refusing it.
					const liftThenRun = async (): Promise<boolean> => {
						if (!(await this.liftGuardByWaiver(hit, policyId, effectiveProjectRoot))) return false;
						// Stop All or an engine stop/start since the hit: drop the replay.
						if (!this.enabled || this.drainInProgress || replayEpoch !== this.guardReplayEpoch) {
							return true;
						}
						// Disabled or removed while the lookup ran: drop the replay.
						if (!this.isGuardHitSubscriptionLive(hit)) return true;
						this.runManager.execute(
							hit.sessionId,
							hit.prompt,
							hit.event,
							hit.subscriptionName,
							hit.outputPrompt,
							hit.chainDepth,
							hit.cliOutput,
							hit.action,
							hit.command,
							undefined,
							hit.pipelineName,
							hit.chainRootId,
							hit.parentEventId,
							hit.notify,
							hit.autoRun,
							hit.turnSettings,
							undefined,
							hit.dispatchPolicy
						);
						return true;
					};
					void liftThenRun()
						.then((lifted) => (lifted ? undefined : recordBlock()))
						.catch((err) => {
							meteredOnLog(
								'error',
								`[CUE] Failed to record the blocked run for "${hit.subscriptionName}": ${errorText(err)}`
							);
						});
				}
			: undefined;

		let lastValidPresetConfig = getCueBoundaryPresetConfig('balanced');
		const getBoundaryPresetConfig = () => {
			try {
				const policyService = getDesktopCuePolicyService();
				if (policyService) {
					const resolved = policyService.getPreset().config;
					lastValidPresetConfig = resolved;
					return resolved;
				}
				const enterprise = readInstalledCueEnterpriseCeiling();
				let requested: CueBoundaryPreset;
				try {
					const settingsDir = resolveSyncDir(resolveUserDataDir());
					requested = createSettingsFilePresetStore(settingsDir).getPreset();
				} catch (storeErr) {
					meteredOnLog(
						'warn',
						`[CUE] Failed to read saved boundary preset; falling back to "${lastValidPresetConfig.preset}": ${errorText(storeErr)}`
					);
					requested = lastValidPresetConfig.preset;
				}
				const clamped = clampPresetToCeiling(requested, enterprise.ceiling);
				const concreteKey: CueConcreteBoundaryPreset =
					clamped.effectivePreset === 'custom'
						? clamped.maxConcretePreset
						: clamped.effectivePreset;
				const resolved = getCueBoundaryPresetConfig(concreteKey);
				lastValidPresetConfig = resolved;
				return resolved;
			} catch (err) {
				meteredOnLog(
					'warn',
					`[CUE] Failed to resolve boundary preset; falling back to "${lastValidPresetConfig.preset}": ${errorText(err)}`
				);
				return lastValidPresetConfig;
			}
		};

		this.runManager = createCueRunManager({
			getSessions: deps.getSessions,
			getSessionSettings: (sessionId) => this.registry.get(sessionId)?.config.settings,
			getSubscription: (sessionId, subscriptionName) =>
				this.registry
					.get(sessionId)
					?.config.subscriptions.find((sub) => sub.name === subscriptionName),
			canDrainSession: (sessionId) =>
				this.enabled &&
				this.registry.has(sessionId) &&
				deps.getSessions().some((session) => session.id === sessionId),
			onDurableRowsDetached: (sessionId, entries) => {
				for (const entry of entries) {
					if (!entry.persistId) continue;
					this.pendingPluginRestoreIds?.add(entry.persistId);
					this.deferredPluginRestoreOwners.set(entry.persistId, {
						sessionId,
						subscriptionName: entry.subscriptionName,
					});
				}
				// No retry here: teardown/Stop All must first finish clearing live state.
			},
			onCueRun: deps.onCueRun,
			onStopCueRun: deps.onStopCueRun,
			onLog: meteredOnLog,
			runtimeGuards: this.runtimeGuards,
			isGuardBypassValid: deps.escalationGate
				? (info) =>
						typeof deps.escalationGate?.isGuardBypassActive === 'function'
							? deps.escalationGate.isGuardBypassActive(info)
							: true
				: undefined,
			getGlobalMaxConcurrent: () => this.strictestPositiveSetting((s) => s?.max_global_concurrent),
			getDailyBudgetLimits: () => {
				let maxCostUsdPerDay: number | undefined;
				let maxTokensPerDay: number | undefined;
				for (const state of this.registry.snapshot().values()) {
					const settings = state.config.settings;
					const cost = settings?.max_cost_usd_per_day;
					if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) {
						maxCostUsdPerDay =
							maxCostUsdPerDay === undefined ? cost : Math.min(maxCostUsdPerDay, cost);
					}
					const tokens = settings?.max_tokens_per_day;
					if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) {
						maxTokensPerDay =
							maxTokensPerDay === undefined ? tokens : Math.min(maxTokensPerDay, tokens);
					}
				}
				if (maxCostUsdPerDay === undefined && maxTokensPerDay === undefined) return undefined;
				return { maxCostUsdPerDay, maxTokensPerDay };
			},
			getBoundaryPresetConfig,
			maxChainDepth: MAX_CHAIN_DEPTH,
			onRunStarted: (info) => {
				// Lifetime Cue run count (leaderboard delegation stats). Never throws.
				recordActivityCounter('cueRuns');
				const session = deps.getSessions().find((s) => s.id === info.sessionId);
				if (session?.projectRoot) {
					this.activeRunRoots.set(info.runId, session.projectRoot);
					this.runtimeGuards.markRunStartedInRoot(session.projectRoot);
				}
				this.safeEmitPluginEvent({
					topic: 'cue.runStarted',
					at: new Date().toISOString(),
					payload: info,
				});
			},
			onAutoRunLaunched: (launch) => this.completionService.noteAutoRunLaunched(launch),
			onRunCompleted: (sessionId, result, subscriptionName, chainDepth, chainRootId) => {
				this.finalizeRunLifecycle(result, { recordFailureStreak: true });
				this.maybeSelfDestructOnce(sessionId, result, subscriptionName);
				recordTelemetryRunCompleted({
					subscriptionName,
					pipelineName: result.pipelineName,
					taskKind: deriveCueTaskKind(result),
					chainRootId: chainRootId ?? null,
					parentRunId: (result.event.payload?.parentRunId as string | undefined) ?? null,
					durationMs: result.durationMs,
					status: result.status,
				});
				const forwarded = result.event.payload.forwardedOutputs as
					| Record<string, string>
					| undefined;
				this.notifyAgentCompleted(sessionId, {
					sessionName: result.sessionName,
					status: result.status,
					exitCode: result.exitCode,
					durationMs: result.durationMs,
					stdout: result.stdout,
					triggeredBy: subscriptionName,
					chainDepth: (chainDepth ?? 0) + 1,
					forwardedOutputs: forwarded,
					parentRunId: result.runId,
					chainRootId,
				});
			},
			onRunStopped: (result) => {
				this.finalizeRunLifecycle(result, { recordFailureStreak: false });
			},
			onPreventSleep: deps.onPreventSleep,
			onAllowSleep: deps.onAllowSleep,
			// Phase 12B: surface queue overflow through the same typed-log channel
			// so the renderer's activity-update listener can toast the user.
			// A trigger storm can overflow hundreds of thousands of times; each
			// report is a log line, an IPC send and a renderer toast, so bursts
			// are coalesced per subscription and outcome.
			onQueueOverflow: (payload) => this.reportQueueOverflow(payload),
			// Phase 12A: queue rows survive app crash / quit.
			queuePersistence: this.queuePersistence,
			// Phase 01: gate cue_events stats lineage writes on the Encore flag.
			getUsageStatsEnabled: deps.getUsageStatsEnabled,
			cueCliRouteSupport: deps.cueCliRouteSupport,
			isServerMode: deps.isServerMode,
			failClosedOnTimedGuards: deps.runnerMode === 'standalone',
			...(recordRuntimeGuardHit
				? {
						onRuntimeGuardHit: recordRuntimeGuardHit,
						onQueuedGuardHold: (hit: CueRuntimeGuardHit) => this.liftQueuedGuardHold(hit),
					}
				: {}),
		});
		this.fanInPersistence =
			deps.runnerMode === 'standalone'
				? createCueFanInPersistence({ onLog: meteredOnLog })
				: undefined;
		this.fanInTracker = createCueFanInTracker({
			persistence: this.fanInPersistence,
			onLog: meteredOnLog,
			getSessions: deps.getSessions,
			dispatchSubscription: (...args) => this.dispatchService.dispatchSubscription(...args),
		});
		this.batteryHold = createCueBatteryHold({
			isSaveBatteryOn: () => deps.isSaveBatteryOn?.() === true,
			getWiredSubscriptions: () => this.wiredSubscriptions(),
			isSessionLoaded: (sessionId) => this.registry.has(sessionId),
			getSessionName: (sessionId) => deps.getSessions().find((s) => s.id === sessionId)?.name,
			hasQueueRoom: (sessionId, sub) => {
				const queued = this.runManager.getQueueStatus();
				return this.runTargets(sessionId, sub).every((id) => !queued.get(id));
			},
			runsElsewhere: (sessionId, sub) => {
				const targets = this.runTargets(sessionId, sub);
				return targets.length > 0 && targets.every((id) => this.isAgentElsewhere(id));
			},
			getQueueSize: (sessionId) =>
				this.registry.get(sessionId)?.config.settings.queue_size ?? DEFAULT_CUE_SETTINGS.queue_size,
			onOverflow: (dropped) =>
				this.reportQueueOverflow({
					sessionId: dropped.sessionId,
					sessionName: dropped.sourceSessionName,
					subscriptionName: dropped.subscriptionName,
					queuedAt: dropped.heldSince,
					outcome: 'oldest-evicted',
				}),
			agentExists: (sessionId) => deps.hasStoredSession?.(sessionId) !== false,
			dispatch: (held, release) => {
				this.dispatchService.dispatchSubscription(
					held.sessionId,
					held.subscription,
					held.event,
					held.sourceSessionName,
					held.chainDepth,
					held.promptOverride,
					held.chainRootId,
					held.parentEventId,
					undefined, // approval
					release
				);
			},
			onLog: meteredOnLog,
		});
		this.dispatchService = createCueDispatchService({
			holdOnBattery: (dispatch) => this.batteryHold.hold(dispatch),
			getSessions: deps.getSessions,
			getSessionSettings: (sessionId) => this.registry.get(sessionId)?.config.settings,
			executeRun: (
				sessionId,
				prompt,
				event,
				subscriptionName,
				pipelineName,
				outputPrompt,
				chainDepth,
				cliOutput,
				action,
				command,
				chainRootId,
				parentEventId,
				notify,
				autoRun,
				turnSettings,
				dispatchPolicy
			) => {
				return this.runManager.execute(
					sessionId,
					prompt,
					event,
					subscriptionName,
					outputPrompt,
					chainDepth,
					cliOutput,
					action,
					command,
					undefined, // queuedAtOverride - fresh dispatch, not a restore
					pipelineName,
					chainRootId,
					parentEventId,
					notify,
					autoRun,
					turnSettings,
					undefined, // exemptFromQueueCap
					dispatchPolicy
				);
			},
			onLog: meteredOnLog,
			onTriggerFired: deps.onTriggerFired,
			evaluateGate: deps.evaluateGate,
			isActive: () => this.enabled,
			onGated: (gated) => {
				// The run manager owns `cue_events` writes and their stats
				// lineage; the engine owns the activity log.
				const result = this.runManager.recordSkippedRun({
					sessionId: gated.ownerSessionId,
					event: gated.event,
					subscriptionName: gated.subscription.name,
					pipelineName: gated.subscription.pipeline_name,
					status: 'gated',
					startedAt: gated.startedAt,
					chainRootId: gated.chainRootId,
					parentEventId: gated.parentEventId,
				});
				this.pushActivityLog(result);
				// A typed payload, so the renderer refreshes the activity list.
				// Not `runFinished`: nothing ran, and it must not count as a run.
				meteredOnLog('cue', `[CUE] Run gated: ${gated.subscription.name}`, {
					type: 'runGated',
					runId: result.runId,
					sessionId: result.sessionId,
					subscriptionName: result.subscriptionName,
					reason: gated.record.reason,
				} satisfies CueLogPayload);
				// No completion is raised: nothing ran, so no chain step may
				// fire off it, and no Conductor time is credited. A one-shot is
				// still consumed (see maybeSelfDestructOnce).
				this.maybeSelfDestructOnce(gated.ownerSessionId, result, gated.subscription.name);
			},
			scoreInjection: deps.scoreInjection,
			secondOpinion: deps.secondOpinion,
			lookupGitHubLogin: deps.lookupGitHubLogin,
			injectionQuarantine: createCueInjectionQuarantine(),
			onInjectionBlocked: (blocked) => {
				const result = this.runManager.recordSkippedRun({
					sessionId: blocked.ownerSessionId,
					event: blocked.event,
					subscriptionName: blocked.subscription.name,
					pipelineName: blocked.subscription.pipeline_name,
					status: 'blocked-injection',
					reason: blocked.record.reason,
					startedAt: blocked.startedAt,
					chainRootId: blocked.chainRootId,
					parentEventId: blocked.parentEventId,
				});
				this.pushActivityLog(result);
				// The typed payload refreshes the activity list and is what the
				// desktop turns into the red notice. Not `runFinished`: nothing
				// ran, so no chain step may fire off it and no time is credited.
				meteredOnLog('warn', `[CUE] Run blocked: ${blocked.subscription.name}`, {
					type: 'injectionBlocked',
					runId: result.runId,
					sessionId: result.sessionId,
					sessionName: result.sessionName,
					subscriptionName: result.subscriptionName,
					...(result.pipelineName ? { pipelineName: result.pipelineName } : {}),
					reason: blocked.record.reason,
					held: blocked.record.outcome === 'held',
					...(blocked.repeat ? { repeat: true } : {}),
					...(blocked.record.variable ? { variable: blocked.record.variable } : {}),
					...(blocked.record.score !== undefined ? { score: blocked.record.score } : {}),
				} satisfies CueLogPayload);
				// A blocked one-shot is a failed one: it is consumed unless the
				// subscription asked to be kept on failure.
				this.maybeSelfDestructOnce(blocked.ownerSessionId, result, blocked.subscription.name);
			},
		});
		this.sessionRuntimeService = createCueSessionRuntimeService({
			enabled: () => this.enabled,
			getSessions: deps.getSessions,
			onRefreshRequested: (sessionId, projectRoot) => {
				void this.refreshSession(sessionId, projectRoot).catch((error) => {
					void captureException(error, { operation: 'cue:refreshSession', sessionId });
					meteredOnLog('error', `[CUE] Failed to refresh session ${sessionId}: ${String(error)}`);
				});
			},
			onLog: meteredOnLog,
			onPreventSleep: deps.onPreventSleep,
			onAllowSleep: deps.onAllowSleep,
			registry: this.registry,
			onConfigLoaded: deps.pipelineFirstSeen?.record,
			dispatchSubscription: (...args) => this.dispatchService.dispatchSubscription(...args),
			clearQueue: (sessionId, preserveStartup) =>
				this.runManager.clearQueue(sessionId, preserveStartup),
			retainQueue: (sessionId, classify) => this.runManager.retainQueue(sessionId, classify),
			clearFanInState: (sessionId) => this.fanInTracker.clearForSession(sessionId),
			// A lift was granted for the subscription as it was. Drop it before a
			// reloaded source can fire, so an edited subscription is matched against
			// the waiver again instead of running once on the old lift.
			onSessionConfigRegistered: (sessionId) =>
				this.runtimeGuards.clearGuardLiftsForSession(sessionId),
			// Also covers a cue.yaml deleted while Cue was off. A project folder
			// that is not there at all is more likely a drive not mounted yet.
			onConfigMissing: (sessionId, projectRoot) => {
				if (fs.existsSync(projectRoot)) this.batteryHold.clearSession(sessionId);
			},
			selfDestruct: (projectRoot, subscriptionName) =>
				this.selfDestructSubscription(projectRoot, subscriptionName),
			isSelfEditSuppressed: (projectRoot, cooldownMs) =>
				this.runtimeGuards.isSelfEditSuppressed(projectRoot, cooldownMs),
		});
		this.completionService = createCueCompletionService({
			enabled: () => this.enabled,
			getSessions: () =>
				deps.getSessions().map((session) => ({ id: session.id, name: session.name })),
			getSessionConfigs: () => {
				const views = new Map<string, { config: CueConfig; ownershipWarning?: string }>();
				for (const [sessionId, state] of this.registry.snapshot()) {
					views.set(sessionId, {
						config: state.config,
						ownershipWarning: state.ownershipWarning,
					});
				}
				return views;
			},
			fanInTracker: this.fanInTracker,
			onDispatch: (
				ownerSessionId,
				sub,
				event,
				sourceSessionName,
				chainDepth,
				chainRootId,
				parentEventId
			) =>
				this.dispatchService.dispatchSubscription(
					ownerSessionId,
					sub,
					event,
					sourceSessionName,
					chainDepth,
					undefined, // no prompt override on chained completions
					chainRootId,
					parentEventId
				),
			onLog: meteredOnLog,
			maxChainDepth: MAX_CHAIN_DEPTH,
			getBoundaryPresetConfig,
		});
		this.queryService = createCueQueryService({
			getAllSessions: () =>
				deps.getSessions().map((session) => ({
					id: session.id,
					name: session.name,
					toolType: session.toolType,
					projectRoot: session.projectRoot,
				})),
			getSessionStates: () => this.registry.snapshot(),
			getActiveRunCount: (sessionId) => this.runManager.getActiveRunCount(sessionId),
			getFailureStreaks: (sessionId) => this.failureStreaks.list(sessionId),
			getBatteryWaiting: () => this.batteryHold.getStatus().waiting,
			// Use the partitioned/detailed loader so an inactive session's
			// dashboard view matches what the runtime will see when the engine
			// initializes that session. The legacy `loadCueConfig` skips
			// validation entirely, so the editor would render subscriptions
			// that the runtime later silently drops via `loadCueConfigDetailed`
			// - the user sees the sub in the editor, then activates Cue, and
			// it vanishes. Same loader on both paths keeps the views in sync.
			loadConfigForProjectRoot: (projectRoot) => {
				const result = loadCueConfigDetailed(projectRoot);
				return result.ok ? result.config : null;
			},
			loadPipelineFirstSeen: deps.pipelineFirstSeen?.load,
		});
		this.cleanupService = createCueCleanupService({
			fanInTracker: this.fanInTracker,
			registry: this.registry,
			getSessions: () => deps.getSessions().map((s) => ({ id: s.id })),
			getSessionTimeoutMs: (sessionId) => this.getSessionTimeoutMs(sessionId),
			getFanInTimeoutMs: (ownerSessionId, subscriptionName) => {
				const state = this.registry.get(ownerSessionId);
				const sub = state?.config.subscriptions?.find((s) => s.name === subscriptionName);
				const minutes =
					sub?.fan_in_timeout_minutes ?? state?.config.settings?.timeout_minutes ?? 30;
				return minutes * 60 * 1000;
			},
			getCurrentMinute: () => {
				const now = new Date();
				return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
			},
			...(deps.escalationGate
				? { sweepExpiredEscalations: () => deps.escalationGate!.expireStale() }
				: {}),
			onLog: meteredOnLog,
		});
		this.heartbeat = createCueHeartbeat({
			onBeforeTick: () => this.renewEngineLease(),
			onTick: () => {
				this.cleanupService.onTick();
				this.retryPendingPluginEvents();
			},
			// Route heartbeat-failure notifications through the metered log
			// channel so the engine's recordMetricFromPayload bumps the
			// heartbeatFailures counter exactly once per failure run.
			onFailure: (payload) => {
				this.meteredOnLog('warn', '[CUE] Heartbeat write failing', payload);
			},
			// Standalone only: no Electron powerMonitor 'resume' there, so a
			// late tick is the wake signal. The desktop already reconciles on
			// resume and must not do it twice.
			...(deps.runnerMode === 'standalone'
				? { onWallClockGap: () => this.reconcileAfterWake() }
				: {}),
		});
		this.recoveryService = createCueRecoveryService({
			onLog: meteredOnLog,
			getSessions: () => {
				const result = new Map<
					string,
					{ config: CueConfig; sessionName: string; ownershipWarning?: string }
				>();
				const allSessions = deps.getSessions();
				for (const [sessionId, state] of this.registry.snapshot()) {
					const session = allSessions.find((s) => s.id === sessionId);
					result.set(sessionId, {
						config: state.config,
						sessionName: session?.name ?? sessionId,
						ownershipWarning: state.ownershipWarning,
					});
				}
				return result;
			},
			onDispatch: (sessionId, sub, event) => {
				this.dispatchService.dispatchSubscription(sessionId, sub, event, sessionId);
			},
			firedRecord: this.registry,
			getCueHistoryRetentionDays: deps.getCueHistoryRetentionDays,
			resolveRunAttribution: deps.resolveRunAttribution,
		});
	}

	/**
	 * Enable the engine and scan all sessions for Cue configs.
	 *
	 * @param reason Why the engine is starting. Determines whether `app.startup`
	 *   subscriptions fire:
	 *   - `'system-boot'`: used at Electron launch (index.ts) AND when the user
	 *     enables Cue via the IPC handler (`cue:enable` calls
	 *     `requireEngine().start('system-boot')`). app.startup subscriptions fire
	 *     and are deduped per engine cycle (keys are cleared by stop()).
	 *   - `'user-toggle'` (default): direct engine.start() call without an explicit
	 *     reason (e.g. in tests or internal paths). app.startup does NOT fire -
	 *     only IPC-driven enables and Electron launch use 'system-boot'.
	 */
	async start(reason: SessionInitReason = 'user-toggle'): Promise<void> {
		if (this.enabled) return;

		// Cross-process guard (cue-engine-lock.ts): refuse to start a second
		// engine loop over the same data directory - a standalone
		// `maestro-cli cue engine` runner and this desktop instance (or two
		// standalone runners) dispatching the SAME subscriptions would
		// double-fire every trigger. Logged and returned, not thrown, to match
		// every other early-return failure path in this method (the DB-init
		// failure right below does the same) - existing callers (boot,
		// `cue:enable`) already treat a no-op start as "try again later."
		const lock = acquireCueEngineLock(this.deps.runnerMode ?? 'desktop');
		if (!lock.acquired) {
			const holder = describeCueEngineLockHolder(lock.heldBy).text;
			this.meteredOnLog(
				'error',
				`[CUE] Refusing to start: ${holder} The lock is for this data directory. This instance did not start; start it again once the lock is free.`
			);
			// Cue is switched on but another engine owns this data directory: say
			// why in the Cue modal and keep checking, exactly as a held lease does.
			this.leaseBlockedReason = holder;
			this.scheduleLeaseRetry();
			return;
		}

		if (!this.acquireEngineLease()) {
			// Cue is switched on but a peer owns the engine. Keep checking: when
			// that process quits, this one takes over on its own. Without this the
			// app stays silently idle until the user toggles Cue or restarts.
			releaseCueEngineLock();
			this.scheduleLeaseRetry();
			return;
		}

		const initResult = this.recoveryService.init();
		if (!initResult.ok) {
			releaseCueEngineLock();
			this.deps.engineLease?.release();
			// Without a reason the dashboard shows Cue switched on with nothing
			// running and nothing said, the same as a healthy idle engine.
			this.leaseBlockedReason = formatCueStartFailureReason(initResult.error);
			return;
		}
		this.clearLeaseRetry();
		this.startLockHeartbeat();

		// Rehydrate the activity log from sqlite so the Cue Modal shows recent
		// runs after an app restart instead of starting blank. Must run after
		// recoveryService.init() (which opens the DB and starts the history prune)
		// and before live runs start pushing to the in-memory log.
		this.hydrateActivityLogFromDb();
		// Reload rolling 24h spending and 1h rate windows from persisted
		// cue_events BEFORE admitting any work so restarts never bypass limits.
		this.hydrateRuntimeGuardsFromDb();

		this.startReason = reason === 'system-boot' ? 'system-boot' : null;
		this.enabled = true;
		// Before any session initializes: a heartbeat fires as its agent loads.
		this.batteryHold.start();
		const startGen = ++this.startGeneration;
		setCueSusFactorDispatchHandler((block, policyService) =>
			this.dispatchApprovedSusFactorBlock(block, policyService)
		);
		this.pendingPluginRestoreIds = new Set();
		this.deferredPluginRestoreOwners.clear();
		this.confirmedRemovedCueOwners.clear();
		// Reset metrics so startedAt reflects THIS start, not the collector's
		// construction. Without this, startedAt is fixed at engine-instance
		// creation time, making "uptime" rate calcs wrong across stop/start
		// cycles within the same Electron process.
		this.metrics.reset();
		// Data payload triggers a renderer refresh via cue:activityUpdate,
		// clearing any stale queue counters left over from a prior stop.
		this.meteredOnLog('cue', '[CUE] Engine started', {
			type: 'engineStarted',
		} satisfies CueLogPayload);

		// Reconcile any CP5 `'approving'` escalations interrupted by a crash
		// BEFORE snapshotting `cue_event_queue` so newly committed Phase 3 rows
		// are picked up by the normal startup queue restore below (PM-03).
		if (this.deps.escalationGate) {
			try {
				const reconciled = await this.deps.escalationGate.reconcileInFlight();
				if (reconciled.completed > 0 || reconciled.reverted > 0 || reconciled.expired > 0) {
					this.meteredOnLog(
						'info',
						`[CUE] Reconciled pending escalations on startup: ${reconciled.completed} completed, ${reconciled.reverted} reverted, ${reconciled.expired} expired`
					);
				}
			} catch (err) {
				this.meteredOnLog(
					'warn',
					`[CUE] Pending escalation startup reconciliation failed: ${errorText(err)}`
				);
			}
		}
		if (!this.enabled || this.startGeneration !== startGen) return;

		// Snapshot what a PREVIOUS run left in the queue before any session
		// initializes: initSession can enqueue this boot's own app.startup or
		// initial heartbeat behind a busy slot, and that enqueue persists a row
		// the restore below would otherwise run a second time.
		this.queuePersistence.beginRestoreEpoch();
		this.pendingPluginRestoreIds = this.queuePersistence.persistedIds(true);

		try {
			const sessions = this.deps.getSessions();
			await Promise.all(
				sessions.map((session) => this.sessionRuntimeService.initSession(session, { reason }))
			);
		} catch (error) {
			// A failed old start must not stop a newer engine cycle.
			if (startGen === this.startGeneration) this.stop();
			throw error;
		}
		if (!this.enabled || startGen !== this.startGeneration) return;
		// After initSession, so each agent's own failure_alert_threshold is known.
		this.seedFailureStreaks();

		// Phase 12A - restore persisted queue entries AFTER sessions are
		// initialized (so registry.get(...) has their configs / timeout). Each
		// entry is re-executed through the normal path so the run manager
		// re-applies concurrency gating + re-persists with a new persist id.
		// The prior persistId is discarded via remove() inside the restore
		// helper's session-missing drop path (if applicable), or is discarded
		// implicitly on re-enqueue since we never reuse the old id.
		this.retryPendingPluginEvents();

		// Replay any authenticated >4s webhook deliveries that were durably
		// persisted in `cue_webhook_pending_scores` before a crash or drain (PM-03).
		this.schedulePendingWebhookScoreReplay();

		// Partial fan-ins a previous run left on disk (standalone only). After
		// sessions init, so the subscriptions they belong to can be looked up.
		this.restoreFanInProgress();

		// Detect the gap since the previous run's last heartbeat. Heartbeat
		// subscriptions are skipped: each one already fired as its session
		// initialized above, and a catch-up would run it twice in a row.
		this.recoveryService.detectSleepAndReconcile({ atEngineStart: true });

		// Start heartbeat writer (30s interval)
		this.heartbeat.start();
	}

	private durableRestoreState(sessionId: string, name: string): DurableRestoreState {
		if (this.confirmedRemovedCueOwners.has(sessionId)) return 'removed';
		if (!this.deps.getSessions().some((session) => session.id === sessionId)) return 'deferred';
		const state = this.registry.get(sessionId);
		if (!state) return 'deferred';
		return state.config.subscriptions.some(
			(sub) => sub.name === name && sub.event === 'plugin.event'
		)
			? 'ready'
			: 'removed';
	}

	private restoreQueueEntry(sessionId: string, entry: RestoredQueueEntry): void {
		if (entry.deferred) {
			this.pendingPluginRestoreIds?.add(entry.persistId);
			this.deferredPluginRestoreOwners.set(entry.persistId, {
				sessionId,
				subscriptionName: entry.subscriptionName,
			});
			return;
		}
		if (!CUE_EVENT_TYPES.includes(entry.event.type)) return;
		// Remove the persisted row immediately - runManager.execute will
		// re-persist with a fresh id when it re-queues (or dispatches
		// immediately if a slot is available).
		if (!isDurableCueEvent(entry.event)) this.queuePersistence.remove(entry.persistId);
		// Pass the original queuedAt so drainQueue's staleness check
		// still reflects real user wait time, not the restart time.
		const accepted = this.runManager.execute(
			sessionId,
			entry.prompt,
			entry.event,
			entry.subscriptionName,
			entry.outputPrompt,
			entry.chainDepth,
			entry.cliOutput,
			entry.action,
			entry.command,
			entry.queuedAt,
			// Persisted queue rows don't carry pipelineName (no schema
			// column for it). The summary builder will fall back to
			// stripping the `-chain-N` suffix off subscriptionName, so
			// restored runs degrade gracefully to the legacy label.
			undefined,
			// Phase 01 - chain lineage round-tripped through the
			// queue table so resumed runs stay attached to their
			// chain root in stats. Roots and rows persisted before
			// usageStats was enabled come back as undefined.
			entry.chainRootId,
			entry.parentEventId,
			// The two action payloads that travel with the run instead of
			// being re-read from the subscription: a notify's `sticky`, and
			// the documents an `action: autorun` run was scheduled with.
			entry.notify,
			entry.autoRun,
			entry.turnSettings,
			// Work a drain deferred is not buffered overflow: restore all of it.
			entry.drainedAt !== undefined,
			entry.dispatchPolicy
		);
		if (isDurableCueEvent(entry.event)) {
			if (accepted === true) {
				this.queuePersistence.remove(entry.persistId);
				this.pendingPluginRestoreIds?.delete(entry.persistId);
			} else {
				this.pendingPluginRestoreIds?.add(entry.persistId);
			}
		}
	}

	/** Retry acknowledged startup work after plugin activation or a queue slot opens. */
	retryPendingPluginEvents(): void {
		if (
			!this.enabled ||
			this.drainInProgress ||
			this.retryingPluginRestore ||
			this.pendingPluginRestoreIds?.size === 0
		)
			return;
		this.retryingPluginRestore = true;
		try {
			if (this.pendingPluginRestoreIds === null) {
				this.pendingPluginRestoreIds = this.queuePersistence.persistedIds(true);
				if (this.pendingPluginRestoreIds === null) return;
				// A failed startup snapshot excludes current-start writes. Detached
				// queued rows explicitly rejoin; still-active accepted writes do not.
				for (const id of this.deferredPluginRestoreOwners.keys())
					this.pendingPluginRestoreIds.add(id);
			}
			const eligible = new Set(
				[...this.pendingPluginRestoreIds].filter((id) => {
					const owner = this.deferredPluginRestoreOwners.get(id);
					return (
						!owner ||
						this.durableRestoreState(owner.sessionId, owner.subscriptionName) !== 'deferred'
					);
				})
			);
			if (eligible.size === 0) return;
			const restored = this.queuePersistence.restoreAll(eligible);
			if (restored === null) return;
			// Drop only this successful read's candidates. Parked owners stay
			// pending without DB polling; accepted IDs stay excluded even if
			// removing the old row failed.
			for (const id of eligible) {
				this.pendingPluginRestoreIds.delete(id);
				this.deferredPluginRestoreOwners.delete(id);
			}
			for (const [sessionId, entries] of restored) {
				for (const entry of entries) this.restoreQueueEntry(sessionId, entry);
			}
		} finally {
			this.retryingPluginRestore = false;
		}
	}

	private pendingWebhookScoreKey(row: {
		sessionId: string;
		subscriptionName: string;
		path: string;
		deliveryId: string;
	}): string {
		return `${row.sessionId}\u0000${row.subscriptionName}\u0000${row.path}\u0000${row.deliveryId}`;
	}

	private hasLiveWebhookSubscription(sessionId: string, subscriptionName: string): boolean {
		const state = this.registry.get(sessionId);
		if (!state) return false;
		return state.config.subscriptions.some(
			(sub) =>
				sub.name === subscriptionName &&
				sub.event === 'webhook.received' &&
				sub.enabled !== false &&
				!(sub.agent_id && sub.agent_id !== sessionId) &&
				(!state.ownershipWarning || Boolean(sub.agent_id))
		);
	}

	/**
	 * Replay persisted `cue_webhook_pending_scores` rows whose webhook
	 * registrations are live. Serialized and guarded by an in-flight key set so
	 * late-loading sessions (via `refreshSession`) pick up rows skipped at boot
	 * without overlapping retries ever scoring the same row twice.
	 */
	private schedulePendingWebhookScoreReplay(): void {
		if (!this.enabled || this.drainInProgress) return;
		if (this.webhookScoreReplayInFlight) {
			this.webhookScoreReplayQueued = true;
			return;
		}
		const run = (async () => {
			do {
				this.webhookScoreReplayQueued = false;
				if (!this.enabled || this.drainInProgress) return;
				let rows: ReturnType<typeof listWebhookPendingScores>;
				try {
					if (
						typeof isCueDbReady !== 'function' ||
						typeof listWebhookPendingScores !== 'function' ||
						!isCueDbReady()
					) {
						return;
					}
					rows = listWebhookPendingScores();
				} catch (err) {
					// Partial unit-test mocks of cue-db may omit listWebhookPendingScores;
					// only log real runtime DB errors.
					const message = errorText(err);
					if (!message.includes('export is defined on the')) {
						this.meteredOnLog('warn', `[CUE] Failed to list pending webhook scores: ${message}`);
					}
					return;
				}
				const readyKeys: string[] = [];
				for (const row of rows) {
					if (!this.hasLiveWebhookSubscription(row.sessionId, row.subscriptionName)) continue;
					const key = this.pendingWebhookScoreKey(row);
					if (this.inFlightPendingWebhookReplayKeys.has(key)) continue;
					readyKeys.push(key);
				}
				if (readyKeys.length === 0) continue;
				for (const key of readyKeys) this.inFlightPendingWebhookReplayKeys.add(key);
				try {
					const replayed = await replayPendingWebhookScores();
					if (replayed > 0) {
						await settleWebhookAsyncScores();
					}
				} catch (err) {
					this.meteredOnLog(
						'warn',
						`[CUE] Failed to replay pending webhook scores: ${errorText(err)}`
					);
				} finally {
					for (const key of readyKeys) this.inFlightPendingWebhookReplayKeys.delete(key);
				}
			} while (this.webhookScoreReplayQueued && this.enabled && !this.drainInProgress);
		})().finally(() => {
			if (this.webhookScoreReplayInFlight === run) {
				this.webhookScoreReplayInFlight = null;
			}
			if (this.webhookScoreReplayQueued && this.enabled && !this.drainInProgress) {
				this.schedulePendingWebhookScoreReplay();
			}
		});
		this.webhookScoreReplayInFlight = run;
	}

	/**
	 * Take the cross-process engine lease. Returns false (engine must not start)
	 * only when another live process holds it; an I/O failure on the lease file
	 * itself is logged and the engine starts anyway, as it did before the lease
	 * existed, rather than leaving Cue off over an unwritable lock file.
	 */
	private acquireEngineLease(): boolean {
		const lease = this.deps.engineLease;
		if (!lease) return true;
		try {
			const result = lease.acquire();
			if (result.ok) {
				this.leaseAcquired = true;
				this.leaseBlockedReason = null;
				return true;
			}
			this.leaseBlockedReason = result.reason;
			this.meteredOnLog(
				'warn',
				`[CUE] Not starting: ${result.reason}. Only one Maestro process may run Cue for a data directory, or every subscription would fire twice.`
			);
			return false;
		} catch (err) {
			// Fail open, as before the lease existed. `leaseAcquired` stays false so
			// the heartbeat knows to TAKE the lease rather than renew one we never
			// took: `renew()` answers false for that, which reads as a takeover.
			this.leaseAcquired = false;
			this.meteredOnLog(
				'warn',
				`[CUE] Engine lease unavailable, starting without it: ${errorText(err)}`
			);
			void captureException(err, { operation: 'cue.engineLease.acquire' });
			return true;
		}
	}

	/**
	 * Poll for the lease while Cue is wanted but a peer holds it.
	 *
	 * Retries always use `'user-toggle'`, never the original `'system-boot'`: the
	 * app booted long ago, and `app.startup` subscriptions must not fire again
	 * just because a peer released the lease.
	 */
	private scheduleLeaseRetry(): void {
		if (this.leaseRetryTimer || !this.deps.engineLease) return;
		this.leaseRetryTimer = setInterval(() => {
			if (this.enabled) {
				this.clearLeaseRetry();
				return;
			}
			this.start('user-toggle');
		}, CUE_LEASE_RETRY_INTERVAL_MS);
		// Never hold the process open for a lease we do not have.
		this.leaseRetryTimer.unref?.();
	}

	private clearLeaseRetry(): void {
		if (!this.leaseRetryTimer) return;
		clearInterval(this.leaseRetryTimer);
		this.leaseRetryTimer = null;
	}

	/**
	 * Why the engine is idle while Cue is on, or `null` when it is not idle:
	 * another process holds the lease, or the database would not open (see
	 * `isCueStartFailureReason`).
	 */
	getLeaseBlockedReason(): string | null {
		return this.enabled ? null : this.leaseBlockedReason;
	}

	/**
	 * Heartbeat path for an engine that started fail-open, without the lease.
	 * Retries the acquire so a directory that becomes readable again is claimed,
	 * and stops only for the same reason `start()` would: a live peer holds it.
	 */
	private handleLeaseTakeover(logMessage: string, blockedReason: string): false {
		this.meteredOnLog('warn', logMessage);
		this.stopInternal({ preserveSharedQueue: true });
		// `stopInternal()` clears both; Cue is still switched on, so report why it is
		// idle and keep polling so this process takes over once the peer quits.
		this.leaseBlockedReason = blockedReason;
		this.scheduleLeaseRetry();
		return false;
	}

	private retryEngineLease(): boolean {
		const lease = this.deps.engineLease;
		if (!lease) return true;
		try {
			const result = lease.acquire();
			if (result.ok) {
				this.leaseAcquired = true;
				return true;
			}
			if (result.unreadable) {
				this.meteredOnLog('warn', `[CUE] Engine lease still unavailable: ${result.reason}`);
				return true;
			}
			return this.handleLeaseTakeover(
				`[CUE] Stopping: ${result.reason}. This engine had been running without the lease.`,
				result.reason
			);
		} catch (err) {
			this.meteredOnLog('warn', `[CUE] Engine lease still unavailable: ${errorText(err)}`);
			return true;
		}
	}

	/**
	 * Refresh the engine lease. When a peer has taken it over, stop this engine
	 * (the peer is running Cue now) and return false.
	 */
	private renewEngineLease(): boolean {
		const lease = this.deps.engineLease;
		if (!lease) return true;
		if (!this.leaseAcquired) return this.retryEngineLease();
		let stillHeld: boolean;
		try {
			stillHeld = lease.renew();
		} catch (err) {
			this.meteredOnLog('warn', `[CUE] Engine lease renewal failed: ${errorText(err)}`);
			return true;
		}
		if (stillHeld) return true;
		return this.handleLeaseTakeover(
			'[CUE] Another Maestro process took over the Cue engine lease; stopping this engine so subscriptions do not fire twice.',
			'Another Maestro process took over the Cue engine lease'
		);
	}

	/** Disable the engine, clearing all timers and watchers */
	stop(): void {
		this.stopInternal();
	}

	private teardownEngine(mode: 'stop' | 'drain', preserveSharedQueue?: boolean): void {
		this.overflowCoalescer.flush();
		this.dispatchService.holdUnansweredScreens();
		this.enabled = false;
		// What waits for power stays in the database, whichever way Cue goes down.
		this.batteryHold.stop();
		setCueSusFactorDispatchHandler(null);
		this.inFlightPendingWebhookReplayKeys.clear();
		this.webhookScoreReplayQueued = false;
		this.startReason = null;
		if (this.lockHeartbeat) {
			clearInterval(this.lockHeartbeat);
			this.lockHeartbeat = null;
		}
		if (mode === 'drain') {
			this.runManager.discardInMemory();
			this.runManager.setDraining(false);
			this.fanInTracker.forgetInMemory();
			this.sessionRuntimeService.clearAll();
			this.sessionRuntimeService.clearAllStartupKeys();
			releaseCueEngineLock();
		} else {
			releaseCueEngineLock();
			this.sessionRuntimeService.clearAll();
			this.sessionRuntimeService.clearAllStartupKeys();
			this.runManager.reset({ preservePersisted: preserveSharedQueue });
			this.fanInTracker.reset();
			this.runtimeGuards.reset();
			this.activeRunRoots.clear();
			this.failureStreaks.clear();
		}
		// Whichever way the engine goes down, it forgets the Auto Runs it started
		// with the rest of its in-memory chain state: one still going ends as a
		// new chain root.
		this.completionService.forgetAutoRunLaunches();
		this.heartbeat.stop();
		this.recoveryService.shutdown();
		if (mode === 'stop') {
			if (!preserveSharedQueue) this.deps.engineLease?.release();
			this.leaseAcquired = false;
		}
		this.metrics.reset();
		this.meteredOnLog('cue', '[CUE] Engine stopped', {
			type: 'engineStopped',
		} satisfies CueLogPayload);
	}

	private stopInternal(options?: { preserveSharedQueue?: boolean }): void {
		this.clearLeaseRetry();
		this.leaseBlockedReason = null;
		if (!this.enabled) return;

		this.startGeneration++;
		this.guardReplayEpoch++;
		this.clearQueuedGuardLookups();
		this.pendingPluginRestoreIds = new Set();
		this.deferredPluginRestoreOwners.clear();
		this.confirmedRemovedCueOwners.clear();
		this.teardownEngine('stop', options?.preserveSharedQueue);
	}

	/**
	 * Rebuild partial fan-ins from `cue_fan_in_state`, judged against the
	 * configs just loaded (see `CueFanInTracker.restore`).
	 */
	private restoreFanInProgress(): void {
		if (!this.fanInPersistence) return;
		const rows = this.fanInPersistence.loadAll();
		if (rows.length === 0) return;
		const result = this.fanInTracker.restore(rows, (ownerSessionId, subscriptionName) => {
			const state = this.registry.get(ownerSessionId);
			const sub = state?.config.subscriptions.find(
				(s) => s.name === subscriptionName && s.event === 'agent.completed' && s.enabled !== false
			);
			if (!state || !sub) return null;
			return { sub, settings: state.config.settings ?? {}, sources: getMatchingSources(sub) };
		});
		this.meteredOnLog(
			'cue',
			`[CUE] Restored fan-in progress: ${result.resumed} waiting, ${result.completed} complete, ${result.expired} timed out while down, ${result.invalid} dropped`
		);
	}

	/**
	 * Stop gracefully: accept no new work, let the runs in flight finish for up
	 * to `timeoutMs`, stop what is left through the stop ladder (recorded as
	 * `stopped`, which never chains), persist every queued event and every
	 * successor for the next start, then release the lock and close the
	 * database. The standalone runner calls it on SIGTERM / SIGINT; the
	 * desktop keeps using `stop()`, which is unchanged.
	 *
	 * Phases, one `engineDrain` log line each:
	 *  (a) `disarmed` - every trigger source and yaml watcher stopped, the run
	 *      manager gated: anything dispatched from now on (a late trigger, the
	 *      successor of a run that finishes, a fan-in completing) is queued
	 *      and persisted, never started, and the queue never drains.
	 *  (b) `waiting`  - until no run is active and every source has settled
	 *      the emits it already acknowledged, or the timeout.
	 *  (c) `stopping` - the runs still active are stopped through the ladder;
	 *      then wait for their processes (ladder grace plus a margin) and
	 *      kill whatever is left immediately.
	 *  (d) `persisted` - the queue is re-persisted with a drain stamp, which
	 *      exempts it from the restore-time stale drop (cue-queue-persistence).
	 *  (e) `finished` - memory released WITHOUT deleting persisted rows (unlike
	 *      `stop()`), lock released, database closed.
	 *
	 * Calling it again returns the same promise. `forceStop()` cuts it short.
	 */
	drain(options: { timeoutMs: number }): Promise<CueDrainReport> {
		if (this.drainInProgress) return this.drainInProgress;
		if (!this.enabled) {
			return Promise.resolve({
				forced: false,
				completed: 0,
				stopped: 0,
				persistedQueue: 0,
				partialFanIns: 0,
				durationMs: 0,
			});
		}
		this.drainInProgress = this.runDrain(Math.max(0, options.timeoutMs)).finally(() => {
			this.drainInProgress = null;
			this.forceDrain = null;
		});
		return this.drainInProgress;
	}

	/** Whether `CueEngine.drain()` is currently active (used by CP5 `CueEscalationGate`). */
	isDraining(): boolean {
		return this.drainInProgress !== null;
	}

	/**
	 * Dispatch a quarantined event approved with `dispatch: true`.
	 * Verifies and consumes the backing `cue.risk.susfactor-bypass` waiver receipt
	 * when a policy service is active so a once-approval can never run twice.
	 */
	async dispatchApprovedSusFactorBlock(
		block: CueSusFactorBlock,
		policyServiceOverride?: ReturnType<typeof getDesktopCuePolicyService>
	): Promise<boolean> {
		if (!this.enabled || this.drainInProgress) return false;
		const state = this.registry.get(block.sessionId);
		if (!state) return false;
		const sub = state.config.subscriptions.find(
			(s) => s.name === block.subscriptionName && s.enabled !== false
		);
		if (!sub) return false;

		let parsedEvent: CueEvent;
		try {
			const raw = JSON.parse(block.eventJson) as unknown;
			if (!raw || typeof raw !== 'object' || typeof (raw as CueEvent).type !== 'string') {
				return false;
			}
			parsedEvent = raw as CueEvent;
		} catch {
			return false;
		}

		const policyService = policyServiceOverride ?? getDesktopCuePolicyService();
		if (policyService) {
			const svcWithVerify = policyService as typeof policyService & {
				verifyAndConsumeSusFactorWaiver?: (input: {
					sessionId: string;
					subscriptionName: string;
					contentHash: string;
				}) => Promise<{ allowed: boolean; policyReceiptId?: string }>;
			};
			if (typeof svcWithVerify.verifyAndConsumeSusFactorWaiver === 'function') {
				const verified = await svcWithVerify.verifyAndConsumeSusFactorWaiver({
					sessionId: block.sessionId,
					subscriptionName: block.subscriptionName,
					contentHash: block.contentHash,
				});
				if (!verified.allowed) return false;
			} else {
				const decision = await policyService.evaluateAction({
					policyId: 'cue.risk.susfactor-bypass',
					chokePoint: 'trigger-admit',
					sessionId: block.sessionId,
					subscriptionName: block.subscriptionName,
					contentHash: block.contentHash,
					consumeOnceWaiver: true,
				});
				if (!decision.allowed) return false;
			}
		}

		const approvedEvent: CueEvent = {
			...parsedEvent,
			payload: {
				...(parsedEvent.payload ?? {}),
				...(block.detector === 'susfactor'
					? { susfactorApproved: true, susfactorContentHash: block.contentHash }
					: {}),
				...(block.policyReceiptId ? { policyReceiptId: block.policyReceiptId } : {}),
			},
		};
		const dispatched = this.dispatchService.dispatchSubscription(
			block.sessionId,
			sub,
			approvedEvent,
			block.detector === 'susfactor' ? 'susfactor-override' : 'quarantine-override',
			undefined,
			undefined,
			undefined,
			undefined,
			block.detector === 'injection-screen'
				? { injectionContentHash: block.contentHash }
				: undefined,
			'person'
		);
		return dispatched > 0;
	}

	/**
	 * Apply any runtime guard override (e.g. +25 chain runs, budget bump, breaker reset)
	 * and dispatch an approved CP5 escalation row from `cue_event_queue`.
	 * Skipped cleanly when the engine is stopped or draining (the durable queue row
	 * will replay automatically on next start).
	 */
	resumeApprovedEscalation(info: CueEscalationApprovedQueueInfo): void {
		const subKey = `${info.sessionId}\u0000${info.subscriptionName}`;
		const rateSubKey = `${info.sourceSessionId ?? info.sessionId}\u0000${info.subscriptionName}`;
		const numericOverride =
			typeof info.overrideValue === 'number' && Number.isFinite(info.overrideValue)
				? info.overrideValue
				: undefined;

		if (info.guardKind === 'max_chain_runs' && info.chainRootId) {
			this.runtimeGuards.grantExtraChainRuns(info.chainRootId, numericOverride ?? 25);
		} else if (info.guardKind === 'circuit_breaker') {
			this.runtimeGuards.resetCircuitBreaker(subKey);
		} else if (info.guardKind === 'rate_limit') {
			this.runtimeGuards.grantRateLimitBump(
				rateSubKey,
				numericOverride ?? 10,
				info.durationMs,
				undefined,
				info.expiresAt,
				info.waiverId
			);
		} else if (info.guardKind === 'cost_cap') {
			if (numericOverride !== undefined && numericOverride > 0) {
				this.runtimeGuards.grantDailyBudgetBump({
					extraCostUsd: numericOverride,
					ttlMs: info.durationMs,
					expiresAt: info.expiresAt,
					waiverId: info.waiverId,
				});
			}
		}

		if (info.applyOverrideOnly) return;
		if (!this.enabled || this.drainInProgress) return;

		const restored = this.queuePersistence.restoreAll(new Set([info.queueRowId]));
		if (!restored) return;
		for (const [sessionId, entries] of restored) {
			for (const entry of entries) {
				this.restoreQueueEntry(sessionId, entry);
			}
		}
	}

	/**
	 * A second shutdown signal: stop every run and kill every Cue process tree
	 * immediately, persist the queue, release the lock and close the database.
	 * Starts a drain first when none is running, so the same steps apply.
	 */
	forceStop(): void {
		if (!this.drainInProgress) {
			if (!this.enabled) return;
			this.forceNextDrain = true;
			void this.drain({ timeoutMs: 0 });
			return;
		}
		this.forceDrain?.();
	}

	private logDrain(phase: CueDrainPhase, message: string, count?: number): void {
		this.meteredOnLog('cue', `[CUE] Drain: ${message}`, {
			type: 'engineDrain',
			drainPhase: phase,
			...(count !== undefined ? { count } : {}),
		} satisfies CueLogPayload);
		try {
			this.deps.onDrainPhase?.(phase, message);
		} catch {
			// A reporting hook must not break the drain.
		}
	}

	private async runDrain(timeoutMs: number): Promise<CueDrainReport> {
		const startedAt = Date.now();
		let forced = this.forceNextDrain;
		this.forceNextDrain = false;
		const forcedSignal = new Promise<'forced'>((resolve) => {
			this.forceDrain = () => {
				forced = true;
				resolve('forced');
			};
		});
		const timers: Array<ReturnType<typeof setTimeout>> = [];
		const after = (ms: number) =>
			new Promise<'timeout'>((resolve) => {
				const timer = setTimeout(() => resolve('timeout'), ms);
				timer.unref?.();
				timers.push(timer);
			});
		const queuedCount = () =>
			[...this.runManager.getQueueStatus().values()].reduce((a, b) => a + b, 0);

		// (a) Accept no new work. The webhook listener stays bound until the
		// drain ends, answering 503 with Retry-After instead of refusing the
		// connection (released in the `finally` below, forced or not).
		const releaseWebhookListener = holdCueWebhookListener();
		this.runManager.setDraining(true);
		const disarmed = this.sessionRuntimeService.disarmAll();
		const inFlight = this.runManager.getActiveRuns().length;
		this.logDrain(
			'disarmed',
			`stopped ${disarmed} trigger source(s); ${inFlight} run(s) in flight, ${queuedCount()} queued event(s) held for the next start`,
			inFlight
		);

		try {
			// (b) Let the runs in flight finish.
			if (timeoutMs > 0) {
				this.logDrain(
					'waiting',
					`waiting up to ${Math.round(timeoutMs / 1000)}s for ${inFlight} run(s) to finish`,
					inFlight
				);
				await Promise.race([
					Promise.all([
						this.runManager.whenIdle(),
						this.sessionRuntimeService.settleAll(),
						settleWebhookAsyncScores(),
					]),
					after(timeoutMs),
					forcedSignal,
				]);
			}

			// (c) Stop what is left through the stop ladder.
			const remaining = this.runManager.getActiveRuns().map((run) => run.runId);
			if (remaining.length > 0 || forced) {
				this.logDrain(
					forced ? 'forced' : 'stopping',
					forced
						? `second signal: stopping ${remaining.length} run(s) and killing every Cue process now`
						: `timeout: stopping ${remaining.length} run(s) through the stop ladder`,
					remaining.length
				);
			}
			for (const runId of remaining) this.runManager.stopRun(runId);
			const live = this.deps.countLiveCueProcesses ?? (() => 0);
			// A stopped run whose launch had not spawned yet (executor load,
			// spawn spec, SSH probe) has no process to count, but it is still
			// settling: keep the lock until its launch returns. Its signal is
			// aborted, so it returns `stopped` without spawning. A launch still
			// pending at the deadline (or after a second signal) cannot spawn
			// either; it re-checks the signal right before spawning.
			const busy = () => live() > 0 || this.runManager.getUnsettledStoppedRunCount() > 0;
			if (!forced && busy()) {
				const deadline = Date.now() + BACKGROUND_STOP_GRACE_MS + DRAIN_PROCESS_EXIT_MARGIN_MS;
				while (busy() && Date.now() < deadline && !forced) {
					await Promise.race([after(DRAIN_PROCESS_POLL_MS), forcedSignal]);
				}
			}
			if (forced || live() > 0) this.deps.killAllCueProcessesNow?.();

			// (d) Persist what must survive.
			const persisted = this.runManager.persistQueueForRestart(Date.now());
			const partialFanIns = this.fanInTracker.getActiveTrackerKeys().length;
			this.logDrain(
				'persisted',
				`${persisted} queued event(s) persisted for the next start` +
					(partialFanIns > 0
						? `; ${partialFanIns} partial fan-in(s) ${this.fanInPersistence ? 'kept for the next start' : 'discarded'}`
						: ''),
				persisted
			);

			// (e) Release everything without deleting what was persisted.
			this.finishDrain();
			const report: CueDrainReport = {
				forced,
				completed: Math.max(0, inFlight - remaining.length),
				stopped: remaining.length,
				persistedQueue: persisted,
				partialFanIns,
				durationMs: Date.now() - startedAt,
			};
			this.logDrain(
				'finished',
				`${report.completed} run(s) finished, ${report.stopped} stopped, ${report.persistedQueue} queued event(s) persisted (${(report.durationMs / 1000).toFixed(1)}s${forced ? ', forced' : ''})`,
				report.completed
			);
			return report;
		} finally {
			for (const timer of timers) clearTimeout(timer);
			releaseWebhookListener();
		}
	}

	/**
	 * The drain's teardown: what `stop()` does, minus the two steps that delete
	 * persisted state. Memory is released first, so the session teardown's
	 * `clearQueue` / `clearFanInState` find nothing to delete.
	 */
	private finishDrain(): void {
		this.teardownEngine('drain');
	}

	/**
	 * Keep the cross-process lock fresh. A lock whose heartbeat stops is treated
	 * as stale (that is what protects against PID reuse), so a running engine
	 * must keep beating. If another engine has taken the lock over - this
	 * process was suspended past the stale window - stop rather than fire
	 * every trigger a second time beside it.
	 */
	private startLockHeartbeat(): void {
		const mode = this.deps.runnerMode ?? 'desktop';
		this.lockHeartbeat = setInterval(() => {
			if (touchCueEngineLock(mode) === 'lost') {
				this.meteredOnLog(
					'error',
					'[CUE] Another Cue engine took over the lock for this data directory - stopping this one to avoid firing every trigger twice.'
				);
				this.deps.onLockLost?.();
				// A drain in progress must not fall through to stop(), which
				// would delete the queue it is deferring; cut it short instead.
				if (this.drainInProgress) this.forceStop();
				else this.stop();
			}
		}, CUE_ENGINE_LOCK_HEARTBEAT_MS);
		// Never keep a process alive just to beat.
		this.lockHeartbeat.unref?.();
	}

	/** Re-read the YAML for a specific session, tearing down old subscriptions */
	async refreshSession(sessionId: string, requestedRoot: string): Promise<void> {
		// A drain has disarmed every trigger; a yaml change must not re-arm one.
		if (this.drainInProgress) return;
		// The root Cue reads is the one `getSessions()` resolves (for an SSH agent that
		// is the remote's host mount, not the remote path the renderer knows). A caller
		// passing the raw session root would otherwise read "missing" and tear the
		// config down. Unknown sessions keep the caller's root.
		const projectRoot =
			this.deps.getSessions().find((session) => session.id === sessionId)?.projectRoot ??
			requestedRoot;
		// When the engine started with 'system-boot', sessions that arrive via
		// refreshSession (the typical path at boot, since getSessions() is empty
		// when start() fires) should still get their app.startup triggers.
		const reason = this.startReason ?? 'refresh';
		cueDebugLog('engine:refreshSession:start', { sessionId, projectRoot, reason });
		const result = await this.sessionRuntimeService.refreshSession(sessionId, projectRoot, reason);
		if (result.reloaded || result.configRemoved) {
			// A lift was granted for the subscription as it was; an edit must be
			// matched against the waiver again before the guard lifts. A reload
			// already dropped them when the new config registered, before its
			// sources started (`onSessionConfigRegistered`); a removed config
			// registers nothing, so this call is the one that covers it.
			this.runtimeGuards.clearGuardLiftsForSession(sessionId);
		}
		if (result.reloaded) {
			this.confirmedRemovedCueOwners.delete(sessionId);
			this.schedulePendingWebhookScoreReplay();
		} else if (result.configRemoved) {
			this.confirmedRemovedCueOwners.add(sessionId);
		}
		this.retryPendingPluginEvents();
		cueDebugLog('engine:refreshSession:result', {
			sessionId,
			projectRoot,
			sessionName: result.sessionName,
			reloaded: result.reloaded,
			configRemoved: result.configRemoved,
			activeCount: result.activeCount,
			kind: 'kind' in result ? (result as { kind?: string }).kind : undefined,
		});
		if (result.reloaded && result.sessionName) {
			this.meteredOnLog(
				'cue',
				`[CUE] Config reloaded for "${result.sessionName}" (${result.activeCount ?? 0} subscriptions)`,
				{ type: 'configReloaded', sessionId } satisfies CueLogPayload
			);
			// A hand-edited cue.yaml can open capacity (command lane turned on,
			// a cap raised) just like the Settings panel can, so admit whatever
			// queued work now fits instead of waiting for a run to finish.
			this.runManager.drainAllQueues();
		} else if (result.configRemoved && result.sessionName) {
			this.meteredOnLog('cue', `[CUE] Config removed for "${result.sessionName}"`, {
				type: 'configRemoved',
				sessionId,
			} satisfies CueLogPayload);
		}
	}

	/** Teardown all subscriptions for a session */
	removeSession(sessionId: string): void {
		this.sessionRuntimeService.removeSession(sessionId);
		this.runtimeGuards.clearGuardLiftsForSession(sessionId);
		// This API also tears down root moves and dormant agents. Only the
		// raw-store deletion together with this explicit teardown is terminal.
		if (this.deps.hasStoredSession?.(sessionId) === false) {
			this.confirmedRemovedCueOwners.add(sessionId);
			this.queuePersistence.clearSession(sessionId, { includeDurable: true });
			this.batteryHold.clearSession(sessionId);
		} else this.confirmedRemovedCueOwners.delete(sessionId);
		this.retryPendingPluginEvents();
		this.failureStreaks.clearSession(sessionId);
	}

	/**
	 * Every current consecutive-failure streak, including ones still below the
	 * alert threshold (`failing: false`). Feeds `cue list`.
	 */
	getFailureStreaks(): CueFailureStreak[] {
		return this.failureStreaks.list();
	}

	/** The agents a subscription's work runs on, when `sessionId` runs its trigger. */
	private runTargets(sessionId: string, sub: CueSubscription): string[] {
		return sub.fan_out?.length ? fanOutTargetIds(sub, this.deps.getSessions()) : [sessionId];
	}

	private isAgentElsewhere(sessionId: string): boolean {
		return this.deps.isAgentElsewhere?.(sessionId) === true;
	}

	/** Whether Cue holds work for power, and what is waiting. */
	getBatteryStatus(): CueBatteryStatus {
		return this.batteryHold.getStatus();
	}

	/**
	 * Every enabled subscription, once per agent that runs its trigger, by the
	 * rule the runtime arms sources with: the agent it names, or, when it names
	 * none, the owner of its cue.yaml.
	 */
	private wiredSubscriptions(): CueWiredSubscription[] {
		const wired: CueWiredSubscription[] = [];
		for (const [sessionId, state] of this.registry.snapshot()) {
			for (const subscription of state.config.subscriptions) {
				if (subscription.enabled === false) continue;
				if (subscription.agent_id ? subscription.agent_id !== sessionId : state.ownershipWarning) {
					continue;
				}
				wired.push({ sessionId, subscription });
			}
		}
		return wired;
	}

	/** Returns status of all sessions with Cue configs */
	getStatus() {
		return this.queryService.getStatus();
	}

	/** Returns currently running Cue executions */
	getActiveRuns(): CueRunResult[] {
		return this.runManager.getActiveRuns();
	}

	/**
	 * Snapshot the live stdout/stderr buffers for an in-flight Cue run. Returns
	 * null when the runId isn't currently active. Used by the dashboard's
	 * "expand to see live logs" UX so the user can introspect a long-running
	 * agent without leaving the modal.
	 */
	getRunLiveOutput(runId: string): { stdout: string; stderr: string } | null {
		return getCueRunLiveOutput(this.liveProcessId(runId));
	}

	/** What an active run's agent has said and done. Null for a run with no story (a shell command). */
	getRunStory(runId: string): CueRunStory | null {
		return getCueRunStory(this.liveProcessId(runId));
	}

	/** Where each active run is now, and how long its completed runs usually take. */
	getActiveRunProgress(): CueRunProgress[] {
		return this.getActiveRuns().map((run) => ({
			runId: run.runId,
			...summarizeCueRunStory(this.getRunStory(run.runId)),
			typical: getCueTypicalRuntime(run.sessionId, run.subscriptionName),
		}));
	}

	/** A run in its output-prompt phase is working in a second process, under that process's id. */
	private liveProcessId(runId: string): string {
		return this.runManager.getActiveRunMap().get(runId)?.processRunId ?? runId;
	}

	/** Returns recent completed/failed runs */
	getActivityLog(limit?: number): CueRunResult[] {
		return this.activityLog.getAll(limit);
	}

	/**
	 * Flip the `enabled` flag on a single subscription in its owning session's
	 * cue.yaml, then refresh that session so the trigger sources reattach.
	 *
	 * `subscriptionId` follows the `${sessionId}::${pipeline}::${name}` shape
	 * the web server's `setGetCueSubscriptionsCallback` emits via
	 * `composeCueSubscriptionId` - same identity we surface to remote callers
	 * (CLI / web UI). The pipeline discriminator is what guarantees we don't
	 * silently mutate the wrong row when two pipelines in the same session
	 * each define a sub with the same name. Anything that can't be parsed
	 * back to a live session + matching subscription returns `false` so the
	 * caller can surface a "no such subscription" failure to the user instead
	 * of silently doing nothing.
	 *
	 * Concurrency: the read-modify-write cycle is serialised per `projectRoot`
	 * via the shared cue.yaml lock (`updateCueYaml` in `cue-yaml-write.ts`). Two concurrent toggles for subs in the same
	 * project (rapid web-UI clicks, a toggle racing a pipeline-editor save)
	 * would otherwise let whichever write lands second silently discard the
	 * first one's `enabled` flip. The chain also re-reads the YAML immediately
	 * before mutating so a writer that intervened *outside* the chain (any
	 * non-engine writer of cue.yaml) is observed and rolled into the next
	 * write rather than overwritten with stale state.
	 *
	 * Comments and field ordering in the raw YAML are NOT preserved - the
	 * implementation parses → mutates → serialises. That matches the existing
	 * pipeline-editor write path (which also re-emits the YAML from a
	 * structured graph), and is acceptable for a single-field flip from a
	 * remote toggle.
	 */
	async setSubscriptionEnabled(subscriptionId: string, enabled: boolean): Promise<boolean> {
		const parsedId = parseCueSubscriptionId(subscriptionId);
		if (!parsedId) return false;
		const { sessionId, pipeline: targetPipeline, name: subName } = parsedId;

		const session = this.deps.getSessions().find((s) => s.id === sessionId);
		if (!session) return false;
		const projectRoot = session.projectRoot;
		if (!projectRoot) return false;

		// The shared per-root cue.yaml lock (and re-run on a stale read) keeps a
		// toggle, a `time.once` self-destruct, a Scheduled Tasks edit, and any
		// other writer from trampling each other's read-modify-write cycle.
		try {
			return await updateCueYaml(projectRoot, () =>
				this.runSubscriptionEnabledWrite(sessionId, projectRoot, targetPipeline, subName, enabled)
			);
		} catch (err) {
			if (err instanceof CueYamlConflictError) return false;
			throw err;
		}
	}

	/**
	 * Remove a subscription from cue.yaml. `removeSubscriptionFromYaml` takes the
	 * shared per-root cue.yaml lock itself, so it is NOT wrapped in another one
	 * here (the lock is not re-entrant). The single entry point for both the
	 * run-completion self-destruct path and the trigger-source
	 * `requestSelfDestruct` callback wired into the runtime service.
	 */
	private selfDestructSubscription(
		projectRoot: string,
		subscriptionName: string
	): Promise<SelfDestructResult> {
		return removeSubscriptionFromYaml(projectRoot, subscriptionName);
	}

	private async runSubscriptionEnabledWrite(
		sessionId: string,
		projectRoot: string,
		targetPipeline: string,
		subName: string,
		enabled: boolean
	): Promise<boolean> {
		const changed = await this.patchSubscriptionRecords(
			sessionId,
			projectRoot,
			'setSubscriptionEnabled',
			new Set([subName]),
			targetPipeline,
			(record) => {
				record.enabled = enabled;
			}
		);
		return changed.length > 0;
	}

	/**
	 * Read cue.yaml, apply `mutate` to every subscription record that is named
	 * in `names` AND belongs to `targetPipeline`, write the file back, and
	 * refresh the session so the change takes effect. Returns the names that
	 * were changed; empty when nothing matched or the file could not be read
	 * or written (the failure is reported to Sentry).
	 *
	 * Matching BOTH pipeline AND name is deliberate. Without the pipeline
	 * discriminator, two same-named subs in different pipelines under one
	 * session would have indistinguishable ids and a name-only match could
	 * silently change the wrong row.
	 *
	 * Callers run this inside {@link updateCueYaml}: it is a read, a mutate and
	 * a write, and a stale read throws `CueYamlConflictError` so the attempt
	 * re-runs on the fresh text.
	 */
	private async patchSubscriptionRecords(
		sessionId: string,
		projectRoot: string,
		operation: string,
		names: ReadonlySet<string>,
		targetPipeline: string,
		mutate: (record: Record<string, unknown>) => void
	): Promise<string[]> {
		const file = readCueConfigFile(projectRoot);
		if (!file) return [];

		let parsed: unknown;
		try {
			parsed = yaml.load(file.raw);
		} catch (err) {
			captureException(err, { operation: `${operation}:yamlLoad`, sessionId });
			return [];
		}
		if (!parsed || typeof parsed !== 'object') return [];
		const subs = (parsed as Record<string, unknown>).subscriptions;
		if (!Array.isArray(subs)) return [];

		const changed: string[] = [];
		for (const sub of subs) {
			if (!sub || typeof sub !== 'object') continue;
			const subRecord = sub as Record<string, unknown>;
			if (typeof subRecord.name !== 'string' || !names.has(subRecord.name)) continue;
			// One row per name: names are unique within a pipeline, and a
			// hand-edited duplicate must not be changed twice.
			if (changed.includes(subRecord.name)) continue;
			const subPipeline = pipelineKeyForSubscription({
				name: subRecord.name,
				pipeline_name:
					typeof subRecord.pipeline_name === 'string' ? subRecord.pipeline_name : undefined,
			});
			if (subPipeline !== targetPipeline) continue;
			mutate(subRecord);
			changed.push(subRecord.name);
		}
		if (changed.length === 0) return [];

		// Throws CueYamlConflictError on a stale read: updateCueYaml re-runs us.
		try {
			const serialized = yaml.dump(parsed, { lineWidth: -1, noRefs: true });
			guardedCueYamlWriteSync(projectRoot, file.raw, () =>
				writeCueConfigFile(projectRoot, serialized)
			);
		} catch (err) {
			// A stale read is retried by updateCueYaml, not reported as a write failure.
			if (err instanceof CueYamlConflictError) throw err;
			captureException(err, { operation: `${operation}:yamlWrite`, sessionId });
			return [];
		}

		await this.refreshSession(sessionId, projectRoot);
		return changed;
	}

	/**
	 * Set or remove the `gate` on a subscription in its owning session's
	 * cue.yaml (`gate: null` removes it), then refresh that session.
	 *
	 * This is the `maestro-cli cue gate` half of the Gate field on a trigger
	 * node in the pipeline editor, and it lands where that field does: on
	 * EVERY subscription that is the same visual trigger as the one named
	 * (see `isSameTriggerGroup`). A trigger that fans out is several
	 * subscriptions in the file; gating one of them would leave the other
	 * branches firing on every event, and would split one trigger node in two
	 * the next time the editor loads the file.
	 *
	 * Identity and concurrency are {@link setSubscriptionEnabled}'s: the id is
	 * `${sessionId}::${pipeline}::${name}` and the write is serialised per
	 * project root.
	 */
	async setSubscriptionGate(
		subscriptionId: string,
		gate: CueGateSetting | null
	): Promise<CueGateWriteResult> {
		const parsedId = parseCueSubscriptionId(subscriptionId);
		if (!parsedId) return { ok: false, error: `"${subscriptionId}" is not a subscription id.` };
		const { sessionId, pipeline: targetPipeline, name: subName } = parsedId;

		if (gate) {
			const problem = cueGateConditionProblem(gate.condition);
			if (problem) return { ok: false, error: problem };
		}

		const session = this.deps.getSessions().find((s) => s.id === sessionId);
		const projectRoot = session?.projectRoot;
		if (!projectRoot) return { ok: false, error: `No agent owns subscription "${subName}".` };

		return await this.patchTriggerGroup(
			sessionId,
			projectRoot,
			'setSubscriptionGate',
			subName,
			targetPipeline,
			'gate',
			(record) => writeCueGateFields(record, gate)
		);
	}

	/**
	 * Set the prompt-injection screen on a subscription in its owning
	 * session's cue.yaml (`screen_injection` / `injection_threshold`), then
	 * refresh that session.
	 *
	 * The `maestro-cli cue screen` half of the screen field on a trigger node
	 * in the pipeline editor. Like {@link setSubscriptionGate} it lands on
	 * every subscription of the named trigger, for the same reason: the editor
	 * stores the setting on the trigger node, and screening one branch of a
	 * fan-out would split that node in two on the next load.
	 */
	async setSubscriptionInjectionScreen(
		subscriptionId: string,
		setting: CueInjectionScreenSetting
	): Promise<CueInjectionScreenWriteResult> {
		const parsedId = parseCueSubscriptionId(subscriptionId);
		if (!parsedId) return { ok: false, error: `"${subscriptionId}" is not a subscription id.` };
		const { sessionId, pipeline: targetPipeline, name: subName } = parsedId;

		if (setting.threshold !== undefined) {
			const problem = cueInjectionThresholdProblem(setting.threshold);
			if (problem) return { ok: false, error: problem };
		}

		const session = this.deps.getSessions().find((s) => s.id === sessionId);
		const projectRoot = session?.projectRoot;
		if (!projectRoot) return { ok: false, error: `No agent owns subscription "${subName}".` };

		return await this.patchTriggerGroup(
			sessionId,
			projectRoot,
			'setSubscriptionInjectionScreen',
			subName,
			targetPipeline,
			'screen',
			(record) => writeCueInjectionScreenFields(record, setting)
		);
	}

	/**
	 * Set or remove `on_battery` on a subscription in its owning session's
	 * cue.yaml (`null` removes it: follow the Save battery setting), then refresh
	 * that session. The `maestro-cli cue battery` half of the On battery field on
	 * a trigger node; like {@link setSubscriptionGate} it lands on every
	 * subscription of the named trigger.
	 */
	async setSubscriptionOnBattery(
		subscriptionId: string,
		onBattery: CueOnBattery | null
	): Promise<CueOnBatteryWriteResult> {
		const parsedId = parseCueSubscriptionId(subscriptionId);
		if (!parsedId) return { ok: false, error: `"${subscriptionId}" is not a subscription id.` };
		const { sessionId, pipeline: targetPipeline, name: subName } = parsedId;

		const session = this.deps.getSessions().find((s) => s.id === sessionId);
		const projectRoot = session?.projectRoot;
		if (!projectRoot) return { ok: false, error: `No agent owns subscription "${subName}".` };

		const sub = this.registry
			.get(sessionId)
			?.config.subscriptions.find(
				(s) => s.name === subName && pipelineKeyForSubscription(s) === targetPipeline
			);
		// The validator refuses the key on these events, so writing it would make
		// the subscription stop loading.
		if (onBattery && sub && !cueEventCanHoldOnBattery(sub.event)) {
			return { ok: false, error: `"${subName}" never waits for power: ${sub.event} always runs.` };
		}

		return await this.patchTriggerGroup(
			sessionId,
			projectRoot,
			'setSubscriptionOnBattery',
			subName,
			targetPipeline,
			'battery choice',
			(record) => writeCueOnBatteryField(record, onBattery)
		);
	}

	/**
	 * Apply `mutate` to every subscription of the named trigger (see
	 * {@link triggerGroupNames}) under the shared cue.yaml lock, re-running on
	 * a stale read like {@link setSubscriptionEnabled}. The gate, the
	 * injection screen and the battery choice are all trigger-node settings, so
	 * all three land here.
	 */
	private async patchTriggerGroup(
		sessionId: string,
		projectRoot: string,
		operation: string,
		subName: string,
		targetPipeline: string,
		what: 'gate' | 'screen' | 'battery choice',
		mutate: (record: Record<string, unknown>) => void
	): Promise<{ ok: true; updated: string[] } | { ok: false; error: string }> {
		let updated: string[];
		try {
			updated = await updateCueYaml(projectRoot, () =>
				this.patchSubscriptionRecords(
					sessionId,
					projectRoot,
					operation,
					this.triggerGroupNames(sessionId, subName, targetPipeline),
					targetPipeline,
					mutate
				)
			);
		} catch (err) {
			if (!(err instanceof CueYamlConflictError)) throw err;
			return {
				ok: false,
				error: `Could not write the ${what}: cue.yaml kept changing while it was being written. Try again.`,
			};
		}
		if (updated.length === 0) {
			return {
				ok: false,
				error: `Could not write the ${what}: subscription "${subName}" was not found in cue.yaml, or the file could not be read or written.`,
			};
		}
		return { ok: true, updated };
	}

	/**
	 * The names of every subscription that is the same visual trigger as the
	 * one named (see `isSameTriggerGroup`), the named one included. Call it
	 * inside the per-root write chain: siblings are read from the config the
	 * engine has loaded, so a write queued ahead is already reflected. When the
	 * session is not loaded, only the named subscription is returned.
	 */
	private triggerGroupNames(
		sessionId: string,
		subName: string,
		targetPipeline: string
	): Set<string> {
		const loaded = this.registry.get(sessionId)?.config.subscriptions ?? [];
		const anchor = loaded.find(
			(sub) => sub.name === subName && pipelineKeyForSubscription(sub) === targetPipeline
		);
		const names = new Set([subName]);
		if (anchor) {
			for (const sub of loaded) {
				if (isSameTriggerGroup(anchor, sub)) names.add(sub.name);
			}
		}
		return names;
	}

	/**
	 * The fleet summary behind the Dashboard tab and `maestro-cli cue fleet`:
	 * runs by hour, upcoming fires, chains and what needs attention.
	 */
	getFleetSummary(nowMs: number = Date.now()): CueFleetSummary {
		return getCueFleetSummary(this.fleetSources(), nowMs);
	}

	/** What every subscription does on battery, and why: the Battery tab and `cue battery`. */
	getBatteryList(): CueBatteryList {
		return getCueBatteryList(this.fleetSources());
	}

	/** What ran in one window of the fleet chart, per agent and subscription. */
	getFleetHourRuns(options: {
		startMs: number;
		endMs: number;
		includeHeartbeats: boolean;
	}): CueFleetRunGroup[] {
		return getCueFleetHourRuns(this.fleetSources(), options);
	}

	private fleetSources(): CueFleetSources {
		return {
			isEnabled: () => this.isEnabled(),
			getStatus: () => this.getStatus(),
			getGraphData: () => this.getGraphData(),
			getQueueStatus: () => this.getQueueStatus(),
			getActiveRunCount: () => this.getActiveRuns().length,
			getRetentionDays: () =>
				resolveCueHistoryRetentionDays(this.deps.getCueHistoryRetentionDays?.()),
			getFailureStreaks: () => this.getFailureStreaks(),
			getStoredFailureStreaks: () => this.getStoredFailureStreaks(),
			getAgents: () => this.deps.getSessions(),
			getNextFireAt: (sessionId, subscriptionName) =>
				this.registry
					.get(sessionId)
					?.sourcesBySubscription?.get(subscriptionName)
					?.nextTriggerAt() ?? null,
			getBatteryStatus: () => this.getBatteryStatus(),
			isAgentElsewhere: (sessionId) => this.isAgentElsewhere(sessionId),
			isHistoryAvailable: () => isCueHistoryReadable(),
		};
	}

	/** Stops a specific running execution */
	stopRun(runId: string): boolean {
		const result = this.runManager.stopRun(runId);
		return result;
	}

	/**
	 * Look for a granted timed waiver that covers a `cost_cap` or `rate_limit`
	 * hit and, when one matches, lift that guard for the subscription in its
	 * pipeline until the waiver expires. Returns whether a lift was installed.
	 */
	private async liftGuardByWaiver(
		hit: CueRuntimeGuardHit,
		policyId: string,
		projectRoot: string | undefined
	): Promise<boolean> {
		const gate = this.deps.escalationGate;
		if (!gate || (hit.guardKind !== 'cost_cap' && hit.guardKind !== 'rate_limit')) return false;
		const policySessionId = hit.dispatchPolicy?.sourceSessionId ?? hit.sessionId;
		// Read before the lookup: a reload while it runs makes its answer stale.
		const epoch = this.runtimeGuards.guardLiftEpoch(policySessionId);
		let waiver: { waiverId: string; expiresAt: number } | null = null;
		try {
			waiver = await gate.findGuardWaiver({
				policyId,
				sessionId: policySessionId,
				subscriptionName: hit.subscriptionName,
				pipelineName: hit.pipelineName,
				projectRoot,
			});
		} catch (err) {
			this.meteredOnLog(
				'warn',
				`[CUE] Waiver lookup failed for "${hit.subscriptionName}"; the limit stays in force: ${errorText(err)}`
			);
			return false;
		}
		if (!waiver) return false;
		const lifted = this.runtimeGuards.liftGuard(
			hit.guardKind,
			`${policySessionId}\u0000${hit.subscriptionName}`,
			{ ...waiver, pipelineName: hit.pipelineName, epoch }
		);
		if (!lifted) return false;
		this.meteredOnLog(
			'info',
			`[CUE] "${hit.subscriptionName}" ${hit.guardKind} lifted by waiver ${waiver.waiverId} until ${new Date(waiver.expiresAt).toISOString()}`
		);
		return true;
	}

	/**
	 * Whether the subscription a guard hit belongs to is still loaded and
	 * enabled. Looked up the way the run manager reads live settings: by the
	 * policy session, with an output phase (`<name>:output`) under its base name.
	 */
	private isGuardHitSubscriptionLive(hit: CueRuntimeGuardHit): boolean {
		const policySessionId = hit.dispatchPolicy?.sourceSessionId ?? hit.sessionId;
		const subs = this.registry.get(policySessionId)?.config.subscriptions;
		if (!subs) return false;
		const name = hit.subscriptionName;
		const baseName = name.endsWith(':output') ? name.slice(0, -':output'.length) : name;
		const sub =
			subs.find((s) => s.name === name) ??
			(baseName !== name ? subs.find((s) => s.name === baseName) : undefined);
		return sub !== undefined && sub.enabled !== false;
	}

	/**
	 * A queued entry is held on a timed `cost_cap` or `rate_limit` guard. A
	 * waiver granted after it queued should admit it now, not when the window
	 * ends: look one up and drain the queues again when it lifts the guard.
	 * One lookup per subscription at a time, and a "none" answer holds for
	 * `QUEUED_GUARD_LOOKUP_RETRY_MS` so a busy drain does not repeat it.
	 */
	private liftQueuedGuardHold(hit: CueRuntimeGuardHit): void {
		if (!this.deps.escalationGate) return;
		const policySessionId = hit.dispatchPolicy?.sourceSessionId ?? hit.sessionId;
		const key = `${hit.guardKind}\u0000${policySessionId}\u0000${hit.subscriptionName}\u0000${hit.pipelineName ?? ''}`;
		const now = Date.now();
		const holdUntil = this.queuedGuardLookups.get(key);
		if (holdUntil !== undefined && holdUntil > now) return;
		this.queuedGuardLookups.set(key, Number.POSITIVE_INFINITY);
		const epoch = this.guardReplayEpoch;
		const session = this.deps.getSessions().find((s) => s.id === hit.sessionId);
		const projectRoot = hit.dispatchPolicy?.sourceProjectRoot ?? session?.projectRoot;
		void this.liftGuardByWaiver(hit, 'cue.risk.cost-or-rate-cap-bypass', projectRoot).then(
			(lifted) => {
				if (epoch !== this.guardReplayEpoch) return;
				if (!lifted) {
					this.queuedGuardLookups.set(key, Date.now() + QUEUED_GUARD_LOOKUP_RETRY_MS);
					this.scheduleQueuedGuardRetry();
					return;
				}
				this.queuedGuardLookups.delete(key);
				if (this.enabled && !this.drainInProgress) this.runManager.drainAllQueues();
			}
		);
	}

	/**
	 * After a "none" answer, drain again when it expires: the drain reports any
	 * entry still held, which looks for a waiver once more. One timer covers
	 * every held subscription. It fires at the earliest answer that has not
	 * expired yet, so a later answer still gets its own drain when the earlier
	 * entry has left the queue. Answers that expired without a new lookup are
	 * dropped, so the timer stops once nothing is held.
	 */
	private scheduleQueuedGuardRetry(): void {
		if (this.queuedGuardRetryTimer) {
			clearTimeout(this.queuedGuardRetryTimer);
			this.queuedGuardRetryTimer = null;
		}
		const now = Date.now();
		let nextAt = Number.POSITIVE_INFINITY;
		for (const holdUntil of this.queuedGuardLookups.values()) {
			if (holdUntil > now && holdUntil < nextAt) nextAt = holdUntil;
		}
		if (!Number.isFinite(nextAt)) return;
		this.queuedGuardRetryTimer = setTimeout(() => {
			this.queuedGuardRetryTimer = null;
			const firedAt = Date.now();
			for (const [key, holdUntil] of this.queuedGuardLookups) {
				if (holdUntil <= firedAt) this.queuedGuardLookups.delete(key);
			}
			if (this.enabled && !this.drainInProgress) this.runManager.drainAllQueues();
			this.scheduleQueuedGuardRetry();
		}, nextAt - now);
		this.queuedGuardRetryTimer.unref?.();
	}

	private clearQueuedGuardLookups(): void {
		this.queuedGuardLookups.clear();
		if (!this.queuedGuardRetryTimer) return;
		clearTimeout(this.queuedGuardRetryTimer);
		this.queuedGuardRetryTimer = null;
	}

	/** Stops all running executions and clears all queues */
	stopAll(): void {
		this.guardReplayEpoch++;
		this.clearQueuedGuardLookups();
		this.runManager.stopAll();
	}

	/** Returns master enabled state */
	isEnabled(): boolean {
		return this.enabled;
	}

	/**
	 * Re-run sleep detection and trigger immediate GitHub polls. Called by the
	 * Electron main process on `powerMonitor.on('resume')` so a laptop that's
	 * been asleep - long enough for time-based or PR/issue triggers to be
	 * missed - catches up within seconds of the lid opening.
	 *
	 * Sequence:
	 *  1. Stop the heartbeat writer so its 30s tick can't clobber `last_seen`
	 *     before the recovery service computes the gap.
	 *  2. `recoveryService.detectSleepAndReconcile()` - fires one catch-up event
	 *     per `time.heartbeat` and `time.scheduled` subscription whose missed
	 *     interval / scheduled slot fell inside the gap.
	 *  3. Iterate trigger sources and call `pollNow()` on any that expose it
	 *     (currently `github.pull_request` / `github.issue`). The GitHub poller
	 *     dedupes against its SQLite "seen" set, so this is safe even if the
	 *     normal poll tick fires moments later.
	 *  4. Re-start the heartbeat writer.
	 *
	 * Idempotent: a second call within seconds sees `last_seen ≈ now` (because
	 * step 4 wrote a fresh heartbeat), so the recovery service's threshold
	 * check short-circuits without firing duplicate catch-ups. Multiple resume
	 * events from the same wake (lid + display + monitor) are absorbed.
	 *
	 * Callers: the desktop's powerMonitor 'resume' handler, and in the
	 * standalone engine the heartbeat's wall-clock gap check, which runs before
	 * that tick writes `last_seen` (see `CueHeartbeatHooks.onWallClockGap`).
	 *
	 * No-op when the engine is disabled or draining.
	 */
	private forEachTriggerSource(
		operation: string,
		warnLabel: string,
		invoke: (source: SessionState['triggerSources'][number]) => void
	): void {
		for (const state of this.registry.snapshot().values()) {
			for (const source of state.triggerSources) {
				try {
					invoke(source);
				} catch (err) {
					this.meteredOnLog('warn', `[CUE] ${warnLabel}: ${errorText(err)}`);
					void captureException(err, { operation });
				}
			}
		}
	}

	reconcileAfterWake(): void {
		if (!this.enabled || this.drainInProgress) return;
		if (!this.renewEngineLease()) return;

		this.heartbeat.stop();
		try {
			this.recoveryService.detectSleepAndReconcile();
			this.forEachTriggerSource(
				'cue.reconcileAfterWake.pollNow',
				'pollNow() threw on resume',
				(source) => {
					if (typeof source.pollNow === 'function') source.pollNow();
				}
			);
		} finally {
			this.heartbeat.start();
		}
	}

	handleTimeZoneChange(previousZone: string, zone: string): void {
		if (!this.enabled || this.drainInProgress) return;

		this.meteredOnLog(
			'cue',
			`[CUE] System timezone changed (${previousZone} -> ${zone}) - local-time schedules now follow the new zone`
		);

		this.forEachTriggerSource('cue.handleTimeZoneChange', 'onTimeZoneChange() threw', (source) => {
			if (typeof source.onTimeZoneChange === 'function') source.onTimeZoneChange();
		});
	}

	/** An agent's active and queued Cue runs, for the idle monitor. */
	getSessionWork(sessionId: string): AgentWorkItem[] {
		return this.runManager.getSessionWork(sessionId);
	}

	/** Returns queue depth per session (for the Cue Modal) */
	getQueueStatus(): Map<string, number> {
		return this.runManager.getQueueStatus();
	}

	/** Returns the merged Cue settings from the first available session config */
	getSettings() {
		return this.queryService.getSettings();
	}

	/** Agents whose cue.yaml turns the optional SusFactor check on. */
	countSusFactorAgents(): number {
		return this.queryService.countSusFactorAgents();
	}

	/**
	 * Persist updated global Cue settings to every known cue.yaml on disk and
	 * refresh the in-memory session configs so the engine immediately reflects
	 * the new values. Used by the Settings → Encore Features → Maestro Cue
	 * panel, which autosaves on change without involving the pipeline editor.
	 *
	 * Strategy: read each unique session config root's raw YAML, swap only the
	 * `settings:` block via js-yaml parse/dump (subscriptions, no_ancestor_fallback,
	 * etc. are preserved verbatim from the parsed object - comments and exact
	 * formatting are lost, same as the pipeline editor's save path).
	 *
	 * No-op safely when no sessions are registered (engine not yet bootstrapped):
	 * in-memory settings remain at DEFAULT_CUE_SETTINGS and the next session's
	 * cue.yaml load wins. The renderer warns the user when the call lands in
	 * this state by inspecting the returned `writtenRoots` array.
	 *
	 * A root whose write fails (a concurrent edit refused by the guard, a busy
	 * lock, a disk error) keeps its on-disk settings, so its in-memory settings
	 * are left alone too, and it is listed in `failedRoots` so the UI reports
	 * the failure instead of "Saved".
	 */
	async saveSettings(
		settings: import('./cue-types').CueSettings,
		clearKeys?: readonly ClearableCueSettingKey[]
	): Promise<CueSaveSettingsResult> {
		if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
			throw new CueSettingsValidationError('Invalid Cue settings: "settings" must be an object');
		}
		// Strip the PER-ROOT fields (`owner_agent_id`, `failure_alert_threshold`):
		// they must never propagate across roots. Merging `owner_agent_id` into
		// every cue.yaml here is exactly how every single-agent project ended up
		// with a bogus "settings.owner_agent_id ... does not match any agent"
		// warning. Each file keeps its OWN existing values via the merge below.
		const globalSettings = withoutPerRootCueSettings(settings);
		const clearableSet = new Set<string>(CLEARABLE_CUE_SETTING_KEYS);
		const keysToClear = new Set<string>();
		if (Array.isArray(clearKeys)) {
			for (const key of clearKeys) {
				if (clearableSet.has(key)) keysToClear.add(key);
			}
		}
		// `max_concurrent_commands` is off when the key is ABSENT, so "the panel
		// object lacks it" must not mean "turn it off": the panel reads the first
		// root's settings, and treating absence as a clear would wipe every other
		// root's lane whenever any unrelated field was edited. Only an explicit
		// `0` (the panel's empty field) or explicit `clearKeys` entry clears it;
		// absence leaves each file's own value alone. Keys are never written as
		// `undefined` (yaml.dump throws).
		if (globalSettings.max_concurrent_commands === 0) {
			keysToClear.add('max_concurrent_commands');
		}
		const globalRecord = globalSettings as unknown as Record<string, unknown>;
		for (const key of Object.keys(globalRecord)) {
			if (globalRecord[key] === undefined || keysToClear.has(key)) {
				delete globalRecord[key];
			}
		}
		// Dedupe by canonical physical config root (matching `withCueYamlLocks`) so
		// two sessions reaching the same cue.yaml via real path and symlink do not
		// plan two conflicting writes against the same file. Prefer `configRoot`
		// (config-from-ancestor case) over the session's own projectRoot.
		const canonicalRootKey = (root: string): string => foldPathCase(normalizeCueYamlRootKey(root));
		const initialStates = this.registry.snapshot();
		const initialSessions = this.deps.getSessions();
		const initialProjectRootById = new Map(initialSessions.map((s) => [s.id, s.projectRoot]));
		const rootsByCanonicalKey = new Map<string, string>();
		for (const [sessionId, state] of initialStates) {
			const root = state.configRoot ?? initialProjectRootById.get(sessionId);
			if (!root) continue;
			const key = canonicalRootKey(root);
			if (!rootsByCanonicalKey.has(key)) {
				rootsByCanonicalKey.set(key, root);
			}
		}

		// A file holding only another install's subscriptions is not this
		// install's to reformat: its settings belong to the machine that runs
		// those subscriptions, and the file must stay byte-for-byte.
		const writtenRoots: string[] = [];
		const failedRoots: string[] = [];
		const targetEntries = [...rootsByCanonicalKey.entries()].map(([canonicalKey, root]) => ({
			canonicalKey,
			root,
		}));
		const targetRoots = targetEntries.map((entry) => entry.root);
		if (targetRoots.length > 0) {
			try {
				await withCueYamlLocks(targetRoots, () => {
					// Phase 1: read, partition, merge, apply clearKeys, and validate every
					// root before writing any file or mutating live state.
					const plannedWrites: Array<{
						canonicalKey: string;
						root: string;
						raw: string;
						dumped: string;
						normalizedSettings: CueConfig['settings'];
					}> = [];
					for (const { canonicalKey, root } of targetEntries) {
						try {
							const file = readCueConfigFile(root);
							if (!file) continue;
							const parsed = (yaml.load(file.raw) ?? {}) as Record<string, unknown>;
							const subs = Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [];
							const liveSessions = this.deps.getSessions();
							const knownAgentIds = new Set(liveSessions.map((s) => s.id));
							const { local, foreign } = partitionForeignSubscriptions(subs, knownAgentIds);
							if (foreign.length > 0 && local.length === 0) continue;
							const existingSettings =
								parsed.settings &&
								typeof parsed.settings === 'object' &&
								!Array.isArray(parsed.settings)
									? (parsed.settings as Record<string, unknown>)
									: {};
							const mergedSettings: Record<string, unknown> = {
								...existingSettings,
								...globalSettings,
							};
							for (const key of keysToClear) delete mergedSettings[key];
							const validationErrors = validateSettings(mergedSettings);
							if (validationErrors.length > 0) {
								throw new CueSettingsValidationError(
									`Invalid Cue settings for "${root}": ${validationErrors.join('; ')}`
								);
							}
							const normalizedSettings = normalizeSettings(mergedSettings);
							parsed.settings = mergedSettings;
							const dumped = yaml.dump(parsed, {
								indent: 2,
								lineWidth: 120,
								noRefs: true,
								quotingType: "'",
								forceQuotes: false,
							});
							plannedWrites.push({
								canonicalKey,
								root,
								raw: file.raw,
								dumped,
								normalizedSettings,
							});
						} catch (err) {
							if (err instanceof CueSettingsValidationError) {
								throw err;
							}
							failedRoots.push(root);
							void captureException(err, {
								operation: 'cue.saveSettings',
								extra: { root },
							});
						}
					}

					// Phase 2: write all validated YAML files under the cross-process guard
					// and mirror validated live settings only for roots whose write succeeded.
					for (const { canonicalKey, root, raw, dumped, normalizedSettings } of plannedWrites) {
						try {
							guardedCueYamlWriteSync(root, raw, () => writeCueConfigFile(root, dumped));
							writtenRoots.push(root);

							const liveSessions = this.deps.getSessions();
							const liveStates = this.registry.snapshot();
							const liveProjectRootById = new Map(liveSessions.map((s) => [s.id, s.projectRoot]));
							for (const [sessionId, state] of liveStates) {
								const stateRoot = state.configRoot ?? liveProjectRootById.get(sessionId);
								if (!stateRoot || canonicalRootKey(stateRoot) !== canonicalKey) continue;
								state.config.settings = { ...normalizedSettings };
							}
						} catch (err) {
							failedRoots.push(root);
							void captureException(err, {
								operation: 'cue.saveSettings',
								extra: { root },
							});
						}
					}
				});
			} catch (err) {
				if (err instanceof CueSettingsValidationError) {
					throw err;
				}
				const writtenSet = new Set(writtenRoots);
				const failedSet = new Set(failedRoots);
				for (const root of targetRoots) {
					if (!writtenSet.has(root) && !failedSet.has(root)) {
						failedRoots.push(root);
					}
				}
				void captureException(err, {
					operation: 'cue.saveSettings',
					extra: { roots: targetRoots },
				});
			}
		}

		// A settings change can free capacity with no run finishing (the
		// command lane turned on, a cap raised). Admit queued work now rather
		// than leaving it idle until some unrelated run ends.
		this.runManager.drainAllQueues();

		return { writtenRoots, failedRoots };
	}

	/**
	 * Re-evaluate queued runs across all sessions after an external policy or
	 * host boundary preset change frees capacity (e.g. Strict -> Balanced).
	 */
	drainAllQueues(): void {
		this.runManager.drainAllQueues();
	}

	/** Returns all sessions with their parsed subscriptions (for graph visualization) */
	getGraphData() {
		return this.queryService.getGraphData();
	}

	/**
	 * Phase 12D - returns fan-in subscriptions that have completed some sources
	 * but are stalled past 50% of their configured timeout. Empty array means
	 * healthy (or no active fan-in at all).
	 */
	getFanInHealth() {
		return this.fanInTracker.checkHealth({
			sessions: this.deps.getSessions(),
			lookupSubscription: (key: string) => {
				const parsed = parseFanInKey(key);
				if (!parsed) return null;
				const { ownerSessionId, subscriptionName: subName } = parsed;
				const state = this.registry.get(ownerSessionId);
				if (!state) return null;
				const sub = state.config.subscriptions?.find((s) => s.name === subName);
				if (!sub) return null;
				// Fan-in requires multiple sources; accept either the array or
				// single-string form of `source_session`. Combine with any ID
				// overrides present via `source_session_ids`. Single-source subs
				// don't qualify as fan-in and return null.
				const nameSources: string[] = Array.isArray(sub.source_session)
					? sub.source_session
					: sub.source_session
						? [sub.source_session]
						: [];
				const idSources: string[] = Array.isArray(sub.source_session_ids)
					? (sub.source_session_ids as string[])
					: typeof sub.source_session_ids === 'string'
						? [sub.source_session_ids as string]
						: [];
				const sources = [...nameSources, ...idSources];
				if (sources.length < 2) return null;
				return {
					sub,
					settings: state.config.settings ?? {},
					sources,
				};
			},
		});
	}

	/** Returns a snapshot of engine-level counters (runs, queue, fan-in, etc.). */
	getMetrics(): CueMetrics {
		return this.metrics.snapshot();
	}

	/** Testing/observability helper - expose the collector so subsystems can be
	 * handed a bound increment function without leaking the engine instance. */
	getMetricsCollector(): CueMetricsCollector {
		return this.metrics;
	}

	/**
	 * Translate structured onLog payloads into metric counter increments.
	 * Kept as a single chokepoint so subsystems stay fully decoupled from the
	 * metrics module - they emit typed CueLogPayload as normal; the engine
	 * observes and counts.
	 */
	private recordMetricFromPayload(data: unknown): void {
		if (!data || typeof data !== 'object') return;
		const typed = data as {
			type?: unknown;
			status?: string;
			count?: number;
			droppedCount?: number;
		};
		if (typeof typed.type !== 'string') return;

		const simpleMetric = PAYLOAD_METRIC_MAP[typed.type];
		if (simpleMetric) {
			this.metrics.increment(simpleMetric);
			return;
		}
		if (typed.type === 'runFinished' && typed.status) {
			const statusMetric = RUN_STATUS_METRIC_MAP[typed.status];
			if (statusMetric) this.metrics.increment(statusMetric);
		} else if (typed.type === 'queueOverflow') {
			this.metrics.increment('eventsDropped', typed.droppedCount ?? 1);
		} else if (typed.type === 'queueRestored') {
			this.metrics.increment('queueRestored', typed.count ?? 0);
		} else if (typed.type === 'queueDropped') {
			this.metrics.increment('eventsDropped', typed.count ?? 0);
		}
	}

	/**
	 * Manually trigger subscription(s) by name, bypassing event conditions.
	 *
	 * Resolution:
	 *   1. Exact `sub.name` match - the anchor.
	 *   2. If no exact match, treat `subscriptionName` as a `pipeline_name`
	 *      and use the first initial-trigger sub in that pipeline as the
	 *      anchor. This handles the pipeline-editor Play button case where
	 *      a freshly-rebuilt (not-yet-reloaded) trigger node carries only
	 *      `pipelineName` as its fire target - the serializer's per-branch
	 *      emission doesn't guarantee any sub is named exactly `pipelineName`
	 *      (command targets inherit their node's auto-generated name).
	 *
	 * Dispatch set:
	 *   - Initial-trigger anchor (event !== 'agent.completed') with a
	 *     known `pipeline_name` → fire every sibling sub that shares
	 *     `pipeline_name` + identical event config. A natural scheduled
	 *     tick arms each parallel branch sub independently and fires them
	 *     all simultaneously; manual trigger mirrors that so a fan-out to
	 *     [Cmd1, Cmd2] fires both commands in one click instead of one.
	 *     A sibling that is turned off is skipped, as a tick would skip it.
	 *     A turned-off anchor is refused unless `options.allowDisabled` is set.
	 *     With it, the anchor always fires (the caller named it), and a group
	 *     that is turned off entirely fires whole.
	 *   - Chain-sub anchor (agent.completed), OR legacy sub with no
	 *     `pipeline_name`, OR a `promptOverride` is present → anchor-only.
	 *     A prompt override is a targeted CLI feature; applying it to
	 *     unrelated siblings would surprise the caller.
	 *
	 * Returns true iff at least one dispatch actually queued a run. Returns
	 * false when no anchor was found OR every dispatch in the group was
	 * skipped (empty prompts, missing target sessions, etc.) so the UI can
	 * surface "didn't run" instead of letting a silent no-op look like
	 * success.
	 */
	triggerSubscription(
		subscriptionName: string,
		promptOverride?: string,
		sourceAgentId?: string,
		options?: {
			allowDisabled?: boolean;
			/** Set when a Cue run fired this trigger, not a person: it can wait for power. */
			origin?: CueTriggerOrigin;
			/** Called when a run it started waits for power. The trigger still counts as accepted. */
			onWaiting?: () => void;
		}
	): boolean {
		// A draining engine accepts no new work.
		if (this.drainInProgress) return false;
		type OwnedSub = {
			ownerSessionId: string;
			state: SessionState;
			sub: CueSubscription;
		};

		// Collect every sub the current session scope owns (`F-15`). A sub with an
		// explicit `agent_id` is owned by that session; unbound subs are owned only
		// by the config owner (skip sessions with `ownershipWarning`). Disabled
		// subscriptions are skipped unless `options?.allowDisabled` is explicitly set.
		const ownedSubs: OwnedSub[] = [];
		for (const [sessionId, state] of this.registry.snapshot()) {
			for (const sub of state.config.subscriptions) {
				if (sub.agent_id && sub.agent_id !== sessionId) continue;
				if (state.ownershipWarning && !sub.agent_id) continue;
				if (!options?.allowDisabled && sub.enabled === false) continue;
				ownedSubs.push({ ownerSessionId: sessionId, state, sub });
			}
		}

		const isEnabled = (x: OwnedSub) => x.sub.enabled !== false;

		// Anchor resolution: exact name, then `pipeline_name` fallback.
		let anchor = ownedSubs.find((x) => x.sub.name === subscriptionName);
		if (!anchor) {
			const inPipeline = ownedSubs.filter(
				(x) => x.sub.pipeline_name === subscriptionName && x.sub.event !== 'agent.completed'
			);
			anchor = inPipeline.find(isEnabled) ?? inPipeline[0];
		}
		if (!anchor) return false;

		// Fire the whole visual trigger, or just the anchor when a prompt
		// override targets it. See the method docstring; which subscriptions
		// are the same trigger is `isSameTriggerGroup`'s answer.
		const anchorRow = anchor;
		const group = promptOverride
			? [anchorRow]
			: ownedSubs.filter((x) => isSameTriggerGroup(anchorRow.sub, x.sub));
		const toDispatch = group.some(isEnabled)
			? group.filter((x) => x === anchorRow || isEnabled(x))
			: group;

		const startedByCue = options?.origin && this.triggerStartedBy(options.origin);
		let totalDispatched = 0;
		for (const { ownerSessionId, state, sub } of toDispatch) {
			// task.pending template variables ({{CUE_TASK_LIST}}, {{CUE_TASK_COUNT}},
			// ...) are populated purely from the event payload. The polling scanner
			// fills it in; a manual trigger does not, so without this enrichment the
			// agent receives an empty task list and reports "nothing to do" even when
			// the watched file has open tasks (issue #1151). Scan the watched file(s)
			// now so Run Now / `maestro-cli cue trigger` behaves like the auto scan.
			const taskPayload =
				sub.event === 'task.pending' && sub.watch
					? this.buildManualTaskPendingPayload(ownerSessionId, sub.watch)
					: {};

			const event = createCueEvent(sub.event, sub.name, {
				manual: true,
				...taskPayload,
				...(sourceAgentId ? { sourceAgentId } : {}),
				...(promptOverride ? { cliPrompt: promptOverride } : {}),
				...(startedByCue ? { startedByCue } : {}),
			});

			this.deps.onLog(
				'cue',
				`[CUE] "${sub.name}" ${startedByCue ? `triggered by ${startedByCue.subscriptionName ? `"${startedByCue.subscriptionName}"` : 'a Cue run'}` : 'manually triggered'}${promptOverride ? ' (with prompt override)' : ''}`
			);
			state.lastTriggered = event.timestamp;
			const dispatched = this.dispatchService.dispatchSubscription(
				ownerSessionId,
				sub,
				event,
				'manual',
				undefined,
				promptOverride
			);
			if (dispatched > 0) totalDispatched++;
			if (startedByCue && this.batteryHold.isWaiting(event.id)) options?.onWaiting?.();
		}
		return totalDispatched > 0;
	}

	/** The run behind a trigger, with the subscription it belongs to while it is still running. */
	private triggerStartedBy(origin: CueTriggerOrigin): CueTriggerStartedBy {
		const run = origin.runId
			? this.getActiveRuns().find((active) => active.runId === origin.runId)
			: undefined;
		return {
			...origin,
			...(run ? { sessionId: run.sessionId, subscriptionName: run.subscriptionName } : {}),
		};
	}

	/**
	 * Scan a task.pending subscription's watched files at manual-trigger time and
	 * return the task payload for the first file that has pending tasks.
	 *
	 * Returns an empty object when nothing is watched, the project root is
	 * unknown, or no file currently has open tasks (the agent then legitimately
	 * reports "nothing to do"). Anchors on the first matching file, which covers
	 * the dominant single-file `watch` case; the polling scanner fires one event
	 * per file, whereas a manual trigger is a single dispatch.
	 */
	private buildManualTaskPendingPayload(
		sessionId: string,
		watchGlob: string
	): Record<string, unknown> {
		const projectRoot = this.deps.getSessions().find((s) => s.id === sessionId)?.projectRoot;
		if (!projectRoot) return {};

		try {
			const scanResult =
				typeof scanTaskFilesNowDetailed === 'function'
					? scanTaskFilesNowDetailed(projectRoot, watchGlob)
					: { files: scanTaskFilesNow(projectRoot, watchGlob), truncated: false };
			if (scanResult.truncated) {
				this.deps.onLog(
					'warn',
					`[CUE] Manual task scan for "${watchGlob}" hit the per-pass file cap; matching files beyond the cap were not scanned`
				);
			}
			if (scanResult.files.length === 0) {
				return scanResult.truncated ? { scanTruncated: true } : {};
			}
			const first = scanResult.files[0];
			return {
				...buildTaskPendingPayload(first.absPath, first.relPath, first.content, first.tasks),
				...(scanResult.truncated ? { scanTruncated: true } : {}),
			};
		} catch (err) {
			this.deps.onLog(
				'error',
				`[CUE] Manual task scan failed for "${watchGlob}": ${errorText(err)}`
			);
			return {};
		}
	}

	/** Clears queued events for a session */
	clearQueue(sessionId: string, preserveStartup = false): void {
		this.runManager.clearQueue(sessionId, preserveStartup);
	}

	/**
	 * Check if any Cue subscriptions are listening for a given session's completion.
	 * Used to avoid emitting completion events for sessions nobody cares about.
	 */
	hasCompletionSubscribers(sessionId: string): boolean {
		return this.completionService.hasCompletionSubscribers(sessionId);
	}

	/** Notify the engine that an agent session has completed (for agent.completed triggers) */
	notifyAgentCompleted(sessionId: string, completionData?: AgentCompletionData): void {
		this.completionService.notifyAgentCompleted(sessionId, completionData);
	}

	/**
	 * Notify the engine that an agent's Auto Run ended (for autorun.completed
	 * triggers). Called once per run, whatever way it ended; returns how many
	 * subscriptions it fired.
	 */
	notifyAutoRunCompleted(completion: CueAutoRunCompletion): number {
		return this.completionService.notifyAutoRunCompleted(completion);
	}

	/** Clear all fan-in state for a session (when Cue is disabled or session removed) */
	clearFanInState(sessionId: string): void {
		this.fanInTracker.clearForSession(sessionId);
	}

	private getSessionTimeoutMs(sessionId: string): number {
		const state = this.registry.get(sessionId);
		return (state?.config.settings?.timeout_minutes ?? 30) * 60 * 1000;
	}

	private strictestPositiveSetting(
		pick: (settings: import('./cue-types').CueSettings | undefined) => number | undefined
	): number | undefined {
		let strictest: number | undefined;
		for (const state of this.registry.snapshot().values()) {
			const val = pick(state.config.settings);
			if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
				strictest = strictest === undefined ? val : Math.min(strictest, val);
			}
		}
		return strictest;
	}

	private finalizeRunLifecycle(
		result: CueRunResult,
		options: { recordFailureStreak: boolean }
	): void {
		const startedRoot = this.activeRunRoots.get(result.runId);
		if (startedRoot) {
			this.activeRunRoots.delete(result.runId);
			this.runtimeGuards.markRunEndedInRoot(startedRoot);
		}
		this.pushActivityLog(result);
		if (options.recordFailureStreak) this.recordFailureStreak(result);
		this.safeEmitPluginEvent({
			topic: 'cue.runFinished',
			at: new Date().toISOString(),
			payload: {
				runId: result.runId,
				sessionId: result.sessionId,
				subscriptionName: result.subscriptionName,
				status: result.status,
				pipelineName: result.pipelineName,
				durationMs: result.durationMs,
			},
		});
		this.creditConductorTime(result);
	}

	private pushActivityLog(result: CueRunResult): void {
		this.activityLog.push(result);
	}

	/**
	 * Best-effort plugin event sink. The Cue run lifecycle (start/finish) must
	 * never be broken by a throwing plugin bus: `onRunStarted` fires before the
	 * run manager's try/finally, so an exception here would strand the run
	 * outside cleanup. Emit failures are isolated and reported, never rethrown.
	 */
	private safeEmitPluginEvent(event: PluginEvent): void {
		try {
			this.deps.emitPluginEvent?.(event);
		} catch (err) {
			void captureException(err, { operation: 'cue:pluginEvent', topic: event.topic });
		}
	}

	/**
	 * If `result` finalized a `time.once` subscription, rewrite cue.yaml to drop
	 * it so the one-shot task does not fire again on a future engine cycle.
	 *
	 *  - `completed`  → always self-destruct.
	 *  - `failed` / `timeout` / `blocked-injection` → self-destruct unless
	 *                  the sub set `self_destruct_on_failure: false` (default
	 *                  true). A block is a failure: the one-shot did not run.
	 *  - `stopped`    → never; the manual-stop callback never reaches here.
	 *  - `gated`      → always self-destruct. The one-shot's gate was asked at
	 *                  its instant and said no, so the task is consumed. Left
	 *                  in place it would fire again on every reload inside its
	 *                  grace window and ask a model the same question each time.
	 *
	 * No-op for non-`time.once` runs and when the sub is already absent from
	 * the in-memory config (e.g. removed by a hot-reload between fire and
	 * finalize). The YAML watcher reloads the config naturally after a
	 * successful rewrite - callers must not refresh the session manually.
	 */
	private maybeSelfDestructOnce(
		sessionId: string,
		result: CueRunResult,
		subscriptionName: string
	): void {
		if (result.event.type !== 'time.once') return;

		const state = this.registry.get(sessionId);
		const sub = state?.config.subscriptions.find((s) => s.name === subscriptionName);
		if (!sub) return;

		let reason: 'completed' | 'failed' | 'gated';
		if (result.status === 'completed') {
			reason = 'completed';
		} else if (result.status === 'gated') {
			reason = 'gated';
		} else if (
			(result.status === 'failed' ||
				result.status === 'timeout' ||
				result.status === 'blocked-injection') &&
			sub.self_destruct_on_failure !== false
		) {
			reason = 'failed';
		} else {
			return;
		}

		const session = this.deps.getSessions().find((s) => s.id === sessionId);
		if (!session) return;

		void this.selfDestructSubscription(session.projectRoot, subscriptionName)
			.then((res) => {
				if (res.removed) {
					this.meteredOnLog(
						'cue',
						`[CUE] self-destruct removed "${subscriptionName}" from cue.yaml (${reason})`
					);
				} else {
					this.meteredOnLog(
						'warn',
						`[CUE] self-destruct could not remove "${subscriptionName}" (${reason}): ${res.reason ?? 'unknown'}`
					);
				}
			})
			.catch((err) => {
				this.meteredOnLog(
					'warn',
					`[CUE] self-destruct threw for "${subscriptionName}" (${reason}): ${errorText(err)}`
				);
				// removeSubscriptionFromYaml resolves expected file errors via its
				// structured { removed: false } result, so reaching this catch means
				// an unexpected throw - surface it to Sentry rather than only logging.
				void captureException(err, {
					operation: 'maybeSelfDestructOnce',
					sessionId,
					subscriptionName,
					reason,
				});
			});
	}

	/** The failure-alert threshold in force for one agent's cue.yaml. */
	private failureAlertThresholdFor(sessionId: string): number {
		return resolveFailureAlertThreshold(this.registry.get(sessionId)?.config.settings);
	}

	/**
	 * Fold a finished run into its failure streak and announce a transition.
	 * Never throws: alert bookkeeping must not break chain propagation.
	 */
	private recordFailureStreak(result: CueRunResult): void {
		try {
			const transition = this.failureStreaks.record(result);
			if (!transition) return;
			const payload = failureStreakPayload(transition);
			if (payload.type === 'subscriptionFailing') {
				this.meteredOnLog(
					'error',
					`[CUE] "${payload.subscriptionName}" on "${payload.sessionName}" failed ${payload.consecutiveFailures} runs in a row`,
					payload
				);
			} else {
				this.meteredOnLog(
					'info',
					`[CUE] "${payload.subscriptionName}" on "${payload.sessionName}" recovered after ${payload.consecutiveFailures} failed runs`,
					payload
				);
			}
		} catch (err) {
			captureException(err, { operation: 'cue:failureStreak', runId: result.runId });
		}
	}

	/**
	 * Rebuild failure streaks from `cue_events`, so a subscription that was
	 * failing before a restart still reads as failing (and is not announced a
	 * second time). Reads the DB, not the 1000-row activity log, so a busy
	 * agent cannot push a failing subscription out of the window.
	 */
	private seedFailureStreaks(): void {
		try {
			this.failureStreaks.seed(this.readStoredFailureStreaks());
		} catch (err) {
			captureException(err, { operation: 'cue:failureStreakSeed' });
		}
	}

	/** Open failure streaks as `cue_events` records them: what a start seeds from. */
	private readStoredFailureStreaks(): CueFailureStreakSeed[] {
		const sessionNamesById = new Map(this.deps.getSessions().map((s) => [s.id, s.name]));
		return getCueFailureStreakRecords(ORPHANED_RUN_MESSAGE).map((record) => ({
			sessionId: record.sessionId,
			sessionName: sessionNamesById.get(record.sessionId) ?? record.sessionId,
			subscriptionName: record.subscriptionName,
			consecutiveFailures: record.consecutiveFailures,
			firstFailedAt: new Date(record.firstFailedAt).toISOString(),
			lastFailedAt: new Date(record.lastFailedAt).toISOString(),
			lastStatus: record.lastStatus,
			lastError: record.lastError ?? undefined,
		}));
	}

	/**
	 * The streaks a start would seed, judged against each agent's own
	 * threshold, without touching the live tracker. For the Dashboard while
	 * Cue is off: stopping clears the live streaks, but the runs still failed.
	 * Stopping also clears the registry, so an agent with no entry reads its
	 * threshold from its cue.yaml, the same loader the graph uses while off.
	 */
	getStoredFailureStreaks(): CueFailureStreak[] {
		const projectRoots = new Map(this.deps.getSessions().map((s) => [s.id, s.projectRoot]));
		const thresholdFor = (sessionId: string): number => {
			const live = this.registry.get(sessionId);
			if (live) return resolveFailureAlertThreshold(live.config.settings);
			const root = projectRoots.get(sessionId);
			const loaded = root ? loadCueConfigDetailed(root) : undefined;
			return resolveFailureAlertThreshold(loaded?.ok ? loaded.config.settings : undefined);
		};
		const tracker = createCueFailureStreakTracker(thresholdFor);
		tracker.seed(this.readStoredFailureStreaks());
		return tracker.list();
	}

	/**
	 * Reload rolling 24h usage and 1h subscription firing history from `cue_events`
	 * so engine stops/restarts do not reset active daily spend or hourly rate caps.
	 */
	private hydrateRuntimeGuardsFromDb(): void {
		try {
			if (typeof getCueRuntimeGuardHistory !== 'function') return;
			const now = Date.now();
			const history = getCueRuntimeGuardHistory(now);
			const usageSamples: Array<{
				costUsd: number | null;
				totalTokens: number;
				timestamp: number;
			}> = [];
			for (const row of history.usageSamples) {
				try {
					const parsed = JSON.parse(row.streamUsageJson) as CueBudgetUsageLike;
					const contribution = extractRunBudgetContribution(parsed);
					if (contribution.costUsd !== null || contribution.totalTokens > 0) {
						usageSamples.push({
							...contribution,
							timestamp: row.timestamp,
						});
					}
				} catch {
					// Ignore malformed historical usage JSON rows.
				}
			}
			const firingTimestamps = history.firingEvents.map((row) => ({
				subKey: `${row.sourceSessionId ?? row.sessionId}\u0000${row.subscriptionName}`,
				timestamp: row.timestamp,
			}));
			this.runtimeGuards.hydrateFromHistory({ usageSamples, firingTimestamps }, now);
		} catch (err) {
			this.meteredOnLog('warn', `[CUE] Runtime guard history hydrate failed: ${errorText(err)}`);
			captureException(err, { operation: 'cue:hydrateRuntimeGuardsFromDb' });
		}
	}

	/**
	 * Load recent cue_events from sqlite and seed the in-memory activity log.
	 * stdout/stderr/exitCode are not persisted, so the rehydrated entries show
	 * the metadata + status + timing only - sufficient for the activity panel.
	 * Orphaned `running` rows (from a prior app crash before the run could
	 * finalize) are surfaced as `failed` so the UI doesn't render them as a
	 * 0ms success.
	 */
	private hydrateActivityLogFromDb(): void {
		try {
			const records = getRecentCueEvents(0, CUE_ACTIVITY_LOG_MAX);
			if (records.length === 0) return;
			const sessionNamesById = new Map(this.deps.getSessions().map((s) => [s.id, s.name]));
			// Newest-first rows come back oldest-first, the order live push() produces.
			const results = cueEventRecordsToRunResults(records, sessionNamesById);
			this.activityLog.seed(results);
			this.meteredOnLog('cue', `[CUE] Activity log rehydrated (${results.length} entries)`);
		} catch (err) {
			this.meteredOnLog('warn', `[CUE] Activity log rehydrate failed: ${errorText(err)}`);
			captureException(err, { operation: 'cue:hydrateActivityLogFromDb' });
		}
	}
}
