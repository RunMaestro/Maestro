/**
 * Append-only history of the agent-run ledger.
 *
 * The store (agent-run-store.ts) keeps its live and archive files bounded,
 * because it rewrites them whole. What those bounds push out comes here and is
 * never deleted, so there is no retention limit on a finished run or an event.
 *
 *   maestro-agent-run-history/
 *     runs-2027-01.jsonl              one run per line, filed by the UTC month
 *                                     of its `updatedAt`
 *     events-20270102-101500.jsonl    one rotated events log, never rewritten
 *
 * Runs are only ever appended, so an id can appear more than once: a crash
 * between the append and the archive rewrite repeats a run, and a run that was
 * reopened and finished again comes here twice. Readers keep the newest
 * `updatedAt`. Filing by `updatedAt` puts that copy in the newest month that has
 * the id, so a lookup stops at the first month that matches.
 *
 * Reading costs a scan of the files, in chunks. It is for a lookup that missed
 * the recent files and for an explicit request, never for a list, a dashboard
 * refresh or a write.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
	validateAgentRun,
	validateAgentRunEvents,
	type AgentRun,
	type AgentRunEvent,
} from '../../shared/agent-run';
import { fileTimestampSlug } from '../../shared/formatters';
import { isWindows } from '../../shared/platformDetection';
import { withStoreLock } from './agent-run-lock';
import { getConfigDirectory } from './storage';

const HISTORY_DIR = 'maestro-agent-run-history';
/** The one rotated log that builds before this history kept. Still read, never written. */
const LEGACY_EVENTS_ARCHIVE_FILE = 'maestro-agent-run-events.1.jsonl';
const RUNS_FILE_PATTERN = /^runs-\d{4}-\d{2}\.jsonl$/;
const EVENTS_FILE_PATTERN = /^events-.+\.jsonl$/;

const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const NEWLINE = 0x0a;
/** Runs written per lock hold during an import, so the app never waits long. */
const IMPORT_BATCH_RUNS = 500;

function historyDir(): string {
	return path.join(getConfigDirectory(), HISTORY_DIR);
}

