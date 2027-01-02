/**
 * Shared history utilities for per-session storage
 *
 * This module provides common constants and types used by both the main process
 * (HistoryManager) and CLI (storage.ts) for per-session history storage.
 *
 * STORAGE FORMAT: per-session JSONL (`<sessionId>.jsonl`), one entry per line,
 * in append order (oldest first). The legacy format was a single JSON object
 * with an `entries` array, newest-first; `parseHistoryFileData` still reads it
 * so old files keep working until they are migrated on first touch.
 *
 * JSONL is not a cosmetic change. The old envelope closed with `]}`, so every
 * new entry meant re-serializing the WHOLE file - 56 MB per entry at a 50,000
 * cap, which is how a heartbeat-heavy agent produced gigabytes of writes a day.
 * Worse, a torn write destroyed the entire file, and the recovery paths then
 * silently discarded thousands of accumulated entries. With JSONL an append is
 * ~1 KB, and a torn write costs exactly ONE line, which the reader skips.
 */

import type { HistoryEntry, HistoryEntryType } from './types';
import { stripJsonBom } from './jsonUtils';
import { truncateAtWordBoundary } from './formatters';
import { escapeRegExp } from './stringUtils';

/**
 * Every history entry type, in the order filter UIs display them.
 *
 * This is the ONE list. Filter toggles, persistence validators, IPC payload
 * guards, and the CLI's `--filter` validation all iterate it rather than
 * re-declaring `['USER', 'AUTO', ...]` locally, so adding a member can't leave
 * a surface silently dropping entries it doesn't recognize.
 */
export const ALL_HISTORY_ENTRY_TYPES: readonly HistoryEntryType[] = [
	'USER',
	'AGENT',
	'RELAY',
	'AUTO',
	'CUE',
] as const;

/** Type guard: is `value` a known history entry type? */
export function isHistoryEntryType(value: unknown): value is HistoryEntryType {
	return typeof value === 'string' && ALL_HISTORY_ENTRY_TYPES.includes(value as HistoryEntryType);
}

/**
 * The entry types a history view should offer as filters. `CUE` only exists as
 * a concept when the Cue Encore Feature is on, and `RELAY` when the Relay plugin
 * is installed or has left entries behind, so each is dropped otherwise.
 */
export function visibleHistoryEntryTypes(available: {
	cue: boolean;
	relay: boolean;
}): HistoryEntryType[] {
	return ALL_HISTORY_ENTRY_TYPES.filter(
		(t) => (t !== 'CUE' || available.cue) && (t !== 'RELAY' || available.relay)
	);
}

/**
 * Resolve an entry's effective type, re-mapping legacy cross-agent consults.
 *
 * Consults (cross-agent `@mention` proxied messages) were originally written
 * with `type: 'AUTO'` because no better member existed, which made them render
 * as Auto Run tasks and inflated every Auto Run count. They are now written as
 * `AGENT`; this coerces the entries already on disk so no history file has to be
 * rewritten.
 *
 * `sourceAgentName` is the discriminator: only writers of `AGENT` entries set
 * it (`recordConsultHistory`, and `maestro-cli send` run by another agent), so
 * an `AUTO` entry carrying one is unambiguously a legacy consult. Applied at every
 * read chokepoint - `HistoryManager.getEntries` (app), `readSessionHistory` (CLI),
 * and `readHistory` (maestro-lib) - so every consumer sees the corrected type.
 */
export function normalizeHistoryEntryType(entry: HistoryEntry): HistoryEntryType {
	if (entry.type === 'AUTO' && entry.sourceAgentName) return 'AGENT';
	return entry.type;
}

/**
 * Apply {@link normalizeHistoryEntryType} across a freshly-read entry list.
 * Returns the SAME array when nothing needed re-mapping so the common path
 * allocates nothing.
 */
export function normalizeHistoryEntries(entries: HistoryEntry[]): HistoryEntry[] {
	let changed = false;
	const next = entries.map((entry) => {
		const type = normalizeHistoryEntryType(entry);
		if (type === entry.type) return entry;
		changed = true;
		return { ...entry, type };
	});
	return changed ? next : entries;
}

/**
 * Current history file format version. Increment when making breaking changes
 * to HistoryFileData structure.
 */
export const HISTORY_VERSION = 1;

