import * as fs from 'fs';
import * as path from 'path';
import {
	boundAgentRunEntry,
	PIANOLA_PLANS_FILE,
	pianolaPlansToCampaigns,
	validateAgentRun,
	validateAgentRunStrict,
	validateAgentRunEventStrict,
	validateAgentRunEvents,
	validateAgentRunFile,
	type AgentRun,
	type AgentRunEvent,
	type AgentRunStatus,
} from '../../shared/agent-run';
import {
	validateCampaign,
	validateCampaignStrict,
	validateCampaignFile,
	type Campaign,
	type CampaignStatus,
} from '../../shared/campaign';
import { TERMINAL_AGENT_RUN_STATUSES } from '../../shared/agent-run/lifecycle';
import { assertSerializedJsonIsSafe } from '../../shared/jsonUtils';
import { logger } from '../../main/utils/logger';
import { getConfigDirectory } from './storage';
import { withStoreLock } from './agent-run-lock';
import {
	appendRunsToHistory,
	findRunInHistory,
	importRunsIntoHistory,
	keepUnreadableRunsFile,
	moveEventLogToHistory,
	readEventsFromHistory,
	readRunsFromHistory,
	type AgentRunImport,
} from './agent-run-history';

const AGENT_RUNS_FILE = 'maestro-agent-runs.json';
const AGENT_RUNS_ARCHIVE_FILE = 'maestro-agent-runs.1.json';
const AGENT_RUN_EVENTS_FILE = 'maestro-agent-run-events.jsonl';
const CAMPAIGNS_FILE = 'maestro-campaigns.json';
const LOG_CONTEXT = '[AgentRunStore]';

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
const AGENT_RUNS_MAX_TERMINAL = 2000;
// How far past the cap the live file may grow before it is trimmed back to it.
// Every eviction re-reads and rewrites the whole archive, so evicting one run
// at a time made a full store pay for that on each run that finished.
const AGENT_RUNS_EVICTION_SLACK = 200;
// The archive is bounded too, or it would simply become the unbounded file we
// just fixed. Runs past it move to the append-only history
// (agent-run-history.ts), which has no bound: retention moves a run, and never
// deletes one.
const AGENT_RUNS_ARCHIVE_MAX = 2000;

// Rotation bounds for the events JSONL. When either threshold is exceeded the
// current log moves to the history under a name of its own and a fresh file is
// started. readAgentRunEvents only reads the current file;
// readAgentRunEventHistory reads the rotated ones too.
const AGENT_RUN_EVENTS_MAX_LINES = 5000;
const AGENT_RUN_EVENTS_MAX_BYTES = 5 * 1024 * 1024;

export type { AgentRun, AgentRunEvent, AgentRunStatus } from '../../shared/agent-run';
export type { Campaign, CampaignStatus } from '../../shared/campaign';

export interface ListAgentRunsOptions {
	status?: AgentRunStatus;
	campaignId?: string;
	limit?: number;
	offset?: number;
	/** Also list the runs in the history. Scans files that only grow: on request only. */
	includeHistory?: boolean;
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

function atomicWriteJson(filename: string, value: unknown): void {
	ensureConfigDirectory();
	const filePath = getStorePath(filename);
	const content = `${JSON.stringify(value, null, '\t')}\n`;
	// Guards against writing the literal "undefined" over a good file. Skips the
	// full round-trip parse on large payloads, where it cost more than the write
	// itself - see assertSerializedJsonIsSafe.
	assertSerializedJsonIsSafe(content, filePath);
	const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tempPath, content, 'utf-8');
	fs.renameSync(tempPath, filePath);
}

function readJsonValue(filename: string): unknown | undefined {
	try {
		const content = fs.readFileSync(getStorePath(filename), 'utf-8');
		return JSON.parse(content) as unknown;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
}
function readJsonValueForWrite(filename: string): unknown | undefined {
	try {
		const content = fs.readFileSync(getStorePath(filename), 'utf-8');
		return JSON.parse(content) as unknown;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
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
		const validated = validateEntry(entry);
		if (!validated) {
			throw new Error(`Invalid ${wrappedKey} entry`);
		}
		return validated;
	});

	return { entries: rawEntries, validatedEntries };
}

