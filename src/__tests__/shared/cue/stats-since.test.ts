import { describe, it, expect } from 'vitest';
import { cueAggregationStartNote, cueStatsStartNote } from '../../../shared/cue/stats-since';

describe('cueStatsStartNote', () => {
	it('names the first day when the window starts before it', () => {
		expect(cueStatsStartNote('2026-11-25', '2026-12-10')).toBe('Cue stats start Dec 10, 2026');
	});

	it('says nothing when Cue covers the window from its first day', () => {
		expect(cueStatsStartNote('2026-12-10', '2026-12-10')).toBeNull();
		expect(cueStatsStartNote('2026-12-20', '2026-12-10')).toBeNull();
	});

	it('says nothing for an open window, or when Cue never ran', () => {
		expect(cueStatsStartNote(null, '2026-12-10')).toBeNull();
		expect(cueStatsStartNote('2026-11-25', null)).toBeNull();
	});

	it('reads the window of an aggregation, where 0 means All Time', () => {
		const statsSince = '2026-12-10';
		const windowStartMs = new Date(2026, 10, 25).getTime();
		expect(cueAggregationStartNote({ windowStartMs, statsSince })).toBe(
			'Cue stats start Dec 10, 2026'
		);
		expect(cueAggregationStartNote({ windowStartMs: 0, statsSince })).toBeNull();
	});
});
