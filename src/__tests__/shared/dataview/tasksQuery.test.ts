/**
 * Obsidian Tasks queries (src/shared/dataview/tasksQuery.ts): `translateTasksQuery` turns a `tasks`
 * fence into a `TASK` query, and the vendored engine runs it over a real index built from a small
 * temp vault. Each case checks WHICH tasks come back and in what order, since a translation that
 * parses can still mean something else (a sort that silently ran in reverse shipped once).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DateTime } from 'luxon';

import {
	executeDql,
	parseQuery,
	parseTasksPluginSettings,
	tasksUnsupportedWarning,
	translateTasksQuery,
	type DataviewResult,
	type TasksPluginSettings,
} from '../../../shared/dataview';
import { createLocalVaultFs } from '../../../main/dataview/vault-fs';
import { VaultIndex } from '../../../main/dataview/vault-index';

const THIS_PATH = 'Investments/🎛️ Investments Dashboard.md';
const NO_SETTINGS: TasksPluginSettings = { globalFilter: '', globalQuery: '' };

/** A day relative to today, in the local zone Dataview's `date(today)` uses. */
function day(offset: number): string {
	return DateTime.local().plus({ days: offset }).toISODate()!;
}

let tempDir: string;
let index: VaultIndex;

beforeAll(async () => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataview-tasks-'));
	const write = (relPath: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(tempDir, relPath)), { recursive: true });
		fs.writeFileSync(path.join(tempDir, relPath), text);
	};
	write(THIS_PATH, '# Dash\n\n- [ ] dashboard own task\n');
	write(
		'Investments/House.md',
		[
			'# Repairs',
			'',
			`- [ ] fix roof 📅 ${day(3)}`,
			`- [x] paid tax ✅ ${day(-1)}`,
			'- [-] cancelled thing',
			`- [ ] sell car ⏫ 📅 ${day(30)}`,
			'',
		].join('\n')
	);
	write('Investments/sub/Stocks.md', '- [ ] rebalance #money\n');
	write('Body/Gym.md', '- [ ] lift\n');
	write('templates/Investments tmpl.md', '- [ ] template task\n');
	index = new VaultIndex(createLocalVaultFs(tempDir), { onWarning: () => {}, watch: false });
	await index.scan();
});

afterAll(async () => {
	await index.dispose();
	fs.rmSync(tempDir, { recursive: true, force: true });
});

/** The task texts a Tasks query returns, in order, group headings dropped. */
async function run(source: string, settings: TasksPluginSettings = NO_SETTINGS): Promise<string[]> {
	const { dql } = translateTasksQuery(source, settings);
	expect(parseQuery(dql).successful).toBe(true);
	const result: DataviewResult = await executeDql(dql, THIS_PATH, index);
	if (result.kind !== 'task')
		throw new Error(`expected a task result, got ${JSON.stringify(result)}`);
	const flatten = (rows: unknown[]): string[] =>
		rows.flatMap((row) => {
			const record = row as { rows?: unknown[]; text?: string };
			return record.rows ? flatten(record.rows) : [String(record.text)];
		});
	return flatten(result.groups as unknown[]);
}

