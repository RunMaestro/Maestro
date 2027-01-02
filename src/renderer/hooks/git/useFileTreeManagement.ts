import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import type { RightPanelHandle } from '../../components/RightPanel';
import type { Session } from '../../types';
import type { FileNode } from '../../types/fileTree';
import {
	loadFileTree,
	loadFileTreeRemoteBatched,
	spliceMaestroIntoTree,
	compareFileTrees,
	shareUnchangedNodes,
	isDepthCappedFolder,
	FileTreeAbortError,
	type FileTreeChanges,
	type SshContext,
	type FileTreeProgress,
	type LocalFileTreeOptions,
	type FileTreeNode,
} from '../../utils/fileExplorer';
import { fuzzyMatch } from '../../utils/search';
import { gitService } from '../../services/git';
import { logger } from '../../utils/logger';
import { useFileExplorerStore } from '../../stores/fileExplorerStore';
import { isWebDesktop } from '../../utils/runtimeContext';
import { useSessionStore, selectActiveSession } from '../../stores/sessionStore';
import { resolveFileTreeRoot } from '../../../shared/fileTreeRoot';
import { CLEARED_FILE_TREE_STATE } from '../../utils/fileTreeRoot';
import {
	DEFAULT_SSH_REDUCE_ENTRY_CAP_FRACTION,
	FILE_EXPLORER_MIN_ENTRIES,
} from '../../stores/settingsStore';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';

/**
 * Retry delay for file tree errors (20 seconds).
 * After an error, we wait this long before attempting to reload.
 */
const FILE_TREE_RETRY_DELAY_MS = 20000;

/**
 * Stable, shared empty tree. Failed loads and 20s retries reuse this ONE
 * reference instead of a fresh `[]`, so a permanently-failing load can't churn
 * fileTree identity every retry. A new array identity invalidates every
 * message's markdown memo and forces a full transcript re-parse (#1180).
 */
const EMPTY_FILE_TREE: FileTreeNode[] = [];

/**
 * Equality for the active Session slice this hook self-subscribes to.
 *
 * Compares fileTree by reference (refresh replaces the array) plus the load /
 * SSH fields effects need. Ignores logs/tokens so App (this hook's host) does
 * not re-render on streaming flushes - those are omitted from
 * activeSessionChromeEquality and must not ride that slice either.
 */
function fileTreeActiveSessionEquality(a: Session | null, b: Session | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.id === b.id &&
		a.cwd === b.cwd &&
		a.projectRoot === b.projectRoot &&
		a.fileTreeRoot === b.fileTreeRoot &&
		a.additionalDirectories === b.additionalDirectories &&
		a.fileTree === b.fileTree &&
		a.fileTreeStats === b.fileTreeStats &&
		a.fileTreeLoading === b.fileTreeLoading &&
		a.fileTreeError === b.fileTreeError &&
		a.fileTreeRetryAt === b.fileTreeRetryAt &&
		a.fileTreeTruncated === b.fileTreeTruncated &&
		a.fileTreeLoadedCap === b.fileTreeLoadedCap &&
		a.sshRemoteId === b.sshRemoteId &&
		a.sessionSshRemoteConfig?.remoteId === b.sessionSshRemoteConfig?.remoteId &&
		a.sessionSshRemoteConfig?.enabled === b.sessionSshRemoteConfig?.enabled
	);
}
/**
 * Options for building SSH context
 */
interface SshContextOptions {
	/** Glob patterns to ignore when indexing remote files */
	ignorePatterns?: string[];
	/** Whether to honor .gitignore files on remote hosts */
	honorGitignore?: boolean;
}

/**
 * Extract SSH context from session for remote file operations.
 * Returns undefined if no SSH remote is configured.
 */
function getSshContext(session: Session, options?: SshContextOptions): SshContext | undefined {
	const sshRemoteId = getSessionSshRemoteId(session);

	logger.debug('getSshContext: session.sshRemoteId', 'FileTreeManagement', {
		sshRemoteId: session.sshRemoteId,
	});
	logger.debug('getSshContext: session.sessionSshRemoteConfig', 'FileTreeManagement', {
		sessionSshRemoteConfig: session.sessionSshRemoteConfig,
	});
	logger.debug('getSshContext: resolved sshRemoteId', 'FileTreeManagement', { sshRemoteId });

	if (!sshRemoteId) {
		logger.debug(
			'getSshContext: No SSH remote ID found, returning undefined',
			'FileTreeManagement'
		);
		return undefined;
	}

	const context: SshContext = {
		sshRemoteId,
		remoteCwd: session.remoteCwd || session.sessionSshRemoteConfig?.workingDirOverride,
		ignorePatterns: options?.ignorePatterns,
		honorGitignore: options?.honorGitignore,
	};
	logger.debug('getSshContext: Returning context', 'FileTreeManagement', context);
	return context;
}

export type { RightPanelHandle } from '../../components/RightPanel';
export type { SshContext } from '../../utils/fileExplorer';

/**
 * Dependencies for the useFileTreeManagement hook.
 */
