import { describe, it, expect } from 'vitest';
import {
	AUTO_RUN_ETA_MIN_TASKS,
	autoRunDocumentSegments,
	autoRunProgressPercent,
	autoRunTaskCounts,
	estimateAutoRunEta,
} from '../../shared/autorunProgress';

const MIN = 60_000;

describe('autoRunTaskCounts', () => {
	it('prefers the cross-document totals', () => {
		expect(
			autoRunTaskCounts({
				totalTasksAcrossAllDocs: 975,
				completedTasksAcrossAllDocs: 635,
				totalTasks: 975,
				completedTasks: 32,
			})
		).toEqual({ completed: 635, total: 975 });
	});

	it('falls back to the single-document counters when the totals are empty', () => {
		expect(
			autoRunTaskCounts({
				totalTasksAcrossAllDocs: 0,
				completedTasksAcrossAllDocs: 0,
				totalTasks: 5,
				completedTasks: 2,
			})
		).toEqual({ completed: 2, total: 5 });
	});
});

describe('autoRunProgressPercent', () => {
	const base = {
		totalTasksAcrossAllDocs: 0,
		completedTasksAcrossAllDocs: 0,
		totalTasks: 0,
		completedTasks: 0,
	};

	it('uses the cross-document totals', () => {
		expect(
			autoRunProgressPercent({
				...base,
				totalTasksAcrossAllDocs: 111,
				completedTasksAcrossAllDocs: 78,
			})
		).toBeCloseTo(70.27, 1);
	});

	it('falls back to the legacy single-document counters', () => {
		expect(autoRunProgressPercent({ ...base, totalTasks: 10, completedTasks: 5 })).toBe(50);
	});

	it('reports the goal percent in goal mode, clamped to 0-100', () => {
		expect(autoRunProgressPercent({ ...base, goalMode: true, goalProgress: 42 })).toBe(42);
		expect(autoRunProgressPercent({ ...base, goalMode: true, goalProgress: 140 })).toBe(100);
		expect(autoRunProgressPercent({ ...base, goalMode: true })).toBe(0);
	});

	it('is 0 when there are no tasks', () => {
		expect(autoRunProgressPercent(base)).toBe(0);
	});
});

describe('estimateAutoRunEta', () => {
	it('projects remaining time from the pace of tasks completed in this run', () => {
		const eta = estimateAutoRunEta({
			totalTasksAcrossAllDocs: 111,
			completedTasksAcrossAllDocs: 78,
			initialCompletedTasks: 0,
			activeElapsedMs: 78 * 14 * MIN,
		});

		expect(eta).toEqual({
			available: true,
			msPerTask: 14 * MIN,
			remainingTasks: 33,
			remainingMs: 33 * 14 * MIN,
		});
	});

	it('excludes tasks that were already checked when the run started from the pace', () => {
		// 10 pre-checked + 5 done in 50 minutes: pace is 10m/task, not 50/15.
		const eta = estimateAutoRunEta({
			totalTasksAcrossAllDocs: 20,
			completedTasksAcrossAllDocs: 15,
			initialCompletedTasks: 10,
			activeElapsedMs: 50 * MIN,
		});

		expect(eta.available && eta.msPerTask).toBe(10 * MIN);
		expect(eta.available && eta.remainingMs).toBe(50 * MIN);
	});

	it(`waits for ${AUTO_RUN_ETA_MIN_TASKS} tasks before estimating`, () => {
		expect(
			estimateAutoRunEta({
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 1,
				initialCompletedTasks: 0,
				activeElapsedMs: 5 * MIN,
			})
		).toEqual({ available: false, reason: 'warming-up', tasksUntilEstimate: 2 });
	});

	it('gives no estimate for a goal run', () => {
		expect(
			estimateAutoRunEta({
				goalMode: true,
				totalTasksAcrossAllDocs: 100,
				completedTasksAcrossAllDocs: 40,
				initialCompletedTasks: 0,
				activeElapsedMs: 60 * MIN,
			})
		).toEqual({ available: false, reason: 'goal' });
	});

	it('gives no estimate when the run carries no baseline (state from an older build)', () => {
		expect(
			estimateAutoRunEta({
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 8,
				activeElapsedMs: 60 * MIN,
			})
		).toEqual({ available: false, reason: 'no-baseline' });
	});

	it('reports zero remaining once every task is checked', () => {
		const eta = estimateAutoRunEta({
			totalTasksAcrossAllDocs: 5,
			completedTasksAcrossAllDocs: 5,
			initialCompletedTasks: 0,
			activeElapsedMs: 25 * MIN,
		});
		expect(eta.available && eta.remainingMs).toBe(0);
	});
});

describe('autoRunDocumentSegments', () => {
	const state = {
		documents: ['a', 'b', 'c'],
		currentDocumentIndex: 1,
		currentDocTasksTotal: 3,
		currentDocTasksCompleted: 1,
	};

	it('sizes each document by its task count and fills only past and current ones', () => {
		const counts = new Map([
			['a', { completed: 2, total: 2 }],
			['b', { completed: 2, total: 4 }],
			['c', { completed: 0, total: 6 }],
		]);
		const segments = autoRunDocumentSegments(state, counts);
		expect(segments.map((s) => s.weight)).toEqual([2, 4, 6]);
		expect(segments.map((s) => s.percent)).toEqual([100, 50, 0]);
		expect(segments.map((s) => s.isCurrent)).toEqual([false, true, false]);
	});

	it('trusts the run over the untouched original of a reset-on-completion document', () => {
		const counts = new Map([
			['a', { completed: 0, total: 2 }],
			['b', { completed: 0, total: 3 }],
		]);
		const [past, current] = autoRunDocumentSegments(state, counts);
		expect(past.percent).toBe(100);
		expect(current.tasks).toEqual({ completed: 1, total: 3 });
	});

	it('gives a document with no counts the average width', () => {
		const segments = autoRunDocumentSegments(state, new Map([['a', { completed: 5, total: 5 }]]));
		expect(segments[2]).toMatchObject({ weight: 4, percent: 0, tasks: null });
	});
});