/**
 * Default maximum number of history entries stored per session.
 * Used as fallback when maxLogBuffer setting is not available.
 * The actual limit is controlled by the maxLogBuffer user setting.
 *
 * This is also the `maxLogBuffer` default itself: the renderer store and the
 * settings metadata both read it, so the value a fresh install shows in
 * Settings is the value every writer falls back to.
 */
export const MAX_ENTRIES_PER_SESSION = 10000;

/**
 * Most characters of a history summary a list row will lay out. The row clamps
 * to three lines, so this is far more than it can show.
 *
 * The cap exists because a summary is not always short: a failed PR push once
 * wrote its whole 4.4 MB pre-push log into `summary`, and a list row that
 * reached it (a Director's Notes search moved it into view) froze the renderer
 * laying out 72,000 lines behind a three-line clamp.
 */
export const MAX_HISTORY_SUMMARY_PREVIEW_CHARS = 1000;

/**
 * The part of a summary a list row renders. Returns the input unchanged when it
 * fits, so the common case allocates nothing.
 */
export function historySummaryPreview(summary: string): string {
	if (summary.length <= MAX_HISTORY_SUMMARY_PREVIEW_CHARS) return summary;
	return `${summary.slice(0, MAX_HISTORY_SUMMARY_PREVIEW_CHARS)}…`;
}

/**
 * The predicate every history search runs: the History panel, Director's Notes
 * (in the main process, over the whole lookback window, not one loaded page),
 * and `maestro-cli director-notes history --search`.
 *
 * It matches every field a row SHOWS or a user would type from one: the tab name
 * (`sessionName`) is the bold pill on every row, so leaving it out made a search
 * for words in that pill come back empty. Case-insensitive substring match.
 *
 * Returns null for a blank query, meaning "no search", so callers skip the scan
 * outright. The regex is compiled once per search, not once per entry, and
 * `test()` with the `i` flag never allocates a lowercased copy of a 250 KB
 * `fullResponse`.
 */
export function createHistorySearchMatcher(
	query: string | null | undefined
): ((entry: HistoryEntry & { agentName?: string }) => boolean) | null {
	const trimmed = query?.trim();
	if (!trimmed) return null;
	const pattern = new RegExp(escapeRegExp(trimmed), 'i');
	return (entry) =>
		[
			entry.summary,
			entry.fullResponse,
			entry.sessionName,
			entry.agentName,
			entry.agentSessionId,
			entry.hostname,
			// Both halves of the sender pill: the pill draws the display name, the
			// filter and the CLI speak the username.
			entry.userName,
			entry.userDisplayName,
			// The trigger name is the whole label on a collapsed Cue row.
			entry.cueTriggerName,
		].some((field) => typeof field === 'string' && pattern.test(field));
}

/** Longest one-line summary a producer should write from free-form text. */
export const MAX_HISTORY_SUMMARY_LINE_CHARS = 200;

/**
 * Reduce free-form text (an error, a command's output) to the one line a
 * history `summary` should carry. Keep the full text in `fullResponse`.
 */
export function historySummaryLine(
	text: string,
	maxLength: number = MAX_HISTORY_SUMMARY_LINE_CHARS
): string {
	const firstLine = text.trimStart().split('\n', 1)[0].trimEnd();
	return truncateAtWordBoundary(firstLine, maxLength);
}

/**
 * Most characters a stored `summary` may hold. Real summaries run to a few
 * thousand; anything past this is a producer dumping a log into a one-line field.
 */
export const MAX_HISTORY_SUMMARY_STORED_CHARS = 10_000;

/** Most characters a stored `fullResponse` may hold (real ones top out near 25 KB). */
export const MAX_HISTORY_FULL_RESPONSE_STORED_CHARS = 250_000;

/** Room kept under the cap for the truncation notice, so a clamped value is itself within the cap. */
const TRUNCATION_NOTICE_RESERVE = 48;

function clampStoredText(text: string, max: number): string {
	// Within the cap (a value clamped before included): leave it alone, so a
	// second clamp never rewrites the first one's removed-character count.
	if (text.length <= max) return text;
	let end = max - TRUNCATION_NOTICE_RESERVE;
	// Do not cut a surrogate pair in half.
	const code = text.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	return `${text.slice(0, end)}\n[truncated ${text.length - end} characters]`;
}

