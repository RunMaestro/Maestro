/**
 * The one rule a message's Delete follows on every machine: which entries leave, how a tab names
 * them for its clients, and how a client drops them from what it drew.
 */

import { describe, expect, it } from 'vitest';
import {
	MAX_DELETED_ENTRY_IDS,
	messageDeletionSpan,
	normalizeMessageDeleteResult,
	parseMessageDeleteRequest,
	withDeletedEntryIds,
	withoutDeletedEntries,
} from '../../shared/messageDeletion';

describe('messageDeletionSpan', () => {
	const logs = [
		{ id: 'u1', source: 'user' },
		{ id: 't1', source: 'tool' },
		{ id: 'a1', source: 'ai' },
		{ id: 'u2', source: 'user' },
		{ id: 'a2', source: 'ai' },
	];

	it('runs from the message to the next message the person sent', () => {
		expect(messageDeletionSpan(logs, 0)).toEqual({ from: 0, to: 3 });
	});

	it('runs to the end for the last message', () => {
		expect(messageDeletionSpan(logs, 3)).toEqual({ from: 3, to: 5 });
	});
});

describe('withDeletedEntryIds', () => {
	it('adds each id once, newest last, and reads a malformed list as empty', () => {
		expect(withDeletedEntryIds(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
		expect(withDeletedEntryIds('not a list', ['x'])).toEqual(['x']);
		expect(withDeletedEntryIds([1, '', 'ok'], [])).toEqual(['ok']);
	});

	it('keeps only the newest ids past the bound', () => {
		const old = Array.from({ length: MAX_DELETED_ENTRY_IDS }, (_, i) => `old-${i}`);
		const next = withDeletedEntryIds(old, ['new']);
		expect(next).toHaveLength(MAX_DELETED_ENTRY_IDS);
		expect(next[0]).toBe('old-1');
		expect(next[next.length - 1]).toBe('new');
	});
});

describe('withoutDeletedEntries', () => {
	const logs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

	it('drops the named entries', () => {
		expect(withoutDeletedEntries(logs, ['b'])).toEqual([{ id: 'a' }, { id: 'c' }]);
	});

	it('returns the same array when none of them is there, so a caller sees no change', () => {
		expect(withoutDeletedEntries(logs, ['z'])).toBe(logs);
		expect(withoutDeletedEntries(logs, undefined)).toBe(logs);
	});
});

describe('the delete_message wire', () => {
	it('reads a request and refuses one that names no message', () => {
		expect(parseMessageDeleteRequest({ sessionId: ' a1 ', tabId: 't1', messageId: 'm1' })).toEqual({
			ok: true,
			request: { action: 'delete', sessionId: 'a1', tabId: 't1', messageId: 'm1' },
		});
		expect(parseMessageDeleteRequest({ sessionId: 'a1', tabId: 't1' })).toEqual({
			ok: false,
			error: 'Deleting a message requires a messageId',
		});
	});

	it('reads a malformed answer as a failed delete, never as done', () => {
		expect(normalizeMessageDeleteResult(null).success).toBe(false);
		expect(normalizeMessageDeleteResult({ success: 'yes' })).toEqual({
			success: false,
			error: 'The message was not deleted',
		});
		expect(normalizeMessageDeleteResult({ success: true, removedIds: ['m1', 7] })).toEqual({
			success: true,
			removedIds: ['m1'],
		});
	});
});
