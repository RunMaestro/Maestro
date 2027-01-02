import { describe, expect, it } from 'vitest';
import {
	PARKED_TRANSCRIPT_VERSION,
	describeParkedRows,
	isTranscriptParked,
	readParkedTranscript,
	tabFirstLogAt,
	tabHasTranscript,
	tabLastLogAt,
	unparkedTab,
	withParkedRows,
	type ParkedTranscript,
} from '../../shared/parkedTranscript';

const row = (id: string, timestamp: number, text = id) => ({ id, timestamp, source: 'user', text });

const marker = (over: Partial<ParkedTranscript> = {}): ParkedTranscript => ({
	v: PARKED_TRANSCRIPT_VERSION,
	file: 'agent/tab.0123456789abcdef.json',
	sha256: 'a'.repeat(64),
	bytes: 10,
	parkedAt: 50,
	...describeParkedRows([row('a', 1), row('b', 2)]),
	...over,
});

describe('a parked tab is never an empty one', () => {
	it('has a conversation, and its dates, with no rows in memory', () => {
		const tab = { logs: [], parkedTranscript: marker() };
		expect(tabHasTranscript(tab)).toBe(true);
		expect(tabFirstLogAt(tab)).toBe(1);
		expect(tabLastLogAt(tab)).toBe(2);
		expect(tabLastLogAt({ ...tab, logs: [row('c', 9)] })).toBe(9);
	});

	it('keeps the hand-offs its rows record', () => {
		const handOff = { ...row('b', 2), delegation: { kind: 'dispatch', toSessionId: 'peer' } };
		expect(describeParkedRows([row('a', 1), handOff]).dispatches).toEqual([
			{ toSessionId: 'peer', at: 2 },
		]);
		expect(describeParkedRows([row('a', 1)])).not.toHaveProperty('dispatches');
	});

	it('stays parked behind a marker this build cannot read', () => {
		for (const parkedTranscript of [marker({ v: 99 }), marker({ sha256: 'nope' }), {}, 'x']) {
			const tab = { logs: [], parkedTranscript };
			expect(readParkedTranscript(tab)).toBeNull();
			expect(isTranscriptParked(tab)).toBe(true);
			expect(tabHasTranscript(tab)).toBe(true);
		}
	});

	it('is blank only with no rows and no marker', () => {
		expect(tabHasTranscript({ logs: [] })).toBe(false);
		expect(tabLastLogAt({ logs: [] })).toBeUndefined();
	});
});

describe('withParkedRows', () => {
	const file = [row('a', 1), row('b', 2)];

	it('adds rows that arrived while parked after the rows of the file', () => {
		expect(withParkedRows(file, [row('c', 3)]).map((r) => r.id)).toEqual(['a', 'b', 'c']);
	});

	it("takes the tab's version of a row both have, in the file's place", () => {
		expect(withParkedRows(file, [row('a', 1, 'edited')])).toEqual([
			row('a', 1, 'edited'),
			row('b', 2),
		]);
	});

	it('puts older rows that came in later back in time order', () => {
		expect(withParkedRows(file, [row('early', 0)]).map((r) => r.id)).toEqual(['early', 'a', 'b']);
	});

	it('leaves out a row deleted while parked', () => {
		expect(withParkedRows(file, [], ['a']).map((r) => r.id)).toEqual(['b']);
	});
});

it('unparking drops the marker and keeps every other field', () => {
	const tab = { id: 't', name: 'Kept', logs: [row('c', 3)], parkedTranscript: marker() };
	expect(unparkedTab(tab, [row('a', 1), row('b', 2)])).toEqual({
		id: 't',
		name: 'Kept',
		logs: [row('a', 1), row('b', 2), row('c', 3)],
	});
});