function readSnapshot<T>(
	filename: string,
	readWrapped: (raw: unknown) => T[],
	validateEntry: (raw: unknown) => T | null
): T[] {
	const parsed = readJsonValue(filename);
	if (parsed === undefined) {
		return [];
	}
	if (Array.isArray(parsed)) {
		return parsed.flatMap((entry) => {
			const validated = validateEntry(entry);
			return validated ? [validated] : [];
		});
	}
	return readWrapped(parsed);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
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
	return readRawRunsEntries(AGENT_RUNS_ARCHIVE_FILE);
}

/** Raw entries of a runs file, or [] when it is absent or not JSON. */
function readRawRunsEntries(filename: string): unknown[] {
	const parsed = readJsonValue(filename);
	if (parsed === undefined) return [];
	if (Array.isArray(parsed)) return parsed;
	return isRecord(parsed) && Array.isArray(parsed.runs) ? parsed.runs : [];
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
 * Runs past the cap go to the history BEFORE the archive is written without
 * them. If that fails they stay in the archive, over its cap, and the next
 * eviction tries again.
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
	const existing = readRunsArchiveEntries();
	const archivePath = getStorePath(AGENT_RUNS_ARCHIVE_FILE);
	// A file with nothing readable in it is damaged, not empty.
	if (existing.length === 0 && fs.existsSync(archivePath)) keepUnreadableRunsFile(archivePath);
	for (const entry of [...evicted, ...existing]) {
		const id = rawRunId(entry);
		if (id === undefined) {
			unidentified.push(entry);
			continue;
		}
		const newest = newestById.get(id);
		if (newest === undefined || rawRunUpdatedAt(entry) > rawRunUpdatedAt(newest)) {
			newestById.set(id, entry);
		}
	}
	const merged = [...newestById.values(), ...unidentified].sort(
		(left, right) => rawRunUpdatedAt(right) - rawRunUpdatedAt(left)
	);
	const overflow = merged.slice(AGENT_RUNS_ARCHIVE_MAX);
	const mayTrim =
		overflow.length === 0 || moveToHistory('runs', () => appendRunsToHistory(overflow));
	const retained = mayTrim ? merged.slice(0, AGENT_RUNS_ARCHIVE_MAX) : merged;
	atomicWriteJson(AGENT_RUNS_ARCHIVE_FILE, { runs: retained.map(boundAgentRunEntry) });
}

/**
 * Run a move into the history. False when it failed: the caller then keeps what
 * it has, past its bound, because a file that is too big beats a lost record.
 */
function moveToHistory(what: string, move: () => void): boolean {
	try {
		move();
		return true;
	} catch (error) {
		logger.error(`Could not move ${what} to the history, kept in place`, LOG_CONTEXT, {
			error: String(error),
		});
		return false;
	}
}

/**
 * Persist a runs snapshot, evicting terminal overflow to the archive first.
 * Every write to AGENT_RUNS_FILE goes through here so the bound cannot be
 * bypassed by a new call site. Callers MUST hold the store lock.
 */
function writeRunsSnapshot(entries: unknown[]): void {
	const { kept, archived } = partitionRunsForRetention(entries.map(boundAgentRunEntry));
	if (archived.length > 0) {
		archiveEvictedRuns(archived);
	}
	atomicWriteJson(AGENT_RUNS_FILE, { runs: kept });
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
	const live = readRawRunsEntries(AGENT_RUNS_FILE);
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
	const live = readSnapshot(
		AGENT_RUNS_FILE,
		(raw) => validateAgentRunFile(raw).runs,
		validateAgentRun
	);
	const archived = readSnapshot(
		AGENT_RUNS_ARCHIVE_FILE,
		(raw) => validateAgentRunFile(raw).runs,
		validateAgentRun
	);
	if (archived.length === 0) return live;

	// The live file wins on id collision: an archived run that was later
	// reopened (failed -> running) has a fresher copy in the live file.
	const seen = new Set(live.map((run) => run.id));
	return [...live, ...archived.filter((run) => !seen.has(run.id))];
}

