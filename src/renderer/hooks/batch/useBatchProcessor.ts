import { useCallback, useRef, useEffect, useMemo } from 'react';
import type {
	BatchRunState,
	BatchRunConfig,
	Session,
	HistoryEntry,
	Group,
	AutoRunStats,
	AgentError,
} from '../../types';
// Extracted batch processing modules
import { countUnfinishedTasks, uncheckAllTasks } from './batchUtils';
import { isAutoRunAlreadyStopping, useBatchStore } from '../../stores/batchStore';
import { selectSessionById, useSessionStore } from '../../stores/sessionStore';
import { useTimeTracking } from './useTimeTracking';
import { useWorktreeManager } from './useWorktreeManager';
import { useDocumentProcessor } from './useDocumentProcessor';
import type { AutoRunSpawnAgentFn } from './useDocumentProcessor';
// Decomposed internal hooks (see ./internal/)
import type { BatchAction } from './batchReducer';
import { type AutoRunFlushState } from './internal/batchFlushState';
import { useBatchSelectors } from './internal/useBatchSelectors';
import { useBatchBroadcast } from './internal/useBatchBroadcast';
import { useAutoRunReclaim } from './useAutoRunReclaim';
import { useAutoRunStateMirror } from './useAutoRunStateMirror';
import {
	useBatchControlActions,
	type ErrorResolutionEntry,
} from './internal/useBatchControlActions';
import { useBatchKillAction } from './internal/useBatchKillAction';
import { abortableAutoRunSpawn } from './internal/autoRunTurnAbort';
import { useBatchRunner } from './internal/useBatchRunner';
import { useGoalRunner, type UseGoalRunnerDeps } from './internal/useGoalRunner';
import type { AutoRunKind } from '../../../shared/stats-types';
import { isWebDesktop } from '../../utils/runtimeContext';
import { notifyToast } from '../../stores/notificationStore';
import type { AutoRunRemoteControl } from '../../../shared/autoRunRemote';
import type { AutoRunControl } from '../../../shared/maestro-lib/client/peer-actions';
import {
	controlHostedAutoRun,
	HostedAutoRunNotStartedError,
	hostedTargetOf,
	startHostedAutoRun,
} from '../../services/hostedTurns';

/** The record an Auto Run call names, read at call time. */
const sessionOf = (sessionId: string) => selectSessionById(sessionId)(useSessionStore.getState());

/**
 * A hosted agent's run is the host's: route the control there (true), or let the caller act on
 * its own run (false). One rule for the panel's buttons and the remote entry points.
 */
const controlOnHost = (sessionId: string, control: AutoRunControl): boolean =>
	controlHostedAutoRun(sessionOf(sessionId), control);

/** How a web client's control reads for a host. `pause` is the host's own to raise. */
const HOST_CONTROL: Partial<Record<AutoRunRemoteControl['action'], AutoRunControl>> = {
	stop: 'stop',
	// The host has no force kill on its bridge: Kill stops the run after the current task.
	kill: 'stop',
	resume: 'resume',
	'skip-document': 'skip',
	abort: 'abort',
};

/**
 * How long a new run waits for a Kill on the same agent. Under the 15 s a remote
 * launch waits for its run (`goalRunLaunch.ts`), so a launch reported as failed
 * never starts later.
 */
const KILL_WAIT_MS = 10_000;