/**
 * The entry as it may be stored. Returns the SAME object when nothing is over
 * a cap, so the common case allocates nothing.
 *
 * Every write funnels through {@link serializeHistoryEntryLine}, so this is the
 * one guard that covers the app, the CLI, and a rotation rewriting old lines
 * (which also heals an oversized entry already on disk the next time its file
 * is rotated). A failed PR push once put its 4.7 MB pre-push log in both fields
 * and froze the History list for minutes.
 */
export function clampHistoryEntry(entry: HistoryEntry): HistoryEntry {
	const summaryOver =
		typeof entry.summary === 'string' && entry.summary.length > MAX_HISTORY_SUMMARY_STORED_CHARS;
	const responseOver =
		typeof entry.fullResponse === 'string' &&
		entry.fullResponse.length > MAX_HISTORY_FULL_RESPONSE_STORED_CHARS;
	if (!summaryOver && !responseOver) return entry;
	return {
		...entry,
		...(summaryOver
			? { summary: clampStoredText(entry.summary, MAX_HISTORY_SUMMARY_STORED_CHARS) }
			: {}),
		...(responseOver
			? {
					fullResponse: clampStoredText(
						entry.fullResponse as string,
						MAX_HISTORY_FULL_RESPONSE_STORED_CHARS
					),
				}
			: {}),
	};
}

/**
 * Session ID used for history entries that don't have an associated session.
 * These entries are stored in a special "_orphaned.json" file.
 */
export const ORPHANED_SESSION_ID = '_orphaned';

/**
 * Resolve the per-session entry cap from a raw `maxLogBuffer` setting value.
 *
 * Every writer (main process, Cue, CLI) MUST run the setting through this so a
 * single writer can't quietly trim a file the others are allowed to grow: the
 * trim is destructive, so the smallest cap in play wins on disk. A busy Auto
 * Run agent hit exactly this - its Cue writes used the built-in fallback (then
 * 5,000) and truncated a history the user had raised to 25,000, leaving only
 * the last few days visible.
 *
 * @param value - Raw setting value (may be undefined, a string, or garbage)
 * @returns A positive integer cap, or MAX_ENTRIES_PER_SESSION when unusable
 */
export function resolveHistoryEntryLimit(value: unknown): number {
	const parsed = typeof value === 'string' ? Number(value) : value;
	if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed < 1) {
		return MAX_ENTRIES_PER_SESSION;
	}
	return Math.floor(parsed);
}

/**
 * Single bucket of the activity graph: counts of each entry type within the
 * bucket's time slice. This is the freshly-computed shape - `agent` is
 * always populated by every producer (director-notes handlers, the history
 * bucket cache, which discards pre-agent-series cache entries via
 * HISTORY_BUCKET_CACHE_VERSION). The renderer's read-side type
 * (`PrecomputedGraphBucket` in ActivityGraph.tsx) relaxes `agent` to
 * optional to defend against older cached data - do not weaken this
 * canonical shape to match that; extend it instead, the way
 * PrecomputedGraphBucket does.
 */
export interface GraphBucket {
	auto: number;
	user: number;
	cue: number;
	agent: number;
}

/**
 * Per-session history file format
 */
export interface HistoryFileData {
	version: number;
	sessionId: string;
	projectPath: string;
	entries: HistoryEntry[];
}

/**
 * Migration marker file format
 */
export interface MigrationMarker {
	migratedAt: number;
	version: number;
	legacyEntryCount: number;
	sessionsMigrated: number;
}

/**
 * Pagination options for history queries
 */
export interface PaginationOptions {
	/** Number of entries to return (default: 100) */
	limit?: number;
	/** Number of entries to skip (default: 0) */
	offset?: number;
}

/**
 * Paginated result wrapper
 */
export interface PaginatedResult<T> {
	entries: T[];
	total: number;
	limit: number;
	offset: number;
	hasMore: boolean;
}

/**
 * Default pagination values.
 * @internal Used internally by paginateEntries; consumers should pass
 * their own PaginationOptions if different values are needed.
 */
const DEFAULT_PAGINATION: Required<PaginationOptions> = {
	limit: 100,
	offset: 0,
};

/**
 * Sanitize a session ID for safe filesystem usage.
 * Replaces any characters that are not alphanumeric, underscore, or hyphen with underscore.
 * @param sessionId - The raw session ID to sanitize
 * @returns A filesystem-safe session ID
 */
