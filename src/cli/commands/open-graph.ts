// Open graph command - render a Document Graph over an arbitrary set of
// markdown files in the Maestro desktop app.
//
// This is a separate verb rather than a `maestro-cli open <surface>` entry on
// purpose. `open_modal` carries a surface name and a tab, nothing else, and
// `shared/uiSurfaces.ts` is deliberately payload-free so that adding a modal
// stays a one-line registry change. A graph needs a file set, so it gets its
// own verb the way `open-file` did.
//
// Paths go over the wire ABSOLUTE. The renderer roots the graph at the agent's
// `projectRoot || cwd`, which is not always the `cwd` the CLI resolved against
// (worktrees differ), so relativizing here would silently produce a scope that
// resolves to nothing on the other side.

import * as fs from 'fs';
import * as path from 'path';
import { resolveTargetAgentOrExit } from '../utils/owning-agent';
import { failPlain, runDesktopCommand } from '../services/session-command';
import { pluralize } from '../../shared/stringUtils';

interface OpenGraphOptions {
	agent?: string;
	focus?: string;
	json?: boolean;
}

interface ResolvedScope {
	sessionId: string;
	/** Absolute markdown file paths, or empty when `directory` carries the scope. */
	files: string[];
	/** Absolute directory whose markdown files form the scope. */
	directory?: string;
	/** Absolute path of the document to center on, when the caller named one. */
	focusPath?: string;
}

/** Directories never worth walking for documents. Mirrors the graph's own scan. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git']);

/** How deep to walk a directory argument. Matches SCAN_MAX_DEPTH in the renderer. */
const MAX_WALK_DEPTH = 10;

function isMarkdown(filePath: string): boolean {
	const lower = filePath.toLowerCase();
	return lower.endsWith('.md') || lower.endsWith('.markdown');
}

/** Recursively collect markdown files under `dir`. */
function collectMarkdown(dir: string, depth = 0): string[] {
	if (depth > MAX_WALK_DEPTH) return [];
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const found: string[] = [];
	for (const entry of entries) {
		if (entry.name.startsWith('.')) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (SKIP_DIRS.has(entry.name)) continue;
			found.push(...collectMarkdown(full, depth + 1));
		} else if (isMarkdown(entry.name)) {
			found.push(full);
		}
	}
	return found;
}

export async function openGraph(paths: string[], options: OpenGraphOptions): Promise<void> {
	if (!paths || paths.length === 0) {
		return failPlain('Give at least one markdown file or directory to graph.');
	}

	const scope = resolveScope(paths, options);

	await runDesktopCommand({
		payload: {
			type: 'open_document_graph',
			sessionId: scope.sessionId,
			files: scope.files,
			directory: scope.directory,
			focusPath: scope.focusPath,
		},
		responseType: 'open_document_graph_result',
		json: options.json,
		fallbackError: 'Failed to open document graph',
		onSuccess: () => {
			const described = scope.directory
				? `everything under ${path.basename(scope.directory) || scope.directory}`
				: pluralize(scope.files.length, 'document');
			if (options.json) {
				console.log(
					JSON.stringify({
						success: true,
						sessionId: scope.sessionId,
						files: scope.files,
						directory: scope.directory,
						focusPath: scope.focusPath,
					})
				);
			} else {
				console.log(`Opened Document Graph over ${described}`);
			}
		},
	});
}

/**
 * Turn the CLI arguments into a scope plus the agent that will render it.
 *
 * A single directory stays a DIRECTORY scope so the app scans it at render
 * time and picks up files written since the command was typed. Anything else -
 * several paths, or any explicit file - is flattened to a file list here,
 * because "these exact documents" is the whole point of naming them.
 */
function resolveScope(paths: string[], options: OpenGraphOptions): ResolvedScope {
	const absolute = paths.map((p) =>
		path.isAbsolute(p) ? path.resolve(p) : path.resolve(process.cwd(), p)
	);

	for (const p of absolute) {
		if (!fs.existsSync(p)) {
			failPlain(`Not found: ${p}`);
		}
	}

	const focusPath = options.focus
		? path.isAbsolute(options.focus)
			? path.resolve(options.focus)
			: path.resolve(process.cwd(), options.focus)
		: undefined;

	const singleDirectory =
		absolute.length === 1 && fs.statSync(absolute[0]).isDirectory() ? absolute[0] : undefined;

	let files: string[] = [];
	if (!singleDirectory) {
		const collected: string[] = [];
		for (const p of absolute) {
			if (fs.statSync(p).isDirectory()) {
				collected.push(...collectMarkdown(p));
			} else if (isMarkdown(p)) {
				collected.push(p);
			} else {
				failPlain(`Not a markdown document: ${p}`);
			}
		}
		files = Array.from(new Set(collected));
		if (files.length === 0) {
			failPlain('No markdown documents found in the paths given.');
		}
	}

	// The agent decides which window renders the graph and what root the paths
	// resolve against, so it is resolved from the scope the same way `open-file`
	// resolves it from one path.
	const anchor = singleDirectory ?? files[0];
	const sessionId = resolveTargetAgentOrExit(anchor, options.agent, 'graphed');

	return { sessionId, files, directory: singleDirectory, focusPath };
}
