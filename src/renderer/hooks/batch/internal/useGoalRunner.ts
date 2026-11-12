import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import type {
	BatchRunState,
	BatchRunConfig,
	Session,
	HistoryEntry,
	UsageStats,
	Group,
} from '../../../types';
import type { AgentSpawnErrorKind, SpawnAgentRunOverrides } from '../../agent/useAgentExecution';
import type {
	GoalIterationRecord,
	GoalExitReason,
	GoalRunConfig,
} from '../../../../shared/goalDriven/types';
import { GOAL_RUN_HARD_ITERATION_CAP } from '../../../../shared/goalDriven/types';
import { isLimitError } from '../../../../shared/types';
import { parseGoalMarkers, stripMaestroMarkers } from '../../../../shared/goalDriven/goalMarkers';
import { evaluateGoalExit } from '../../../../shared/goalDriven/goalExitEvaluator';
import { formatGoalRunDocumentPath } from '../../../../shared/goalDriven/goalRunLabel';
import {
	formatGoalPlanHistoryLink,
	formatGoalPlanNotes,
} from '../../../../shared/goalDriven/goalPlanCycle';
import { openGoalPlan, type GoalPlanFilePort } from '../../../../shared/goalDriven/goalPlanTracker';
import { generateUUID } from '../../../../shared/uuid';
import { resolveAutoRunDocumentName } from '../../../../shared/autoRunDocumentPaths';
import {
	GOAL_SYNOPSIS_REQUEST_PROMPT,
	formatPredecessorHandoff,
	sanitizeHandoffBlurb,
} from '../../../../shared/goalDriven/goalHandoff';
import { hasCapabilityCached } from '../../agent/useAgentCapabilities';
import { formatElapsedTime, truncateCommand } from '../../../../shared/formatters';
import {
	substituteTemplateVariables,
	type TemplateContext,
} from '../../../utils/templateVariables';
import { prependNewSessionMessage } from '../../../../shared/newSessionMessage';
import {
	formatSteeringNotesBlock,
	type AutoRunSteeringNote,
} from '../../../../shared/autorunSteering';
import {
	clearPendingSteeringNotes,
	clearSteeringNotes,
	recordSteeringResponse,
	takeSteeringNotesForDispatch,
} from '../../../services/autoRunSteering';
import { gitService } from '../../../services/git';
import { logger } from '../../../utils/logger';
import { notifyToast } from '../../../stores/notificationStore';
import { useSessionStore, selectSessionById } from '../../../stores/sessionStore';
import { useBatchStore } from '../../../stores/batchStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { extractGoalSynopsis } from '../../../../shared/maestro-lib/autorun/synopsis';
import type { BatchAction } from '../batchReducer';
import type { ErrorResolutionAction, ErrorResolutionEntry } from './useBatchControlActions';
import { claimFlushState, type AutoRunFlushStateRefs } from './batchFlushState';
import { getClientInstanceId } from '../../../utils/clientInstance';
import type { BatchCompleteInfo } from '../useBatchProcessor';
import type { UseTimeTrackingReturn } from '../useTimeTracking';

type UpdateBatchStateFn = (
	sessionId: string,
	updater: (prev: Record<string, BatchRunState>) => Record<string, BatchRunState>,
	immediate?: boolean
) => void;

type SpawnAgentFn = (
	sessionId: string,
	prompt: string,
	cwdOverride?: string,
	/** Run-scoped model/effort override from the BatchRunConfig, when the run set one */
	options?: SpawnAgentRunOverrides
) => Promise<{
	success: boolean;
	response?: string;
	agentSessionId?: string;
	usageStats?: UsageStats;
	contextUsage?: number;
	error?: string;
	errorKind?: AgentSpawnErrorKind;
}>;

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
	onAddHistoryEntry: (entry: Omit<HistoryEntry, 'id'>) => void | Promise<void>;
	onComplete?: (info: BatchCompleteInfo) => void;
	onProcessQueueAfterCompletion?: (sessionId: string) => void;
}

