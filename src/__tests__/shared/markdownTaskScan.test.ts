/**
 * Tests for shared/markdownTaskScan: the text of the tasks an Auto Run dispatch
 * will work (what model routing reads), and `listUncheckedTaskTexts()` and
 * `firstMarkdownHeading()`: the names the Auto Run programme prints for tasks a
 * run left undone, and for the documents it worked.
 */

import { describe, it, expect } from 'vitest';

import {
	autoRunRoutingPrompt,
	countMarkdownTasks,
	firstMarkdownHeading,
	listUncheckedTaskTexts,
	nextUncheckedTaskTexts,
	uncheckAllTasks,
} from '../../shared/markdownTaskScan';

const DOCUMENT = [
	'# Phase 2',
	'',
	'<!-- MAESTRO:MODEL tier="low" -->',
	'',
	'- [x] Survey the call sites',
	'  - twelve of them',
	'- [ ] Rename `formatDate` to `formatDay` <!-- MAESTRO:MODEL effort="low" -->',
	'  - update the three callers',
	'  - keep the old name as an alias',
	'',
	'  > Note from the survey: one caller is in a test helper.',
	'- [ ] Design the migration',
	'',
	'## Later',
	'',
	'Some prose that belongs to no task.',
	'',
	'* [ ] Ship it',
].join('\n');

describe('nextUncheckedTaskTexts', () => {
	it('reads the next unchecked task with the lines under it, and no checkbox', () => {
		expect(nextUncheckedTaskTexts(DOCUMENT)).toEqual([
			[
				'Rename `formatDate` to `formatDay`',
				'  - update the three callers',
				'  - keep the old name as an alias',
				'',
				'  > Note from the survey: one caller is in a test helper.',
			].join('\n'),
		]);
	});

	it('steps over checked tasks and what is written under them', () => {
		expect(nextUncheckedTaskTexts(DOCUMENT)[0]).not.toContain('twelve of them');
		expect(nextUncheckedTaskTexts(DOCUMENT)[0]).not.toContain('Survey');
	});

	it('drops HTML comments, so a marker is never part of what a task says', () => {
		expect(nextUncheckedTaskTexts(DOCUMENT, 3).join('\n')).not.toContain('MAESTRO');
	});

	it('stops a task at the next task and at a heading', () => {
		expect(nextUncheckedTaskTexts(DOCUMENT, 3)).toEqual([
			expect.stringContaining('Rename'),
			'Design the migration',
			'Ship it',
		]);
	});

	it('returns as many tasks as were asked for, in order', () => {
		expect(nextUncheckedTaskTexts(DOCUMENT, 2)).toHaveLength(2);
		expect(nextUncheckedTaskTexts(DOCUMENT, 99)).toHaveLength(3);
	});

	it('ignores a task written inside a code fence', () => {
		const fenced = ['```markdown', '- [ ] an example', '```', '- [ ] the real one'].join('\n');
		expect(nextUncheckedTaskTexts(fenced)).toEqual(['the real one']);
	});

	it('finds nothing in a document with no unchecked task', () => {
		expect(nextUncheckedTaskTexts('- [x] done\n\nprose')).toEqual([]);
		expect(nextUncheckedTaskTexts('')).toEqual([]);
	});
});

describe('autoRunRoutingPrompt', () => {
	it('is the one next task in task mode', () => {
		expect(autoRunRoutingPrompt(DOCUMENT, 1)).toBe(nextUncheckedTaskTexts(DOCUMENT)[0]);
	});

	it('is the tasks of the segment in document mode, a blank line apart', () => {
		expect(autoRunRoutingPrompt(DOCUMENT, 2).endsWith('\n\nDesign the migration')).toBe(true);
	});

	it('is every task left when no count is given', () => {
		expect(autoRunRoutingPrompt(DOCUMENT).endsWith('\n\nShip it')).toBe(true);
	});

	it('is empty for a document with nothing left to do', () => {
		expect(autoRunRoutingPrompt('- [x] done')).toBe('');
	});
});

