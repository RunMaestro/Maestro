import { useCallback, useState, useEffect, useRef } from 'react';
import type { Session } from '../../types';
import type { FileNode } from '../../types/fileTree';
import type { AutoRunTreeNode } from '../batch/useAutoRunHandlers';
import { fuzzyMatchWithScore, isSubsequence } from '../../utils/search';
import { useSessionStore, selectActiveSession } from '../../stores/sessionStore';
import { workingDirectoryFileTree } from '../../utils/fileTreeRoot';
import { isPairedStationSession } from '../../../shared/executionTarget';

export interface AtMentionSuggestion {
	value: string; // Full path to insert
	type: 'file' | 'folder';
	displayText: string; // Display name (filename)
	fullPath: string; // Full relative path
	score: number; // For sorting by relevance
	source?: 'project' | 'autorun'; // Source of the file for disambiguation
}

export interface UseAtMentionCompletionReturn {
	getSuggestions: (filter: string) => AtMentionSuggestion[];
}

/**
 * PERF: Maximum number of results to return from fuzzy search.
 *
 * There is deliberately NO cap on how much of the file tree is searched. The
 * tree is already bounded by the File Indexing setting, and anything the Files
 * panel shows must be mentionable. A former 50k flatten cap (which also counted
 * folders, and was walked depth-first with the unlimited `.maestro` subtree
 * first) silently hid most of a large repo. An early exit on "50 substring
 * hits" was dropped for the same reason: a basename prefix hit found later
 * outscores every path-substring hit found earlier.
 */
const MAX_SUGGESTION_RESULTS = 15;

interface MentionCandidate {
	name: string;
	type: 'file' | 'folder';
	path: string;
	/** Lowercased path, computed once per tree for the per-keystroke pre-filter. */
	pathLower: string;
}

/**
 * Hook for providing @ mention file completion in AI mode.
 * Uses fuzzy matching to find files in the project tree and Auto Run folder.
 *
 * PERF: Prefer calling with no args. Then this hook subscribes only to
 * non-streaming fields (fileTree, cwd, autoRunFolderPath). Passing a Session
 * (or null) keeps the injected-session API for tests and PromptComposerModal;
 * when injected, store selectors return stable sentinels so streaming updates
 * do not re-render through those subscriptions.
 */
