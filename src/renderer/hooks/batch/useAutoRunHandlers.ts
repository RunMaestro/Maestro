import { useCallback, useRef, useEffect } from 'react';
import type { Session, BatchRunConfig } from '../../types';
import {
	useSessionStore,
	selectActiveSession,
	selectSessionById,
	mapSessionById,
	type SessionUpdater,
} from '../../stores/sessionStore';
import { notifyToast } from '../../stores/notificationStore';
import { resolveAutoRunDispatchTarget } from '../../services/autoRunDispatchTarget';
import { countMarkdownTasks } from './batchUtils';
import { logger } from '../../utils/logger';
import { useBatchStore } from '../../stores/batchStore';
import { readTaskCountsAndContent } from './useAutoRunDocumentLoader';
import { isWebDesktop } from '../../utils/runtimeContext';
import {
	getSessionSshRemoteId,
	isPairedStationSession,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
} from '../../utils/sessionHelpers';
import { pathPickerRemoteId, pickDirectory } from '../../services/pathPicker';
import { useSettingsStore } from '../../stores/settingsStore';
import {
	reserveGoalRunLaunch,
	releaseGoalRunLaunch,
	waitForGoalRunStart,
} from '../remote/goalRunLaunch';
import { autoRunListingTruncation } from '../../../shared/autoRunDocumentLimit';
import { HostedAutoRunNotStartedError, hostedTargetOf } from '../../services/hostedTurns';

/**
 * Tree node structure for Auto Run document tree
 */
export interface AutoRunTreeNode {
	name: string;
	type: 'file' | 'folder';
	path: string;
	children?: AutoRunTreeNode[];
}

/**
 * Dependencies required by the useAutoRunHandlers hook
 */
export interface UseAutoRunHandlersDeps {
	// State setters
	setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
	setAutoRunDocumentList: React.Dispatch<React.SetStateAction<string[]>>;
	setAutoRunDocumentTree: React.Dispatch<React.SetStateAction<AutoRunTreeNode[]>>;
	setAutoRunIsLoadingDocuments: React.Dispatch<React.SetStateAction<boolean>>;
	setAutoRunSetupModalOpen: (open: boolean) => void;
	setBatchRunnerModalOpen: (open: boolean) => void;
	setActiveRightTab: React.Dispatch<React.SetStateAction<'files' | 'history' | 'autorun'>>;
	setRightPanelOpen: React.Dispatch<React.SetStateAction<boolean>>;
	setActiveFocus: React.Dispatch<React.SetStateAction<'sidebar' | 'main' | 'right'>>;
	setSuccessFlashNotification: React.Dispatch<React.SetStateAction<string | null>>;

	// Current state values
	autoRunDocumentList: string[];

	// Batch processor hook
	startBatchRun: (
		sessionId: string,
		config: BatchRunConfig,
		folderPath: string
	) => void | Promise<void>;
}

/**
 * Return type for the useAutoRunHandlers hook
 */
export interface UseAutoRunHandlersReturn {
	/**
	 * Handle folder selection from Auto Run setup modal. `sessionId` names the agent the folder is
	 * for; omit it for the active agent.
	 */
	handleAutoRunFolderSelected: (folderPath: string, sessionId?: string) => Promise<void>;
	/** Start a batch run with the given configuration */
	handleStartBatchRun: (config: BatchRunConfig) => Promise<void>;
	/** Get the number of unchecked tasks in a document */
	getDocumentTaskCount: (filename: string) => Promise<number>;
	/** Handle content changes in the Auto Run editor */
	handleAutoRunContentChange: (content: string) => Promise<void>;
	/** Handle mode changes (edit/preview) */
	handleAutoRunModeChange: (mode: 'edit' | 'preview') => void;
	/** Handle state changes (scroll/cursor positions) */
	handleAutoRunStateChange: (state: {
		mode: 'edit' | 'preview';
		cursorPosition: number;
		editScrollPos: number;
		previewScrollPos: number;
	}) => void;
	/** Handle document selection */
	handleAutoRunSelectDocument: (filename: string) => Promise<void>;
	/** Refresh the document list */
	handleAutoRunRefresh: (options?: { silent?: boolean }) => Promise<void>;
	/** Open the Auto Run setup modal */
	handleAutoRunOpenSetup: () => void;
	/** Create a new document */
	handleAutoRunCreateDocument: (filename: string) => Promise<boolean>;
}