export function sanitizeSessionId(sessionId: string): string {
	return sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Apply pagination to an array of entries.
 * @param entries - The full array of entries to paginate
 * @param options - Optional pagination parameters (limit, offset)
 * @returns A PaginatedResult containing the sliced entries and metadata
 */
export function paginateEntries<T>(entries: T[], options?: PaginationOptions): PaginatedResult<T> {
	const limit = options?.limit ?? DEFAULT_PAGINATION.limit;
	const offset = options?.offset ?? DEFAULT_PAGINATION.offset;

	const paginatedEntries = entries.slice(offset, offset + limit);

	return {
		entries: paginatedEntries,
		total: entries.length,
		limit,
		offset,
		hasMore: offset + limit < entries.length,
	};
}

/**
 * Sort entries by timestamp (most recent first).
 * Returns a new array, does not mutate the original.
 * @param entries - The entries to sort
 * @returns A new array with entries sorted by descending timestamp
 */
export function sortEntriesByTimestamp(entries: HistoryEntry[]): HistoryEntry[] {
	return [...entries].sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * Append `incoming` to `base`, skipping ids already present, and sort newest-first: how History
 * from another source (another host's shared file, Cue runs) joins an agent's own entries.
 */
export function mergeEntriesById(base: HistoryEntry[], incoming: HistoryEntry[]): HistoryEntry[] {
	if (incoming.length === 0) return base;
	const seenIds = new Set(base.map((entry) => entry.id));
	const merged = [...base];
	for (const entry of incoming) {
		if (seenIds.has(entry.id)) continue;
		seenIds.add(entry.id);
		merged.push(entry);
	}
	return sortEntriesByTimestamp(merged);
}

/**
 * The entries of `incoming` that `existing` has no id of, each once and oldest first: the lines to
 * append to an agent's own file when History comes home from another host.
 */
export function missingHistoryEntries(
	existing: ReadonlyArray<Pick<HistoryEntry, 'id'>>,
	incoming: readonly HistoryEntry[]
): HistoryEntry[] {
	const known = new Set(existing.map((entry) => entry.id));
	const missing = incoming.filter((entry) => {
		if (known.has(entry.id)) return false;
		known.add(entry.id);
		return true;
	});
	return missing.sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * A hosted agent's History before this machine's Cue runs join it: what its host serves, and what
 * this machine recorded for the local records that point at it, from before the move and since. An
 * entry the host recorded wins over a copy here (a kept host copy); one that is here and also in
 * the project's shared History is taken from here, where Validate edits it. A local entry takes the
 * host agent's id, so the panel opens its conversation on the host, where the tab now is. A Cue row
 * keeps the local id its runs are stored under.
 */
export function withLocalHistoryOfHosted(
	hostEntries: HistoryEntry[],
	localEntries: readonly HistoryEntry[],
	hostAgentId: string
): HistoryEntry[] {
	if (localEntries.length === 0) return hostEntries;
	const own = hostEntries.filter((entry) => entry.sessionId === hostAgentId);
	const shared = hostEntries.filter((entry) => entry.sessionId !== hostAgentId);
	const local = localEntries.map((entry) =>
		entry.type === 'CUE' ? entry : { ...entry, sessionId: hostAgentId }
	);
	return mergeEntriesById(mergeEntriesById(own, local), shared);
}

/** The host key of an entry with no `hostname` (one written on this machine). */
export const LOCAL_HOST_AGG_KEY = '__local__';

/**
 * Entries as this machine reads them: one stamped with this machine's own `hostname` (a hosted
 * agent's turn sent from here, which its host records with the sender's name) reads as written
 * here, with no `hostname`, as a local or SSH agent's own entry does. An entry another machine
 * sent keeps its name, as a shared History entry does. Same array back when nothing changed.
 */
export function withOwnHostAsLocal<T extends Pick<HistoryEntry, 'hostname'>>(
	entries: T[],
	ownHostname: string | undefined
): T[] {
	if (!ownHostname || !entries.some((entry) => entry.hostname === ownHostname)) return entries;
	return entries.map((entry) => {
		if (entry.hostname !== ownHostname) return entry;
		const { hostname: _own, ...rest } = entry;
		return rest as T;
	});
}

/** The oldest timestamp a lookback of `lookbackHours` keeps, or 0 for no lookback. */
export function historyLookbackCutoff(
	lookbackHours: number | null | undefined,
	now: number = Date.now()
): number {
	return lookbackHours !== null && lookbackHours !== undefined && lookbackHours > 0
		? now - lookbackHours * 60 * 60 * 1000
		: 0;
}

/** What a History list is narrowed to before it is paged. */
export interface HistoryListFilter {
	/** Keep entries at or after this time. 0 or absent: no lookback. */
	cutoffTime?: number;
	/** Keep these types only. Absent: every type; empty: none. */
	types?: readonly HistoryEntryType[] | null;
	/** Keep one host: an entry's `hostname`, or `LOCAL_HOST_AGG_KEY` for entries without one. */
	hostKey?: string | null;
}

/**
 * The entries a History list shows, before paging. Run before `paginateEntries()` so a page holds
 * the newest N entries OF THE FILTER, never the newest N entries with the filter applied after.
 */
export function filterHistoryEntries<
	T extends Pick<HistoryEntry, 'timestamp' | 'type' | 'hostname'>,
>(entries: T[], filter: HistoryListFilter): T[] {
	const cutoff = filter.cutoffTime ?? 0;
	const types = filter.types ? new Set(filter.types) : null;
	const hostKey = filter.hostKey;
	if (cutoff <= 0 && !types && !hostKey) return entries;
	return entries.filter(
		(entry) =>
			(cutoff <= 0 || entry.timestamp >= cutoff) &&
			(!types || types.has(entry.type)) &&
			(!hostKey || (entry.hostname ?? LOCAL_HOST_AGG_KEY) === hostKey)
	);
}

/**
 * Where an entry at or before `timestamp` sits in a newest-first list: the offset a History list
 * jumps to for a bar of its activity graph. The last offset when every entry is newer; 0 when
 * there are none.
 */
export function historyOffsetForTimestamp(entries: HistoryEntry[], timestamp: number): number {
	if (entries.length === 0) return 0;
	const sorted = sortEntriesByTimestamp(entries);
	const index = sorted.findIndex((entry) => entry.timestamp <= timestamp);
	return index >= 0 ? index : sorted.length - 1;
}

// ─── JSONL storage format ───────────────────────────────────────────────────

/** Extension for the current (append-only) per-session history format. */
export const HISTORY_JSONL_EXT = '.jsonl';

/** Extension for the legacy single-object-per-session format. */
export const HISTORY_LEGACY_JSON_EXT = '.json';

/**
 * Serialize one entry as a single JSONL line (trailing newline included).
 *
 * Newlines inside string values are escaped by `JSON.stringify`, so one entry
 * is always exactly one physical line. That invariant is what lets the reader
 * recover from a torn write by dropping a single line.
 */
export function serializeHistoryEntryLine(entry: HistoryEntry): string {
	return `${JSON.stringify(clampHistoryEntry(entry))}\n`;
}

/** Result of parsing a JSONL history file. */
export interface ParsedHistoryJsonl {
	/** Entries in file order (oldest first). */
	entries: HistoryEntry[];
	/**
	 * Count of lines that were non-empty but unparseable. Expected to be 0 or 1
	 * (a torn final line from an interrupted append). A larger number means real
	 * corruption and is worth reporting.
	 */
	malformedLines: number;
}

/**
 * Parse a JSONL history file, skipping unparseable lines rather than failing
 * the whole read.
 *
 * This is the core durability property of the format: under the old
 * single-object format, one bad byte made `JSON.parse` throw and the caller
 * discarded EVERY entry in the file. Here a bad line costs one entry.
 */
export function parseHistoryJsonl(raw: string): ParsedHistoryJsonl {
	const entries: HistoryEntry[] = [];
	let malformedLines = 0;

	for (const line of raw.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as HistoryEntry;
			// A line that parses but isn't an entry-shaped object is corruption
			// too - counting it keeps the malformed tally honest.
			if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
				entries.push(parsed);
			} else {
				malformedLines++;
			}
		} catch {
			malformedLines++;
		}
	}

	return { entries, malformedLines };
}

/**
 * Keep only the newest `limit` entries from a file-order (oldest-first) array.
 * Used by rotation; returns the input untouched when it already fits.
 */
export function trimHistoryEntriesToLimit(entries: HistoryEntry[], limit: number): HistoryEntry[] {
	if (limit < 1 || entries.length <= limit) return entries;
	return entries.slice(entries.length - limit);
}

// ─── Legacy single-object format ────────────────────────────────────────────

function findFirstJsonObjectEnd(raw: string): number | null {
	const start = raw.search(/\S/);
	if (start === -1 || raw[start] !== '{') return null;

	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let i = start; i < raw.length; i++) {
		const char = raw[i];

		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (char === '\\') {
				escaped = true;
			} else if (char === '"') {
				inString = false;
			}
			continue;
		}

		if (char === '"') {
			inString = true;
			continue;
		}

		if (char === '{') {
			depth++;
		} else if (char === '}') {
			depth--;
			if (depth === 0) {
				return i + 1;
			}
		}
	}

	return null;
}

