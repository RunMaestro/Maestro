/**
 * refusalSideStepRows - which transcript rows belong to a side-stepped refusal.
 *
 * When a model refuses a message, `services/refusalSideStep.ts` deletes the
 * refused exchange, puts the message back, writes a pill entry
 * (`LogEntry.refusalSideStep`) under it, and asks the Refusal model. The
 * transcript draws that question and the Refusal model's answer as one tinted
 * pair, with the pill as the question's header, so a reader sees where the
 * conversation left its own model and where it came back.
 */

import { isUserTurnStart, userTurnSpan } from '../../../../shared/maestro-lib/agents/rules';
import type { LogEntry } from '../../../types';

export type RefusalSideStepRecord = NonNullable<LogEntry['refusalSideStep']>;

export type RefusalSideStepRow =
	/** The message asked again. Its bubble carries the pill as a header. */
	| { role: 'question'; record: RefusalSideStepRecord }
	/** An entry of the Refusal model's answer. */
	| { role: 'answer' }
	/** The pill entry itself, drawn in the question's header instead of its own row. */
	| { role: 'marker' };

const ANSWER: RefusalSideStepRow = Object.freeze({ role: 'answer' });
const MARKER: RefusalSideStepRow = Object.freeze({ role: 'marker' });

/**
 * The entries of an answer that are tinted: what the model wrote. Its thinking
 * and tool activity keep their quiet look between them.
 */
const ANSWER_SOURCES: ReadonlySet<LogEntry['source']> = new Set([
	'stdout',
	'ai',
	'stderr',
	'error',
]);

/**
 * The side-step role of each row of `logs`, keyed by entry id. A pill whose
 * question is no longer in the list (deleted, or above the loaded history) is
 * left out, so it still draws as its own row.
 */
export function refusalSideStepRows(logs: readonly LogEntry[]): Map<string, RefusalSideStepRow> {
	const rows = new Map<string, RefusalSideStepRow>();
	logs.forEach((pill, at) => {
		const record = pill.refusalSideStep;
		if (!record) return;
		const questionAt = findQuestion(logs, at, pill.queuedItemId);
		if (questionAt === -1) return;
		rows.set(logs[questionAt].id, { role: 'question', record });
		rows.set(pill.id, MARKER);
		const span = userTurnSpan(logs, questionAt);
		if (!span) return;
		for (let i = span.from; i < span.to; i += 1) {
			const entry = logs[i];
			if (i === at || rows.has(entry.id) || !ANSWER_SOURCES.has(entry.source)) continue;
			rows.set(entry.id, ANSWER);
		}
	});
	return rows;
}

/**
 * The message the pill at `at` follows: the nearest turn start above it. The
 * pill and the message carry the re-ask's queue item id, so a mismatch means
 * the message is not the one the pill names.
 */
function findQuestion(logs: readonly LogEntry[], at: number, itemId: string | undefined): number {
	for (let i = at - 1; i >= 0; i -= 1) {
		if (!isUserTurnStart(logs[i])) continue;
		return !itemId || logs[i].queuedItemId === itemId ? i : -1;
	}
	return -1;
}
