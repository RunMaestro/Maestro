/**
 * @file consult.ts
 * @description The cross-agent consult as a library service (`createConsultService`).
 *
 * A consult is one read-only turn on another agent, run in the background and answered
 * once: the user typed `@target ...` in a source agent, or an agent ran `maestro-cli ask`.
 * The service builds the consultation prompt, launches an ephemeral process for the target
 * (process id `cross-agent-<requestId>`, never the target's own tab), supervises it, and
 * reports exactly one terminal chunk through `onChunk`.
 *
 * What it does NOT own is the process. A consult waits for its own end rather than riding a
 * global listener, so the host hands the service a {@link ConsultRunner}: the desktop's is a
 * `ProcessManager` subscription, a headless runtime's is the run layer. That is the whole
 * difference between hosts, which is what lets `maestro-cli ask` stop crossing from main to
 * the renderer and back on a host that has no renderer.
 *
 * Design notes (why it looks like Group Chat):
 * - The launch (`GroupChatSpawn`) is the one a group chat turn uses, so SSH, Claude token
 *   mode and Windows shell handling live in one place per host.
 * - The target is read-only unless the user opted into writable consults
 *   (`crossAgentMentionsWritable`), and a writable consult asks for FULL access rather than
 *   merely "not read-only" (see the `permissionMode` note below).
 * - Continuity without pollution: the answer is persisted to a dedicated hidden consult tab
 *   on the target, one per (source, source tab). When it was consulted before, the caller
 *   forwards that tab's captured provider session id as `resumeAgentSessionId`, so the target
 *   remembers earlier consults while the forwarded transcript supplies the latest context.
 * - Requests that share a consult tab share one provider conversation, so those run one at a
 *   time. Requests on different consult tabs run concurrently.
 * - Non-blocking by contract: `start` resolves once the spawn is under way; the answer arrives
 *   later through `onChunk`.
 */

import { admitConsult, type ConsultBudgetStoreOptions } from './consult-budget';
import {
	buildConsultChainEnv,
	normalizeMaxConsultationsPerTurn,
	type ConsultChain,
} from '../../consultBudget';
import { getAgentDisplayName } from '../../agentMetadata';
import { getClaudeTokenMode } from '../../claudeTokenMode';
import type { CodexCyberAccessProgram } from '../../codexCyberAccess';
import type { CrossAgentRequest, CrossAgentResponseChunk } from '../../crossAgentTypes';
import { CROSS_AGENT_SESSION_PREFIX } from '../../crossAgentTypes';
import type { AgentSshRemoteConfig, ToolType } from '../../types';
import { readProjectKnowledge } from '../translation/knowledge-binding';
import { createIdleWatchdog, type IdleWatchdog } from '../control/idle-watchdog';
import type { GroupChatSpawn } from '../groupchat/types';
import { captureException, logger } from '../host';
import { applyAgentConfigOverrides, buildAgentArgs, inheritedSpawnEnv } from '../launch/agent-args';
import { MAESTRO_P_WORKSPACE_UNTRUSTED_EXIT_CODE } from '../launch/interactive-mode';
import { withEffortSupport } from '../launch/opencode-effort';
import type { SshRemoteSettingsStore } from '../launch/ssh-remote-resolver';
import type { AgentConfig } from '../providers/definitions';
import { buildCrossAgentPrompt } from './consult-prompt';
import {
	projectTabProvider,
	type ProviderAgentOverrides,
	type ProviderSwitchTab,
} from './providerSwap';

const LOG_CONTEXT = '[CrossAgentConsult]';

/**
 * How long a consulted agent may go SILENT before we give up on it. Reset on every liveness
 * signal the runner reports, so an agent that keeps working (long tool runs, a subagent
 * fan-out, extended thinking) is never killed mid-answer. Guards against a hung target
 * leaking the listeners a runner attaches.
 *
 * This was previously a single wall-clock budget armed at spawn, which killed healthy
 * consults that simply took longer than the budget to finish.
 */
export const CROSS_AGENT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Absolute ceiling on a single consult, regardless of how chatty it is. A target stuck in a
 * tool loop can emit output forever and never satisfy the idle timer, so the idle budget
 * alone cannot bound the run.
 */
export const CROSS_AGENT_MAX_DURATION_MS = 30 * 60 * 1000;

/**
 * The error a failed consult reports. maestro-p's exit 7 gets its own message:
 * it names the folder claude has not trusted and how to fix it, where the
 * generic "no visible output" left the caller guessing (#1872). Current
 * maestro-p always answers the trust prompt "Yes", so only an older one
 * (typically on an SSH remote) still exits 7. A resume whose session is gone
 * says so for the same reason (#2487).
 */
