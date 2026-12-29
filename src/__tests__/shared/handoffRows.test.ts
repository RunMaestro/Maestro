import { describe, expect, it } from 'vitest';
import { isSettledHandoffRow, mergeHandoffRows } from '../../shared/handoffRows';

const row = (id: string, timestamp: number) => ({ id, timestamp });
const ids = (rows: { id: string }[]) => rows.map((entry) => entry.id);

describe('isSettledHandoffRow', () => {
	it.each([
		['a dispatch pill', { delegation: { kind: 'dispatch' } }, true],
		['an answered ask', { delegation: { kind: 'ask', status: 'done' } }, true],
		['an ask still waiting', { delegation: { kind: 'ask', status: 'pending' } }, false],
		['an @mention answer', { metadata: { crossAgent: { streaming: false } } }, true],
		[
			'an @mention answer still streaming',
			{ metadata: { crossAgent: { streaming: true } } },
			false,
		],
		['an ordinary reply', { source: 'stdout' }, false],
	])('%s', (_name, fields, expected) => {
		expect(isSettledHandoffRow({ ...row('r', 1), ...fields })).toBe(expected);
	});

	it('refuses a row it could not place or find again', () => {
		expect(isSettledHandoffRow({ id: '', timestamp: 1, delegation: {} })).toBe(false);
		expect(isSettledHandoffRow({ id: 'r', timestamp: NaN, delegation: {} })).toBe(false);
	});
});

describe('mergeHandoffRows', () => {
	it('puts each row back between the messages it came between', () => {
		const merged = mergeHandoffRows(
			[row('ask', 10), row('reply', 40)],
			[row('late', 50), row('b', 30), row('a', 20)]
		);
		expect(ids(merged)).toEqual(['ask', 'a', 'b', 'reply', 'late']);
	});

	it('returns the same list when it already holds every row', () => {
		const entries = [row('ask', 10), row('a', 20)];
		expect(mergeHandoffRows(entries, [row('a', 20)])).toBe(entries);
	});

	it('takes only the rows of the loaded stretch of time', () => {
		const merged = mergeHandoffRows(
			[row('m', 20)],
			[row('old', 5), row('in', 25), row('new', 40)],
			{
				since: 20,
				before: 40,
			}
		);
		expect(ids(merged)).toEqual(['m', 'in']);
	});
});
