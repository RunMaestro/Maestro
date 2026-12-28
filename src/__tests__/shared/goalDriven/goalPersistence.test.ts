/**
 * Tests for goal run persistence: the bounds, the deadline a run starts with,
 * and the brief the agent reads while the window is open.
 *
 * @file src/shared/goalDriven/goalPersistence.ts
 */

import { describe, it, expect } from 'vitest';
import {
	GOAL_PERSIST_HOURS_STEPS,
	describeGoalPersistence,
	formatGoalPersistHours,
	formatGoalPersistShort,
	formatGoalPersistenceBrief,
	goalPersistHoursProblem,
	isGoalPersisting,
	parseGoalPersistWindow,
	resolveGoalPersistence,
} from '../../../shared/goalDriven/goalPersistence';
import { DURATION_MS } from '../../../shared/duration';
import type { GoalRunConfig } from '../../../shared/goalDriven/types';

const NOW = 1_800_000_000_000;

const config = (overrides: Partial<GoalRunConfig> = {}): GoalRunConfig => ({
	goal: 'Ship the feature',
	exitCriteria: '',
	maxIterations: 10,
	...overrides,
});

describe('goalPersistHoursProblem', () => {
	it('accepts off and every step, sub-day hours through seven days', () => {
		expect(goalPersistHoursProblem(undefined)).toBeUndefined();
		expect(goalPersistHoursProblem(null)).toBeUndefined();
		for (const hours of GOAL_PERSIST_HOURS_STEPS) {
			expect(goalPersistHoursProblem(hours)).toBeUndefined();
		}
		expect(GOAL_PERSIST_HOURS_STEPS.slice(0, 4)).toEqual([6, 12, 18, 24]);
		expect(GOAL_PERSIST_HOURS_STEPS.at(-1)).toBe(168);
	});

	it('refuses hours between steps, values outside the ladder, and non-numbers', () => {
		for (const bad of [0, 5, 30, 169, 6.5, -6, Number.NaN, '6']) {
			expect(goalPersistHoursProblem(bad)).toMatch(/6h, 12h, 18h, 1d/);
		}
	});
});

describe('parseGoalPersistWindow', () => {
	it('reads hours and days as hours', () => {
		expect(parseGoalPersistWindow('6h')).toBe(6);
		expect(parseGoalPersistWindow('18h')).toBe(18);
		expect(parseGoalPersistWindow('1d')).toBe(24);
		expect(parseGoalPersistWindow('24h')).toBe(24);
		expect(parseGoalPersistWindow('7d')).toBe(168);
	});

	it('returns null for text that is not a whole-hour duration', () => {
		for (const bad of ['3', 'three days', '90m', '']) {
			expect(parseGoalPersistWindow(bad)).toBeNull();
		}
	});
});

describe('formatGoalPersistHours / formatGoalPersistShort', () => {
	it('names sub-day steps in hours and the rest in days', () => {
		expect(formatGoalPersistHours(6)).toBe('6 hours');
		expect(formatGoalPersistHours(24)).toBe('1 day');
		expect(formatGoalPersistHours(72)).toBe('3 days');
		expect(GOAL_PERSIST_HOURS_STEPS.map(formatGoalPersistShort)).toEqual([
			'6h',
			'12h',
			'18h',
			'1d',
			'2d',
			'3d',
			'4d',
			'5d',
			'6d',
			'7d',
		]);
	});
});

describe('resolveGoalPersistence', () => {
	it('returns a config without persistence untouched (same object)', () => {
		const cfg = config();
		expect(resolveGoalPersistence(cfg, NOW)).toBe(cfg);
	});

	it('fixes the deadline from the hours and drops the iteration cap', () => {
		const resolved = resolveGoalPersistence(config({ persistHours: 6 }), NOW);
		expect(resolved.persistUntil).toBe(NOW + 6 * DURATION_MS.hour);
		expect(resolved.maxIterations).toBeNull();
	});

	it('keeps a deadline a resumed run already carries', () => {
		const cfg = config({ persistHours: 72, persistUntil: NOW + 5, maxIterations: null });
		expect(resolveGoalPersistence(cfg, NOW + 10 * DURATION_MS.day)).toBe(cfg);
	});

	it('treats an off-ladder value from a stored config as off', () => {
		const cfg = config({ persistHours: 30 });
		expect(resolveGoalPersistence(cfg, NOW)).toBe(cfg);
	});
});

describe('isGoalPersisting', () => {
	it('is true only before the deadline', () => {
		const cfg = config({ persistUntil: NOW + 1 });
		expect(isGoalPersisting(cfg, NOW)).toBe(true);
		expect(isGoalPersisting(cfg, NOW + 1)).toBe(false);
		expect(isGoalPersisting(config(), NOW)).toBe(false);
	});
});

describe('describeGoalPersistence', () => {
	it('names the window and the deadline, or nothing when off', () => {
		expect(describeGoalPersistence(config())).toBeNull();
		expect(describeGoalPersistence(config({ persistHours: 24, persistUntil: NOW }))).toMatch(
			/^1 day, until /
		);
		expect(describeGoalPersistence(config({ persistHours: 12, persistUntil: NOW }))).toMatch(
			/^12 hours, until /
		);
	});
});

describe('formatGoalPersistenceBrief', () => {
	it('tells the agent the run will not end on what it reports while the window is open', () => {
		const brief = formatGoalPersistenceBrief(
			config({ persistHours: 48, persistUntil: NOW + 2 * DURATION_MS.day }),
			NOW
		);
		expect(brief).toContain('### Persistence window');
		expect(brief).toContain('does not end when you report the goal complete');
		expect(brief).toContain('2 days');
	});

	it('is empty when persistence is off or the window has closed', () => {
		expect(formatGoalPersistenceBrief(config(), NOW)).toBe('');
		expect(formatGoalPersistenceBrief(config({ persistUntil: NOW }), NOW)).toBe('');
	});
});
