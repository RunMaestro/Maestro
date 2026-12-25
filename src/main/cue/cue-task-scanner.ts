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
import { forEachMarkdownLine } from '../../shared/markdownTaskScan';

/** Hard cap on matched files scanned per pass (prevents event-loop / I/O exhaustion). */
export const TASK_SCANNER_MAX_FILES = 500;

/** Hard cap on individual file size read by the task scanner (512 KB). */
export const TASK_SCANNER_MAX_FILE_BYTES = 512 * 1024;

export interface CueTaskScannerBounds {
	/** Maximum number of matching files scanned per pass (default 500). */
	maxFiles?: number;
	/** Maximum size in bytes of a single markdown file to read (default 512 KB). */
	maxFileBytes?: number;
}

export interface CueTaskScannerConfig extends CueTaskScannerBounds {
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
 * Parse a markdown file's content and extract all unchecked tasks outside
 * fenced code blocks. Returns the list of pending tasks with 1-based line
 * numbers and text.
 */
export function extractPendingTasks(content: string): PendingTask[] {
	const tasks: PendingTask[] = [];

	forEachMarkdownLine(content, (line, index) => {
		// Match: optional whitespace, list marker (- * +), space, [ ], space, then task text
		if (/^\s*[-*+]\s+\[ \]/.test(line)) {
			const text = line.replace(/^\s*[-*+]\s+\[ \]\s*/, '').trim();
			if (text.length > 0) {
				tasks.push({ line: index + 1, text });
			}
		}
	});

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
	/** True when the walk stopped early because `maxFiles` was reached. */
	fileCapHit: boolean;
	/** POSIX-normalized relative path of the last file collected in this pass, when any. */
	lastVisitedPosix?: string;
}

function compareDirentsByName(a: fs.Dirent, b: fs.Dirent): number {
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function toPosixRelPath(relPath: string): string {
	return relPath.split(path.sep).join('/');
}

function listMatchingFilesSync(
	projectRoot: string,
	watchGlob: string,
	maxFiles: number
): MatchingFiles {
	const rootAbs = path.resolve(projectRoot);
	const isMatch = picomatch(watchGlob);
	const ignored = cueGlobIgnored(watchGlob, rootAbs);
	const base = staticWatchBase(watchGlob);
	const startAbs = base ? path.resolve(rootAbs, ...base.split('/')) : rootAbs;
	const results: MatchingFiles = { files: [], unreadableDirs: [], fileCapHit: false };

	// A glob such as `../other/*.md` must not walk outside the project. Only a
	// leading `..` SEGMENT escapes; a folder named `..notes` is inside.
	const fromRoot = path.relative(rootAbs, startAbs);
	if (fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
		fs.readdirSync(rootAbs);
		return results;
	}

	const walk = (dir: string): void => {
		if (results.fileCapHit) return;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true }).sort(compareDirentsByName);
		} catch (err) {
			if (dir === rootAbs) throw err;
			// A static folder that does not exist yet holds nothing to remember.
			if (dir !== startAbs || (err as NodeJS.ErrnoException).code !== 'ENOENT') {
				results.unreadableDirs.push(path.relative(rootAbs, dir));
			}
			return;
		}
		for (const entry of entries) {
			if (results.fileCapHit) return;
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (ignored(fullPath, DIRECTORY_STATS)) continue;
				walk(fullPath);
			} else if (entry.isFile()) {
				const relPath = path.relative(rootAbs, fullPath);
				const relPosix = toPosixRelPath(relPath);
				// Globs use forward slashes; keep native paths for reads and hash tracking.
				if (isMatch(relPosix)) {
					if (results.files.length >= maxFiles) {
						results.fileCapHit = true;
						return;
					}
					results.files.push(relPath);
					results.lastVisitedPosix = relPosix;
				}
			}
		}
	};

	walk(startAbs);
	return results;
}

