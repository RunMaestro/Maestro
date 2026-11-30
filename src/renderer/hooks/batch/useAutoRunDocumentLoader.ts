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
import { useSessionStore, selectActiveSession } from '../../stores/sessionStore';
import { useBatchStore } from '../../stores/batchStore';
import { mapWithConcurrency } from '../../../shared/concurrency';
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

/**
 * Most document reads one task-count pass keeps in flight. Each read is a
 * main-process handler that loads the whole file into a string, and an
 * unbounded `Promise.all` over a folder holding thousands of documents started
 * all of them at the same moment. libuv's threadpool serializes past a handful
 * of reads anyway, so the cap costs nothing on a small folder.
 */
export const AUTO_RUN_DOC_READ_CONCURRENCY = 16;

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
	captureContentFor?: string,
	isCancelled?: () => boolean
): Promise<{
	counts: Map<string, { completed: number; total: number }>;
	capturedContent: string | undefined;
	captureInList: boolean;
}> {
	const counts = new Map<string, { completed: number; total: number }>();
	let capturedContent: string | undefined;
	const captureInList = !!captureContentFor && documents.includes(captureContentFor);

	await mapWithConcurrency(documents, AUTO_RUN_DOC_READ_CONCURRENCY, async (docPath) => {
		// A pass nobody is waiting for (the user switched agents, or the watcher
		// was torn down) stops issuing reads. Its caller discards the result.
		if (isCancelled?.()) return;
		try {
			const result = await window.maestro.autorun.readDoc(folderPath, docPath + '.md', sshRemoteId);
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
	});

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
	const autoRunSshRemoteId = useSessionStore((s) => {
		const session = selectActiveSession(s);
		return session?.sshRemoteId || session?.sessionSshRemoteConfig?.remoteId || undefined;
	});

	// --- Store actions (stable via getState) ---
	const { setSessions } = useSessionStore.getState();
	const {
		setDocumentList: setAutoRunDocumentList,
		setDocumentTree: setAutoRunDocumentTree,
		setIsLoadingDocuments: setAutoRunIsLoadingDocuments,
		setDocumentTaskCounts: setAutoRunDocumentTaskCounts,
	} = useBatchStore.getState();

	// Public API: load task counts for all documents (back-compat signature)
	const loadTaskCounts = useCallback(
		async (folderPath: string, documents: string[], sshRemoteId?: string) => {
			const { counts } = await readTaskCountsAndContent(folderPath, documents, sshRemoteId);
			return counts;
		},
		[]
	);

	// Helper: update a session's autoRunContent if it actually changed.
	const applySelectedContent = useCallback(
		(sessionId: string, nextContent: string) => {
			setSessions((prev) => {
				const target = prev.find((s) => s.id === sessionId);
				if (!target) return prev;
				if (target.autoRunContent === nextContent) return prev;
				return prev.map((s) =>
					s.id === sessionId
						? {
								...s,
								autoRunContent: nextContent,
								autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
							}
						: s
				);
			});
		},
		[setSessions]
	);

	// Loader effect: full reload on session/folder/sshRemoteId change,
	// targeted single-file content fetch when only selectedFile changes.
	useEffect(() => {
		const currentLoadSequence = ++loadSequenceRef.current;

		if (!autoRunFolderPath || !activeSessionId) {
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
							selectedFile,
							() => currentLoadSequence !== loadSequenceRef.current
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
							setSessions((prev) =>
								prev.map((s) =>
									s.id === sessionId
										? {
												...s,
												autoRunContent: content,
												autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
											}
										: s
								)
							);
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
				setSessions((prev) =>
					prev.map((s) =>
						s.id === sessionId
							? {
									...s,
									autoRunContent: newContent,
									autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
								}
							: s
					)
				);
			}
		};

		load();
		// Note: Use primitive values (remoteId) not object refs (sessionSshRemoteConfig) to avoid infinite re-render loops
	}, [activeSessionId, autoRunFolderPath, autoRunSelectedFile, autoRunSshRemoteId]);

	// File watching for Auto Run - watch whenever a folder is configured
	// Updates reflect immediately whether from batch runs, terminal commands, or external editors
	// Note: For SSH remote sessions, file watching via chokidar is not available.
	// The backend returns isRemote: true and the UI should use polling instead.
	useEffect(() => {
		const sessionId = activeSessionId;
		const folderPath = autoRunFolderPath;
		const sshRemoteId = autoRunSshRemoteId;

		// Only watch if folder is set
		if (!folderPath || !sessionId) return;

		let disposed = false;
		let unsubscribe = () => {};
		let remotePollTimeout: ReturnType<typeof setTimeout> | null = null;
		let isRefreshing = false;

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
				currentSelected,
				() => disposed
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

		// One local refresh at a time. The main-process watcher sends one event per
		// changed document, so a checkout or `tar -x` that lands hundreds of markdown
		// files in the folder arrives here as hundreds of events in the same tick.
		// A refresh per event started that many full passes at once, each a
		// recursive `listDocs` walk followed by a read of every document, and the
		// main process ran out of V8 heap serving them. Events that arrive while a
		// pass runs collapse into one trailing pass, because the running pass may
		// already have walked past the file that changed.
		let localRefreshRunning = false;
		let localRefreshQueued = false;
		const requestLocalRefresh = async () => {
			if (localRefreshRunning) {
				localRefreshQueued = true;
				return;
			}
			localRefreshRunning = true;
			// A pass that rejects must not drop the queued one: the queued change may be
			// the one that matters. The first failure is kept and rethrown after the loop,
			// so it still reaches the event listener.
			let failure: { error: unknown } | undefined;
			try {
				do {
					localRefreshQueued = false;
					try {
						await refreshAutoRunData();
					} catch (error) {
						if (!failure) failure = { error };
					}
				} while (localRefreshQueued && !disposed);
			} finally {
				localRefreshRunning = false;
			}
			if (failure) throw failure.error;
		};

		(async () => {
			const watchResult = await window.maestro.autorun.watchFolder(folderPath, sshRemoteId);
			if (disposed) return;

			// SSH remote sessions don't support file watchers; fall back to polling.
			if ((watchResult as any)?.isRemote) {
				const runRemotePoll = async () => {
					if (disposed || isRefreshing) return;
					isRefreshing = true;
					try {
						await refreshAutoRunData();
					} finally {
						isRefreshing = false;
						if (!disposed) {
							remotePollTimeout = setTimeout(() => {
								void runRemotePoll();
							}, REMOTE_POLL_INTERVAL_MS);
						}
					}
				};
				// Defer the first poll. The loader effect just performed the
				// initial pass; firing immediately would duplicate that work.
				remotePollTimeout = setTimeout(() => {
					void runRemotePoll();
				}, REMOTE_POLL_INTERVAL_MS);
				return;
			}

			// Local sessions use file change events.
			unsubscribe = window.maestro.autorun.onFileChanged(async (data) => {
				if (disposed) return;
				if (data.folderPath !== folderPath) return;

				await requestLocalRefresh();
			});
		})();

		// Cleanup: stop watching when folder changes or unmount
		return () => {
			disposed = true;
			if (remotePollTimeout) {
				clearTimeout(remotePollTimeout);
				remotePollTimeout = null;
			}
			window.maestro.autorun.unwatchFolder(folderPath);
			unsubscribe();
		};
		// Intentionally NOT depending on autoRunSelectedFile - the watcher reads
		// the latest selected file from the store at refresh time, so changing
		// the selected doc shouldn't tear down and re-establish the watcher.
		// Note: Use primitive values (remoteId) not object refs (sessionSshRemoteConfig) to avoid infinite re-render loops
	}, [activeSessionId, autoRunFolderPath, autoRunSshRemoteId, applySelectedContent]);

	return { loadTaskCounts };
}
