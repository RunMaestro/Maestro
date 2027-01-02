/**
 * Refusal Event CRUD Operations
 *
 * One row per refused turn (see `refusal_events` in schema.ts). The main process
 * writes the row when the turn ends. A refused turn can still be asked again on the
 * Refusal model, so whoever does that settles the outcome after: the renderer for a
 * chat, `maestro-lib/refusal/unattended.ts` for a turn with no tab.
 */

import type Database from 'better-sqlite3';
import type { AgentTurnDay } from '../../shared/refusalStats';
import type { RefusalEvent, RefusalOutcome, StatsTimeRange } from '../../shared/stats-types';
import {
	INSERT_REFUSAL_EVENT_SQL,
	UPDATE_REFUSAL_OUTCOME_SQL,
	bindRefusalEvent,
} from '../../shared/maestro-lib/stats/refusal-event-insert';
import { getStmt, queryRangeRows } from './utils';

/** The `_meta` key of the moment refusals started to be recorded. */
const REFUSALS_SINCE_KEY = 'refusals_since';

/** Record one refused turn. Returns false when it was already on record. */
export function recordRefusalEvent(db: Database.Database, event: RefusalEvent): boolean {
	return getStmt(db, INSERT_REFUSAL_EVENT_SQL).run(...bindRefusalEvent(event)).changes > 0;
}

/**
 * Add refusals found in transcripts. One whose message is on record already is left
 * out, whoever wrote it, so an import can run again. Returns how many were added.
 */
export function importRefusalEvents(
	db: Database.Database,
	events: readonly RefusalEvent[]
): number {
	const known = new Set(
		(
			getStmt(
				db,
				'SELECT message_id AS id FROM refusal_events WHERE message_id IS NOT NULL'
			).all() as Array<{ id: string }>
		).map((row) => row.id)
	);
	return db.transaction(() => {
		let added = 0;
		for (const event of events) {
			if (event.messageId && known.has(event.messageId)) continue;
			if (!recordRefusalEvent(db, event)) continue;
			if (event.messageId) known.add(event.messageId);
			added++;
		}
		return added;
	})();
}

/** Say what became of a recorded refusal. Returns false when it has no row. */
export function setRefusalOutcome(
	db: Database.Database,
	id: string,
	outcome: RefusalOutcome
): boolean {
	return getStmt(db, UPDATE_REFUSAL_OUTCOME_SQL).run(outcome, id).changes > 0;
}

interface RefusalEventRow {
	id: string;
	reason: RefusalEvent['reason'];
	outcome: RefusalOutcome;
	session_id: string;
	agent_type: string;
	surface: RefusalEvent['surface'];
	model: string | null;
	category: string | null;
	run_id: string | null;
	message_id: string | null;
	turn_started_at: number;
}

/** Refused turns within the time range, newest first. */
export function getRefusalEvents(db: Database.Database, range: StatsTimeRange): RefusalEvent[] {
	return queryRangeRows<RefusalEventRow, RefusalEvent>(
		db,
		`
      SELECT * FROM refusal_events
      WHERE turn_started_at >= ?
      ORDER BY turn_started_at DESC
    `,
		range,
		(row) => ({
			id: row.id,
			reason: row.reason,
			outcome: row.outcome,
			sessionId: row.session_id,
			agentType: row.agent_type,
			surface: row.surface,
			model: row.model ?? undefined,
			category: row.category ?? undefined,
			runId: row.run_id ?? undefined,
			messageId: row.message_id ?? undefined,
			turnStartedAt: row.turn_started_at,
		})
	);
}

/** Chat, Auto Run and Auto Drive turns per agent and local day, from `since` on. */
export function getAgentTurnDays(db: Database.Database, since: number): AgentTurnDay[] {
	return getStmt(
		db,
		`
      SELECT date(start_time / 1000, 'unixepoch', 'localtime') AS date,
             session_id AS sessionId,
             COUNT(*) AS count
      FROM query_events
      WHERE start_time >= ?
      GROUP BY 1, 2
    `
	).all(since) as AgentTurnDay[];
}

/** Epoch ms refusals are on record from, or null when the database does not say. */
export function getRefusalsSince(db: Database.Database): number | null {
	const row = getStmt(db, 'SELECT value FROM _meta WHERE key = ?').get(REFUSALS_SINCE_KEY) as
		| { value: string }
		| undefined;
	const since = Number(row?.value);
	return row && Number.isFinite(since) ? since : null;
}

/** Move the start of the record. */
export function setRefusalsSince(db: Database.Database, since: number): void {
	getStmt(db, 'INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)').run(
		REFUSALS_SINCE_KEY,
		String(since)
	);
}
