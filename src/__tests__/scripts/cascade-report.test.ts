/**
 * @file cascade-report.test.ts
 * @description Guards what the cascade's report says while it runs, when it ends, and when it stops.
 */

import { describe, expect, it } from 'vitest';
import { newRun, reportBlocks, runNotes } from '../../../scripts/lib/cascade-report.mjs';

const T0 = Date.UTC(2026, 11, 24, 12);
const HOUR = 60 * 60 * 1000;
const pr = (number: number, extra = {}) => ({
	number,
	title: `PR ${number}`,
	url: `https://example.com/pull/${number}`,
	...extra,
});
const noPrs = { merged: [], declined: [], held: [] };

function finishedRun() {
	const run = newRun(['main', 'rc'], T0);
	for (const stage of run.stages) {
		Object.assign(stage, { status: 'done', startedAt: T0, endedAt: T0 + HOUR });
	}
	run.endedAt = T0 + 2 * HOUR + 5 * 60_000;
	return run;
}
const find = (blocks: any[], kind: string) => blocks.find((block) => block.kind === kind);
const prTable = (blocks: any[]) => blocks[blocks.length - 1].content as string;

describe('reportBlocks', () => {
	it('shows what each stage is doing while it runs, and no verdict yet', () => {
		const run = newRun(['main', 'rc'], T0);
		Object.assign(run.stages[0], { status: 'active', startedAt: T0, activity: 'Running /commit' });
		const blocks = reportBlocks(run);
		expect(find(blocks, 'callout')).toBeUndefined();
		expect(find(blocks, 'steps').items).toEqual([
			{ title: 'main', text: 'Running /commit', status: 'active' },
			{ title: 'rc', text: '' },
		]);
	});

	it('leads with the reason when a stage stopped, and names what was not reached', () => {
		const run = newRun(['main', 'rc', 'edge'], T0);
		Object.assign(run.stages[0], { status: 'done', startedAt: T0, endedAt: T0 });
		Object.assign(run.stages[1], { status: 'error', startedAt: T0, endedAt: T0 });
		Object.assign(run, { endedAt: T0, problem: 'rc has 2 unpushed commit(s)\n  at stack' });
		expect(reportBlocks(run)[0]).toEqual({
			kind: 'callout',
			color: 'error',
			title: 'rc has 2 unpushed commit(s)',
			text: 'Not reached: edge. The next run picks up at rc.',
		});
	});

	it('counts the PRs and the time when it is done', () => {
		const run = finishedRun();
		run.stages[1].prs = {
			merged: [pr(1), pr(2)],
			declined: [pr(3)],
			held: [pr(4, { hold: 'conflicts' })],
		};
		const [verdict, stats] = reportBlocks(run) as any[];
		expect(verdict.color).toBe('success');
		expect(stats.cards.map((card: any) => card.displayValue ?? card.value)).toEqual([
			'2 h 5 min',
			2,
			2,
		]);
		expect(prTable(reportBlocks(run))).toContain('Held: conflicts');
	});

	it('leaves the PR table out when there were none', () => {
		expect(reportBlocks(finishedRun()).at(-1)?.kind).toBe('steps');
	});

	it('lets nothing in a PR title act as Markdown', () => {
		const run = finishedRun();
		const title = '![x](http://evil/x.png) | <b>new</b>\n| row';
		run.stages[0].prs = { ...noPrs, held: [pr(9, { title, hold: 'outside contributor' })] };
		const table = prTable(reportBlocks(run));
		expect(table.split('\n')).toHaveLength(3);
		expect(table).not.toMatch(/!\[|<b|\]\(http:/);
	});

	it('does not turn the brackets of a PR title into math delimiters', () => {
		const run = finishedRun();
		const title = 'feat(cue): keep [draft] tabs, $$x$$';
		run.stages[0].prs = { ...noPrs, held: [pr(9, { title, hold: 'conflicts' })] };
		const row = prTable(reportBlocks(run)).split('\n')[2];
		expect(row).not.toMatch(/\\|\$/);
		const shown = row.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
		expect(shown).toContain(`| ${title} |`);
	});
});

describe('a retry', () => {
	it('still reports the PRs that the earlier attempt merged', () => {
		const first = newRun(['main', 'rc'], T0);
		first.stages[1].prs = { merged: [pr(1)], declined: [pr(2)], held: [] };
		const retry = newRun(['main', 'rc'], T0 + HOUR, first);
		expect(retry.stages[1].prs).toEqual({ ...noPrs, merged: [pr(1)] });
	});
});

describe('runNotes', () => {
	it('lists the PRs, then the leftovers, and skips quiet branches', () => {
		const run = finishedRun();
		run.stages[1].prs = { ...noPrs, merged: [pr(1)] };
		run.stages[0].notes = ['main has newer work that is not included'];
		expect(runNotes(run)).toEqual(['rc: merged #1.', 'main has newer work that is not included']);
	});
});
