/**
 * Tests for the Auto Drive section's days: every day of the range is there, and
 * a turn that asked for nothing is counted but not drawn.
 */

import { describe, expect, it } from 'vitest';
import { buildAutoDriveDays } from '../../../../renderer/components/UsageDashboard/AutoDriveStats';
import type { AutoDriveOutcome } from '../../../../shared/stats-types';

const NOW = new Date(2026, 10, 14, 12).getTime();
const COLORS = { sent: 'green', leftForUser: 'yellow', unavailable: 'red' };
const event = (day: number, outcome: AutoDriveOutcome) => ({
	id: `${day}-${outcome}`,
	sessionId: 's',
	agentType: 'claude-code',
	outcome,
	decidedAt: new Date(2026, 10, day, 9).getTime(),
});

describe('buildAutoDriveDays', () => {
	it('draws the turns that may need an answer over the whole range', () => {
		const days = buildAutoDriveDays(
			[
				event(12, 'sent'),
				event(12, 'left'),
				event(12, 'held'),
				event(12, 'limit'),
				event(12, 'superseded'),
				event(12, 'unavailable'),
				event(13, 'no-question'),
			],
			'week',
			COLORS,
			NOW
		);
		expect(days.map((day) => day.date)).toEqual(
			[8, 9, 10, 11, 12, 13, 14].map((day) => `2026-11-${String(day).padStart(2, '0')}`)
		);
		expect(days[4].segments).toEqual([
			{ value: 1, color: 'green' },
			{ value: 4, color: 'yellow' },
			{ value: 1, color: 'red' },
		]);
		expect(days[5].noQuestion).toBe(1);
		expect(days[5].segments.every((segment) => segment.value === 0)).toBe(true);
	});

	it('draws nothing without turns', () => {
		expect(buildAutoDriveDays([], 'week', COLORS, NOW)).toEqual([]);
	});
});