export function writeAgentRuns(runs: AgentRun[]): void {
	const validated = runs.map(assertAgentRun);
	withStoreLock(() => writeRunsSnapshot(validated));
}

export function upsertAgentRun(run: AgentRun): AgentRun {
	const validated = assertAgentRun(run);
	return withStoreLock(() => {
		const snapshot = readSnapshotForWrite(AGENT_RUNS_FILE, 'runs', validateAgentRunStrict);
		const existingIndex = snapshot.validatedEntries.findIndex((entry) => entry.id === validated.id);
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

/** A run in the live file or the archive. Never scans the history. */
export function getRecentAgentRun(runId: string): AgentRun | undefined {
	return readAgentRuns().find((run) => run.id === runId);
}

export function getAgentRun(runId: string): AgentRun | undefined {
	// The history last: it is scanned, so only a run the recent files lack pays.
	return getRecentAgentRun(runId) ?? validateAgentRun(findRunInHistory(runId)) ?? undefined;
}

/** Copy the runs of a JSONL file, one per line, into the history. */
export function importAgentRuns(filePath: string): AgentRunImport {
	return importRunsIntoHistory(filePath, readAgentRuns());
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
	return readSnapshot(
		AGENT_RUNS_FILE,
		(raw) => validateAgentRunFile(raw).runs,
		validateAgentRun
	).find((run) => run.sessionId === sessionId && NON_TERMINAL_STATUSES.includes(run.status));
}

export function listAgentRuns(options: ListAgentRunsOptions = {}): AgentRun[] {
	const campaign = options.campaignId
		? readCampaigns().find((entry) => entry.id === options.campaignId)
		: undefined;
	const campaignRunIds = new Set([
		...(campaign?.runIds ?? []),
		...(campaign?.tasks.flatMap((task) => (task.runId ? [task.runId] : [])) ?? []),
	]);
	const matches = (run: AgentRun): boolean =>
		(!options.status || run.status === options.status) &&
		(!options.campaignId || runMatchesCampaign(run, options.campaignId, campaignRunIds));
	const recent = readAgentRuns();
	const filteredRuns = recent.filter(matches);
	if (options.includeHistory) {
		const older = readRunsFromHistory({
			matches,
			exclude: new Set(recent.map((run) => run.id)),
			limit: (options.offset ?? 0) + (options.limit ?? Infinity),
		});
		for (const run of older) filteredRuns.push(run);
	}
	return applyWindow(filteredRuns.sort(byUpdatedAtDescending), options.offset, options.limit);
}

export function appendAgentRunEvent(event: AgentRunEvent): AgentRunEvent {
	const validated = assertAgentRunEvent(event);
	ensureConfigDirectory();
	return withStoreLock(() => {
		// Bound the events log before appending so the current file stays small.
		rotateEventLogIfNeeded();
		// Stamp a monotonic per-run sequence from the (post-rotation) current file.
		const nextSeq =
			readAgentRunEvents(validated.runId).reduce(
				(max, existing) => Math.max(max, existing.seq ?? 0),
				0
			) + 1;
		const stamped: AgentRunEvent = { ...validated, seq: nextSeq };
		// Live file only, so an event for an already-archived run does not drag
		// the archive back into the write path. Archived runs are terminal by
		// construction, and a terminal run can only change through an audited
		// action, which goes via upsertAgentRun - so the only thing lost here is
		// an updatedAt bump on a run that is already finished. The event itself
		// is still appended to the log below either way.
		const snapshot = readSnapshotForWrite(AGENT_RUNS_FILE, 'runs', validateAgentRunStrict);
		const existingIndex = snapshot.validatedEntries.findIndex(
			(entry) => entry.id === stamped.runId
		);
		if (existingIndex !== -1) {
			const existingRun = snapshot.validatedEntries[existingIndex];
			const nextRuns = snapshot.entries.map((entry, index) =>
				index === existingIndex
					? {
							...(isRecord(entry) ? entry : {}),
							...existingRun,
							updatedAt: stamped.timestamp,
							...(stamped.status ? { status: stamped.status } : {}),
						}
					: entry
			);
			writeRunsSnapshot(nextRuns);
		}
		fs.appendFileSync(getStorePath(AGENT_RUN_EVENTS_FILE), `${JSON.stringify(stamped)}\n`, 'utf-8');
		return stamped;
	});
}

export function readAgentRunEvents(runId?: string): AgentRunEvent[] {
	// Only the current file is read, because every append reads it too. The
	// rotated logs are in readAgentRunEventHistory.
	let lines: string[];
	try {
		lines = fs.readFileSync(getStorePath(AGENT_RUN_EVENTS_FILE), 'utf-8').split(/\r?\n/);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return [];
		}
		throw error;
	}

	// Order by monotonic seq first (stable per run), timestamp as tiebreaker for
	// legacy events written before seq stamping existed.
	const ordered = validateAgentRunEvents(lines).sort((left, right) => {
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
 * Every event of a run, the rotated logs included, oldest first. Scans the
 * history, so it is for showing one run on request.
 */
export function readAgentRunEventHistory(runId: string): AgentRunEvent[] {
	// The current log first: a rotation in between then repeats events, which the
	// dedupe drops, and never hides them.
	const current = readAgentRunEvents(runId);
	const byId = new Map<string, AgentRunEvent>();
	for (const event of [...readEventsFromHistory(runId), ...current]) {
		if (!byId.has(event.id)) byId.set(event.id, event);
	}
	// Not by seq: it starts again at 1 in each log.
	return [...byId.values()].sort((left, right) => left.timestamp - right.timestamp);
}

/**
 * Move the current events JSONL to the history and start a fresh one when it
 * grows past the line/byte bounds. Callers MUST hold the store lock
 * (appendAgentRunEvent does). Returns true when a rotation happened. When the
 * move fails, the log stays in use and grows, so no event is lost.
 */
export function rotateEventLogIfNeeded(): boolean {
	const filePath = getStorePath(AGENT_RUN_EVENTS_FILE);
	let content: string;
	try {
		content = fs.readFileSync(filePath, 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return false;
		}
		throw error;
	}

	const byteLength = Buffer.byteLength(content, 'utf-8');
	let lineCount = 0;
	for (let index = 0; index < content.length; index += 1) {
		if (content.charCodeAt(index) === 10) lineCount += 1;
	}
	if (lineCount < AGENT_RUN_EVENTS_MAX_LINES && byteLength < AGENT_RUN_EVENTS_MAX_BYTES) {
		return false;
	}

	return moveToHistory('events', () => moveEventLogToHistory(filePath));
}

export function readPianolaCampaigns(): Campaign[] {
	return pianolaPlansToCampaigns(readJsonValue(PIANOLA_PLANS_FILE));
}

export function readCampaigns(): Campaign[] {
	const nativeCampaigns = readSnapshot(
		CAMPAIGNS_FILE,
		(raw) =>
			validateCampaignFile(raw).campaigns.filter((campaign) => !campaign.id.startsWith('pianola:')),
		validateNativeCampaign
	);
	const nativeIds = new Set(nativeCampaigns.map((campaign) => campaign.id));
	const pianolaCampaigns = readPianolaCampaigns().filter((campaign) => !nativeIds.has(campaign.id));
	return [...nativeCampaigns, ...pianolaCampaigns];
}

export function writeCampaigns(campaigns: Campaign[]): void {
	const validated = campaigns.map(assertCampaign);
	withStoreLock(() => atomicWriteJson(CAMPAIGNS_FILE, { campaigns: validated }));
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
