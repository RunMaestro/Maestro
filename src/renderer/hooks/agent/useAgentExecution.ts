import { useCallback, useRef } from 'react';
import {
	autoRunMaestroPMaxWaitSeconds,
	getClaudeTokenSourceFields,
} from '../../../shared/claudeTokenMode';
import type { Session, SessionState, UsageStats, QueuedItem, ToolType } from '../../types';
import type { RunOnTarget } from '../../../shared/local-models/run-on';
import { turnModelStatsFields, type AutoTurnStamp } from '../../../shared/autoTurn';
import { turnRunOnTarget } from '../../../shared/autorunTurnSettings';
import {
	getActiveTab,
	markTabRunningQueuedItem,
	resolveQueuedItemTarget,
	isQueuedItemTargetBusy,
	getBusyTabs,
} from '../../utils/tabHelpers';
import { filterYoloArgs } from '../../utils/agentArgs';
import { parseCustomArgs } from '../../../shared/maestro-lib/launch/agent-args';
import {
	readAntigravityModelEffortArgs,
	resolveAntigravitySelection,
} from '../../../shared/antigravityModels';
import { resolveModelEffort } from './useAgentModelEffortOptions';
import { prepareMaestroSystemPrompt } from '../../utils/spawnHelpers';
import {
	hasRunnableQueueItem,
	nextRunnableQueueItem,
	takeNextRunnableQueueItem,
} from '../../utils/executionQueue';
import { isQueueHeldForQuit } from '../../stores/quitWhenIdleStore';
import { estimateContextUsage } from '../../utils/contextUsage';
import { usageStatsToTurnFields } from '../../../shared/turnUsageLedger';
import {
	cheapResumeLadderEffort,
	cheapResumeTurnSettings,
	resumeSharesThread,
} from '../../../shared/modelTiers';
import { isFailedSynopsisResponse } from '../../../shared/synopsis';
import { stripAnsiCodes } from '../../../shared/stringUtils';
import { useSettingsStore } from '../../stores/settingsStore';
import {
	isAgentAwaitingConsult,
	useCrossAgentInFlightStore,
} from '../../stores/crossAgentInFlightStore';
import { logger } from '../../utils/logger';
import { AUTO_RUN_TURN_ABORTED } from '../batch/internal/autoRunTurnAbort';
import { armEffortFallback, settleEffortFallback } from '../../services/effortRejection';
import { closestSupportedEffort } from '../../../shared/effortRejection';
import { sumInputCacheWrites } from '../../../shared/usageStats';

/**
 * Result from agent spawn operations.
 */
export interface AgentSpawnResult {
	success: boolean;
	response?: string;
	agentSessionId?: string;
	usageStats?: UsageStats;
	/** Context usage percentage estimated from the last usage event (not accumulated) */
	contextUsage?: number;
	/** Optional error detail when the run fails */
	error?: string;
	/** Structured error category for downstream handling */
	errorKind?: AgentSpawnErrorKind;
}

/**
 * Options for a background turn that is NOT a synopsis but runs through
 * `spawnBackgroundSynopsis` for what that gives it: a resumed session under a
 * hidden process id, so nothing it prints reaches the transcript.
 */
export interface BackgroundTurnOptions {
	/** Run on the caller's model and effort instead of the cheap synopsis tier. */
	keepTurnSettings?: boolean;
	/** The turn prints nothing on success, so an empty response is not a failure. */
	allowEmptyResponse?: boolean;
}

/**
 * Per-spawn options for `spawnAgentForSession`.
 *
 * The model/effort overrides are run-scoped: an Auto Run can use a different
 * model than the agent's configured default without writing anything back to
 * the session. They win over `session.customModel` / `session.customEffort`
 * because the Auto Run spawn path has no active tab to consult.
 */
export interface SpawnAgentOptions {
	isAutoRun?: boolean;
	/** Overrides session.customModel for this spawn only */
	modelOverride?: string;
	/** Overrides session.customEffort for this spawn only; `''` sends no session effort at all */
	effortOverride?: string;
	/** This spawn already is the retry of a refused effort, so another refusal ends it. */
	isEffortRetry?: boolean;
	/**
	 * The model source this spawn launches on in place of the agent's own: the
	 * target of the tier an Auto Run task resolved (`ResolvedTurnSettings.runOn`).
	 * Absent means the agent's stored target, which the spawn handler reads.
	 */
	runOnOverride?: RunOnTarget;
	/**
	 * What Auto's router answered for this spawn, when its model was `auto`. It
	 * never reaches the agent: it is kept for the turn's stats row
	 * (`query_events.routed_tier`).
	 */
	autoStamp?: AutoTurnStamp;
	/**
	 * The Auto Run this spawn is a task of. Stamped into the agent's env so a
	 * `maestro-cli dispatch` it runs reports back to the run (see
	 * `src/shared/autoRunDelegation.ts`).
	 */
	autoRunId?: string;
	/**
	 * Aborted when the Auto Run is force-ended while this turn is awaited: the spawn settles as
	 * failed and releases its listeners, its watchdog, and its queue-drain wait.
	 */
	abortSignal?: AbortSignal;
}

/**
 * The subset of spawn options the batch/goal runners forward from a
 * `BatchRunConfig`. `isAutoRun` is supplied by the wiring layer, not the runner.
 */
export type SpawnAgentRunOverrides = Pick<
	SpawnAgentOptions,
	'modelOverride' | 'effortOverride' | 'runOnOverride'
>;

export type AgentSpawnErrorKind =
	| 'watchdog-stalled'
	| 'watchdog-timeout'
	| 'process-exit'
	| 'process-exit-unknown'
	| 'spawn-failed';

const BATCH_WATCHDOG_CHECK_MS = 15 * 1000; // Check every 15 seconds

/**
 * Dependencies for the useAgentExecution hook.
 */
export interface UseAgentExecutionDeps {
	/** Active session id (null if none selected). Session fields are read from sessionsRef at call time. */
	activeSessionId: string | null;
	/** Ref to sessions for accessing latest state without re-renders */
	sessionsRef: React.MutableRefObject<Session[]>;
	/** Session state setter */
	setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
	/** Ref to processQueuedItem function for processing queue after agent exit */
	processQueuedItemRef: React.MutableRefObject<
		((sessionId: string, item: QueuedItem) => Promise<void>) | null
	>;
	/** Flash notification setter (bottom-right) */
	setFlashNotification: (message: string | null) => void;
	/** Success flash notification setter (center screen) */
	setSuccessFlashNotification: (message: string | null) => void;
}

