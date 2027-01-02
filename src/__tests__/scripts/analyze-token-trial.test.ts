/**
 * The analysis that the protocol of the token savings trial fixes. What is tested
 * here is what a wrong rule would change in the report: which runs are compared,
 * what an interval stands on, and when a verdict is given.
 */

import { describe, expect, it } from 'vitest';
import {
	analyzeTrial,
	bootstrapMean,
	contrast,
	finishedRows,
	newcombe,
} from '../../../scripts/analyze-token-trial.mjs';

const RESAMPLES = 4_000;
const TASKS = Array.from({ length: 12 }, (_, at) => `task-${at}`);

const row = (task: string, arm: string, repetition: number, over: object = {}) => ({
	key: ['opus', task, repetition, arm].join('|'),
	model: 'opus',
	task,
	arm,
	repetition,
	set: 'free',
	outcome: 'pass',
	reason: null,
	costUsd: 1,
	requests: [
		{ input: 1, cacheWrite5m: 0, cacheWrite1h: 100, cacheRead: 50, output: 10, costUsd: 1 },
	],
	toolCalls: 1,
	repeatedReads: 0,
	retrievals: 0,
	blocksShortened: 0,
	wallMs: 1000,
	cliVersion: '1.0.0',
	...over,
});

/** Twenty repetitions of the control and of `compress`, with `over` on the second. */
const trial = (over: (task: number, repetition: number) => object) =>
	TASKS.flatMap((task, at) =>
		Array.from({ length: 20 }, (_, repetition) => [
			row(task, 'passthrough', repetition),
			row(task, 'compress', repetition, over(at, repetition)),
		]).flat()
	);

const compare = (rows: ReturnType<typeof row>[]) =>
	contrast(finishedRows(rows), {
		model: 'opus',
		arm: 'compress',
		sets: ['free'],
		resamples: RESAMPLES,
	})!;

describe('analyze-token-trial', () => {
	it('gives each task one vote, whatever it costs', () => {
		const rows = trial((task) => ({ costUsd: task < 6 ? 0.5 : 2 }));
		expect(compare(rows).costRatio.estimate).toBeCloseTo(1);
		expect(compare(rows).dollarRatio).toBeCloseTo(1.25);
	});

	it('calls a saving only when the whole interval is below the control', () => {
		const steady = compare(trial((task) => ({ costUsd: 0.8 + task * 0.005 })));
		expect(steady.costVerdict).toBe('cheaper');
		expect(steady.costRatio.high).toBeLessThan(1);

		const uneven = compare(trial((task) => ({ costUsd: task % 2 ? 0.6 : 1.4 })));
		expect(uneven.costRatio.estimate).toBeLessThan(1);
		expect(uneven.costVerdict).toBe('no clear difference');
	});

	it('gets no narrower from repetitions when tasks differ', () => {
		const cost = (task: number) => ({ costUsd: task % 2 ? 0.8 : 1.1 });
		const width = (rows: ReturnType<typeof row>[]) => {
			const { low, high } = compare(rows).costRatio;
			return high - low;
		};
		const all = trial(cost);
		expect(width(all)).toBeCloseTo(width(all.filter(({ repetition }) => repetition < 2)));
	});

	it('is not sure of quality only because every run passed', () => {
		const all = trial(() => ({}));
		expect(compare(all)).toMatchObject({ passed: 240, qualityVerdict: 'not inferior' });
		expect(compare(all).passDifference!.low).toBeLessThan(0);

		const few = compare(all.filter(({ repetition }) => repetition < 3));
		expect(few.qualityVerdict).toBe('not shown to be as good');
	});

	it('takes failures that sit in one task for the warning they are', () => {
		const spread = compare(trial((_, n) => (n === 0 ? { outcome: 'fail' } : {})));
		const clustered = compare(
			trial((task, n) => (task === 0 && n < 12 ? { outcome: 'fail' } : {}))
		);
		expect(clustered.passDifference!.estimate).toBeCloseTo(spread.passDifference!.estimate);
		expect(clustered.passDifference!.low).toBeLessThan(spread.passDifference!.low);
		expect(clustered.qualityVerdict).toBe('not shown to be as good');
	});

	it('leaves out a pair with a run that did not finish, and names the run', () => {
		const lost = { outcome: 'not-comparable', reason: 'timeout', costUsd: 50 };
		const rows = trial((task, n) => (task === 3 && n < 2 ? lost : {}));
		// The first of the two was tried again and ended.
		rows.push(row('task-3', 'compress', 0));
		expect(compare(rows)).toMatchObject({ pairs: 239, dollarRatio: 1 });
		expect(analyzeTrial(rows, { resamples: RESAMPLES }).notComparable).toEqual([
			{
				model: 'opus',
				arm: 'compress',
				attempts: 2,
				neverFinished: ['opus|task-3|1|compress'],
				reasons: ['timeout'],
			},
		]);
	});

	it('holds the kinds of task apart when it draws', () => {
		// Within a kind nothing varies, so no draw can move the mean.
		const kinds = [Array(6).fill(-0.3), Array(6).fill(0.1)];
		const { estimate, low, high } = bootstrapMean(kinds, {
			level: 0.99,
			studentized: false,
			resamples: 200,
		});
		expect([low, high]).toEqual([estimate, estimate]);
	});

	it("agrees with Newcombe's published example", () => {
		// Newcombe 1998, table II (a), method 10: 56/70 against 48/80.
		const { low, high } = newcombe(56, 70, 48, 80);
		expect(low).toBeCloseTo(0.0524, 4);
		expect(high).toBeCloseTo(0.3339, 4);
	});
});