/** Paths of the history files whose name matches, oldest name first. */
function historyFiles(pattern: RegExp): string[] {
	let names: string[];
	try {
		names = fs.readdirSync(historyDir());
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
	return names
		.filter((name) => pattern.test(name))
		.sort()
		.map((name) => path.join(historyDir(), name));
}

/**
 * Move a store file into the history under a name nothing uses yet. Callers
 * MUST hold the store lock: a rename replaces a file that has the name.
 */
function moveIntoHistory(filePath: string, prefix: string): void {
	fs.mkdirSync(historyDir(), { recursive: true });
	const base = `${prefix}-${fileTimestampSlug()}`;
	const extension = path.extname(filePath);
	let target = path.join(historyDir(), `${base}${extension}`);
	for (let copy = 1; fs.existsSync(target); copy += 1) {
		target = path.join(historyDir(), `${base}-${copy}${extension}`);
	}
	fs.renameSync(filePath, target);
}

// --- Line files --------------------------------------------------------------

/** Where a line is in its file, so a scan can keep this instead of the line. */
interface LineRef {
	offset: number;
	length: number;
}

/**
 * Call `onLine` for each non-empty line of a file of any size, holding one chunk
 * of it at a time. With `needle`, only for the lines that contain those bytes;
 * the rest are skipped without being decoded.
 */
function forEachLine(
	filePath: string,
	onLine: (line: string, ref: LineRef) => void,
	needle?: Buffer
): void {
	const fd = fs.openSync(filePath, 'r');
	try {
		const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
		let carry: Buffer = Buffer.alloc(0);
		let blockOffset = 0;
		for (;;) {
			const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
			const block = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
			// At the end of the file the last line may have no newline.
			const end = bytesRead === 0 ? block.length : block.lastIndexOf(NEWLINE) + 1;
			forEachLineInBlock(block.subarray(0, end), blockOffset, onLine, needle);
			if (bytesRead === 0) return;
			carry = block.subarray(end);
			blockOffset += end;
		}
	} finally {
		fs.closeSync(fd);
	}
}

function forEachLineInBlock(
	block: Buffer,
	blockOffset: number,
	onLine: (line: string, ref: LineRef) => void,
	needle?: Buffer
): void {
	let start = 0;
	while (start < block.length) {
		if (needle) {
			const hit = block.indexOf(needle, start);
			if (hit === -1) return;
			start = block.lastIndexOf(NEWLINE, hit) + 1;
		}
		const newline = block.indexOf(NEWLINE, start);
		const end = newline === -1 ? block.length : newline;
		if (end > start) {
			onLine(block.toString('utf-8', start, end), {
				offset: blockOffset + start,
				length: end - start,
			});
		}
		start = end + 1;
	}
}

function readLines(filePath: string, refs: LineRef[]): string[] {
	const fd = fs.openSync(filePath, 'r');
	try {
		return refs.map(({ offset, length }) => {
			const line = Buffer.alloc(length);
			fs.readSync(fd, line, 0, length, offset);
			return line.toString('utf-8');
		});
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Append whole lines and wait until they are on disk: the caller deletes its own
 * copy next. An earlier append that was cut short (a full disk, a power loss)
 * left a partial line, which must not swallow the first line of this one.
 */
function appendLinesDurably(filePath: string, lines: string[]): void {
	const fd = fs.openSync(filePath, 'a+');
	try {
		const { size } = fs.fstatSync(fd);
		const lastByte = Buffer.alloc(1);
		if (size > 0) fs.readSync(fd, lastByte, 0, 1, size - 1);
		const separator = size > 0 && lastByte[0] !== NEWLINE ? '\n' : '';
		fs.writeFileSync(fd, `${separator}${lines.join('\n')}\n`, 'utf-8');
		fs.fsyncSync(fd);
		if (size === 0) syncNewFileEntry(filePath);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Put the name of a new history file on disk, and of the history directory,
 * which may be new as well. Syncing the file alone does not: after a power loss
 * it could be gone with its content. Windows cannot sync a directory.
 */
function syncNewFileEntry(filePath: string): void {
	if (isWindows()) return;
	const directory = path.dirname(filePath);
	for (const target of [directory, path.dirname(directory)]) {
		const fd = fs.openSync(target, 'r');
		try {
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	}
}

// --- Runs --------------------------------------------------------------------

interface ParsedRun {
	/** As stored, with the fields a newer version added. */
	entry: unknown;
	run: AgentRun;
}

/** The run on a line, or undefined when the line is cut short or not a run. */
function parseRunLine(line: string): ParsedRun | undefined {
	let entry: unknown;
	try {
		entry = JSON.parse(line) as unknown;
	} catch {
		return undefined;
	}
	const run = validateAgentRun(entry);
	return run ? { entry, run } : undefined;
}

/** The history file an entry belongs in. One with no usable date goes to the oldest. */
function runsFileFor(entry: unknown): string {
	const updatedAt = (entry as { updatedAt?: unknown } | null)?.updatedAt;
	const date = new Date(typeof updatedAt === 'number' ? updatedAt : 0);
	const year = date.getUTCFullYear();
	const month = year >= 1970 && year <= 9999 ? date.toISOString().slice(0, 7) : '1970-01';
	return path.join(historyDir(), `runs-${month}.jsonl`);
}

/**
 * Add runs to the history, exactly as given. When this returns they are on disk
 * and the caller may drop its copy; when it throws, the caller must keep all of
 * them. Callers MUST hold the store lock.
 */
export function appendRunsToHistory(entries: unknown[]): void {
	const linesByFile = new Map<string, string[]>();
	for (const entry of entries) {
		const filePath = runsFileFor(entry);
		const lines = linesByFile.get(filePath) ?? [];
		lines.push(JSON.stringify(entry));
		linesByFile.set(filePath, lines);
	}
	fs.mkdirSync(historyDir(), { recursive: true });
	for (const [filePath, lines] of linesByFile) appendLinesDurably(filePath, lines);
}

/**
 * Ids not in the history, with the state of its files when they were looked up.
 * The Pianola orchestrator asks on every tick for runs that do not exist yet.
 */
const knownMisses = new Map<string, string>();
const KNOWN_MISSES_MAX = 1000;

/**
 * The newest copy of a run in the history, as stored: validate it to read it, or
 * write over it to keep the fields a newer version added. An id the history does
 * not hold costs a scan of all of it, again each time the history has grown, so
 * look in the recent files first.
 */
export function findRunInHistory(runId: string): unknown | undefined {
	const files = historyFiles(RUNS_FILE_PATTERN).reverse();
	// Taken before the scan, so a run appended during it is looked for again.
	const state = files.map((filePath) => `${filePath}:${fs.statSync(filePath).size}`).join('\n');
	if (knownMisses.get(runId) === state) return undefined;

	const needle = Buffer.from(JSON.stringify(runId));
	for (const filePath of files) {
		let newest: ParsedRun | undefined;
		forEachLine(
			filePath,
			(line) => {
				const parsed = parseRunLine(line);
				if (parsed?.run.id !== runId) return;
				if (!newest || parsed.run.updatedAt >= newest.run.updatedAt) newest = parsed;
			},
			needle
		);
		if (newest) return newest.entry;
	}
	if (knownMisses.size >= KNOWN_MISSES_MAX) knownMisses.clear();
	knownMisses.set(runId, state);
	return undefined;
}

export interface HistoryRunQuery {
	matches: (run: AgentRun) => boolean;
	/** Ids the recent files hold; their copy is the current one. */
	exclude: ReadonlySet<string>;
	/** Return at most this many, the newest ones. */
	limit: number;
}

/**
 * The newest matching runs in the history, newest first. Keeps a small record
 * per run while it scans, and loads only the runs it returns.
 */
export function readRunsFromHistory({ matches, exclude, limit }: HistoryRunQuery): AgentRun[] {
	const found: AgentRun[] = [];
	const seen = new Set(exclude);
	for (const filePath of historyFiles(RUNS_FILE_PATTERN).reverse()) {
		if (found.length >= limit) break;
		const newestById = new Map<string, LineRef & { updatedAt: number; matches: boolean }>();
		forEachLine(filePath, (line, ref) => {
			const run = parseRunLine(line)?.run;
			if (!run || seen.has(run.id)) return;
			const newest = newestById.get(run.id);
			if (newest && newest.updatedAt > run.updatedAt) return;
			newestById.set(run.id, { ...ref, updatedAt: run.updatedAt, matches: matches(run) });
		});
		for (const id of newestById.keys()) seen.add(id);
		const wanted = [...newestById.values()]
			.filter((entry) => entry.matches)
			.sort((left, right) => right.updatedAt - left.updatedAt)
			.slice(0, limit - found.length);
		for (const line of readLines(filePath, wanted)) {
			const run = parseRunLine(line)?.run;
			if (run) found.push(run);
		}
	}
	return found;
}

/** What an import did with the lines of its file. */
export interface AgentRunImport {
	imported: number;
	/** Runs the store has already, and older copies of a run in the same file. */
	skipped: number;
	/** Lines that are not an agent run. */
	invalid: number;
}

/**
 * Copy the runs of a JSONL file (one run per line) into the history, and change
 * nothing else. A run in the recent files is skipped whatever its date, because
 * their copy is the one every read returns. So is a run the history holds at the
 * same or a newer `updatedAt`, so importing a file twice adds nothing.
 *
 * @param recent The runs in the live and archive files.
 */
export function importRunsIntoHistory(sourcePath: string, recent: AgentRun[]): AgentRunImport {
	const wanted = new Map<string, LineRef & { updatedAt: number }>();
	let lineCount = 0;
	let invalid = 0;
	forEachLine(sourcePath, (line, ref) => {
		lineCount += 1;
		const run = parseRunLine(line)?.run;
		if (!run) {
			invalid += 1;
			return;
		}
		const known = wanted.get(run.id);
		if (!known || run.updatedAt > known.updatedAt) {
			wanted.set(run.id, { ...ref, updatedAt: run.updatedAt });
		}
	});

	for (const run of recent) wanted.delete(run.id);
	for (const filePath of historyFiles(RUNS_FILE_PATTERN)) {
		forEachLine(filePath, (line) => {
			const run = parseRunLine(line)?.run;
			const candidate = run && wanted.get(run.id);
			if (candidate && run.updatedAt >= candidate.updatedAt) wanted.delete(run.id);
		});
	}

	const refs = [...wanted.values()];
	for (let start = 0; start < refs.length; start += IMPORT_BATCH_RUNS) {
		const lines = readLines(sourcePath, refs.slice(start, start + IMPORT_BATCH_RUNS));
		const entries = lines.map((line) => JSON.parse(line) as unknown);
		withStoreLock(() => appendRunsToHistory(entries));
	}
	return { imported: refs.length, skipped: lineCount - invalid - refs.length, invalid };
}

/**
 * Keep a runs file that cannot be parsed, which the caller is about to replace:
 * a person may still recover the runs in it. Callers MUST hold the store lock.
 */
export function keepUnreadableRunsFile(filePath: string): void {
	moveIntoHistory(filePath, 'unreadable-runs');
}

// --- Events ------------------------------------------------------------------

/** Move a full events log into the history. Callers MUST hold the store lock. */
export function moveEventLogToHistory(filePath: string): void {
	moveIntoHistory(filePath, 'events');
}

/** The events of a run in every rotated log, in no set order and with repeats. */
export function readEventsFromHistory(runId: string): AgentRunEvent[] {
	const legacyArchive = path.join(getConfigDirectory(), LEGACY_EVENTS_ARCHIVE_FILE);
	const files = historyFiles(EVENTS_FILE_PATTERN);
	if (fs.existsSync(legacyArchive)) files.unshift(legacyArchive);

	const needle = Buffer.from(JSON.stringify(runId));
	const lines: string[] = [];
	for (const filePath of files) forEachLine(filePath, (line) => lines.push(line), needle);
	return validateAgentRunEvents(lines).filter((event) => event.runId === runId);
}
