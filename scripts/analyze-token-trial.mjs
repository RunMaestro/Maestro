#!/usr/bin/env node
/**
 * The analysis of the token savings trial, as docs/research/token-savings-trial-protocol.md
 * fixes it. It was committed with the protocol, before the final data: do not change
 * a rule here to suit a result.
 *
 *   node scripts/analyze-token-trial.mjs <results.jsonl> [--json]
 *
 * The input is what `token-savings-trial-e2e.test.ts` writes, one `TrialRow` a line.
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const CONTROL = 'passthrough';
export const COST_LEVEL = 0.99;
export const QUALITY_LEVEL = 0.95;
/** An arm is not worse than the control when it loses fewer than this many of 1. */
export const QUALITY_MARGIN = 0.05;
export const RESAMPLES = 100_000;
const SEED = 20_261_230;

/** Every group of tasks a result is given for. The first is the primary one. */
export const GROUPS = [
	{ id: 'all-free', sets: ['free', 'session'] },
	{ id: 'short', sets: ['free'] },
	{ id: 'session', sets: ['session'] },
	{ id: 'fixed', sets: ['fixed'] },
];

// ------------------------------------------------------------------ statistics

const sum = (values) => values.reduce((total, value) => total + value, 0);
const mean = (values) => sum(values) / values.length;
const variance = (values) => {
	const center = mean(values);
	return sum(values.map((value) => (value - center) ** 2)) / (values.length - 1);
};

/** The same numbers for the same seed, so that a report can be made again. */
function seededRandom(seed) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
		return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
	};
}

const quantile = (sorted, share) =>
	sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(share * (sorted.length - 1))))];

/** The mean over all units, and its standard error with the strata held apart. */
function stratifiedMean(strata) {
	const units = sum(strata.map((stratum) => stratum.length));
	return {
		estimate: sum(strata.map(sum)) / units,
		error: Math.sqrt(
			sum(
				strata.map(
					(stratum) => (stratum.length / units) ** 2 * (variance(stratum) / stratum.length)
				)
			)
		),
	};
}

/**
 * The mean of `strata` (lists of one number per unit) with a bootstrap interval that
 * draws whole units, each stratum from itself. `studentized` divides each draw by its
 * own standard error: with a dozen units the plain interval is too narrow.
 */
export function bootstrapMean(strata, { level, studentized, resamples = RESAMPLES, seed = SEED }) {
	const { estimate, error } = stratifiedMean(strata);
	const random = seededRandom(seed);
	const draws = [];
	for (let n = 0; n < resamples; n++) {
		const drawn = stratifiedMean(
			strata.map((stratum) => stratum.map(() => stratum[Math.floor(random() * stratum.length)]))
		);
		if (!studentized) draws.push(drawn.estimate);
		// Every unit of the draw was the same one: it has no error to divide by.
		else if (drawn.error > 0) draws.push((drawn.estimate - estimate) / drawn.error);
	}
	draws.sort((a, b) => a - b);
	const tail = (1 - level) / 2;
	const [low, high] = [quantile(draws, tail), quantile(draws, 1 - tail)];
	if (!studentized) return { estimate, low, high };
	if (error === 0) return { estimate, low: estimate, high: estimate };
	return { estimate, low: estimate - high * error, high: estimate - low * error };
}

/** Wilson's interval for a share, at 95%. */
function wilson(passed, total) {
	const z = 1.959964;
	const share = passed / total;
	const center = (share + z ** 2 / (2 * total)) / (1 + z ** 2 / total);
	const half =
		(z * Math.sqrt((share * (1 - share)) / total + z ** 2 / (4 * total ** 2))) /
		(1 + z ** 2 / total);
	return [center - half, center + half];
}

/** Newcombe's 95% interval for `a` minus `b`. It keeps its width when every run passes. */
export function newcombe(passedA, totalA, passedB, totalB) {
	const [a, b] = [passedA / totalA, passedB / totalB];
	const [lowA, highA] = wilson(passedA, totalA);
	const [lowB, highB] = wilson(passedB, totalB);
	return {
		low: a - b - Math.hypot(a - lowA, highB - b),
		high: a - b + Math.hypot(highA - a, b - lowB),
	};
}

