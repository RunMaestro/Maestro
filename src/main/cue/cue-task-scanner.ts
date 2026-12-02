/**
 * Task scanner provider for Maestro Cue task.pending subscriptions.
 *
 * Polls markdown files matching a glob pattern for unchecked tasks (- [ ]),
 * tracks content hashes to avoid re-triggering on unchanged files,
 * and fires one CueEvent per file that has pending tasks.
 *
 * Follows the same factory pattern as cue-file-watcher.ts and cue-github-poller.ts.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import picomatch from 'picomatch';
import { cueGlobIgnored, staticWatchBase } from './cue-file-watcher';
import { createCueEvent, type CueEvent } from './cue-types';

export interface CueTaskScannerConfig {
	watchGlob: string;
	pollMinutes: number;
	projectRoot: string;
	onEvent: (event: CueEvent) => void;
	onLog: (level: string, message: string) => void;
	triggerName: string;
	/**
	 * Optional gate: when this returns `false`, the scanner skips its tick
	 * (no directory walk, no file reads, no events). Used by the
	 * visibility-aware pause - CLAUDE-PERFORMANCE.md§"Visibility-Aware Operations".
	 * Defaults to always-active when omitted.
	 */
	isActive?: () => boolean;
}

/** A pending task extracted from a markdown file */
export interface PendingTask {
	line: number;
	text: string;
}

/**
 * Parse a markdown file's content and extract all unchecked tasks.
 * Returns the list of pending tasks with line numbers and text.
 */
export function extractPendingTasks(content: string): PendingTask[] {
	const tasks: PendingTask[] = [];
	const lines = content.split('\n');

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		// Match: optional whitespace, list marker (- * +), space, [ ], space, then task text
		if (/^\s*[-*+]\s+\[ \]/.test(line)) {
			const text = line.replace(/^\s*[-*+]\s+\[ \]\s*/, '').trim();
			if (text.length > 0) {
				tasks.push({ line: i + 1, text });
			}
		}
	}

	return tasks;
}

/**
 * Build the CueEvent payload for a markdown file that has pending tasks.
 *
 * Shared by the polling scanner and the manual-trigger path (Run Now / CLI)
 * so both surfaces produce identical `task.pending` template variables
 * ({{CUE_TASK_LIST}}, {{CUE_TASK_COUNT}}, {{CUE_TASK_FILE}}, etc.).
 */
export function buildTaskPendingPayload(
	absPath: string,
	relPath: string,
	content: string,
	tasks: PendingTask[]
): Record<string, unknown> {
	return {
		path: absPath,
		filename: path.basename(relPath),
		directory: path.dirname(absPath),
		extension: path.extname(relPath),
		taskCount: tasks.length,
		taskList: tasks.map((t) => `L${t.line}: ${t.text}`).join('\n'),
		tasks,
		content: content.slice(0, 10000),
	};
}

/** Folders the scanner never enters, on top of what {@link cueGlobIgnored} skips. */
const TASK_SCAN_SKIPPED_DIR_NAMES = new Set(['.next']);

const DIRECTORY_STATS = { isFile: () => false };

/**
 * Every file under `projectRoot` that `watchGlob` matches, as root-relative
 * paths.
 *
 * The walk starts at the glob's static folder and prunes the same folders a
 * `file.changed` watcher skips ({@link cueGlobIgnored}: dependency trees,
 * `.git`, and tagged caches such as Cargo's `target/` and registry) unless the
 * glob names them. It used to list every file in the project on each poll and
 * filter afterwards, which on a Rust project meant a synchronous walk of a
 * 900k-file `target/` on the main thread every `poll_minutes`.
 *
 * Throws when the project root cannot be read. A static folder that does not
 * exist yet, or that lies outside the project, matches nothing.
 */
interface MatchingFiles {
	files: string[];
	/**
	 * Root-relative folders that could not be listed (a permission error, a
	 * folder swapped out mid-walk). What lies below them is unknown, not gone.
	 */
	unreadableDirs: string[];
}

function listMatchingFiles(projectRoot: string, watchGlob: string): MatchingFiles {
	const rootAbs = path.resolve(projectRoot);
	const isMatch = picomatch(watchGlob);
	const ignored = cueGlobIgnored(watchGlob, rootAbs);
	const base = staticWatchBase(watchGlob);
	const startAbs = base ? path.resolve(rootAbs, ...base.split('/')) : rootAbs;
	const results: MatchingFiles = { files: [], unreadableDirs: [] };

	// A glob such as `../other/*.md` must not walk outside the project. Only a
	// leading `..` SEGMENT escapes; a folder named `..notes` is inside.
	const fromRoot = path.relative(rootAbs, startAbs);
	if (fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
		fs.readdirSync(rootAbs);
		return results;
	}

	const walk = (dir: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (err) {
			if (dir === rootAbs) throw err;
			// A static folder that does not exist yet holds nothing to remember.
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
				results.unreadableDirs.push(path.relative(rootAbs, dir));
			}
			return;
		}
		for (const entry of entries) {
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (TASK_SCAN_SKIPPED_DIR_NAMES.has(entry.name)) continue;
				if (ignored(fullPath, DIRECTORY_STATS)) continue;
				walk(fullPath);
			} else if (entry.isFile()) {
				const relPath = path.relative(rootAbs, fullPath);
				// Globs use forward slashes; keep native paths for reads and hash tracking.
				if (isMatch(relPath.split(path.sep).join('/'))) results.files.push(relPath);
			}
		}
	};

	walk(startAbs);
	return results;
}

