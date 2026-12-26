import type { LogEntry } from '../types';
import { classifyTool, parseEditDiff } from '../components/TerminalOutput/utils/toolPresentation';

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
		];
		for (const path of named) {
			if (typeof path === 'string' && path)
				paths.add(path.replace(/\\/g, '/').replace(/^\.\//, ''));
		}
	}
	return [...paths];
}

/** Whether a repo-relative path is one of them: agents name files in full or relative to a subfolder. */
export function isEditedPath(edited: readonly string[], repoPath: string): boolean {
	return edited.some(
		(path) => path === repoPath || path.endsWith(`/${repoPath}`) || repoPath.endsWith(`/${path}`)
	);
}