function consultExitError(
	target: CrossAgentTargetSession,
	code: number,
	text: string,
	sessionLost: boolean
): string {
	if (sessionLost) {
		return `${target.name} could not resume its consult session: the saved conversation transcript no longer exists (exit code ${code}).`;
	}
	if (target.toolType === 'claude-code' && code === MAESTRO_P_WORKSPACE_UNTRUSTED_EXIT_CODE) {
		return `${target.name} could not start: Claude Code has not trusted the folder ${target.cwd}, and the maestro-p that ran it is too old to answer that prompt (exit code ${code}). Update maestro-p on that machine, or open claude in that folder once and choose "Yes, I trust this folder".`;
	}
	return text
		? `${target.name} exited with code ${code}.`
		: `${target.name} produced no visible output (exit code ${code}).`;
}

/**
 * The subset of a target agent's stored session config a consult needs to spawn. Resolved by
 * the caller from its own session store.
 */
export interface CrossAgentTargetSession extends ProviderAgentOverrides {
	id: string;
	name: string;
	toolType: ToolType;
	cwd: string;
	providerOverrides?: Partial<Record<ToolType, ProviderAgentOverrides>>;
	aiTabs?: Array<ProviderSwitchTab & { id: string }>;
	/**
	 * Per-agent binary override. Honored ahead of detection, exactly like the tab spawn and the
	 * Group Chat moderator: a consult that ignores it runs a DIFFERENT binary than the tab does
	 * (detection probes known install dirs before PATH, so a stale nvm stub wins over the codex
	 * the user picked).
	 */
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	customModel?: string;
	/** Per-session reasoning/effort override (threaded through like model/args). */
	customEffort?: string;
	/** Codex Cyber access program (Daybreak); unset is Off. */
	cyberAccessProgram?: CodexCyberAccessProgram;
	/** Per-session context-window override (folded into agentConfigValues.contextWindow). */
	customContextWindow?: number;
	/** Claude token-source opt-in (Claude Code targets only). */
	enableMaestroP?: boolean;
	maestroPMode?: 'interactive' | 'dynamic';
	maestroPPath?: string;
	sshRemoteConfig?: AgentSshRemoteConfig | null;
}

/** How a runner reports a running consult. Hosts may retain native exit observation after
 * `stop`; the service ignores a later `onEnd` once its display chunk has settled. */
export interface ConsultObserver {
	/** Proof of life: output, thinking, a tool call, a usage report. Restarts the silence budget. */
	onActivity(): void;
	/** The target's own provider session id, as its output stream announced it. */
	onSessionId(agentSessionId: string): void;
	/** The process ended. Reported at most once. */
	onEnd(end: ConsultEnd): void;
}

/** A finished process. The text is read lazily so a parser that throws lands in the service's handling. */
export interface ConsultEnd {
	exitCode: number | null;
	/** A host-supervised failure, even if a signalled launcher reports code zero. */
	error?: string;
	/** The provider no longer has the session this run was told to resume (`session_not_found`). */
	sessionLost?: boolean;
	/** Nothing ran and this process id may be started again, so the consult can start over. */
	repeatable?: boolean;
	readText(): string;
}

/**
 * Starts and stops the one process a consult is made of. The runner attaches its listeners
 * BEFORE it spawns (no event is missed) and owns their release. Definite nonstart detaches;
 * an uncertain acknowledgement retains observation and Stop ownership. Managed hosts may
 * retain observation after Stop until authentic native exit.
 */
export interface ConsultRunner {
	/** `unknown` retains supervision of a possible child; ordinary false proves nonstart. */
	start(
		spawn: GroupChatSpawn,
		observer: ConsultObserver
	): Promise<{ success: boolean; unknown?: boolean; pid?: number; error?: string }>;
	/**
	 * Request a kill and answer whatever it had said so far (best effort, `''` when
	 * unreadable). Idempotent, and safe for an id whose process does not exist yet.
	 */
	stop(processId: string): string;
}

