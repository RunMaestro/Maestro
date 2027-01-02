import * as fs from 'fs';
import * as path from 'path';
import {
	boundAgentRunEntry,
	hasUntrustedReviewedCommit,
	isPianolaManagedRun,
	PIANOLA_PLANS_FILE,
	pianolaPlansToCampaigns,
	validateAgentRun,
	validateAgentRunStrict,
	validateAgentRunEventStrict,
	validateAgentRunEvents,
	type AgentRun,
	type AgentRunEvent,
	type AgentRunStatus,
} from '../../shared/agent-run';
import {
	validateCampaign,
	validateCampaignStrict,
	type Campaign,
	type CampaignStatus,
} from '../../shared/campaign';
import { TERMINAL_AGENT_RUN_STATUSES } from '../../shared/agent-run/lifecycle';
import { assertSerializedJsonIsSafe } from '../../shared/jsonUtils';
import { serializeWithMemoizedArray } from '../../shared/memoizedJsonSerialize';
import { isRecord } from '../../shared/typeGuards';
import { getConfigDirectory } from './storage';
import { withStoreLock } from './agent-run-lock';

const AGENT_RUNS_FILE = 'maestro-agent-runs.json';
const AGENT_RUNS_ARCHIVE_FILE = 'maestro-agent-runs.1.json';
const AGENT_RUN_EVENTS_FILE = 'maestro-agent-run-events.jsonl';
const AGENT_RUN_EVENTS_ARCHIVE_FILE = 'maestro-agent-run-events.1.jsonl';
const CAMPAIGNS_FILE = 'maestro-campaigns.json';

// Retention bound for the runs snapshot, mirroring the events-log bounds below.
//
// The runs file is rewritten IN FULL by every upsert and by every event append,
// and it had no bound at all: a heavy user reached 7,500 runs / 20MB, where a
// single write cost ~150ms (read 13ms, parse 41ms, re-serialize 51ms, plus the
// write) on the Electron main thread - the same thread that answers every IPC
// call. Capping the live file caps that per-write cost.
//
// Only TERMINAL runs are evictable; a queued/running/waiting/needs_review/fixing
// run still describes work in flight and is kept regardless of age or count.
// Evicted runs are moved to AGENT_RUNS_ARCHIVE_FILE, not deleted, and
// readAgentRuns() merges the archive back in - so nothing disappears from the
// dashboard, the hot write path just stops paying for the history.
//
// The cap is the size of every write: at 2,000 runs the live file was 10MB, and
// one turn (spawn, session id, exit) wrote it three times.
const AGENT_RUNS_MAX_TERMINAL = 500;
// How far past the cap the live file may grow before it is trimmed back to it.
// Every eviction re-reads and rewrites the whole archive, so evicting one run
// at a time made a full store pay for that on each run that finished.
const AGENT_RUNS_EVICTION_SLACK = 200;
// The archive is bounded too, or it would simply become the unbounded file we
// just fixed. It holds most of the history because it is rewritten only once per
// AGENT_RUNS_EVICTION_SLACK finished runs. Together the two files retain 4,000
// finished runs before the oldest are finally dropped.
const AGENT_RUNS_ARCHIVE_MAX = 3500;

// Rotation bounds for the events JSONL. When either threshold is exceeded the
// current log is archived to AGENT_RUN_EVENTS_ARCHIVE_FILE and a fresh file is
// started. readAgentRunEvents only reads the current file; archived files are
// retained on disk for forensics but are not merged back in.
const AGENT_RUN_EVENTS_MAX_LINES = 5000;
const AGENT_RUN_EVENTS_MAX_BYTES = 5 * 1024 * 1024;

export type { AgentRun, AgentRunEvent, AgentRunStatus } from '../../shared/agent-run';
export type { Campaign, CampaignStatus } from '../../shared/campaign';

export interface ListAgentRunsOptions {
	status?: AgentRunStatus;
	campaignId?: string;
	limit?: number;
	offset?: number;
}

export interface ListCampaignsOptions {
	status?: CampaignStatus;
	limit?: number;
}

function getStorePath(filename: string): string {
	return path.join(getConfigDirectory(), filename);
}

function ensureConfigDirectory(): void {
	const configDirectory = getConfigDirectory();
	if (!fs.existsSync(configDirectory)) {
		fs.mkdirSync(configDirectory, { recursive: true });
	}
}

// --- Process-local cache of the runs ledger ---------------------------------
//
// The desktop app runs this module on the Electron main thread, and every agent
// spawn and exit goes through upsertAgentRun + appendAgentRunEvent. Uncached,
// one spawn read and parsed the multi-MB runs file twice, validated every entry
// twice, re-serialized it twice and re-read the whole events log twice; the
// store watcher then read all of it again ~150ms later. A field trace caught
// that as a 169ms main-thread freeze per spawn.
//
// The parsed documents are therefore kept in memory, validated against the
// file's stat signature (inode, size, mtime in ns) on every read. Another
// process (maestro-cli) writing a file replaces it by rename, which changes the
// signature, so its writes are picked up on the next read. This process's own
// writes refresh the cache with what was just written, so they never cost a
// re-read. A read that races a foreign write can only cache newer content under
// an older signature, which the next read sees as a mismatch and re-reads.
//
// Cached values are SHARED: nothing here mutates a cached document or entry in
// place (every update builds new objects), and that must stay true - it is also
// what lets serializeWithMemoizedArray reuse each unchanged entry's JSON.

