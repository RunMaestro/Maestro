import { describe, it, expect } from 'vitest';
import type { SeasonReviewStats } from '../../shared/seasonReview';
import { planSeasonReview, type SeasonReviewPlan } from '../../shared/seasonReviewPlan';
import { BUSY_SEASON, NEWCOMER_SEASON, SOLO_SEASON } from '../fixtures/seasonReviewStats';

const figures = (plan: SeasonReviewPlan) => [
	...plan.arrivals,
	...plan.headline,
	plan.loud.day,
	plan.loud.second,
	plan.solo,
	...plan.tools,
	plan.climax.first,
	plan.climax.second,
];

describe('planSeasonReview', () => {
	const seasons: Array<[string, SeasonReviewStats]> = [
		['a full year', BUSY_SEASON],
		['one agent, half a year, no Auto Run', SOLO_SEASON],
		['three days in December', NEWCOMER_SEASON],
	];

	it.each(seasons)('fills every scene for %s', (_name, stats) => {
		const plan = planSeasonReview(stats);
		expect(plan.cast.length).toBeGreaterThan(0);
		expect(plan.tools.length).toBeGreaterThan(0);
		expect(plan.persona.lines.length).toBeGreaterThan(0);
		for (const figure of figures(plan)) {
			expect(figure.unit, figure.key).toBeTruthy();
			if (typeof figure.value === 'number') expect(figure.value, figure.key).toBeGreaterThan(0);
			else expect(figure.value, figure.key).toBeTruthy();
		}
		expect(JSON.stringify(plan)).not.toMatch(/NaN|Infinity|undefined|null hours/);
	});

	it.each(seasons)('shows no figure twice for %s', (_name, stats) => {
		const keys = figures(planSeasonReview(stats)).map((figure) => figure.key);
		expect(new Set(keys).size).toBe(keys.length);
	});

	it('gives the same user the same film every time', () => {
		expect(planSeasonReview(BUSY_SEASON)).toEqual(planSeasonReview({ ...BUSY_SEASON }));
	});

	it('leaves Auto Run out of the climax when there was none', () => {
		expect(planSeasonReview(BUSY_SEASON).climax.kind).toBe('auto-run');
		const plan = planSeasonReview(SOLO_SEASON);
		expect(plan.climax.kind).toBe('nightly');
		expect(JSON.stringify(plan)).not.toContain('Auto Run');
	});

	it('casts different films for different seasons', () => {
		const personas = [BUSY_SEASON, SOLO_SEASON, NEWCOMER_SEASON].map(
			(stats) => planSeasonReview(stats).persona.id
		);
		expect(new Set(personas).size).toBe(3);
	});

	it('addresses someone without a leaderboard name as Maestro', () => {
		expect(planSeasonReview(SOLO_SEASON).billing).toEqual({
			conductedBy: 'you',
			address: 'Maestro',
		});
	});

	it('never mentions money or tokens', () => {
		for (const [, stats] of seasons) {
			expect(JSON.stringify(planSeasonReview(stats))).not.toMatch(/\$|cost|token/i);
		}
	});
});