// -------------------------------------------------------------------- contrasts

/** Finished rows by key. A run that was not comparable has a later row, or none. */
export function finishedRows(rows) {
	return new Map(
		rows.filter((row) => row.outcome !== 'not-comparable').map((row) => [row.key, row])
	);
}

const keyOf = (row, arm) => [row.model, row.task, row.repetition, arm].join('|');

/** Every run of `arm` beside the control's run of the same task and repetition. */
function pairsOf(finished, { model, arm, sets }) {
	return [...finished.values()]
		.filter((row) => row.model === model && row.arm === arm && sets.includes(row.set))
		.map((row) => ({ row, control: finished.get(keyOf(row, CONTROL)) }))
		.filter(({ control }) => control);
}

const groupBy = (items, nameOf) => {
	const groups = new Map();
	for (const item of items) groups.set(nameOf(item), [...(groups.get(nameOf(item)) ?? []), item]);
	return [...groups.values()];
};

/** The mean of `value` for each task, one list of tasks for each set. */
const taskMeans = (pairs, value) =>
	groupBy(pairs, ({ row }) => row.set).map((ofSet) =>
		groupBy(ofSet, ({ row }) => row.task).map((ofTask) => mean(ofTask.map(value)))
	);

const passes = (rows) => rows.filter((row) => row.outcome === 'pass').length;

/** `arm` against the control on one group of tasks, or null when there is no pair. */
export function contrast(finished, { model, arm, sets, resamples }) {
	const pairs = pairsOf(finished, { model, arm, sets });
	if (pairs.length < 2) return null;
	const logRatio = ({ row, control }) => Math.log(row.costUsd / control.costUsd);
	const tasks = new Set(pairs.map(({ row }) => row.task)).size;
	// The fixed session is one script: its runs are the units, and the interval holds for it alone.
	const byRun = tasks === 1;
	const cost = bootstrapMean(byRun ? [pairs.map(logRatio)] : taskMeans(pairs, logRatio), {
		level: COST_LEVEL,
		studentized: true,
		resamples,
	});
	const ratio = {
		estimate: Math.exp(cost.estimate),
		low: Math.exp(cost.low),
		high: Math.exp(cost.high),
	};
	const result = {
		model,
		arm,
		tasks,
		pairs: pairs.length,
		costRatio: ratio,
		costVerdict: ratio.high < 1 ? 'cheaper' : ratio.low > 1 ? 'dearer' : 'no clear difference',
		dollarRatio:
			sum(pairs.map(({ row }) => row.costUsd)) / sum(pairs.map(({ control }) => control.costUsd)),
	};
	// The checker of the fixed session says whether the script was kept, not whether it went well.
	if (byRun) {
		return {
			...result,
			passed: null,
			controlPassed: null,
			passDifference: null,
			qualityVerdict: null,
		};
	}

	const passed = passes(pairs.map(({ row }) => row));
	const controlPassed = passes(pairs.map(({ control }) => control));
	const byTask = bootstrapMean(
		taskMeans(
			pairs,
			({ row, control }) => Number(row.outcome === 'pass') - Number(control.outcome === 'pass')
		),
		{ level: QUALITY_LEVEL, studentized: false, resamples }
	);
	const byShare = newcombe(passed, pairs.length, controlPassed, pairs.length);
	const low = Math.min(byTask.low, byShare.low);
	return {
		...result,
		passed,
		controlPassed,
		passDifference: {
			estimate: (passed - controlPassed) / pairs.length,
			low,
			high: Math.max(byTask.high, byShare.high),
		},
		qualityVerdict: low > -QUALITY_MARGIN ? 'not inferior' : 'not shown to be as good',
	};
}

const MEASURES = {
	costUsd: (row) => row.costUsd,
	requests: (row) => row.requests.length,
	input: (row) => sum(row.requests.map((request) => request.input)),
	cacheWrite5m: (row) => sum(row.requests.map((request) => request.cacheWrite5m)),
	cacheWrite1h: (row) => sum(row.requests.map((request) => request.cacheWrite1h)),
	cacheRead: (row) => sum(row.requests.map((request) => request.cacheRead)),
	output: (row) => sum(row.requests.map((request) => request.output)),
	toolCalls: (row) => row.toolCalls,
	repeatedReads: (row) => row.repeatedReads,
	retrievals: (row) => row.retrievals,
	blocksShortened: (row) => row.blocksShortened,
	wallSeconds: (row) => row.wallMs / 1000,
};

