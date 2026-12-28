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
import { autoRunListingTruncation } from '../../../shared/autoRunDocumentLimit';
import type { AutoRunTreeNode } from './useAutoRunHandlers';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';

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
 * Store a `listDocs` result: the document list, its tree, and whether the
 * folder held more documents than the listing carries (the Auto Run panel
 * warns when it did). Every place that loads the list for the active agent
 * goes through this so the warning never describes another folder.
 */
export function applyAutoRunListing(listResult: {
	files?: string[];
	tree?: AutoRunTreeNode[];
	truncated?: boolean;
	totalFound?: number;
}): void {
	const { setDocumentList, setDocumentTree, setDocumentListTruncation } = useBatchStore.getState();
	setDocumentList(listResult.files || []);
	setDocumentTree(listResult.tree || []);
	setDocumentListTruncation(autoRunListingTruncation(listResult));
}

/**
 * Counts the markdown tasks of every Auto Run document, and optionally
 * captures the content of a single document so callers don't have to re-read
 * it. `captureInList` tells the caller whether the requested capture target
 * was part of the documents list (so they can decide whether to fall back to
 * an explicit read for a stale selectedFile).
 *
 * One `autorun:countTasks` call: the main process reads the documents with
 * bounded concurrency and sends back only the counts. Reading each document
 * over its own `readDoc` call cost one IPC round trip per document and carried
 * every file's content into the renderer, which froze the UI on a folder of
 * thousands of documents.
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
	const captureInList = !!captureContentFor && documents.includes(captureContentFor);
	if (isPairedStationRemoteId(sshRemoteId) || documents.length === 0) {
		return { counts, capturedContent: undefined, captureInList };
	}

	const result = await window.maestro.autorun.countTasks(
		folderPath,
		documents,
		sshRemoteId,
		captureInList ? captureContentFor : undefined
	);
	if (!result.success) {
		return { counts, capturedContent: undefined, captureInList };
	}
	for (const [docPath, count] of Object.entries(result.counts ?? {})) {
		// A document with no tasks has no entry (see batchStore.updateTaskCount).
		if (count.total > 0) counts.set(docPath, count);
	}
	// An empty document reads as no capture, the same as before: callers fall
	// back to ''.
	return { counts, capturedContent: result.capturedContent || undefined, captureInList };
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
		return getSessionSshRemoteId(session);
	});

	// --- Store actions (stable via getState) ---
	const {
		setDocumentList: setAutoRunDocumentList,
		setDocumentTree: setAutoRunDocumentTree,
		setIsLoadingDocuments: setAutoRunIsLoadingDocuments,
		setDocumentTaskCounts: setAutoRunDocumentTaskCounts,
		setDocumentListTruncation: setAutoRunDocumentListTruncation,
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
			setAutoRunDocumentListTruncation(null);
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
				setAutoRunDocumentListTruncation(null);
				try {
					const listResult = await window.maestro.autorun.listDocs(folderPath, sshRemoteId);
					if (currentLoadSequence !== loadSequenceRef.current) return;
					if (listResult.success) {
						const files = listResult.files || [];
						applyAutoRunListing(listResult);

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
		// every document), a re-list of the folder for documents that were added,
		// removed, or are not in the list yet, or a re-read of only the documents
		// whose content changed.
		let fullRefreshQueued = false;
		const changedDocsQueued = new Set<string>();
		const renamedDocsQueued = new Set<string>();

		const refreshAutoRunData = async () => {
			const listResult = await window.maestro.autorun.listDocs(folderPath, sshRemoteId);
			if (disposed) return;
			if (!listResult.success) return;

			const files = listResult.files || [];
			applyAutoRunListing(listResult);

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
		// an Auto Run ticked in a large playbooks folder. The changed documents are
		// counted in one `countTasks` call. A document that cannot be read (removed
		// mid-flight) falls back to a full pass.
		const refreshChangedDocuments = async (filenames: string[]) => {
			const currentSelected = useSessionStore
				.getState()
				.sessions.find((s) => s.id === sessionId)?.autoRunSelectedFile;
			const selectedChanged = !!currentSelected && filenames.includes(currentSelected);

			const result = await window.maestro.autorun.countTasks(
				folderPath,
				filenames,
				sshRemoteId,
				selectedChanged ? currentSelected : undefined
			);
			if (disposed) return;
			if (!result.success) {
				fullRefreshQueued = true;
				return;
			}
			if (result.unreadable && result.unreadable.length > 0) {
				fullRefreshQueued = true;
			}
			const { updateTaskCount } = useBatchStore.getState();
			for (const [filename, count] of Object.entries(result.counts ?? {})) {
				updateTaskCount(filename, count.completed, count.total);
			}
			if (selectedChanged && currentSelected && result.counts?.[currentSelected]) {
				applySelectedContent(sessionId, result.capturedContent || '');
			}
		};

		// A document added to or removed from the folder changes the list, and
		// only its own task count. A looping Auto Run adds one working copy under
		// `runs/` per loop, and re-reading the whole folder for each one grew with
		// the square of the loop count (#2346: 233 reads per new document). List
		// the folder again, drop the counts of documents that left it, and read
		// only the documents the events named.
		const refreshDocumentList = async (touched: string[]) => {
			const listResult = await window.maestro.autorun.listDocs(folderPath, sshRemoteId);
			if (disposed) return;
			if (!listResult.success) return;

			const files = listResult.files || [];
			const previouslyListed = new Set(useBatchStore.getState().documentList);
			applyAutoRunListing(listResult);

			const present = new Set(files);
			setAutoRunDocumentTaskCounts((prev) => {
				let next: Map<string, { completed: number; total: number }> | null = null;
				for (const name of prev.keys()) {
					if (present.has(name)) continue;
					next ??= new Map(prev);
					next.delete(name);
				}
				return next ?? prev;
			});

			// The open document is read even when it left the list, so its editor
			// empties the same way a full pass would empty it.
			const currentSelected = useSessionStore
				.getState()
				.sessions.find((s) => s.id === sessionId)?.autoRunSelectedFile;
			const toRead = new Set(
				touched.filter((name) => present.has(name) || name === currentSelected)
			);
			// A document can enter the list under a path no event named: the
			// scanner lists one path per real directory, so removing one of two
			// symlinks to a folder surfaces its documents under the other.
			for (const name of files) {
				if (!previouslyListed.has(name)) toRead.add(name);
			}
			if (toRead.size > 0) await refreshChangedDocuments([...toRead]);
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
			// add, a removal, or an edit to an unlisted document lists the folder
			// again and reads only the documents named. Only a document that could
			// not be read falls back to a full pass.
			const refreshCoalesced = async () => {
				if (isRefreshing) return;
				isRefreshing = true;
				// A failed pass must not swallow the refresh queued behind it: the
				// document list would stay stale until some later file event. Keep
				// draining, then surface the first failure once the queue is empty.
				let firstError: unknown;
				let failed = false;
				try {
					while (
						(fullRefreshQueued || changedDocsQueued.size > 0 || renamedDocsQueued.size > 0) &&
						!disposed
					) {
						const full = fullRefreshQueued;
						const changed = [...changedDocsQueued];
						const renamed = [...renamedDocsQueued];
						fullRefreshQueued = false;
						changedDocsQueued.clear();
						renamedDocsQueued.clear();
						try {
							// A full pass re-reads every document, the named ones included.
							if (full) await refreshAutoRunData();
							else if (renamed.length > 0) await refreshDocumentList([...renamed, ...changed]);
							else await refreshChangedDocuments(changed);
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

				const { documentList, documentListTruncation } = useBatchStore.getState();
				const isEdit = data.eventType === 'change';
				const isListedEdit = isEdit && documentList.includes(data.filename);
				if (isListedEdit) {
					changedDocsQueued.add(data.filename);
				} else if (isEdit && documentListTruncation) {
					// An edit to a document past the listing cap changes nothing the
					// list shows. Rescanning a folder of thousands of documents for it
					// is exactly the work the cap exists to avoid. The open document is
					// the exception: the editor shows it, so read that one document
					// again, or a later save would overwrite the edit on disk.
					const currentSelected = useSessionStore
						.getState()
						.sessions.find((s) => s.id === sessionId)?.autoRunSelectedFile;
					if (data.filename !== currentSelected) return;
					changedDocsQueued.add(data.filename);
				} else {
					renamedDocsQueued.add(data.filename);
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
