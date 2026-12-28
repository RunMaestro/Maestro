/**
 * Tests for `listUncheckedTaskTexts()` and `firstMarkdownHeading()` in
 * shared/markdownTaskScan.ts: the names the Auto Run programme prints for
 * tasks a run left undone, and for the documents it worked.
 */

import { describe, it, expect } from 'vitest';
import {
	countMarkdownTasks,
	firstMarkdownHeading,
	listUncheckedTaskTexts,
	uncheckAllTasks,
} from '../../shared/markdownTaskScan';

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
