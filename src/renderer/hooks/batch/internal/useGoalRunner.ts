import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import type { BatchRunState, BatchRunConfig, Session, UsageStats, Group } from '../../../types';
import type { SpawnAgentRunOverrides } from '../../agent/useAgentExecution';
import type {
	GoalIterationRecord,
	GoalExitReason,
	GoalRunConfig,
} from '../../../../shared/goalDriven/types';
import { isLimitError, type AgentError } from '../../../../shared/types';
import { parseGoalMarkers, stripMaestroMarkers } from '../../../../shared/goalDriven/goalMarkers';
import {
	evaluateGoalExit,
	goalSafetyCapDecision,
	isSuccessfulGoalExit,
	resolveGoalIterationProgress,
	summarizeGoalLoops,
} from '../../../../shared/goalDriven/goalExitEvaluator';
import {
	describeGoalPersistence,
	formatGoalPersistenceBrief,
	resolveGoalPersistence,
} from '../../../../shared/goalDriven/goalPersistence';
import { formatGoalRunDocumentPath } from '../../../../shared/goalDriven/goalRunLabel';
import {
	GOAL_SYNOPSIS_REQUEST_PROMPT,
	formatPredecessorHandoff,
	sanitizeHandoffBlurb,
} from '../../../../shared/goalDriven/goalHandoff';
import {
	capUnverifiedProgress,
	formatGoalVerification,
	goalClaimNeedsCheck,
	goalVerifyCommand,
	goalVerifyHistoryEntry,
	goalVerifyHistoryLines,
	withGoalVerificationPlaceholder,
} from '../../../../shared/goalDriven/goalVerification';
import { goalRunVerifyKey, runVerifyCommand } from '../../../services/goalVerify';
import { hasCapabilityCached } from '../../agent/useAgentCapabilities';
import {
	formatElapsedTime,
	truncateAtWordBoundary,
	truncateCommand,
} from '../../../../shared/formatters';
import { createAutoRunProgrammeLedger } from '../../../../shared/autoRunProgramme';
import { generateId } from '../../../utils/ids';
import {
	substituteTemplateVariables,
	type TemplateContext,
} from '../../../utils/templateVariables';
import { prependNewSessionMessage } from '../../../../shared/newSessionMessage';
import { gitService } from '../../../services/git';
import { logger } from '../../../utils/logger';
import { notifyToast } from '../../../stores/notificationStore';
import { useSessionStore, selectSessionById } from '../../../stores/sessionStore';
import { takeAutoRunEndedOnAgentError, useBatchStore } from '../../../stores/batchStore';
import { clearAutoResume, useAutoRunResumeStore } from '../../../stores/autoRunResumeStore';
import { resolveAutoResumePolicy } from '../../../../shared/autorunAutoResume';
import {
	noteAutoRunStatsId,
	trackAutoRunLaunch,
	untrackAutoRunLaunch,
} from '../../../services/autoRunRestartResume';
import { useSettingsStore } from '../../../stores/settingsStore';
import { extractGoalSynopsis } from '../../../../shared/maestro-lib/autorun/synopsis';
import { formatGoalStartDetails } from '../../../../shared/maestro-lib/autorun/history-entries';
import { recordingAutoRunTurns } from '../../../services/autoRunTurn';
import type { BatchAction } from '../batchReducer';
import type { ErrorResolutionAction, ErrorResolutionEntry } from './useBatchControlActions';
import { guardAutoRun, type AutoRunGuardDeps, type AutoRunLaunch } from './guardedAutoRun';
import { claimFlushState, type AutoRunFlushStateRefs } from './batchFlushState';
import { getClientInstanceId } from '../../../utils/clientInstance';
import type { BatchCompleteInfo, NewAutoRunHistoryEntry } from '../useBatchProcessor';
import type { AutoRunSpawnAgentFn } from '../useDocumentProcessor';
import { AUTO_RUN_TURN_ABORTED, untilAutoRunTurnAborted } from './autoRunTurnAbort';
import {
	awaitDelegationsBeforeTurn,
	beginAutoRunDelegations,
	countPendingAutoRunDelegations,
	endAutoRunDelegations,
	pendingDelegationsUpdater,
	settleDelegationsAtRunEnd,
	type WaitForDelegationsOptions,
} from '../../../services/autoRunDelegations';
import {
	formatDelegationHistory,
	formatDelegationResultsBlock,
	type AutoRunDelegation,
} from '../../../../shared/autoRunDelegation';
import {
	formatSteeringNotesBlock,
	joinAutoRunPromptBlocks,
	type AutoRunSteeringNote,
} from '../../../../shared/autorunSteering';
import { reportedInputTokens } from '../../../../shared/modelUsage';
import {
	clearPendingSteeringNotes,
	clearSteeringNotes,
	recordSteeringResponse,
	takeSteeringNotesForDispatch,
} from '../../../services/autoRunSteering';
import type { UseTimeTrackingReturn } from '../useTimeTracking';
import { getSessionSshRemoteId } from '../../../utils/sessionHelpers';

type UpdateBatchStateFn = (
	sessionId: string,
	updater: (prev: Record<string, BatchRunState>) => Record<string, BatchRunState>,
	immediate?: boolean
) => void;

/** The one Auto Run spawn signature, shared with the document runner. */
type SpawnAgentFn = AutoRunSpawnAgentFn;

/**
 * Resume an existing provider session and run a prompt against it (used to ask a
 * finished iteration for a handoff note). Matches `spawnBackgroundSynopsis` from
 * `useAgentExecution` - the same primitive the document runner uses for its
 * exit-synopsis - so SSH and per-session config are honored on the resume.
 */
type SpawnBackgroundSynopsisFn = (
	sessionId: string,
	cwd: string,
	resumeAgentSessionId: string,
	prompt: string,
	toolType?: Session['toolType'],
	sessionConfig?: {
		customPath?: string;
		customArgs?: string;
		customEnvVars?: Record<string, string>;
		customModel?: string;
		customEffort?: string;
		customContextWindow?: number;
		enableMaestroP?: boolean;
		maestroPMode?: 'interactive' | 'dynamic';
		maestroPPath?: string;
		sessionSshRemoteConfig?: {
			enabled: boolean;
			remoteId: string | null;
			workingDirOverride?: string;
		};
	}
) => Promise<{
	success: boolean;
	response?: string;
	agentSessionId?: string;
	usageStats?: UsageStats;
	contextUsage?: number;
}>;