export interface BatchCompleteInfo {
	sessionId: string;
	sessionName: string;
	completedTasks: number;
	totalTasks: number;
	wasStopped: boolean;
	/** Active time of the whole run, including any time carried across an app quit. */
	elapsedTimeMs: number;
	/**
	 * Part of `elapsedTimeMs` spent before an app quit, for a run resumed after
	 * one (`BatchRunConfig.carryOver`). The 60s achievement timer already
	 * accrued that time to the leaderboard before the quit, and the next launch
	 * shipped it, so the completion delta must leave it out. 0 or absent for a
	 * run that never crossed a quit.
	 */
	carriedElapsedMs?: number;
	/** Total input tokens consumed across all tasks */
	inputTokens: number;
	/** Total output tokens consumed across all tasks */
	outputTokens: number;
	/** Total estimated cost in USD across all tasks */
	totalCostUsd: number;
	/** Number of documents processed */
	documentsProcessed: number;
	/** Folder-relative names of the documents the run was given. Absent or empty for a goal run. */
	documents?: string[];
	/**
	 * True when the run ended on an agent error: it was ended while paused on
	 * one (which also sets `wasStopped`), or ran out with one still standing.
	 * Cue reports such a run as `failed`.
	 */
	failed?: boolean;
	/**
	 * True when the agent ended the run with a halt marker. The run's own
	 * accounting still treats it as run to its end (`wasStopped` stays false);
	 * Cue reports it as `stopped`.
	 */
	halted?: boolean;
	/** Which engine ran it. Undefined is treated as spec-driven downstream. */
	kind?: AutoRunKind;
	/**
	 * The Cue run whose `action: autorun` launched this run (`BatchRunConfig.cueRunId`).
	 * Reported back to Cue so the run's `autorun.completed` event continues that chain.
	 */
	cueRunId?: string;
	/** Full final batch result suitable for downstream handoffs. */
	result?: string;
	/** Id of the final History entry when it carries the run's programme ("View programme"). */
	programmeEntryId?: string;
}

/**
 * A History entry a runner hands to `onAddHistoryEntry`. The id is minted by
 * the handler unless the runner set one: the final summary does, so the
 * finished notice can open that entry's programme.
 */
export type NewAutoRunHistoryEntry = Omit<HistoryEntry, 'id'> & { id?: string };

export interface PRResultInfo {
	sessionId: string;
	sessionName: string;
	success: boolean;
	prUrl?: string;
	error?: string;
}

export interface UseBatchProcessorProps {
	groups: Group[];
	onUpdateSession: (sessionId: string, updates: Partial<Session>) => void;
	onSpawnAgent: AutoRunSpawnAgentFn;
	/**
	 * Resume an existing provider session and run a prompt (used by the goal
	 * runner to fetch a handoff note between iterations). Same primitive the
	 * document runner uses for its exit synopsis.
	 */
	spawnBackgroundSynopsis: UseGoalRunnerDeps['spawnBackgroundSynopsis'];
	onAddHistoryEntry: (entry: NewAutoRunHistoryEntry) => void | Promise<void>;
	onComplete?: (info: BatchCompleteInfo) => void;
	// Callback for PR creation results (success or failure)
	onPRResult?: (info: PRResultInfo) => void;
	// TTS settings for speaking synopsis after each task
	audioFeedbackEnabled?: boolean;
	audioFeedbackCommand?: string;
	// Auto Run stats for achievement progress in final summary
	autoRunStats?: AutoRunStats;
	// Callback to process queued items after batch completion/stop
	// This ensures pending user messages are processed after Auto Run ends
	onProcessQueueAfterCompletion?: (sessionId: string) => void;
}

interface UseBatchProcessorReturn {
	// Map of session ID to batch state
	batchRunStates: Record<string, BatchRunState>;
	// Get batch state for a specific session
	getBatchState: (sessionId: string) => BatchRunState;
	// Check if any session has an active batch
	hasAnyActiveBatch: boolean;
	// Get list of session IDs with active batches
	activeBatchSessionIds: string[];
	// Get list of session IDs that are in stopping state
	stoppingBatchSessionIds: string[];
	// Start batch run for a specific session with multi-document support
	startBatchRun: (sessionId: string, config: BatchRunConfig, folderPath: string) => Promise<void>;
	// Stop batch run for a specific session
	stopBatchRun: (sessionId: string) => void;
	// Force kill the running process and immediately end the batch run
	killBatchRun: (sessionId: string) => Promise<void>;
	// Custom prompts per session
	customPrompts: Record<string, string>;
	setCustomPrompt: (sessionId: string, prompt: string) => void;
	// Error handling (Phase 5.10)
	pauseBatchOnError: (
		sessionId: string,
		error: AgentError,
		documentIndex: number,
		taskDescription?: string
	) => void;
	skipCurrentDocument: (sessionId: string) => void;
	resumeAfterError: (sessionId: string) => void;
	abortBatchOnError: (sessionId: string) => void;
}