/**
 * Parse a legacy single-object history file (`<sessionId>.json`).
 *
 * Tolerates one specific kind of damage: a complete object followed by
 * trailing bytes (a second, torn write appended after the first). The first
 * object is returned with `recovered: true`. Anything else that is not JSON
 * throws the original `SyntaxError`, so the caller decides whether to
 * quarantine (the desktop) or report (a read-only client).
 */
export function parseHistoryFileData(raw: string): { data: HistoryFileData; recovered: boolean } {
	const normalized = stripJsonBom(raw);
	try {
		return { data: JSON.parse(normalized) as HistoryFileData, recovered: false };
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;

		const firstObjectEnd = findFirstJsonObjectEnd(normalized);
		if (firstObjectEnd === null) throw error;

		const trailing = normalized.slice(firstObjectEnd).trim();
		if (trailing.length === 0) throw error;

		const data = JSON.parse(normalized.slice(0, firstObjectEnd)) as HistoryFileData;
		return { data, recovered: true };
	}
}

/** One History entry as a tab summary shows it: when, what kind, and its summary line. */
export interface HistoryTabTurn {
	timestamp: number;
	type: HistoryEntryType;
	summary: string;
}

/**
 * One conversation an agent's History remembers, keyed by provider session.
 * History keeps a tab's name (`sessionName`) long after the tab and its
 * closed-tab slot are gone, so this is what lets Search find every tab name the
 * agent ever had, not only the open and recently closed ones.
 */