/**
 * Hook that provides handlers for Auto Run operations.
 * Extracted from App.tsx to reduce file size and improve maintainability.
 *
 * Each handler resolves the active session fresh from the store at call time
 * (via `selectActiveSession(useSessionStore.getState())`) instead of closing
 * over a prop, so handlers always see the latest session even if they were
 * memoized before the active session changed.
 *
 * @param deps - Dependencies including state setters and values
 * @returns Object containing all Auto Run handler functions
 */
export function useAutoRunHandlers(deps: UseAutoRunHandlersDeps): UseAutoRunHandlersReturn {
	const refreshSequenceRef = useRef(0);
	const {
		setSessions,
		setAutoRunDocumentList,
		setAutoRunDocumentTree,
		setAutoRunIsLoadingDocuments,
		setAutoRunSetupModalOpen,
		setBatchRunnerModalOpen,
		setActiveRightTab,
		setRightPanelOpen,
		setActiveFocus,
		setSuccessFlashNotification,
		autoRunDocumentList,
		startBatchRun,
	} = deps;

	const patchSession = useCallback(
		(sessionId: string, updater: SessionUpdater) => {
			setSessions((prev) => mapSessionById(prev, sessionId, updater));
		},
		[setSessions]
	);

	// Handler for auto run folder selection from setup modal
	// `sessionId` binds the folder to the agent that asked for it. A caller that awaited a picker
	// passes it, because the active agent can change while the picker is open. Without it the
	// folder goes to the active agent (the setup modal is only open over that agent).
	const handleAutoRunFolderSelected = useCallback(
		async (folderPath: string, sessionId?: string) => {
			const state = useSessionStore.getState();
			const target = sessionId ? selectSessionById(sessionId)(state) : selectActiveSession(state);
			// The agent that opened the picker was removed while it was open: nothing to apply to.
			if (!target) return;
			if (isPairedStationSession(target)) {
				notifyToast({
					color: 'orange',
					title: 'Unavailable for paired station',
					message: PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
				});
				return;
			}
			// The document list, the Right Bar, and the setup modal show the active agent. When the
			// user has moved to another agent, only the target's own record changes; its documents
			// load when the user returns to it.
			const isShown = () => selectActiveSession(useSessionStore.getState())?.id === target.id;

			const sshRemoteId = getSessionSshRemoteId(target);
			let result: Awaited<ReturnType<typeof window.maestro.autorun.listDocs>> | null = null;

			try {
				// Load the document list from the folder (use SSH if remote session)
				result = await window.maestro.autorun.listDocs(folderPath, sshRemoteId);
			} catch {
				result = null;
			}

			if (result?.success) {
				if (isShown()) {
					setAutoRunDocumentList(result.files || []);
					setAutoRunDocumentTree(result.tree || []);
					useBatchStore.getState().setDocumentListTruncation(autoRunListingTruncation(result));
				}
				// Auto-select first document if available
				const firstFile = result.files?.[0];
				// Load content of first document
				let firstFileContent = '';
				if (firstFile) {
					const contentResult = await window.maestro.autorun.readDoc(
						folderPath,
						firstFile + '.md',
						sshRemoteId
					);
					if (contentResult.success) {
						firstFileContent = contentResult.content || '';
					}
				}
				patchSession(target.id, (s) => ({
					...s,
					autoRunFolderPath: folderPath,
					autoRunSelectedFile: firstFile,
					autoRunContent: firstFileContent,
					autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
				}));
			} else {
				if (isShown()) {
					setAutoRunDocumentList([]);
					setAutoRunDocumentTree([]);
					useBatchStore.getState().setDocumentListTruncation(null);
				}
				patchSession(target.id, (s) => ({
					...s,
					autoRunFolderPath: folderPath,
					autoRunSelectedFile: undefined,
					autoRunContent: '',
					autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
				}));
			}
			if (!isShown()) return;
			setAutoRunSetupModalOpen(false);
			// Switch to the autorun tab now that folder is configured
			setActiveRightTab('autorun');
			setRightPanelOpen(true);
			setActiveFocus('right');
		},
		[
			patchSession,
			setAutoRunDocumentList,
			setAutoRunDocumentTree,
			setAutoRunSetupModalOpen,
			setActiveRightTab,
			setRightPanelOpen,
			setActiveFocus,
		]
	);

	// Handler to start batch run from modal with multi-document support
	const launchBatchRun = useCallback(
		async (
			config: BatchRunConfig,
			requestedSessionId?: string,
			requestedFolderPath?: string
		): Promise<boolean> => {
			const activeSession = requestedSessionId
				? selectSessionById(requestedSessionId)(useSessionStore.getState())
				: selectActiveSession(useSessionStore.getState());
			const folderPath = requestedFolderPath ?? activeSession?.autoRunFolderPath ?? '';
			window.maestro.logger.log('info', 'handleStartBatchRun called', 'AutoRunHandlers', {
				hasActiveSession: !!activeSession,
				sessionId: activeSession?.id,
				autoRunFolderPath: activeSession?.autoRunFolderPath,
				worktreeEnabled: config.worktree?.enabled,
				worktreePath: config.worktree?.path,
				worktreeBranch: config.worktree?.branchName,
				worktreeTargetMode: config.worktreeTarget?.mode,
			});
			if (!activeSession || (!folderPath && !config.goalConfig)) {
				window.maestro.logger.log(
					'warn',
					'handleStartBatchRun early return - missing session or folder',
					'AutoRunHandlers'
				);
				return false;
			}
			if (isWebDesktop()) {
				await startBatchRun(activeSession.id, config, folderPath);
				setBatchRunnerModalOpen(false);
				return true;
			}

			// Which agent the run executes in - the active one, unless it targets a
			// worktree. Shared with the remote and scheduled launch paths.
			let targetSessionId = activeSession.id;
			const dispatch = await resolveAutoRunDispatchTarget(activeSession, config);
			if (dispatch.ok) {
				targetSessionId = dispatch.sessionId;
			} else if (dispatch.reason === 'target-missing') {
				// The worktree agent was removed while the modal was open. The user
				// is right here and pressed Go, so run it where they are and say so.
				window.maestro.logger.log(
					'warn',
					`Target worktree session no longer exists: ${config.worktreeTarget?.sessionId}. Falling back to active session.`,
					'AutoRunHandlers'
				);
				if (requestedSessionId) throw new Error('The requested worktree agent no longer exists');
				notifyToast({
					type: 'warning',
					title: 'Worktree Agent Not Found',
					message: 'The selected worktree agent was removed. Running on the active agent instead.',
				});
			} else if (dispatch.reason === 'target-busy') {
				window.maestro.logger.log(
					'warn',
					`Target worktree session is busy: ${config.worktreeTarget?.sessionId}`,
					'AutoRunHandlers'
				);
				notifyToast({
					type: 'warning',
					title: 'Target Agent Busy',
					message: 'Target agent is busy. Please try again.',
				});
				return false;
			} else {
				window.maestro.logger.log(
					'error',
					`Failed to spawn worktree agent: ${dispatch.message}`,
					'AutoRunHandlers'
				);
				return false;
			}
			if (
				requestedSessionId &&
				useBatchStore.getState().batchRunStates[targetSessionId]?.isRunning
			) {
				throw new Error('Auto Run is already active for the requested target');
			}

			window.maestro.logger.log('info', 'Starting batch run', 'AutoRunHandlers', {
				sessionId: targetSessionId,
				folderPath: activeSession.autoRunFolderPath,
				isWorktreeTarget: targetSessionId !== activeSession.id,
			});
			setBatchRunnerModalOpen(false);
			// Documents stay with the parent session's autoRunFolderPath; execution targets the worktree agent
			const runPromise = Promise.resolve(startBatchRun(targetSessionId, config, folderPath));
			void runPromise.catch((error: unknown) => {
				// The host's refusal already has its own toast, with the host's reason.
				if (error instanceof HostedAutoRunNotStartedError) return;
				notifyToast({
					type: 'error',
					title: 'Auto Run failed',
					message: error instanceof Error ? error.message : String(error),
				});
			});
			// Confirm startup, not completion. The existing runner keeps ownership after this reply.
			if (!requestedSessionId) return true;
			const target = selectSessionById(targetSessionId)(useSessionStore.getState());
			return waitForGoalRunStart(targetSessionId, runPromise, {
				settlesOnStart: !!hostedTargetOf(target),
			});
		},
		[startBatchRun, setBatchRunnerModalOpen]
	);

	const handleStartBatchRun = useCallback(
		async (config: BatchRunConfig): Promise<void> => {
			try {
				await launchBatchRun(config);
			} catch (error) {
				notifyToast({
					type: 'error',
					title: 'Auto Run start failed',
					message: error instanceof Error ? error.message : String(error),
				});
			}
		},
		[launchBatchRun]
	);

	useEffect(() => {
		if (isWebDesktop()) return;
		return window.maestro.process.onRemoteStartAutoRun?.(
			(sessionId, config, folderPath, responseChannel) => {
				void (async () => {
					const session = selectSessionById(sessionId)(useSessionStore.getState());
					if (!session) throw new Error('Auto Run agent no longer exists');
					if (useSettingsStore.getState().autoRunDisabled)
						throw new Error('Auto Run is disabled on the host');
					if (!config.goalConfig && !config.documents?.length)
						throw new Error('No Auto Run documents selected');
					if (!reserveGoalRunLaunch(sessionId))
						throw new Error('Auto Run is already active for this agent');
					try {
						const success = await launchBatchRun(config, sessionId, folderPath);
						window.maestro.process.sendRemoteAutoRunResponse(
							responseChannel,
							success
								? { success: true }
								: {
										success: false,
										error:
											'Host did not confirm Auto Run startup. Check host state before retrying.',
									}
						);
					} finally {
						releaseGoalRunLaunch(sessionId);
					}
				})().catch((error: unknown) => {
					window.maestro.process.sendRemoteAutoRunResponse(responseChannel, {
						success: false,
						error: error instanceof Error ? error.message : String(error),
					});
				});
			}
		);
	}, [launchBatchRun]);

	// Memoized function to get task count for a document (used by BatchRunnerModal)
	const getDocumentTaskCount = useCallback(async (filename: string) => {
		const activeSession = selectActiveSession(useSessionStore.getState());
		if (!activeSession?.autoRunFolderPath || isPairedStationSession(activeSession)) return 0;
		const sshRemoteId = getSessionSshRemoteId(activeSession);
		const result = await window.maestro.autorun.readDoc(
			activeSession.autoRunFolderPath,
			filename + '.md',
			sshRemoteId
		);
		if (!result.success || !result.content) return 0;
		return countMarkdownTasks(result.content).unchecked;
	}, []);

	// Auto Run document content change handler
	// Updates content in the session state (per-session, not global)
	const handleAutoRunContentChange = useCallback(
		async (content: string) => {
			const activeSession = selectActiveSession(useSessionStore.getState());
			if (!activeSession) return;
			patchSession(activeSession.id, { autoRunContent: content });
		},
		[patchSession]
	);

	// Auto Run mode change handler
	const handleAutoRunModeChange = useCallback(
		(mode: 'edit' | 'preview') => {
			const activeSession = selectActiveSession(useSessionStore.getState());
			if (!activeSession) return;
			patchSession(activeSession.id, { autoRunMode: mode });
		},
		[patchSession]
	);

	// Auto Run state change handler (scroll/cursor positions)
	const handleAutoRunStateChange = useCallback(
		(state: {
			mode: 'edit' | 'preview';
			cursorPosition: number;
			editScrollPos: number;
			previewScrollPos: number;
		}) => {
			const activeSession = selectActiveSession(useSessionStore.getState());
			if (!activeSession) return;
			patchSession(activeSession.id, {
				autoRunMode: state.mode,
				autoRunCursorPosition: state.cursorPosition,
				autoRunEditScrollPos: state.editScrollPos,
				autoRunPreviewScrollPos: state.previewScrollPos,
			});
		},
		[patchSession]
	);

	// Auto Run document selection handler
	// Updates both selectedFile AND content atomically in session state
	const handleAutoRunSelectDocument = useCallback(
		async (filename: string) => {
			const activeSession = selectActiveSession(useSessionStore.getState());
			if (!activeSession?.autoRunFolderPath || isPairedStationSession(activeSession)) return;

			const sshRemoteId = getSessionSshRemoteId(activeSession);
			const result = await window.maestro.autorun.readDoc(
				activeSession.autoRunFolderPath,
				filename + '.md',
				sshRemoteId
			);
			const newContent = result.success ? result.content || '' : '';

			patchSession(activeSession.id, (s) => ({
				...s,
				autoRunSelectedFile: filename,
				autoRunContent: newContent,
				autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
			}));
		},
		[patchSession]
	);

	// Auto Run refresh handler - reload document list and show flash notification
	// `options.silent` suppresses the flash. It is checked with `=== true` on
	// purpose: this function is handed straight to `onAutoRunRefresh`, so a click
	// handler can call it with a MouseEvent in the options slot, and anything
	// looser would read that event as an opt-in and swallow the confirmation the
	// user clicked for.
	const handleAutoRunRefresh = useCallback(
		async (options?: { silent?: boolean }) => {
			const activeSession = selectActiveSession(useSessionStore.getState());
			if (!activeSession?.autoRunFolderPath || isPairedStationSession(activeSession)) return;
			const silent = options?.silent === true;
			const sessionId = activeSession.id;
			const folderPath = activeSession.autoRunFolderPath;
			const sshRemoteId = getSessionSshRemoteId(activeSession);
			const previousCount = autoRunDocumentList.length;
			// The list and the task counts are written after awaits. A refresh
			// that was overtaken by a newer one, or whose session is no longer
			// active, must not write another session's data into the shared
			// stores (same guard as loadSequenceRef in useAutoRunDocumentLoader).
			const refreshSequence = ++refreshSequenceRef.current;
			const isStale = () =>
				refreshSequence !== refreshSequenceRef.current ||
				useSessionStore.getState().activeSessionId !== sessionId;
			setAutoRunIsLoadingDocuments(true);
			try {
				const result = await window.maestro.autorun.listDocs(folderPath, sshRemoteId);
				if (isStale()) return;
				if (result.success) {
					const newFiles = result.files || [];
					setAutoRunDocumentList(newFiles);
					setAutoRunDocumentTree(result.tree || []);
					useBatchStore.getState().setDocumentListTruncation(autoRunListingTruncation(result));
					// The per-document task counts are cached in the batch store and
					// only (re)computed by the Batch Runner for documents missing from
					// that cache, so a document edited on disk kept its stale count
					// until a restart. A refresh re-reads the folder; re-read the
					// counts from disk as well, the same way the document loader does.
					const { counts } = await readTaskCountsAndContent(folderPath, newFiles, sshRemoteId);
					if (isStale()) return;
					useBatchStore.getState().setDocumentTaskCounts(counts);

					// Show flash notification with result
					const diff = newFiles.length - previousCount;
					let message: string;
					if (diff > 0) {
						message = `Found ${diff} new document${diff === 1 ? '' : 's'}`;
					} else if (diff < 0) {
						message = `${Math.abs(diff)} document${Math.abs(diff) === 1 ? '' : 's'} removed`;
					} else {
						message = 'Refresh complete, no new documents';
					}
					if (!silent) {
						setSuccessFlashNotification(message);
						setTimeout(() => setSuccessFlashNotification(null), 2000);
					}
					return;
				}
			} finally {
				// A superseded refresh must not clear the loading flag the newer
				// refresh still owns.
				if (refreshSequence === refreshSequenceRef.current) {
					setAutoRunIsLoadingDocuments(false);
				}
			}
		},
		[
			autoRunDocumentList.length,
			setAutoRunDocumentList,
			setAutoRunDocumentTree,
			setAutoRunIsLoadingDocuments,
			setSuccessFlashNotification,
		]
	);

	// Auto Run open setup handler
	// If no folder is configured, directly open the folder picker (the native dialog for a local
	// agent, the remote folder picker for an SSH or hosted one: the same step in every mode).
	// If folder exists, open modal to allow changing it
	const handleAutoRunOpenSetup = useCallback(async () => {
		const activeSession = selectActiveSession(useSessionStore.getState());
		if (isPairedStationSession(activeSession)) {
			notifyToast({
				color: 'orange',
				title: 'Unavailable for paired station',
				message: PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
			});
			return;
		}
		if (activeSession?.autoRunFolderPath) {
			// Folder exists - open modal to change it
			setAutoRunSetupModalOpen(true);
			return;
		}
		// The picker stays open while the user can switch agents, so the pick belongs to the agent
		// that opened it, by id, not to whichever agent is active when it resolves.
		const openerId = activeSession?.id;
		const folder = await pickDirectory({
			sshRemoteId: pathPickerRemoteId(activeSession),
			title: 'Select Auto Run Folder',
			startPath: activeSession?.cwd,
		});
		if (folder && openerId) {
			handleAutoRunFolderSelected(folder, openerId);
		}
	}, [setAutoRunSetupModalOpen, handleAutoRunFolderSelected]);

	// Auto Run create new document handler
	const handleAutoRunCreateDocument = useCallback(
		async (filename: string): Promise<boolean> => {
			const activeSession = selectActiveSession(useSessionStore.getState());
			if (!activeSession?.autoRunFolderPath || isPairedStationSession(activeSession)) return false;

			const sshRemoteId = getSessionSshRemoteId(activeSession);
			try {
				// Create the document with empty content so placeholder hint shows
				const result = await window.maestro.autorun.writeDoc(
					activeSession.autoRunFolderPath,
					filename + '.md',
					'',
					sshRemoteId
				);

				if (result.success) {
					// Refresh the document list
					const listResult = await window.maestro.autorun.listDocs(
						activeSession.autoRunFolderPath,
						sshRemoteId
					);
					if (listResult.success) {
						setAutoRunDocumentList(listResult.files || []);
						setAutoRunDocumentTree(listResult.tree || []);
						useBatchStore
							.getState()
							.setDocumentListTruncation(autoRunListingTruncation(listResult));
					}

					patchSession(activeSession.id, (s) => ({
						...s,
						autoRunSelectedFile: filename,
						autoRunContent: '',
						autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
						autoRunMode: 'edit',
					}));

					return true;
				}
				return false;
			} catch (error) {
				logger.error('Failed to create document:', undefined, error);
				return false;
			}
		},
		[patchSession, setAutoRunDocumentList, setAutoRunDocumentTree]
	);

	return {
		handleAutoRunFolderSelected,
		handleStartBatchRun,
		getDocumentTaskCount,
		handleAutoRunContentChange,
		handleAutoRunModeChange,
		handleAutoRunStateChange,
		handleAutoRunSelectDocument,
		handleAutoRunRefresh,
		handleAutoRunOpenSetup,
		handleAutoRunCreateDocument,
	};
}