// Re-export utility functions for backwards compatibility
// (countUnfinishedTasks and uncheckAllTasks are imported from ./batch/batchUtils)
export { countUnfinishedTasks, uncheckAllTasks };

/**
 * Hook for managing batch processing of scratchpad tasks across multiple sessions
 *
 * Memory safety guarantees:
 * - All error resolution promises are rejected with 'abort' on unmount
 * - stopRequestedRefs are cleared when batches complete normally
 * - isMountedRef check prevents all state updates after unmount
 * - Extracted hooks (useSessionDebounce, useTimeTracking) handle their own cleanup
 */
export function useBatchProcessor({
	groups,
	onUpdateSession,
	onSpawnAgent,
	spawnBackgroundSynopsis,
	onAddHistoryEntry,
	onComplete,
	onPRResult,
	audioFeedbackEnabled,
	audioFeedbackCommand,
	autoRunStats,
	onProcessQueueAfterCompletion,
}: UseBatchProcessorProps): UseBatchProcessorReturn {
	// Reactive selectors over the batch store
	const {
		batchRunStates,
		getBatchState,
		hasAnyActiveBatch,
		activeBatchSessionIds,
		stoppingBatchSessionIds,
		customPrompts,
		setCustomPrompt,
	} = useBatchSelectors();

	// Dispatch batch actions through the store. The store applies batchReducer
	// synchronously, eliminating the need for manual ref syncing.
	const dispatch = useCallback((action: BatchAction) => {
		useBatchStore.getState().dispatchBatch(action);
	}, []);

	// Refs for tracking stop requests per session
	const stopRequestedRefs = useRef<Record<string, boolean>>({});

	// PERF: Read sessions at event time via getState() so App (this hook's
	// caller) does not re-render on streaming session updates. Downstream
	// runners already fall back to the store when a session is missing.
	const getSessions = useCallback(() => useSessionStore.getState().sessions, []);

	// Refs to always have access to latest audio feedback settings (fixes stale closure during batch run)
	// Without refs, toggling settings off during a batch run won't take effect until the next run
	const audioFeedbackEnabledRef = useRef(audioFeedbackEnabled);
	audioFeedbackEnabledRef.current = audioFeedbackEnabled;
	const audioFeedbackCommandRef = useRef(audioFeedbackCommand);
	audioFeedbackCommandRef.current = audioFeedbackCommand;

	// Ref to track latest updateBatchStateAndBroadcast for async callbacks (fixes HMR stale closure)
	const updateBatchStateAndBroadcastRef = useRef<typeof updateBatchStateAndBroadcast | null>(null);

	// Error resolution promises to pause batch processing until user action (per session)
	const errorResolutionRefs = useRef<Record<string, ErrorResolutionEntry>>({});
	const resumedErrorRefs = useRef<Record<string, AgentError>>({});

	// Per-session state for emergency stats/history flush on force-kill.
	// Whoever deletes the entry first (the loop's normal cleanup, or killBatchRun) is
	// responsible for writing the final history + endAutoRun. This guards against the
	// case where killBatchRun calls timeTracking.stopTracking (which zeros the tracker)
	// before the loop's cleanup reads it, resulting in a 0ms duration being recorded.
	const autoRunFlushStateRefs = useRef<Record<string, AutoRunFlushState>>({});

	// Track whether the component is still mounted to prevent state updates after unmount
	const isMountedRef = useRef(false);

	// Mount/unmount effect: set isMountedRef on mount, clear on unmount
	// This handles React 18 StrictMode double-render and ensures ref is always correct
	useEffect(() => {
		isMountedRef.current = true;
		return () => {
			isMountedRef.current = false;

			// Reject all pending error resolution promises with 'abort' to unblock any waiting async code
			// This prevents memory leaks from promises that would never resolve
			Object.entries(errorResolutionRefs.current).forEach(([, entry]) => {
				entry.resolve('abort');
			});
			// Clear the refs to allow garbage collection
			errorResolutionRefs.current = {};
			resumedErrorRefs.current = {};

			// Clear stop requested refs (though they should already be cleaned up per-session)
			stopRequestedRefs.current = {};

			// Drop any outstanding Auto Run flush state - nothing to flush against after unmount.
			autoRunFlushStateRefs.current = {};
		};
	}, []);

	// Web/mobile bridge: synchronous broadcast + debounced state-update wrapper
	const { broadcastAutoRunState, updateBatchStateAndBroadcast, flushDebouncedUpdate } =
		useBatchBroadcast({ dispatch });

	// The inbound half of that same bridge: render runs OWNED by another Maestro
	// client (web-desktop watching the desktop app). No-op in the Electron build.
	useAutoRunStateMirror();

	// Use extracted time tracking hook (replaces manual visibility-based time tracking)
	const timeTracking = useTimeTracking({
		getActiveSessionIds: useCallback(() => {
			return Object.entries(useBatchStore.getState().batchRunStates)
				.filter(([, state]) => state.isRunning && !state.errorPaused)
				.map(([sessionId]) => sessionId);
		}, []),
		onTimeUpdate: useCallback(
			(sessionId: string, accumulatedMs: number, activeTimestamp: number | null) => {
				// Update batch state with new time tracking values
				dispatch({
					type: 'UPDATE_PROGRESS',
					sessionId,
					payload: {
						accumulatedElapsedMs: accumulatedMs,
						lastActiveTimestamp: activeTimestamp,
					},
				});
			},
			[]
		),
	});

	// External lifecycle controls (stop + pause/skip/resume/abort). Follows
	// `useTimeTracking` because a pause stops the run's clock.
	const {
		stopBatchRun,
		pauseBatchOnError,
		skipCurrentDocument,
		resumeAfterError,
		abortBatchOnError,
	} = useBatchControlActions({
		broadcastAutoRunState,
		dispatch,
		errorResolutionRefs,
		resumedErrorRefs,
		stopRequestedRefs,
		isMountedRef,
		timeTracking,
	});

	// Force-kill action with kill-vs-natural-completion arbitration.
	// Must follow `useTimeTracking` because it captures elapsed time from the
	// live tracker before tearing it down.
	const { killBatchRun: runKill, endFailedRun } = useBatchKillAction({
		broadcastAutoRunState,
		flushDebouncedUpdate,
		dispatch,
		timeTracking,
		autoRunFlushStateRefs,
		errorResolutionRefs,
		stopRequestedRefs,
		isMountedRef,
		onAddHistoryEntry,
		onComplete,
	});

	// Kill keeps working after the run's own loop has ended and freed the agent, and
	// what it still does (end the agent's processes, clear its run state) would hit
	// a run started in between. A new start waits for it.
	const pendingKillsRef = useRef(new Map<string, Promise<void>>());
	const killBatchRun = useCallback(
		(sessionId: string) => {
			const pending = pendingKillsRef.current;
			const kill = runKill(sessionId);
			// A second Kill can finish before the first, so the wait covers them all.
			const all = Promise.allSettled([pending.get(sessionId), kill]).then(() => {
				if (pending.get(sessionId) === all) pending.delete(sessionId);
			});
			pending.set(sessionId, all);
			return kill;
		},
		[runKill]
	);

	// Every task turn is awaited through an abort scope, so a force-end releases a turn that
	// never settles (see autoRunTurnAbort.ts). Both runners spawn through this one wrapper.
	const abortableSpawn = useMemo(() => abortableAutoRunSpawn(onSpawnAgent), [onSpawnAgent]);

	// A stop or an abort that reaches a run already stopping is a force-end: the first request is
	// still waiting for the current turn, and a second one (the CLI's way to the panel's Force
	// Kill, which shows only while a run is stopping) must end a run whose turn never settles.
	const stopOrForceEnd = useCallback(
		(sessionId: string, gentle: (sessionId: string) => void) => {
			if (isAutoRunAlreadyStopping(sessionId)) void killBatchRun(sessionId);
			else gentle(sessionId);
		},
		[killBatchRun]
	);

	// Use extracted worktree manager hook for git worktree operations
	const worktreeManager = useWorktreeManager();

	// Use extracted document processor hook for document processing
	const documentProcessor = useDocumentProcessor();

	// Update ref to always have latest updateBatchStateAndBroadcast (fixes HMR stale closure
	// in long-running async loops; safe across module boundaries because Vite invalidates
	// per-module - keeping the ref in the coordinator is intentional).
	updateBatchStateAndBroadcastRef.current = updateBatchStateAndBroadcast;

	// Document/task-driven Auto Run orchestrator.
	const { startBatchRun: startDocumentBatchRun } = useBatchRunner({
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
		onSpawnAgent: abortableSpawn,
		onAddHistoryEntry,
		onComplete,
		onPRResult,
		onProcessQueueAfterCompletion,
		endFailedRun,
	});

	// Goal-Driven Auto Run orchestrator. Shares the same lifecycle dependency
	// surface so stop/kill/pause controls and state behavior stay consistent.
	const { startGoalRun } = useGoalRunner({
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
		onSpawnAgent: abortableSpawn,
		spawnBackgroundSynopsis,
		onAddHistoryEntry,
		onComplete,
		onProcessQueueAfterCompletion,
		endFailedRun,
	});

	// Single public entry point. The presence of `config.goalConfig` selects goal
	// mode; otherwise we run the existing document/task loop. The signature is
	// unchanged so no caller breaks.
	const startBatchRun = useCallback(
		async (sessionId: string, config: BatchRunConfig, folderPath: string) => {
			if (isWebDesktop()) {
				const result = await window.maestro.web.startAutoRun(sessionId, config, folderPath);
				if (!result.success) throw new Error(result.error || 'Host rejected Auto Run start');
				return;
			}
			// A hosted agent's run is driven by its host; its progress draws here as this record's run.
			const session = sessionOf(sessionId);
			// It resolves once the host took the run and rejects when the host refused it.
			if (hostedTargetOf(session) && session) {
				if (!(await startHostedAutoRun(session, config, folderPath))) {
					throw new HostedAutoRunNotStartedError();
				}
				return;
			}
			const pendingKill = pendingKillsRef.current.get(sessionId);
			if (pendingKill) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const gaveUp = new Promise<void>((resolve) => {
					timer = setTimeout(resolve, KILL_WAIT_MS);
				});
				await Promise.race([pendingKill, gaveUp]);
				clearTimeout(timer);
				if (pendingKillsRef.current.has(sessionId)) {
					notifyToast({
						type: 'warning',
						title: 'Auto Run Not Started',
						message: 'The previous run on this agent is still being killed. Try again in a moment.',
					});
					return;
				}
			}
			if (config.goalConfig) {
				return startGoalRun(sessionId, config, folderPath);
			}
			return startDocumentBatchRun(sessionId, config, folderPath);
		},
		[startGoalRun, startDocumentBatchRun]
	);

	// A reload kills the run loop while main keeps its task running; this hands
	// the run back to the reloaded page and restarts it (#1470).
	useAutoRunReclaim(startBatchRun);
	const sendRemoteControl = useCallback(
		async (sessionId: string, control: AutoRunRemoteControl) => {
			const result = await window.maestro.web.controlAutoRun(sessionId, control);
			if (!result.success) throw new Error(result.error || 'Host rejected Auto Run control');
		},
		[]
	);
	const requestRemoteControl = useCallback(
		(sessionId: string, control: AutoRunRemoteControl) => {
			void sendRemoteControl(sessionId, control).catch((error: unknown) => {
				notifyToast({
					type: 'error',
					title: 'Auto Run control failed',
					message: error instanceof Error ? error.message : String(error),
				});
			});
		},
		[sendRemoteControl]
	);

	useEffect(() => {
		if (isWebDesktop()) return;
		return window.maestro.process.onRemoteControlAutoRun?.(
			(sessionId, control, responseChannel) => {
				void (async () => {
					const state = useBatchStore.getState().batchRunStates[sessionId];
					const hostControl = HOST_CONTROL[control.action];
					if (state?.isRunning && hostControl && controlOnHost(sessionId, hostControl)) {
						window.maestro.process.sendRemoteAutoRunResponse(responseChannel, { success: true });
						return;
					}
					if (!state?.isRunning || state.mirrored)
						throw new Error('No host-owned Auto Run is active for this agent');
					switch (control.action) {
						case 'stop':
							stopOrForceEnd(sessionId, stopBatchRun);
							break;
						case 'kill':
							await killBatchRun(sessionId);
							break;
						case 'pause':
							pauseBatchOnError(
								sessionId,
								control.error,
								control.documentIndex,
								control.taskDescription
							);
							break;
						case 'resume':
						case 'skip-document':
						case 'abort':
							// An abort on a run already stopping ends it, paused or not.
							if (!state.errorPaused && !(control.action === 'abort' && state.isStopping))
								throw new Error('Auto Run is not paused');
							if (control.action === 'resume') resumeAfterError(sessionId);
							else if (control.action === 'skip-document') skipCurrentDocument(sessionId);
							else stopOrForceEnd(sessionId, abortBatchOnError);
							break;
						default:
							throw new Error('Unknown Auto Run control');
					}
					window.maestro.process.sendRemoteAutoRunResponse(responseChannel, { success: true });
				})().catch((error: unknown) => {
					window.maestro.process.sendRemoteAutoRunResponse(responseChannel, {
						success: false,
						error: error instanceof Error ? error.message : String(error),
					});
				});
			}
		);
	}, [
		stopBatchRun,
		stopOrForceEnd,
		killBatchRun,
		pauseBatchOnError,
		resumeAfterError,
		skipCurrentDocument,
		abortBatchOnError,
	]);

	const remoteClient = isWebDesktop();

	// The panel's controls for a hosted agent go to its host; every other run is this window's.
	const stopOrHost = useCallback(
		(sessionId: string) => {
			if (!controlOnHost(sessionId, 'stop')) stopOrForceEnd(sessionId, stopBatchRun);
		},
		[stopBatchRun, stopOrForceEnd]
	);
	const killOrHost = useCallback(
		async (sessionId: string) => {
			if (!controlOnHost(sessionId, 'stop')) await killBatchRun(sessionId);
		},
		[killBatchRun]
	);
	const skipOrHost = useCallback(
		(sessionId: string) => {
			if (!controlOnHost(sessionId, 'skip')) skipCurrentDocument(sessionId);
		},
		[skipCurrentDocument]
	);
	const resumeOrHost = useCallback(
		(sessionId: string) => {
			if (!controlOnHost(sessionId, 'resume')) resumeAfterError(sessionId);
		},
		[resumeAfterError]
	);
	const abortOrHost = useCallback(
		(sessionId: string) => {
			if (!controlOnHost(sessionId, 'abort')) stopOrForceEnd(sessionId, abortBatchOnError);
		},
		[abortBatchOnError, stopOrForceEnd]
	);

	return {
		batchRunStates,
		getBatchState,
		hasAnyActiveBatch,
		activeBatchSessionIds,
		stoppingBatchSessionIds,
		startBatchRun,
		stopBatchRun: remoteClient
			? (sessionId) => requestRemoteControl(sessionId, { action: 'stop' })
			: stopOrHost,
		killBatchRun: remoteClient
			? (sessionId) => sendRemoteControl(sessionId, { action: 'kill' })
			: killOrHost,
		customPrompts,
		setCustomPrompt,
		// Error handling (Phase 5.10)
		pauseBatchOnError: remoteClient
			? (sessionId, error, documentIndex, taskDescription) =>
					requestRemoteControl(sessionId, {
						action: 'pause',
						error,
						documentIndex,
						taskDescription,
					})
			: pauseBatchOnError,
		skipCurrentDocument: remoteClient
			? (sessionId) => requestRemoteControl(sessionId, { action: 'skip-document' })
			: skipOrHost,
		resumeAfterError: remoteClient
			? (sessionId) => requestRemoteControl(sessionId, { action: 'resume' })
			: resumeOrHost,
		abortBatchOnError: remoteClient
			? (sessionId) => requestRemoteControl(sessionId, { action: 'abort' })
			: abortOrHost,
	};
}