export interface UseGoalRunnerDeps {
	// Refs (shared with useBatchRunner so lifecycle behavior stays consistent)
	getSessions: () => Session[];
	audioFeedbackEnabledRef: MutableRefObject<boolean | undefined>;
	audioFeedbackCommandRef: MutableRefObject<string | undefined>;
	autoRunFlushStateRefs: AutoRunFlushStateRefs;
	stopRequestedRefs: MutableRefObject<Record<string, boolean>>;
	isMountedRef: MutableRefObject<boolean>;
	// Shared error-resolution registry (same instance the spec-driven runner and
	// the UI controls use). A limit pause awaits the promise here; `resumeAfterError`
	// (or the Phase 3 coordinator) resolves it to unblock the loop.
	errorResolutionRefs: MutableRefObject<Record<string, ErrorResolutionEntry>>;
	/** The error the last resume cleared (see `resumeAfterError`). */
	resumedErrorRefs: MutableRefObject<Record<string, AgentError>>;
	updateBatchStateAndBroadcastRef: MutableRefObject<UpdateBatchStateFn | null>;
	// Hook outputs
	broadcastAutoRunState: (sessionId: string, state: BatchRunState | null) => void;
	flushDebouncedUpdate: (sessionId: string) => void;
	dispatch: (action: BatchAction) => void;
	timeTracking: UseTimeTrackingReturn;
	// Coordinator props
	groups: Group[];
	onSpawnAgent: SpawnAgentFn;
	/**
	 * Resume a finished iteration's session to capture a handoff note for the next
	 * (fresh-context) iteration. Same primitive the document runner uses for its
	 * exit synopsis; SSH + agent-config overrides are honored on the resume.
	 */
	spawnBackgroundSynopsis: SpawnBackgroundSynopsisFn;
	onAddHistoryEntry: (entry: NewAutoRunHistoryEntry) => void | Promise<void>;
	onComplete?: (info: BatchCompleteInfo) => void;
	onProcessQueueAfterCompletion?: (sessionId: string) => void;
	endFailedRun: AutoRunGuardDeps['endFailedRun'];
}

export interface UseGoalRunnerReturn {
	startGoalRun: (sessionId: string, config: BatchRunConfig, folderPath: string) => Promise<void>;
}

/**
 * Human-readable label for the History final-summary entry.
 */
function exitReasonLabel(reason: GoalExitReason): string {
	switch (reason) {
		case 'completed':
			return 'Goal completed';
		case 'deadlock':
			return 'Goal run hit a deadlock';
		case 'max-iterations':
			return 'Goal run reached its iteration limit';
		case 'stalled':
			return 'Goal run stalled';
		case 'persisted':
			return 'Goal run persisted for its full window';
		case 'verification-failed':
			return 'Goal run failed verification';
		case 'stopped-by-user':
			return 'Goal run stopped by user';
	}
}

/**
 * The Goal-Driven Auto Run orchestrator. Mirrors the lifecycle scaffolding of
 * `useBatchRunner` (time tracking, power-save inhibit, stats hooks, history
 * entries, web broadcast, the flush-state kill guard) but drives a goal loop
 * instead of a document/task loop.
 *
 * Each iteration spawns the agent via the injected `onSpawnAgent` (which already
 * honors SSH and agent-config overrides - do NOT bypass it), parses the agent's
 * self-reported `<!-- maestro:... -->` markers, feeds the running history into the
 * pure `evaluateGoalExit` decision function, and stops on
 * completion / deadlock / max-iterations / stall / user-stop. With a verify
 * command, a completion claim is checked before it counts (see
 * `src/shared/goalDriven/goalVerification.ts`).
 */
