/**
 * Parked transcripts: an idle hidden AI tab keeps its record in the sessions store and its `logs`
 * live in a file of their own. The tab carries this marker in place of the rows.
 *
 * One rule covers every reader: the whole transcript of a parked tab is the file's rows with
 * `tab.logs` merged on top (`withParkedRows()`). A row that arrives while a tab is parked therefore
 * just goes into `logs`, and nothing has to load the file before it can write.
 *
 * `logs: []` on a parked tab means "in the file", never "no conversation". Ask `tabHasTranscript()`
 * for the second question. The file side is `src/shared/maestro-lib/store/parked-transcripts.ts`;
 * the design and the list of readers are in `docs/agent-guides/PARKED-TRANSCRIPTS.md`.
 */

import { mergeDeferredItems, trimPersistedLogs } from './deferredSessionContent';
import { withoutDeletedEntries } from './messageDeletion';

export const PARKED_TRANSCRIPT_VERSION = 1;

/** What a tab record keeps of the transcript it parked. */
export interface ParkedTranscript {
	v: number;
	/** The file, relative to the parked-transcripts folder, with `/` separators. */
	file: string;
	/** sha256 (hex) of the whole file. A read that does not match it is an error, never rows. */
	sha256: string;
	/** Rows in the file. */
	rows: number;
	/** How many of them a sessions store save would have kept (`trimPersistedLogs()`). */
	storedRows: number;
	bytes: number;
	/** Times of the oldest and the newest row, for a list that dates a tab without its rows. */
	firstAt: number;
	lastAt: number;
	/** The newest row's id and text length: the cursor a supervisor compares between two reads. */
	lastId: string;
	lastTextLength: number;
	parkedAt: number;
	/** Work the tab handed to other agents, for a reader that counts hand-offs without the rows. */
	dispatches?: ParkedDispatch[];
}

/** One hand-off a parked transcript records. */
export interface ParkedDispatch {
	toSessionId: string;
	at: number;
}

/** The part of a transcript row these rules read. */
export interface ParkableRow {
	id: string;
	timestamp?: number;
	text?: string;
	source?: string;
	delegation?: { kind?: string; toSessionId?: string };
}

/** The part of a tab record these rules read. */
export interface ParkableTab {
	parkedTranscript?: unknown;
	logs?: unknown;
	deletedEntryIds?: unknown;
}

/** What a caller is told when a tab's file could not be read. */
export const PARKED_TRANSCRIPT_UNREADABLE =
	"This tab's transcript is stored in a file of its own that could not be read. Nothing was changed.";

const isCount = (value: unknown): value is number =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * The marker a tab holds, or null when it holds none or one this build cannot read. The two are not
 * the same: check `isTranscriptParked()` first, and treat parked-but-unreadable as a failed load.
 */
export function readParkedTranscript(tab: ParkableTab | undefined): ParkedTranscript | null {
	const value = tab?.parkedTranscript as Partial<ParkedTranscript> | undefined | null;
	if (!value || typeof value !== 'object') return null;
	const valid =
		value.v === PARKED_TRANSCRIPT_VERSION &&
		typeof value.file === 'string' &&
		value.file.length > 0 &&
		typeof value.sha256 === 'string' &&
		/^[0-9a-f]{64}$/.test(value.sha256) &&
		isCount(value.rows) &&
		isCount(value.storedRows) &&
		isCount(value.bytes) &&
		isCount(value.firstAt) &&
		isCount(value.lastAt) &&
		typeof value.lastId === 'string' &&
		isCount(value.lastTextLength) &&
		isCount(value.parkedAt);
	return valid ? (value as ParkedTranscript) : null;
}

/** Whether the tab's rows are in a file. True for a marker this build cannot read, too. */
export function isTranscriptParked(tab: ParkableTab | undefined): boolean {
	return tab?.parkedTranscript !== undefined && tab.parkedTranscript !== null;
}

