import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { summarizePianolaEvents } from '../../../shared/pianola/pianola-stats';
import { getPianolaEvents, recordPianolaEvent } from '../../../main/stats/pianola-events';
import { runMigrations } from '../../../main/stats/migrations';
import type { PianolaEvent } from '../../../shared/stats-types';

describe('pianola stats', () => {
	it('summarizes outcomes and computes answer rate', () => {
		const events: PianolaEvent[] = [
			{ id: '1', sessionId: 'a1', agentType: 'claude-code', outcome: 'sent', decidedAt: 1000 },
			{ id: '2', sessionId: 'a1', agentType: 'claude-code', outcome: 'sent', decidedAt: 2000 },
			{ id: '3', sessionId: 'a2', agentType: 'codex', outcome: 'sent', decidedAt: 3000 },
			{ id: '4', sessionId: 'a2', agentType: 'codex', outcome: 'done', decidedAt: 4000 },
			{ id: '5', sessionId: 'a1', agentType: 'claude-code', outcome: 'person', decidedAt: 5000 },
			{ id: '6', sessionId: 'a1', agentType: 'claude-code', outcome: 'held', decidedAt: 6000 },
			{ id: '7', sessionId: 'a2', agentType: 'codex', outcome: 'superseded', decidedAt: 7000 },
			{ id: '8', sessionId: 'a2', agentType: 'codex', outcome: 'unavailable', decidedAt: 8000 },
		];
		expect(summarizePianolaEvents(events)).toEqual({
			turns: 8,
			sent: 3,
			agentsAnswered: 2,
			done: 1,
			leftForUser: 3,
			held: 1,
			superseded: 1,
			unavailable: 1,
			needed: 7,
			answerRate: 43,
		});
	});

	it('persists and replaces pianola_events rows through SQLite migrations', () => {
		const db = new Database(':memory:');
		try {
			runMigrations(db);
			const now = Date.now();
			recordPianolaEvent(db, {
				id: 'dec-1',
				sessionId: 'agent-1',
				agentType: 'claude-code',
				outcome: 'unavailable',
				decidedAt: now - 1000,
			});
			// Later settled as sent: OR REPLACE updates the same row in place
			recordPianolaEvent(db, {
				id: 'dec-1',
				sessionId: 'agent-1',
				agentType: 'claude-code',
				outcome: 'sent',
				decidedAt: now,
			});
			recordPianolaEvent(db, {
				id: 'dec-2',
				sessionId: 'agent-2',
				agentType: 'codex',
				outcome: 'done',
				decidedAt: now - 500,
			});

			const rows = getPianolaEvents(db, 'day');
			expect(rows).toHaveLength(2);
			expect(rows[0]).toMatchObject({ id: 'dec-1', outcome: 'sent' });
			expect(rows[1]).toMatchObject({ id: 'dec-2', outcome: 'done' });
		} finally {
			db.close();
		}
	});
});