async function listMatchingFilesAsync(
	projectRoot: string,
	watchGlob: string,
	maxFiles: number,
	isStopped?: () => boolean,
	startAfterPosix?: string
): Promise<MatchingFiles> {
	const rootAbs = path.resolve(projectRoot);
	const isMatch = picomatch(watchGlob);
	const ignored = cueGlobIgnored(watchGlob, rootAbs);
	const base = staticWatchBase(watchGlob);
	const startAbs = base ? path.resolve(rootAbs, ...base.split('/')) : rootAbs;
	const results: MatchingFiles = { files: [], unreadableDirs: [], fileCapHit: false };

	// A glob such as `../other/*.md` must not walk outside the project. Only a
	// leading `..` SEGMENT escapes; a folder named `..notes` is inside.
	const fromRoot = path.relative(rootAbs, startAbs);
	if (fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
		await fs.promises.readdir(rootAbs);
		return results;
	}

	const walk = async (dir: string): Promise<void> => {
		if (results.fileCapHit || isStopped?.()) return;
		let entries: fs.Dirent[];
		try {
			entries = (await fs.promises.readdir(dir, { withFileTypes: true })).sort(
				compareDirentsByName
			);
		} catch (err) {
			if (dir === rootAbs) throw err;
			// A static folder that does not exist yet holds nothing to remember.
			if (dir !== startAbs || (err as NodeJS.ErrnoException).code !== 'ENOENT') {
				results.unreadableDirs.push(path.relative(rootAbs, dir));
			}
			return;
		}
		for (const entry of entries) {
			if (results.fileCapHit || isStopped?.()) return;
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (ignored(fullPath, DIRECTORY_STATS)) continue;
				await walk(fullPath);
			} else if (entry.isFile()) {
				const relPath = path.relative(rootAbs, fullPath);
				const relPosix = toPosixRelPath(relPath);
				// Globs use forward slashes; keep native paths for reads and hash tracking.
				if (isMatch(relPosix)) {
					if (startAfterPosix !== undefined && relPosix <= startAfterPosix) {
						continue;
					}
					if (results.files.length >= maxFiles) {
						results.fileCapHit = true;
						return;
					}
					results.files.push(relPath);
					results.lastVisitedPosix = relPosix;
				}
			}
		}
	};

	await walk(startAbs);
	return results;
}

type BoundedReadResult =
	| { ok: true; content: string }
	| { ok: false; reason: 'oversized'; observedBytes: number };

const BOUNDED_READ_CHUNK_BYTES = 64 * 1024;

/**
 * Read a UTF-8 file while strictly enforcing `maxFileBytes` during the read
 * itself (at most `maxFileBytes + 1` bytes are ever read into memory, so a file
 * growing after `stat` cannot bypass the cap).
 */
function readBoundedUtf8Sync(absPath: string, maxFileBytes: number): BoundedReadResult {
	const cap = Math.max(0, Math.floor(maxFileBytes));
	const fd = fs.openSync(absPath, 'r');
	try {
		const stat = fs.fstatSync(fd);
		if (stat.size > cap) {
			return { ok: false, reason: 'oversized', observedBytes: stat.size };
		}
		const maxToRead = cap + 1;
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		const chunkBuf = Buffer.allocUnsafe(Math.min(maxToRead, BOUNDED_READ_CHUNK_BYTES));
		while (totalBytes < maxToRead) {
			const toRead = Math.min(chunkBuf.length, maxToRead - totalBytes);
			const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, null);
			if (bytesRead === 0) break;
			totalBytes += bytesRead;
			if (totalBytes > cap) {
				return { ok: false, reason: 'oversized', observedBytes: totalBytes };
			}
			chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
		}
		return { ok: true, content: Buffer.concat(chunks, totalBytes).toString('utf-8') };
	} finally {
		fs.closeSync(fd);
	}
}