export interface HistoryTabSummary {
	agentSessionId: string;
	/** The newest name the tab carried. */
	name: string;
	firstTimestamp: number;
	lastTimestamp: number;
	/** History entries recorded for this conversation. */
	entryCount: number;
	/** The oldest entries, oldest first (at most `edge`). */
	first: HistoryTabTurn[];
	/** The newest entries not already in `first`, oldest first (at most `edge`). */
	last: HistoryTabTurn[];
}

/** Longest summary a tab summary carries per turn; a preview line, not the record. */
export const HISTORY_TAB_TURN_MAX_CHARS = 400;

/**
 * Fold History entries into one summary per named conversation, newest first.
 * Entries with no provider session or no tab name say nothing about a tab and
 * are skipped, and so are Cue runs: a Cue run is not a tab the user named.
 */
export function summarizeHistoryTabs(
	entries: readonly HistoryEntry[],
	edge = 2
): HistoryTabSummary[] {
	const bySession = new Map<string, HistoryEntry[]>();
	for (const entry of entries) {
		const sessionId = entry.agentSessionId;
		if (!sessionId || !entry.sessionName?.trim()) continue;
		if (normalizeHistoryEntryType(entry) === 'CUE') continue;
		let list = bySession.get(sessionId);
		if (!list) {
			list = [];
			bySession.set(sessionId, list);
		}
		list.push(entry);
	}
	const turn = (entry: HistoryEntry): HistoryTabTurn => ({
		timestamp: entry.timestamp,
		type: normalizeHistoryEntryType(entry),
		summary: truncateAtWordBoundary(entry.summary ?? '', HISTORY_TAB_TURN_MAX_CHARS),
	});
	const summaries: HistoryTabSummary[] = [];
	for (const [agentSessionId, list] of bySession) {
		list.sort((a, b) => a.timestamp - b.timestamp);
		const newest = list[list.length - 1];
		const firstCount = Math.min(edge, list.length);
		const lastCount = Math.min(edge, list.length - firstCount);
		summaries.push({
			agentSessionId,
			name: (newest.sessionName as string).trim(),
			firstTimestamp: list[0].timestamp,
			lastTimestamp: newest.timestamp,
			entryCount: list.length,
			first: list.slice(0, firstCount).map(turn),
			last: list.slice(list.length - lastCount).map(turn),
		});
	}
	return summaries.sort((a, b) => b.lastTimestamp - a.lastTimestamp);
}
