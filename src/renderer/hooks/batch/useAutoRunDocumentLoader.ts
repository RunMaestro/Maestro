/**
 * useAutoRunDocumentLoader - extracted from App.tsx
 *
 * Loads and watches Auto Run documents for the active session:
 *   - Counts tasks (checked/unchecked) in document content
 *   - Loads document list, tree, and task counts on session switch
 *   - Watches folder for file changes and reloads data
 *   - Updates per-session autoRunContent when selected file changes
 *
 * Reads from: sessionStore (narrow Auto Run fields), batchStore (document setters)
 */

import { useEffect, useCallback, useRef } from 'react';
import { useSessionStore, selectActiveSession, updateSessionWith } from '../../stores/sessionStore';
import { useBatchStore } from '../../stores/batchStore';
import { useUIStore } from '../../stores/uiStore';
import { isWebDesktop } from '../../utils/runtimeContext';
import { captureException } from '../../utils/sentry';
import { isExpectedBridgeError } from '../../../shared/bridgeError';
import { isPairedStationRemoteId, isPairedStationSession } from '../../../shared/executionTarget';
import { countMarkdownTasks } from './batchUtils';

// ============================================================================
// Return type
// ============================================================================

export interface UseAutoRunDocumentLoaderReturn {
	/** Load task counts for a set of documents in a folder */
	loadTaskCounts: (
		folderPath: string,
		documents: string[],
		sshRemoteId?: string
	) => Promise<Map<string, { completed: number; total: number }>>;
}

// SSH remote folders can't use chokidar, so we poll. The first iteration is
// scheduled after this delay (not immediate) so it doesn't double-fetch on top
// of the loader effect's initial pass.
const REMOTE_POLL_INTERVAL_MS = 20000;

// ============================================================================
// Hook implementation
// ============================================================================

/**
 * Reads each Auto Run document once, counts its markdown tasks, and optionally
 * captures the content of a single document so callers don't have to re-read
 * it. `captureInList` tells the caller whether the requested capture target
 * was part of the documents list (so they can decide whether to fall back to
 * an explicit read for a stale selectedFile).
 *
 * Shared by the document loader (initial load, file watcher, SSH poll) and
 * the manual "Refresh document list" handler so both refresh the per-document
 * task counts the same way.
 */
export async function readTaskCountsAndContent(
	folderPath: string,
	documents: string[],
	sshRemoteId: string | undefined,
	captureContentFor?: string
): Promise<{
	counts: Map<string, { completed: number; total: number }>;
	capturedContent: string | undefined;
	captureInList: boolean;
}> {
	const counts = new Map<string, { completed: number; total: number }>();
	let capturedContent: string | undefined;
	const captureInList = !!captureContentFor && documents.includes(captureContentFor);
	if (isPairedStationRemoteId(sshRemoteId)) {
		return { counts, capturedContent, captureInList };
	}

	await Promise.all(
		documents.map(async (docPath) => {
			try {
				const result = await window.maestro.autorun.readDoc(
					folderPath,
					docPath + '.md',
					sshRemoteId
				);
				if (result.success && result.content) {
					const taskCount = countMarkdownTasks(result.content);
					if (taskCount.total > 0) {
						counts.set(docPath, {
							completed: taskCount.checked,
							total: taskCount.total,
						});
					}
					if (captureContentFor && captureContentFor === docPath) {
						capturedContent = result.content;
					}
				}
			} catch {
				// Ignore errors for individual documents
			}
		})
	);

	return { counts, capturedContent, captureInList };
}