describe('listUncheckedTaskTexts', () => {
	it('lists each unchecked task text, in document order, without the box', () => {
		const doc = [
			'# Release',
			'- [x] Tag the build',
			'- [ ] Publish the changelog',
			'* [ ]   Tell support  ',
			'+ [ ] Close the milestone',
		].join('\n');
		expect(listUncheckedTaskTexts(doc)).toEqual([
			'Publish the changelog',
			'Tell support',
			'Close the milestone',
		]);
	});

	it('ignores tasks inside a code fence, matching the task counter', () => {
		const doc = ['- [ ] Real task', '```md', '- [ ] Example in a fence', '```'].join('\n');
		expect(listUncheckedTaskTexts(doc)).toEqual(['Real task']);
		expect(countMarkdownTasks(doc).unchecked).toBe(1);
	});

	it('lists nothing for a finished document', () => {
		expect(listUncheckedTaskTexts('- [x] done\n- [X] also done')).toEqual([]);
	});
});

describe('firstMarkdownHeading', () => {
	it('prefers the first top-level heading, past front matter and a fence', () => {
		const doc = [
			'---',
			'title: ignored',
			'---',
			'## Overview',
			'```md',
			'# Not this one',
			'```',
			'# Harness Deep Dives ##',
			'# Later',
		].join('\n');
		expect(firstMarkdownHeading(doc)).toBe('Harness Deep Dives');
	});

	it('falls back to the first heading of any level, and to nothing', () => {
		expect(firstMarkdownHeading('intro\n### Tasks\n## More')).toBe('Tasks');
		expect(firstMarkdownHeading('- [ ] just a task\n#hashtag')).toBeUndefined();
	});
});

describe('forEachMarkdownLine', () => {
	it('closes a fence only on a line with nothing but the marker and trailing whitespace', () => {
		const doc = ['~~~text', '~~~literal', '- [ ] Example', '~~~ \t', '- [ ] Ship'].join('\n');
		expect(listUncheckedTaskTexts(doc)).toEqual(['Ship']);
	});
});

describe('fences forEachMarkdownLine recognises', () => {
	const tasksIn = (...lines: string[]) => listUncheckedTaskTexts(lines.join('\n'));

	it.each([
		['- ```sh', '  ', '```'],
		['1. ```sh', '   ', '```'],
		['- - ~~~', '    ', '~~~'],
	])('reads the tasks after a block opened by %j', (open, indent, close) => {
		const doc = [open, `${indent}- [ ] example`, `${indent}${close}`, '- [ ] Ship'];
		expect(tasksIn(...doc)).toEqual(['Ship']);
	});

	it('ends a block left open in a list item where the item ends', () => {
		expect(tasksIn('- ```md', '  - [ ] example', '', '- [ ] Ship')).toEqual(['Ship']);
		expect(tasksIn('-\t```md', '\t- [ ] example', '- [ ] Ship')).toEqual(['Ship']);
		// Outside a list, an open block runs to the end of the document.
		expect(tasksIn('```md', '- [ ] example', '', '- [ ] Ship')).toEqual([]);
	});

	it('does not close a block on a line that mixes both fence characters', () => {
		expect(tasksIn('```', '```~', '- [ ] example', '```', '- [ ] Ship')).toEqual(['Ship']);
	});

	it('does not open a block on inline code that starts a line', () => {
		expect(tasksIn('```npm test``` runs the suite', '- [ ] Ship')).toEqual(['Ship']);
	});
});

describe('uncheckAllTasks', () => {
	it('unticks every checked form, and leaves fenced examples and line endings as written', () => {
		const doc = '- [x] a\r\n* [X] b\n+ [✓] c\r```md\n- [x] example\n```\n  - [✔] d\n- [ ] e';
		expect(uncheckAllTasks(doc)).toBe(
			'- [ ] a\r\n* [ ] b\n+ [ ] c\r```md\n- [x] example\n```\n  - [ ] d\n- [ ] e'
		);
	});
});
