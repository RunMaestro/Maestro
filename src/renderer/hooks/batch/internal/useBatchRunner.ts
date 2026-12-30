import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import type {
	BatchRunState,
	BatchRunConfig,
	Session,
	Group,
	AutoRunStats,
	AgentError,
} from '../../../types';
import { gitService } from '../../../services/git';
import { maybeCheckpointAfterTask } from './autoRunCheckpoint';
import { untilAutoRunTurnAborted } from './autoRunTurnAbort';
import { resolveGitRemoteCwd } from '../../git/useGitAgentActions';
import { logger } from '../../../utils/logger';
import { notifyToast } from '../../../stores/notificationStore';
import {
	useBatchStore,
	isAutoRunPausedOnAgentError,
	isMirroredBatchRun,
	takeAutoRunEndedOnAgentError,
} from '../../../stores/batchStore';
import { useSessionStore, selectSessionById } from '../../../stores/sessionStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { countUnfinishedTasks, findPendingHitlGate, uncheckAllTasks } from '../batchUtils';
import {
	acknowledgeHitlGate,
	describeUnresolvedHaltMarker,
	detectHaltMarker,
	findHaltMarker,
	type HaltMarker,
} from '../../../../shared/autorunMarkers';
import { resolveAutoResumePolicy } from '../../../../shared/autorunAutoResume';
import { carriedTaskBaseline } from '../../../../shared/autorunRestartResume';
import { historySummaryLine } from '../../../../shared/history';
import { clearAutoResume } from '../../../stores/autoRunResumeStore';
import { DEFAULT_BATCH_STATE, type BatchAction } from '../batchReducer';
import { createLoopSummaryEntry } from './batchLoopSummary';
import {
	aggregateAutoRunHistoryTotals,
	buildFinalSummary,
	mergeFinalSummaryTotals,
} from './batchFinalSummary';
import {
	MAX_CONSECUTIVE_NO_CHANGES,
	describeStall,
	evaluateStall,
} from '../../../../shared/autorunStall';
import { createProgressPoll } from './batchProgressPoll';
import { guardAutoRun, type AutoRunGuardDeps, type AutoRunLaunch } from './guardedAutoRun';
import { claimFlushState, type AutoRunFlushStateRefs } from './batchFlushState';
import { createAutoRunProgrammeLedger } from '../../../../shared/autoRunProgramme';
import { firstMarkdownHeading, listUncheckedTaskTexts } from '../../../../shared/markdownTaskScan';
import { getBasename } from '../../../../shared/formatters';
import { generateId } from '../../../utils/ids';
import { getClientInstanceId } from '../../../utils/clientInstance';
import {
	isPairedStationSession,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
} from '../../../../shared/executionTarget';
import {
	noteAutoRunWorkingCopy,
	noteAutoRunStatsId,
	trackAutoRunLaunch,
	untrackAutoRunLaunch,
} from '../../../services/autoRunRestartResume';
import {
	clearPendingSteeringNotes,
	clearSteeringNotes,
	recordSteeringResponse,
	takeSteeringNotesForDispatch,
} from '../../../services/autoRunSteering';
import {
	awaitDelegationsBeforeTurn,
	beginAutoRunDelegations,
	endAutoRunDelegations,
	pendingDelegationsUpdater,
	settleDelegationsAtRunEnd,
	type WaitForDelegationsOptions,
} from '../../../services/autoRunDelegations';
import {
	formatDelegationHistory,
	type AutoRunDelegation,
} from '../../../../shared/autoRunDelegation';
import type { ErrorResolutionEntry } from './useBatchControlActions';
import type { BatchCompleteInfo, NewAutoRunHistoryEntry, PRResultInfo } from '../useBatchProcessor';
import type { UseTimeTrackingReturn } from '../useTimeTracking';
import type { UseWorktreeManagerReturn } from '../useWorktreeManager';
import type {
	AutoRunSpawnAgentFn,
	DocumentRunOverrides,
	UseDocumentProcessorReturn,
} from '../useDocumentProcessor';
import { getSessionSshRemoteId } from '../../../utils/sessionHelpers';

const AUTO_RUN_PROGRESS_POLL_INTERVAL_MS = 20000;

type UpdateBatchStateFn = (
	sessionId: string,
	updater: (prev: Record<string, BatchRunState>) => Record<string, BatchRunState>,
	immediate?: boolean
) => void;

type SpawnAgentFn = AutoRunSpawnAgentFn;

export interface UseBatchRunnerDeps {
	// Refs
	getSessions: () => Session[];
	audioFeedbackEnabledRef: MutableRefObject<boolean | undefined>;
	audioFeedbackCommandRef: MutableRefObject<string | undefined>;
	autoRunFlushStateRefs: AutoRunFlushStateRefs;
	errorResolutionRefs: MutableRefObject<Record<string, ErrorResolutionEntry>>;
	stopRequestedRefs: MutableRefObject<Record<string, boolean>>;
	isMountedRef: MutableRefObject<boolean>;
	updateBatchStateAndBroadcastRef: MutableRefObject<UpdateBatchStateFn | null>;
	// Hook outputs
	broadcastAutoRunState: (sessionId: string, state: BatchRunState | null) => void;
	flushDebouncedUpdate: (sessionId: string) => void;
	dispatch: (action: BatchAction) => void;
	pauseBatchOnError: (
		sessionId: string,
		error: AgentError,
		documentIndex: number,
		taskDescription?: string
	) => void;
	timeTracking: UseTimeTrackingReturn;
	worktreeManager: UseWorktreeManagerReturn;
	documentProcessor: UseDocumentProcessorReturn;
	// Coordinator props
	groups: Group[];
	autoRunStats?: AutoRunStats;
	onUpdateSession: (sessionId: string, updates: Partial<Session>) => void;
	onSpawnAgent: SpawnAgentFn;
	onAddHistoryEntry: (entry: NewAutoRunHistoryEntry) => void | Promise<void>;
	onComplete?: (info: BatchCompleteInfo) => void;
	onPRResult?: (info: PRResultInfo) => void;
	onProcessQueueAfterCompletion?: (sessionId: string) => void;
	endFailedRun: AutoRunGuardDeps['endFailedRun'];
}

export interface UseBatchRunnerReturn {
	startBatchRun: (sessionId: string, config: BatchRunConfig, folderPath: string) => Promise<void>;
}

/**
 * The Auto Run orchestrator. Owns `startBatchRun` - initial validation,
 * worktree setup, the per-document/per-task loop, stall detection, progress
 * polling, history recording, the natural-completion final-summary path
 * (claiming the flush state via `claimFlushState`), `onComplete`, and the
 * post-run cleanup.
 *
 * All per-session refs and shared hook outputs flow in through `deps` so
 * the runner can be unit-tested in isolation. `updateBatchStateAndBroadcastRef`
 * remains a ref so the long-running async loop survives HMR re-renders.
 */
