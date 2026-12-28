/**
 * Pianola Event CRUD Operations
 *
 * One row per finished turn Pianola evaluated while keeping agents moving
 * (see `pianola_events` in schema.ts).
 */

import type Database from 'better-sqlite3';
import type { PianolaEvent, StatsTimeRange } from '../../shared/stats-types';
import { getStmt, queryRangeRows } from './utils';

const INSERT_SQL = `
  INSERT OR REPLACE INTO pianola_events
    (id, session_id, agent_type, outcome, decided_at)
  VALUES (?, ?, ?, ?, ?)
`;

/** Record one turn decision. OR REPLACE updates an earlier `unavailable` row in place. */
export function recordPianolaEvent(db: Database.Database, event: PianolaEvent): string {
	getStmt(db, INSERT_SQL).run(
		event.id,
		event.sessionId,
		event.agentType,
		event.outcome,
		event.decidedAt
	);
	return event.id;
}

interface PianolaEventRow {
	id: string;
	session_id: string;
	agent_type: string;
	outcome: PianolaEvent['outcome'];
	decided_at: number;
}

/** Turns Pianola evaluated within the time range, newest first. */
export function getPianolaEvents(db: Database.Database, range: StatsTimeRange): PianolaEvent[] {
	return queryRangeRows<PianolaEventRow, PianolaEvent>(
		db,
		`
      SELECT * FROM pianola_events
      WHERE decided_at >= ?
      ORDER BY decided_at DESC
    `,
		range,
		(row) => ({
			id: row.id,
			sessionId: row.session_id,
			agentType: row.agent_type,
			outcome: row.outcome,
			decidedAt: row.decided_at,
		})
	);
}
