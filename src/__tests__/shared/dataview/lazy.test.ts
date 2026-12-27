/**
 * Tests for list items that load on demand: the lazy properties (src/shared/dataview/lazy.ts), and a query
 * engine run that must not load the lists of a page unless the query reads them.
 */

import { describe, it, expect, vi } from 'vitest';

import {
	PageIndex,
	VaultPaths,
	createLinkResolver,
	executeDql,
	finishLists,
	finishPage,
	parseRawPage,
	type PageMetadata,
} from '../../../shared/dataview';
import { copyProperties, defineLazyProperty } from '../../../shared/dataview/lazy';

describe('lazy properties', () => {
	it('computes once, keeps its place among the keys, and stays unread through a copy', () => {
		const compute = vi.fn(() => [1]);
		const source: Record<string, unknown> = { a: 1, lists: undefined, z: 2 };
		defineLazyProperty(source, 'lists', compute);
		const copy = copyProperties(
			copyProperties(source, (value) => value),
			(value) => value
		);
		expect(Object.keys(copy)).toEqual(['a', 'lists', 'z']);
		expect(compute).not.toHaveBeenCalled();

		expect(copy.lists).toBe(source.lists);
		expect(compute).toHaveBeenCalledTimes(1);
	});

	it('takes an assignment on one object and leaves its copies alone', () => {
		const source: Record<string, unknown> = {};
		defineLazyProperty(source, 'lists', () => [1]);
		const copy = copyProperties(source, (value) => value);
		source.lists = [2];
		expect(source).toEqual({ lists: [2] });
		expect(copyProperties(source, (value) => value)).toEqual({ lists: [2] });
		expect(copy.lists).toEqual([1]);
	});
});

describe('queries over pages whose lists load on demand', () => {
	const FILES: Record<string, string> = {
		'Tasks.md': '- [ ] do [[Notes]]\n\t- detail\n#a #b',
		'Notes.md': '- only\n- bullets\n#a',
	};

	/** The files as an index, eager or with every list load recorded in `loads`. */
	class TestIndex extends PageIndex {
		constructor(loads: string[] | null) {
			super(async () => '');
			const files = Object.keys(FILES);
			this.prefix = new VaultPaths(files, []);
			const resolver = createLinkResolver(files);
			const parse = (path: string): PageMetadata =>
				parseRawPage({ path, content: FILES[path], ctime: 1000, mtime: 2000, size: 1 });
			for (const path of files) {
				if (!loads) {
					this.indexPage(path, finishPage(parse(path), resolver));
					continue;
				}
				const { lists, ...head } = parse(path);
				const page = finishPage(head, resolver, {
					listCount: lists.length,
					taskCount: lists.filter((item) => item.task).length,
					load: () => {
						loads.push(path);
						return finishLists(path, parse(path).lists, resolver);
					},
				});
				this.indexPage(path, page);
			}
		}
	}

	it.each([
		['fields only', 'TABLE file.tags SORT file.path', []],
		['a FLATTEN that copies rows', 'TABLE t FLATTEN file.tags AS t SORT file.path, t', []],
		['tasks', 'TASK', ['Tasks.md']],
		['every list', 'TABLE file.lists.text SORT file.path', ['Notes.md', 'Tasks.md']],
	])(
		'answers %s as loaded pages do, loading only what it reads',
		async (_what, query, expected) => {
			const loads: string[] = [];
			const lazy = await executeDql(query, '', new TestIndex(loads));
			expect(lazy.kind).not.toBe('error');
			expect(lazy).toEqual(await executeDql(query, '', new TestIndex(null)));
			expect([...new Set(loads)].sort()).toEqual(expected);
		}
	);
});