export function useBatchRunner({
	getSessions,
	audioFeedbackEnabledRef,
	audioFeedbackCommandRef,
	autoRunFlushStateRefs,
	errorResolutionRefs,
	stopRequestedRefs,
	isMountedRef,
	updateBatchStateAndBroadcastRef,
	broadcastAutoRunState,
	flushDebouncedUpdate,
	dispatch,
	pauseBatchOnError,
	timeTracking,
	worktreeManager,
	documentProcessor,
	groups,
	autoRunStats,
	onUpdateSession,
	onSpawnAgent,
	onAddHistoryEntry,
	onComplete,
	onPRResult,
	onProcessQueueAfterCompletion,
	endFailedRun,
}: UseBatchRunnerDeps): UseBatchRunnerReturn {
	const readDocAndCountTasks = documentProcessor.readDocAndCountTasks;

	/**
	 * Start a batch processing run for a specific session with multi-document support.
	 * Note: sessionId and folderPath can belong to different sessions when running
	 * in a worktree - the parent session owns the Auto Run documents (folderPath)
	 * while the worktree agent (sessionId) executes the tasks.
	 */
	const runDocuments = useCallback(
		async (
			sessionId: string,
			config: BatchRunConfig,
			folderPath: string,
			launch: AutoRunLaunch
		) => {
			// This agent already has an Auto Run going in ANOTHER Maestro client
			// (see useAutoRunStateMirror). Launching a second loop here would put two
			// clients spawning tasks into the same working tree. The launch controls
			// are already disabled while a mirror is on screen; this is the backstop
			// for the CLI/remote entry points that reach this without a button.
			if (isMirroredBatchRun(sessionId)) {
				window.maestro.logger.log(
					'warn',
					'Auto Run is already running for this agent in another Maestro window',
					'BatchProcessor',
					{ sessionId }
				);
				return;
			}

			// Check global Auto Run kill switch
			if (useSettingsStore.getState().autoRunDisabled) {
				window.maestro.logger.log(
					'warn',
					'Auto Run is disabled via autoRunDisabled setting',
					'BatchProcessor',
					{ sessionId }
				);
				notifyToast({
					type: 'warning',
					title: 'Auto Run Disabled',
					message: 'Auto Run is disabled. Enable it in Settings to use this feature.',
				});
				return;
			}

			window.maestro.logger.log('info', 'startBatchRun called', 'BatchProcessor', {
				sessionId,
				folderPath,
				documentsCount: config.documents.length,
				worktreeEnabled: config.worktree?.enabled,
			});

			// Prefer getSessions(), then the store for just-created sessions.
			const session =
				getSessions().find((s) => s.id === sessionId) ||
				selectSessionById(sessionId)(useSessionStore.getState());
			if (!session) {
				const worktreeInfo = config.worktreeTarget
					? ` (worktree mode: ${config.worktreeTarget.mode}, path: ${
							config.worktreeTarget.mode === 'existing-closed'
								? config.worktreeTarget.worktreePath
								: config.worktreeTarget.mode === 'create-new'
									? config.worktreeTarget.newBranchName
									: config.worktreeTarget.sessionId
						})`
					: '';
				window.maestro.logger.log(
					'error',
					`Session not found for batch processing${worktreeInfo}`,
					'BatchProcessor',
					{
						sessionId,
						worktreeTargetMode: config.worktreeTarget?.mode,
						availableSessionIds: getSessions().map((s) => s.id),
					}
				);
				return;
			}
			if (isPairedStationSession(session)) {
				window.maestro.logger.log(
					'warn',
					'Refusing local Auto Run runner for paired Zero-SSH station session',
					'BatchProcessor',
					{ sessionId }
				);
				notifyToast({
					color: 'orange',
					title: 'Unavailable for paired station',
					message: PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
					project: session.name,
					sessionId,
				});
				return;
			}
			const { documents, prompt, loopEnabled, maxLoops, taskSelectionMode, worktree } = config;

			// Continuing a run the app quit in the middle of (an update restart). A
			// point past the end of the playbook means the documents changed since
			// it was saved; start from the top rather than skip the whole run.
			const resumeFrom =
				config.resumeFrom && config.resumeFrom.documentIndex < documents.length
					? config.resumeFrom
					: undefined;

			// Run-scoped model/effort override, built only when the run picked one so
			// default runs pass no spawn options at all. An absent override means the
			// spawn uses the session's configured model, then the agent default.
			// Nothing here is written back to the session.
			const runOverrides: DocumentRunOverrides | undefined =
				config.model || config.effort || config.ignoreModelHints
					? {
							...(config.model && { modelOverride: config.model }),
							...(config.effort && { effortOverride: config.effort }),
							...(config.ignoreModelHints && { ignoreModelHints: true }),
						}
					: undefined;

			if (documents.length === 0) {
				window.maestro.logger.log(
					'warn',
					'No documents provided for batch processing',
					'BatchProcessor',
					{ sessionId }
				);
				return;
			}

			// Reserve the agent before worktree setup or any other preparation with
			// side effects. Renderer stores cannot serialize starts across desktop
			// and browser clients, but every renderer shares this main-process claim.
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
				window.maestro.logger.log('error', 'Failed to claim Auto Run start', 'BatchProcessor', {
					sessionId,
					error: String(error),
				});
			}
			if (!claimedStart) {
				notifyToast({
					type: 'warning',
					title: 'Auto Run Already Active',
					message: 'Another Maestro window already started Auto Run for this agent.',
					project: session.name,
					sessionId,
				});
				return;
			}

			// Track batch start time for completion notification
			const batchStartTime = Date.now();
			// A run resumed after an app quit continues its clock: the active time it
			// already spent is the tracker's starting point, and the run reads as
			// having started that long ago. The downtime itself is never counted.
			const carriedElapsedMs = Math.max(0, config.carryOver?.elapsedMs ?? 0);
			const runStartTime = batchStartTime - carriedElapsedMs;
			const sshRemoteId = getSessionSshRemoteId(session);
			let effectiveCwd = session.cwd;
			let worktreeActive = false;
			let worktreePath: string | undefined;
			let worktreeBranch: string | undefined;
			let gitBranch: string | undefined;
			const sessionGroup = session.groupId ? groups.find((g) => g.id === session.groupId) : null;
			const groupName = sessionGroup?.name;
			let initialTotalTasks = 0;
			let initialCheckedTasks = 0;
			let startPublished = false;

			try {
				// Initialize visibility-based time tracking for this session using the extracted hook
				timeTracking.startTracking(sessionId, carriedElapsedMs);

				// Reset stop flag for this session
				stopRequestedRefs.current[sessionId] = false;
				delete errorResolutionRefs.current[sessionId];
				// Nothing an earlier run left behind decides how this one ended.
				takeAutoRunEndedOnAgentError(sessionId);

				// Set up worktree if enabled using extracted hook.
				// Note: sshRemoteId is only set after AI agent spawns. For terminal-only SSH sessions,
				// we must fall back to sessionSshRemoteConfig.remoteId. See CLAUDE.md "SSH Remote Sessions".
				if (config.worktreeTarget) {
					// Worktree dispatch was already handled by useAutoRunHandlers
					// (spawnWorktreeAgentAndDispatch created the worktree and session).
					// Skip setupWorktree - calling it again would fail because the session's
					// CWD is already a worktree, not the main repo, causing a
					// "belongs to a different repository" false positive.
					effectiveCwd = session.cwd;
					worktreeActive = true;
					worktreePath = session.cwd;
					worktreeBranch = session.worktreeBranch || config.worktree?.branchName;
				} else {
					// Normal path: set up worktree from scratch if config.worktree is enabled
					const worktreeWithSsh = worktree ? { ...worktree, sshRemoteId } : undefined;
					const worktreeResult = await worktreeManager.setupWorktree(session.cwd, worktreeWithSsh);
					if (!worktreeResult.success) {
						window.maestro.logger.log('error', 'Worktree setup failed', 'BatchProcessor', {
							sessionId,
							error: worktreeResult.error,
						});
						return;
					}
					effectiveCwd = worktreeResult.effectiveCwd;
					worktreeActive = worktreeResult.worktreeActive;
					worktreePath = worktreeResult.worktreePath;
					worktreeBranch = worktreeResult.worktreeBranch;
				}

				// Get git branch for template variable substitution
				if (session.isGitRepo) {
					try {
						const status = await gitService.getStatus(effectiveCwd);
						gitBranch = status.branch;
					} catch {
						// Ignore git errors - branch will be empty string
					}
				}

				// Calculate initial total tasks across all documents (checked + unchecked),
				// and find any halt marker an earlier run left behind in the same pass.
				let staleHalt: { document: string; halt: HaltMarker } | null = null;
				for (const doc of documents) {
					const { taskCount, checkedCount, content } = await readDocAndCountTasks(
						folderPath,
						doc.filename,
						sshRemoteId
					);
					initialTotalTasks += taskCount + checkedCount;
					initialCheckedTasks += checkedCount;
					if (!staleHalt) {
						const halt = findHaltMarker(content);
						if (halt) {
							staleHalt = { document: doc.filename, halt };
						}
					}
				}
				// Track unchecked count for the "no tasks" early exit check
				const initialUncheckedTasks = initialTotalTasks - initialCheckedTasks;

				if (initialUncheckedTasks === 0) {
					window.maestro.logger.log(
						'warn',
						'No unchecked tasks found across all documents',
						'BatchProcessor',
						{ sessionId }
					);
					return;
				}

				// A halt marker that is already in a document before any task runs was
				// left there by an earlier run. The loop below only looks for one after a
				// task finishes, and it scans the whole document, so launching over a
				// leftover marker ran the playbook up to that document and then "halted"
				// with the previous run's reason (#1588). Refuse to start instead, the
				// same rule the CLI engine enforces with HALT_MARKER_PRESENT.
				if (staleHalt) {
					window.maestro.logger.log(
						'warn',
						'Auto Run refused to start: unresolved halt marker',
						'BatchProcessor',
						{
							sessionId,
							document: staleHalt.document,
							line: staleHalt.halt.line + 1,
							reason: staleHalt.halt.reason,
						}
					);
					notifyToast({
						type: 'warning',
						title: 'Auto Run Not Started',
						message: describeUnresolvedHaltMarker(staleHalt.document, staleHalt.halt),
						project: session.name,
						sessionId,
						dismissible: true,
					});
					return;
				}

				// A previous run on this session may have exhausted its auto-resume
				// attempts. Starting fresh must not inherit that, or the new run gets
				// no automatic resume at all.
				clearAutoResume(sessionId);

				// A steering note belongs to the run it was typed during. Anything left
				// over from a previous run (killed mid-task, or paused and abandoned)
				// must not open the first task of this one.
				clearSteeringNotes(sessionId);

				// Report the launch so an update restart can save this run's place.
				trackAutoRunLaunch(sessionId, config, folderPath);

				// Initialize batch run state using START_BATCH action directly
				// (not updateBatchStateAndBroadcast which only supports UPDATE_PROGRESS)
				const lockedDocuments = documents.map((d) => d.filename);
				const taskBaseline = carriedTaskBaseline(config.carryOver, initialCheckedTasks);
				dispatch({
					type: 'START_BATCH',
					sessionId,
					payload: {
						documents: documents.map((d) => d.filename),
						lockedDocuments,
						totalTasksAcrossAllDocs: initialTotalTasks,
						completedTasksAcrossAllDocs: initialCheckedTasks,
						initialCompletedTasks: taskBaseline,
						loopEnabled,
						maxLoops,
						loopIteration: resumeFrom?.loopIteration,
						folderPath,
						worktreeActive,
						worktreePath,
						worktreeBranch,
						customPrompt: prompt !== '' ? prompt : undefined,
						// Persist the run-scoped model override so useAgentExitListener can read
						// it back (via getBatchStateRef) and build each per-task exit-path
						// synopsis under the run's model instead of the session default, for
						// parity with the CLI batch processor. Only the model is stored:
						// SynopsisData.sessionConfig has no effort field.
						runModelOverride: config.model || undefined,
						// Resolved once, here, so the run keeps the auto-resume terms it was
						// launched under even if the user edits the defaults mid-run.
						autoResumePolicy: resolveAutoResumePolicy(config),
						startTime: runStartTime,
						// Time tracking
						cumulativeTaskTimeMs: 0, // Sum of actual task durations (most accurate)
						accumulatedElapsedMs: carriedElapsedMs, // Active time (excludes sleep/suspend)
						lastActiveTimestamp: batchStartTime,
					},
				});
				// Broadcast state change. Mirrors the START_BATCH payload above so mobile
				// /web clients see the same pre-checked count the reducer just stored
				// (avoids a brief "0/N" flicker before the next progress update arrives).
				// `completedTasks` is intentionally 0 - the reducer also hardcodes the
				// legacy field to 0 in START_BATCH.
				broadcastAutoRunState(sessionId, {
					isRunning: true,
					isStopping: false,
					documents: documents.map((d) => d.filename),
					lockedDocuments,
					currentDocumentIndex: 0,
					currentDocTasksTotal: 0,
					currentDocTasksCompleted: 0,
					totalTasksAcrossAllDocs: initialTotalTasks,
					completedTasksAcrossAllDocs: initialCheckedTasks,
					initialCompletedTasks: taskBaseline ?? undefined,
					loopEnabled,
					loopIteration: resumeFrom?.loopIteration ?? 0,
					maxLoops,
					folderPath,
					worktreeActive,
					worktreePath,
					worktreeBranch,
					totalTasks: initialTotalTasks,
					completedTasks: 0,
					currentTaskIndex: 0,
					originalContent: '',
					customPrompt: prompt !== '' ? prompt : undefined,
					sessionIds: [],
					startTime: runStartTime,
					accumulatedElapsedMs: carriedElapsedMs,
					lastActiveTimestamp: batchStartTime,
				});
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
							'BatchProcessor',
							{ sessionId, error: String(error) }
						);
					}
					timeTracking.stopTracking(sessionId);
					untrackAutoRunLaunch(sessionId);
				}
			}

			// AUTORUN LOG: Start
			window.maestro.logger.autorun(`Auto Run started`, session.name, {
				documents: documents.map((d) => d.filename),
				totalTasks: initialTotalTasks,
				loopEnabled,
				maxLoops: maxLoops ?? 'unlimited',
			});

			// Notify user that Auto Run has started. A resumed run gets one summary
			// toast from the restart service instead.
			if (!resumeFrom) {
				notifyToast({
					type: 'info',
					title: 'Auto Run Started',
					message: `${initialTotalTasks} ${initialTotalTasks === 1 ? 'task' : 'tasks'} across ${documents.length} ${documents.length === 1 ? 'document' : 'documents'}`,
					project: session.name,
					sessionId,
				});
			}

			// Add initial history entry when using worktree
			if (worktreeActive && worktreePath && worktreeBranch) {
				const worktreeStartSummary = `Auto Run started in worktree`;
				const worktreeStartDetails = [
					`**Worktree Auto Run Started**`,
					``,
					`- **Branch:** \`${worktreeBranch}\``,
					`- **Worktree Path:** \`${worktreePath}\``,
					`- **Main Repo:** \`${session.cwd}\``,
					`- **Documents:** ${documents.map((d) => d.filename).join(', ')}`,
					`- **Total Tasks:** ${initialTotalTasks}`,
					loopEnabled ? `- **Loop Mode:** Enabled${maxLoops ? ` (max ${maxLoops})` : ''}` : '',
				]
					.filter((line) => line !== '')
					.join('\n');

				onAddHistoryEntry({
					type: 'AUTO',
					timestamp: Date.now(),
					summary: worktreeStartSummary,
					fullResponse: worktreeStartDetails,
					projectPath: effectiveCwd,
					sessionId: sessionId,
					success: true,
				});
			}

			// Store custom prompt for persistence
			useBatchStore.getState().setCustomPrompt(sessionId, prompt);

			// State machine: INITIALIZING -> RUNNING (initialization complete)
			dispatch({ type: 'SET_RUNNING', sessionId });

			// Prevent system sleep while Auto Run is active
			window.maestro.power.addReason(`autorun:${sessionId}`);

			// Watch .maestro/STATUS.json so playbook-reported progress (feature,
			// phase, tests, summary) surfaces live in the Auto Run panel. Watching is
			// optional: a failure here must never abort the run. Released when the run
			// ends (and on app quit as a backstop).
			const statusProjectPath = effectiveCwd;
			let statusCleanup: (() => void) | null = null;
			// Give back this run's claim on the STATUS.json watcher. The main-process
			// watcher only closes once every subscriber has released it, so a sibling
			// agent still running Auto Run on this project keeps its live panel.
			launch.release = async () => {
				statusCleanup?.();
				try {
					await window.maestro.autorun.unwatchStatus(statusProjectPath, sessionId);
				} catch {
					// Ignore cleanup errors.
				}
			};
			try {
				// sessionId is the subscription identity: two agents can run Auto Run
				// on one project, and the watcher is released only when the last of
				// them finishes. Remote agents write STATUS.json on the far host, so
				// the watch is declined rather than pointed at the local filesystem.
				const { status: initialStatus } = await window.maestro.autorun.watchStatus(
					statusProjectPath,
					sessionId,
					Boolean(sshRemoteId)
				);
				if (initialStatus) {
					dispatch({ type: 'UPDATE_PLAYBOOK_STATUS', sessionId, status: initialStatus });
				}
				statusCleanup = window.maestro.autorun.onStatusChanged((data) => {
					if (data.projectPath === statusProjectPath) {
						dispatch({
							type: 'UPDATE_PLAYBOOK_STATUS',
							sessionId,
							status: data.status ?? undefined,
						});
					}
				});
			} catch {
				// STATUS.json watching is optional - don't fail the batch.
			}

			// Start stats tracking for this Auto Run session. A run resumed after an
			// app quit keeps recording into the row it started before the quit, so
			// the Usage Dashboard shows one run, not an unfinished one plus a new one.
			let statsAutoRunId: string | null = config.carryOver?.statsAutoRunId ?? null;
			try {
				statsAutoRunId ??= await window.maestro.stats.startAutoRun({
					sessionId: sessionId,
					agentType: session.toolType,
					documentPath: documents.map((d) => d.filename).join(', '),
					startTime: batchStartTime,
					tasksTotal: initialTotalTasks,
					projectPath: session.cwd,
					kind: 'spec-driven',
				});
			} catch (statsError) {
				// Don't fail the batch if stats tracking fails
				logger.warn('[BatchProcessor] Failed to start stats tracking:', undefined, statsError);
			}
			noteAutoRunStatsId(sessionId, statsAutoRunId);

			// One act per document for the run's printed programme (History's final
			// entry carries it). Nothing else records which document a turn served.
			const programmeLedger = createAutoRunProgrammeLedger({
				kind: 'spec-driven',
				title:
					config.playbookName?.trim() ||
					getBasename(folderPath) ||
					session.name ||
					getBasename(session.cwd),
				agentType: session.toolType,
				agentName: session.name,
				folderPath,
			});

			// Work tasks hand to other agents with `maestro-cli dispatch` reports back
			// to this run: no task starts while some of it is still running, and the
			// next task's prompt carries what came back (services/autoRunDelegations).
			const delegationRunId = beginAutoRunDelegations();
			// Results handed to a task that then failed (a limit pause retries it,
			// an error moves on): the next task gets them again rather than never.
			let carriedDelegationResults: AutoRunDelegation[] = [];
			const delegationWait: WaitForDelegationsOptions = {
				isStopRequested: () => stopRequestedRefs.current[sessionId] === true,
				onPendingChange: (pending) =>
					updateBatchStateAndBroadcastRef.current!(
						sessionId,
						pendingDelegationsUpdater(sessionId, pending),
						true
					),
			};

			// Collect Claude session IDs and track completion
			const agentSessionIds: string[] = [];
			let totalCompletedTasks = 0;
			// Agent invocations recorded to auto_run_tasks, productive or not.
			let agentTurnIndex = 0;
			let loopIteration = resumeFrom?.loopIteration ?? 0;
			// Consumed by the first pass only; every later pass starts at the top.
			let pendingResume = resumeFrom ?? null;

			// Register this Auto Run for emergency stats/history flush on force-kill.
			// Populated even if startAutoRun failed (statsAutoRunId null) so killBatchRun can
			// still write a history entry with the elapsed time the user actually spent.
			autoRunFlushStateRefs.current[sessionId] = {
				statsAutoRunId,
				sessionName: session.name || session.cwd.split('/').pop() || 'Unknown',
				projectPath: session.cwd,
				carriedElapsedMs,
				getCompletedTasks: () => totalCompletedTasks,
				getTotalTasks: () => initialTotalTasks,
				getInputTokens: () => totalInputTokens,
				getOutputTokens: () => totalOutputTokens,
				getTotalCost: () => totalCost,
				getDocumentsProcessed: () => documents.length,
				getProgramme: () => programmeLedger.toRecord(),
				getDocuments: () => documents.map((d) => d.filename),
				kind: 'spec-driven',
				cueRunId: config.cueRunId,
			};

			// Per-loop tracking for loop summary. The loop's time reads off the
			// run's own clock (the one the running time comes from), so machine
			// sleep and time parked on an error stay out of it.
			let loopClockStartMs = timeTracking.getElapsedTime(sessionId);
			let loopTasksCompleted = 0;
			let loopTotalInputTokens = 0;
			let loopTotalOutputTokens = 0;
			let loopTotalCost = 0;

			// Cumulative tracking for final Auto Run summary (across all loops)
			let totalInputTokens = 0;
			let totalOutputTokens = 0;
			let totalCost = 0;

			// Track consecutive runs with no task-level progress. The rule itself lives
			// in `shared/autorunStall` because the CLI engine has to give up on a
			// stuck document at exactly the same point this one does.
			// Note: This counter is reset per-document, so stalling one document doesn't affect others
			let consecutiveNoChangeCount = 0;

			// Track stalled documents (document filename -> stall reason)
			const stalledDocuments: Map<string, string> = new Map();

			// Set when an agent writes a `<!-- maestro:halt: reason -->` marker into a
			// document mid-run. A halt aborts the whole playbook immediately: no more
			// tasks in the current document, no remaining documents, no further loop
			// iterations. Mirrors the CLI batch processor so desktop Auto Run honors
			// the same agent-driven early-exit contract. (#231)
			let haltRequest: { document: string; reason: string } | null = null;

			// Set when the run is ended from a pause on an agent error (Abort, Stop or
			// Kill while the error stands). It still counts as stopped everywhere
			// else; Cue's `autorun.completed` reports it as `failed`.
			let endedOnAgentError = false;

			// Track the line of the currently-active HITL gate (null when none).
			// Used to (a) dedupe the sticky toast on Resume-without-tick -
			// pauseBatchOnError fires every iteration that re-detects the same
			// marker, but the user should only see one notification per real
			// gate; and (b) flag that a returning 'resume' action came from a
			// HITL pause so the doc re-read is HITL-scoped and doesn't alter
			// the pre-existing agent_crashed/permission_denied/etc. resume
			// paths.
			let activeHitlGateLine: number | null = null;

			// Track working copies for reset-on-completion documents (original filename -> working copy path)
			// Working copies are stored in /Runs/ and serve as audit logs
			const workingCopies: Map<string, string> = new Map();

			// Helper to add final loop summary (defined here so it has access to tracking vars)
			const addFinalLoopSummary = (exitReason: string) => {
				// AUTORUN LOG: Exit
				window.maestro.logger.autorun(`Auto Run exiting: ${exitReason}`, session.name, {
					reason: exitReason,
					totalTasksCompleted: totalCompletedTasks,
					loopsCompleted: loopIteration + 1,
				});

				if (loopEnabled && (loopTasksCompleted > 0 || loopIteration > 0)) {
					onAddHistoryEntry(
						createLoopSummaryEntry({
							loopIteration,
							loopTasksCompleted,
							loopElapsedMs: Math.max(0, timeTracking.getElapsedTime(sessionId) - loopClockStartMs),
							loopTotalInputTokens,
							loopTotalOutputTokens,
							loopTotalCost,
							sessionCwd: session.cwd,
							sessionId,
							isFinal: true,
							exitReason,
						})
					);
				}
			};

			// Main processing loop (handles loop mode)
			while (true) {
				// Check for stop request
				if (stopRequestedRefs.current[sessionId]) {
					addFinalLoopSummary('Stopped by user');
					break;
				}

				// A resumed pass starts part way through. The documents before its
				// start point were worked before the restart, so the pass counts as
				// productive even if nothing is left to do after it.
				const firstDocIndex = pendingResume?.documentIndex ?? 0;
				const resumeWorkingCopy = pendingResume?.workingCopyPath;
				pendingResume = null;

				// Track if any tasks were processed in this iteration
				let anyTasksProcessedThisIteration = firstDocIndex > 0 || Boolean(resumeWorkingCopy);

				// Process each document in order
				for (let docIndex = firstDocIndex; docIndex < documents.length; docIndex++) {
					// Check for stop request before each document
					if (stopRequestedRefs.current[sessionId]) {
						break;
					}

					const docEntry = documents[docIndex];

					// Read document and count tasks
					let {
						taskCount: remainingTasks,
						content: docContent,
						checkedCount: docCheckedCount,
					} = await readDocAndCountTasks(folderPath, docEntry.filename, sshRemoteId);
					let docTasksTotal = remainingTasks;

					// Handle documents with no unchecked tasks
					if (remainingTasks === 0) {
						// For reset-on-completion documents, check if there are checked tasks that need resetting
						if (docEntry.resetOnCompletion && loopEnabled) {
							// Use docCheckedCount from readDocAndCountTasks instead of calling countCheckedTasks again
							if (docCheckedCount > 0) {
								const resetContent = uncheckAllTasks(docContent);
								await window.maestro.autorun.writeDoc(
									folderPath,
									docEntry.filename + '.md',
									resetContent,
									sshRemoteId
								);
								// Update task count in state
								const resetTaskCount = countUnfinishedTasks(resetContent);
								updateBatchStateAndBroadcastRef.current!(sessionId, (prev) => ({
									...prev,
									[sessionId]: {
										...prev[sessionId],
										totalTasksAcrossAllDocs:
											prev[sessionId].totalTasksAcrossAllDocs + resetTaskCount,
										totalTasks: prev[sessionId].totalTasks + resetTaskCount,
									},
								}));
							}
						}
						continue;
					}

					// Reset stall detection counter for each new document
					consecutiveNoChangeCount = 0;

					// The actual filename to process (may be working copy for reset-on-completion docs)
					let effectiveFilename = docEntry.filename;

					// A run resumed after a restart keeps working in the copy it had
					// already started, so the tasks it checked off there stay done.
					// A missing copy reads as empty and falls through to a fresh one.
					const resumedCopy =
						docEntry.resetOnCompletion && docIndex === firstDocIndex && resumeWorkingCopy
							? await readDocAndCountTasks(folderPath, resumeWorkingCopy, sshRemoteId)
							: null;
					if (resumeWorkingCopy && resumedCopy?.content) {
						workingCopies.set(docEntry.filename, resumeWorkingCopy);
						effectiveFilename = resumeWorkingCopy;
						remainingTasks = resumedCopy.taskCount;
						docContent = resumedCopy.content;
						docCheckedCount = resumedCopy.checkedCount;
						docTasksTotal = remainingTasks;
						noteAutoRunWorkingCopy(sessionId, docIndex, loopIteration, effectiveFilename);
						// This pass had already finished the document before the restart.
						if (remainingTasks === 0) continue;
					} else if (docEntry.resetOnCompletion) {
						// Create working copy for reset-on-completion documents
						// Working copies are stored in /Runs/ and the original is never modified
						try {
							const { workingCopyPath } = await window.maestro.autorun.createWorkingCopy(
								folderPath,
								docEntry.filename,
								loopIteration + 1, // 1-indexed loop number
								sshRemoteId
							);
							workingCopies.set(docEntry.filename, workingCopyPath);
							effectiveFilename = workingCopyPath;
							noteAutoRunWorkingCopy(sessionId, docIndex, loopIteration, workingCopyPath);

							// Re-read the working copy for task counting
							const workingCopyResult = await readDocAndCountTasks(
								folderPath,
								effectiveFilename,
								sshRemoteId
							);
							remainingTasks = workingCopyResult.taskCount;
							docContent = workingCopyResult.content;
							docCheckedCount = workingCopyResult.checkedCount;
							docTasksTotal = remainingTasks;
						} catch (err) {
							logger.error(
								`[BatchProcessor] Failed to create working copy for ${docEntry.filename}:`,
								undefined,
								err
							);
							// Continue with original document as fallback
						}
					}

					// AUTORUN LOG: Document processing
					window.maestro.logger.autorun(`Processing document: ${docEntry.filename}`, session.name, {
						document: docEntry.filename,
						tasksRemaining: remainingTasks,
						loopNumber: loopIteration + 1,
					});

					// Update state to show current document
					updateBatchStateAndBroadcastRef.current!(sessionId, (prev) => ({
						...prev,
						[sessionId]: {
							...prev[sessionId],
							currentDocumentIndex: docIndex,
							currentDocTasksTotal: docTasksTotal,
							currentDocTasksCompleted: 0,
						},
					}));

					let docTasksCompleted = 0;
					let skipCurrentDocumentAfterError = false;
					// The programme's act for this document: its active time, its turns,
					// and what the agent said each finished task did (the notes). The time
					// is read off the run's own clock, the one its running time comes from,
					// so an act stops counting while the run is parked on an error (a
					// usage limit can park it for hours) and never outgrows the run.
					const actClockStartMs = timeTracking.getElapsedTime(sessionId);
					let actTurns = 0;
					const actHighlights: string[] = [];

					// Process tasks in this document until none remain
					while (remainingTasks > 0) {
						// Check for stop request before each task
						if (stopRequestedRefs.current[sessionId]) {
							break;
						}

						// Pause processing until the user resolves the error state
						const errorResolution = errorResolutionRefs.current[sessionId];
						if (errorResolution) {
							const pausedOnAgentError = isAutoRunPausedOnAgentError(sessionId);
							const action = await errorResolution.promise;
							delete errorResolutionRefs.current[sessionId];

							if (action === 'abort') {
								stopRequestedRefs.current[sessionId] = true;
								endedOnAgentError = pausedOnAgentError;
								break;
							}

							if (action === 'skip-document') {
								skipCurrentDocumentAfterError = true;
								break;
							}

							// HITL-scoped resume: when the pause we're resuming from was a
							// HITL gate, re-read the document so the next iteration's gate
							// check (and processTask) see whatever the user did during
							// the pause - most importantly, ticking the human-approval
							// checkbox. Without this the in-memory `docContent` still
							// contains the unchecked task and we'd re-pause forever.
							//
							// Other resume types (agent_crashed, permission_denied, …)
							// keep their pre-PR behavior of continuing with in-memory
							// content, and an I/O failure here (file deleted, SSH
							// dropped) is logged but doesn't crash the run.
							if (activeHitlGateLine !== null) {
								try {
									let resumed = await readDocAndCountTasks(
										folderPath,
										effectiveFilename,
										sshRemoteId
									);
									// Resume on a gate means the person did the step. If they did
									// not tick a box themselves, write one, or the gate check below
									// finds the same gate and pauses again.
									const acknowledged = acknowledgeHitlGate(resumed.content);
									if (acknowledged !== null) {
										await window.maestro.autorun.writeDoc(
											folderPath,
											effectiveFilename + '.md',
											acknowledged,
											sshRemoteId
										);
										resumed = await readDocAndCountTasks(
											folderPath,
											effectiveFilename,
											sshRemoteId
										);
									}
									remainingTasks = resumed.taskCount;
									docCheckedCount = resumed.checkedCount;
									docContent = resumed.content;
								} catch (rereadErr) {
									logger.warn(
										`[BatchProcessor] HITL resume re-read failed for ${effectiveFilename}; continuing with in-memory content:`,
										undefined,
										rereadErr
									);
								}
								if (remainingTasks === 0) break;
							}
						}

						// HITL gate detection: if the document has a HITL marker positioned
						// before the next unchecked task with no intervening checked task,
						// pause the run via the existing error-resolution infrastructure.
						// Re-uses `pauseBatchOnError` so the AutoRunErrorBanner ("Resume" /
						// "Abort Run") just works without new UI plumbing.
						const hitlGate = findPendingHitlGate(docContent);
						if (hitlGate) {
							const hitlError: AgentError = {
								type: 'hitl_gate',
								message: hitlGate.artifact
									? `${hitlGate.reason} (artifact: ${hitlGate.artifact})`
									: hitlGate.reason,
								recoverable: true,
								agentId: session.toolType,
								sessionId,
								timestamp: Date.now(),
							};
							pauseBatchOnError(sessionId, hitlError, docIndex);

							// Dedupe: only fire the user-facing toast the first time we
							// pause at a given gate. Resume-without-tick re-runs this
							// detection on the next iteration, but the user already has
							// the same banner up - stacking another sticky toast each
							// time would force them to clear N notifications.
							const isNewGate = activeHitlGateLine !== hitlGate.line;
							activeHitlGateLine = hitlGate.line;

							if (isNewGate) {
								window.maestro.logger.autorun(
									`HITL gate reached: ${hitlGate.reason}`,
									session.name,
									{
										document: docEntry.filename,
										reason: hitlGate.reason,
										artifact: hitlGate.artifact,
										markerLine: hitlGate.line,
									}
								);

								// Sticky toast - the user must acknowledge a review gate,
								// so it should not auto-dismiss. Click jumps to the agent
								// so the user can see the AutoRunErrorBanner with the
								// Resume/Abort buttons.
								notifyToast({
									type: 'info',
									title: 'Auto Run paused for review',
									message: hitlGate.artifact
										? `${docEntry.filename}: ${hitlGate.reason} - review ${hitlGate.artifact}`
										: `${docEntry.filename}: ${hitlGate.reason}`,
									project: session.name,
									sessionId,
									dismissible: true,
								});
							}

							// Next loop iteration's await-on-errorResolution block handles
							// the actual wait - keeps the pause control flow in one place.
							continue;
						}

						// No pending gate - clear the active-gate marker so a future
						// gate on a different line is treated as a fresh notification.
						activeHitlGateLine = null;

						// Work an earlier task delegated must finish before this one
						// starts: this task may be the one that integrates it.
						const delegated = await awaitDelegationsBeforeTurn(delegationRunId, delegationWait);
						if (delegated.stopped) break;
						const delegationResults = [...carriedDelegationResults, ...delegated.results];
						carriedDelegationResults = [];

						// Use extracted document processor hook for task processing
						// This handles: template substitution, document expansion, agent spawning,
						// session registration, re-reading document, and synopsis generation

						// Poll only the currently-processing document. Other documents in the
						// playbook can't change during this task - the agent is working on
						// docEntry - so snapshot their counts once and reuse them across ticks.
						const progressPoll = createProgressPoll({
							documents,
							docEntry,
							folderPath,
							sshRemoteId,
							sessionId,
							intervalMs: AUTO_RUN_PROGRESS_POLL_INTERVAL_MS,
							readDocAndCountTasks,
							updateBatchState: (sid, updater, immediate) =>
								updateBatchStateAndBroadcastRef.current!(sid, updater, immediate),
							getSessions,
							onUpdateSession,
							updateTaskCount: (filename, completed, total) =>
								useBatchStore.getState().updateTaskCount(filename, completed, total),
						});
						await progressPoll.start();

						// Consumed here rather than inside processTask so the take
						// happens exactly once per dispatch: a note the operator sends
						// after this line belongs to the NEXT task, not to a prompt that
						// has already been built. Held outside the try so a task that
						// throws can still report back to the notes it took.
						const steeringNotes = takeSteeringNotesForDispatch(sessionId);

						try {
							const taskResult = await documentProcessor.processTask(
								{
									folderPath,
									session,
									gitBranch,
									groupName,
									loopIteration: loopIteration + 1, // 1-indexed
									effectiveCwd,
									customPrompt: prompt,
									taskSelectionMode,
									sshRemoteId,
									runOverrides,
									steeringNotes,
									autoRunId: delegationRunId,
									delegationResults,
								},
								effectiveFilename, // Use working copy path for reset-on-completion docs
								docCheckedCount,
								remainingTasks,
								docContent,
								{
									onSpawnAgent,
								}
							);

							progressPoll.stop();
							if (!taskResult.success) carriedDelegationResults = delegationResults;

							// Bring the task's reply back to the notes it was steered by.
							recordSteeringResponse(sessionId, steeringNotes, {
								summary: taskResult.shortSummary,
								text: taskResult.fullSynopsis,
								success: taskResult.success,
							});

							// Track agent session IDs
							if (taskResult.agentSessionId) {
								agentSessionIds.push(taskResult.agentSessionId);
							}

							anyTasksProcessedThisIteration = true;

							// Extract results from processTask
							const {
								tasksCompletedThisRun,
								addedUncheckedTasks,
								newRemainingTasks,
								documentChanged,
								newCheckedCount,
								shortSummary,
								fullSynopsis,
								usageStats,
								contextUsage,
								elapsedTimeMs,
								agentSessionId,
								success,
								errorKind,
							} = taskResult;

							// Detect stalling via task-count invariance: if no tasks were checked off AND
							// the set of tasks didn't change (none added, none removed), the agent made
							// no real progress this iteration. This ignores prose/addendum churn in the
							// document - an agent writing "why I did nothing" into the file doesn't
							// count as progress.
							const prevCheckedCount = docCheckedCount;
							const prevUncheckedCount = remainingTasks;
							const checkedCountChanged = newCheckedCount !== prevCheckedCount;
							const uncheckedCountChanged = newRemainingTasks !== prevUncheckedCount;
							const prevNoChangeCount = consecutiveNoChangeCount;
							const beforeLen = docContent?.length ?? 0;
							const afterLen = taskResult.contentAfterTask?.length ?? 0;
							const byteDelta = afterLen - beforeLen;

							// Watchdog failures indicate the agent hung or blew past its time budget,
							// so skip the heuristic and terminate this document immediately.
							const isWatchdogFailure =
								errorKind === 'watchdog-stalled' || errorKind === 'watchdog-timeout';
							const stall = evaluateStall({
								before: { checked: prevCheckedCount, unchecked: prevUncheckedCount },
								after: { checked: newCheckedCount, unchecked: newRemainingTasks },
								consecutiveNoChangeCount,
								watchdogFailure: isWatchdogFailure,
							});
							const taskSetChanged = stall.taskSetChanged;
							consecutiveNoChangeCount = stall.consecutiveNoChangeCount;

							// AUTORUN LOG: stall detection trace - logged every iteration so field
							// reports can reconstruct why the counter did or did not increment.
							// `appendOnlyNoProgress` flags the "agent appended explanation text instead
							// of doing work" pattern: doc bytes grew but the task set is unchanged.
							window.maestro.logger.autorun(
								`Stall trace: ${docEntry.filename} iter=${loopIteration + 1} counter=${prevNoChangeCount}->${consecutiveNoChangeCount}/${MAX_CONSECUTIVE_NO_CHANGES}`,
								session.name,
								{
									document: docEntry.filename,
									loopNumber: loopIteration + 1,
									documentChanged,
									tasksCompletedThisRun,
									prevCheckedCount,
									newCheckedCount,
									prevUncheckedCount,
									newUncheckedCount: newRemainingTasks,
									checkedCountChanged,
									uncheckedCountChanged,
									taskSetChanged,
									contentLenBefore: beforeLen,
									contentLenAfter: afterLen,
									byteDelta,
									counterBefore: prevNoChangeCount,
									counterAfter: consecutiveNoChangeCount,
									maxNoChange: MAX_CONSECUTIVE_NO_CHANGES,
									appendOnlyNoProgress:
										documentChanged &&
										tasksCompletedThisRun === 0 &&
										!taskSetChanged &&
										byteDelta > 0,
									success,
								}
							);

							// Update counters
							actTurns++;
							docTasksCompleted += tasksCompletedThisRun;
							totalCompletedTasks += tasksCompletedThisRun;
							loopTasksCompleted += tasksCompletedThisRun;
							if (success && tasksCompletedThisRun > 0 && shortSummary) {
								actHighlights.push(shortSummary);
							}

							// Task-boundary checkpoint, when the user has asked for one
							// (off by default). Awaited so the snapshot describes the tree
							// as the task left it rather than racing the next task's edits,
							// and deliberately not guarded by `success`: a task that failed
							// halfway is exactly the state worth being able to return to.
							// Never throws - see autoRunCheckpoint.ts.
							// The turn's end is read first: the stats row below dates the
							// turn from it, and the checkpoint can take a while.
							const turnEndedAt = Date.now();
							if (tasksCompletedThisRun > 0) {
								// In the run's abort scope: a force-stop does not wait for it, so this
								// loop cannot carry on later beside a new run.
								await untilAutoRunTurnAborted(
									sessionId,
									() =>
										maybeCheckpointAfterTask({
											cwd: effectiveCwd,
											sshRemoteId,
											// The agent's own remote path only applies to its own
											// checkout; a worktree's cwd is already the remote path.
											remoteCwd:
												effectiveCwd === session.cwd ? resolveGitRemoteCwd(session) : undefined,
											sessionName: session.name,
											documentName: docEntry.filename,
											taskNumber: totalCompletedTasks,
											taskSummary: shortSummary || undefined,
										}),
									() => ({ taken: false })
								);
							}

							// Record this agent TURN in the stats database (if stats tracking
							// is active). Every invocation is recorded, including turns that
							// ticked no checkbox, so the dashboard's turn durations and
							// time-of-day chart see stalled turns too; checkbox counts come
							// from the run row, not from here.
							if (statsAutoRunId) {
								try {
									await window.maestro.stats.recordAutoTask({
										autoRunSessionId: statsAutoRunId,
										sessionId: sessionId,
										agentType: session.toolType,
										taskIndex: agentTurnIndex++, // 0-indexed turn within the run
										taskContent: shortSummary || undefined,
										startTime: turnEndedAt - elapsedTimeMs,
										duration: elapsedTimeMs,
										success: success,
									});
								} catch (statsError) {
									// Don't fail the batch if stats tracking fails
									logger.warn(
										'[BatchProcessor] Failed to record task stats:',
										undefined,
										statsError
									);
								}
							}

							// Track token usage for loop summary and cumulative totals
							if (usageStats) {
								loopTotalInputTokens += usageStats.inputTokens || 0;
								loopTotalOutputTokens += usageStats.outputTokens || 0;
								loopTotalCost += usageStats.totalCostUsd || 0;
								// Also track cumulative totals for final summary
								totalInputTokens += usageStats.inputTokens || 0;
								totalOutputTokens += usageStats.outputTokens || 0;
								totalCost += usageStats.totalCostUsd || 0;
							}

							// Update Symphony contribution with real-time progress (only while
							// the Symphony Encore Feature is on - a disabled feature has no
							// footprint, so no IPC either).
							if (
								session.symphonyMetadata?.isSymphonySession &&
								useSettingsStore.getState().encoreFeatures?.symphony === true
							) {
								window.maestro.symphony
									.updateStatus({
										contributionId: session.symphonyMetadata.contributionId,
										progress: {
											totalDocuments: documents.length,
											completedDocuments: docIndex,
											totalTasks: initialTotalTasks,
											completedTasks: totalCompletedTasks,
											currentDocument: docEntry.filename,
										},
										tokenUsage: {
											inputTokens: totalInputTokens,
											outputTokens: totalOutputTokens,
											estimatedCost: totalCost,
										},
										timeSpent: timeTracking.getElapsedTime(sessionId),
									})
									.catch((err: unknown) => {
										logger.warn(
											'[BatchProcessor] Failed to update Symphony progress:',
											undefined,
											err
										);
									});
							}

							// Track non-reset document completions for loop exit logic
							// (This tracking is intentionally a no-op for now - kept for future loop mode enhancements)
							void (!docEntry.resetOnCompletion ? tasksCompletedThisRun : 0);

							// Update progress state for current document
							if (addedUncheckedTasks > 0) {
								docTasksTotal += addedUncheckedTasks;
							}

							// Recount all documents to get accurate total
							// Tasks in one document can create tasks in other documents,
							// so delta-based tracking on just the current doc is insufficient
							let recountedTotal = 0;
							let recountedChecked = 0;
							for (const doc of documents) {
								const { taskCount, checkedCount } = await readDocAndCountTasks(
									folderPath,
									doc.filename,
									sshRemoteId
								);
								recountedTotal += taskCount + checkedCount;
								recountedChecked += checkedCount;
							}

							updateBatchStateAndBroadcastRef.current!(sessionId, (prev) => {
								const prevState = prev[sessionId] || DEFAULT_BATCH_STATE;
								const nextTotalAcrossAllDocs = Math.max(0, recountedTotal);
								const nextTotalTasks = Math.max(0, recountedTotal);

								return {
									...prev,
									[sessionId]: {
										...prevState,
										currentDocTasksCompleted: docTasksCompleted,
										currentDocTasksTotal: docTasksTotal,
										completedTasksAcrossAllDocs: recountedChecked,
										totalTasksAcrossAllDocs: nextTotalAcrossAllDocs,
										// Accumulate actual task duration (most accurate work time tracking)
										cumulativeTaskTimeMs: (prevState.cumulativeTaskTimeMs || 0) + elapsedTimeMs,
										// Legacy fields
										completedTasks: totalCompletedTasks,
										totalTasks: nextTotalTasks,
										currentTaskIndex: totalCompletedTasks,
										sessionIds: [...(prevState?.sessionIds || []), agentSessionId || ''],
									},
								};
							});

							// Add history entry. Await the write so the final cumulative
							// aggregation sees the latest task before writing the summary.
							try {
								await onAddHistoryEntry({
									type: 'AUTO',
									timestamp: Date.now(),
									summary: shortSummary,
									fullResponse: fullSynopsis,
									agentSessionId,
									projectPath: effectiveCwd,
									sessionId: sessionId,
									success,
									usageStats,
									contextUsage,
									elapsedTimeMs,
									completedTaskCount: tasksCompletedThisRun,
								});
							} catch (historyError) {
								logger.warn('[BatchProcessor] Failed to add task history entry:', undefined, {
									sessionId,
									error: historyError,
								});
							}

							// Optional per-task inbox entries never alter the existing popup/audio policy.
							if (useSettingsStore.getState().notificationHistoryAutoRunTasks) {
								notifyToast({
									type: success ? 'success' : 'error',
									title: success ? 'Auto Run task complete' : 'Auto Run task failed',
									message: fullSynopsis || shortSummary,
									project: session.name,
									agentSessionId,
									sessionId,
									taskDuration: elapsedTimeMs,
									historyOnly: true,
								});
							}

							// Speak the synopsis via TTS if audio feedback is enabled
							// Use refs to get latest setting values (user may toggle mid-run)
							if (
								audioFeedbackEnabledRef.current &&
								audioFeedbackCommandRef.current &&
								shortSummary
							) {
								window.maestro.notification
									.speak(shortSummary, audioFeedbackCommandRef.current)
									.catch((err) => {
										logger.error('[BatchProcessor] Failed to speak synopsis:', undefined, err);
									});
							}

							// Check if we've hit the stalling threshold for this document
							if (stall.stalled) {
								const stallReason =
									stall.reason ?? describeStall(consecutiveNoChangeCount, isWatchdogFailure);

								// Track this document as stalled
								stalledDocuments.set(docEntry.filename, stallReason);

								// AUTORUN LOG: Document stalled
								window.maestro.logger.autorun(
									`Document stalled: ${docEntry.filename}`,
									session.name,
									{
										document: docEntry.filename,
										reason: stallReason,
										remainingTasks: newRemainingTasks,
										loopNumber: loopIteration + 1,
									}
								);

								// Whether another playbook document follows this one. `documents.length > 1`
								// was wrong for the last doc in a multi-doc run - it would tell the
								// user we were skipping to the next document when the batch was
								// actually about to end.
								const hasNextDocument = docIndex < documents.length - 1;

								// Add a history entry specifically for this stalled document
								const stallExplanation = [
									`**Document Stalled: ${docEntry.filename}**`,
									'',
									`The AI agent ran ${consecutiveNoChangeCount} times on this document but made no task-level progress:`,
									`- No tasks were checked off`,
									`- No tasks were added or removed`,
									'',
									`**What this means:**`,
									`The remaining tasks in this document may be:`,
									`- Already complete (but not checked off)`,
									`- Unclear or ambiguous for the AI to act on`,
									`- Dependent on external factors or manual intervention`,
									`- Outside the scope of what the AI can accomplish`,
									'',
									`**Remaining unchecked tasks:** ${newRemainingTasks}`,
									'',
									hasNextDocument
										? `Skipping to the next document in the playbook...`
										: `No more documents to process.`,
								].join('\n');

								onAddHistoryEntry({
									type: 'AUTO',
									timestamp: Date.now(),
									summary: `Document stalled: ${docEntry.filename} (${newRemainingTasks} tasks remaining)`,
									fullResponse: stallExplanation,
									projectPath: effectiveCwd,
									sessionId: sessionId,
									success: false, // Mark as unsuccessful since we couldn't complete
								});

								// Surface the stall in a toast so the user sees it without having to
								// open the history panel - pre-toast, silent stalls (token exhaustion,
								// watchdog timeouts, agents that loop writing "I did nothing" notes)
								// could go unnoticed for hours. Yellow/warning conveys "we noticed
								// something is wrong and stopped this doc," click jumps to the session.
								notifyToast({
									type: 'warning',
									title: isWatchdogFailure ? 'Auto Run agent stalled' : 'Auto Run document stalled',
									message: hasNextDocument
										? `${docEntry.filename}: ${newRemainingTasks} task${newRemainingTasks === 1 ? '' : 's'} remaining. Skipping to next document.`
										: `${docEntry.filename}: ${newRemainingTasks} task${newRemainingTasks === 1 ? '' : 's'} remaining. No more documents to process.`,
									project: session.name,
									sessionId,
								});

								// Skip to the next document instead of breaking the entire batch
								break; // Break out of the inner while loop for this document
							}

							docCheckedCount = newCheckedCount;
							remainingTasks = newRemainingTasks;
							docContent = taskResult.contentAfterTask;

							// Halt marker: the agent can write `<!-- maestro:halt: reason -->`
							// into the document to stop the whole run now. Checked on the
							// post-task content (after the synopsis/history for this task was
							// already recorded above) so the work that led to the halt is still
							// captured. Breaks the task loop; the document and outer loops below
							// pick up `haltRequest` and finalize. (#231)
							const haltMarker = detectHaltMarker(taskResult.contentAfterTask);
							if (haltMarker.halted) {
								haltRequest = {
									document: docEntry.filename,
									reason: haltMarker.reason || 'Halted by agent',
								};
								window.maestro.logger.autorun('Auto Run halted by agent', session.name, {
									document: docEntry.filename,
									reason: haltRequest.reason,
									loopNumber: loopIteration + 1,
								});
								break;
							}
						} catch (error) {
							progressPoll.stop();
							carriedDelegationResults = delegationResults;
							logger.error(
								`[BatchProcessor] Error running task in ${docEntry.filename} for session ${sessionId}:`,
								undefined,
								error
							);
							recordSteeringResponse(sessionId, steeringNotes, {
								summary: `[${docEntry.filename}] Task failed`,
								text: error instanceof Error ? error.message : String(error),
								success: false,
							});

							// Check if an error resolution promise was created (e.g., by onAgentError → pauseBatchOnError)
							// This handles the case where the agent error (e.g., context limit) triggered a pause,
							// but processTask threw before the next loop iteration could check for it.
							const postTaskErrorResolution = errorResolutionRefs.current[sessionId];
							if (postTaskErrorResolution) {
								const pausedOnAgentError = isAutoRunPausedOnAgentError(sessionId);
								const action = await postTaskErrorResolution.promise;
								delete errorResolutionRefs.current[sessionId];

								if (action === 'abort') {
									stopRequestedRefs.current[sessionId] = true;
									endedOnAgentError = pausedOnAgentError;
									break;
								}

								if (action === 'skip-document') {
									skipCurrentDocumentAfterError = true;
									break;
								}

								// 'resume' - re-read document to get accurate task count before continuing
								const {
									taskCount,
									checkedCount,
									content: freshContent,
								} = await readDocAndCountTasks(folderPath, effectiveFilename, sshRemoteId);
								remainingTasks = taskCount;
								docCheckedCount = checkedCount;
								docContent = freshContent;
								continue;
							}

							// No error resolution pending - continue to next task on error
							remainingTasks--;
						}
					}

					// Close this document's act, however the loop above ended. The file
					// is read once more for what is left: the counters can be off after
					// an error the user skipped past, and the act names the first undone task.
					if (actTurns > 0) {
						let undoneTasks: string[] = [];
						let heading: string | undefined;
						try {
							const { content: actEndContent } = await readDocAndCountTasks(
								folderPath,
								effectiveFilename,
								sshRemoteId
							);
							undoneTasks = listUncheckedTaskTexts(actEndContent);
							heading = firstMarkdownHeading(actEndContent);
						} catch (readError) {
							logger.warn('[BatchProcessor] Failed to read document for programme:', undefined, {
								document: docEntry.filename,
								error: readError,
							});
						}
						programmeLedger.recordDocument(docEntry.filename, {
							elapsedMs: Math.max(0, timeTracking.getElapsedTime(sessionId) - actClockStartMs),
							tasksCompleted: docTasksCompleted,
							undoneTasks,
							heading,
							highlights: actHighlights,
						});
					}

					// Check for stop request before moving to next document
					if (stopRequestedRefs.current[sessionId]) {
						break;
					}

					// An agent halted the run from inside this document - skip any remaining
					// documents and let the outer loop finalize. (#231)
					if (haltRequest) {
						break;
					}

					// Skip document handling if this document stalled (it didn't complete normally)
					if (stalledDocuments.has(docEntry.filename)) {
						// Working copy approach: stalled working copy stays in /Runs/ as audit log
						// Original document is untouched, so nothing to restore
						workingCopies.delete(docEntry.filename);
						// Reset consecutive no-change counter for next document
						consecutiveNoChangeCount = 0;
						continue;
					}

					if (skipCurrentDocumentAfterError) {
						// Working copy approach: errored working copy stays in /Runs/ as audit log
						// Original document is untouched, so nothing to restore
						workingCopies.delete(docEntry.filename);
						continue;
					}

					// Document complete - for reset-on-completion docs, original is untouched
					// Working copy in /Runs/ serves as the audit log of this loop's work
					if (docEntry.resetOnCompletion && docTasksCompleted > 0) {
						// AUTORUN LOG: Document loop completed
						window.maestro.logger.autorun(
							`Document loop completed: ${docEntry.filename}`,
							session.name,
							{
								document: docEntry.filename,
								workingCopy: workingCopies.get(docEntry.filename),
								tasksCompleted: docTasksCompleted,
								loopNumber: loopIteration + 1,
							}
						);

						// For loop mode, re-count tasks in the original document for next iteration
						// (original is unchanged, so it still has all unchecked tasks)
						if (loopEnabled) {
							const { taskCount: resetTaskCount } = await readDocAndCountTasks(
								folderPath,
								docEntry.filename,
								sshRemoteId
							);
							updateBatchStateAndBroadcastRef.current!(sessionId, (prev) => ({
								...prev,
								[sessionId]: {
									...prev[sessionId],
									totalTasksAcrossAllDocs: prev[sessionId].totalTasksAcrossAllDocs + resetTaskCount,
									totalTasks: prev[sessionId].totalTasks + resetTaskCount,
								},
							}));
						}

						// Clear tracking - working copy stays in /Runs/ as audit log
						workingCopies.delete(docEntry.filename);
					} else if (docEntry.resetOnCompletion) {
						// Document had reset enabled but no tasks were completed
						// Working copy still serves as record of the attempt
						workingCopies.delete(docEntry.filename);
					}
				}

				// An agent halted the run from inside a document - stop looping entirely,
				// record the terminal reason in run history, and surface a toast so the
				// user sees why Auto Run ended without opening the History panel. (#231)
				if (haltRequest) {
					addFinalLoopSummary(`Halted by agent: ${haltRequest.reason}`);
					notifyToast({
						color: 'theme',
						title: 'Auto Run halted by agent',
						message: haltRequest.reason,
						project: session.name,
						sessionId,
					});
					break;
				}

				// Note: We no longer break immediately when a document stalls.
				// Individual documents that stall are skipped, and we continue processing other documents.
				// The stalledDocuments map tracks which documents stalled for the final summary.

				// Check if we should continue looping
				if (!loopEnabled) {
					// No loop mode - we're done after one pass
					// AUTORUN LOG: Exit (non-loop mode)
					window.maestro.logger.autorun(`Auto Run completed (single pass)`, session.name, {
						reason: 'Single pass completed',
						totalTasksCompleted: totalCompletedTasks,
						loopsCompleted: 1,
					});
					break;
				}

				// Check if we've hit the max loop limit
				if (maxLoops !== null && maxLoops !== undefined && loopIteration + 1 >= maxLoops) {
					addFinalLoopSummary(`Reached max loop limit (${maxLoops})`);
					break;
				}

				// Check for stop request after full pass
				if (stopRequestedRefs.current[sessionId]) {
					addFinalLoopSummary('Stopped by user');
					break;
				}

				// Safety check: if we didn't process ANY tasks this iteration, exit to avoid infinite loop
				if (!anyTasksProcessedThisIteration) {
					addFinalLoopSummary('No tasks processed this iteration');
					break;
				}

				// Loop mode: check if we should continue looping
				// Check if there are any non-reset documents in the playbook
				const hasAnyNonResetDocs = documents.some((doc) => !doc.resetOnCompletion);

				if (hasAnyNonResetDocs) {
					// If we have non-reset docs, only continue if they have remaining tasks
					let anyNonResetDocsHaveTasks = false;
					for (const doc of documents) {
						if (doc.resetOnCompletion) continue;

						const { taskCount } = await readDocAndCountTasks(folderPath, doc.filename, sshRemoteId);
						if (taskCount > 0) {
							anyNonResetDocsHaveTasks = true;
							break;
						}
					}

					if (!anyNonResetDocsHaveTasks) {
						addFinalLoopSummary('All tasks completed');
						break;
					}
				}
				// If all documents are reset docs, we continue looping (maxLoops check above will stop us)

				// Re-scan all documents to get fresh task counts for next loop (tasks may have been added/removed)
				let newTotalTasks = 0;
				for (const doc of documents) {
					const { taskCount } = await readDocAndCountTasks(folderPath, doc.filename, sshRemoteId);
					newTotalTasks += taskCount;
				}

				// Capture completed-loop metrics before resetting counters
				const completedLoopNumber = loopIteration + 1;
				const completedLoopTasks = loopTasksCompleted;

				// Add loop summary history entry via the shared helper, augmented
				// with the next-loop recount so the format stays in sync with the
				// final-loop entry produced by addFinalLoopSummary above.
				onAddHistoryEntry(
					createLoopSummaryEntry({
						loopIteration,
						loopTasksCompleted: completedLoopTasks,
						loopElapsedMs: Math.max(0, timeTracking.getElapsedTime(sessionId) - loopClockStartMs),
						loopTotalInputTokens,
						loopTotalOutputTokens,
						loopTotalCost,
						sessionCwd: session.cwd,
						sessionId,
						isFinal: false,
						tasksDiscoveredForNextLoop: newTotalTasks,
					})
				);

				// Reset per-loop tracking for next iteration
				loopClockStartMs = timeTracking.getElapsedTime(sessionId);
				loopTasksCompleted = 0;
				loopTotalInputTokens = 0;
				loopTotalOutputTokens = 0;
				loopTotalCost = 0;

				// AUTORUN LOG: Loop completion
				window.maestro.logger.autorun(`Loop ${completedLoopNumber} completed`, session.name, {
					loopNumber: completedLoopNumber,
					tasksCompleted: completedLoopTasks,
					tasksForNextLoop: newTotalTasks,
				});

				// Continue looping
				loopIteration++;

				updateBatchStateAndBroadcastRef.current!(sessionId, (prev) => ({
					...prev,
					[sessionId]: {
						...prev[sessionId],
						loopIteration,
						totalTasksAcrossAllDocs: newTotalTasks + prev[sessionId].completedTasksAcrossAllDocs,
						totalTasks: newTotalTasks + prev[sessionId].completedTasks,
					},
				}));
			}

			// Delegated work still running after the last task is waited for, and
			// whatever no task received is recorded, so the run's History says what
			// its delegates did.
			const lateDelegations = await settleDelegationsAtRunEnd(delegationRunId, delegationWait);
			endAutoRunDelegations(delegationRunId);
			if (lateDelegations.length > 0) {
				void onAddHistoryEntry({
					type: 'AUTO',
					timestamp: Date.now(),
					summary: `${lateDelegations.length} delegated ${lateDelegations.length === 1 ? 'task' : 'tasks'} finished after the last task`,
					fullResponse: formatDelegationHistory(lateDelegations),
					projectPath: effectiveCwd,
					sessionId,
					success: lateDelegations.every((d) => d.status === 'completed'),
				});
			}

			// Working copy approach: no cleanup needed
			// - Original documents are never modified
			// - Working copies in /Runs/ serve as audit logs and are kept
			// - User can delete them manually if desired

			// Create PR if worktree was used, PR creation is enabled, and not stopped
			const wasStopped = stopRequestedRefs.current[sessionId] || false;
			const sessionName = session.name || session.cwd.split('/').pop() || 'Unknown';
			if (
				worktreeActive &&
				worktree?.createPROnCompletion &&
				!wasStopped &&
				totalCompletedTasks > 0 &&
				worktreePath
			) {
				// For worktree-dispatched runs, the main repo is the parent session's cwd
				const parentSession = config.worktreeTarget
					? getSessions().find((s) => s.id === session.parentSessionId)
					: undefined;
				const mainRepoCwd = parentSession?.cwd || session.cwd;
				// config.worktree never carries the SSH remote; without it the push runs locally
				const prSshRemoteId = sshRemoteId || getSessionSshRemoteId(parentSession);

				const prResult = await worktreeManager.createPR({
					worktreePath,
					mainRepoCwd,
					worktree: { ...worktree, sshRemoteId: prSshRemoteId },
					documents,
					totalCompletedTasks,
				});

				if (onPRResult) {
					onPRResult({
						sessionId,
						sessionName,
						success: prResult.success,
						prUrl: prResult.prUrl,
						error: prResult.error,
					});
				}

				// Record PR result in history so it's visible in the worktree agent's history panel.
				// A failed push's error is its whole pre-push log (megabytes), so the
				// summary takes one line of it and the full text stays in fullResponse.
				onAddHistoryEntry({
					type: 'AUTO',
					timestamp: Date.now(),
					summary: prResult.success
						? `PR created: ${prResult.prUrl}`
						: `PR creation failed: ${historySummaryLine(prResult.error || 'Unknown error')}`,
					fullResponse: prResult.success
						? `**Pull Request Created**\n\n- **URL:** ${prResult.prUrl}\n- **Branch:** \`${worktreeBranch}\`\n- **Target:** \`${prResult.targetBranch || 'unknown'}\`\n- **Tasks Completed:** ${totalCompletedTasks}`
						: `**Pull Request Creation Failed**\n\n- **Error:** ${prResult.error || 'Unknown error'}\n- **Branch:** \`${worktreeBranch}\`\n- **Target:** \`${prResult.targetBranch || 'unknown'}\``,
					projectPath: worktreePath,
					sessionId,
					success: prResult.success,
				});
			}

			// The run is over however it got here (finished, stopped, halted). Any
			// pending auto-resume must not fire into a loop that no longer exists,
			// and the attempt count is spent - the ERR badge clears with it.
			clearAutoResume(sessionId);

			// Add final Auto Run summary entry
			// Calculate visibility-aware elapsed time using the extracted time tracking hook
			// (excludes time when laptop was sleeping/suspended)
			const totalElapsedMs = timeTracking.getElapsedTime(sessionId);
			let finalTotals = {
				totalCompletedTasks,
				totalElapsedMs,
				totalInputTokens,
				totalOutputTokens,
				totalCost,
			};

			try {
				const historyEntries = await window.maestro.history.getAll(undefined, sessionId);
				finalTotals = mergeFinalSummaryTotals(
					finalTotals,
					aggregateAutoRunHistoryTotals(historyEntries)
				);
			} catch (historyError) {
				logger.warn('[BatchProcessor] Failed to aggregate Auto Run history totals:', undefined, {
					sessionId,
					error: historyError,
				});
			}

			const {
				summary: finalSummary,
				details: finalDetails,
				isSuccess,
			} = buildFinalSummary({
				wasStopped,
				totalCompletedTasks: finalTotals.totalCompletedTasks,
				totalElapsedMs: finalTotals.totalElapsedMs,
				stalledDocuments,
				documents,
				loopEnabled,
				loopIteration,
				totalInputTokens: finalTotals.totalInputTokens,
				totalOutputTokens: finalTotals.totalOutputTokens,
				totalCost: finalTotals.totalCost,
				autoRunStats: autoRunStats ?? useSettingsStore.getState().autoRunStats,
			});

			// Claim the flush state: if killBatchRun already flushed, skip the history + stats
			// writes here to avoid clobbering recorded duration with a stale/zero value.
			const alreadyFlushed = claimFlushState(autoRunFlushStateRefs, sessionId) === null;

			// The final entry's id is minted here so the finished notice can open
			// this run's programme by id.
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
						sessionId, // Include sessionId so the summary appears in session's history
						success: isSuccess,
						elapsedTimeMs: finalTotals.totalElapsedMs,
						usageStats:
							finalTotals.totalInputTokens > 0 || finalTotals.totalOutputTokens > 0
								? {
										inputTokens: finalTotals.totalInputTokens,
										outputTokens: finalTotals.totalOutputTokens,
										cacheReadInputTokens: 0,
										cacheCreationInputTokens: 0,
										totalCostUsd: finalTotals.totalCost,
										contextWindow: 0,
									}
								: undefined,
						achievementAction: 'openAbout', // Enable clickable link to achievements panel
					});
				} catch {
					// Ignore history errors
				}

				// End stats tracking for this Auto Run session
				if (statsAutoRunId) {
					try {
						// A looping run ticks the same checkboxes once per loop, so its
						// completions can pass the start-time total; report the larger
						// figure (the same one the run's own summary shows).
						await window.maestro.stats.endAutoRun(
							statsAutoRunId,
							finalTotals.totalElapsedMs,
							finalTotals.totalCompletedTasks,
							Math.max(initialTotalTasks, finalTotals.totalCompletedTasks)
						);
					} catch (statsError) {
						// Don't fail cleanup if stats tracking fails
						logger.warn('[BatchProcessor] Failed to end stats tracking:', undefined, statsError);
					}
				}
			}

			// Critical: Always flush debounced updates and dispatch COMPLETE_BATCH to clean up state.
			// These operations are safe regardless of mount state - React handles reducer dispatches gracefully,
			// and broadcasts are external calls that don't affect React state.
			flushDebouncedUpdate(sessionId);

			// The run is over, so there is no next task to deliver a note to. Drop
			// anything still pending rather than letting it ambush a future run. The
			// delivered notes stay until the next run starts: the reply to the last
			// one has only just landed, and it is the one the operator is waiting on.
			clearPendingSteeringNotes(sessionId);

			// Before COMPLETE_BATCH drops the error: the run was ended from an agent
			// error pause (Stop or Abort, even with a task still in flight), or ran
			// out with the error still standing. Only the owner of the run's end reads
			// it: when killBatchRun claimed the end, it read this with its claim and
			// is the one that reports it.
			const failed =
				!alreadyFlushed && (takeAutoRunEndedOnAgentError(sessionId) || endedOnAgentError);

			// Reset state for this session using COMPLETE_BATCH action
			// (not updateBatchStateAndBroadcast which only supports UPDATE_PROGRESS)
			dispatch({
				type: 'COMPLETE_BATCH',
				sessionId,
				finalSessionIds: agentSessionIds,
			});
			// Broadcast state change to web clients
			broadcastAutoRunState(sessionId, null);

			// Call completion callback if provided (only if still mounted to avoid warnings).
			// Skip when alreadyFlushed: killBatchRun owns the onComplete call in that case
			// (it captured the elapsed time before stopTracking zeroed it). Invoking here
			// would double-fire the toast and submit elapsedTimeMs:0 to the leaderboard.
			if (!alreadyFlushed && isMountedRef.current && onComplete) {
				onComplete({
					sessionId,
					sessionName: session.name || session.cwd.split('/').pop() || 'Unknown',
					completedTasks: finalTotals.totalCompletedTasks,
					totalTasks: Math.max(initialTotalTasks, finalTotals.totalCompletedTasks),
					wasStopped,
					elapsedTimeMs: finalTotals.totalElapsedMs,
					carriedElapsedMs,
					inputTokens: finalTotals.totalInputTokens,
					outputTokens: finalTotals.totalOutputTokens,
					totalCostUsd: finalTotals.totalCost,
					documentsProcessed: documents.length,
					documents: documents.map((d) => d.filename),
					failed,
					halted: haltRequest !== null,
					kind: 'spec-driven',
					...(config.cueRunId ? { cueRunId: config.cueRunId } : {}),
					result: finalDetails,
					...(autoRunProgramme ? { programmeEntryId: finalEntryId } : {}),
				});
			}

			// Process any queued items that were waiting during batch run
			// This ensures pending user messages are processed after Auto Run ends
			if (isMountedRef.current && onProcessQueueAfterCompletion) {
				// Use setTimeout to let state updates settle before processing queue
				setTimeout(() => {
					onProcessQueueAfterCompletion(sessionId);
				}, 0);
			}

			// guardAutoRun gives back the rest: the time tracker, the stop flag, the power
			// blocker and the STATUS.json watcher.
			// Note: updateBatchStateAndBroadcast is accessed via ref to avoid stale closure in long-running async
			// flushDebouncedUpdate is stable (empty deps in useSessionDebounce) so adding it doesn't cause re-renders
		},
		// Note: audioFeedbackEnabled/audioFeedbackCommand are read from refs to allow
		// mid-run setting changes to take effect immediately
		[
			audioFeedbackCommandRef,
			audioFeedbackEnabledRef,
			autoRunFlushStateRefs,
			autoRunStats,
			broadcastAutoRunState,
			dispatch,
			documentProcessor,
			errorResolutionRefs,
			flushDebouncedUpdate,
			groups,
			isMountedRef,
			onAddHistoryEntry,
			onComplete,
			onPRResult,
			onProcessQueueAfterCompletion,
			onSpawnAgent,
			onUpdateSession,
			pauseBatchOnError,
			readDocAndCountTasks,
			getSessions,
			stopRequestedRefs,
			timeTracking,
			updateBatchStateAndBroadcastRef,
			worktreeManager,
		]
	);

	const startBatchRun = useCallback(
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
				(launch) => runDocuments(sessionId, config, folderPath, launch)
			),
		[
			endFailedRun,
			errorResolutionRefs,
			isMountedRef,
			onProcessQueueAfterCompletion,
			runDocuments,
			stopRequestedRefs,
			timeTracking,
		]
	);

	return { startBatchRun };
}
