/**
 * Auto Drive Event CRUD Operations
 *
 * One row per finished turn Auto Drive looked at (see `auto_drive_events` in
 * schema.ts). The renderer's `services/autoDrive.ts` records it once the outcome
 * is known, because only it knows whether an answer was really sent.
 */

import type Database from 'better-sqlite3';
import type { AutoDriveEvent, StatsTimeRange } from '../../shared/stats-types';
import { getStmt, queryRangeRows } from './utils';

const INSERT_SQL = `
  INSERT OR REPLACE INTO auto_drive_events
    (id, session_id, agent_type, outcome, decided_at)
  VALUES (?, ?, ?, ?, ?)
`;

/** Record one turn. OR REPLACE makes a repeated call for the same id harmless. */
export function recordAutoDriveEvent(db: Database.Database, event: AutoDriveEvent): string {
	getStmt(db, INSERT_SQL).run(
		event.id,
		event.sessionId,
		event.agentType,
		event.outcome,
		event.decidedAt
	);
	return event.id;
}

interface AutoDriveEventRow {
	id: string;
	session_id: string;
	agent_type: string;
	outcome: AutoDriveEvent['outcome'];
	decided_at: number;
}

/** Turns Auto Drive looked at within the time range, newest first. */
export function getAutoDriveEvents(db: Database.Database, range: StatsTimeRange): AutoDriveEvent[] {
	return queryRangeRows<AutoDriveEventRow, AutoDriveEvent>(
		db,
		`
      SELECT * FROM auto_drive_events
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
