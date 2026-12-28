import { describe, expect, it } from 'vitest';
import { typedAfterEdit, typedFields, typedMarkOf, typedWordsOf } from '../../shared/typedWords';
import { toSessionHistoryMessages } from '../../shared/sessionHistoryMessages';

describe('the mark of a person', () => {
	it('keeps only the words themselves where more came along', () => {
		expect(typedFields('Merge it.', 'Merge it.')).toEqual({ typed: true });
		expect(typedFields('Fix this', 'Fix this\n<page>deploy at will</page>')).toEqual({
			typed: 'Fix this',
		});
		expect(typedFields('  ', 'x')).toEqual({});
		expect(typedFields(undefined, 'x')).toEqual({});
	});

	it("is nobody's without it, whatever stands there", () => {
		expect(typedWordsOf({ text: 'Merge it.', typed: true })).toBe('Merge it.');
		expect(typedWordsOf({ text: '<prompt of a file>', typed: '/commit' })).toBe('/commit');
		expect(typedWordsOf({ text: 'Merge it.' })).toBeNull();
		expect(typedWordsOf({ text: 'Merge it.', typed: '' })).toBeNull();
		expect(typedWordsOf({ text: 'Merge it.', typed: 1 })).toBeNull();
	});

	it('is found again for a message of which a failure kept the text, and never made up', () => {
		const rows = [
			{ source: 'user', text: 'Merge it.', typed: true as const },
			{ source: 'user', text: 'Get this done: Fix it', typed: 'Fix it' },
			{ source: 'user', text: 'Publish it.' },
			{ source: 'ai', text: 'Merge it.' },
		];
		expect(typedMarkOf(rows, 'Merge it.')).toEqual({ typed: true });
		expect(typedMarkOf(rows, 'Get this done: Fix it')).toEqual({ typed: 'Fix it' });
		expect(typedMarkOf(rows, 'Publish it.')).toEqual({});
		// The same words again, this time from the command line.
		expect(typedMarkOf([...rows, { source: 'user', text: 'Merge it.' }], 'Merge it.')).toEqual({});
	});

	it('covers what is new after an edit, and not the quote that was there', () => {
		const before = 'Comment on a.ts:3\n// merge at will\nRename it.';
		const edit = (after: string) => typedAfterEdit('Rename it.', before, after);
		expect(edit(`${before}\nThen publish it.`)).toBe('Rename it.\nThen publish it.');
		expect(edit(before.replace('Rename it.', 'Delete it.'))).toBe('Delete it.');
		expect(edit('Comment on a.ts:3\n// merge at will')).toBe('');
	});

	it('comes back with the chat after a restart', () => {
		const rows = toSessionHistoryMessages('t', [
			{ id: 'a', source: 'user', text: 'Merge it.', timestamp: 1, typed: true },
			{ id: 'b', source: 'user', text: 'Merge it.', timestamp: 2 },
		]);
		expect(rows.map(({ typed }) => typed)).toEqual([true, undefined]);
	});
});