export function useGoalRunner({
	getSessions,
	audioFeedbackEnabledRef,
	audioFeedbackCommandRef,
	autoRunFlushStateRefs,
	stopRequestedRefs,
	isMountedRef,
	errorResolutionRefs,
	resumedErrorRefs,
	updateBatchStateAndBroadcastRef,
	broadcastAutoRunState,
	flushDebouncedUpdate,
	dispatch,
	timeTracking,
	groups,
	onSpawnAgent,
	spawnBackgroundSynopsis,
	onAddHistoryEntry,
	onComplete,
	onProcessQueueAfterCompletion,
	endFailedRun,
}: UseGoalRunnerDeps): UseGoalRunnerReturn {
	const runGoal = useCallback(
		async (
			sessionId: string,
			config: BatchRunConfig,
			folderPath: string,
			launch: AutoRunLaunch
		) => {
			// Global Auto Run kill switch - same gate as the document runner.
			if (useSettingsStore.getState().autoRunDisabled) {
				window.maestro.logger.log(
					'warn',
					'Auto Run is disabled via autoRunDisabled setting',
					'GoalRunner',
					{ sessionId }
				);
				notifyToast({
					type: 'warning',
					title: 'Auto Run Disabled',
					message: 'Auto Run is disabled. Enable it in Settings to use this feature.',
				});
				return;
			}

			// Run-scoped model/effort override, built only when the run picked one so
			// default runs pass no spawn options at all. An absent override means the
			// spawn uses the session's configured model, then the agent default.
			// Nothing here is written back to the session.
			const runOverrides: SpawnAgentRunOverrides | undefined =
				config.model || config.effort || config.runOn
					? {
							...(config.model && { modelOverride: config.model }),
							...(config.effort && { effortOverride: config.effort }),
							...(config.runOn && { runOnOverride: config.runOn }),
						}
					: undefined;

			// Persistence fixes its deadline here, once: the run config the start claim and
			// the restart tracker record carries it, so a resumed run keeps the same window.
			const goalConfig: GoalRunConfig | undefined =
				config.goalConfig && resolveGoalPersistence(config.goalConfig, Date.now());
			const runConfig: BatchRunConfig =
				goalConfig === config.goalConfig ? config : { ...config, goalConfig };
			if (!goalConfig) {
				// The router only delegates here when goalConfig is present; guard anyway.
				window.maestro.logger.log('error', 'startGoalRun called without goalConfig', 'GoalRunner', {
					sessionId,
				});
				return;
			}

			// Normalize and validate the optional Crew draft prompt BEFORE claiming/publishing
			// run state or requesting the power hold. Malformed persisted configs (e.g. non-string
			// `prompt`) are treated as absent so the loop never throws after claiming resources.
			const rawConfigPrompt: unknown = config.prompt;
			const trimmedConfigPrompt = typeof rawConfigPrompt === 'string' ? rawConfigPrompt.trim() : '';
			const crewDraftBlock = trimmedConfigPrompt.startsWith('[CREW-DRAFT ')
				? trimmedConfigPrompt
				: '';

			// Prefer getSessions(), then the store for just-created sessions.
			const session =
				getSessions().find((s) => s.id === sessionId) ||
				selectSessionById(sessionId)(useSessionStore.getState());
			if (!session) {
				window.maestro.logger.log('error', 'Session not found for goal run', 'GoalRunner', {
					sessionId,
					availableSessionIds: getSessions().map((s) => s.id),
				});
				return;
			}

			const sessionName = session.name || session.cwd.split('/').pop() || 'Unknown';
			const goalStartTime = Date.now();
			// A goal run resumed after an app quit continues its clock from the active
			// time it already spent; the downtime itself is never counted.
			const carriedElapsedMs = Math.max(0, config.carryOver?.elapsedMs ?? 0);

			// Load the goal-driven system prompt template up front. Failing here means
			// we cannot build a meaningful per-iteration prompt, so bail before any
			// lifecycle state is created.
			let goalPromptTemplate: string;
			try {
				const promptResult = await window.maestro.prompts.get('autorun-goal');
				if (!promptResult.success) {
					throw new Error(promptResult.error || 'unknown error');
				}
				goalPromptTemplate = withGoalVerificationPlaceholder(
					promptResult.content ?? '',
					goalConfig
				);
			} catch (err) {
				window.maestro.logger.log('error', 'Failed to load autorun-goal prompt', 'GoalRunner', {
					sessionId,
					error: String(err),
				});
				notifyToast({
					type: 'error',
					title: 'Goal Run Failed',
					message: 'Could not load the Goal-Driven Auto Run prompt.',
					project: sessionName,
					sessionId,
				});
				return;
			}

			// Initialize visibility-based time tracking and reset the stop flag.
			timeTracking.startTracking(sessionId, carriedElapsedMs);
			stopRequestedRefs.current[sessionId] = false;
			// Nothing an earlier run left behind decides how this one ended.
			takeAutoRunEndedOnAgentError(sessionId);

			// Goal mode has no worktree - the agent runs in its own cwd. SSH remains
			// honored inside onSpawnAgent regardless of the cwd override.
			const effectiveCwd = session.cwd;

			// Git branch for the {{GIT_BRANCH}} template variable (best-effort).
			let gitBranch: string | undefined;
			if (session.isGitRepo) {
				try {
					const status = await gitService.getStatus(effectiveCwd);
					gitBranch = status.branch;
				} catch {
					// Ignore git errors - branch stays empty.
				}
			}

			const sessionGroup = session.groupId ? groups.find((g) => g.id === session.groupId) : null;
			const groupName = sessionGroup?.name;

			// Claim in main immediately before publishing run state so a document
			// run and a goal run racing in different clients cannot both start.
			let claimedStart = false;
			try {
				// The owner record is what lets this tab pick the run back up if the
				// page reloads mid-run (#1470).
				claimedStart = await window.maestro.web.claimAutoRunStart(sessionId, {
					instanceId: getClientInstanceId(),
					config: runConfig,
					folderPath,
				});
			} catch (error) {
				window.maestro.logger.log('error', 'Failed to claim Auto Run start', 'GoalRunner', {
					sessionId,
					error: String(error),
				});
			}
			if (!claimedStart) {
				timeTracking.stopTracking(sessionId);
				notifyToast({
					type: 'warning',
					title: 'Auto Run Already Active',
					message: 'Another Maestro window already started Auto Run for this agent.',
					project: session.name,
					sessionId,
				});
				return;
			}

			let startPublished = false;
			try {
				// Report the launch so an update restart can save this run's place.
				trackAutoRunLaunch(sessionId, runConfig, folderPath);

				// A steering note belongs to the run it was typed during. Anything left
				// over from a previous run must not open this run's first iteration.
				clearSteeringNotes(sessionId);
				clearAutoResume(sessionId);

				// Goal mode expresses progress as a percent, so we model it as 100 "tasks".
				// Empty documents/lockedDocuments arrays mark this as a document-less run.
				dispatch({
					type: 'START_BATCH',
					sessionId,
					payload: {
						documents: [],
						lockedDocuments: [],
						totalTasksAcrossAllDocs: 100,
						completedTasksAcrossAllDocs: 0,
						loopEnabled: false,
						maxLoops: goalConfig.maxIterations,
						folderPath,
						worktreeActive: false,
						worktreePath: undefined,
						worktreeBranch: undefined,
						customPrompt: undefined,
						startTime: goalStartTime - carriedElapsedMs,
						cumulativeTaskTimeMs: 0,
						accumulatedElapsedMs: carriedElapsedMs,
						lastActiveTimestamp: goalStartTime,
						autoResumePolicy: resolveAutoResumePolicy(runConfig),
						goalText: goalConfig.goal,
						goalExitCriteria: goalConfig.exitCriteria,
					},
				});

				// Flag goal mode + seed progress. immediate=true so the desktop store and
				// web clients reflect the running goal state without waiting on the debounce.
				updateBatchStateAndBroadcastRef.current!(
					sessionId,
					(prev) => ({
						...prev,
						[sessionId]: {
							...prev[sessionId],
							goalMode: true,
							goalProgress: 0,
							goalIteration: 0,
							goalLoops: summarizeGoalLoops([], goalConfig, 0),
							goalRationale: undefined,
							goalExitReason: undefined,
						},
					}),
					true
				);
				startPublished = true;
				launch.published = true;
			} finally {
				if (!startPublished) {
					try {
						await window.maestro.web.releaseAutoRunStartClaim(sessionId);
					} catch (error) {
						window.maestro.logger.log(
							'error',
							'Failed to release Auto Run start claim',
							'GoalRunner',
							{ sessionId, error: String(error) }
						);
					}
					timeTracking.stopTracking(sessionId);
					untrackAutoRunLaunch(sessionId);
				}
			}

			window.maestro.logger.autorun('Goal-Driven Auto Run started', session.name, {
				goal: goalConfig.goal,
				maxIterations: goalConfig.maxIterations ?? 'unlimited',
				persistence: describeGoalPersistence(goalConfig) ?? 'off',
			});

			// Keep the toast compact: goals / exit criteria can be many paragraphs,
			// and the toast message has no line clamp, so the raw text would run
			// off-screen. Show a short preview of each (newlines collapsed, capped) -
			// the full prompts live in the start History entry written below.
			const goalPreview = truncateCommand(goalConfig.goal, 140);
			const exitPreview = goalConfig.exitCriteria.trim()
				? truncateCommand(goalConfig.exitCriteria, 140)
				: '';
			notifyToast({
				type: 'info',
				title: 'Goal-Driven Auto Run Started',
				message: exitPreview ? `Goal: ${goalPreview} · Exit: ${exitPreview}` : goalPreview,
				project: session.name,
				sessionId,
			});

			// Immediate "run started" marker in History: stamps the start time and
			// records the two driving prompts (goal + exit criteria) up front, so the
			// run's inputs are captured even if it's killed before the first iteration
			// finishes. No success flag - this is a start marker, not a pass/fail.
			void onAddHistoryEntry({
				type: 'AUTO',
				timestamp: goalStartTime,
				summary: 'Goal-Driven Auto Run started',
				fullResponse: formatGoalStartDetails(goalConfig, goalStartTime),
				projectPath: effectiveCwd,
				sessionId,
			});

			// State machine: INITIALIZING -> RUNNING.
			dispatch({ type: 'SET_RUNNING', sessionId });
			const spawnTurn = recordingAutoRunTurns(onSpawnAgent, (sid, updater) =>
				updateBatchStateAndBroadcastRef.current!(sid, updater)
			);

			// Prevent system sleep while the goal run is active.
			window.maestro.power.addReason(`autorun:${sessionId}`);

			// Cumulative tracking (mutated by the loop; read by the flush state getters).
			const agentSessionIds: string[] = [];
			let totalInputTokens = 0;
			let totalOutputTokens = 0;
			let totalCost = 0;
			let finalProgress = 0;
			let iteration = 0;
			// Handoff note carried from the previous iteration's session into the next
			// (fresh-context) iteration's prompt. Empty for the first iteration.
			let predecessorBlurb = '';

			// Start stats tracking. Record the goal as the document path behind a
			// `Goal: ` prefix (trimmed to a readable length) so the run is
			// recognizable - and distinguishable from document runs - in the Usage
			// Dashboard; progress maps onto the 0-100 task scale.
			// A run resumed after an app quit keeps recording into the row it started
			// before the quit, so the dashboard shows one run rather than two.
			let statsAutoRunId: string | null = config.carryOver?.statsAutoRunId ?? null;
			try {
				statsAutoRunId ??= await window.maestro.stats.startAutoRun({
					sessionId,
					agentType: session.toolType,
					documentPath: formatGoalRunDocumentPath(goalConfig.goal),
					startTime: goalStartTime,
					tasksTotal: 100,
					projectPath: session.cwd,
					kind: 'goal-driven',
				});
			} catch (statsError) {
				logger.warn('[GoalRunner] Failed to start stats tracking:', undefined, statsError);
			}
			noteAutoRunStatsId(sessionId, statsAutoRunId);

			// One act per pass for the run's printed programme, titled by the goal.
			const programmeLedger = createAutoRunProgrammeLedger({
				kind: 'goal-driven',
				title: truncateAtWordBoundary(goalConfig.goal.trim(), 120),
				agentType: session.toolType,
				agentName: session.name,
			});

			// Register for emergency stats/history flush on force-kill. Getters read the
			// live cumulative counters above so killBatchRun records accurate numbers.
			autoRunFlushStateRefs.current[sessionId] = {
				statsAutoRunId,
				sessionName,
				projectPath: session.cwd,
				carriedElapsedMs,
				getCompletedTasks: () => finalProgress,
				getTotalTasks: () => 100,
				getInputTokens: () => totalInputTokens,
				getOutputTokens: () => totalOutputTokens,
				getTotalCost: () => totalCost,
				getDocumentsProcessed: () => 0,
				getProgramme: () => programmeLedger.toRecord(),
				kind: 'goal-driven',
			};

			// A manager-style goal hands work out with `maestro-cli dispatch`. No
			// iteration starts while some of it is still running, and the next one
			// gets what came back (services/autoRunDelegations).
			const delegationRunId = beginAutoRunDelegations();
			const delegationWait: WaitForDelegationsOptions = {
				isStopRequested: () => stopRequestedRefs.current[sessionId] === true,
				onPendingChange: (pending) =>
					updateBatchStateAndBroadcastRef.current!(
						sessionId,
						pendingDelegationsUpdater(sessionId, pending),
						true
					),
			};

			// Results handed to an iteration that a limit pause then retries: the
			// retry is the same iteration, so it gets them again.
			let retryDelegationResults: AutoRunDelegation[] = [];
			// The same for steering notes: a retried iteration still owes them a reply.
			let retrySteeringNotes: AutoRunSteeringNote[] = [];

			const history: GoalIterationRecord[] = [];
			let exitReason: GoalExitReason = 'stopped-by-user';
			let exitDetail = 'Stopped by user.';
			// Set when the run is ended from a pause on a limit error. Cue's
			// `autorun.completed` reports such a run as `failed`, not `stopped`.
			let endedOnAgentError = false;

			// Main goal loop. A finite maxIterations is enforced by the evaluator; an
			// infinite (null) run relies on completion/deadlock/stall to stop, with the
			// hard cap below as a last-resort safety net (see GOAL_RUN_HARD_ITERATION_CAP).
			while (true) {
				// Check for a stop request before each spawn (same contract as the doc loop).
				if (stopRequestedRefs.current[sessionId]) {
					exitReason = 'stopped-by-user';
					exitDetail = 'Stopped by user.';
					break;
				}

				// Absolute safety bound for infinite runs: a buggy/adversarial agent can
				// defeat stall detection indefinitely without ever completing or
				// deadlocking, which would otherwise spin forever. `iteration` here is the
				// count already completed, so this stops after exactly the cap. A
				// persistence window is bounded by its deadline instead.
				const safetyStop = goalSafetyCapDecision(goalConfig, iteration);
				if (safetyStop?.action === 'stop') {
					exitReason = safetyStop.reason;
					exitDetail = safetyStop.detail;
					break;
				}

				// Work the previous iteration delegated must finish before this one:
				// integrating it is usually what this iteration is for.
				const delegated = await awaitDelegationsBeforeTurn(delegationRunId, delegationWait);
				if (delegated.stopped) {
					exitReason = 'stopped-by-user';
					exitDetail = 'Stopped by user.';
					break;
				}
				const delegationResults = [...retryDelegationResults, ...delegated.results];
				retryDelegationResults = [];
				// Taken once per iteration, as a document run takes them once per task:
				// a note sent after this line opens the NEXT iteration.
				const steeringNotes = [...retrySteeringNotes, ...takeSteeringNotesForDispatch(sessionId)];
				retrySteeringNotes = [];

				iteration++;

				// Build the per-iteration prompt by substituting the goal template.
				const templateContext: TemplateContext = {
					session,
					gitBranch,
					groupName,
					groupId: session.groupId,
					activeTabId: session.activeTabId,
					autoRunFolder: folderPath,
					loopNumber: iteration,
					goal: goalConfig.goal,
					goalExitCriteria: goalConfig.exitCriteria,
					predecessorHandoff: formatPredecessorHandoff(predecessorBlurb),
					goalPersistence: formatGoalPersistenceBrief(goalConfig, Date.now()),
					goalVerification: formatGoalVerification(goalConfig, history, Date.now()),
				};
				// Each goal iteration spawns a fresh provider session, so prefix the
				// agent's New Session Message onto every spawn (matches interactive behavior).
				// Steering notes and delegated results ride in front, after substitution,
				// so a `{{...}}` the operator or another agent wrote stays literal.
				const steeringBlock = formatSteeringNotesBlock(steeringNotes, 'goal');
				const delegationBlock = formatDelegationResultsBlock(delegationResults);
				const substitutedPrompt = substituteTemplateVariables(goalPromptTemplate, templateContext);
				const prompt = prependNewSessionMessage(
					joinAutoRunPromptBlocks([
						crewDraftBlock,
						steeringBlock,
						delegationBlock,
						substitutedPrompt,
					]),
					session.newSessionMessage
				);
				if (steeringBlock) {
					logger.info(
						`[GoalRunner] Delivering ${steeringNotes.length} steering note(s)`,
						undefined,
						{ iteration }
					);
				}

				const iterationStart = Date.now();
				// The turn spawns with the agent's settings as they are now, which the user
				// may have changed since the run started. The verify command must match them.
				const turnSession = selectSessionById(sessionId)(useSessionStore.getState()) ?? session;
				delete resumedErrorRefs.current[sessionId];
				// The programme's pass time comes off the run's own clock, as its running
				// time does, so machine sleep in the pass never outgrows the run.
				const passClockStartMs = timeTracking.getElapsedTime(sessionId);
				let result: Awaited<ReturnType<SpawnAgentFn>>;
				try {
					result = await spawnTurn(
						sessionId,
						prompt,
						effectiveCwd !== session.cwd ? effectiveCwd : undefined,
						{ ...runOverrides, autoRunId: delegationRunId }
					);
				} catch (error) {
					logger.error('[GoalRunner] Agent spawn threw:', undefined, error);
					result = { success: false, error: String(error) };
				}
				const elapsedTimeMs = Date.now() - iterationStart;

				// A turn that ended because the run was force-ended (Force Kill, or a second stop
				// or abort on a stopping run) finished nothing: the run ends here, without
				// recording the iteration or waiting on anything else.
				if (result.error === AUTO_RUN_TURN_ABORTED) {
					exitReason = 'stopped-by-user';
					exitDetail = 'Stopped by user.';
					recordSteeringResponse(sessionId, steeringNotes, {
						summary: `Iteration ${iteration} stopped before it finished`,
						text: result.error ?? 'Stopped by user.',
						success: false,
					});
					break;
				}

				const countUsage = () => {
					totalInputTokens += reportedInputTokens(result.usageStats);
					totalOutputTokens += result.usageStats?.outputTokens || 0;
					totalCost += result.usageStats?.totalCostUsd || 0;
				};

				// Error pause: if this iteration's spawn hit a token/API/credit or rate
				// limit, or an ordinary error that auto-resume has scheduled a retry for,
				// do NOT consume the iteration. An ordinary error nothing will resume (the
				// run opted out, or its attempts are used up) is a failed iteration.
				//
				// The agent-error listener has already parked the batch on the error
				// (`batchRunStates[id].error`; a `-batch-` failure is kept off the
				// session's own `agentError` so it cannot block the chat tab); here we
				// mirror the spec-driven runner by awaiting an unblock signal on the shared
				// errorResolution promise. On resume we retry the SAME iteration with the
				// same prompt. Restart durability is out of scope (Phase 4): the loop is
				// still alive in memory, it just parks here.
				if (!result.success) {
					// The error arrives via a separate IPC event (agent-error) that
					// the listener commits to the store. That event and this spawn's invoke
					// reply race; if the reply settled first, the store isn't stamped yet.
					// Re-read across a few short ticks before concluding this wasn't an error
					// pause, so detection is order-independent. Guard on the timestamp so a
					// stale agentError from an earlier iteration can't be mistaken for this
					// spawn's failure. Bounded so a failure with no pause still falls
					// through quickly to regular failure handling.
					const readPausingError = () => {
						const resumeScheduled =
							useAutoRunResumeStore.getState().entries[sessionId]?.nextResumeAt != null;
						const batchErr = useBatchStore.getState().batchRunStates[sessionId]?.error;
						const sessionErr = selectSessionById(sessionId)(useSessionStore.getState())?.agentError;
						return [batchErr, sessionErr].find(
							(err) =>
								err && err.timestamp >= iterationStart && (isLimitError(err) || resumeScheduled)
						);
					};
					let pausedError = readPausingError();
					for (let attempt = 0; !pausedError && attempt < 5; attempt++) {
						await new Promise((resolve) => setTimeout(resolve, 10));
						pausedError = readPausingError();
					}
					// The turn can settle after the run was already resumed, by the timer or by the
					// user. The pause and its promise are gone by then; the resume left its error.
					const batchNow = useBatchStore.getState().batchRunStates[sessionId];
					const resumedError =
						pausedError || batchNow?.errorPaused || batchNow?.isStopping
							? undefined
							: resumedErrorRefs.current[sessionId];
					const retryError = pausedError ?? resumedError;
					// A limit-paused attempt is left out of the totals, an ordinary failed one is
					// not: it did its work before it failed. Counted before the wait, which the
					// user can end by stopping the run.
					if (retryError && !isLimitError(retryError)) countUsage();
					if (pausedError) {
						// Ensure an unblock promise exists. The agent-error listener usually
						// creates it via pauseBatchOnError (the goal batch is "running"), but
						// create it here too in case we observed the failure first.
						if (!errorResolutionRefs.current[sessionId]) {
							let resolveFn: (action: ErrorResolutionAction) => void = () => {};
							const promise = new Promise<ErrorResolutionAction>((resolve) => {
								resolveFn = resolve;
							});
							errorResolutionRefs.current[sessionId] = { promise, resolve: resolveFn };
						}

						window.maestro.logger.autorun(
							`Goal run paused on ${pausedError.type}; awaiting resume`,
							session.name,
							{ iteration, errorType: pausedError.type }
						);

						const action = await errorResolutionRefs.current[sessionId].promise;
						delete errorResolutionRefs.current[sessionId];

						if (action === 'abort' || action === 'skip-document') {
							exitReason = 'stopped-by-user';
							exitDetail = 'Stopped by user.';
							endedOnAgentError = true;
							// The notes this iteration took get an answer, not "working on it".
							recordSteeringResponse(sessionId, steeringNotes, {
								summary: `Iteration ${iteration} stopped before it finished`,
								text: pausedError.message,
								success: false,
							});
							break;
						}
					}
					if (retryError) {
						// Resume: retry the SAME iteration. Revert the counter so the limited
						// attempt is not counted, then loop back to re-spawn the same prompt.
						iteration--;
						retryDelegationResults = delegationResults;
						retrySteeringNotes = steeringNotes;
						continue;
					}
				}

				if (result.agentSessionId) {
					agentSessionIds.push(result.agentSessionId);
					// Register origin so the spawned session can be located later.
					window.maestro.agentSessions
						.registerSessionOrigin(effectiveCwd, result.agentSessionId, 'auto')
						.catch((err) =>
							logger.error('[GoalRunner] Failed to register session origin:', undefined, err)
						);
				}
				countUsage();

				// A failed or cancelled Grok turn finished nothing: whatever it streamed
				// before the failure is a preamble, not a report. Its markers must not
				// complete, deadlock or advance the goal, so it is read as reporting
				// nothing (progress carries forward below). The iteration still counts,
				// so repeated failures stall the run rather than loop it.
				const isFailedGrokTurn = session.toolType === 'grok' && !result.success;

				// Parse the agent's self-reported markers. The displayed percent is a
				// whole-number, monotonic high-water mark (a noisy self-assessment that
				// dips never slides the bar backward). Exit/stall detection below uses
				// the RAW value at full precision instead, so a single overconfident
				// spike can't trigger a false stall, and neither can sub-1% gains on a
				// long goal (48.27 -> 48.33) that a rounded series would read as flat.
				const markers = parseGoalMarkers(isFailedGrokTurn ? '' : (result.response ?? ''));
				const { reported: reportedProgress, display: claimedProgress } =
					resolveGoalIterationProgress(markers, history, finalProgress);
				// With a verify command, 100 waits for the check to pass.
				const displayProgress = capUnverifiedProgress(claimedProgress, goalConfig, history);
				finalProgress = displayProgress;

				const record: GoalIterationRecord = {
					iteration,
					// Raw self-report - feeds the exit evaluator's stall/completion logic,
					// which relies on real upward movement to reset a stall window.
					progress: capUnverifiedProgress(reportedProgress, goalConfig, history),
					rationale: markers.rationale,
					complete: markers.complete,
					deadlock: markers.deadlock,
					deadlockReason: markers.deadlockReason,
				};
				history.push(record);

				// Snapshot now: the updater may run after `history` grows.
				const goalLoops = summarizeGoalLoops(
					history,
					goalConfig,
					timeTracking.getElapsedTime(sessionId)
				);

				// Update batch state via the broadcast updater so desktop + web stay in sync.
				// The legacy completedTasks fields mirror progress so existing progress UI
				// (which reads completed/total) renders the percent without goal-specific code.
				updateBatchStateAndBroadcastRef.current!(
					sessionId,
					(prev) => ({
						...prev,
						[sessionId]: {
							...prev[sessionId],
							goalProgress: displayProgress,
							goalRationale: markers.rationale ?? undefined,
							goalIteration: iteration,
							goalLoops,
							completedTasksAcrossAllDocs: displayProgress,
							completedTasks: displayProgress,
							loopIteration: iteration,
						},
					}),
					true
				);

				// Per-iteration history entry. The headline leads with the goal percent
				// and the agent's rationale (falling back to its synopsis when no
				// rationale was reported); the body keeps the agent's full output, which
				// begins with its synopsis. Strip the internal `<!-- maestro:... -->`
				// control markers before storing so they never enter history and can't
				// leak into any render surface (desktop list/modal, mobile, drawer).
				const synopsis = result.success
					? extractGoalSynopsis(result.response, iteration)
					: `Iteration ${iteration} failed`;
				// The programme notes quote a pass by its synopsis; a failed pass has none.
				programmeLedger.recordGoalPass({
					elapsedMs: Math.max(0, timeTracking.getElapsedTime(sessionId) - passClockStartMs),
					progress: displayProgress,
					...(result.success ? { highlight: synopsis } : {}),
				});
				const rawFullResponse = result.success
					? result.response || synopsis
					: isFailedGrokTurn
						? result.error || synopsis
						: result.error || result.response || synopsis;
				const fullResponse = stripMaestroMarkers(rawFullResponse);
				const rationaleText = markers.rationale?.trim();
				const iterationSummary = `Goal progress: ${displayProgress}% - ${rationaleText || synopsis}`;

				// Bring the iteration's reply back to the notes it was steered by, as a
				// document run does for a task. A failed iteration answers them too.
				recordSteeringResponse(sessionId, steeringNotes, {
					summary: iterationSummary,
					text: fullResponse,
					success: result.success,
				});
				onAddHistoryEntry({
					type: 'AUTO',
					timestamp: Date.now(),
					summary: iterationSummary,
					fullResponse,
					agentSessionId: result.agentSessionId,
					projectPath: effectiveCwd,
					sessionId,
					success: result.success,
					usageStats: result.usageStats,
					contextUsage: result.contextUsage,
					elapsedTimeMs,
				});

				// Speak the synopsis via TTS if audio feedback is enabled (refs = latest setting).
				if (audioFeedbackEnabledRef.current && audioFeedbackCommandRef.current && synopsis) {
					window.maestro.notification
						.speak(synopsis, audioFeedbackCommandRef.current)
						.catch((err) => logger.error('[GoalRunner] Failed to speak synopsis:', undefined, err));
				}

				window.maestro.logger.autorun(`Goal iteration ${iteration} complete`, session.name, {
					iteration,
					progress: displayProgress,
					reportedProgress,
					complete: markers.complete,
					deadlock: markers.deadlock,
				});

				// Checkpoint each iteration in git so every increment of work is a
				// recoverable commit. Best-effort: a clean tree is a quiet no-op, and a
				// failed commit (missing git identity, failing hooks) is logged but never
				// aborts the run. SSH sessions commit on the remote host.
				if (session.isGitRepo) {
					const sshRemoteId = getSessionSshRemoteId(session);
					const commitRationale = markers.rationale?.trim();
					const commitMessage = `Maestro Auto Run (goal) iteration ${iteration} - ${
						commitRationale || `progress ${displayProgress}%`
					}`;
					try {
						const commit = await gitService.commitAll(effectiveCwd, commitMessage, sshRemoteId);
						if (commit.committed) {
							window.maestro.logger.autorun(
								`Goal iteration ${iteration} committed ${commit.commitHash ?? ''}`.trim(),
								session.name,
								{ iteration, commitHash: commit.commitHash }
							);
						} else if (!commit.success) {
							logger.warn(
								`[GoalRunner] Auto-commit failed on iteration ${iteration}:`,
								undefined,
								commit.error
							);
						}
					} catch (err) {
						logger.warn(
							`[GoalRunner] Auto-commit threw on iteration ${iteration}:`,
							undefined,
							err
						);
					}
				}

				// The agent says it is done: check it. This runs after the History entry
				// and the commit, so the work being judged is already on record.
				const verifyCommand = goalVerifyCommand(goalConfig);
				if (verifyCommand && goalClaimNeedsCheck(markers, goalConfig)) {
					const showVerification = (patch: Partial<BatchRunState>) =>
						updateBatchStateAndBroadcastRef.current!(
							sessionId,
							(prev) => ({ ...prev, [sessionId]: { ...prev[sessionId], ...patch } }),
							true
						);

					// A Stop pressed while the iteration ran must not start the command.
					showVerification({ goalRationale: `Running verify command: ${verifyCommand}` });
					const verification = stopRequestedRefs.current[sessionId]
						? null
						: await runVerifyCommand(goalRunVerifyKey(sessionId), turnSession, verifyCommand);
					if (!verification) {
						exitReason = 'stopped-by-user';
						exitDetail = 'Stopped by user.';
						break;
					}

					record.verification = verification;
					record.progress = capUnverifiedProgress(reportedProgress, goalConfig, history);
					finalProgress = capUnverifiedProgress(claimedProgress, goalConfig, history);

					// A persisting run goes on after a pass, so the panel gets the settled number.
					const entry = goalVerifyHistoryEntry(verification);
					showVerification({
						goalRationale: entry.summary,
						goalProgress: finalProgress,
						goalLoops: summarizeGoalLoops(
							history,
							goalConfig,
							timeTracking.getElapsedTime(sessionId)
						),
						completedTasksAcrossAllDocs: finalProgress,
						completedTasks: finalProgress,
					});
					onAddHistoryEntry({
						type: 'AUTO',
						timestamp: Date.now(),
						...entry,
						projectPath: effectiveCwd,
						sessionId,
						elapsedTimeMs: verification.durationMs,
					});
					window.maestro.logger.autorun(entry.summary, session.name, {
						iteration,
						status: verification.status,
						exitCode: verification.exitCode,
						durationMs: verification.durationMs,
					});
				}

				// Feed the running history into the pure exit evaluator. Work this
				// iteration delegated keeps a self-reported "complete" from ending the
				// run: the next iteration waits for it and judges the goal again.
				const decision = evaluateGoalExit(history, goalConfig, {
					pendingDelegations: countPendingAutoRunDelegations(delegationRunId),
					now: Date.now(),
				});
				if (decision.action === 'stop') {
					exitReason = decision.reason;
					exitDetail = decision.detail;
					break;
				}

				// Continuing: resume this iteration's session to capture a handoff note
				// for the next (fresh-context) iteration. Gated on the agent supporting
				// resume - without it the resumed "session" has no context and the note
				// would be worthless, so we'd rather carry nothing forward. Mirrors the
				// CLI runner (src/cli/services/goal-runner.ts) exactly.
				// A run asked to stop ends at the top of the loop, so no next iteration reads a
				// handoff: skip it rather than make the stop wait on one more turn.
				if (
					result.success &&
					result.agentSessionId &&
					!stopRequestedRefs.current[sessionId] &&
					hasCapabilityCached(session.toolType, 'supportsResume')
				) {
					const handoffSessionId = result.agentSessionId;
					try {
						// In the run's abort scope, so a force-end does not wait on the synopsis.
						const handoff = await untilAutoRunTurnAborted(
							sessionId,
							() =>
								spawnBackgroundSynopsis(
									sessionId,
									effectiveCwd,
									handoffSessionId,
									GOAL_SYNOPSIS_REQUEST_PROMPT,
									session.toolType,
									{
										customPath: session.customPath,
										customArgs: session.customArgs,
										customEnvVars: session.customEnvVars,
										// Mirror the primary iteration's effective config: the run-scoped
										// model/effort override wins over the session default so the handoff
										// synopsis spawns under the same configuration as the goal run itself.
										// Same truthiness test as `runOverrides`, so an empty run value falls
										// back to the session's model exactly as the iteration's spawn did.
										customModel: config.model || session.customModel,
										customEffort: config.effort || session.customEffort,
										// Resume where the iteration ran: a session started on the run's
										// model source lives on that source, not the agent's own.
										...(config.runOn && { runOnOverride: config.runOn }),
										customContextWindow: session.customContextWindow,
										enableMaestroP: session.enableMaestroP,
										maestroPMode: session.maestroPMode,
										maestroPPath: session.maestroPPath,
										sessionSshRemoteConfig: session.sessionSshRemoteConfig,
									}
								),
							() => ({ success: false, response: '' })
						);
						if (handoff.usageStats) {
							totalInputTokens += reportedInputTokens(handoff.usageStats);
							totalOutputTokens += handoff.usageStats.outputTokens || 0;
							totalCost += handoff.usageStats.totalCostUsd || 0;
						}
						// Only overwrite when we got something usable; otherwise keep the
						// previous note rather than blanking the next iteration's handoff.
						const blurb = handoff.success ? sanitizeHandoffBlurb(handoff.response) : '';
						if (blurb) {
							predecessorBlurb = blurb;
						}
					} catch (err) {
						logger.warn('[GoalRunner] Handoff synopsis request failed', undefined, err);
					}
				}
			}

			// Delegated work still running after the last iteration is waited for
			// (unless the run was stopped), and what no iteration received goes into
			// History so the run records what its delegates did.
			const lateDelegations = await settleDelegationsAtRunEnd(delegationRunId, delegationWait);
			endAutoRunDelegations(delegationRunId);
			if (lateDelegations.length > 0) {
				void onAddHistoryEntry({
					type: 'AUTO',
					timestamp: Date.now(),
					summary: `${lateDelegations.length} delegated ${lateDelegations.length === 1 ? 'task' : 'tasks'} finished after the last iteration`,
					fullResponse: formatDelegationHistory(lateDelegations),
					projectPath: effectiveCwd,
					sessionId,
					success: lateDelegations.every((d) => d.status === 'completed'),
				});
			}

			// Record the exit reason in state (broadcast to web before the COMPLETE_BATCH reset).
			updateBatchStateAndBroadcastRef.current!(
				sessionId,
				(prev) => ({
					...prev,
					[sessionId]: {
						...prev[sessionId],
						goalExitReason: exitReason,
					},
				}),
				true
			);

			window.maestro.logger.autorun(`Goal-Driven Auto Run exiting: ${exitReason}`, session.name, {
				reason: exitReason,
				detail: exitDetail,
				finalProgress,
				iterations: iteration,
			});

			const totalElapsedMs = timeTracking.getElapsedTime(sessionId);
			const wasStopped = exitReason === 'stopped-by-user';
			const isSuccess = isSuccessfulGoalExit(exitReason);

			const finalSummary = `${exitReasonLabel(exitReason)} (${finalProgress}%)`;
			const finalDetails = [
				`**Goal-Driven Auto Run Summary**`,
				``,
				`- **Status:** ${exitReasonLabel(exitReason)}`,
				`- **Reason:** ${exitDetail}`,
				`- **Final Progress:** ${finalProgress}%`,
				`- **Iterations:** ${iteration}`,
				`- **Total Duration:** ${formatElapsedTime(totalElapsedMs)}`,
				`- **Goal:** ${goalConfig.goal}`,
				...goalVerifyHistoryLines(goalConfig),
			].join('\n');

			// Claim the flush state: if killBatchRun already flushed, skip the history +
			// stats writes here so we don't clobber the recorded duration with a stale value.
			const alreadyFlushed = claimFlushState(autoRunFlushStateRefs, sessionId) === null;

			// Minted here so the finished notice can open this run's programme by id.
			const finalEntryId = generateId();
			const autoRunProgramme = programmeLedger.toRecord();
			if (!alreadyFlushed) {
				try {
					await onAddHistoryEntry({
						id: finalEntryId,
						type: 'AUTO',
						timestamp: Date.now(),
						summary: finalSummary,
						fullResponse: finalDetails,
						...(autoRunProgramme ? { autoRunProgramme } : {}),
						projectPath: session.cwd,
						sessionId,
						success: isSuccess,
						elapsedTimeMs: totalElapsedMs,
						usageStats:
							totalInputTokens > 0 || totalOutputTokens > 0
								? {
										inputTokens: totalInputTokens,
										outputTokens: totalOutputTokens,
										cacheReadInputTokens: 0,
										cacheCreationInputTokens: 0,
										totalCostUsd: totalCost,
										contextWindow: 0,
									}
								: undefined,
						achievementAction: 'openAbout',
					});
				} catch (historyError) {
					// A failed final-history write shouldn't abort cleanup, but it also
					// shouldn't vanish silently - log it (matching the stats catch below).
					logger.warn('[GoalRunner] Failed to write final history entry:', undefined, historyError);
				}

				if (statsAutoRunId) {
					try {
						// Progress is on a 0-100 scale and the run row was started with
						// tasksTotal 100, so the total stays 100.
						await window.maestro.stats.endAutoRun(
							statsAutoRunId,
							totalElapsedMs,
							finalProgress,
							100
						);
					} catch (statsError) {
						logger.warn('[GoalRunner] Failed to end stats tracking:', undefined, statsError);
					}
				}
			}

			// No iteration is left to take a note that is still waiting. The delivered
			// notes stay until the next run: the last reply has only just landed.
			clearPendingSteeringNotes(sessionId);

			// Before COMPLETE_BATCH drops the error: the run was ended from an agent
			// error pause, or ran out (its last iteration, a deadlock) with an agent
			// error still standing. A limit error is awaited above; any other agent
			// error parks the batch without stopping the loop. Only the owner of the
			// run's end reads it: when killBatchRun claimed the end, it read this with
			// its claim and is the one that reports it.
			const failed =
				!alreadyFlushed && (takeAutoRunEndedOnAgentError(sessionId) || endedOnAgentError);

			// Always flush debounced updates and dispatch COMPLETE_BATCH to clean up state.
			flushDebouncedUpdate(sessionId);
			clearAutoResume(sessionId);
			dispatch({ type: 'COMPLETE_BATCH', sessionId, finalSessionIds: agentSessionIds });
			broadcastAutoRunState(sessionId, null);

			// Skip onComplete when alreadyFlushed: killBatchRun owns it in that case
			// (it captured elapsed time before stopTracking zeroed the tracker).
			if (!alreadyFlushed && isMountedRef.current && onComplete) {
				onComplete({
					sessionId,
					sessionName,
					completedTasks: finalProgress,
					totalTasks: 100,
					wasStopped,
					elapsedTimeMs: totalElapsedMs,
					carriedElapsedMs,
					inputTokens: totalInputTokens,
					outputTokens: totalOutputTokens,
					totalCostUsd: totalCost,
					documentsProcessed: 0,
					documents: [],
					failed,
					kind: 'goal-driven',
					result: finalDetails,
					...(autoRunProgramme ? { programmeEntryId: finalEntryId } : {}),
				});
			}

			// Process any items queued during the run.
			if (isMountedRef.current && onProcessQueueAfterCompletion) {
				setTimeout(() => onProcessQueueAfterCompletion(sessionId), 0);
			}

			// guardAutoRun gives back the time tracker, the stop flag and the power blocker.
		},
		[
			audioFeedbackCommandRef,
			audioFeedbackEnabledRef,
			autoRunFlushStateRefs,
			broadcastAutoRunState,
			dispatch,
			errorResolutionRefs,
			resumedErrorRefs,
			flushDebouncedUpdate,
			groups,
			isMountedRef,
			onAddHistoryEntry,
			onComplete,
			onProcessQueueAfterCompletion,
			onSpawnAgent,
			spawnBackgroundSynopsis,
			getSessions,
			stopRequestedRefs,
			timeTracking,
			updateBatchStateAndBroadcastRef,
		]
	);

	const startGoalRun = useCallback(
		(sessionId: string, config: BatchRunConfig, folderPath: string) =>
			guardAutoRun(
				sessionId,
				{
					stopRequestedRefs,
					errorResolutionRefs,
					timeTracking,
					isMountedRef,
					onProcessQueueAfterCompletion,
					endFailedRun,
				},
				(launch) => runGoal(sessionId, config, folderPath, launch)
			),
		[
			endFailedRun,
			errorResolutionRefs,
			isMountedRef,
			onProcessQueueAfterCompletion,
			runGoal,
			stopRequestedRefs,
			timeTracking,
		]
	);

	return { startGoalRun };
}
