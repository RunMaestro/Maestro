import { describe, it, expect } from 'vitest';
import { summarizeAgentActivityWeeks } from '../../shared/agentActivityWeeks';

const HOUR = 60 * 60 * 1000;
// Wednesday 2026-12-16 (2026-W51), local time.
const WED = new Date(2026, 11, 16, 9, 0).getTime();
// Saturday 2026-12-19 at 22:00, still 2026-W51.
const NOW = new Date(2026, 11, 19, 22, 0).getTime();

const at = (agentKey: string, startMs: number, hours: number) => ({
	agentKey,
	startMs,
	endMs: startMs + hours * HOUR,
});

describe('summarizeAgentActivityWeeks', () => {
	it('counts overlapping agents once in busy time but each in agent time', () => {
		const weeks = summarizeAgentActivityWeeks(
			[at('a', WED, 2), at('b', WED + HOUR, 2), at('c', WED + 1.5 * HOUR, 0.25)],
			NOW,
			8
		);
		expect(weeks).toEqual([
			{ week: '2026-W51', busyMs: 3 * HOUR, agentBusyMs: 4.25 * HOUR, peakConcurrentAgents: 3 },
		]);
	});

	it('counts one agent once when its own turns overlap (two tabs)', () => {
		const weeks = summarizeAgentActivityWeeks([at('a', WED, 2), at('a', WED + HOUR, 2)], NOW, 8);
		expect(weeks).toEqual([
			{ week: '2026-W51', busyMs: 3 * HOUR, agentBusyMs: 3 * HOUR, peakConcurrentAgents: 1 },
		]);
	});

	it('does not count back-to-back turns on two agents as concurrent', () => {
		const weeks = summarizeAgentActivityWeeks([at('a', WED, 1), at('b', WED + HOUR, 1)], NOW, 8);
		expect(weeks[0].peakConcurrentAgents).toBe(1);
		expect(weeks[0].busyMs).toBe(2 * HOUR);
	});

	it('splits a span that crosses Monday midnight between the two weeks', () => {
		const sundayLate = new Date(2026, 11, 13, 23, 0).getTime();
		const weeks = summarizeAgentActivityWeeks(
			[at('a', sundayLate, 2), at('b', sundayLate + 0.5 * HOUR, 0.25)],
			NOW,
			8
		);
		expect(weeks).toEqual([
			{ week: '2026-W50', busyMs: HOUR, agentBusyMs: 1.25 * HOUR, peakConcurrentAgents: 2 },
			{ week: '2026-W51', busyMs: HOUR, agentBusyMs: HOUR, peakConcurrentAgents: 1 },
		]);
	});

	it('clips to the window and to now, and omits idle weeks', () => {
		const tenWeeksAgo = new Date(2026, 9, 7, 9, 0).getTime();
		const weeks = summarizeAgentActivityWeeks(
			[at('old', tenWeeksAgo, 3), at('late', NOW - HOUR, 5)],
			NOW,
			8
		);
		expect(weeks).toEqual([
			{ week: '2026-W51', busyMs: HOUR, agentBusyMs: HOUR, peakConcurrentAgents: 1 },
		]);
	});

	it('ignores malformed intervals', () => {
		const weeks = summarizeAgentActivityWeeks(
			[
				{ agentKey: 'a', startMs: WED, endMs: WED },
				{ agentKey: 'b', startMs: WED + HOUR, endMs: WED },
				{ agentKey: 'c', startMs: Number.NaN, endMs: WED },
			],
			NOW,
			8
		);
		expect(weeks).toEqual([]);
	});
});
