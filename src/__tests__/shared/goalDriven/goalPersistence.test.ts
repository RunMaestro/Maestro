/**
 * Tests for goal run persistence: the bounds, the deadline a run starts with,
 * and the brief the agent reads while the window is open.
 *
 * @file src/shared/goalDriven/goalPersistence.ts
 */

import { describe, it, expect } from 'vitest';
import {
	GOAL_PERSIST_MAX_DAYS,
	GOAL_PERSIST_MIN_DAYS,
	describeGoalPersistence,
	formatGoalPersistenceBrief,
	goalPersistDaysProblem,
	isGoalPersisting,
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

describe('goalPersistDaysProblem', () => {
	it('accepts off and whole days inside the bounds', () => {
		expect(goalPersistDaysProblem(undefined)).toBeUndefined();
		expect(goalPersistDaysProblem(null)).toBeUndefined();
		expect(goalPersistDaysProblem(GOAL_PERSIST_MIN_DAYS)).toBeUndefined();
		expect(goalPersistDaysProblem(GOAL_PERSIST_MAX_DAYS)).toBeUndefined();
	});

	it('refuses fractions, values outside the bounds, and non-numbers', () => {
		for (const bad of [0, GOAL_PERSIST_MAX_DAYS + 1, 2.5, -1, Number.NaN, '3']) {
			expect(goalPersistDaysProblem(bad)).toMatch(/whole number of days/);
		}
	});
});

describe('resolveGoalPersistence', () => {
	it('returns a config without persistence untouched (same object)', () => {
		const cfg = config();
		expect(resolveGoalPersistence(cfg, NOW)).toBe(cfg);
	});

	it('fixes the deadline from the days and drops the iteration cap', () => {
		const resolved = resolveGoalPersistence(config({ persistDays: 3 }), NOW);
		expect(resolved.persistUntil).toBe(NOW + 3 * DURATION_MS.day);
		expect(resolved.maxIterations).toBeNull();
	});

	it('keeps a deadline a resumed run already carries', () => {
		const cfg = config({ persistDays: 3, persistUntil: NOW + 5, maxIterations: null });
		expect(resolveGoalPersistence(cfg, NOW + 10 * DURATION_MS.day)).toBe(cfg);
	});

	it('treats out-of-bounds days from a stored config as off', () => {
		const cfg = config({ persistDays: 30 });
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
	it('names the days and the deadline, or nothing when off', () => {
		expect(describeGoalPersistence(config())).toBeNull();
		expect(describeGoalPersistence(config({ persistDays: 1, persistUntil: NOW }))).toMatch(
			/^1 day, until /
		);
	});
});

describe('formatGoalPersistenceBrief', () => {
	it('tells the agent the run will not end on what it reports while the window is open', () => {
		const brief = formatGoalPersistenceBrief(
			config({ persistDays: 2, persistUntil: NOW + 2 * DURATION_MS.day }),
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