/** Store files whose parsed document is cached. Every other file is small. */
const CACHED_JSON_FILES: ReadonlySet<string> = new Set([AGENT_RUNS_FILE, AGENT_RUNS_ARCHIVE_FILE]);

interface FileSignature {
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
}

function readFileSignature(filePath: string): FileSignature {
	const stats = fs.statSync(filePath, { bigint: true });
	return { ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs };
}

/** The signature of a file, or undefined when there is no such file. */
function readSignatureIfPresent(filePath: string): FileSignature | undefined {
	try {
		return readFileSignature(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

function sameSignature(left: FileSignature, right: FileSignature): boolean {
	return left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

const jsonDocumentCache = new Map<string, { signature: FileSignature; value: unknown }>();

// --- Writes of other processes ----------------------------------------------
//
// The desktop app announces each of its own writes as it makes it, and watches
// the files for the writes of maestro-cli. The OS reports both the same way, so
// the store is what tells them apart: it knows the signature each of its own
// writes left behind.
//
// Comparing signatures only when the watcher fires is not enough. The app may
// write on top of a CLI write before then, and the file would look like the
// app's own. But every write here reads the file first, under the lock, so the
// read path sees each foreign version and notes it.

/** What other processes wrote since the last {@link ForeignWriteTracker.take}. */
export interface ForeignWrites {
	runsChanged: boolean;
	events: AgentRunEvent[];
}

export interface ForeignWriteTracker {
	/** The foreign writes not taken yet. Costs two stats when there are none. */
	take: () => ForeignWrites;
}

interface ForeignWriteState {
	/** The live runs file as this process last knew it; undefined when absent. */
	runsSignature: FileSignature | undefined;
	/** The events log as this process last knew it, its own appends included. */
	knownEvents: AgentRunEvent[];
	pending: ForeignWrites;
}

/** Undefined until someone tracks, so a CLI process keeps no such record. */
let foreignWrites: ForeignWriteState | undefined;

/** Note the live runs file as just seen on disk. */
function noteRunsFileSeen(signature: FileSignature | undefined): void {
	if (!foreignWrites) return;
	const known = foreignWrites.runsSignature;
	const unchanged = known && signature ? sameSignature(known, signature) : known === signature;
	if (unchanged) return;
	foreignWrites.runsSignature = signature;
	foreignWrites.pending.runsChanged = true;
}

/** Note the events log as just parsed from disk. */
function noteEventsSeen(events: AgentRunEvent[]): void {
	if (!foreignWrites) return;
	const knownIds = new Set(foreignWrites.knownEvents.map((event) => event.id));
	foreignWrites.knownEvents = events;
	for (const event of events) {
		if (knownIds.has(event.id)) continue;
		knownIds.add(event.id);
		foreignWrites.pending.events.push(event);
	}
}

/**
 * Start telling the writes of other processes apart from this one's. What is on
 * disk now is the baseline. One tracker at a time: a new one replaces the last.
 * Never throws: a file that cannot be read yet leaves an empty baseline, so its
 * content is reported once it can be read, and not lost.
 */
export function trackForeignWrites(): ForeignWriteTracker {
	const state: ForeignWriteState = {
		runsSignature: undefined,
		knownEvents: [],
		pending: { runsChanged: false, events: [] },
	};
	foreignWrites = undefined;
	try {
		state.runsSignature = readSignatureIfPresent(getStorePath(AGENT_RUNS_FILE));
		state.knownEvents = readEventLog()?.events ?? [];
	} catch {
		// See above: take() reads again, and its caller gets the error.
	}
	foreignWrites = state;
	return {
		take: () => {
			noteRunsFileSeen(readSignatureIfPresent(getStorePath(AGENT_RUNS_FILE)));
			readEventLog();
			const taken = state.pending;
			state.pending = { runsChanged: false, events: [] };
			return taken;
		},
	};
}

/**
 * Runs entries known to be exactly what JSON.parse would produce for their
 * serialized form: entries parsed from disk, and new entries after
 * {@link normalizeRunEntries}. Only such entries can be cached as "what is on
 * disk" without a re-read.
 */
const normalizedRunEntries = new WeakSet<object>();

function rememberNormalizedRunEntries(document: unknown): void {
	const entries = Array.isArray(document)
		? document
		: isRecord(document) && Array.isArray(document.runs)
			? document.runs
			: [];
	for (const entry of entries) {
		if (typeof entry === 'object' && entry !== null) normalizedRunEntries.add(entry);
	}
}

/**
 * Round-trip any entry not already in on-disk form through JSON (dropping
 * `undefined` fields and the like), so the cached document equals a re-read.
 * Only new or changed entries pay this; untouched ones are returned as is.
 */
function normalizeRunEntries(entries: unknown[]): unknown[] {
	return entries.map((entry) => {
		if (typeof entry === 'object' && entry !== null && normalizedRunEntries.has(entry)) {
			return entry;
		}
		const normalized: unknown = JSON.parse(JSON.stringify(entry) ?? 'null');
		if (typeof normalized === 'object' && normalized !== null) {
			normalizedRunEntries.add(normalized);
		}
		return normalized;
	});
}

/**
 * Parse a store file, serving the runs files from the cache when unchanged.
 * Throws exactly what an uncached read would: an ENOENT error, or a
 * SyntaxError for malformed content.
 */
function readJsonFile(filename: string): unknown {
	const filePath = getStorePath(filename);
	if (!CACHED_JSON_FILES.has(filename)) {
		return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
	}
	let signature: FileSignature;
	try {
		signature = readFileSignature(filePath);
	} catch (error) {
		jsonDocumentCache.delete(filePath);
		throw error;
	}
	const cached = jsonDocumentCache.get(filePath);
	if (cached && sameSignature(cached.signature, signature)) {
		return cached.value;
	}
	const value = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
	rememberNormalizedRunEntries(value);
	jsonDocumentCache.set(filePath, { signature, value });
	if (filename === AGENT_RUNS_FILE) noteRunsFileSeen(signature);
	return value;
}

function atomicWriteJson(filename: string, value: unknown): void {
	ensureConfigDirectory();
	const filePath = getStorePath(filename);
	const cached = CACHED_JSON_FILES.has(filename);
	// The runs files reuse each unchanged entry's memoized JSON; the output is
	// byte-identical to JSON.stringify(value, null, '\t').
	const content = `${cached ? serializeWithMemoizedArray(value, 'runs') : JSON.stringify(value, null, '\t')}\n`;
	// Guards against writing the literal "undefined" over a good file. Skips the
	// full round-trip parse on large payloads, where it cost more than the write
	// itself - see assertSerializedJsonIsSafe.
	assertSerializedJsonIsSafe(content, filePath);
	const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tempPath, content, 'utf-8');
	fs.renameSync(tempPath, filePath);
	if (cached) {
		// Every writer holds the store lock, so nothing else can replace the file
		// between the rename and this stat.
		const signature = readFileSignature(filePath);
		jsonDocumentCache.set(filePath, { signature, value });
		if (foreignWrites && filename === AGENT_RUNS_FILE) foreignWrites.runsSignature = signature;
	}
}

function readJsonValue(filename: string): unknown | undefined {
	try {
		return readJsonFile(filename);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
}
function readJsonValueForWrite(filename: string): unknown | undefined {
	try {
		return readJsonFile(filename);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
}

/**
 * Validation results for cached (shared, never-mutated) raw entries, per
 * validator. A cache hit on the runs file hands back the same entry objects,
 * so re-validating all of them on every write is pure waste. Entries read
 * uncached are fresh objects and simply miss.
 */
const validationMemo = new WeakMap<object, WeakMap<object, unknown>>();

function validateMemoized<T>(validateEntry: (raw: unknown) => T | null, entry: unknown): T | null {
	if (typeof entry !== 'object' || entry === null) return validateEntry(entry);
	let memo = validationMemo.get(validateEntry);
	if (!memo) {
		memo = new WeakMap();
		validationMemo.set(validateEntry, memo);
	}
	if (memo.has(entry)) return memo.get(entry) as T | null;
	const validated = validateEntry(entry);
	memo.set(entry, validated);
	return validated;
}

interface SnapshotForWrite<T> {
	entries: unknown[];
	validatedEntries: T[];
}

function readSnapshotForWrite<T>(
	filename: string,
	wrappedKey: string,
	validateEntry: (raw: unknown) => T | null
): SnapshotForWrite<T> {
	const parsed = readJsonValueForWrite(filename);
	if (parsed === undefined) {
		return { entries: [], validatedEntries: [] };
	}

	const rawEntries = Array.isArray(parsed)
		? parsed
		: isRecord(parsed) && Array.isArray(parsed[wrappedKey])
			? parsed[wrappedKey]
			: null;
	if (!rawEntries) {
		throw new Error(`Invalid ${wrappedKey} snapshot`);
	}

	const validatedEntries = rawEntries.map((entry) => {
		const validated = validateMemoized(validateEntry, entry);
		if (!validated) {
			throw new Error(`Invalid ${wrappedKey} entry`);
		}
		return validated;
	});

	return { entries: rawEntries, validatedEntries };
}

/** The valid entries of a snapshot; invalid ones are left out. */
function readSnapshot<T>(
	filename: string,
	wrappedKey: string,
	validateEntry: (raw: unknown) => T | null
): T[] {
	return readRawEntries(filename, wrappedKey).flatMap((entry) => {
		const validated = validateMemoized(validateEntry, entry);
		return validated ? [validated] : [];
	});
}

// The runs these return are SHARED with later reads, like everything cached
// above: copy a run to change it.

function readLiveRuns(): AgentRun[] {
	return readSnapshot(AGENT_RUNS_FILE, 'runs', validateAgentRun);
}

function readArchivedRuns(): AgentRun[] {
	return readSnapshot(AGENT_RUNS_ARCHIVE_FILE, 'runs', validateAgentRun);
}

function assertAgentRun(run: AgentRun): AgentRun {
	const validated = validateAgentRunStrict(run);
	if (!validated) {
		throw new Error('Invalid agent run');
	}
	return validated;
}

function assertAgentRunEvent(event: AgentRunEvent): AgentRunEvent {
	const validated = validateAgentRunEventStrict(event);
	if (!validated) {
		throw new Error('Invalid agent run event');
	}
	return validated;
}

function assertNativeCampaignId(campaign: Campaign): void {
	if (campaign.id.startsWith('pianola:')) {
		throw new Error('Pianola campaign ids are read-only adapter ids');
	}
}

function assertCampaign(campaign: Campaign): Campaign {
	const validated = validateCampaignStrict(campaign);
	if (!validated) {
		throw new Error('Invalid campaign');
	}
	assertNativeCampaignId(validated);
	return validated;
}

function validateNativeCampaign(raw: unknown): Campaign | null {
	const campaign = validateCampaign(raw);
	if (!campaign || campaign.id.startsWith('pianola:')) return null;
	return campaign;
}

function validateNativeCampaignStrict(raw: unknown): Campaign | null {
	const campaign = validateCampaignStrict(raw);
	if (!campaign || campaign.id.startsWith('pianola:')) return null;
	return campaign;
}

function byUpdatedAtDescending<T extends { updatedAt: number }>(left: T, right: T): number {
	return right.updatedAt - left.updatedAt;
}

function applyLimit<T>(entries: T[], limit?: number): T[] {
	if (limit === undefined || !Number.isFinite(limit)) {
		return entries;
	}
	return entries.slice(0, Math.max(0, Math.floor(limit)));
}

function applyWindow<T>(entries: T[], offset?: number, limit?: number): T[] {
	const start =
		offset !== undefined && Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
	const windowed = start > 0 ? entries.slice(start) : entries;
	return applyLimit(windowed, limit);
}

function runMatchesCampaign(
	run: AgentRun,
	campaignId: string,
	campaignRunIds: Set<string>
): boolean {
	if (campaignRunIds.has(run.id) || run.source === campaignId) {
		return true;
	}
	return isRecord(run.metadata) && run.metadata.campaignId === campaignId;
}

/** True when a raw (unvalidated) runs entry is in a terminal status. */
function isTerminalRawRun(entry: unknown): boolean {
	if (!isRecord(entry)) return false;
	const status = entry.status;
	return (
		typeof status === 'string' &&
		(TERMINAL_AGENT_RUN_STATUSES as readonly string[]).includes(status)
	);
}

/** `updatedAt` of a raw runs entry; 0 (i.e. oldest) when missing or malformed. */
function rawRunUpdatedAt(entry: unknown): number {
	if (!isRecord(entry)) return 0;
	const updatedAt = entry.updatedAt;
	return typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : 0;
}

/**
 * Split a runs snapshot into the entries that stay in the live file and the
 * terminal entries that overflow AGENT_RUNS_MAX_TERMINAL and move to the
 * archive. Nothing moves until the overflow passes AGENT_RUNS_EVICTION_SLACK;
 * then the live file is trimmed all the way back to the cap in one batch.
 * Operates on the RAW entries so unknown forward-compatible fields survive the
 * round trip, exactly as the upsert path already preserves them.
 *
 * Original array order is preserved for the kept entries; only recency decides
 * which terminal entries are evicted.
 */
function partitionRunsForRetention(entries: unknown[]): { kept: unknown[]; archived: unknown[] } {
	let terminalCount = 0;
	for (const entry of entries) {
		if (isTerminalRawRun(entry)) terminalCount += 1;
	}
	if (terminalCount <= AGENT_RUNS_MAX_TERMINAL + AGENT_RUNS_EVICTION_SLACK) {
		return { kept: entries, archived: [] };
	}

	const evictedIndices = new Set(
		entries
			.map((entry, index) => ({ entry, index }))
			.filter(({ entry }) => isTerminalRawRun(entry))
			.sort((left, right) => rawRunUpdatedAt(right.entry) - rawRunUpdatedAt(left.entry))
			.slice(AGENT_RUNS_MAX_TERMINAL)
			.map(({ index }) => index)
	);

	const kept: unknown[] = [];
	const archived: unknown[] = [];
	entries.forEach((entry, index) => {
		(evictedIndices.has(index) ? archived : kept).push(entry);
	});
	return { kept, archived };
}

/** Raw entries currently in the runs archive, or [] when there is no archive. */
function readRunsArchiveEntries(): unknown[] {
	return readRawEntries(AGENT_RUNS_ARCHIVE_FILE, 'runs');
}

/** Raw entries of a store file, or [] when it is absent or not JSON. */
function readRawEntries(filename: string, wrappedKey: string): unknown[] {
	const parsed = readJsonValue(filename);
	if (Array.isArray(parsed)) return parsed;
	const wrapped = isRecord(parsed) ? parsed[wrappedKey] : undefined;
	return Array.isArray(wrapped) ? wrapped : [];
}

/** Raw run id, or undefined when the entry is malformed. */
function rawRunId(entry: unknown): string | undefined {
	if (!isRecord(entry)) return undefined;
	return typeof entry.id === 'string' ? entry.id : undefined;
}

/**
 * Fold newly evicted runs into the archive, newest first, capped at
 * AGENT_RUNS_ARCHIVE_MAX. Callers MUST hold the store lock.
 *
 * Deduped by id, keeping the newest `updatedAt`. A run CAN legitimately be
 * archived twice: evicted while terminal, reopened by an audited action (which
 * writes a fresh copy to the live file), then evicted again. Without this the
 * archive would hold both copies and readAgentRuns() would list the run twice,
 * because its live-wins dedupe only guards live-vs-archive collisions.
 */
function archiveEvictedRuns(evicted: unknown[]): void {
	const newestById = new Map<string, unknown>();
	const unidentified: unknown[] = [];
	for (const entry of [...evicted, ...readRunsArchiveEntries()]) {
		const id = rawRunId(entry);
		if (id === undefined) {
			unidentified.push(entry);
			continue;
		}
		const existing = newestById.get(id);
		if (existing === undefined || rawRunUpdatedAt(entry) > rawRunUpdatedAt(existing)) {
			newestById.set(id, entry);
		}
	}
	const merged = [...newestById.values(), ...unidentified]
		.sort((left, right) => rawRunUpdatedAt(right) - rawRunUpdatedAt(left))
		.slice(0, AGENT_RUNS_ARCHIVE_MAX);
	atomicWriteJson(AGENT_RUNS_ARCHIVE_FILE, { runs: merged.map(boundAgentRunEntry) });
}

/**
 * Persist a runs snapshot, evicting terminal overflow to the archive first.
 * Every write to AGENT_RUNS_FILE goes through here so the bound cannot be
 * bypassed by a new call site. Callers MUST hold the store lock.
 */
function writeRunsSnapshot(entries: unknown[]): void {
	const { kept, archived } = partitionRunsForRetention(
		normalizeRunEntries(entries.map(boundAgentRunEntry))
	);
	if (archived.length > 0) {
		archiveEvictedRuns(archived);
	}
	atomicWriteJson(AGENT_RUNS_FILE, { runs: kept });
}

/**
 * The live entries with `run` written over the one at `index`, or, for a run
 * that is not among them (-1), over its archived entry. It is written over the
 * RAW entry, so fields a newer version added survive. An archived entry that is
 * not strictly valid is left behind: every write validates the live file
 * strictly, so one bad field carried into it would fail them all.
 */
function withRunWritten(entries: unknown[], index: number, run: AgentRun): unknown[] {
	const over = (entry: unknown): unknown => ({ ...(isRecord(entry) ? entry : {}), ...run });
	if (index !== -1) return entries.map((entry, i) => (i === index ? over(entry) : entry));
	const archived = readRunsArchiveEntries().find((entry) => rawRunId(entry) === run.id);
	return [
		...entries,
		over(validateMemoized(validateAgentRunStrict, archived) ? archived : undefined),
	];
}

/** What {@link compactAgentRunLedger} found and did. */
export interface AgentRunLedgerCompaction {
	/** Entries rewritten within the bounds, across both files. */
	compacted: number;
	/** File sizes in bytes before and after (0 when a file is absent). */
	bytesBefore: { live: number; archive: number };
	bytesAfter: { live: number; archive: number };
}

/** Bound the live file's entries; returns how many were rewritten. */
function compactLiveRuns(): number {
	const live = readRawEntries(AGENT_RUNS_FILE, 'runs');
	const oversized = live.filter((entry) => boundAgentRunEntry(entry) !== entry).length;
	if (oversized > 0) writeRunsSnapshot(live);
	return oversized;
}

/** Bound the archive's entries; returns how many were rewritten. */
function compactArchivedRuns(): number {
	const archive = readRunsArchiveEntries();
	const bounded = archive.map(boundAgentRunEntry);
	const oversized = bounded.filter((entry, index) => entry !== archive[index]).length;
	if (oversized > 0) atomicWriteJson(AGENT_RUNS_ARCHIVE_FILE, { runs: bounded });
	return oversized;
}

function storeFileSize(filename: string): number {
	try {
		return fs.statSync(getStorePath(filename)).size;
	} catch {
		return 0;
	}
}

/**
 * Rewrite any ledger entry that is past the per-entry bounds (see
 * shared/agent-run/bounds.ts). Writes heal the live file on their own, but the
 * archive is rewritten only when a run is evicted, and both files are read
 * whole at every launch; this heals both at once. A ledger already within the
 * bounds is read and not written.
 */
export function compactAgentRunLedger(): AgentRunLedgerCompaction {
	const bytesBefore = {
		live: storeFileSize(AGENT_RUNS_FILE),
		archive: storeFileSize(AGENT_RUNS_ARCHIVE_FILE),
	};
	// One file per call: the live file's parsed runs must be unreachable before
	// the archive is read, or a ledger of two near-limit files holds both heaps
	// at once and the compaction meant to prevent the OOM causes it.
	const compacted = withStoreLock(() => compactLiveRuns() + compactArchivedRuns());
	return {
		compacted,
		bytesBefore,
		bytesAfter: {
			live: storeFileSize(AGENT_RUNS_FILE),
			archive: storeFileSize(AGENT_RUNS_ARCHIVE_FILE),
		},
	};
}

/**
 * Every run the store knows about: the live file plus the archive.
 *
 * Unlike readAgentRunEvents (which deliberately ignores its archive), runs ARE
 * merged back in, because this is what the runs dashboard lists - retention is
 * a write-cost optimization and must not silently shrink the user's history.
 * The write path reads the live file only, so the merge is never on a hot path.
 */
export function readAgentRuns(): AgentRun[] {
	const live = readLiveRuns();
	const archived = readArchivedRuns();
	if (archived.length === 0) return live;

	// The live file wins on id collision: an archived run that was later
	// reopened (failed -> running) has a fresher copy in the live file.
	const seen = new Set(live.map((run) => run.id));
	return [...live, ...archived.filter((run) => !seen.has(run.id))];
}

export function upsertAgentRun(
	run: AgentRun,
	options?: { rejectPianolaManaged?: boolean }
): AgentRun {
	const validated = assertAgentRun(run);
	return withStoreLock(() => {
		const snapshot = readSnapshotForWrite(AGENT_RUNS_FILE, 'runs', validateAgentRunStrict);
		const existingIndex = snapshot.validatedEntries.findIndex((entry) => entry.id === validated.id);
		if (options?.rejectPianolaManaged) {
			const existingLive =
				existingIndex === -1 ? undefined : snapshot.validatedEntries[existingIndex];
			const existingArchived =
				existingLive === undefined
					? readArchivedRuns().find((entry) => entry.id === validated.id)
					: undefined;
			if (
				isPianolaManagedRun(validated) ||
				isPianolaManagedRun(existingLive) ||
				hasUntrustedReviewedCommit(existingLive) ||
				isPianolaManagedRun(existingArchived) ||
				hasUntrustedReviewedCommit(existingArchived)
			) {
				throw new Error(
					'Pianola acceptance runs are written exclusively by the orchestrator; workers cannot record or overwrite acceptance verdicts.'
				);
			}
		}
		const nextRuns =
			existingIndex === -1
				? [...snapshot.entries, validated]
				: snapshot.entries.map((entry, index) =>
						index === existingIndex ? { ...(isRecord(entry) ? entry : {}), ...validated } : entry
					);
		writeRunsSnapshot(nextRuns);
		return validated;
	});
}

/**
 * Atomically read the latest persisted run under the store lock, apply `updater`
 * to it, validate, and write back. Prevents concurrent writers (e.g. validation
 * or independent review updating checks/findings while a merge runs) from being
 * overwritten by a stale pre-await snapshot.
 */
export function updateAgentRun(
	runId: string,
	updater: (current: AgentRun) => AgentRun
): AgentRun | undefined {
	return withStoreLock(() => {
		const snapshot = readSnapshotForWrite(AGENT_RUNS_FILE, 'runs', validateAgentRunStrict);
		const existingIndex = snapshot.validatedEntries.findIndex((entry) => entry.id === runId);
		if (existingIndex !== -1) {
			const current = snapshot.validatedEntries[existingIndex];
			const updated = assertAgentRun(updater(current));
			writeRunsSnapshot(withRunWritten(snapshot.entries, existingIndex, updated));
			return updated;
		}
		const archived = readArchivedRuns().find((entry) => entry.id === runId);
		if (!archived) return undefined;
		const updated = assertAgentRun(updater(archived));
		writeRunsSnapshot(withRunWritten(snapshot.entries, -1, updated));
		return updated;
	});
}

export function getAgentRun(runId: string): AgentRun | undefined {
	// The live file wins, as in readAgentRuns, and mostly has the run: the
	// archive is read only when it does not.
	const isWanted = (run: AgentRun): boolean => run.id === runId;
	return readLiveRuns().find(isWanted) ?? readArchivedRuns().find(isWanted);
}

const NON_TERMINAL_STATUSES: readonly AgentRunStatus[] = [
	'queued',
	'running',
	'waiting',
	'needs_review',
	'fixing',
];

export function findActiveRunBySession(sessionId: string): AgentRun | undefined {
	// Live file only: retention never evicts a non-terminal run, so an active
	// run is by definition not in the archive. Reading it here would be pure
	// waste on a lookup that runs whenever work is dispatched to an agent.
	return readLiveRuns().find(
		(run) => run.sessionId === sessionId && NON_TERMINAL_STATUSES.includes(run.status)
	);
}

export function listAgentRuns(options: ListAgentRunsOptions = {}): AgentRun[] {
	const campaign = options.campaignId
		? readCampaigns().find((entry) => entry.id === options.campaignId)
		: undefined;
	const campaignRunIds = new Set([
		...(campaign?.runIds ?? []),
		...(campaign?.tasks.flatMap((task) => (task.runId ? [task.runId] : [])) ?? []),
	]);
	const filteredRuns = readAgentRuns()
		.filter((run) => (options.status ? run.status === options.status : true))
		.filter((run) =>
			options.campaignId ? runMatchesCampaign(run, options.campaignId, campaignRunIds) : true
		)
		.sort(byUpdatedAtDescending);
	return applyWindow(filteredRuns, options.offset, options.limit);
}

export function appendAgentRunEvent(
	event: AgentRunEvent,
	options?: { rejectPianolaManaged?: boolean }
): AgentRunEvent {
	const validated = assertAgentRunEvent(event);
	ensureConfigDirectory();
	return withStoreLock(() => {
		const snapshot = readSnapshotForWrite(AGENT_RUNS_FILE, 'runs', validateAgentRunStrict);
		const existingIndex = snapshot.validatedEntries.findIndex(
			(entry) => entry.id === validated.runId
		);
		// An event on an archived run moves it back to the live file, as
		// updateAgentRun does; otherwise its new status would be lost.
		const existingRun =
			existingIndex === -1
				? readArchivedRuns().find((entry) => entry.id === validated.runId)
				: snapshot.validatedEntries[existingIndex];
		if (options?.rejectPianolaManaged) {
			if (
				isPianolaManagedRun({ id: validated.runId }) ||
				isPianolaManagedRun(existingRun) ||
				hasUntrustedReviewedCommit(existingRun)
			) {
				throw new Error(
					'Pianola acceptance runs are written exclusively by the orchestrator; workers cannot append events or change acceptance status.'
				);
			}
		}
		// Bound the events log before appending so the current file stays small.
		rotateEventLogIfNeeded();
		// Stamp a monotonic per-run sequence from the (post-rotation) current file.
		const log = readEventLog();
		let maxSeq = 0;
		for (const existing of log?.events ?? []) {
			if (existing.runId === validated.runId) maxSeq = Math.max(maxSeq, existing.seq ?? 0);
		}
		const stamped: AgentRunEvent = { ...validated, seq: maxSeq + 1 };
		// Capture upserts a run and then logs its event with the same timestamp and
		// status, so the rewrite below would change nothing. Skip it: it is a full
		// rewrite of the multi-MB runs file on the main thread. Never let a late
		// event replay overwrite a terminal `merged` run status.
		const nextStatus =
			existingRun?.status === 'merged' ? 'merged' : (stamped.status ?? existingRun?.status);
		const runUnchanged =
			existingRun !== undefined &&
			existingRun.updatedAt === stamped.timestamp &&
			nextStatus === existingRun.status;
		if (existingRun !== undefined && !runUnchanged) {
			const updated: AgentRun = {
				...existingRun,
				updatedAt: stamped.timestamp,
				...(nextStatus ? { status: nextStatus } : {}),
			};
			writeRunsSnapshot(withRunWritten(snapshot.entries, existingIndex, updated));
		}
		const line = `${JSON.stringify(stamped)}\n`;
		const eventsPath = getStorePath(AGENT_RUN_EVENTS_FILE);
		fs.appendFileSync(eventsPath, line, 'utf-8');
		recordEventLogAppend(eventsPath, log, line);
		return stamped;
	});
}

/**
 * The parsed current events log. `events` is in file order, validated but not
 * yet ordered or deduped; `lineCount` and `byteLength` feed rotation.
 */
interface EventLogSnapshot {
	signature: FileSignature;
	lineCount: number;
	byteLength: number;
	events: AgentRunEvent[];
}

/** Cached event logs by path, under the same stat-signature rule as the runs files. */
const eventLogCache = new Map<string, EventLogSnapshot>();

function countNewlines(content: string): number {
	let lineCount = 0;
	for (let index = 0; index < content.length; index += 1) {
		if (content.charCodeAt(index) === 10) lineCount += 1;
	}
	return lineCount;
}

/** The current events log, or undefined when there is none. */
function readEventLog(): EventLogSnapshot | undefined {
	const filePath = getStorePath(AGENT_RUN_EVENTS_FILE);
	let signature: FileSignature;
	try {
		signature = readFileSignature(filePath);
	} catch (error) {
		eventLogCache.delete(filePath);
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
	const cached = eventLogCache.get(filePath);
	if (cached && sameSignature(cached.signature, signature)) {
		return cached;
	}
	const content = fs.readFileSync(filePath, 'utf-8');
	const snapshot: EventLogSnapshot = {
		signature,
		lineCount: countNewlines(content),
		byteLength: Buffer.byteLength(content, 'utf-8'),
		events: validateAgentRunEvents(content.split(/\r?\n/)),
	};
	eventLogCache.set(filePath, snapshot);
	noteEventsSeen(snapshot.events);
	return snapshot;
}

/**
 * Fold this process's own append into the cached log instead of re-reading the
 * whole file. Only when `before` described the file right before the append
 * (undefined: there was none) and the file grew by exactly `line`; anything else
 * drops the cache so the next read parses the file.
 */
function recordEventLogAppend(
	filePath: string,
	before: EventLogSnapshot | undefined,
	line: string
): void {
	const lineBytes = Buffer.byteLength(line, 'utf-8');
	let signature: FileSignature;
	try {
		signature = readFileSignature(filePath);
	} catch {
		eventLogCache.delete(filePath);
		return;
	}
	if (
		eventLogCache.get(filePath) !== before ||
		(before && signature.ino !== before.signature.ino) ||
		signature.size !== (before?.signature.size ?? 0n) + BigInt(lineBytes)
	) {
		eventLogCache.delete(filePath);
		return;
	}
	// Re-validated from the written line so the entry is exactly what a re-read
	// of the file would produce.
	const events = [...(before?.events ?? []), ...validateAgentRunEvents([line])];
	eventLogCache.set(filePath, {
		signature,
		lineCount: (before?.lineCount ?? 0) + 1,
		byteLength: (before?.byteLength ?? 0) + lineBytes,
		events,
	});
	if (foreignWrites) foreignWrites.knownEvents = events;
}

export function readAgentRunEvents(runId?: string): AgentRunEvent[] {
	// Only the current file is read; rotated archives (AGENT_RUN_EVENTS_ARCHIVE_FILE)
	// exist purely to bound live-file growth and are intentionally not merged in.
	const log = readEventLog();
	if (!log) return [];

	// Order by monotonic seq first (stable per run), timestamp as tiebreaker for
	// legacy events written before seq stamping existed. Sorts a copy: the
	// cached list must keep file order.
	const ordered = [...log.events].sort((left, right) => {
		const seqDelta = (left.seq ?? 0) - (right.seq ?? 0);
		return seqDelta !== 0 ? seqDelta : left.timestamp - right.timestamp;
	});

	// Dedupe by event id, keeping the first (lowest-ordered) occurrence.
	const seen = new Set<string>();
	const deduped: AgentRunEvent[] = [];
	for (const event of ordered) {
		if (seen.has(event.id)) continue;
		seen.add(event.id);
		deduped.push(event);
	}

	return runId ? deduped.filter((event) => event.runId === runId) : deduped;
}

/**
 * Archive the current events JSONL and start a fresh one when it grows past the
 * line/byte bounds. Callers MUST hold the store lock (appendAgentRunEvent does).
 * Returns true when a rotation happened. Only the most recent archive is kept;
 * an older archive is overwritten.
 */
function rotateEventLogIfNeeded(): boolean {
	const log = readEventLog();
	if (!log) {
		return false;
	}
	if (log.lineCount < AGENT_RUN_EVENTS_MAX_LINES && log.byteLength < AGENT_RUN_EVENTS_MAX_BYTES) {
		return false;
	}

	const filePath = getStorePath(AGENT_RUN_EVENTS_FILE);
	const archivePath = getStorePath(AGENT_RUN_EVENTS_ARCHIVE_FILE);
	if (fs.existsSync(archivePath)) {
		fs.rmSync(archivePath);
	}
	fs.renameSync(filePath, archivePath);
	eventLogCache.delete(filePath);
	return true;
}

export function readPianolaCampaigns(): Campaign[] {
	return pianolaPlansToCampaigns(readJsonValue(PIANOLA_PLANS_FILE));
}

export function readCampaigns(): Campaign[] {
	const nativeCampaigns = readSnapshot(CAMPAIGNS_FILE, 'campaigns', validateNativeCampaign);
	const nativeIds = new Set(nativeCampaigns.map((campaign) => campaign.id));
	const pianolaCampaigns = readPianolaCampaigns().filter((campaign) => !nativeIds.has(campaign.id));
	return [...nativeCampaigns, ...pianolaCampaigns];
}

export function upsertCampaign(campaign: Campaign): Campaign {
	const validated = assertCampaign(campaign);
	return withStoreLock(() => {
		const snapshot = readSnapshotForWrite(
			CAMPAIGNS_FILE,
			'campaigns',
			validateNativeCampaignStrict
		);
		const existingIndex = snapshot.validatedEntries.findIndex((entry) => entry.id === validated.id);
		const nextCampaigns =
			existingIndex === -1
				? [...snapshot.entries, validated]
				: snapshot.entries.map((entry, index) =>
						index === existingIndex ? { ...(isRecord(entry) ? entry : {}), ...validated } : entry
					);
		atomicWriteJson(CAMPAIGNS_FILE, { campaigns: nextCampaigns });
		return validated;
	});
}

export function getCampaign(campaignId: string): Campaign | undefined {
	return readCampaigns().find((campaign) => campaign.id === campaignId);
}

export function listCampaigns(options: ListCampaignsOptions = {}): Campaign[] {
	const filteredCampaigns = readCampaigns()
		.filter((campaign) => (options.status ? campaign.status === options.status : true))
		.sort(byUpdatedAtDescending);
	return applyLimit(filteredCampaigns, options.limit);
}