/** The mean of every measure for each model, group of tasks and arm. */
function measureMeans(finished, { model, arm, sets }) {
	const rows = [...finished.values()].filter(
		(row) => row.model === model && row.arm === arm && sets.includes(row.set)
	);
	if (rows.length === 0) return null;
	return {
		model,
		arm,
		runs: rows.length,
		passed: passes(rows),
		...Object.fromEntries(Object.entries(MEASURES).map(([name, of]) => [name, mean(rows.map(of))])),
	};
}

/** The whole report on the rows of one results file. */
export function analyzeTrial(rows, { resamples } = {}) {
	const finished = finishedRows(rows);
	const unique = (nameOf) => [...new Set(rows.map(nameOf))].sort();
	const [models, arms] = [unique((row) => row.model), unique((row) => row.arm)];
	const cells = models.flatMap((model) => arms.map((arm) => ({ model, arm })));
	return {
		cliVersions: unique((row) => row.cliVersion),
		runs: finished.size,
		groups: GROUPS.map(({ id, sets }) => ({
			id,
			contrasts: cells
				.filter(({ arm }) => arm !== CONTROL)
				.map((cell) => contrast(finished, { ...cell, sets, resamples }))
				.filter(Boolean),
			measures: cells.map((cell) => measureMeans(finished, { ...cell, sets })).filter(Boolean),
		})),
		// Every attempt that could not be used, also one that a later attempt replaced.
		notComparable: cells
			.map(({ model, arm }) => {
				const lost = rows.filter(
					(row) => row.model === model && row.arm === arm && row.outcome === 'not-comparable'
				);
				return {
					model,
					arm,
					attempts: lost.length,
					neverFinished: [...new Set(lost.map((row) => row.key))].filter(
						(key) => !finished.has(key)
					),
					reasons: [...new Set(lost.map((row) => String(row.reason).slice(0, 120)))],
				};
			})
			.filter(({ attempts }) => attempts > 0),
	};
}

// --------------------------------------------------------------------- printing

const table = (head, rows) =>
	[head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');

const range = ({ estimate, low, high }, show) =>
	`${show(estimate)} (${show(low)} to ${show(high)})`;

function printReport(report) {
	console.log(`${report.runs} finished runs, CLI ${report.cliVersions.join(', ')}`);
	for (const { id, contrasts, measures } of report.groups) {
		if (measures.length === 0) continue;
		console.log(`\n## ${id}\n`);
		console.log(
			table(
				[
					'Model',
					'Arm',
					'Tasks',
					'Pairs',
					'Cost ratio (99%)',
					'Cost',
					'Dollars',
					'Pass difference, points (95%)',
					'Quality',
				],
				contrasts.map((item) => [
					item.model,
					item.arm,
					item.tasks,
					item.pairs,
					range(item.costRatio, (value) => value.toFixed(3)),
					item.costVerdict,
					item.dollarRatio.toFixed(3),
					item.passDifference
						? range(item.passDifference, (value) => (value * 100).toFixed(1))
						: '-',
					item.qualityVerdict ?? '-',
				])
			)
		);
		const names = Object.keys(MEASURES);
		console.log('');
		console.log(
			table(
				['Model', 'Arm', 'Pass', ...names],
				measures.map((item) => [
					item.model,
					item.arm,
					`${item.passed}/${item.runs}`,
					...names.map((name) =>
						name === 'costUsd' ? item[name].toFixed(4) : String(Math.round(item[name] * 100) / 100)
					),
				])
			)
		);
	}
	console.log('\n## not comparable\n');
	console.log(report.notComparable.length ? JSON.stringify(report.notComparable, null, 2) : 'none');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	const [file] = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
	if (!file) {
		console.error('Usage: node scripts/analyze-token-trial.mjs <results.jsonl> [--json]');
		process.exit(2);
	}
	const rows = readFileSync(file, 'utf-8')
		.split('\n')
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line));
	const report = analyzeTrial(rows);
	if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
	else printReport(report);
}
