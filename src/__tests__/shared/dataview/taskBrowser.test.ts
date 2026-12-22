import { describe, expect, it } from 'vitest';
import {
	TASK_BROWSER_DUE_RANGES,
	TASK_BROWSER_GROUPS,
	TASK_BROWSER_SORTS,
	TASK_BROWSER_STATUSES,
	buildTaskBrowserQuery,
	isTaskBrowserChoice,
	taskBrowserQueryBlock,
} from '../../../shared/dataview/taskBrowser';
import { translateTasksQuery } from '../../../shared/dataview/tasksQuery';

describe('buildTaskBrowserQuery', () => {
	it('defaults to open tasks by due date, grouped by file', () => {
		expect(buildTaskBrowserQuery()).toBe(
			['not done', 'sort by due', 'sort by path', 'group by filename'].join('\n')
		);
	});

	it('keeps the default for a field passed as undefined (an unset CLI flag)', () => {
		expect(buildTaskBrowserQuery({ sort: undefined, group: undefined, status: 'done' })).toBe(
			['done', 'sort by due', 'sort by path', 'group by filename'].join('\n')
		);
	});

	it('emits only instructions the Tasks translator supports, for every filter combination', () => {
		for (const status of TASK_BROWSER_STATUSES) {
			for (const due of TASK_BROWSER_DUE_RANGES) {
				for (const group of TASK_BROWSER_GROUPS) {
					for (const sort of TASK_BROWSER_SORTS) {
						const query = buildTaskBrowserQuery({
							status,
							due,
							group,
							sort,
							text: 'rent',
							path: 'Finance/',
							tag: '#bills',
						});
						expect(translateTasksQuery(query).unsupported, query).toEqual([]);
					}
				}
			}
		}
	});

	it('keeps typed text to one instruction, with no placeholder that drops the filter', () => {
		const query = buildTaskBrowserQuery({ text: 'pay {{query.file.path}}\nnot done\r\nnow' });
		expect(query.split('\n')).toContain('description includes pay query.file.path not done now');
		expect(translateTasksQuery(query).unsupported).toEqual([]);
	});

	it('quotes typed text safely in the DQL it becomes', () => {
		const { dql } = translateTasksQuery(buildTaskBrowserQuery({ text: 'say "hi" \\ bye' }));
		expect(dql).toContain('icontains(text, "say \\"hi\\" \\\\ bye")');
	});

	it('skips blank text filters and the "all" and "any" choices', () => {
		const query = buildTaskBrowserQuery({ status: 'all', due: 'any', group: 'none', text: '  ' });
		expect(query).toBe(['sort by due', 'sort by path'].join('\n'));
	});

	it('does not repeat the path sort', () => {
		expect(buildTaskBrowserQuery({ sort: 'path' }).match(/sort by path/g)).toHaveLength(1);
	});
});

describe('isTaskBrowserChoice', () => {
	it('accepts only listed values', () => {
		expect(isTaskBrowserChoice(TASK_BROWSER_STATUSES, 'done')).toBe(true);
		expect(isTaskBrowserChoice(TASK_BROWSER_STATUSES, 'Done')).toBe(false);
		expect(isTaskBrowserChoice(TASK_BROWSER_STATUSES, undefined)).toBe(false);
	});
});

describe('taskBrowserQueryBlock', () => {
	it('fences the query as a tasks block', () => {
		expect(taskBrowserQueryBlock('not done')).toBe('```tasks\nnot done\n```');
	});
});