async function readBoundedUtf8Async(
	absPath: string,
	maxFileBytes: number
): Promise<BoundedReadResult> {
	const cap = Math.max(0, Math.floor(maxFileBytes));
	const handle = await fs.promises.open(absPath, 'r');
	try {
		const stat = await handle.stat();
		if (stat.size > cap) {
			return { ok: false, reason: 'oversized', observedBytes: stat.size };
		}
		const maxToRead = cap + 1;
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		const chunkBuf = Buffer.allocUnsafe(Math.min(maxToRead, BOUNDED_READ_CHUNK_BYTES));
		while (totalBytes < maxToRead) {
			const toRead = Math.min(chunkBuf.length, maxToRead - totalBytes);
			const { bytesRead } = await handle.read(chunkBuf, 0, toRead, null);
			if (bytesRead === 0) break;
			totalBytes += bytesRead;
			if (totalBytes > cap) {
				return { ok: false, reason: 'oversized', observedBytes: totalBytes };
			}
			chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
		}
		return { ok: true, content: Buffer.concat(chunks, totalBytes).toString('utf-8') };
	} finally {
		await handle.close();
	}
}

/** A markdown file under the project root that currently has pending tasks. */
export interface ScannedTaskFile {
	relPath: string;
	absPath: string;
	content: string;
	tasks: PendingTask[];
}

export interface TaskScanNowResult {
	files: ScannedTaskFile[];
	/** True when the scan stopped at `maxFiles` before visiting all matching files. */
	truncated: boolean;
}

/**
 * Walk `projectRoot`, match files against `watchGlob`, and return every file
 * that currently has at least one pending task along with whether the file cap
 * truncated the walk.
 */
export function scanTaskFilesNowDetailed(
	projectRoot: string,
	watchGlob: string,
	bounds: CueTaskScannerBounds = {}
): TaskScanNowResult {
	const maxFiles = bounds.maxFiles ?? TASK_SCANNER_MAX_FILES;
	const maxFileBytes = bounds.maxFileBytes ?? TASK_SCANNER_MAX_FILE_BYTES;
	const results: ScannedTaskFile[] = [];
	const matched = listMatchingFilesSync(projectRoot, watchGlob, maxFiles);

	for (const relPath of matched.files) {
		const absPath = path.resolve(projectRoot, relPath);
		let content: string;
		try {
			const readRes = readBoundedUtf8Sync(absPath, maxFileBytes);
			if (!readRes.ok) continue;
			content = readRes.content;
		} catch {
			continue;
		}

		const tasks = extractPendingTasks(content);
		if (tasks.length === 0) continue;

		results.push({ relPath, absPath, content, tasks });
	}

	return { files: results, truncated: matched.fileCapHit };
}

/**
 * Walk `projectRoot`, match files against `watchGlob`, and return every file
 * that currently has at least one pending task. Enforces file-count and
 * file-size caps so oversized trees or files cannot stall the main thread.
 *
 * Unlike the polling scanner, this does NO content-hash dedup: it always
 * reports the current task state. It is the "scan right now" primitive used by
 * manual triggers (dashboard Run Now, `maestro-cli cue trigger`), where the
 * user explicitly asked to act on whatever tasks are open this instant,
 * regardless of whether the polling scanner has already seen the file.
 */
export function scanTaskFilesNow(
	projectRoot: string,
	watchGlob: string,
	bounds: CueTaskScannerBounds = {}
): ScannedTaskFile[] {
	return scanTaskFilesNowDetailed(projectRoot, watchGlob, bounds).files;
}

/**
 * Creates a task scanner for a Cue task.pending subscription.
 * Uses bounded async filesystem I/O so polling never blocks the main thread.
 * Returns a cleanup function to stop scanning.
 */
