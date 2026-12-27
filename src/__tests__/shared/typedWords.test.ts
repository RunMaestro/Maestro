import { describe, expect, it } from 'vitest';
import { typedFields, typedWordsOf } from '../../shared/typedWords';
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

	it('comes back with the chat after a restart', () => {
		const rows = toSessionHistoryMessages('t', [
			{ id: 'a', source: 'user', text: 'Merge it.', timestamp: 1, typed: true },
			{ id: 'b', source: 'user', text: 'Merge it.', timestamp: 2 },
		]);
		expect(rows.map(({ typed }) => typed)).toEqual([true, undefined]);
	});
});
