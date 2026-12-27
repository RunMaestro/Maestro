/**
 * Tests for the refusal summary: the two reasons never add up to one number, a
 * recovered refusal is still a refused turn, and the rate divides only turns
 * that were counted by refusals that could be among them.
 */

import { describe, expect, it } from 'vitest';
import {
	formatRefusalRate,
	summarizeRefusals,
	type RefusalStatsInput,
} from '../../shared/refusalStats';
import type { RefusalEvent } from '../../shared/stats-types';

const DAY_MS = 86_400_000;
const NOW = new Date(2026, 10, 14, 12).getTime();
const SINCE = NOW - 2 * DAY_MS;

const event = (overrides: Partial<RefusalEvent> = {}): RefusalEvent => ({
	id: Math.random().toString(36),
	reason: 'model-declined',
	outcome: 'standing',
	sessionId: 'a1',
	agentType: 'claude-code',
	surface: 'chat',
	turnStartedAt: NOW,
	...overrides,
});

const summarize = (overrides: Partial<RefusalStatsInput> = {}) =>
	summarizeRefusals({
		range: 'week',
		events: [],
		turns: [],
		since: SINCE,
		agentName: (id) => (id === 'a1' ? 'Backend' : null),
		now: NOW,
		...overrides,
	});

describe('summarizeRefusals', () => {
	it('keeps the reasons apart', () => {
		const { reasons } = summarize({
			events: [event(), event(), event({ reason: 'permission-refused' })],
			turns: [{ date: '2026-11-14', sessionId: 'a1', count: 10 }],
		});
		expect(reasons['model-declined']).toMatchObject({ count: 2, rate: { refused: 2, turns: 10 } });
		expect(reasons['permission-refused']).toMatchObject({ count: 1, rate: { refused: 1 } });
	});

	it('counts each outcome, and groups by model, category, agent and surface', () => {
		const { reasons } = summarize({
			events: [
				event({ outcome: 'recovered', model: 'opus', category: 'cyber' }),
				event({ outcome: 'side-stepped', model: 'opus', category: 'bio' }),
				event({ outcome: 'side-step-failed', sessionId: 'gone', surface: 'consult' }),
				event(),
			],
		});
		const stats = reasons['model-declined'];
		expect(stats.outcomes).toEqual({
			recovered: 1,
			'side-stepped': 1,
			'side-step-failed': 1,
			standing: 1,
		});
		expect(stats.byModel).toEqual([
			{ key: '', count: 2, answered: 0 },
			{ key: 'opus', count: 2, answered: 2 },
		]);
		expect(stats.byCategory.map((group) => group.key)).toEqual(['', 'bio', 'cyber']);
		expect(stats.byAgent.map(({ name, count }) => [name, count])).toEqual([
			['Backend', 3],
			[null, 1],
		]);
		expect(stats.bySurface.map((group) => group.key)).toEqual(['chat', 'consult']);
	});

	it('rates only turns that were counted, from the day refusals were', () => {
		const { reasons, rateSince } = summarize({
			events: [
				event({ outcome: 'recovered' }),
				event({ surface: 'group-chat' }),
				event({ turnStartedAt: SINCE - DAY_MS }),
			],
			turns: [
				{ date: '2026-11-13', sessionId: 'a1', count: 150 },
				{ date: '2026-11-14', sessionId: 'a1', count: 50 },
			],
		});
		const stats = reasons['model-declined'];
		expect(stats.count).toBe(3);
		expect(stats.rate).toEqual({ refused: 1, turns: 200, percent: 0.5 });
		expect(stats.byDay.at(-1)).toMatchObject({
			date: '2026-11-14',
			rate: { refused: 1, turns: 50 },
		});
		// Recording began partway through the 12th, so the 13th is the first whole day.
		expect(rateSince).toBe('2026-11-13');
	});

	it('gives the day recording began, and every day before it, a count and no rate', () => {
		const { reasons, rateSince } = summarize({
			since: NOW,
			events: [event(), event({ turnStartedAt: NOW - 3 * DAY_MS })],
		});
		expect(reasons['model-declined']).toMatchObject({
			count: 2,
			rate: { refused: 0, turns: 0, percent: null },
		});
		expect(rateSince).toBe('2026-11-15');
	});

	it('counts one model once, with or without its context-window marker', () => {
		const { reasons } = summarize({
			events: [event({ model: 'claude-opus-5-5[1m]' }), event({ model: 'claude-opus-5-5' })],
		});
		expect(reasons['model-declined'].byModel).toEqual([
			{ key: 'claude-opus-5-5', count: 2, answered: 0 },
		]);
	});

	it('has a day for every day of an empty range, and no rate', () => {
		const stats = summarize().reasons['model-declined'];
		expect(stats).toMatchObject({ count: 0, rate: { percent: null }, byModel: [], byAgent: [] });
		expect(stats.byDay).toHaveLength(7);
	});
});

describe('formatRefusalRate', () => {
	it.each([
		[null, null],
		[0, '0%'],
		[0.04, '<0.1%'],
		[0.45, '0.5%'],
		[12.4, '12%'],
	])('%s reads %s', (percent, text) => {
		expect(formatRefusalRate({ refused: 0, turns: 0, percent })).toBe(text);
	});
});
