import { describe, it, expect } from 'vitest';
import {
	findOccurrence,
	isWholeWord,
	moveRangesHorizontally,
	normalizeRanges,
	planMultiRangeEdit,
	wordRangeAt,
} from '../../../renderer/utils/occurrenceSelection';

describe('wordRangeAt', () => {
	it('finds the word touching the position on either side', () => {
		expect(wordRangeAt('foo bar', 0)).toEqual({ from: 0, to: 3 });
		expect(wordRangeAt('foo bar', 3)).toEqual({ from: 0, to: 3 });
		expect(wordRangeAt('foo bar', 5)).toEqual({ from: 4, to: 7 });
	});

	it('treats letters, digits, and underscores as word characters, Unicode included', () => {
		expect(wordRangeAt('a snake_case1 b', 4)).toEqual({ from: 2, to: 13 });
		expect(wordRangeAt('x café y', 3)).toEqual({ from: 2, to: 6 });
	});

	it('returns null between non-word characters', () => {
		expect(wordRangeAt('a  b', 2)).toBeNull();
		expect(wordRangeAt('', 0)).toBeNull();
	});
});

describe('isWholeWord', () => {
	it('is true only for a range that is exactly one word', () => {
		expect(isWholeWord('foo bar', { from: 0, to: 3 })).toBe(true);
		expect(isWholeWord('foo bar', { from: 0, to: 2 })).toBe(false);
		expect(isWholeWord('foo bar', { from: 0, to: 7 })).toBe(false);
	});
});

describe('findOccurrence', () => {
	// id at 0, "width" holds id at 4, id at 9, "idle" at 12, id at 17.
	const text = 'id width id idle id';

	it('finds the next match after the anchor, inside words when not whole-word', () => {
		const taken = [{ from: 0, to: 2 }];
		expect(findOccurrence(text, 'id', taken[0], taken, 'next', false)).toEqual({ from: 4, to: 6 });
	});

	it('skips matches inside longer words when matching whole words', () => {
		const taken = [{ from: 0, to: 2 }];
		expect(findOccurrence(text, 'id', taken[0], taken, 'next', true)).toEqual({ from: 9, to: 11 });
	});

	it('finds the previous match before the anchor', () => {
		const taken = [{ from: 17, to: 19 }];
		expect(findOccurrence(text, 'id', taken[0], taken, 'previous', true)).toEqual({
			from: 9,
			to: 11,
		});
	});

	it('wraps around the end and the start', () => {
		const last = [{ from: 17, to: 19 }];
		expect(findOccurrence(text, 'id', last[0], last, 'next', true)).toEqual({ from: 0, to: 2 });
		const first = [{ from: 0, to: 2 }];
		expect(findOccurrence(text, 'id', first[0], first, 'previous', true)).toEqual({
			from: 17,
			to: 19,
		});
	});

	it('skips ranges already selected and returns null when every match is taken', () => {
		const taken = [
			{ from: 0, to: 2 },
			{ from: 9, to: 11 },
		];
		expect(findOccurrence(text, 'id', taken[0], taken, 'next', true)).toEqual({ from: 17, to: 19 });
		const all = [...taken, { from: 17, to: 19 }];
		expect(findOccurrence(text, 'id', all[2], all, 'next', true)).toBeNull();
		expect(findOccurrence(text, 'id', all[0], all, 'previous', true)).toBeNull();
	});

	it('searches from the anchor, not from the last range in the text', () => {
		// The user added 2-3 with Cmd+Shift+D from 10-11; Cmd+D from 2-3 must
		// not jump past the unselected match at 6.
		const t = 'a x b x c x';
		const taken = [
			{ from: 2, to: 3 },
			{ from: 10, to: 11 },
		];
		expect(findOccurrence(t, 'x', taken[0], taken, 'next', false)).toEqual({ from: 6, to: 7 });
	});

	it('returns null for an empty query', () => {
		expect(findOccurrence('abc', '', { from: 1, to: 1 }, [], 'next', false)).toBeNull();
	});
});