export function useAtMentionCompletion(session?: Session | null): UseAtMentionCompletionReturn {
	const injected = session !== undefined;

	// @mentions are relative to the working directory: while the Files panel
	// browses an additional directory, its tree does not describe the cwd.
	const storeFileTree = useSessionStore((s) => {
		if (injected) return undefined;
		const active = selectActiveSession(s);
		return active ? workingDirectoryFileTree(active) : undefined;
	});
	const storeCwd = useSessionStore((s) => (injected ? undefined : selectActiveSession(s)?.cwd));
	const storeAutoRunFolderPath = useSessionStore((s) =>
		injected ? undefined : selectActiveSession(s)?.autoRunFolderPath
	);
	const storeIsPairedStation = useSessionStore((s) =>
		injected ? false : isPairedStationSession(selectActiveSession(s))
	);

	const fileTree = injected
		? session
			? workingDirectoryFileTree(session)
			: undefined
		: storeFileTree;
	const sessionCwd = injected ? session?.cwd : storeCwd;
	const autoRunFolderPath = injected ? session?.autoRunFolderPath : storeAutoRunFolderPath;
	const isPairedStation = injected ? isPairedStationSession(session) : storeIsPairedStation;

	// State for Auto Run folder files (fetched asynchronously)
	const [autoRunFiles, setAutoRunFiles] = useState<MentionCandidate[]>([]);

	// Fetch Auto Run folder files when the path changes
	useEffect(() => {
		// Clear if no Auto Run folder configured or paired Zero-SSH station (never touch hub disk)
		if (!autoRunFolderPath || isPairedStation) {
			setAutoRunFiles([]);
			return;
		}

		// Check if Auto Run folder is already within the project tree
		// If so, skip fetching since those files are already in fileTree
		if (sessionCwd && autoRunFolderPath.startsWith(sessionCwd + '/')) {
			setAutoRunFiles([]);
			return;
		}

		// Fetch the Auto Run folder contents
		let cancelled = false;

		const fetchAutoRunFiles = async () => {
			try {
				const result = await window.maestro.autorun.listDocs(autoRunFolderPath);
				if (cancelled) return;

				if (result.success && result.tree) {
					const files: MentionCandidate[] = [];

					// Traverse the Auto Run tree (similar to fileTree traversal)
					const traverse = (nodes: AutoRunTreeNode[], _currentPath = '') => {
						for (const node of nodes) {
							// Auto Run tree already has the path property, but we need to add .md extension for files
							const displayPath = node.type === 'file' ? `${node.path}.md` : node.path;
							files.push({
								name: node.type === 'file' ? `${node.name}.md` : node.name,
								type: node.type,
								path: displayPath,
								pathLower: displayPath.toLowerCase(),
							});
							if (node.type === 'folder' && node.children) {
								traverse(node.children, displayPath);
							}
						}
					};

					traverse(result.tree);
					setAutoRunFiles(files);
				} else {
					setAutoRunFiles([]);
				}
			} catch {
				// Silently fail - folder might not exist yet
				if (!cancelled) {
					setAutoRunFiles([]);
				}
			}
		};

		fetchAutoRunFiles();

		return () => {
			cancelled = true;
		};
	}, [autoRunFolderPath, sessionCwd, isPairedStation]);

	// Lazily flatten fileTree on first @-mention query so clicking/switching sessions
	// does not allocate tens of megabytes of MentionCandidate objects when the user never types @.
	const mentionCacheRef = useRef<{
		fileTree: FileNode[] | undefined;
		autoRunFiles: MentionCandidate[];
		allFiles: Array<MentionCandidate & { source: 'project' | 'autorun' }>;
	} | null>(null);

	// Release cached candidates as soon as the active file tree or Auto Run list changes
	// so old repo trees can be garbage collected immediately on session switch.
	useEffect(() => {
		if (
			mentionCacheRef.current &&
			(mentionCacheRef.current.fileTree !== fileTree ||
				mentionCacheRef.current.autoRunFiles !== autoRunFiles)
		) {
			mentionCacheRef.current = null;
		}
	}, [fileTree, autoRunFiles]);

	const getAllFiles = useCallback((): Array<
		MentionCandidate & { source: 'project' | 'autorun' }
	> => {
		const cached = mentionCacheRef.current;
		if (cached && cached.fileTree === fileTree && cached.autoRunFiles === autoRunFiles) {
			return cached.allFiles;
		}
		const allFiles: Array<MentionCandidate & { source: 'project' | 'autorun' }> = [];
		if (fileTree && fileTree.length > 0) {
			const traverse = (nodes: FileNode[], currentPath = '') => {
				for (const node of nodes) {
					const fullPath = currentPath ? `${currentPath}/${node.name}` : node.name;
					allFiles.push({
						name: node.name,
						type: node.type,
						path: fullPath,
						pathLower: fullPath.toLowerCase(),
						source: 'project',
					});
					if (node.type === 'folder' && node.children) {
						traverse(node.children, fullPath);
					}
				}
			};
			traverse(fileTree);
		}
		for (const file of autoRunFiles) {
			allFiles.push({ ...file, source: 'autorun' });
		}
		mentionCacheRef.current = { fileTree, autoRunFiles, allFiles };
		return allFiles;
	}, [fileTree, autoRunFiles]);

	// PERF: Only depend on getAllFiles, NOT session - session dependency causes
	// this callback to be recreated on every session state change, which
	// invalidates memoized suggestions in App.tsx and causes cascading re-renders
	const getSuggestions = useCallback(
		(filter: string): AtMentionSuggestion[] => {
			const allFiles = getAllFiles();
			// Early return if no files available (allFiles is empty when session is null)
			if (allFiles.length === 0) return [];

			// PERF: When no filter (user just typed @), skip all fuzzy matching
			// and return the first N files directly. Avoids 200k+ no-op fuzzyMatchWithScore calls.
			if (!filter) {
				const results: AtMentionSuggestion[] = [];
				for (let i = 0; i < Math.min(allFiles.length, MAX_SUGGESTION_RESULTS); i++) {
					const file = allFiles[i];
					results.push({
						value: file.path,
						type: file.type,
						displayText: file.name,
						fullPath: file.path,
						score: 0,
						source: file.source,
					});
				}
				// Sort the small result set (sorting 15 items is essentially free)
				results.sort((a, b) => {
					if (a.type !== b.type) return a.type === 'file' ? -1 : 1;
					return a.displayText.localeCompare(b.displayText);
				});
				return results;
			}

			const suggestions: AtMentionSuggestion[] = [];
			const filterLower = filter.toLowerCase();
			// Compare before materializing a suggestion: most broad-query matches
			// cannot enter the full selection. Exact ties keep the earlier candidate.
			const compare = (score: number, file: MentionCandidate, b: AtMentionSuggestion) => {
				if (b.score !== score) return b.score - score;
				if (file.type !== b.type) return file.type === 'file' ? -1 : 1;
				return file.name.localeCompare(b.displayText);
			};

			for (const file of allFiles) {
				// PERF: The name is a suffix of the path, so a path that does not contain
				// the filter as a subsequence cannot match on either. Rejecting here skips
				// both scoring passes for the bulk of a large tree.
				if (!isSubsequence(file.pathLower, filterLower)) continue;

				// Match against both file name and full path
				const nameMatch = fuzzyMatchWithScore(file.name, filter);
				const pathMatch = fuzzyMatchWithScore(file.path, filter);

				// Use the better of the two scores
				const bestMatch = nameMatch.score > pathMatch.score ? nameMatch : pathMatch;

				if (bestMatch.matches) {
					if (
						suggestions.length === MAX_SUGGESTION_RESULTS &&
						compare(bestMatch.score, file, suggestions[MAX_SUGGESTION_RESULTS - 1]) >= 0
					)
						continue;

					// Upper-bound insertion preserves stable input order for equal scores,
					// types and locale names, including ties across project/Auto Run files.
					let low = 0;
					let high = suggestions.length;
					while (low < high) {
						const middle = (low + high) >>> 1;
						if (compare(bestMatch.score, file, suggestions[middle]) < 0) high = middle;
						else low = middle + 1;
					}
					suggestions.splice(low, 0, {
						value: file.path,
						type: file.type,
						displayText: file.name,
						fullPath: file.path,
						score: bestMatch.score,
						source: file.source,
					});
					if (suggestions.length > MAX_SUGGESTION_RESULTS) suggestions.pop();
				}
			}

			return suggestions;
		},
		[getAllFiles]
	);

	return { getSuggestions };
}