/**
 * Return type for useAgentExecution hook.
 */
export interface UseAgentExecutionReturn {
	/** Spawn an agent for a specific session and wait for completion */
	spawnAgentForSession: (
		sessionId: string,
		prompt: string,
		cwdOverride?: string,
		options?: SpawnAgentOptions
	) => Promise<AgentSpawnResult>;
	/** Spawn an agent with a prompt for the active session */
	spawnAgentWithPrompt: (prompt: string) => Promise<AgentSpawnResult>;
	/** Spawn a background synopsis agent (resumes an old agent session) */
	spawnBackgroundSynopsis: (
		sessionId: string,
		cwd: string,
		resumeAgentSessionId: string,
		prompt: string,
		toolType?: ToolType,
		sessionConfig?: {
			customPath?: string;
			customArgs?: string;
			customEnvVars?: Record<string, string>;
			customModel?: string;
			customEffort?: string;
			cyberAccessProgram?: Session['cyberAccessProgram'];
			customContextWindow?: number;
			runOnOverride?: RunOnTarget;
			enableMaestroP?: boolean;
			maestroPMode?: 'interactive' | 'dynamic';
			maestroPPath?: string;
			sessionSshRemoteConfig?: {
				enabled: boolean;
				remoteId: string | null;
				workingDirOverride?: string;
			};
		},
		options?: BackgroundTurnOptions
	) => Promise<AgentSpawnResult>;
	/** Ref to spawnBackgroundSynopsis for use in callbacks that need latest version */
	spawnBackgroundSynopsisRef: React.MutableRefObject<
		UseAgentExecutionReturn['spawnBackgroundSynopsis'] | null
	>;
	/** Ref to spawnAgentWithPrompt for use in callbacks that need latest version */
	spawnAgentWithPromptRef: React.MutableRefObject<
		((prompt: string) => Promise<AgentSpawnResult>) | null
	>;
	/** Show flash notification (auto-dismisses after 2 seconds) */
	showFlashNotification: (message: string) => void;
	/** Show success flash notification (center screen, auto-dismisses after 2 seconds) */
	showSuccessFlash: (message: string) => void;
	/** Cancel all pending synopsis processes for a given maestro session ID */
	cancelPendingSynopsis: (maestroSessionId: string) => Promise<void>;
}

/**
 * Hook for agent execution and spawning operations.
 *
 * Handles:
 * - Spawning agents for batch processing
 * - Spawning agents with prompts
 * - Background synopsis generation (resuming old sessions)
 * - Flash notifications for user feedback
 *
 * @param deps - Hook dependencies
 * @returns Agent execution functions and refs
 */