describe('normalizeRanges', () => {
	it('sorts and drops duplicates', () => {
		expect(
			normalizeRanges([
				{ from: 5, to: 5 },
				{ from: 1, to: 2 },
				{ from: 5, to: 5 },
			])
		).toEqual([
			{ from: 1, to: 2 },
			{ from: 5, to: 5 },
		]);
	});
});

describe('planMultiRangeEdit', () => {
	const ranges = [
		{ from: 0, to: 3 },
		{ from: 8, to: 11 },
	];

	it('replaces every range in one contiguous span', () => {
		const plan = planMultiRangeEdit('foo bar foo!', ranges, { kind: 'insert', text: 'qux' });
		expect(plan).toEqual({ from: 0, to: 11, insert: 'qux bar qux', carets: [3, 11] });
	});

	it('inserts one text per range when given a list', () => {
		const plan = planMultiRangeEdit('foo bar foo', ranges, { kind: 'insert', text: ['a', 'b'] });
		expect(plan?.insert).toBe('a bar b');
		expect(plan?.carets).toEqual([1, 7]);
	});

	it('Backspace deletes the selections, then the character before each caret', () => {
		const text = 'foo bar foo';
		expect(planMultiRangeEdit(text, ranges, { kind: 'deleteBackward' })).toEqual({
			from: 0,
			to: 11,
			insert: ' bar ',
			carets: [0, 5],
		});
		const carets = [
			{ from: 3, to: 3 },
			{ from: 11, to: 11 },
		];
		const plan = planMultiRangeEdit(text, carets, { kind: 'deleteBackward' });
		expect(plan).toEqual({ from: 2, to: 11, insert: ' bar fo', carets: [2, 9] });
	});

	it('forward delete removes the character after each caret', () => {
		const carets = [
			{ from: 0, to: 0 },
			{ from: 4, to: 4 },
		];
		const plan = planMultiRangeEdit('foo bar', carets, { kind: 'deleteForward' });
		expect(plan).toEqual({ from: 0, to: 5, insert: 'oo ', carets: [0, 3] });
	});

	it('deletes a whole surrogate pair, never half of one', () => {
		const text = 'a😀b';
		const plan = planMultiRangeEdit(text, [{ from: 3, to: 3 }], { kind: 'deleteBackward' });
		expect(plan).toEqual({ from: 1, to: 3, insert: '', carets: [1] });
	});

	it('keeps adjacent carets from deleting the same character twice', () => {
		const carets = [
			{ from: 1, to: 1 },
			{ from: 2, to: 2 },
		];
		const plan = planMultiRangeEdit('abc', carets, { kind: 'deleteBackward' });
		expect(plan).toEqual({ from: 0, to: 2, insert: '', carets: [0, 0] });
	});

	it('returns null when nothing changes', () => {
		expect(planMultiRangeEdit('abc', [{ from: 0, to: 0 }], { kind: 'deleteBackward' })).toBeNull();
		expect(planMultiRangeEdit('abc', [], { kind: 'insert', text: 'x' })).toBeNull();
	});
});

describe('moveRangesHorizontally', () => {
	it('collapses selections to their start or end', () => {
		const ranges = [
			{ from: 0, to: 3 },
			{ from: 8, to: 11 },
		];
		expect(moveRangesHorizontally('foo bar foo', ranges, 'left')).toEqual([
			{ from: 0, to: 0 },
			{ from: 8, to: 8 },
		]);
		expect(moveRangesHorizontally('foo bar foo', ranges, 'right')).toEqual([
			{ from: 3, to: 3 },
			{ from: 11, to: 11 },
		]);
	});

	it('moves carets one character, clamped to the text', () => {
		const carets = [
			{ from: 0, to: 0 },
			{ from: 3, to: 3 },
		];
		expect(moveRangesHorizontally('abc', carets, 'left')).toEqual([
			{ from: 0, to: 0 },
			{ from: 2, to: 2 },
		]);
		expect(moveRangesHorizontally('abc', carets, 'right')).toEqual([
			{ from: 1, to: 1 },
			{ from: 3, to: 3 },
		]);
	});
});