export interface UseFileTreeManagementDeps {
	/** Ref to sessions for accessing latest state without triggering effect re-runs */
	sessionsRef: React.MutableRefObject<Session[]>;
	/** Session state setter */
	setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
	/** Currently active session ID */
	activeSessionId: string | null;
	/**
	 * Optional injected active session (tests). Prefer omitting so this hook
	 * self-sources fileTree from the store with fileTreeActiveSessionEquality;
	 * do not pass App's chrome-equality slice (fileTree is deliberately omitted
	 * there and would go stale after refresh).
	 */
	activeSession?: Session | null;
	/** Ref to RightPanel for refreshing history */
	rightPanelRef: React.RefObject<RightPanelHandle | null>;
	/** SSH remote ignore patterns (glob patterns) */
	sshRemoteIgnorePatterns?: string[];
	/** Whether to honor .gitignore files on remote hosts */
	sshRemoteHonorGitignore?: boolean;
	/** Local file indexing ignore patterns (glob patterns) */
	localIgnorePatterns?: string[];
	/** Whether to honor local .gitignore files */
	localHonorGitignore?: boolean;
	/** Max recursion depth for the file tree scan (applies to local + remote) */
	fileExplorerMaxDepth?: number;
	/** Max file entries per scan before truncating (applies to local + remote) */
	fileExplorerMaxEntries?: number;
	/**
	 * When true, SSH-backed sessions use a fraction of {@link fileExplorerMaxEntries}
	 * as their cap. Disabled by default - local and remote share the same cap.
	 */
	sshReduceEntryCapEnabled?: boolean;
	/** Fraction (0-1) applied to the entry cap for SSH sessions when scaling is enabled. */
	sshReduceEntryCapFraction?: number;
}

/**
 * Return type for useFileTreeManagement hook.
 */
export interface UseFileTreeManagementReturn {
	/**
	 * Refresh file tree for a session and return detected changes. `skipStats`
	 * leaves the footer's directory-size scan alone, for a rescan that cannot
	 * have changed it (such as opening a folder the depth cap cut off).
	 */
	refreshFileTree: (
		sessionId: string,
		options?: { maxEntriesOverride?: number; skipStats?: boolean }
	) => Promise<FileTreeChanges | undefined>;
	/** Refresh both file tree and git state for a session */
	refreshGitFileState: (sessionId: string) => Promise<void>;
	/**
	 * Cancel the in-flight file tree load for a session. Aborts the underlying
	 * recursion so no further readDir calls (including SSH round-trips) are
	 * issued. Safe to call when no load is in flight.
	 */
	cancelFileTreeLoad: (sessionId: string) => void;
	/** Filtered file tree based on current filter */
	filteredFileTree: FileNode[];
}

/**
 * Hook for file tree management operations.
 *
 * Handles:
 * - Loading file trees for sessions
 * - Refreshing file trees and detecting changes
 * - Refreshing git status (branches, tags, repo detection)
 * - Filtering file trees based on search query
 *
 * @param deps - Hook dependencies
 * @returns File tree management functions and computed values
 */
