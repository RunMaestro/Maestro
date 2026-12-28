import { describe, expect, it } from 'vitest';
import { buildPianolaDays } from '../../../../renderer/components/UsageDashboard/PianolaStats';
import type { PianolaEvent } from '../../../../shared/stats-types';

describe('buildPianolaDays', () => {
	const colors = { sent: '#0f0', leftForUser: '#fa0', unavailable: '#f00' };

	it('returns empty array when there are no events', () => {
		expect(buildPianolaDays([], 'week', colors, Date.UTC(2026, 11, 28, 12, 0, 0))).toEqual([]);
	});

	it('buckets sent, done, leftForUser, and unavailable events by local day', () => {
		const now = new Date(2026, 11, 28, 12, 0, 0).getTime();
		const events: PianolaEvent[] = [
			{
				id: '1',
				sessionId: 'a1',
				agentType: 'claude-code',
				outcome: 'sent',
				decidedAt: now - 1000,
			},
			{
				id: '2',
				sessionId: 'a1',
				agentType: 'claude-code',
				outcome: 'done',
				decidedAt: now - 2000,
			},
			{
				id: '3',
				sessionId: 'a1',
				agentType: 'claude-code',
				outcome: 'person',
				decidedAt: now - 3000,
			},
			{
				id: '4',
				sessionId: 'a1',
				agentType: 'claude-code',
				outcome: 'held',
				decidedAt: now - 4000,
			},
			{
				id: '5',
				sessionId: 'a1',
				agentType: 'claude-code',
				outcome: 'unavailable',
				decidedAt: now - 5000,
			},
		];
		const days = buildPianolaDays(events, 'day', colors, now);
		expect(days).toHaveLength(1);
		expect(days[0]).toMatchObject({
			sent: 1,
			done: 1,
			leftForUser: 2,
			unavailable: 1,
			segments: [
				{ value: 1, color: '#0f0' },
				{ value: 2, color: '#fa0' },
				{ value: 1, color: '#f00' },
			],
		});
	});
});