export interface ConsultStartOptions {
	maxConsultationsPerTurn?: number;
	consultBudgetStore?: ConsultBudgetStoreOptions;
	/** Host-only proof: preparation failed or was canceled before invoking the runner. */
	onNotStarted?: () => void;
	runner: ConsultRunner;
	/** Resolves a provider to the agent definition a spawn needs, or null when it is not installed. */
	resolveAgent(providerId: string): Promise<AgentConfig | null>;
	/** SSH settings store; required only when the target opted into SSH. */
	sshStore: SshRemoteSettingsStore | null;
	/** Resolve the target agent's stored config from its session id. */
	getTargetSession: (sessionId: string) => CrossAgentTargetSession | null;
	/** Per-agent custom env vars (mirrors group chat's getCustomEnvVarsCallback). */
	getCustomEnvVars?: (toolType: string) => Record<string, string> | undefined;
	/** Per-agent config values (context window, model, effort, ...). */
	getAgentConfig?: (toolType: string) => Record<string, unknown> | undefined;
	/**
	 * When true, the user opted into read/write cross-agent mentions
	 * (`crossAgentMentionsWritable`), so the consult spawns with write access.
	 * Defaults to false: consults are read-only.
	 */
	writable?: boolean;
	/**
	 * The Maestro system prompt the consulted agent answers with: the same one
	 * its own tabs carry. Optional: a host that cannot build one passes none and
	 * the consult starts without it.
	 */
	getSystemPrompt?: (
		target: CrossAgentTargetSession,
		chain?: ConsultChain
	) => Promise<string | undefined>;
	/** Called with each response chunk; `done: true` marks completion/failure. */
	onChunk: (chunk: CrossAgentResponseChunk) => void;
}

/**
 * A consult that has been started and has not yet emitted its terminal chunk.
 *
 * Stop is an AGENT-level action, and a `@mention` fans the agent's turn out across several
 * processes: its own tab plus one ephemeral `cross-agent-*` process per consulted target.
 * Interrupting only the tab leaves those consults running, streaming an answer into a
 * conversation the user already stopped, so the registry is what gives Stop a handle on them.
 *
 * Keyed by `requestId`, but cancellation is addressed by SOURCE agent: a caller's in-flight map
 * is only populated once its send resolves, so a Stop pressed in that window would miss a
 * request already being spawned. The service holds the authoritative list.
 */
interface ActiveConsult {
	/** The agent the mention was typed in - what Stop is addressed to. */
	sourceSessionId: string;
	/** The tab whose turn asked - what a Stop aimed at one tab is addressed to. */
	sourceTabId: string;
	/** The agent that is answering. */
	targetSessionId: string;
	/** Terminate this consult and emit its terminal chunk. Idempotent. */
	cancel: () => void;
}

/**
 * The unfinished consults on one consult tab. They all resume the same provider
 * conversation, so running them side by side loads that conversation once per
 * process (six of them took 15 GB in #2540) and lets each run write to it blind
 * to the others.
 */
interface ConsultThread {
	/** Resolves once every consult that joined so far has finished. */
	tail: Promise<void>;
	/** Consults running or waiting. */
	unfinished: number;
	/** The provider session the last successful consult here ended on. */
	agentSessionId?: string;
}

/** A chunk for this request with the fields every chunk shares filled in. */
function buildChunk(
	request: CrossAgentRequest,
	target: CrossAgentTargetSession | null | undefined,
	overrides: Partial<CrossAgentResponseChunk>
): CrossAgentResponseChunk {
	return {
		requestId: request.requestId,
		sourceSessionId: request.sourceSessionId,
		sourceTabId: request.sourceTabId,
		targetSessionId: request.targetSessionId,
		targetTabId: request.targetTabId,
		// Fall back to the raw id when the session can't be resolved.
		targetAgentName: target?.name ?? request.targetSessionId,
		targetToolType: target?.toolType ?? request.targetProvider ?? 'claude-code',
		chunk: '',
		done: false,
		...overrides,
	};
}

