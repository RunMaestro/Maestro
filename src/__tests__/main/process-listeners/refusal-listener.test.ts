/**
 * Tests for the refusal listener: which surface a refused turn is filed under,
 * and that collection being off writes nothing.
 */

import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = { isReady: () => true, recordRefusalEvent: vi.fn(() => true) };
vi.mock('../../../main/stats/singleton', () => ({ getStatsDB: () => db }));

import { setupRefusalListener } from '../../../main/process-listeners/refusal-listener';

let collecting = true;
const manager = new EventEmitter();
setupRefusalListener(
	manager as never,
	{ get: (_key: string, fallback: unknown) => (collecting ? fallback : false) } as never,
	{ getSessions: () => [], getConsultParties: () => undefined } as never
);

const turn = { refusal: { eventId: 'e1', model: 'm', explanation: 'text' }, recovered: false };

describe('refusal listener', () => {
	beforeEach(() => {
		collecting = true;
		db.recordRefusalEvent.mockClear();
	});

	it.each([
		['agent-1-ai-tab-1', 'chat'],
		['agent-1-batch-1700000000000', 'auto-run'],
		['group-chat-11111111-2222-4333-8444-555555555555-moderator-1700000000000', 'group-chat'],
	])('files %s under %s', (processId, surface) => {
		manager.emit('turn-refused', processId, 'claude-code', turn, 1234);
		expect(db.recordRefusalEvent).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'e1', surface, outcome: 'standing', turnStartedAt: 1234 })
		);
	});

	it('writes nothing while stats collection is off', () => {
		collecting = false;
		manager.emit('turn-refused', 'agent-1-ai-tab-1', 'claude-code', turn, 1234);
		expect(db.recordRefusalEvent).not.toHaveBeenCalled();
	});
});