export function useFileTreeManagement(
	deps: UseFileTreeManagementDeps
): UseFileTreeManagementReturn {
	const {
		sessionsRef,
		setSessions,
		activeSessionId,
		activeSession: activeSessionProp,
		rightPanelRef,
		sshRemoteIgnorePatterns,
		sshRemoteHonorGitignore,
		localIgnorePatterns,
		localHonorGitignore,
		fileExplorerMaxDepth,
		fileExplorerMaxEntries,
		sshReduceEntryCapEnabled,
		sshReduceEntryCapFraction,
	} = deps;

	// PERF: Self-source when App omits activeSession. Narrow equality includes
	// fileTree by reference so refresh/create/delete repaint the Files panel
	// without waking App on streaming log/token flushes.
	const storeActiveSession = useStoreWithEqualityFn(
		useSessionStore,
		selectActiveSession,
		fileTreeActiveSessionEquality
	);
	const activeSession = activeSessionProp !== undefined ? activeSessionProp : storeActiveSession;

	// Fall back to the canonical defaults from settingsStore when deps omit these values
	// (e.g. in tests that don't wire the full settings state through).
	const effectiveMaxDepth = fileExplorerMaxDepth ?? 5;
	const effectiveMaxEntries = fileExplorerMaxEntries ?? 100_000;
	const effectiveSshReduceEnabled = sshReduceEntryCapEnabled ?? false;
	const effectiveSshFraction = sshReduceEntryCapFraction ?? DEFAULT_SSH_REDUCE_ENTRY_CAP_FRACTION;

	/**
	 * Resolve the entry cap for a load. SSH sessions get a smaller cap when
	 * "Reduce entry cap on SSH remotes" is enabled - each remote dir is its own
	 * SSH round-trip, so a tighter cap returns sooner on large remote trees.
	 */
	const resolveMaxEntries = useCallback(
		(isSsh: boolean, baseCap: number): number => {
			if (!isSsh || !effectiveSshReduceEnabled) return baseCap;
			return Math.max(FILE_EXPLORER_MIN_ENTRIES, Math.floor(baseCap * effectiveSshFraction));
		},
		[effectiveSshReduceEnabled, effectiveSshFraction]
	);

	const fileTreeFilter = useFileExplorerStore((s) => s.fileTreeFilter);

	// Signal splash screen that the initial file tree load is done (success or error).
	// Only fires once - subsequent loads (refresh, session switch) don't re-signal.
	const initialFileTreeSignaled = useRef(false);
	const signalInitialFileTreeReady = useCallback(() => {
		if (!initialFileTreeSignaled.current) {
			initialFileTreeSignaled.current = true;
			useSessionStore.getState().setInitialFileTreeReady(true);
		}
	}, []);

	// Safety timeouts: dismiss splash screen even if file tree load is still pending.
	// Prevents SSH-configured sessions with unreachable hosts from blocking app startup
	// indefinitely (SSH connect timeout + retries can take 30-60s).
	// The file tree load continues in the background - the user just isn't blocked.
	//
	// Two layers:
	//   1. File-tree budget (5s after sessionsLoaded) - gives the tree load a full 5s
	//      without session restoration eating into the budget.
	//   2. Absolute backstop (8s from mount) - hard ceiling so the splash never blocks
	//      longer than 8s even if session restoration + file tree both stall.
	const sessionsLoaded = useSessionStore((s) => s.sessionsLoaded);
	useEffect(() => {
		if (!sessionsLoaded) return;
		const timer = setTimeout(() => {
			signalInitialFileTreeReady();
		}, 5000);
		return () => clearTimeout(timer);
	}, [sessionsLoaded, signalInitialFileTreeReady]);

	// Absolute backstop - starts at mount, not gated on anything.
	useEffect(() => {
		const timer = setTimeout(() => {
			signalInitialFileTreeReady();
		}, 8000);
		return () => clearTimeout(timer);
	}, [signalInitialFileTreeReady]);

	// Per-session sequence counters to discard stale file tree loads.
	// Keyed by sessionId so loads for different sessions don't cancel each other.
	// When a newer load starts for the same session, any in-flight load with an
	// older sequence number will discard its result instead of calling setSessions.
	const loadSeqMapRef = useRef<Map<string, number>>(new Map());

	// Per-session AbortControllers for the active file tree load. Used by
	// cancelFileTreeLoad to halt the recursive walk so no further readDir
	// calls (including SSH round-trips) are issued. Replaced on each new load.
	const loadAbortMapRef = useRef<Map<string, AbortController>>(new Map());

	/**
	 * Start a new abort-controlled load for a session. Aborts any prior
	 * in-flight load for the same session and returns a fresh signal.
	 */
	const beginAbortableLoad = useCallback((sessionId: string): AbortSignal => {
		const prior = loadAbortMapRef.current.get(sessionId);
		if (prior) prior.abort();
		const controller = new AbortController();
		loadAbortMapRef.current.set(sessionId, controller);
		return controller.signal;
	}, []);

	const cancelFileTreeLoad = useCallback(
		(sessionId: string) => {
			const controller = loadAbortMapRef.current.get(sessionId);
			if (!controller) return;
			controller.abort();
			loadAbortMapRef.current.delete(sessionId);
			// Invalidate the load even if the pending IPC call resolves normally
			// after abort. The recursive loader checks the signal between reads, but
			// sequence invalidation also protects non-cooperative bridge calls.
			loadSeqMapRef.current.set(sessionId, (loadSeqMapRef.current.get(sessionId) || 0) + 1);
			// Clear the loading UI immediately so the user sees the cancel take effect
			// even if the in-flight readDir hasn't resolved yet.
			setSessions((prev) =>
				prev.map((s) =>
					s.id === sessionId
						? {
								...s,
								fileTreeLoading: false,
								fileTreeLoadingProgress: undefined,
							}
						: s
				)
			);
		},
		[setSessions]
	);

	// WEB-DESKTOP ONLY. A browser client can restore one active session and then
	// immediately follow the desktop's live active-session selection. Every
	// readDir in the recursive walk is a message on the ONE WebSocket the whole
	// bridge shares, so a large tree left walking in the background starves the
	// interactive calls behind it - the reason this cancel exists at all.
	//
	// Electron has no such choke point: readDir runs in main over per-call IPC
	// and competes with nothing. Cancelling there would only throw away a walk
	// the user is going to want. A cancelled load never sets `fileTreeStats`, so
	// the auto-loader restarts it from the top on switch-back, and on a large
	// repo that is a second scan for no gain. Switching agents is not a request
	// to stop loading files.
	//
	// The manual cancel button stays available on both (SSH-only, in
	// FileExplorerPanel) - stopping a slow remote walk is the user's call to
	// make explicitly, not something to infer from them looking elsewhere.
	useEffect(() => {
		if (!isWebDesktop()) return;
		for (const sessionId of loadAbortMapRef.current.keys()) {
			if (sessionId !== activeSessionId) cancelFileTreeLoad(sessionId);
		}
	}, [activeSessionId, cancelFileTreeLoad]);

	/** Increment and return the next sequence number for a session. */
	const nextSeq = useCallback((sessionId: string): number => {
		const seq = (loadSeqMapRef.current.get(sessionId) || 0) + 1;
		loadSeqMapRef.current.set(sessionId, seq);
		return seq;
	}, []);

	/** Check if a sequence number is stale (a newer load has started for this session). */
	const isStale = useCallback((sessionId: string, seq: number): boolean => {
		return seq !== loadSeqMapRef.current.get(sessionId);
	}, []);

	// Build SSH context options from settings
	const sshContextOptions: SshContextOptions = useMemo(
		() => ({
			ignorePatterns: sshRemoteIgnorePatterns,
			honorGitignore: sshRemoteHonorGitignore,
		}),
		[sshRemoteIgnorePatterns, sshRemoteHonorGitignore]
	);

	// Build local file tree options from settings
	const localOptions: LocalFileTreeOptions | undefined = useMemo(
		() =>
			localIgnorePatterns || localHonorGitignore !== undefined
				? { ignorePatterns: localIgnorePatterns, honorGitignore: localHonorGitignore }
				: undefined,
		[localIgnorePatterns, localHonorGitignore]
	);

	/**
	 * Load the full file tree for a session, dispatching to the batched
	 * SSH loader when an SSH context is present and the recursive readdir
	 * walk otherwise. Centralizes the choice so initial-load, refresh, and
	 * git-state-refresh all stay in sync.
	 *
	 * SSH callers may pass `onProgress` and `onPhase` for progressive UI
	 * updates between the `.maestro` and rest-of-tree phases.
	 */
	const scanFullTree = useCallback(
		(
			treeRoot: string,
			sshContext: SshContext | undefined,
			maxEntries: number,
			extras?: {
				/**
				 * The session's expanded folders. Every full load passes them so a
				 * folder opened past the depth cap keeps its contents across refreshes.
				 */
				expandedPaths?: string[];
				/** The tree already held and its digest. Local scans only. */
				known?: LocalFileTreeOptions['known'];
				signal?: AbortSignal;
				onProgress?: (p: FileTreeProgress) => void;
				onPhase?: (
					phase: 'maestro' | 'rest',
					partial: { maestro?: FileTreeNode[]; rest?: FileTreeNode[] }
				) => void;
			}
		) => {
			const expandedPaths = extras?.expandedPaths?.length ? extras.expandedPaths : undefined;
			if (sshContext) {
				return loadFileTreeRemoteBatched(treeRoot, {
					maxDepth: effectiveMaxDepth,
					maxEntries,
					ignorePatterns: sshContext.ignorePatterns ?? [],
					honorGitignore: sshContext.honorGitignore ?? false,
					sshRemoteId: sshContext.sshRemoteId!,
					expandedPaths,
					signal: extras?.signal,
					onProgress: extras?.onProgress,
					onPhase: extras?.onPhase,
				});
			}
			const known = extras?.known;
			return loadFileTree(
				treeRoot,
				effectiveMaxDepth,
				0,
				sshContext,
				extras?.onProgress,
				expandedPaths || known ? { ...localOptions, expandedPaths, known } : localOptions,
				maxEntries,
				extras?.signal
			);
		},
		[effectiveMaxDepth, localOptions]
	);

	// The last tree loaded per folder. Weak, so it never keeps a tree alive itself.
	const lastTreesRef = useRef<Map<string, WeakRef<FileTreeNode[]>>>(new Map());

	// The digest each local tree was loaded with. Trees are never mutated, and an
	// edited one is a new array with no digest here, so it gets a full reply.
	const treeDigestsRef = useRef<WeakMap<FileTreeNode[], string>>(new WeakMap());

	/**
	 * {@link scanFullTree}, with every node that did not change since the agent's
	 * current tree (or the last one loaded for the folder) kept as the same object.
	 * See {@link shareUnchangedNodes} for why.
	 */
	const loadFullTree = useCallback(
		async (
			session: Session,
			treeRoot: string,
			sshContext: SshContext | undefined,
			maxEntries: number,
			extras?: Parameters<typeof scanFullTree>[3]
		) => {
			const treeKey = `${sshContext?.sshRemoteId ?? ''}:${treeRoot}`;
			const previous = session.fileTree?.length
				? session.fileTree
				: (lastTreesRef.current.get(treeKey)?.deref() ?? []);
			const knownDigest = treeDigestsRef.current.get(previous);
			const onPhase = extras?.onPhase;

			const result = await scanFullTree(treeRoot, sshContext, maxEntries, {
				...extras,
				known: knownDigest ? { tree: previous, digest: knownDigest } : undefined,
				onPhase:
					onPhase &&
					((phase, { rest, ...partial }) =>
						onPhase(
							phase,
							rest ? { ...partial, rest: shareUnchangedNodes(previous, rest) } : partial
						)),
			});
			const tree = shareUnchangedNodes(previous, result.tree);
			lastTreesRef.current.set(treeKey, new WeakRef(tree));
			if (result.digest) treeDigestsRef.current.set(tree, result.digest);
			return { ...result, tree };
		},
		[scanFullTree]
	);

	/**
	 * Refresh file tree for a session and return the changes detected.
	 * Uses sessionsRef to avoid dependency on sessions state (prevents timer reset on every session change).
	 * Passes SSH context for remote sessions to enable remote file operations (Phase 2+).
	 */
	const refreshFileTree = useCallback(
		async (
			sessionId: string,
			options?: { maxEntriesOverride?: number; skipStats?: boolean }
		): Promise<FileTreeChanges | undefined> => {
			const seq = nextSeq(sessionId);
			// Use sessionsRef to avoid dependency on sessions state (prevents timer reset on every session change)
			const session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session) return undefined;

			// Extract SSH context for remote file operations (with ignore patterns)
			const sshContext = getSshContext(session, sshContextOptions);

			// The directory the Files panel shows: the working directory, or the
			// additional directory it is browsing. Never wherever the shell cd'd to.
			const treeRoot = resolveFileTreeRoot(session);

			// An explicit override (e.g. "Load all") bypasses SSH scaling - the user
			// has opted into a larger scan and we shouldn't second-guess them.
			const maxEntriesForRefresh =
				options?.maxEntriesOverride ?? resolveMaxEntries(!!sshContext, effectiveMaxEntries);

			try {
				// Fire stats independently - update asynchronously without blocking tree refresh.
				if (!options?.skipStats) {
					window.maestro.fs
						.directorySize(
							treeRoot,
							sshContext?.sshRemoteId,
							localOptions?.ignorePatterns,
							localOptions?.honorGitignore
						)
						.then((stats) => {
							if (isStale(sessionId, seq)) return;
							setSessions((prev) =>
								prev.map((s) => {
									if (s.id !== sessionId) return s;
									const cur = s.fileTreeStats;
									if (
										cur &&
										cur.fileCount === stats.fileCount &&
										cur.folderCount === stats.folderCount &&
										cur.totalSize === stats.totalSize
									) {
										return s; // unchanged - preserve identity, skip re-render (#1180)
									}
									return {
										...s,
										fileTreeStats: {
											fileCount: stats.fileCount,
											folderCount: stats.folderCount,
											totalSize: stats.totalSize,
										},
									};
								})
							);
						})
						.catch((err) => {
							logger.warn('directorySize failed during refresh (non-fatal)', 'FileTreeManagement', {
								error: err?.message || 'Unknown error',
							});
						});
				}

				const loadResult = await loadFullTree(session, treeRoot, sshContext, maxEntriesForRefresh, {
					expandedPaths: session.fileExplorerExpanded,
				});

				// Discard if a newer load started for this session while we were awaiting
				if (isStale(sessionId, seq)) return undefined;

				const oldTree = session.fileTree || [];
				const changes = compareFileTrees(oldTree, loadResult.tree);

				const treeUnchanged = changes.totalChanges === 0;
				setSessions((prev) =>
					prev.map((s) => {
						if (s.id !== sessionId) return s;
						// Preserve the existing fileTree reference when the structure is
						// unchanged so buildFileTreeIndices, the remark plugin array, and
						// every message's markdown memo stay valid - otherwise each idle
						// auto-refresh re-parses the whole transcript and freezes typing (#1180).
						const nextTree = treeUnchanged ? (s.fileTree ?? loadResult.tree) : loadResult.tree;
						if (
							nextTree === s.fileTree &&
							s.fileTreeError === undefined &&
							s.fileTreeTruncated === loadResult.truncated &&
							s.fileTreeLoadedCap === maxEntriesForRefresh &&
							!s.fileTreeLoading &&
							s.fileTreeLoadingProgress === undefined
						) {
							return s; // nothing changed - skip the write entirely
						}
						return {
							...s,
							fileTree: nextTree,
							fileTreeError: undefined,
							fileTreeTruncated: loadResult.truncated,
							fileTreeLoadedCap: maxEntriesForRefresh,
							// A refresh bumps the load sequence, which orphans any
							// initial load still in flight. That load owns the
							// spinner, so without this the panel keeps spinning over
							// a tree that is already on screen and complete.
							fileTreeLoading: false,
							fileTreeLoadingProgress: undefined,
						};
					})
				);

				return changes;
			} catch (error) {
				// Refresh failed - log it but preserve the existing file tree.
				// A transient SSH failure shouldn't wipe out a working tree.
				const errorMsg = (error as Error)?.message || 'Unknown error';
				logger.error('File tree refresh error', 'FileTreeManagement', { error: errorMsg });
				// Surface the current failure instead of leaving whatever stale
				// error message was sitting in state (which may be from an
				// outdated code path and mislead the user about the real cause).
				const sessionNow = sessionsRef.current.find((s) => s.id === sessionId);
				const hasUsableTree = !!sessionNow?.fileTree?.length;
				setSessions((prev) =>
					prev.map((s) =>
						s.id === sessionId
							? {
									...s,
									fileTreeError: hasUsableTree
										? undefined
										: `Cannot access directory: ${treeRoot}\n${errorMsg}`,
								}
							: s
					)
				);
				return undefined;
			}
		},
		[
			sessionsRef,
			setSessions,
			sshContextOptions,
			localOptions,
			nextSeq,
			isStale,
			effectiveMaxEntries,
			resolveMaxEntries,
			loadFullTree,
		]
	);

	/**
	 * Refresh both file tree and git state for a session.
	 * Loads file tree, checks git repo status, and fetches branches/tags if applicable.
	 * Passes SSH context for remote sessions to enable remote operations (Phase 2+).
	 */
	const refreshGitFileState = useCallback(
		async (sessionId: string) => {
			const seq = nextSeq(sessionId);
			const session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session) return;

			// The tree follows the Files panel root; git operations use the
			// appropriate directory based on terminal mode.
			const treeRoot = resolveFileTreeRoot(session);
			const gitRoot =
				session.inputMode === 'terminal' ? session.shellCwd || session.cwd : session.cwd;

			// Extract SSH context for remote file/git operations (with ignore patterns)
			const sshContext = getSshContext(session, sshContextOptions);

			try {
				// Fire stats independently - update asynchronously without blocking tree/git refresh.
				window.maestro.fs
					.directorySize(
						treeRoot,
						sshContext?.sshRemoteId,
						localOptions?.ignorePatterns,
						localOptions?.honorGitignore
					)
					.then((stats) => {
						if (isStale(sessionId, seq)) return;
						setSessions((prev) =>
							prev.map((s) => {
								if (s.id !== sessionId) return s;
								const cur = s.fileTreeStats;
								if (
									cur &&
									cur.fileCount === stats.fileCount &&
									cur.folderCount === stats.folderCount &&
									cur.totalSize === stats.totalSize
								) {
									return s; // unchanged - preserve identity (#1180)
								}
								return {
									...s,
									fileTreeStats: {
										fileCount: stats.fileCount,
										folderCount: stats.folderCount,
										totalSize: stats.totalSize,
									},
								};
							})
						);
					})
					.catch((err) => {
						logger.warn(
							'directorySize failed during git refresh (non-fatal)',
							'FileTreeManagement',
							{
								error: err?.message || 'Unknown error',
							}
						);
					});

				const maxEntriesForRefresh = resolveMaxEntries(!!sshContext, effectiveMaxEntries);

				// Refresh file tree and git repo status in parallel
				const [loadResult, isGitRepo] = await Promise.all([
					loadFullTree(session, treeRoot, sshContext, maxEntriesForRefresh, {
						expandedPaths: session.fileExplorerExpanded,
					}),
					gitService.isRepo(gitRoot, sshContext?.sshRemoteId),
				]);

				// Discard if a newer load started for this session while we were awaiting
				if (isStale(sessionId, seq)) return;

				let gitBranches: string[] | undefined;
				let gitTags: string[] | undefined;
				let gitRefsCacheTime: number | undefined;

				if (isGitRepo) {
					[gitBranches, gitTags] = await Promise.all([
						gitService.getBranches(gitRoot, sshContext?.sshRemoteId),
						gitService.getTags(gitRoot, sshContext?.sshRemoteId),
					]);
					gitRefsCacheTime = Date.now();
				}

				// Re-check after additional awaits (branches/tags fetch)
				if (isStale(sessionId, seq)) return;

				const treeUnchanged =
					compareFileTrees(session.fileTree || [], loadResult.tree).totalChanges === 0;
				setSessions((prev) =>
					prev.map((s) =>
						s.id === sessionId
							? {
									...s,
									// Preserve fileTree identity on no-change so a git refresh
									// doesn't force a full markdown re-parse of the transcript (#1180).
									fileTree: treeUnchanged ? (s.fileTree ?? loadResult.tree) : loadResult.tree,
									fileTreeError: undefined,
									fileTreeTruncated: loadResult.truncated,
									fileTreeLoadedCap: maxEntriesForRefresh,
									isGitRepo,
									gitBranches,
									gitTags,
									gitRefsCacheTime,
								}
							: s
					)
				);

				// Also refresh history panel (reload from disk first to bypass electron-store cache)
				await window.maestro.history.reload();
				rightPanelRef.current?.refreshHistoryPanel();
			} catch (error) {
				// Refresh failed - log it but preserve the existing file tree.
				// A transient SSH failure shouldn't wipe out a working tree.
				logger.error('Git/file state refresh error', 'FileTreeManagement', {
					error: (error as Error)?.message || 'Unknown error',
				});
			}
		},
		[
			sessionsRef,
			setSessions,
			rightPanelRef,
			sshContextOptions,
			localOptions,
			nextSeq,
			isStale,
			effectiveMaxEntries,
			resolveMaxEntries,
			loadFullTree,
		]
	);

	// Ref to track pending retry timers per session
	const retryTimersRef = useRef<Map<string, NodeJS.Timeout>>(new Map());

	/**
	 * Load file tree when active session changes.
	 * Only loads if file tree is empty AND not in error backoff period.
	 * Passes SSH context for remote sessions to enable remote operations (Phase 2+).
	 * Shows streaming progress updates during loading (useful for slow SSH connections).
	 */
	useEffect(() => {
		const session = activeSession;
		if (!session) return;

		// Only load if file tree is empty, not already loading, and hasn't been loaded yet.
		// fileTreeStats is set after successful load, so we use it to detect "loaded but empty".
		// We intentionally do NOT gate on a residual `fileTreeError` here: if an old error was
		// restored from persistence or left over from a previous failed load, the auto-loader
		// should get a fresh attempt so the current code path can try (and either clear or
		// update the error). Otherwise a stale error permanently blocks the panel.
		const hasLoadedOnce = session.fileTreeStats !== undefined;
		if (
			(!session.fileTree || session.fileTree.length === 0) &&
			!session.fileTreeLoading &&
			!hasLoadedOnce
		) {
			// Check if we're in a retry backoff period
			if (session.fileTreeRetryAt && Date.now() < session.fileTreeRetryAt) {
				// Schedule retry when backoff expires (if not already scheduled)
				if (!retryTimersRef.current.has(session.id)) {
					const delay = session.fileTreeRetryAt - Date.now();
					const timerId = setTimeout(() => {
						retryTimersRef.current.delete(session.id);
						// Clear the retry time to allow the effect to trigger reload
						setSessions((prev) =>
							prev.map((s) => (s.id === session.id ? { ...s, fileTreeRetryAt: undefined } : s))
						);
					}, delay);
					retryTimersRef.current.set(session.id, timerId);
				}
				return; // Don't load now, wait for retry timer
			}

			// Extract SSH context for remote file operations (with ignore patterns)
			const sshContext = getSshContext(session, sshContextOptions);

			// The directory the Files panel shows (see resolveFileTreeRoot)
			const treeRoot = resolveFileTreeRoot(session);
			// An agent can be moved to another directory while this scan runs
			// (withWorkingDirectory). The result then describes a folder the agent
			// no longer lives in, so every write below checks the root still holds.
			const stillAtRoot = (s: Session) => resolveFileTreeRoot(s) === treeRoot;

			// Capture session.id for use in async callbacks to avoid stale closure.
			// activeSessionId may change if the user switches sessions while loading,
			// but session.id is stable and always refers to the session we started loading for.
			const sessionId = session.id;

			// Mark as loading before starting
			setSessions((prev) =>
				prev.map((s) =>
					s.id === sessionId
						? {
								...s,
								fileTreeLoading: true,
								fileTreeLoadingProgress: undefined,
							}
						: s
				)
			);

			// Increment per-session load sequence so every callback below can reject
			// work from an older load for the same session.
			const seq = nextSeq(sessionId);

			// Progress callback for streaming updates during SSH load
			const onProgress = (progress: FileTreeProgress) => {
				if (isStale(sessionId, seq)) return;
				setSessions((prev) =>
					prev.map((s) =>
						s.id === sessionId && stillAtRoot(s)
							? {
									...s,
									fileTreeLoadingProgress: {
										directoriesScanned: progress.directoriesScanned,
										filesFound: progress.filesFound,
										currentDirectory: progress.currentDirectory,
									},
								}
							: s
					)
				);
			};

			// Begin a fresh abort-controlled load (cancels any prior in-flight load).
			const abortSignal = beginAbortableLoad(sessionId);

			// For SSH sessions, fire a shallow load (depth 1) first so the root-level
			// tree renders almost instantly (single round-trip). The phased batched
			// loader below then loads `.maestro` deeply (drives Cue, playbooks),
			// then the rest of the tree - each phase repaints as it completes.
			// Local sessions skip the shallow pass since local readdir is fast
			// enough that the overhead isn't worth it.
			let shallowTree: FileTreeNode[] | undefined;
			if (sshContext) {
				// Shallow pass ignores the entry cap - the whole point is to render
				// the top-level dir fast. The full pass below honors the cap.
				loadFileTree(
					treeRoot,
					1,
					0,
					sshContext,
					undefined,
					localOptions,
					Number.POSITIVE_INFINITY,
					abortSignal
				)
					.then((shallowResult) => {
						if (isStale(sessionId, seq)) return;
						shallowTree = shallowResult.tree;
						setSessions((prev) =>
							prev.map((s) =>
								s.id === sessionId && s.fileTreeLoading && stillAtRoot(s)
									? {
											...s,
											fileTree: shallowResult.tree,
											fileTreeError: undefined,
											fileTreeRetryAt: undefined,
										}
									: s
							)
						);
						signalInitialFileTreeReady();
					})
					.catch(() => {
						// Shallow load failed or was aborted - full load handles below
					});
			}

			const maxEntriesForLoad = resolveMaxEntries(!!sshContext, effectiveMaxEntries);

			// Full tree load. SSH uses the batched `find`-based loader (1-2 SSH
			// round-trips total instead of N-per-directory). Local uses the
			// recursive readdir walk - fast enough on a local filesystem that
			// we don't need the spawn overhead of `find`.
			const treePromise = loadFullTree(session, treeRoot, sshContext, maxEntriesForLoad, {
				expandedPaths: session.fileExplorerExpanded,
				signal: abortSignal,
				onProgress,
				onPhase: (phase, partial) => {
					// Repaint progressively as phases complete so the user sees
					// `.maestro` content show up before the rest of the tree.
					if (isStale(sessionId, seq)) return;
					const merged = spliceMaestroIntoTree(partial.rest ?? shallowTree ?? [], partial.maestro);
					setSessions((prev) =>
						prev.map((s) =>
							s.id === sessionId && s.fileTreeLoading && stillAtRoot(s)
								? {
										...s,
										fileTree: merged,
										fileTreeError: undefined,
										fileTreeRetryAt: undefined,
									}
								: s
						)
					);
					// Once .maestro has landed, we can safely signal initial ready.
					if (phase === 'maestro') signalInitialFileTreeReady();
				},
			});

			// Fetch stats independently - a directorySize failure (e.g., `du` timeout
			// on large repos over SSH) should not prevent the file tree from loading.
			// Stats update the UI asynchronously after the tree is already displayed.
			window.maestro.fs
				.directorySize(
					treeRoot,
					sshContext?.sshRemoteId,
					localOptions?.ignorePatterns,
					localOptions?.honorGitignore
				)
				.then((stats) => {
					if (isStale(sessionId, seq)) return;
					setSessions((prev) =>
						prev.map((s) =>
							s.id === sessionId && stillAtRoot(s)
								? {
										...s,
										fileTreeStats: {
											fileCount: stats.fileCount,
											folderCount: stats.folderCount,
											totalSize: stats.totalSize,
										},
									}
								: s
						)
					);
				})
				.catch((err) => {
					logger.warn('directorySize failed (non-fatal)', 'FileTreeManagement', {
						error: err?.message || 'Unknown error',
					});
				});

			treePromise
				.then((loadResult) => {
					// Discard if a newer load started for this session while we were awaiting
					if (isStale(sessionId, seq)) return;

					setSessions((prev) =>
						prev.map((s) =>
							s.id === sessionId && stillAtRoot(s)
								? {
										...s,
										fileTree: loadResult.tree,
										fileTreeTruncated: loadResult.truncated,
										fileTreeLoadedCap: maxEntriesForLoad,
										fileTreeError: undefined,
										fileTreeRetryAt: undefined,
										fileTreeLoading: false,
										fileTreeLoadingProgress: undefined,
									}
								: s
						)
					);

					signalInitialFileTreeReady();
				})
				.catch((error) => {
					// Ignore errors from stale loads - a newer load is in progress
					if (isStale(sessionId, seq)) return;

					// User cancelled - clear loading state but don't surface an error.
					// cancelFileTreeLoad already cleared loading UI; this just guards against
					// the race where the load completes before the cancel state-write lands.
					if (error instanceof FileTreeAbortError) {
						setSessions((prev) =>
							prev.map((s) =>
								s.id === sessionId
									? { ...s, fileTreeLoading: false, fileTreeLoadingProgress: undefined }
									: s
							)
						);
						signalInitialFileTreeReady();
						return;
					}

					logger.error('File tree error', 'FileTreeManagement', {
						error: error?.message || 'Unknown error',
					});
					const errorMsg = error?.message || 'Unknown error';
					// A failure on the old root must not schedule a retry against the
					// new one: fileTreeRetryAt would hold the fresh scan for 20 seconds.
					setSessions((prev) =>
						prev.map((s) =>
							s.id === sessionId && stillAtRoot(s)
								? {
										...s,
										fileTree: EMPTY_FILE_TREE,
										fileTreeError: `Cannot access directory: ${treeRoot}\n${errorMsg}`,
										fileTreeRetryAt: Date.now() + FILE_TREE_RETRY_DELAY_MS,
										fileTreeLoading: false,
										fileTreeLoadingProgress: undefined,
										fileTreeStats: undefined,
									}
								: s
						)
					);

					signalInitialFileTreeReady();
				})
				.finally(() => {
					const controller = loadAbortMapRef.current.get(sessionId);
					if (controller?.signal === abortSignal) {
						loadAbortMapRef.current.delete(sessionId);
					}
				});
		}
	}, [
		activeSession,
		setSessions,
		sshContextOptions,
		localOptions,
		nextSeq,
		isStale,
		effectiveMaxEntries,
		resolveMaxEntries,
		signalInitialFileTreeReady,
		loadFullTree,
	]);

	// A folder the depth cap stopped at comes back with no children, so opening
	// it drew nothing and it looked like the toggle was broken. Every load passes
	// the expanded set, which lifts the cap for exactly those folders, so opening
	// one only needs a rescan. Reacting to the expanded set rather than wiring the
	// click means the chevron, Alt+Click, and "Expand All" are all covered.
	const lastExpandedRef = useRef<{ sessionId: string; expanded: string[] } | null>(null);
	useEffect(() => {
		const session = activeSession;
		if (!session) return;
		const expanded = session.fileExplorerExpanded ?? [];
		const previous = lastExpandedRef.current;
		lastExpandedRef.current = { sessionId: session.id, expanded };
		// A session switch is not an expansion: its own load already read the set.
		if (!previous || previous.sessionId !== session.id || previous.expanded === expanded) return;

		const before = new Set(previous.expanded);
		const tree = session.fileTree ?? [];
		const opensCappedFolder = expanded.some(
			(p) => !before.has(p) && isDepthCappedFolder(tree, p, effectiveMaxDepth)
		);
		if (opensCappedFolder) void refreshFileTree(session.id, { skipStats: true });
	}, [activeSession, effectiveMaxDepth, refreshFileTree]);

	// The Files panel root can move without anyone calling withFileTreeRoot():
	// remove the Additional Directory the panel is browsing and the root falls
	// back to the working directory (resolveFileTreeRoot). The loaded tree still
	// describes the old directory then, so clear it and let the auto-loader scan
	// the new root. A switch that already cleared the tree is left alone.
	const lastTreeRootRef = useRef(new Map<string, string>());
	const activeTreeRoot = activeSession ? resolveFileTreeRoot(activeSession) : undefined;
	useEffect(() => {
		const session = activeSession;
		if (!session || activeTreeRoot === undefined) return;
		const previous = lastTreeRootRef.current.get(session.id);
		lastTreeRootRef.current.set(session.id, activeTreeRoot);
		if (previous === undefined || previous === activeTreeRoot) return;
		const holdsOldTree = (session.fileTree?.length ?? 0) > 0 || session.fileTreeStats !== undefined;
		if (!holdsOldTree) return;
		setSessions((prev) =>
			prev.map((s) => (s.id === session.id ? { ...s, ...CLEARED_FILE_TREE_STATE } : s))
		);
	}, [activeSession, activeTreeRoot, setSessions]);

	// Cleanup retry timers on unmount
	useEffect(() => {
		return () => {
			retryTimersRef.current.forEach((timerId) => clearTimeout(timerId));
			retryTimersRef.current.clear();
			loadAbortMapRef.current.forEach((controller, sessionId) => {
				loadSeqMapRef.current.set(sessionId, (loadSeqMapRef.current.get(sessionId) || 0) + 1);
				controller.abort();
			});
			loadAbortMapRef.current.clear();
		};
	}, []);

	// Re-scan file tree when local ignore patterns or honor-gitignore setting changes
	// for sessions that have already loaded their tree (the initial-load effect won't re-run
	// because hasLoadedOnce short-circuits it).
	const prevLocalOptionsRef = useRef(localOptions);
	useEffect(() => {
		if (prevLocalOptionsRef.current === localOptions) return;
		prevLocalOptionsRef.current = localOptions;

		if (!activeSessionId) return;
		const session = activeSession;
		if (!session || !session.fileTreeStats) return; // only re-scan already-loaded sessions

		refreshFileTree(activeSessionId);
	}, [activeSessionId, activeSession, localOptions, refreshFileTree]);

	/**
	 * Migration: Fetch stats for sessions that have a file tree but no stats.
	 * This handles sessions restored from before the stats feature was added (Dec 2025).
	 * Only fetches stats - doesn't re-fetch the file tree since it's already loaded.
	 */
	useEffect(() => {
		const session = activeSession;
		if (!session) return;

		// Only migrate if: has file tree, no stats, no error, not loading
		const needsStatsMigration =
			session.fileTree &&
			session.fileTree.length > 0 &&
			session.fileTreeStats === undefined &&
			!session.fileTreeError &&
			!session.fileTreeLoading;

		if (!needsStatsMigration) return;

		// Capture stable session ID for async callback (same stale closure fix as initial load)
		const sessionId = session.id;

		const sshContext = getSshContext(session);
		const treeRoot = resolveFileTreeRoot(session);

		// Fetch stats only (don't re-fetch tree)
		window.maestro.fs
			.directorySize(
				treeRoot,
				sshContext?.sshRemoteId,
				localOptions?.ignorePatterns,
				localOptions?.honorGitignore
			)
			.then((stats) => {
				setSessions((prev) =>
					prev.map((s) =>
						s.id === sessionId
							? {
									...s,
									fileTreeStats: {
										fileCount: stats.fileCount,
										folderCount: stats.folderCount,
										totalSize: stats.totalSize,
									},
								}
							: s
					)
				);
			})
			.catch((error) => {
				// Stats fetch failed - log but don't set error state (tree is still valid)
				logger.warn('Stats migration failed', 'FileTreeManagement', {
					error: error?.message || 'Unknown error',
					sessionId,
				});
			});
	}, [activeSession, setSessions]);

	/**
	 * Filter file tree based on search query.
	 * Uses fuzzy matching on file/folder names.
	 */
	const filteredFileTree = useMemo(() => {
		if (!activeSession || !fileTreeFilter || !activeSession.fileTree) {
			return activeSession?.fileTree || EMPTY_FILE_TREE;
		}

		const filterTree = (nodes: FileNode[]): FileNode[] => {
			return nodes.reduce((acc: FileNode[], node) => {
				const matchesFilter = fuzzyMatch(node.name, fileTreeFilter);

				if (node.type === 'folder' && node.children) {
					const filteredChildren = filterTree(node.children);
					// Include folder if it matches or has matching children
					if (matchesFilter || filteredChildren.length > 0) {
						acc.push({
							...node,
							children: filteredChildren,
						});
					}
				} else if (node.type === 'file' && matchesFilter) {
					acc.push(node);
				}

				return acc;
			}, []);
		};

		return filterTree(activeSession.fileTree);
	}, [activeSession, fileTreeFilter]);

	return {
		refreshFileTree,
		refreshGitFileState,
		cancelFileTreeLoad,
		filteredFileTree,
	};
}