export function createConsultService() {
	const activeConsults = new Map<string, ActiveConsult>();
	const consultThreads = new Map<string, ConsultThread>();

	/**
	 * Stop every consult the given source agent still has in flight.
	 *
	 * Each cancelled consult settles exactly like a timeout does - the process is killed and
	 * whatever the target already said is flushed as the terminal chunk - except that it is
	 * stamped `canceled` rather than `error`, so the source agent's bubble reports that the user
	 * stopped it instead of blaming the target for failing to answer.
	 *
	 * `sourceTabId` narrows it to the consults one tab's turn started, for a Stop aimed at that
	 * tab alone. Without it a tab-scoped stop would leave the consult running, and its reply would
	 * release the hold into a continuation that resumes the conversation just stopped.
	 *
	 * @returns How many consults were cancelled.
	 */
	function cancelForSource(sourceSessionId: string, sourceTabId?: string): number {
		// Snapshot first: `cancel()` deletes from the map it is iterating.
		const doomed = [...activeConsults.values()].filter(
			(c) =>
				c.sourceSessionId === sourceSessionId && (!sourceTabId || c.sourceTabId === sourceTabId)
		);
		for (const consult of doomed) consult.cancel();
		return doomed.length;
	}

	/**
	 * Stop every consult in flight, whoever asked: a host that is shutting down. Each settles like
	 * Stop does (partial answer flushed, stamped `canceled`).
	 *
	 * @returns How many consults were cancelled.
	 */
	function cancelAll(): number {
		const doomed = [...activeConsults.values()];
		for (const consult of doomed) consult.cancel();
		return doomed.length;
	}

	/**
	 * Stop one consult by its request id, settling it like Stop does (the partial answer is flushed,
	 * stamped `canceled`). For a caller that owns the clock: a host that waits for the answer and
	 * gives up after a time it was told.
	 *
	 * @returns Whether a consult with that id was in flight.
	 */
	function cancel(requestId: string): boolean {
		const consult = activeConsults.get(requestId);
		if (!consult) return false;
		consult.cancel();
		return true;
	}

	/**
	 * Wait behind the earlier consults on this tab. Resolves true when it is this
	 * request's turn, or false when Stop or `startBefore` ended it first, after
	 * emitting its terminal chunk.
	 */
	function waitForTurn(
		request: CrossAgentRequest,
		opts: ConsultStartOptions,
		earlier: Promise<void>
	): Promise<boolean> {
		return new Promise((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const settle = (isTurn: boolean): boolean => {
				if (settled) return false;
				settled = true;
				clearTimeout(timer);
				activeConsults.delete(request.requestId);
				resolve(isTurn);
				return true;
			};
			const giveUp = (reason: (targetName: string) => Partial<CrossAgentResponseChunk>): void => {
				if (!settle(false)) return;
				opts.onNotStarted?.();
				const target = opts.getTargetSession(request.targetSessionId);
				const name = target?.name ?? request.targetSessionId;
				opts.onChunk(buildChunk(request, target, { done: true, ...reason(name) }));
			};

			activeConsults.set(request.requestId, {
				sourceSessionId: request.sourceSessionId,
				sourceTabId: request.sourceTabId,
				targetSessionId: request.targetSessionId,
				cancel: () => giveUp(() => ({ canceled: true })),
			});
			const { startBefore } = request;
			const expire = (): void =>
				giveUp((name) => ({
					error: `${name} was not asked: an earlier consult ran past the time limit of this one.`,
				}));
			if (startBefore !== undefined) {
				timer = setTimeout(expire, Math.max(0, startBefore - Date.now()));
			}
			// The deadline is checked again here: on a busy event loop the earlier consult
			// can settle after it, but before the timer has run.
			void earlier.then(() => {
				if (startBefore !== undefined && Date.now() >= startBefore) expire();
				else settle(true);
			});
		});
	}

	/**
	 * Dispatch a cross-agent request, one at a time per consult tab. The promise
	 * resolves once the consult was started or ended without starting, which for a
	 * request that has to wait is after the earlier consults on its tab finished.
	 */
	async function start(request: CrossAgentRequest, opts: ConsultStartOptions): Promise<void> {
		if (!request.targetTabId) return runConsult(request, opts);

		const key = `${request.targetSessionId}\u0000${request.targetTabId}`;
		const thread = consultThreads.get(key) ?? { tail: Promise.resolve(), unfinished: 0 };
		consultThreads.set(key, thread);

		const earlier = thread.tail;
		const mustWait = thread.unfinished > 0;
		let markFinished!: () => void;
		const finished = new Promise<void>((resolve) => {
			markFinished = resolve;
		});
		thread.tail = earlier.then(() => finished);
		thread.unfinished += 1;

		let left = false;
		const leave = (): void => {
			if (left) return;
			left = true;
			thread.unfinished -= 1;
			if (thread.unfinished === 0) consultThreads.delete(key);
			markFinished();
		};

		try {
			if (mustWait) {
				logger.info(`${LOG_CONTEXT} Waiting for an earlier consult on the same tab`, LOG_CONTEXT, {
					requestId: request.requestId,
					targetSessionId: request.targetSessionId,
					unfinished: thread.unfinished,
				});
				if (!(await waitForTurn(request, opts, earlier))) {
					leave();
					return;
				}
			}
			await runConsult(
				{
					...request,
					// The caller chose the resume id when it sent this. A consult that
					// finished during the wait may have opened or replaced the session.
					resumeAgentSessionId: thread.agentSessionId ?? request.resumeAgentSessionId,
				},
				{
					...opts,
					onChunk: (chunk) => {
						if (chunk.done && chunk.targetAgentSessionId) {
							thread.agentSessionId = chunk.targetAgentSessionId;
						}
						try {
							opts.onChunk(chunk);
						} finally {
							if (chunk.done) leave();
						}
					},
				}
			);
		} catch (err) {
			leave();
			throw err;
		}
	}

	/**
	 * Run one consult now, without blocking the caller. Response text is reported through
	 * `opts.onChunk`; the promise resolves once the spawn has been initiated (or an error
	 * chunk emitted).
	 *
	 * MUST honor SSH: if the target opted into SSH but the config can't be resolved, we surface
	 * an error chunk instead of silently running locally.
	 */
	async function runConsult(request: CrossAgentRequest, opts: ConsultStartOptions): Promise<void> {
		let runnerEntered = false;
		let terminalDelivered = false;
		// Resolve caller ownership outside provider preparation error handling.
		const target = opts.getTargetSession(request.targetSessionId);
		const onChunk = (chunk: CrossAgentResponseChunk) => {
			if (!runnerEntered && chunk.done && (chunk.error || chunk.canceled)) opts.onNotStarted?.();
			if (chunk.done) terminalDelivered = true;
			opts.onChunk(chunk);
		};
		try {
			await startPrepared(request, {
				...opts,
				onChunk,
				getTargetSession: () => target,
				runner: {
					start: (spawn, observer) => {
						runnerEntered = true;
						return opts.runner.start(spawn, observer);
					},
					stop: (id) => opts.runner.stop(id),
				},
			});
		} catch (error) {
			if (runnerEntered || terminalDelivered) throw error;
			// Provider/config preparation also precedes the service's supervised spawn block.
			// No runner invocation means there cannot be a native child to wait for.
			activeConsults.delete(request.requestId);
			captureException(error, { operation: 'crossAgent:prepare', requestId: request.requestId });
			if (!runnerEntered) opts.onNotStarted?.();
			opts.onChunk(
				buildChunk(request, target, {
					done: true,
					error: error instanceof Error ? error.message : String(error),
				})
			);
		}
	}

	async function startPrepared(
		request: CrossAgentRequest,
		opts: ConsultStartOptions
	): Promise<void> {
		const { runner, sshStore, getTargetSession, onChunk } = opts;
		const writable = opts.writable ?? false;

		const storedTarget = getTargetSession(request.targetSessionId);
		const consultTab = storedTarget?.aiTabs?.find((tab) => tab.id === request.targetTabId);
		const projected = storedTarget
			? projectTabProvider(storedTarget, consultTab, request.targetProvider)
			: undefined;
		const target = projected
			? {
					...projected.agent,
					customModel: projected.tab?.customModel ?? projected.agent.customModel,
					customEffort: projected.tab?.customEffort ?? projected.agent.customEffort,
				}
			: undefined;
		// Renderer requests capture the destination before IPC/persistence can race a switch.
		// Library callers without that snapshot resolve the named consult tab here.
		const resumeAgentSessionId = request.targetProvider
			? request.resumeAgentSessionId
			: projected?.tab
				? (projected.tab.agentSessionId ?? undefined)
				: request.resumeAgentSessionId;

		const baseChunk = (overrides: Partial<CrossAgentResponseChunk>): CrossAgentResponseChunk =>
			buildChunk(request, target, overrides);

		const emitError = (message: string): void => {
			logger.warn(`${LOG_CONTEXT} ${message}`, LOG_CONTEXT, {
				requestId: request.requestId,
				targetSessionId: request.targetSessionId,
			});
			activeConsults.delete(request.requestId);
			onChunk(baseChunk({ chunk: '', done: true, error: message }));
		};

		/**
		 * Stop can land before the process exists: resolving the target agent's binary is async,
		 * and the spawn itself is awaited. Register a cancel that only raises this flag now (it is
		 * swapped for the real terminal path once the supervision is armed), and re-check it around
		 * the spawn so a consult cancelled in that window is never left running.
		 */
		let cancelRequested = false;
		const registration: ActiveConsult = {
			sourceSessionId: request.sourceSessionId,
			sourceTabId: request.sourceTabId,
			targetSessionId: request.targetSessionId,
			cancel: () => {
				cancelRequested = true;
			},
		};
		activeConsults.set(request.requestId, registration);

		if (!target) {
			emitError(`Target agent not found for session ${request.targetSessionId}`);
			return;
		}
		if (consultTab?.pendingTranslation && consultTab.pendingTranslation !== target.toolType) {
			emitError('The consult conversation needs context translation before it can run.');
			return;
		}

		// SSH awareness: fail loudly rather than leak the prompt to the local machine.
		if (target.sshRemoteConfig?.enabled && !sshStore) {
			emitError(
				`${target.name} is configured to run over SSH, but the SSH remote could not be resolved.`
			);
			return;
		}

		const agent = await opts.resolveAgent(target.toolType);
		if (!agent || !agent.available) {
			emitError(`${getAgentDisplayName(target.toolType)} is not available.`);
			return;
		}

		const fullPrompt = buildCrossAgentPrompt(request, writable);
		const command = target.customPath || agent.path || agent.command;
		// Honor a per-session context-window override the same way model/effort/args are honored:
		// the launch reads `agentConfigValues.contextWindow`, so fold the session value in here on
		// a COPY rather than mutating the shared agent-config object.
		const baseAgentConfig = opts.getAgentConfig?.(target.toolType) ?? {};
		const agentConfigValues =
			typeof target.customContextWindow === 'number' && target.customContextWindow > 0
				? { ...baseAgentConfig, contextWindow: target.customContextWindow }
				: baseAgentConfig;

		// Resolved once: a retry on a fresh session runs the same model and effort.
		const remote = !!target.sshRemoteConfig?.enabled;
		const overrides = await withEffortSupport(
			agent.id,
			{ command, remote },
			{
				agentConfigValues,
				sessionCustomModel: target.customModel,
				sessionCustomEffort: target.customEffort,
				sessionCustomArgs: target.customArgs,
				sessionCustomEnvVars: target.customEnvVars,
				sessionCyberAccessProgram: target.cyberAccessProgram,
				readOnlyMode: !writable,
				inheritedEnv: inheritedSpawnEnv({ remote }),
			}
		);

		// Build args exactly like Group Chat: base args -> batch/json/cwd args -> custom-config
		// overrides. Read-only (readOnlyMode: true), matching the Group Chat moderator: a consult
		// answers a question, it does not edit the user's project.
		//
		// Continuity: when the source tab has consulted this target before, the caller forwards the
		// target's captured provider session id here. Passing it as `agentSessionId` makes
		// buildAgentArgs append the agent's resume flag (`--resume <id>` etc.), so the target keeps
		// memory of prior consults from the same source tab. Absent on the first mention (fresh
		// session), exactly like a Group Chat participant's first turn.
		const resolveConfig = (sessionToResume: string | undefined) => {
			const baseArgs = buildAgentArgs(agent, {
				baseArgs: [...agent.args],
				prompt: fullPrompt,
				cwd: target.cwd,
				// A DELEGATION must ask for full access, never merely "not read-only".
				//
				// `readOnlyMode: false` selects `buildAgentArgs`' STANDARD branch, which emits no
				// permission flags at all and leaves the agent on its interactive default. There is no
				// approver in a `--print` run, so the first write tool call blocks forever: no output, no
				// exit, no child process, and nothing on screen until the 10-minute idle watchdog kills it
				// and throws the work away. That is strictly worse than read-only, which at least declines
				// promptly - and the prompt has meanwhile TOLD the agent it "may apply changes directly",
				// so it is guaranteed to try.
				//
				// `permissionMode` is therefore stated explicitly at both ends, keeping the args in
				// agreement with the cwdGrant text.
				permissionMode: writable ? 'full' : 'readonly',
				agentSessionId: sessionToResume,
			});
			return applyAgentConfigOverrides(agent, baseArgs, overrides);
		};

		const sessionId = `${CROSS_AGENT_SESSION_PREFIX}${request.requestId}`;

		let settled = false;
		// The target's own provider session id, captured from its output stream. Forwarded on the
		// terminal chunk so the caller stores it on the consult tab and resumes it on the next
		// mention from this source tab.
		let capturedAgentSessionId: string | undefined = resumeAgentSessionId;
		// The session the current attempt resumes; unset once the consult started over on a fresh one.
		let resumedSessionId = resumeAgentSessionId;
		// Sticky once a lost session was seen, so a failed fresh retry still names it.
		let recoveredFromLostSession = false;
		// Assigned once the consult is actually under way (see below). Held on a const object so
		// `release` can close over it without a `let` that trips prefer-const.
		const watch: { dog?: IdleWatchdog } = {};

		const release = (): void => {
			activeConsults.delete(request.requestId);
			watch.dog?.disarm();
		};

		const observer: ConsultObserver = {
			onActivity: () => {
				if (!settled) watch.dog?.touch();
			},
			onSessionId: (agentSessionId) => {
				if (agentSessionId) capturedAgentSessionId = agentSessionId;
			},
			onEnd: ({ exitCode, readText, error, sessionLost, repeatable }) => {
				if (settled) return;
				const code = (error && exitCode === 0 ? 1 : exitCode) ?? -1;
				// Not Grok: a failed resume there keeps its native id (`useAgentErrorListener`).
				const lostSession = !!resumedSessionId && !!sessionLost && target.toolType !== 'grok';
				// The saved session is gone, so every later resume of it fails too. Nothing ran yet:
				// start over on a fresh session. The registration and the watchdog stay armed, and
				// `resumedSessionId` is now unset, so this happens at most once.
				if (code !== 0 && lostSession && repeatable) {
					logger.info(
						`${LOG_CONTEXT} Consult session of ${target.name} no longer exists, starting a fresh one`,
						LOG_CONTEXT,
						{ requestId: request.requestId, targetSessionId: request.targetSessionId }
					);
					resumedSessionId = undefined;
					capturedAgentSessionId = undefined;
					recoveredFromLostSession = true;
					watch.dog?.touch();
					void launch(resolveConfig(undefined));
					return;
				}
				settled = true;
				release();
				try {
					const text = readText().trim();
					// Only forward a captured provider session id on a SUCCESSFUL consult, so the
					// caller never persists (and later resumes) a session id from a run that
					// auth/usage/CLI-errored - matching Group Chat's recovery, which clears the id on
					// failure to force a fresh session next time.
					const continuity =
						code === 0 && capturedAgentSessionId
							? { targetAgentSessionId: capturedAgentSessionId }
							: {};
					if (code !== 0) {
						// Non-zero exit is a failed consult (auth/usage/CLI error), even if the process
						// printed something. Keep any text so the user still sees what the agent said,
						// but stamp the error so it renders as a failure rather than a success-styled
						// answer.
						onChunk(
							baseChunk({
								chunk: text,
								done: true,
								error:
									error ||
									consultExitError(target, code, text, lostSession || recoveredFromLostSession),
							})
						);
					} else if (text) {
						onChunk(baseChunk({ chunk: text, done: true, ...continuity }));
					} else {
						onChunk(
							baseChunk({
								chunk: '',
								done: true,
								error: `${target.name} produced no visible output (exit code ${code}).`,
							})
						);
					}
				} catch (err) {
					captureException(err, {
						operation: 'crossAgent:parseResponse',
						requestId: request.requestId,
						targetSessionId: request.targetSessionId,
					});
					onChunk(
						baseChunk({
							chunk: '',
							done: true,
							error: err instanceof Error ? err.message : String(err),
						})
					);
				}
			},
		};

		/**
		 * Terminal path shared by both timers and by Stop: kill the process, then flush whatever the
		 * target managed to say before we pulled the plug. Emitting the partial keeps a long
		 * consult's real work visible instead of replacing it with a bare warning. We deliberately do
		 * NOT forward `targetAgentSessionId` - matching the non-zero-exit policy, a killed run starts
		 * fresh next time rather than resuming a session we interrupted mid-turn.
		 *
		 * `canceled` splits the two callers apart at the chunk level: a timeout is a failure of the
		 * target, while Stop is the user's own decision and must not be reported as the target
		 * failing to answer.
		 */
		const settleTerminated = (message: string, canceled = false): void => {
			if (settled) return;
			settled = true;
			release();
			let partial = '';
			try {
				partial = runner.stop(sessionId).trim();
			} catch {
				// A stream truncated mid-object may not parse, and the process may already be gone;
				// the error still lands.
			}
			logger.warn(`${LOG_CONTEXT} ${message}`, LOG_CONTEXT, {
				requestId: request.requestId,
				targetSessionId: request.targetSessionId,
				partialChars: partial.length,
			});
			onChunk(
				canceled
					? baseChunk({ chunk: partial, done: true, canceled: true })
					: baseChunk({ chunk: partial, done: true, error: message })
			);
		};

		// Admitted once, below: starting over on a fresh session spends no second consult.
		let targetChain = request.consultChain;

		/** Start the target's process, resuming `resumedSessionId` when it is set. */
		const launch = async (configResolution: ReturnType<typeof resolveConfig>): Promise<void> => {
			try {
				const appendSystemPrompt = await opts.getSystemPrompt?.(target, targetChain);
				if (settled) return;
				const spawnResult = await runner.start(
					{
						processId: sessionId,
						providerId: target.toolType,
						agent,
						command,
						args: configResolution.args,
						cwd: target.cwd,
						prompt: fullPrompt,
						customEnvVars: {
							...(configResolution.effectiveCustomEnvVars ??
								opts.getCustomEnvVars?.(target.toolType) ??
								{}),
							...(targetChain ? buildConsultChainEnv(targetChain) : {}),
						},
						projectKnowledge: readProjectKnowledge(target.projectKnowledge),
						maestroAgentId: target.id,
						agentConfigValues,
						sshRemoteConfig: target.sshRemoteConfig,
						tokenMode: getClaudeTokenMode(target, {
							sshEnabled: !!target.sshRemoteConfig?.enabled,
						}),
						maestroPPath: target.maestroPPath,
						readOnlyMode: !writable,
						// Background/orchestrated caller: maestro-p otherwise applies its own 300s idle
						// default and kills a still-working consult long before our budget.
						maxWaitSeconds: Math.ceil(CROSS_AGENT_IDLE_TIMEOUT_MS / 1000),
						debugLabel: `cross-agent:${target.name}`,
						// The consulted agent is a real Maestro agent: it answers with the same
						// system prompt its own tabs carry. A resumed consult skips re-embedding
						// for agents without the native flag (already in that transcript).
						appendSystemPrompt,
						isResume: !!resumedSessionId && !!agent.resumeArgs,
						ownerAgentId: request.targetSessionId,
						launchFeature: 'consult',
					},
					observer
				);
				// Only a definite nonstart releases ownership here. A lost acknowledgement after the
				// native boundary may have left a live child: keep Stop, silence/hard budgets and the
				// observer until authentic terminal evidence arrives. Never infer success or resend.
				if (!spawnResult.success && !spawnResult.unknown) {
					if (!settled) {
						settled = true;
						release();
						emitError(`${target.name} could not be started.`);
					}
					return;
				}
				// Stop can land between `registration.cancel` going live and the spawn resolving.
				// `settleTerminated` already stopped a process id that did not exist yet, so the one we
				// just created has to be stopped here or it survives the Stop that was meant to end it.
				if (settled) {
					try {
						runner.stop(sessionId);
					} catch {
						// Already gone - nothing to stop.
					}
					return;
				}
				logger.info(
					`${LOG_CONTEXT} ${spawnResult.unknown ? 'Supervising uncertain start of' : 'Dispatched to'} ${target.name}`,
					LOG_CONTEXT,
					{
						requestId: request.requestId,
						targetToolType: target.toolType,
						transcriptEntries: request.transcript.length,
					}
				);
			} catch (err) {
				// Spawn failed - tear down the supervision and surface a single error chunk.
				if (!settled) {
					settled = true;
					release();
					captureException(err, {
						operation: 'crossAgent:spawn',
						requestId: request.requestId,
						targetSessionId: request.targetSessionId,
					});
					emitError(err instanceof Error ? err.message : String(err));
				}
			}
		};

		// Safety net: never leave the process attached forever. The idle budget covers a wedged
		// target; the hard ceiling covers one that chatters without finishing.
		watch.dog = createIdleWatchdog({
			idleMs: CROSS_AGENT_IDLE_TIMEOUT_MS,
			maxMs: CROSS_AGENT_MAX_DURATION_MS,
			onIdle: () =>
				settleTerminated(
					`${target.name} went silent for ${CROSS_AGENT_IDLE_TIMEOUT_MS / 60000} minutes and was stopped.`
				),
			onMax: () =>
				settleTerminated(
					`${target.name} exceeded the ${CROSS_AGENT_MAX_DURATION_MS / 60000}-minute limit for a single consult and was stopped.`
				),
		});

		// The real Stop path, now that there is something to tear down. A cancel that arrived while
		// the target's binary was being resolved is settled here instead of spawning a process only
		// to kill it a moment later.
		registration.cancel = () => settleTerminated(`${target.name} was stopped by the user.`, true);
		if (cancelRequested) {
			registration.cancel();
			return;
		}

		if (!targetChain) {
			const admission = admitConsult(
				{
					chain: request.sourceConsultChain,
					fromAgent: false,
					limit: normalizeMaxConsultationsPerTurn(opts.maxConsultationsPerTurn),
				},
				opts.consultBudgetStore
			);
			if (!admission.allowed) {
				settled = true;
				release();
				emitError(admission.message);
				return;
			}
			targetChain = admission.chain;
		}
		await launch(resolveConfig(resumeAgentSessionId));
	}

	/**
	 * Who is asking and who is answering in a consult that is still in flight, or
	 * null once it has settled. A consult runs as an ephemeral
	 * `cross-agent-<requestId>` process that carries neither agent's id, so this
	 * is the only way a process listener can tell which agents it belongs to.
	 */
	function parties(requestId: string): { sourceSessionId: string; targetSessionId: string } | null {
		const consult = activeConsults.get(requestId);
		return consult
			? { sourceSessionId: consult.sourceSessionId, targetSessionId: consult.targetSessionId }
			: null;
	}

	return {
		start,
		cancel,
		cancelForSource,
		cancelAll,
		parties,
		activeCount: () => activeConsults.size,
	};
}

export type ConsultService = ReturnType<typeof createConsultService>;