describe('translateTasksQuery over a real index', () => {
	it('answers the Investments dashboard query: not done, under this note root, not a dashboard', async () => {
		const source = [
			'not done',
			'path includes {{query.file.root}}',
			'',
			'# a comment',
			"filter by function !task.file.filename.includes('Dashboard')",
		].join('\n');
		expect((await run(source)).sort()).toEqual([
			'fix roof 📅 ' + day(3),
			'rebalance #money',
			'sell car ⏫ 📅 ' + day(30),
		]);
	});

	it('counts cancelled tasks as done, as Obsidian Tasks does', async () => {
		expect((await run('done')).sort()).toEqual(['cancelled thing', 'paid tax ✅ ' + day(-1)]);
		expect(await run('not done')).not.toContain('cancelled thing');
	});

	it('sorts ascending by default, descending on reverse, and keeps tasks with no date last', async () => {
		// Regression: every non-priority sort once came out descending.
		expect(await run('not done\nsort by due\nsort by description')).toEqual([
			'fix roof 📅 ' + day(3),
			'sell car ⏫ 📅 ' + day(30),
			'dashboard own task',
			'lift',
			'rebalance #money',
			'template task',
		]);
		expect((await run('not done\nsort by due reverse')).slice(0, 2)).toEqual([
			'sell car ⏫ 📅 ' + day(30),
			'fix roof 📅 ' + day(3),
		]);
		expect(await run('not done\nhas due date\nsort by description reverse')).toEqual([
			'sell car ⏫ 📅 ' + day(30),
			'fix roof 📅 ' + day(3),
		]);
	});

	it('sorts priority highest first', async () => {
		expect((await run('not done\nsort by priority'))[0]).toBe('sell car ⏫ 📅 ' + day(30));
		expect(await run('priority is high')).toEqual(['sell car ⏫ 📅 ' + day(30)]);
	});

	it('filters due dates by relative and absolute ranges', async () => {
		expect(await run('due before in two weeks')).toEqual(['fix roof 📅 ' + day(3)]);
		expect((await run('due after today')).sort()).toEqual([
			'fix roof 📅 ' + day(3),
			'sell car ⏫ 📅 ' + day(30),
		]);
		expect(await run(`due on ${day(30)}`)).toEqual(['sell car ⏫ 📅 ' + day(30)]);
		expect(await run('not done\nno due date\nsort by description')).toEqual([
			'dashboard own task',
			'lift',
			'rebalance #money',
			'template task',
		]);
	});

	it('combines filters with boolean operators', async () => {
		expect((await run('(tags include #money) OR (path includes Body)')).sort()).toEqual([
			'lift',
			'rebalance #money',
		]);
		// `templates/Investments tmpl.md` has "Investments" in its path, so NOT drops its task too.
		expect(await run('not done\nNOT (path includes Investments)\nsort by description')).toEqual([
			'lift',
		]);
	});

	it('applies limit and the first group by', async () => {
		expect(await run('not done\nsort by description\nlimit 2')).toEqual([
			'dashboard own task',
			'fix roof 📅 ' + day(3),
		]);
		expect(await run('not done\nsort by description\nlimit to 1 tasks')).toEqual([
			'dashboard own task',
		]);
		expect(await run('not done\ngroup by filename')).toHaveLength(6);
	});

	it('applies the vault global query unless the block ignores it, and the global filter always', async () => {
		const settings: TasksPluginSettings = {
			globalFilter: '',
			globalQuery: 'path does not include "templates/"\nshow edit button',
		};
		expect(await run('not done', settings)).not.toContain('template task');
		expect(await run('ignore global query\npath includes templates', settings)).toEqual([
			'template task',
		]);
		expect(await run('not done', { globalFilter: '#money', globalQuery: '' })).toEqual([
			'rebalance #money',
		]);
	});
});

describe('translateTasksQuery output', () => {
	it('skips layout lines silently and reports instructions it cannot translate', () => {
		const translation = translateTasksQuery(
			'not done\nshort mode\nhide backlink\nshow tree\nexplain\nsort by urgency',
			NO_SETTINGS
		);
		expect(translation.unsupported).toEqual(['sort by urgency']);
		expect(tasksUnsupportedWarning(translation.unsupported)).toContain('sort by urgency');
	});

	it('quotes text arguments so a quote or backslash cannot break out of the string', () => {
		const { dql } = translateTasksQuery('description includes say "hi" \\ bye', NO_SETTINGS);
		expect(parseQuery(dql).successful).toBe(true);
		expect(dql).toContain('say \\"hi\\" \\\\ bye');
	});

	it('reports a filter by function it cannot read instead of running part of it', () => {
		const translation = translateTasksQuery('filter by function task.urgency > 3', NO_SETTINGS);
		expect(translation.unsupported).toEqual(['filter by function task.urgency > 3']);
	});
});

describe('parseTasksPluginSettings', () => {
	it('reads the global filter and query from the plugin data.json', () => {
		expect(
			parseTasksPluginSettings({ globalFilter: '#task', globalQuery: 'not done', other: 1 })
		).toEqual({ globalFilter: '#task', globalQuery: 'not done' });
	});

	it('falls back to no global filter or query for anything else', () => {
		expect(parseTasksPluginSettings(null)).toEqual(NO_SETTINGS);
		expect(parseTasksPluginSettings({ globalFilter: 3 })).toEqual(NO_SETTINGS);
	});
});