export interface UseGoalRunnerReturn {
	startGoalRun: (sessionId: string, config: BatchRunConfig, folderPath: string) => Promise<void>;
}

/**
 * The Plan Doc's file access for a desktop goal run: the `autorun:*` IPC, so
 * an SSH remote's Auto Run folder is read and written on the remote. Each
 * call throws on failure; the tracker logs it and falls back to its
 * in-memory copy, so a file problem never fails the run.
 */
function autoRunGoalPlanPort(
	folderPath: string,
	sshRemoteId: string | undefined
): GoalPlanFilePort {
	return {
		async list() {
			const result = await window.maestro.autorun.listDocs(folderPath, sshRemoteId);
			if (!result.success) throw new Error(result.error || 'listDocs failed');
			// Plan Docs come back apart from the playbooks; the new run's file name
			// must not collide with either.
			return [...(result.files ?? []), ...(result.goalPlans ?? [])];
		},
		async read(relPath) {
			const result = await window.maestro.autorun.readDoc(folderPath, relPath, sshRemoteId);
			if (!result.success) throw new Error(result.error || 'readDoc failed');
			return result.notFound ? null : (result.content ?? '');
		},
		async write(relPath, text) {
			const result = await window.maestro.autorun.writeDoc(folderPath, relPath, text, sshRemoteId);
			if (!result.success) throw new Error(result.error || 'writeDoc failed');
		},
	};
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
 * completion / deadlock / max-iterations / stall / user-stop.
 */
export function useGoalRunner({
	getSessions,
	audioFeedbackEnabledRef,
	audioFeedbackCommandRef,
	autoRunFlushStateRefs,
	stopRequestedRefs,
	isMountedRef,
	errorResolutionRefs,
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
}: UseGoalRunnerDeps): UseGoalRunnerReturn {
	const startGoalRun = useCallback(
		async (sessionId: string, config: BatchRunConfig, folderPath: string) => {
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
				config.model || config.effort
					? {
							...(config.model && { modelOverride: config.model }),
							...(config.effort && { effortOverride: config.effort }),
						}
					: undefined;

			const goalConfig: GoalRunConfig | undefined = config.goalConfig;
			if (!goalConfig) {
				// The router only delegates here when goalConfig is present; guard anyway.
				window.maestro.logger.log('error', 'startGoalRun called without goalConfig', 'GoalRunner', {
					sessionId,
				});
				return;
			}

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

			// Load the goal-driven system prompt template up front. Failing here means
			// we cannot build a meaningful per-iteration prompt, so bail before any
			// lifecycle state is created.
			let goalPromptTemplate: string;
			try {
				const promptResult = await window.maestro.prompts.get('autorun-goal');
				if (!promptResult.success) {
					throw new Error(promptResult.error || 'unknown error');
				}
				goalPromptTemplate = promptResult.content ?? '';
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

			// A steering note belongs to the run it was typed during. Anything left
			// over from a previous run must not open the first iteration of this one.
			clearSteeringNotes(sessionId);

			// Initialize visibility-based time tracking and reset the stop flag.
			timeTracking.startTracking(sessionId);
			stopRequestedRefs.current[sessionId] = false;

			// Goal mode has no worktree - the agent runs in its own cwd. SSH remains
			// honored inside onSpawnAgent regardless of the cwd override.
			const effectiveCwd = session.cwd;
			const sshRemoteId =
				session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;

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
					config,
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
						startTime: goalStartTime,
						cumulativeTaskTimeMs: 0,
						accumulatedElapsedMs: 0,
						lastActiveTimestamp: goalStartTime,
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
							goalRationale: undefined,
							goalExitReason: undefined,
						},
					}),
					true
				);
				startPublished = true;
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
				}
			}

			window.maestro.logger.autorun('Goal-Driven Auto Run started', session.name, {
				goal: goalConfig.goal,
				maxIterations: goalConfig.maxIterations ?? 'unlimited',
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
			const trimmedExitCriteria = goalConfig.exitCriteria.trim();
			void onAddHistoryEntry({
				type: 'AUTO',
				timestamp: goalStartTime,
				summary: 'Goal-Driven Auto Run started',
				fullResponse: [
					`**Goal-Driven Auto Run Started**`,
					``,
					`- **Goal:** ${goalConfig.goal}`,
					`- **Exit Criteria:** ${trimmedExitCriteria || '_(none specified)_'}`,
					`- **Iteration Limit:** ${goalConfig.maxIterations ?? 'Infinite'}`,
					`- **Started:** ${new Date(goalStartTime).toLocaleString()}`,
				].join('\n'),
				projectPath: effectiveCwd,
				sessionId,
			});

			// State machine: INITIALIZING -> RUNNING.
			dispatch({ type: 'SET_RUNNING', sessionId });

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
			// Steering notes an iteration took before a limit pause. The retry is the
			// same iteration, so it carries them forward instead of losing them.
			let retrySteeringNotes: AutoRunSteeringNote[] = [];

			// Start stats tracking. Record the goal as the document path behind a
			// `Goal: ` prefix (trimmed to a readable length) so the run is
			// recognizable - and distinguishable from document runs - in the Usage
			// Dashboard; progress maps onto the 0-100 task scale.
			let statsAutoRunId: string | null = null;
			try {
				statsAutoRunId = await window.maestro.stats.startAutoRun({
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

			// Register for emergency stats/history flush on force-kill. Getters read the
			// live cumulative counters above so killBatchRun records accurate numbers.
			autoRunFlushStateRefs.current[sessionId] = {
				statsAutoRunId,
				sessionName,
				projectPath: session.cwd,
				getCompletedTasks: () => finalProgress,
				getTotalTasks: () => 100,
				getInputTokens: () => totalInputTokens,
				getOutputTokens: () => totalOutputTokens,
				getTotalCost: () => totalCost,
				getDocumentsProcessed: () => 0,
				kind: 'goal-driven',
			};

			const history: GoalIterationRecord[] = [];
			let exitReason: GoalExitReason = 'stopped-by-user';
			let exitDetail = 'Stopped by user.';

			// The run's Plan Doc (`<folder>/Goals/<date>-<slug>.plan.md`). The engine
			// is its only writer; the human edits it in the Auto Run editor, and each
			// iteration boundary picks those edits up. See goalPlanTracker.ts.
			const plan = await openGoalPlan({
				port: autoRunGoalPlanPort(folderPath, sshRemoteId),
				config: goalConfig,
				runId: generateUUID(),
				folderPath,
				now: new Date(),
				log: { warn: (message, data) => logger.warn(`[GoalRunner] ${message}`, undefined, data) },
			});
			window.maestro.logger.autorun('Goal Plan Doc ready', session.name, { path: plan.absPath });
			// Name the Plan Doc in the run state, in the Auto Run document form, so
			// the Auto Run panel opens it while the run is live (useAutoRunAutoFollow).
			const planDocument = resolveAutoRunDocumentName(plan.relPath, folderPath);
			if ('name' in planDocument) {
				updateBatchStateAndBroadcastRef.current!(
					sessionId,
					(prev) => ({
						...prev,
						[sessionId]: { ...prev[sessionId], goalPlanDocument: planDocument.name },
					}),
					true
				);
			}
			// The config each iteration runs with: the run-start config until the
			// Plan Doc says otherwise (a human edit to Goal, Exit Criteria or
			// max-iterations applies at the next iteration boundary).
			let runConfig: GoalRunConfig = goalConfig;
			// First history index the stall check looks at. A Goal or Exit Criteria
			// edit restarts stall detection there (decision Q4).
			let stallWindowStart = 0;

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

				// Pick up the human's Plan Doc edits for this iteration.
				const planTurn = await plan.begin();
				runConfig = planTurn.effectiveConfig;
				if (planTurn.goalEdited) {
					stallWindowStart = history.length;
				}

				// A human may have lowered max-iterations below the count already run;
				// re-check the cap under the edited config before spawning again.
				if (history.length > 0) {
					const boundary = evaluateGoalExit(history, runConfig, { stallWindowStart });
					if (boundary.action === 'stop') {
						exitReason = boundary.reason;
						exitDetail = boundary.detail;
						break;
					}
				}

				// Absolute safety bound for infinite runs: a buggy/adversarial agent can
				// defeat stall detection indefinitely without ever completing or
				// deadlocking, which would otherwise spin forever. `iteration` here is the
				// count already completed, so this stops after exactly the cap.
				if (runConfig.maxIterations === null && iteration >= GOAL_RUN_HARD_ITERATION_CAP) {
					exitReason = 'max-iterations';
					exitDetail = `Safety limit reached: stopped after ${GOAL_RUN_HARD_ITERATION_CAP} iterations without completion, deadlock, or stall.`;
					break;
				}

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
					goal: runConfig.goal,
					goalExitCriteria: runConfig.exitCriteria,
					goalPlan: planTurn.body,
					goalPlanPath: plan.absPath,
					predecessorHandoff: formatPredecessorHandoff(predecessorBlurb),
				};
				// Taken once per iteration, right before the prompt is built: a note the
				// operator sends after this line belongs to the NEXT iteration. Same
				// contract as the document runner (useBatchRunner).
				const steeringNotes = [...retrySteeringNotes, ...takeSteeringNotesForDispatch(sessionId)];
				retrySteeringNotes = [];
				// Notes ride in FRONT of the prompt, prepended after substitution so a
				// `{{...}}` the operator typed stays literal. The New Session Message then
				// wraps the steered prompt, exactly as useDocumentProcessor does.
				const substitutedPrompt = substituteTemplateVariables(goalPromptTemplate, templateContext);
				const steeringBlock = formatSteeringNotesBlock(steeringNotes);
				const steeredPrompt = steeringBlock
					? `${steeringBlock}\n\n---\n\n${substitutedPrompt}`
					: substitutedPrompt;
				if (steeringBlock) {
					logger.info(
						`[GoalRunner] Delivering ${steeringNotes.length} steering note(s)`,
						undefined,
						{ iteration }
					);
				}
				// Each goal iteration spawns a fresh provider session, so prefix the
				// agent's New Session Message onto every spawn (matches interactive behavior).
				const prompt = prependNewSessionMessage(steeredPrompt, session.newSessionMessage);

				const iterationStart = Date.now();
				let result: Awaited<ReturnType<SpawnAgentFn>>;
				try {
					result = await onSpawnAgent(
						sessionId,
						prompt,
						effectiveCwd !== session.cwd ? effectiveCwd : undefined,
						runOverrides
					);
				} catch (error) {
					logger.error('[GoalRunner] Agent spawn threw:', undefined, error);
					result = { success: false, error: String(error) };
				}
				const elapsedTimeMs = Date.now() - iterationStart;

				// Limit pause: if this iteration's spawn hit a token/API/credit or rate
				// limit, do NOT consume the iteration. The agent-error listener has
				// already parked the batch on the error (`batchRunStates[id].error`; a
				// `-batch-` failure is kept off the session's own `agentError` so it
				// cannot block the chat tab); here we mirror the spec-driven runner by awaiting an
				// unblock signal on the shared errorResolution promise. On resume we retry
				// the SAME iteration with the same prompt. Restart durability is out of
				// scope (Phase 4): the loop is still alive in memory, it just parks here.
				if (!result.success) {
					// The limit error arrives via a separate IPC event (agent-error) that
					// the listener commits to the store. That event and this spawn's invoke
					// reply race; if the reply settled first, the store isn't stamped yet.
					// Re-read across a few short ticks before concluding this wasn't a limit
					// pause, so detection is order-independent. Guard on the timestamp so a
					// stale agentError from an earlier iteration can't be mistaken for this
					// spawn's failure. Bounded so a genuine non-limit failure still falls
					// through quickly to regular failure handling.
					const readLimitError = () => {
						const batchErr = useBatchStore.getState().batchRunStates[sessionId]?.error;
						const sessionErr = selectSessionById(sessionId)(useSessionStore.getState())?.agentError;
						return [batchErr, sessionErr].find(
							(err) => err && isLimitError(err) && err.timestamp >= iterationStart
						);
					};
					let pausedError = readLimitError();
					for (let attempt = 0; !pausedError && attempt < 5; attempt++) {
						await new Promise((resolve) => setTimeout(resolve, 10));
						pausedError = readLimitError();
					}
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
							recordSteeringResponse(sessionId, steeringNotes, {
								summary: `Iteration ${iteration} stopped`,
								text: result.error || 'Stopped by user after a limit pause.',
								success: false,
							});
							exitReason = 'stopped-by-user';
							exitDetail = 'Stopped by user.';
							break;
						}

						// Resume: retry the SAME iteration. Revert the counter so the limited
						// attempt is not counted, then loop back to re-spawn the same prompt.
						iteration--;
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
				if (result.usageStats) {
					totalInputTokens += result.usageStats.inputTokens || 0;
					totalOutputTokens += result.usageStats.outputTokens || 0;
					totalCost += result.usageStats.totalCostUsd || 0;
				}

				// Parse the agent's self-reported markers. A missing progress report
				// carries the previous iteration's RAW value forward (0 on the first).
				const markers = parseGoalMarkers(result.response ?? '');
				const reportedProgress =
					markers.progress ?? (history.length > 0 ? history[history.length - 1].progress : 0);

				// Monotonic high-water mark for everything the USER sees. The agent's
				// self-assessment is noisy and routinely regresses between iterations
				// (e.g. 55% then 35%); a progress bar that slides backward is confusing
				// and wrong, so the displayed percent only ever climbs. Exit/stall
				// detection below deliberately uses the RAW value instead, so a single
				// overconfident spike can't freeze the bar or trigger a false stall while
				// the agent is genuinely still moving underneath its earlier peak.
				const displayProgress = Math.max(finalProgress, reportedProgress);
				finalProgress = displayProgress;

				history.push({
					iteration,
					// Raw self-report - feeds the exit evaluator's stall/completion logic,
					// which relies on real upward movement to reset a stall window.
					progress: reportedProgress,
					rationale: markers.rationale,
					complete: markers.complete,
					deadlock: markers.deadlock,
					deadlockReason: markers.deadlockReason,
				});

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
				const rawFullResponse = result.success
					? result.response || synopsis
					: result.error || result.response || synopsis;
				const fullResponse = stripMaestroMarkers(rawFullResponse);
				const rationaleText = markers.rationale?.trim();

				// Merge the agent's plan block into the Plan Doc (human wins) and log
				// the iteration there. What the merge refused goes into History.
				const planMerge = await plan.end({
					agentText: result.response ?? '',
					iteration,
					markers,
					now: new Date(),
				});
				const planNotes = formatGoalPlanNotes(planMerge.conflicts, planMerge.warnings);
				// The Plan's own measure (checked over all items), shown as `plan n/m`
				// beside the agent's self-reported percent.
				updateBatchStateAndBroadcastRef.current!(
					sessionId,
					(prev) => ({
						...prev,
						[sessionId]: {
							...prev[sessionId],
							goalPlanChecked: planMerge.planProgress.checked,
							goalPlanTotal: planMerge.planProgress.total,
						},
					}),
					true
				);
				const iterationSummary = `Goal progress: ${displayProgress}% - ${rationaleText || synopsis}`;

				// Bring the iteration's reply back to the notes it was steered by, failed
				// iterations included, so the Thought Stream shows it under the note.
				recordSteeringResponse(sessionId, steeringNotes, {
					summary: synopsis,
					text: fullResponse,
					success: result.success,
				});
				onAddHistoryEntry({
					type: 'AUTO',
					timestamp: Date.now(),
					summary: iterationSummary,
					fullResponse: planNotes ? `${fullResponse}\n\n---\n\n${planNotes}` : fullResponse,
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

				// Feed the running history into the pure exit evaluator.
				// The cap comes from this iteration's config, so a human edit to
				// max-iterations in the Plan Doc applies here.
				const decision = evaluateGoalExit(history, runConfig, { stallWindowStart });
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
				if (
					result.success &&
					result.agentSessionId &&
					hasCapabilityCached(session.toolType, 'supportsResume')
				) {
					try {
						const handoff = await spawnBackgroundSynopsis(
							sessionId,
							effectiveCwd,
							result.agentSessionId,
							GOAL_SYNOPSIS_REQUEST_PROMPT,
							session.toolType,
							{
								customPath: session.customPath,
								customArgs: session.customArgs,
								customEnvVars: session.customEnvVars,
								// Mirror the primary iteration's effective config: the run-scoped
								// model/effort override wins over the session default so the handoff
								// synopsis spawns under the same configuration as the goal run itself.
								customModel: config.model ?? session.customModel,
								customEffort: config.effort ?? session.customEffort,
								customContextWindow: session.customContextWindow,
								enableMaestroP: session.enableMaestroP,
								maestroPMode: session.maestroPMode,
								maestroPPath: session.maestroPPath,
								sessionSshRemoteConfig: session.sessionSshRemoteConfig,
							}
						);
						if (handoff.usageStats) {
							totalInputTokens += handoff.usageStats.inputTokens || 0;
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

			// Leave the run's outcome in the Plan Doc front matter.
			await plan.finish(exitReason, new Date());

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
			const isSuccess = exitReason === 'completed';

			const finalSummary = `${exitReasonLabel(exitReason)} (${finalProgress}%)`;
			const finalDetails = [
				`**Goal-Driven Auto Run Summary**`,
				``,
				`- **Status:** ${exitReasonLabel(exitReason)}`,
				`- **Reason:** ${exitDetail}`,
				`- **Final Progress:** ${finalProgress}%`,
				`- **Iterations:** ${iteration}`,
				`- **Total Duration:** ${formatElapsedTime(totalElapsedMs)}`,
				`- **Goal:** ${runConfig.goal}`,
				formatGoalPlanHistoryLink(plan.absPath),
			].join('\n');

			// Claim the flush state: if killBatchRun already flushed, skip the history +
			// stats writes here so we don't clobber the recorded duration with a stale value.
			const alreadyFlushed = claimFlushState(autoRunFlushStateRefs, sessionId) === null;

			if (!alreadyFlushed) {
				try {
					await onAddHistoryEntry({
						type: 'AUTO',
						timestamp: Date.now(),
						summary: finalSummary,
						fullResponse: finalDetails,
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
						await window.maestro.stats.endAutoRun(statsAutoRunId, totalElapsedMs, finalProgress);
					} catch (statsError) {
						logger.warn('[GoalRunner] Failed to end stats tracking:', undefined, statsError);
					}
				}
			}

			// The run is over, so there is no next iteration to deliver a note to. Drop
			// anything still pending; the delivered notes and their replies stay.
			clearPendingSteeringNotes(sessionId);

			// Always flush debounced updates and dispatch COMPLETE_BATCH to clean up state.
			flushDebouncedUpdate(sessionId);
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
					inputTokens: totalInputTokens,
					outputTokens: totalOutputTokens,
					totalCostUsd: totalCost,
					documentsProcessed: 0,
					kind: 'goal-driven',
				});
			}

			// Process any items queued during the run.
			if (isMountedRef.current && onProcessQueueAfterCompletion) {
				setTimeout(() => onProcessQueueAfterCompletion(sessionId), 0);
			}

			// Clean up tracking and the stop flag, then allow the system to sleep.
			timeTracking.stopTracking(sessionId);
			delete stopRequestedRefs.current[sessionId];
			window.maestro.power.removeReason(`autorun:${sessionId}`);
		},
		[
			audioFeedbackCommandRef,
			audioFeedbackEnabledRef,
			autoRunFlushStateRefs,
			broadcastAutoRunState,
			dispatch,
			errorResolutionRefs,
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

	return { startGoalRun };
}