export function useAutoRunDocumentLoader(): UseAutoRunDocumentLoaderReturn {
	const loadSequenceRef = useRef(0);
	// (sessionId|folder|sshRemoteId) tuple whose document list has FINISHED
	// loading - lets us distinguish a true session/folder change (full reload)
	// from a `selectedFile`-only change (single-file content fetch). It is set
	// only once the list and its task counts land, never when a load starts: switching to an agent
	// mid-run makes auto-follow change the selected file while the list is still
	// loading, which cancels that load, and a key recorded up front sent the
	// next pass down the single-file branch and left the list empty for good.
	const loadedStructureKeyRef = useRef<string | null>(null);

	// PERF: Never useSessionStore(selectActiveSession). Streamed logs/tokens would
	// wake App via this hook. Subscribe only to Auto Run path fields that
	// should re-run the loader / watcher. Use the resolved agent id (same
	// fallback as selectActiveSession) so field reads and writes stay aligned.
	const activeSessionId = useSessionStore((s) => selectActiveSession(s)?.id);
	const autoRunFolderPath = useSessionStore((s) => selectActiveSession(s)?.autoRunFolderPath);
	const autoRunSelectedFile = useSessionStore((s) => selectActiveSession(s)?.autoRunSelectedFile);
	const isPairedStation = useSessionStore((s) => isPairedStationSession(selectActiveSession(s)));
	const autoRunSshRemoteId = useSessionStore((s) => {
		const session = selectActiveSession(s);
		if (!session || isPairedStationSession(session)) return undefined;
		return session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
	});

	// --- Store actions (stable via getState) ---
	const {
		setDocumentList: setAutoRunDocumentList,
		setDocumentTree: setAutoRunDocumentTree,
		setIsLoadingDocuments: setAutoRunIsLoadingDocuments,
		setDocumentTaskCounts: setAutoRunDocumentTaskCounts,
	} = useBatchStore.getState();

	// Public API: load task counts for all documents (back-compat signature)
	const loadTaskCounts = useCallback(
		async (folderPath: string, documents: string[], sshRemoteId?: string) => {
			if (isPairedStationRemoteId(sshRemoteId)) return new Map();
			const { counts } = await readTaskCountsAndContent(folderPath, documents, sshRemoteId);
			return counts;
		},
		[]
	);

	// Helper: update a session's autoRunContent if it actually changed.
	const applySelectedContent = useCallback((sessionId: string, nextContent: string) => {
		updateSessionWith(sessionId, (s) =>
			s.autoRunContent === nextContent
				? s
				: {
						...s,
						autoRunContent: nextContent,
						autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
					}
		);
	}, []);

	const autoRunPanelActive = useUIStore(
		(s) => !isWebDesktop() || (s.rightPanelOpen && s.activeRightTab === 'autorun')
	);
	const hasActiveBatchForSession = useBatchStore((s) =>
		Boolean(activeSessionId && s.batchRunStates[activeSessionId]?.isRunning)
	);
	const shouldLoadAutoRunDocs = autoRunPanelActive || hasActiveBatchForSession;

	// Loader effect: full reload on session/folder/sshRemoteId change,
	// targeted single-file content fetch when only selectedFile changes.
	useEffect(() => {
		const currentLoadSequence = ++loadSequenceRef.current;

		if (!autoRunFolderPath || !activeSessionId || !shouldLoadAutoRunDocs || isPairedStation) {
			loadedStructureKeyRef.current = null;
			setAutoRunDocumentList([]);
			setAutoRunDocumentTree([]);
			setAutoRunDocumentTaskCounts(new Map());
			setAutoRunIsLoadingDocuments(false);
			return;
		}

		const folderPath = autoRunFolderPath;
		const sshRemoteId = autoRunSshRemoteId;
		const selectedFile = autoRunSelectedFile;
		const sessionId = activeSessionId;

		const structureKey = `${activeSessionId}|${folderPath}|${sshRemoteId ?? ''}`;
		const structureChanged = loadedStructureKeyRef.current !== structureKey;

		const load = async () => {
			if (structureChanged) {
				// Full reload: list + counts + selected file (deduped).
				setAutoRunIsLoadingDocuments(true);
				setAutoRunDocumentList([]);
				setAutoRunDocumentTree([]);
				setAutoRunDocumentTaskCounts(new Map());
				try {
					const listResult = await window.maestro.autorun.listDocs(folderPath, sshRemoteId);
					if (currentLoadSequence !== loadSequenceRef.current) return;
					if (listResult.success) {
						const files = listResult.files || [];
						setAutoRunDocumentList(files);
						setAutoRunDocumentTree(listResult.tree || []);

						const { counts, capturedContent, captureInList } = await readTaskCountsAndContent(
							folderPath,
							files,
							sshRemoteId,
							selectedFile
						);
						if (currentLoadSequence !== loadSequenceRef.current) return;
						setAutoRunDocumentTaskCounts(counts);
						loadedStructureKeyRef.current = structureKey;

						if (selectedFile) {
							let content: string;
							if (captureInList) {
								// Already read during task counting - reuse it.
								content = capturedContent ?? '';
							} else {
								// Selected file isn't in the listing (stale ref); read explicitly.
								const contentResult = await window.maestro.autorun.readDoc(
									folderPath,
									selectedFile + '.md',
									sshRemoteId
								);
								if (currentLoadSequence !== loadSequenceRef.current) return;
								content = contentResult.success ? contentResult.content || '' : '';
							}
							updateSessionWith(sessionId, (s) => ({
								...s,
								autoRunContent: content,
								autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
							}));
						}
					}
				} finally {
					if (currentLoadSequence === loadSequenceRef.current) {
						setAutoRunIsLoadingDocuments(false);
					}
				}
			} else if (selectedFile) {
				// Only the selected file changed - read just that file.
				const contentResult = await window.maestro.autorun.readDoc(
					folderPath,
					selectedFile + '.md',
					sshRemoteId
				);
				if (currentLoadSequence !== loadSequenceRef.current) return;
				const newContent = contentResult.success ? contentResult.content || '' : '';
				updateSessionWith(sessionId, (s) => ({
					...s,
					autoRunContent: newContent,
					autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
				}));
			}
		};

		void load().catch((error) => {
			if (isExpectedBridgeError(error)) return;
			console.warn('[AutoRun] Failed to load documents', error);
			captureException(error, {
				extra: { operation: 'useAutoRunDocumentLoader.load' },
			});
		});
		// Note: Use primitive values (remoteId) not object refs (sessionSshRemoteConfig) to avoid infinite re-render loops
	}, [
		activeSessionId,
		autoRunFolderPath,
		autoRunSelectedFile,
		autoRunSshRemoteId,
		isPairedStation,
		shouldLoadAutoRunDocs,
	]);

	// File watching for Auto Run - watch whenever a folder is configured
	// Updates reflect immediately whether from batch runs, terminal commands, or external editors
	// Note: For SSH remote sessions, file watching via chokidar is not available.
	// The backend returns isRemote: true and the UI should use polling instead.
	useEffect(() => {
		const sessionId = activeSessionId;
		const folderPath = autoRunFolderPath;
		const sshRemoteId = autoRunSshRemoteId;

		// Only watch if folder is set and Auto Run is active (avoiding 40+ doc reads per switch on web/mobile).
		// Paired Zero-SSH station sessions never watch the hub's local disk.
		if (!folderPath || !sessionId || !shouldLoadAutoRunDocs || isPairedStation) return;

		let disposed = false;
		let unsubscribe = () => {};
		let remotePollTimeout: ReturnType<typeof setTimeout> | null = null;
		let isRefreshing = false;
		// Work queued behind the pass in flight: a full pass (list and re-read
		// every document), or a re-read of only the documents whose content changed.
		let fullRefreshQueued = false;
		const changedDocsQueued = new Set<string>();

		const refreshAutoRunData = async () => {
			const listResult = await window.maestro.autorun.listDocs(folderPath, sshRemoteId);
			if (disposed) return;
			if (!listResult.success) return;

			const files = listResult.files || [];
			setAutoRunDocumentList(files);
			setAutoRunDocumentTree(listResult.tree || []);

			// Re-read selectedFile from the store at refresh time (the user may
			// have switched docs since this effect was set up).
			const currentSelected = useSessionStore
				.getState()
				.sessions.find((s) => s.id === sessionId)?.autoRunSelectedFile;

			const { counts, capturedContent, captureInList } = await readTaskCountsAndContent(
				folderPath,
				files,
				sshRemoteId,
				currentSelected
			);
			if (disposed) return;
			setAutoRunDocumentTaskCounts(counts);

			if (currentSelected) {
				let nextContent: string;
				if (captureInList) {
					nextContent = capturedContent ?? '';
				} else {
					const contentResult = await window.maestro.autorun.readDoc(
						folderPath,
						currentSelected + '.md',
						sshRemoteId
					);
					if (disposed) return;
					if (!contentResult.success) return;
					nextContent = contentResult.content || '';
				}
				applySelectedContent(sessionId, nextContent);
			}
		};

		// An edit to a document already in the list changes only that document's
		// task count and, when it is the open one, its content. Re-reading the whole
		// folder for it cost one IPC read per document: 317 reads for every checkbox
		// an Auto Run ticked in a large playbooks folder. A document that cannot be
		// read (removed mid-flight) falls back to a full pass.
		const refreshChangedDocuments = async (filenames: string[]) => {
			const currentSelected = useSessionStore
				.getState()
				.sessions.find((s) => s.id === sessionId)?.autoRunSelectedFile;
			const { updateTaskCount } = useBatchStore.getState();

			await Promise.all(
				filenames.map(async (filename) => {
					const result = await window.maestro.autorun.readDoc(
						folderPath,
						filename + '.md',
						sshRemoteId
					);
					if (disposed) return;
					if (!result.success) {
						fullRefreshQueued = true;
						return;
					}
					const content = result.content || '';
					const taskCount = countMarkdownTasks(content);
					updateTaskCount(filename, taskCount.checked, taskCount.total);
					if (filename === currentSelected) {
						applySelectedContent(sessionId, content);
					}
				})
			);
		};

		(async () => {
			const watchResult = await window.maestro.autorun.watchFolder(folderPath, sshRemoteId);
			if (disposed) return;

			// SSH remote sessions don't support file watchers; fall back to polling.
			// Pause polling while the window is hidden and wake immediately on return.
			if ((watchResult as any)?.isRemote) {
				const scheduleNextPoll = () => {
					if (disposed || remotePollTimeout) return;
					remotePollTimeout = setTimeout(() => {
						remotePollTimeout = null;
						void runRemotePoll();
					}, REMOTE_POLL_INTERVAL_MS);
				};
				const runRemotePoll = async () => {
					if (disposed || isRefreshing) return;
					if (typeof document !== 'undefined' && document.hidden) return;
					isRefreshing = true;
					try {
						await refreshAutoRunData();
					} finally {
						isRefreshing = false;
						if (!disposed && (typeof document === 'undefined' || !document.hidden)) {
							scheduleNextPoll();
						}
					}
				};
				const handleVisibilityChange = () => {
					if (disposed || document.hidden) return;
					if (remotePollTimeout) {
						clearTimeout(remotePollTimeout);
						remotePollTimeout = null;
					}
					void runRemotePoll();
				};
				if (typeof document !== 'undefined') {
					document.addEventListener('visibilitychange', handleVisibilityChange);
					const prevUnsub = unsubscribe;
					unsubscribe = () => {
						document.removeEventListener('visibilitychange', handleVisibilityChange);
						prevUnsub();
					};
				}
				// Defer the first poll. The loader effect just performed the
				// initial pass; firing immediately would duplicate that work.
				if (typeof document === 'undefined' || !document.hidden) {
					scheduleNextPoll();
				}
				return;
			}

			// Local sessions use file change events. The watcher sends one event
			// per changed file, so a copy or extract of hundreds of documents
			// arrives as hundreds of events. Run at most one pass at a time and fold
			// every event that lands meanwhile into a single trailing pass (#2208).
			// A content edit to a listed document re-reads only that document; an
			// add, a removal, or an event of unknown kind lists the folder again.
			const refreshCoalesced = async () => {
				if (isRefreshing) return;
				isRefreshing = true;
				// A failed pass must not swallow the refresh queued behind it: the
				// document list would stay stale until some later file event. Keep
				// draining, then surface the first failure once the queue is empty.
				let firstError: unknown;
				let failed = false;
				try {
					while ((fullRefreshQueued || changedDocsQueued.size > 0) && !disposed) {
						const full = fullRefreshQueued;
						const changed = [...changedDocsQueued];
						fullRefreshQueued = false;
						changedDocsQueued.clear();
						try {
							// A full pass re-reads every document, the changed ones included.
							await (full ? refreshAutoRunData() : refreshChangedDocuments(changed));
						} catch (err) {
							if (!failed) {
								failed = true;
								firstError = err;
							}
						}
					}
				} finally {
					isRefreshing = false;
				}
				if (failed) throw firstError;
			};
			unsubscribe = window.maestro.autorun.onFileChanged(async (data) => {
				if (disposed) return;
				if (data.folderPath !== folderPath) return;

				const isListedEdit =
					data.eventType === 'change' &&
					useBatchStore.getState().documentList.includes(data.filename);
				if (isListedEdit) {
					changedDocsQueued.add(data.filename);
				} else {
					fullRefreshQueued = true;
				}
				await refreshCoalesced().catch((error) => {
					if (isExpectedBridgeError(error)) return;
					throw error;
				});
			});
		})().catch((error) => {
			// The bridge can lose the acknowledgement after the host accepted
			// this request. Report the failure without retrying the mutation.
			console.warn('[AutoRun] Failed to watch folder', error);
			if (!isExpectedBridgeError(error)) {
				captureException(error, {
					extra: { operation: 'useAutoRunDocumentLoader.watchFolder' },
				});
			}
		});

		// Cleanup: stop watching when folder changes or unmount
		return () => {
			disposed = true;
			if (remotePollTimeout) {
				clearTimeout(remotePollTimeout);
				remotePollTimeout = null;
			}
			void window.maestro.autorun.unwatchFolder(folderPath).catch((error) => {
				console.warn('[AutoRun] Failed to unwatch folder', error);
				if (!isExpectedBridgeError(error)) {
					captureException(error, {
						extra: { operation: 'useAutoRunDocumentLoader.unwatchFolder' },
					});
				}
			});
			unsubscribe();
		};
		// Intentionally NOT depending on autoRunSelectedFile - the watcher reads
		// the latest selected file from the store at refresh time, so changing
		// the selected doc shouldn't tear down and re-establish the watcher.
		// Note: Use primitive values (remoteId) not object refs (sessionSshRemoteConfig) to avoid infinite re-render loops
	}, [
		activeSessionId,
		autoRunFolderPath,
		autoRunSshRemoteId,
		isPairedStation,
		shouldLoadAutoRunDocs,
		applySelectedContent,
	]);

	return { loadTaskCounts };
}