export function useAgentExecution(deps: UseAgentExecutionDeps): UseAgentExecutionReturn {
	const {
		activeSessionId,
		sessionsRef,
		setSessions,
		processQueuedItemRef,
		setFlashNotification,
		setSuccessFlashNotification,
	} = deps;

	// Refs for functions that need to be accessed from other callbacks
	const spawnBackgroundSynopsisRef = useRef<
		UseAgentExecutionReturn['spawnBackgroundSynopsis'] | null
	>(null);
	const spawnAgentWithPromptRef = useRef<((prompt: string) => Promise<AgentSpawnResult>) | null>(
		null
	);
	// spawnAgentForSession re-runs itself once when the provider refuses the
	// effort override it sent; a callback cannot name itself in its own deps.
	const spawnAgentForSessionRef = useRef<UseAgentExecutionReturn['spawnAgentForSession'] | null>(
		null
	);

	// Track active synopsis session IDs for cancellation
	// Map: maestroSessionId -> Set of active synopsis process session IDs
	const activeSynopsisSessionsRef = useRef<Map<string, Set<string>>>(new Map());
	const synopsisCancelGenerationRef = useRef<Map<string, number>>(new Map());
	const accumulateUsageStats = useCallback(
		(current: UsageStats | undefined, usageStats: UsageStats): UsageStats => ({
			...usageStats,
			inputTokens: (current?.inputTokens || 0) + usageStats.inputTokens,
			outputTokens: (current?.outputTokens || 0) + usageStats.outputTokens,
			cacheReadInputTokens: (current?.cacheReadInputTokens || 0) + usageStats.cacheReadInputTokens,
			cacheCreationInputTokens:
				(current?.cacheCreationInputTokens || 0) + usageStats.cacheCreationInputTokens,
			...sumInputCacheWrites(current, usageStats),
			totalCostUsd: (current?.totalCostUsd || 0) + usageStats.totalCostUsd,
			reasoningTokens:
				current?.reasoningTokens || usageStats.reasoningTokens
					? (current?.reasoningTokens || 0) + (usageStats.reasoningTokens || 0)
					: undefined,
		}),
		[]
	);

	/**
	 * Spawn a Claude agent for a specific session and wait for completion.
	 * Used for batch processing where we need to track the agent's output.
	 *
	 * @param sessionId - The session ID to spawn the agent for
	 * @param prompt - The prompt to send to the agent
	 * @param cwdOverride - Optional override for working directory (e.g., for worktree mode)
	 * @param options - Per-spawn options, including the run-scoped model/effort overrides
	 */
	const spawnAgentForSession = useCallback(
		async (
			sessionId: string,
			prompt: string,
			cwdOverride?: string,
			/**
			 * `modelOverride` / `effortOverride` carry whatever the caller resolved for
			 * this spawn: an Auto Run document's per-task model hint, else the run-scoped
			 * override from the Auto Run config or `--model`. Absent on every other call
			 * path, in which case the agent's own configured values are used.
			 */
			options?: SpawnAgentOptions
		): Promise<AgentSpawnResult> => {
			// Use sessionsRef to get latest sessions (fixes stale closure when called right after session creation)
			const session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session) return { success: false };

			// Use override cwd if provided (worktree mode), otherwise use session's cwd
			const effectiveCwd = cwdOverride || session.cwd;

			// This spawns a new agent session and waits for completion
			// Use session's toolType for multi-provider support
			try {
				const agent = await window.maestro.agents.get(session.toolType);
				if (!agent) {
					logger.error(`[spawnAgentForSession] Agent not found for toolType: ${session.toolType}`);
					return { success: false };
				}

				// Validate command before registering listeners to avoid leaked subscriptions
				const commandToUse = agent.path || agent.command;
				if (!commandToUse) {
					throw new Error(`${session.toolType} agent has no command configured`);
				}

				// For batch processing, use a unique session ID per task run to avoid contaminating the main AI terminal
				// This prevents batch output from appearing in the interactive AI terminal
				const targetSessionId = `${sessionId}-batch-${Date.now()}`;

				// Batch tasks always spawn fresh sessions - prepare Maestro system prompt
				const appendSystemPrompt = await prepareMaestroSystemPrompt({
					session,
					activeTabId: getActiveTab(session)?.id,
				});

				// Note: We intentionally do NOT set the session or tab state to 'busy' here.
				// Batch operations run in isolation and should not affect the main UI state.
				// The batch progress is tracked separately via BatchRunState in useBatchProcessor.

				// Create a promise that resolves when the agent completes
				return new Promise((resolve) => {
					let agentSessionId: string | undefined;
					let responseText = '';
					let taskAgentError: string | undefined;
					let taskUsageStats: UsageStats | undefined;
					let lastUsageEvent: UsageStats | undefined; // Last (non-accumulated) event for context estimation
					const queryStartTime = Date.now(); // Track start time for stats
					const isBatchProcess = options?.isAutoRun ?? false;
					let lastOutputAt = Date.now();
					let settled = false;
					let inactivityTimer: ReturnType<typeof setInterval> | null = null;

					// Array to collect cleanup functions as listeners are registered
					const cleanupFns: (() => void)[] = [];

					const cleanup = () => {
						cleanupFns.forEach((fn) => fn());
						if (inactivityTimer) {
							clearInterval(inactivityTimer);
							inactivityTimer = null;
						}
						// Disarm on every way out (watchdog kill, failed spawn), not just a
						// clean exit, so a late error for this id is never swallowed.
						settleEffortFallback(targetSessionId);
					};

					// An effort override here came off Maestro's static ladder (a document
					// hint) or the run's own picker, and a provider can retire a value
					// without notice. Arming tells the error listener to step aside for a
					// refusal of it, and the exit handler below runs the task once more at
					// the agent's own effort instead of parking the whole Auto Run.
					// Grok has no hint provenance or validated distinct fallback here.
					// Leave its normal error path active, even for a familiar ladder value.
					if (session.toolType !== 'grok' && options?.effortOverride && !options.isEffortRetry) {
						armEffortFallback(targetSessionId);
					}

					if (session.toolType === 'grok') {
						// Keep the first provider failure in the task result as well as the
						// global error listener, including refusals emitted only on stderr.
						cleanupFns.push(
							window.maestro.process.onAgentError((sid, error) => {
								if (sid === targetSessionId && error?.message) {
									taskAgentError ??= error.message;
								}
							})
						);
					}

					const resolveOnce = (result: AgentSpawnResult) => {
						if (settled) return;
						settled = true;
						cleanup();
						resolve(result);
					};

					// A force-ended Auto Run stops waiting for this turn: whatever this
					// promise still holds (its exit, its queue-drain wait) is let go, and the
					// process is killed by its exact key. The run's kill lists live processes
					// only, so a spawn still being registered would otherwise be missed.
					const abortSignal = options?.abortSignal;
					let spawnIssued = false;
					if (abortSignal) {
						const onAbort = () => {
							if (spawnIssued) window.maestro.process.kill(targetSessionId).catch(() => {});
							resolveOnce({
								success: false,
								error: AUTO_RUN_TURN_ABORTED,
								response: responseText,
								agentSessionId,
								usageStats: taskUsageStats,
							});
						};
						if (abortSignal.aborted) {
							onAbort();
							return;
						}
						abortSignal.addEventListener('abort', onAbort, { once: true });
						cleanupFns.push(() => abortSignal.removeEventListener('abort', onAbort));
					}

					// Set up listeners for this specific agent run
					cleanupFns.push(
						window.maestro.process.onData((sid: string, data: string) => {
							if (sid === targetSessionId) {
								lastOutputAt = Date.now();
								responseText += data;
							}
						})
					);

					cleanupFns.push(
						window.maestro.process.onSessionId((sid: string, capturedId: string) => {
							if (sid === targetSessionId) {
								lastOutputAt = Date.now();
								agentSessionId = capturedId;
							}
						})
					);

					// Any agent event is activity for the inactivity watchdog, not only
					// `data`. Stream-json providers (Claude Code) emit `data` only for the
					// final result; mid-turn work arrives as tool executions, thinking
					// chunks and usage updates. Counting only `data` turned the silence
					// watchdog into a wall-clock limit that killed busy tasks (#1962).
					cleanupFns.push(
						window.maestro.process.onToolExecution((sid: string) => {
							if (sid === targetSessionId) lastOutputAt = Date.now();
						})
					);
					cleanupFns.push(
						window.maestro.process.onThinkingChunk((sid: string) => {
							if (sid === targetSessionId) lastOutputAt = Date.now();
						})
					);

					// Capture usage stats for this specific task
					cleanupFns.push(
						window.maestro.process.onUsage((sid: string, usageStats) => {
							if (sid === targetSessionId) {
								lastOutputAt = Date.now();
								// Accumulate usage stats for this task (there may be multiple usage events per task)
								taskUsageStats = accumulateUsageStats(taskUsageStats, usageStats);
								// Keep the last event for context estimation (accumulated totals can exceed context window)
								lastUsageEvent = usageStats;
							}
						})
					);

					cleanupFns.push(
						window.maestro.process.onExit((sid: string, code: number | null | undefined) => {
							if (sid === targetSessionId) {
								// The provider refused the effort override: the turn never ran.
								// Hand this promise to a second attempt without the override
								// (which is not armed, so it cannot loop) and skip the exit
								// bookkeeping below - that attempt's own exit does it.
								// A task on a tier model carries the agent's own effort as its
								// override, and that model may not have it (Carbon has no xhigh).
								// Dropping the override would send the refused value again, so
								// then the retry names the nearest level the model accepts.
								const effortRejection = settleEffortFallback(targetSessionId);
								const retry = spawnAgentForSessionRef.current;
								if (effortRejection && retry && !settled) {
									settled = true;
									cleanup();
									logger.warn(
										'[spawnAgentForSession] Effort rejected by the provider; retrying at another level',
										undefined,
										{ sessionId, effort: options?.effortOverride, ...effortRejection }
									);
									void retry(sessionId, prompt, cwdOverride, {
										...options,
										isEffortRetry: true,
										effortOverride:
											options?.effortOverride === session.customEffort
												? (closestSupportedEffort(effortRejection) ?? '')
												: undefined,
									}).then(resolve);
									return;
								}

								// Record query stats for Auto Run queries
								const queryDuration = Date.now() - queryStartTime;
								const activeTab = getActiveTab(session);
								window.maestro.stats
									.recordQuery({
										sessionId: sessionId, // Use the original session ID, not the batch ID
										agentType: session.toolType,
										source: 'auto', // Auto Run queries are always 'auto'
										startTime: queryStartTime,
										duration: queryDuration,
										projectPath: effectiveCwd,
										tabId: activeTab?.id,
										isRemote: session.sessionSshRemoteConfig?.enabled ?? false,
										isWorktree: !!session.parentSessionId,
										// The same place the spawn below is sent to: the override
										// when a tier chose one, else the agent's own target, both
										// as they stood when the task started.
										...turnModelStatsFields({
											runOn: turnRunOnTarget({ runOn: options?.runOnOverride }, session.runOn),
											auto: options?.autoStamp,
										}),
										// `taskUsageStats` is already scoped to this task -
										// it is declared inside the per-task closure and only
										// accumulates that task's usage events - so it is the
										// per-turn delta the row wants, no ledger needed.
										...usageStatsToTurnFields(taskUsageStats),
									})
									.catch((err) => {
										// Don't fail the batch flow if stats recording fails
										logger.warn(
											'[spawnAgentForSession] Failed to record query stats:',
											undefined,
											err
										);
									});

								const didExitCleanly = code === 0 && !taskAgentError;
								const exitErrorKind = didExitCleanly
									? undefined
									: code == null
										? ('process-exit-unknown' as const)
										: ('process-exit' as const);
								const exitError = didExitCleanly
									? undefined
									: (taskAgentError ??
										(code == null
											? 'Agent task exited without a status code'
											: `Agent task exited with code ${code}`));

								// Estimate context usage from the last single-turn event (not accumulated totals)
								const taskContextUsage = lastUsageEvent
									? (estimateContextUsage(lastUsageEvent, session.toolType) ?? undefined)
									: undefined;

								// Check for queued items BEFORE updating state (using sessionsRef for latest state)
								const currentSession = sessionsRef.current.find((s) => s.id === sessionId);
								// Skip paused items: only a runnable (non-held) item triggers dispatch.
								const nextRunnable = currentSession
									? nextRunnableQueueItem(currentSession.executionQueue, isQueueHeldForQuit)
									: undefined;
								const hasQueuedItems = !!nextRunnable;
								// This `-batch-` process exiting says nothing about the item's target
								// tab, which can be mid-turn on a prompt the user sent in parallel.
								// Dispatching there collides with that live process (MAESTRO-ZS), so
								// the item stays queued and the busy tab's own exit drains it. The
								// update below applies the same check, so it dequeues nothing either.
								const queuedItemToProcess: { sessionId: string; item: QueuedItem } | null =
									currentSession &&
									nextRunnable &&
									!isQueuedItemTargetBusy(currentSession, nextRunnable)
										? { sessionId, item: nextRunnable }
										: null;

								// Update state - if there are queued items, keep busy and process next
								setSessions((prev) =>
									prev.map((s) => {
										if (s.id !== sessionId) return s;

										const { item: nextItem, remaining: remainingQueue } = takeNextRunnableQueueItem(
											s.executionQueue,
											isQueueHeldForQuit
										);
										if (nextItem && !isQueuedItemTargetBusy(s, nextItem)) {
											const target = resolveQueuedItemTarget(s, nextItem);

											if (!target) {
												// Fallback: no tabs exist
												return {
													...s,
													state: 'busy' as SessionState,
													busySource: 'ai',
													executionQueue: remainingQueue,
													thinkingStartTime: Date.now(),
													currentCycleTokens: 0,
													currentCycleBytes: 0,
													pendingAICommandForSynopsis: undefined,
												};
											}

											// Orphan target: the user closed this tab while the message was
											// still queued. Route the busy state + user log to
											// orphanedThinkingTabs and leave the active tab untouched - the
											// send is fire-and-forget.
											if (target.location === 'orphan') {
												return {
													...s,
													state: 'busy' as SessionState,
													busySource: 'ai',
													...(s.orphanedThinkingTabs && {
														orphanedThinkingTabs: s.orphanedThinkingTabs.map((tab) =>
															tab.id === target.tabId
																? markTabRunningQueuedItem(tab, nextItem, s)
																: tab
														),
													}),
													executionQueue: remainingQueue,
													thinkingStartTime: Date.now(),
													currentCycleTokens: 0,
													currentCycleBytes: 0,
													pendingAICommandForSynopsis: undefined,
												};
											}

											// Foreground target: mark the tab busy (so its chip keeps the
											// in-progress indicator while the dequeued turn runs), append the
											// user log, and bring the tab into view. Shares
											// markTabRunningQueuedItem with the other dispatch paths so the
											// busy-state + log construction stays identical.
											const updatedAiTabs = s.aiTabs.map((tab) =>
												tab.id === target.tabId ? markTabRunningQueuedItem(tab, nextItem, s) : tab
											);

											return {
												...s,
												state: 'busy' as SessionState,
												busySource: 'ai',
												aiTabs: updatedAiTabs,
												activeTabId: target.tabId,
												executionQueue: remainingQueue,
												thinkingStartTime: Date.now(),
												currentCycleTokens: 0,
												currentCycleBytes: 0,
												pendingAICommandForSynopsis: undefined,
											};
										}

										// Nothing to dispatch: the queue is empty, or its next item is held
										// for a tab still mid-turn. This spawn ran under its own `-batch-` process id
										// and deliberately never marked a tab busy (see the spawn site), so
										// its exit must not clear tabs whose own `-ai-{tabId}` agents are
										// still running in parallel - that drops the in-progress indicator
										// from threads that are very much still working. Each of those tabs
										// is cleared by its own onExit handler. A closed tab still mid-turn
										// (orphanedThinkingTabs) counts too: a held item can be waiting on
										// one, and settling the agent idle would end the Auto Run queue wait
										// below while that turn and its follow-up are still pending.
										const anyTabStillBusy = getBusyTabs(s, { includeOrphans: true }).length > 0;

										return {
											...s,
											state: anyTabStillBusy ? ('busy' as SessionState) : ('idle' as SessionState),
											busySource: anyTabStillBusy ? s.busySource : undefined,
											thinkingStartTime: anyTabStillBusy ? s.thinkingStartTime : undefined,
											pendingAICommandForSynopsis: undefined,
										};
									})
								);

								// Process queued item AFTER state update
								if (queuedItemToProcess && processQueuedItemRef.current) {
									setTimeout(() => {
										// `processQueuedItem` rejects on a dispatch failure after putting
										// the prompt back in the queue; unowned, that rejection surfaced
										// as an unhandled crash report instead of a logged failure.
										processQueuedItemRef
											.current?.(queuedItemToProcess.sessionId, queuedItemToProcess.item)
											.catch((err) => {
												logger.error(
													'[useAgentExecution] Queued dispatch after batch task failed, item returned to queue',
													undefined,
													err
												);
											});
									}, 0);
								}

								// For batch processing (Auto Run): if there are queued items from manual writes,
								// wait for the queue to drain before resolving. This ensures batch tasks don't
								// race with queued manual writes. Worktree mode can skip this since it operates
								// in a separate directory with no file conflicts.
								// Note: cwdOverride is set when worktree is enabled
								if (hasQueuedItems && !cwdOverride) {
									// Wait for queue to drain by polling session state
									// The queue is processed sequentially, so we wait until session becomes idle
									const waitForQueueDrain = () => {
										if (settled) return;
										const checkSession = sessionsRef.current.find((s) => s.id === sessionId);
										if (
											!checkSession ||
											checkSession.state === 'idle' ||
											!hasRunnableQueueItem(checkSession.executionQueue)
										) {
											// Queue drained (or only held items left) or session idle - safe to continue batch
											resolveOnce({
												success: didExitCleanly,
												response: responseText,
												agentSessionId,
												usageStats: taskUsageStats,
												contextUsage: taskContextUsage,
												error: exitError,
												errorKind: exitErrorKind,
											});
										} else {
											// Queue still processing - check again
											setTimeout(waitForQueueDrain, 100);
										}
									};
									// Start polling after a short delay to let state update propagate
									setTimeout(waitForQueueDrain, 50);
								} else {
									// No queued items or worktree mode - resolve immediately
									resolveOnce({
										success: didExitCleanly,
										response: responseText,
										agentSessionId,
										usageStats: taskUsageStats,
										contextUsage: taskContextUsage,
										error: exitError,
										errorKind: exitErrorKind,
									});
								}
							}
						})
					);

					// Watchdog for hung Auto Run batch tasks. Two independent triggers,
					// each with a 0 = "unlimited" sentinel that disables it:
					//   1. Inactivity: force-kill after a stretch with NO agent event
					//      (output, tool execution, thinking, usage, session id). Catches
					//      a truly silent/hung agent.
					//   2. Max duration: force-kill once total wall-clock runtime exceeds a
					//      cap, regardless of output. Catches a stuck-but-chatty agent that
					//      keeps emitting (resetting lastOutputAt) yet never finishes the
					//      task, which would otherwise defeat the inactivity watchdog and
					//      hang the whole multi-document Auto Run loop forever, since the
					//      per-document loop only advances once processTask resolves.
					// Both resolve the task as a failure so the batch loop terminates this
					// document (see isWatchdogFailure handling in useBatchRunner).
					if (isBatchProcess) {
						const { autoRunInactivityTimeoutMin, autoRunMaxTaskDurationMin } =
							useSettingsStore.getState();
						const inactivityTimeoutMs =
							autoRunInactivityTimeoutMin > 0 ? autoRunInactivityTimeoutMin * 60 * 1000 : 0;
						const maxDurationMs =
							autoRunMaxTaskDurationMin > 0 ? autoRunMaxTaskDurationMin * 60 * 1000 : 0;

						if (inactivityTimeoutMs > 0 || maxDurationMs > 0) {
							inactivityTimer = setInterval(() => {
								if (settled) return;
								const now = Date.now();

								// Absolute wall-clock cap (activity-independent).
								if (maxDurationMs > 0 && now - queryStartTime > maxDurationMs) {
									window.maestro.process.kill(targetSessionId).catch(() => {});
									resolveOnce({
										success: false,
										error: `Agent task exceeded the maximum duration of ${autoRunMaxTaskDurationMin} minutes`,
										errorKind: 'watchdog-timeout',
										response: responseText,
										agentSessionId,
										usageStats: taskUsageStats,
									});
									return;
								}

								// A task waiting on its own `maestro-cli ask` is silent but not
								// stalled: the consult is the work. Count it as activity.
								if (
									isAgentAwaitingConsult(useCrossAgentInFlightStore.getState().requests, sessionId)
								) {
									lastOutputAt = now;
								}

								// Silence-based inactivity watchdog.
								if (inactivityTimeoutMs > 0 && now - lastOutputAt > inactivityTimeoutMs) {
									window.maestro.process.kill(targetSessionId).catch(() => {});
									resolveOnce({
										success: false,
										error: `Agent task stalled: no output for ${autoRunInactivityTimeoutMin} minutes`,
										errorKind: 'watchdog-stalled',
										response: responseText,
										agentSessionId,
										usageStats: taskUsageStats,
									});
								}
							}, BATCH_WATCHDOG_CHECK_MS);
						}
					}

					// Batch processing (Auto Run) should NOT use read-only mode - it needs to make changes
					spawnIssued = true;
					window.maestro.process
						.spawn({
							sessionId: targetSessionId,
							toolType: session.toolType,
							cwd: effectiveCwd,
							command: commandToUse,
							args: agent.args || [],
							prompt,
							appendSystemPrompt,
							readOnlyMode: false, // Auto Run needs to make changes, not plan
							// Auto Run runs unattended in --print mode, so it must have full
							// access - the same permission level as an interactive tab set to
							// "full". Without this, agents whose bypass is gated on full access
							// (e.g. Claude Code's --dangerously-skip-permissions in fullAccessArgs)
							// fall back to the default permission model, can't get tool approvals
							// non-interactively, and deadlock the run.
							permissionMode: 'full',
							// Per-session config overrides (if set)
							sessionCustomPath: session.customPath,
							sessionCustomArgs: session.customArgs,
							sessionAdditionalDirectories: session.additionalDirectories,
							sessionCustomEnvVars: session.customEnvVars,
							// A resolved override (document model hint, Auto Run model picker,
							// CLI --model) wins over the session's configured model. There is no
							// active tab in this path, so the override sits directly above
							// session.customModel and never touches the session itself - it dies
							// when the run ends.
							sessionCustomModel: options?.modelOverride ?? session.customModel,
							// Auto Run is session-level (no active tab), so the session's effort
							// is the source. Interactive spawns pass this too; omitting it here
							// dropped the user's configured reasoning effort in Auto Run, which for
							// Codex meant no reasoning summary was streamed (Thought Stream stayed
							// stuck on "Waiting for the agent to start thinking...") - see #1147.
							// It also made the same playbook run at a different effort depending on
							// whether it was launched from the app or maestro-cli, which passed it.
							sessionCustomEffort: options?.effortOverride ?? session.customEffort,
							sessionCyberAccessProgram: session.cyberAccessProgram,
							sessionCustomContextWindow: session.customContextWindow,
							// A tier that names a place (a local source for `low`, the provider
							// for `high`) launches there, through the model source path. Sent with
							// the model above: a source's model name means nothing to the
							// provider, so one without the other would fail the task.
							runOnOverride: options?.runOnOverride,
							// Forward the agent's Claude token source (TUI / Dynamic / API). The
							// spawn handler reads the persisted record first; this is the
							// fallback, same as the synopsis spawn below.
							...getClaudeTokenSourceFields(session),
							// Per-session SSH remote config (takes precedence over agent-level SSH config)
							sessionSshRemoteConfig: session.sessionSshRemoteConfig,
							// Origin of the turn. Auto Run is the one dispatcher that reaches
							// this path without a human in the loop; everything else here is a
							// slash command or another user action, so it stays 'user'.
							querySource: isBatchProcess ? 'auto' : 'user',
							...(isBatchProcess && options?.autoRunId ? { autoRunId: options.autoRunId } : {}),
							// The agent's TUI setting resolves server-side from the
							// `{sessionId}-batch-` process id. What main cannot know is the
							// idle budget: maestro-p's own 300s default would kill a silent
							// test run long before the Auto Run watchdog above, so hand it
							// that watchdog's budget (or a day when the watchdog is off).
							maestroPMaxWaitSeconds: isBatchProcess
								? autoRunMaestroPMaxWaitSeconds(useSettingsStore.getState())
								: undefined,
						})
						.catch((err: unknown) => {
							resolveOnce({
								success: false,
								error: err instanceof Error ? err.message : String(err),
								errorKind: 'spawn-failed',
							});
						});
				});
			} catch (error) {
				logger.error('Error spawning agent:', undefined, error);
				return { success: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
		[accumulateUsageStats, processQueuedItemRef, sessionsRef, setSessions]
	); // Uses sessionsRef for latest sessions

	/**
	 * Wrapper for slash commands that need to spawn an agent with just a prompt.
	 * Uses the active session's ID and working directory.
	 */
	const spawnAgentWithPrompt = useCallback(
		async (prompt: string): Promise<AgentSpawnResult> => {
			if (!activeSessionId) return { success: false };
			return spawnAgentForSession(activeSessionId, prompt, undefined, { isAutoRun: false });
		},
		[activeSessionId, spawnAgentForSession]
	);

	/**
	 * Spawn a background synopsis agent that resumes an old agent session.
	 * Used for generating summaries without affecting main session state.
	 *
	 * @param sessionId - The Maestro session ID (for logging/tracking)
	 * @param cwd - Working directory for the agent
	 * @param resumeAgentSessionId - The agent session ID to resume
	 * @param prompt - The prompt to send to the resumed session
	 * @param toolType - The agent type (defaults to claude-code for backwards compatibility)
	 */
	const spawnBackgroundSynopsis = useCallback(
		async (
			sessionId: string,
			cwd: string,
			resumeAgentSessionId: string,
			prompt: string,
			toolType: ToolType = 'claude-code',
			sessionConfig?: {
				customPath?: string;
				customArgs?: string;
				customEnvVars?: Record<string, string>;
				customModel?: string;
				customEffort?: string;
				cyberAccessProgram?: Session['cyberAccessProgram'];
				customContextWindow?: number;
				runOnOverride?: RunOnTarget;
				// Claude token-source selection. The synopsis spawns under a synthetic
				// sessionId, so the process:spawn handler can't resolve the token mode
				// from the persisted session - forward these fields explicitly instead.
				enableMaestroP?: boolean;
				maestroPMode?: 'interactive' | 'dynamic';
				maestroPPath?: string;
				sessionSshRemoteConfig?: {
					enabled: boolean;
					remoteId: string | null;
					workingDirOverride?: string;
				};
			},
			options?: BackgroundTurnOptions
		): Promise<AgentSpawnResult> => {
			const cancelGeneration = synopsisCancelGenerationRef.current.get(sessionId) ?? 0;
			try {
				const agent = await window.maestro.agents.get(toolType);
				if (!agent) {
					logger.error(`[spawnBackgroundSynopsis] Agent not found for toolType: ${toolType}`);
					return { success: false };
				}

				// Validate command before registering listeners to avoid leaked subscriptions
				const commandToUse = sessionConfig?.customPath || agent.path || agent.command;
				if (!commandToUse) {
					throw new Error(`${toolType} agent has no command configured`);
				}

				// Not routed through the Local Models `tab-summary` assignment on
				// purpose: the synopsis RESUMES the agent's own provider session,
				// which a local model cannot open, and it is what history and
				// hand-offs record as the turn's outcome. It stays on the agent.

				// For shared-thread providers (Codex, Antigravity), resolve the
				// effective model the same way the spawn handler does (tab > agent
				// config > provider default, without relying on stripped argBuilder),
				// so per-model effort refusals are checked against the model that
				// actually runs even when it comes from agent config or default.
				// Non-shared providers keep their existing tab-only input.
				let resolvedModel = sessionConfig?.customModel;
				if (resumeSharesThread(toolType)) {
					const agentConfigValues =
						(await window.maestro.agents.getConfig?.(toolType).catch(() => undefined)) ?? undefined;
					const configModel =
						typeof agentConfigValues?.model === 'string' ? agentConfigValues.model : '';
					const optionDefault = agent.configOptions?.find((opt) => opt.key === 'model')?.default;
					const defaultModel =
						configModel || (typeof optionDefault === 'string' ? optionDefault : '');
					resolvedModel =
						resolveModelEffort(sessionConfig, undefined, {
							defaultModel,
							defaultEffort: '',
						}).model || undefined;
					if (toolType === 'antigravity') {
						const effectiveCustomArgs =
							sessionConfig?.customArgs ??
							(typeof agentConfigValues?.customArgs === 'string'
								? agentConfigValues.customArgs
								: undefined);
						const flags = effectiveCustomArgs
							? readAntigravityModelEffortArgs(parseCustomArgs(effectiveCustomArgs))
							: {};
						resolvedModel = resolveAntigravitySelection(
							flags.model ?? resolvedModel,
							flags.effort ?? sessionConfig?.customEffort
						).model;
					}
				}
				if ((synopsisCancelGenerationRef.current.get(sessionId) ?? 0) !== cancelGeneration) {
					return { success: false };
				}
				const synopsisCurrent = {
					model: resolvedModel,
					effort: sessionConfig?.customEffort,
				};
				// Bottom of both ladders, except that the tab's model is kept when
				// the cheap one has a smaller context window: resuming replays the
				// whole transcript, which fit the tab's model and may not fit the
				// cheap one. The rule lives in `cheapResumeTurnSettings` so the CLI's
				// synopsis turn (`src/cli/services/synopsis.ts`) resolves the same way.
				const synopsisTurn = cheapResumeTurnSettings(toolType, synopsisCurrent);
				// The ladder's own effort, apart from the inherited fallback above:
				// only a value Maestro picked arms the effort-refusal retry below.
				const cheapEffort = cheapResumeLadderEffort(toolType, synopsisCurrent);

				// Use a unique target ID for background synopsis
				const targetSessionId = `${sessionId}-synopsis-${Date.now()}`;

				// Track this synopsis session for potential cancellation
				if (!activeSynopsisSessionsRef.current.has(sessionId)) {
					activeSynopsisSessionsRef.current.set(sessionId, new Set());
				}
				activeSynopsisSessionsRef.current.get(sessionId)!.add(targetSessionId);

				return new Promise((resolve) => {
					let agentSessionId: string | undefined;
					let responseText = '';
					let synopsisUsageStats: UsageStats | undefined;
					let lastSynopsisUsageEvent: UsageStats | undefined;
					// The provider's own reason, when it failed on stderr. A CLI that
					// refuses before it starts (Codex: "thread already has an active
					// writer") prints nothing to stdout, and the agent error is the only
					// place its words survive. The tab's error listener ignores synopsis
					// ids, so this is the one consumer.
					let synopsisAgentError: string | undefined;

					// Array to collect cleanup functions as listeners are registered
					const cleanupFns: (() => void)[] = [];

					const cleanup = () => {
						cleanupFns.forEach((fn) => fn());
						// Remove from tracking
						activeSynopsisSessionsRef.current.get(sessionId)?.delete(targetSessionId);
						settleEffortFallback(targetSessionId);
					};

					// The cheap effort is a value Maestro picked off a static ladder. If
					// the provider refuses it, the exit handler below runs the synopsis
					// once more; by then the refusal is noted and `cheapTurnSettings`
					// no longer hands the value out, so the retry inherits the tab's.
					// Grok's inherited session/provider effort is not a validated
					// different fallback, even when the first value was automatic.
					if (toolType !== 'grok' && cheapEffort !== undefined) {
						armEffortFallback(targetSessionId);
					}

					cleanupFns.push(
						window.maestro.process.onData((sid: string, data: string) => {
							if (sid === targetSessionId) {
								responseText += data;
							}
						})
					);

					cleanupFns.push(
						window.maestro.process.onSessionId((sid: string, capturedId: string) => {
							if (sid === targetSessionId) {
								agentSessionId = capturedId;
							}
						})
					);

					cleanupFns.push(
						window.maestro.process.onAgentError((sid: string, error) => {
							if (sid === targetSessionId && error?.message) {
								synopsisAgentError = error.message;
							}
						})
					);

					// Capture usage stats for this synopsis request
					cleanupFns.push(
						window.maestro.process.onUsage((sid: string, usageStats) => {
							if (sid === targetSessionId) {
								// Accumulate usage stats (there may be multiple events)
								synopsisUsageStats = accumulateUsageStats(synopsisUsageStats, usageStats);
								// Keep the last event for context estimation
								lastSynopsisUsageEvent = usageStats;
							}
						})
					);

					cleanupFns.push(
						window.maestro.process.onExit((sid: string, code: number | null | undefined) => {
							if (sid === targetSessionId) {
								const effortRejection = settleEffortFallback(targetSessionId);
								cleanup();
								// Retry only when re-resolving really drops the refused value;
								// otherwise the second attempt would send it again and loop.
								const retry = spawnBackgroundSynopsisRef.current;
								if (
									effortRejection &&
									retry &&
									cheapResumeLadderEffort(toolType, synopsisCurrent) !== cheapEffort
								) {
									logger.warn(
										'[spawnBackgroundSynopsis] Effort rejected by the provider; retrying at the agent default',
										undefined,
										{ sessionId, effort: cheapEffort, ...effortRejection }
									);
									void retry(
										sessionId,
										cwd,
										resumeAgentSessionId,
										prompt,
										toolType,
										sessionConfig,
										options
									).then(resolve);
									return;
								}
								const ctx = lastSynopsisUsageEvent
									? (estimateContextUsage(lastSynopsisUsageEvent, toolType) ?? undefined)
									: undefined;
								// A failed synopsis still writes to stdout: the provider
								// prints its error ("Prompt is too long") and exits. Reported
								// as a success, that text is parsed as a summary and lands in
								// History as the record of the turn, AND stamps
								// lastSynopsisTime - so the next synopsis skips everything the
								// agent did before the failure. Report the failure instead and
								// let the caller write nothing.
								// A turn that prints nothing by design (a `/compact`) is judged
								// by its exit code; text it does print is still checked.
								const emptyByDesign =
									options?.allowEmptyResponse === true && !stripAnsiCodes(responseText).trim();
								const failed =
									(typeof code === 'number' && code !== 0) ||
									(!emptyByDesign && isFailedSynopsisResponse(responseText, toolType));
								resolve({
									success: !failed,
									response: responseText,
									agentSessionId,
									usageStats: synopsisUsageStats,
									contextUsage: ctx,
									...(failed
										? {
												error:
													stripAnsiCodes(responseText).trim() ||
													synopsisAgentError ||
													`exit code ${code}`,
												errorKind: 'process-exit' as const,
											}
										: {}),
								});
							}
						})
					);

					// Spawn with session resume - the IPC handler will use the agent's resumeArgs builder
					// If no sessionConfig or no sessionSshRemoteConfig, try to get it from the main session (by sessionId)
					let effectiveSessionSshRemoteConfig = sessionConfig?.sessionSshRemoteConfig;
					if (!effectiveSessionSshRemoteConfig) {
						// Try to find the main session and use its SSH config
						const mainSession = sessionsRef.current.find((s) => s.id === sessionId);
						if (mainSession && mainSession.sessionSshRemoteConfig) {
							effectiveSessionSshRemoteConfig = mainSession.sessionSshRemoteConfig;
						}
					}
					window.maestro.process
						.spawn({
							sessionId: targetSessionId,
							toolType,
							cwd,
							command: commandToUse,
							// Strip permission-bypass flags (e.g. --dangerously-skip-permissions). A
							// background synopsis only reads the resumed conversation and emits a text
							// summary - it must never acquire the agent's workspace lock. Left unfiltered
							// it holds that lock for its full duration and blocks the NEXT queued send
							// from spawning until it finishes, stalling background queue processing for
							// as long as the synopsis runs. Mirrors tab-naming, which filters for the
							// same reason.
							args: filterYoloArgs(agent.args || [], agent),
							prompt,
							agentSessionId: resumeAgentSessionId, // This triggers the agent's resume mechanism
							// Per-session config overrides (if set)
							sessionCustomPath: sessionConfig?.customPath,
							sessionCustomArgs: sessionConfig?.customArgs,
							sessionCustomEnvVars: sessionConfig?.customEnvVars,
							// A synopsis summarizes a conversation that already happened. It is
							// pinned to the bottom of both ladders rather than inheriting the
							// tab's model, because running a few sentences of prose on the model
							// that just did the engineering is pure waste - one premium turn per
							// completed turn, forever. Falls back to the tab's own model where
							// the provider has no tier mapping, or where the cheap model's
							// context window is smaller than the tab's (see synopsisTurn).
							//
							// Safe only because the synopsis is a LEAF: every caller discards the
							// agentSessionId it returns rather than adopting it, so the cheap
							// model cannot follow the conversation into the next real turn. A
							// future caller that adopts that id must revisit this.
							//
							// `keepTurnSettings` opts out: a compaction is not a leaf, its
							// summary becomes the conversation every later turn reads.
							sessionCustomModel: options?.keepTurnSettings
								? sessionConfig?.customModel
								: synopsisTurn.model,
							sessionCustomEffort: options?.keepTurnSettings
								? sessionConfig?.customEffort
								: synopsisTurn.effort,
							// Goes with the kept model: without it Codex can refuse the pair.
							...(options?.keepTurnSettings && {
								sessionCyberAccessProgram: sessionConfig?.cyberAccessProgram,
							}),
							sessionCustomContextWindow: sessionConfig?.customContextWindow,
							runOnOverride: sessionConfig?.runOnOverride,
							// Forward the agent's Claude token source. The synopsis runs under a
							// synthetic sessionId, so the process:spawn handler can't hydrate the
							// token mode from the persisted session - it falls back to these.
							// Shared extractor guarantees the SAME complete triple - no
							// partial/drifting forward possible.
							...getClaudeTokenSourceFields(sessionConfig),
							// Always use effective SSH remote config if available
							sessionSshRemoteConfig: effectiveSessionSshRemoteConfig,
						})
						.catch(() => {
							cleanup();
							resolve({ success: false });
						});
				});
			} catch (error) {
				logger.error('Error spawning background synopsis:', undefined, error);
				return { success: false };
			}
		},
		[accumulateUsageStats, sessionsRef]
	);

	/**
	 * Cancel all pending synopsis processes for a given maestro session ID.
	 * Called when user clicks Stop to prevent synopsis from running after interruption.
	 */
	const cancelPendingSynopsis = useCallback(async (maestroSessionId: string): Promise<void> => {
		synopsisCancelGenerationRef.current.set(
			maestroSessionId,
			(synopsisCancelGenerationRef.current.get(maestroSessionId) ?? 0) + 1
		);
		const synopsisSessions = activeSynopsisSessionsRef.current.get(maestroSessionId);
		if (!synopsisSessions || synopsisSessions.size === 0) {
			return;
		}

		logger.info('[cancelPendingSynopsis] Cancelling synopsis sessions for', undefined, [
			maestroSessionId,
			{
				count: synopsisSessions.size,
				sessionIds: Array.from(synopsisSessions),
			},
		]);

		// Kill all active synopsis processes for this session
		const killPromises = Array.from(synopsisSessions).map(async (synopsisSessionId) => {
			try {
				await window.maestro.process.kill(synopsisSessionId);
				logger.info(
					'[cancelPendingSynopsis] Killed synopsis session:',
					undefined,
					synopsisSessionId
				);
			} catch (error) {
				// Process may have already exited
				logger.warn('[cancelPendingSynopsis] Failed to kill synopsis session:', undefined, [
					synopsisSessionId,
					error,
				]);
			}
		});

		await Promise.all(killPromises);

		// Clear the tracking set
		activeSynopsisSessionsRef.current.delete(maestroSessionId);
	}, []);

	/**
	 * Show flash notification (bottom-right, auto-dismisses after 2 seconds).
	 */
	const showFlashNotification = useCallback(
		(message: string) => {
			setFlashNotification(message);
			setTimeout(() => setFlashNotification(null), 2000);
		},
		[setFlashNotification]
	);

	/**
	 * Show success flash notification (center screen, auto-dismisses after 2 seconds).
	 */
	const showSuccessFlash = useCallback(
		(message: string) => {
			setSuccessFlashNotification(message);
			setTimeout(() => setSuccessFlashNotification(null), 2000);
		},
		[setSuccessFlashNotification]
	);

	// Update refs for functions that need to be accessed from other callbacks
	spawnBackgroundSynopsisRef.current = spawnBackgroundSynopsis;
	spawnAgentForSessionRef.current = spawnAgentForSession;
	spawnAgentWithPromptRef.current = spawnAgentWithPrompt;

	return {
		spawnAgentForSession,
		spawnAgentWithPrompt,
		spawnBackgroundSynopsis,
		spawnBackgroundSynopsisRef,
		spawnAgentWithPromptRef,
		showFlashNotification,
		showSuccessFlash,
		cancelPendingSynopsis,
	};
}