/** Whether the tab has a conversation, in memory or in its file. */
export function tabHasTranscript(tab: ParkableTab | undefined): boolean {
	return isTranscriptParked(tab) || (Array.isArray(tab?.logs) && tab.logs.length > 0);
}

/**
 * The whole transcript: `fileRows` with the tab's own rows on top, less the rows a Delete removed.
 * A row in both copies takes the tab's version, in the file row's place.
 */
export function withParkedRows<T extends ParkableRow>(
	fileRows: T[],
	tabRows: T[],
	deletedEntryIds?: unknown
): T[] {
	let merged = fileRows;
	if (tabRows.length > 0) {
		merged = mergeDeferredItems(fileRows, tabRows, (row) => row.id);
		const newest = fileRows.at(-1)?.timestamp ?? 0;
		const added = merged.slice(fileRows.length);
		// The file's own order is kept unless a row older than its end came in (a backfill).
		if (added.some((row) => (row.timestamp ?? 0) < newest)) {
			merged.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
		}
	}
	return withoutDeletedEntries(merged, deletedEntryIds);
}

/** `tab` with its whole transcript in `logs` and no marker. */
export function unparkedTab<T extends ParkableTab, R extends ParkableRow>(
	tab: T,
	fileRows: R[]
): T {
	const { parkedTranscript: _parked, ...rest } = tab;
	const own = Array.isArray(tab.logs) ? (tab.logs as R[]) : [];
	return { ...rest, logs: withParkedRows(fileRows, own, tab.deletedEntryIds) } as unknown as T;
}

/** The facts a marker keeps about `rows`. `rows` must not be empty. */
export function describeParkedRows(
	rows: readonly ParkableRow[]
): Pick<
	ParkedTranscript,
	'rows' | 'storedRows' | 'firstAt' | 'lastAt' | 'lastId' | 'lastTextLength' | 'dispatches'
> {
	const last = rows[rows.length - 1];
	const dispatches = rows.flatMap(({ delegation, timestamp }) =>
		delegation?.kind === 'dispatch' && delegation.toSessionId && timestamp !== undefined
			? [{ toSessionId: delegation.toSessionId, at: timestamp }]
			: []
	);
	return {
		rows: rows.length,
		storedRows: trimPersistedLogs(rows as ParkableRow[]).length,
		firstAt: rows[0]?.timestamp ?? 0,
		lastAt: last?.timestamp ?? 0,
		lastId: last?.id ?? '',
		lastTextLength: last?.text?.length ?? 0,
		...(dispatches.length > 0 ? { dispatches } : {}),
	};
}

const rowTime = (row: unknown): number | undefined => {
	const at = (row as ParkableRow | undefined)?.timestamp;
	return typeof at === 'number' && Number.isFinite(at) ? at : undefined;
};

/** When the tab's newest row was written, wherever it is. Undefined for a blank tab. */
export function tabLastLogAt(tab: ParkableTab | undefined): number | undefined {
	const own = Array.isArray(tab?.logs) ? rowTime(tab.logs[tab.logs.length - 1]) : undefined;
	const parked = readParkedTranscript(tab)?.lastAt;
	if (own === undefined) return parked;
	return parked === undefined ? own : Math.max(own, parked);
}

/** When the tab's oldest row was written, wherever it is. Undefined for a blank tab. */
export function tabFirstLogAt(tab: ParkableTab | undefined): number | undefined {
	return (
		readParkedTranscript(tab)?.firstAt ??
		(Array.isArray(tab?.logs) ? rowTime(tab.logs[0]) : undefined)
	);
}

/** Whether any open tab of a sessions-store agent record is parked. */
export function carriesParkedTranscript(record: unknown): boolean {
	const tabs = (record as { aiTabs?: unknown } | undefined)?.aiTabs;
	return Array.isArray(tabs) && tabs.some((tab) => isTranscriptParked(tab as ParkableTab));
}
