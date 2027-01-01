/**
 * Hand-off rows: the transcript rows of agent-to-agent work that only Maestro draws. Two kinds:
 *
 *   - the pill of an agent's own `maestro-cli dispatch` / `ask` (`LogEntry.delegation`),
 *   - another agent's answer to a typed `@mention` (`LogEntry.metadata.crossAgent`).
 *
 * The provider never sees them, so a conversation rebuilt from the provider's transcript (a tab
 * reopened from History, Search, or a restored closed-tab entry) came back without them. Maestro
 * keeps its own copy per provider session (`src/main/storage/handoff-row-store.ts`), and every
 * rebuild puts them back in time order with `mergeHandoffRows()`.
 *
 * Pure and shared: the renderer picks and merges rows, main validates what it stores.
 */

import { isFiniteNumber, isNonEmptyString, isRecord } from './typeGuards';

/** The folder of the stored rows in userData. The web bridge path guard refuses it. */
export const HANDOFF_ROWS_DIR = 'handoff-rows';

/** The fields of a transcript row this module reads. The rest of the row is kept as it is. */
export interface HandoffRow {
	id: string;
	timestamp: number;
	delegation?: { status?: string };
	metadata?: { crossAgent?: { streaming?: boolean } };
}

/**
 * Whether `row` is a finished hand-off row, ready to store. One still waiting for its answer is
 * not: it is stored when it settles, so a stored copy can never wait for good.
 */
export function isSettledHandoffRow(row: unknown): row is HandoffRow {
	if (!isRecord(row) || !isNonEmptyString(row.id) || !isFiniteNumber(row.timestamp)) return false;
	if (isRecord(row.delegation)) return row.delegation.status !== 'pending';
	const crossAgent = isRecord(row.metadata) ? row.metadata.crossAgent : undefined;
	return isRecord(crossAgent) && crossAgent.streaming !== true;
}

export interface MergeHandoffRowsOptions {
	/** Oldest time to take a row from. Rows before it belong to history that is not loaded yet. */
	since?: number;
	/** Take only rows before this time. */
	before?: number;
}

/**
 * `entries` with the stored `rows` it lacks put in by time. A row goes after every entry that is
 * not newer than it. Returns `entries` itself when nothing is missing.
 */
export function mergeHandoffRows<T extends { id: string; timestamp: number }>(
	entries: T[],
	rows: readonly T[],
	{ since = -Infinity, before = Infinity }: MergeHandoffRowsOptions = {}
): T[] {
	if (rows.length === 0) return entries;
	const present = new Set(entries.map((entry) => entry.id));
	const missing = rows
		.filter((row) => !present.has(row.id) && row.timestamp >= since && row.timestamp < before)
		.sort((a, b) => a.timestamp - b.timestamp);
	if (missing.length === 0) return entries;

	const merged: T[] = [];
	let next = 0;
	for (const entry of entries) {
		while (next < missing.length && missing[next].timestamp < entry.timestamp) {
			merged.push(missing[next++]);
		}
		merged.push(entry);
	}
	merged.push(...missing.slice(next));
	return merged;
}
