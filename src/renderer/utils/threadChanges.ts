import type { LogEntry } from '../types';
import { classifyTool, parseEditDiff } from '../components/TerminalOutput/utils/toolPresentation';
import { decodePatchPath } from './gitDiffParser';

const slashes = (path: string) => path.replace(/\\/g, '/');

/** A path as Git writes it, without the detours an agent can leave in: `/repo/./src//a.ts`. */
const direct = (path: string) =>
	slashes(path)
		.replace(/(\/\.)+(?=\/)/g, '')
		.replace(/(.)\/{2,}/g, '$1/')
		.replace(/^\.\//, '');

/**
 * The files a thread's own edit and write calls touched, as the agent named
 * them. Git cannot tell two threads in one folder apart; these calls can.
 * Changes a shell command made are not listed.
 */
export function editedPaths(logs: readonly LogEntry[], lastTurnOnly = false): string[] {
	const paths = new Set<string>();
	for (let i = logs.length - 1; i >= 0; i--) {
		const log = logs[i];
		if (log.source === 'user' && lastTurnOnly) break;
		const tool = log.source === 'tool' ? log.metadata?.toolState : undefined;
		if (!tool || tool.status === 'failed' || tool.status === 'error' || tool.interrupted) continue;
		const archetype = classifyTool(log.text, tool.input);
		if (archetype !== 'edit' && archetype !== 'write') continue;
		const input = tool.input as { file_path?: unknown; filePath?: unknown; path?: unknown } | null;
		const named = [
			...(parseEditDiff(tool.input)?.files.map((file) => file.filePath) ?? []),
			input?.file_path ?? input?.filePath ?? input?.path,
			// Codex reports finished changes as lines of "<path> (update)".
			...(typeof tool.input === 'string'
				? Array.from(tool.input.matchAll(/^(.+) \((?:add|update|delete)\)$/gm), (line) => line[1])
				: []),
		];
		for (const path of named) {
			if (typeof path === 'string' && path) paths.add(direct(path));
		}
	}
	return [...paths];
}

/** A thread's folder: as its agent knows it, and where Git has it. */
export interface FolderPlace {
	cwd: string;
	/** The top of the repository. */
	root?: string;
	/** The folder's own path below the top, ending in a slash. */
	prefix?: string;
}

/**
 * A path from `git status`, which counts from the top of the repository, as the review names it.
 * Nothing for one outside the folder, or while the folder's place is not known.
 */
export function pathInFolder(statusPath: string, prefix: string | undefined): string | undefined {
	if (prefix === undefined) return undefined;
	const path = decodePatchPath(statusPath, '') ?? statusPath;
	return path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
}

/**
 * Which of these files the edits touched. Files are named from the folder, and an edit counts only
 * for the very file it names: a repository can hold `src/index.ts` more than once.
 */
export function editedFiles(
	edited: readonly string[],
	files: readonly string[],
	{ cwd, root, prefix }: FolderPlace
): Set<string> {
	const folders = [cwd, root && prefix !== undefined && `${root}/${prefix}`].flatMap((folder) =>
		folder ? [`${slashes(folder).replace(/\/+$/, '')}/`] : []
	);
	// Windows does not tell upper from lower case in a path.
	const fold = (path: string) =>
		folders.some((folder) => /^[a-z]:\//i.test(folder)) ? path.toLowerCase() : path;
	const touched = new Set(
		edited.map((path) => {
			const folder = folders.find((candidate) => fold(path).startsWith(fold(candidate)));
			return fold(folder ? path.slice(folder.length) : path);
		})
	);
	return new Set(files.filter((file) => touched.has(fold(file))));
}