export function createCueTaskScanner(config: CueTaskScannerConfig): () => void {
	const { watchGlob, pollMinutes, projectRoot, onEvent, onLog, triggerName } = config;
	const isActive = config.isActive ?? (() => true);
	const maxFiles = config.maxFiles ?? TASK_SCANNER_MAX_FILES;
	const maxFileBytes = config.maxFileBytes ?? TASK_SCANNER_MAX_FILE_BYTES;

	let stopped = false;
	let scanInProgress = false;
	let initialTimeout: ReturnType<typeof setTimeout> | null = null;
	let pollInterval: ReturnType<typeof setInterval> | null = null;

	// Track content hashes per file to only trigger on changes
	const fileHashes = new Map<string, string>();
	let initialScanComplete = false;
	// Rotation cursor when a scan hits `maxFiles`: the next poll continues past
	// this POSIX-normalized path so files beyond the cap are never starved.
	let nextPassCursor: string | undefined;
	const cycleSeen = new Set<string>();
	const cycleUnreadableDirs = new Set<string>();

	function hashContent(content: string): string {
		return crypto.createHash('sha256').update(content).digest('hex');
	}

	async function doScan(): Promise<void> {
		if (stopped || scanInProgress) return;
		// Visibility-aware pause: skip the entire tick when inactive.
		// The interval keeps firing so we resume cleanly on the next visible
		// tick - no need to tear down and re-create timers.
		if (!isActive()) return;

		scanInProgress = true;
		try {
			const startingFreshCycle = nextPassCursor === undefined;
			if (startingFreshCycle) {
				cycleSeen.clear();
				cycleUnreadableDirs.clear();
			}
			const {
				files: matchedFiles,
				unreadableDirs,
				fileCapHit,
				lastVisitedPosix,
			} = await listMatchingFilesAsync(
				projectRoot,
				watchGlob,
				maxFiles,
				() => stopped,
				nextPassCursor
			);
			if (stopped) return;

			for (const relPath of matchedFiles) cycleSeen.add(relPath);
			for (const dir of unreadableDirs) cycleUnreadableDirs.add(dir);

			if (fileCapHit && lastVisitedPosix !== undefined) {
				nextPassCursor = lastVisitedPosix;
				onLog(
					'warn',
					`[CUE] "${triggerName}" task scan hit max file cap (${maxFiles}); continuing past "${lastVisitedPosix}" on next poll`
				);
			} else if (fileCapHit) {
				onLog(
					'warn',
					`[CUE] "${triggerName}" task scan hit max file cap (${maxFiles}); remaining matching files skipped`
				);
			} else {
				// Completed a full walk (or finished the tail of a rotated cycle):
				// reset cursor to the start and prune files absent from the whole cycle.
				nextPassCursor = undefined;
				const unknownPrefixes = [...cycleUnreadableDirs].map((dir) => dir + path.sep);
				for (const relPath of fileHashes.keys()) {
					if (cycleSeen.has(relPath)) continue;
					if (unknownPrefixes.some((prefix) => relPath.startsWith(prefix))) continue;
					fileHashes.delete(relPath);
				}
			}

			for (const relPath of matchedFiles) {
				if (stopped) return;

				const absPath = path.resolve(projectRoot, relPath);

				let content: string;
				try {
					const readRes = await readBoundedUtf8Async(absPath, maxFileBytes);
					if (!readRes.ok) {
						onLog(
							'warn',
							`[CUE] "${triggerName}" skipped oversized task file ${relPath} (${readRes.observedBytes} bytes > ${maxFileBytes} byte cap)`
						);
						continue;
					}
					content = readRes.content;
				} catch {
					continue;
				}
				if (stopped) return;

				// Check if content changed since last scan
				const hash = hashContent(content);
				const prevHash = fileHashes.get(relPath);

				if (prevHash === hash) {
					continue;
				}

				fileHashes.set(relPath, hash);

				// Seed only at startup. New or returning files after that must fire
				// when they have pending tasks, even if their old hash was pruned.
				if (!initialScanComplete) {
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
			initialScanComplete = true;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			onLog('error', `[CUE] Task scan error for "${triggerName}": ${message}`);
		} finally {
			scanInProgress = false;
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
