/**
 * The single definition of how a refused turn becomes a `refusal_events` row,
 * shared by the desktop's stats database and the headless recorder.
 *
 * `RefusalEvent` has no field for text of the turn, so none can be written here.
 */

import type { ModelRefusal, TurnRefusal } from '../../modelRefusal';
import type { RefusalEvent } from '../../stats-types';
import { generateUUID } from '../../uuid';

/** The row for a turn the model declined, with nothing tried about it yet. */
export function modelDeclinedEvent(
	turn: TurnRefusal,
	where: Pick<RefusalEvent, 'sessionId' | 'agentType' | 'surface' | 'runId' | 'turnStartedAt'>
): RefusalEvent {
	// Named one by one: the refusal also carries the provider's explanation,
	// which is never stored.
	const { model, category, eventId }: ModelRefusal = turn.refusal;
	return {
		...where,
		id: eventId ?? generateUUID(),
		reason: 'model-declined',
		outcome: turn.recovered ? 'recovered' : 'standing',
		model,
		category,
		messageId: turn.messageId ?? turn.refusal.userMessageId,
	};
}

/** Columns written by every insert path, in bind order. */
export const REFUSAL_EVENT_COLUMNS = [
	'id',
	'reason',
	'outcome',
	'session_id',
	'agent_type',
	'surface',
	'model',
	'category',
	'run_id',
	'message_id',
	'turn_started_at',
] as const;

/** What became of a refusal, once it is known. */
export const UPDATE_REFUSAL_OUTCOME_SQL = 'UPDATE refusal_events SET outcome = ? WHERE id = ?';

/** OR IGNORE: a refusal already on record keeps the outcome it was given later. */
export const INSERT_REFUSAL_EVENT_SQL = `
  INSERT OR IGNORE INTO refusal_events (${REFUSAL_EVENT_COLUMNS.join(', ')})
  VALUES (${REFUSAL_EVENT_COLUMNS.map(() => '?').join(', ')})
`;

/** Bind values for one refusal, in the order `INSERT_REFUSAL_EVENT_SQL` expects. */
export function bindRefusalEvent(event: RefusalEvent): Array<string | number | null> {
	return [
		event.id,
		event.reason,
		event.outcome,
		event.sessionId,
		event.agentType,
		event.surface,
		event.model ?? null,
		event.category ?? null,
		event.runId ?? null,
		event.messageId ?? null,
		event.turnStartedAt,
	];
}
