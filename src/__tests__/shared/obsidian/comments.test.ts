/** What `stripObsidianComments` hides from a reader, and what it must never touch. */

import { describe, expect, it } from 'vitest';
import { stripObsidianComments } from '../../../shared/obsidian/comments';

const strip = (...lines: string[]) => stripObsidianComments(lines.join('\n')).split('\n');

describe('stripObsidianComments', () => {
	it('removes inline comments, and the spaces a comment leaves at the end of a line', () => {
		expect(strip('a %%x%% b %%y%% c', 'end  %%x%%')).toEqual(['a  b  c', 'end']);
	});

	it('blanks a comment over many lines without moving a line, fences inside it included', () => {
		expect(strip('before %%', 'secret', '```js', 'run()', '```', '%% after', 'last')).toEqual([
			'before',
			'',
			'',
			'',
			'',
			' after',
			'last',
		]);
	});

	it('leaves frontmatter, fenced code, and code spans alone', () => {
		const source = [
			'---',
			'a: "%%x%%"',
			'---',
			'`%%x%%` and ``a ` %%x%%``',
			'```mermaid',
			'%% a mermaid comment',
			'%% another',
			'```',
		];
		expect(strip(...source)).toEqual(source);
	});

	it('leaves a mark with no partner visible', () => {
		expect(strip('100%% sure', 'text')).toEqual(['100%% sure', 'text']);
	});
});
