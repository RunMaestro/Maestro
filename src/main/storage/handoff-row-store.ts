/**
 * Maestro's own copy of a conversation's hand-off rows (`src/shared/handoffRows.ts` says what they
 * are and why), one append-only JSONL file per provider session under `userData/handoff-rows/`.
 *
 * A line is a row, or `{ id, removed: true }` for one the user deleted. The last line for an id
 * wins, and a removed row stays removed. Appending keeps a hand-off cheap however long the
 * conversation is, and a line cut short by a crash costs that line only.
 *
 * Files are keyed by the provider session id alone. A tab can change provider, and the id is the
 * one thing every reopen path knows.
 */

import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

import { canonicalJson } from '../../shared/canonicalJson';
import { HANDOFF_ROWS_DIR, isSettledHandoffRow, type HandoffRow } from '../../shared/handoffRows';
import { createKeyedWriteQueue } from '../../shared/keyedWriteQueue';
import { isNonEmptyString, isRecord } from '../../shared/typeGuards';
import { getAppUserDataDir } from '../utils/app-user-data';
import { readLocalTranscript } from './transcript-read';

const writeQueue = createKeyedWriteQueue();

/** Named by hash: ids come from providers, and some differ only in letter case. */
function filePathFor(agentSessionId: string): string {
	const name = crypto.createHash('sha256').update(agentSessionId).digest('hex').slice(0, 32);
	return path.join(getAppUserDataDir(), HANDOFF_ROWS_DIR, `${name}.jsonl`);
}

/** Every id in the file with its row, or null for a removed one. */
async function readFile(agentSessionId: string): Promise<Map<string, HandoffRow | null>> {
	const rows = new Map<string, HandoffRow | null>();
	const text = await readLocalTranscript(filePathFor(agentSessionId));
	for (const line of text?.split('\n') ?? []) {
		if (!line) continue;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			continue; // Cut short by a crash.
		}
		if (isRecord(value) && value.removed === true && isNonEmptyString(value.id)) {
			rows.set(value.id, null);
		} else if (isSettledHandoffRow(value) && rows.get(value.id) !== null) {
			rows.set(value.id, value);
		}
	}
	return rows;
}

async function append(agentSessionId: string, lines: unknown[]): Promise<void> {
	if (lines.length === 0) return;
	const filePath = filePathFor(agentSessionId);
	await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
	// The leading newline ends a line an earlier crash cut short.
	const text = `\n${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
	await fs.appendFile(filePath, text, { encoding: 'utf-8', mode: 0o600 });
}

/** Store the settled hand-off rows among `rows`. One already stored as it is writes nothing. */
export function saveHandoffRows(agentSessionId: string, rows: unknown): Promise<void> {
	const settled = Array.isArray(rows) ? rows.filter(isSettledHandoffRow) : [];
	if (!isNonEmptyString(agentSessionId) || settled.length === 0) return Promise.resolve();
	return writeQueue.enqueue(agentSessionId, async () => {
		const stored = await readFile(agentSessionId);
		const changed = settled.filter((row) => {
			const existing = stored.get(row.id);
			if (existing === null) return false;
			return existing === undefined || canonicalJson(existing) !== canonicalJson(row);
		});
		await append(agentSessionId, changed);
	});
}

/** Forget rows the user deleted, for good. Ids that were never stored write nothing. */
export function removeHandoffRows(agentSessionId: string, ids: unknown): Promise<void> {
	const wanted = Array.isArray(ids) ? ids.filter(isNonEmptyString) : [];
	if (!isNonEmptyString(agentSessionId) || wanted.length === 0) return Promise.resolve();
	return writeQueue.enqueue(agentSessionId, async () => {
		const stored = await readFile(agentSessionId);
		await append(
			agentSessionId,
			wanted.filter((id) => stored.get(id)).map((id) => ({ id, removed: true }))
		);
	});
}

/** A conversation's stored rows, oldest first. Empty when it never handed anything off. */
export async function readHandoffRows(agentSessionId: string): Promise<HandoffRow[]> {
	if (!isNonEmptyString(agentSessionId)) return [];
	// Behind any write already asked for, so a tab closed and reopened at once misses nothing.
	const rows = await writeQueue.enqueue(agentSessionId, () => readFile(agentSessionId));
	return [...rows.values()]
		.filter((row): row is HandoffRow => row !== null)
		.sort((a, b) => a.timestamp - b.timestamp);
}