/** A markdown file under the project root that currently has pending tasks. */
export interface ScannedTaskFile {
	relPath: string;
	absPath: string;
	content: string;
	tasks: PendingTask[];
}

/**
 * Walk `projectRoot`, match files against `watchGlob`, and return every file
 * that currently has at least one pending task.
 *
 * Unlike the polling scanner, this does NO content-hash dedup: it always
 * reports the current task state. It is the "scan right now" primitive used by
 * manual triggers (dashboard Run Now, `maestro-cli cue trigger`), where the
 * user explicitly asked to act on whatever tasks are open this instant,
 * regardless of whether the polling scanner has already seen the file.
 */
export function scanTaskFilesNow(projectRoot: string, watchGlob: string): ScannedTaskFile[] {
	const results: ScannedTaskFile[] = [];

	for (const relPath of listMatchingFiles(projectRoot, watchGlob).files) {
		const absPath = path.resolve(projectRoot, relPath);
		let content: string;
		try {
			content = fs.readFileSync(absPath, 'utf-8');
		} catch {
			continue;
		}

		const tasks = extractPendingTasks(content);
		if (tasks.length === 0) continue;

		results.push({ relPath, absPath, content, tasks });
	}

	return results;
}

/**
 * Creates a task scanner for a Cue task.pending subscription.
 * Returns a cleanup function to stop scanning.
 */
export function createCueTaskScanner(config: CueTaskScannerConfig): () => void {
	const { watchGlob, pollMinutes, projectRoot, onEvent, onLog, triggerName } = config;
	const isActive = config.isActive ?? (() => true);

	let stopped = false;
	let initialTimeout: ReturnType<typeof setTimeout> | null = null;
	let pollInterval: ReturnType<typeof setInterval> | null = null;

	// Track content hashes per file to only trigger on changes
	const fileHashes = new Map<string, string>();

	function hashContent(content: string): string {
		return crypto.createHash('sha256').update(content).digest('hex');
	}

	async function doScan(): Promise<void> {
		if (stopped) return;
		// Visibility-aware pause: skip the entire tick when inactive.
		// The interval keeps firing so we resume cleanly on the next visible
		// tick - no need to tear down and re-create timers.
		if (!isActive()) return;

		try {
			const { files: matchedFiles, unreadableDirs } = listMatchingFiles(projectRoot, watchGlob);

			// Forget files that no longer match so the hash map cannot only grow.
			// A file under a folder that could not be listed this time keeps its
			// hash: after a transient error, its next change must still compare
			// against the old content and fire, not be seeded again in silence.
			const present = new Set(matchedFiles);
			const unknownPrefixes = unreadableDirs.map((dir) => dir + path.sep);
			for (const relPath of fileHashes.keys()) {
				if (present.has(relPath)) continue;
				if (unknownPrefixes.some((prefix) => relPath.startsWith(prefix))) continue;
				fileHashes.delete(relPath);
			}

			for (const relPath of matchedFiles) {
				if (stopped) return;

				const absPath = path.resolve(projectRoot, relPath);

				let content: string;
				try {
					content = fs.readFileSync(absPath, 'utf-8');
				} catch {
					continue;
				}

				// Check if content changed since last scan
				const hash = hashContent(content);
				const prevHash = fileHashes.get(relPath);

				if (prevHash === hash) {
					continue;
				}

				fileHashes.set(relPath, hash);

				// On first scan, seed the hash but don't fire events
				if (prevHash === undefined) {
					onLog('info', `[CUE] "${triggerName}" seeded task file: ${relPath}`);
					continue;
				}

				// Extract pending tasks
				const pendingTasks = extractPendingTasks(content);
				if (pendingTasks.length === 0) {
					continue;
				}

				const event = createCueEvent(
					'task.pending',
					triggerName,
					buildTaskPendingPayload(absPath, relPath, content, pendingTasks)
				);

				onEvent(event);
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			onLog('error', `[CUE] Task scan error for "${triggerName}": ${message}`);
		}
	}

	// Initial scan after 2-second delay (same pattern as GitHub poller)
	initialTimeout = setTimeout(() => {
		if (stopped) return;
		doScan().then(() => {
			if (stopped) return;
			pollInterval = setInterval(
				() => {
					doScan();
				},
				pollMinutes * 60 * 1000
			);
		});
	}, 2000);

	return () => {
		stopped = true;
		if (initialTimeout) {
			clearTimeout(initialTimeout);
			initialTimeout = null;
		}
		if (pollInterval) {
			clearInterval(pollInterval);
			pollInterval = null;
		}
	};
}
