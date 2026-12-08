import { describe, it, expect } from 'vitest';
import {
	MAX_PERSISTED_SESSION_LOGS,
	mergeDeferredItems,
	mergeDeferredLogs,
	trimPersistedLogs,
	trimPersistedTabLogs,
} from '../../shared/deferredSessionContent';

describe('mergeDeferredLogs', () => {
	it('puts older leftover rows from a phone before the host window, so the cap drops them', () => {
		// Seen in the field: the host held turns from 17:20 on; a phone that slept
		// at 17:19 still held 17:08-17:19. Appending put that stale tail after the
		// final answer, and the 100-row cut then dropped real turns.
		const host = [3, 4, 5].map((t) => ({ id: `host-${t}`, timestamp: t }));
		const phone = [1, 2].map((t) => ({ id: `phone-${t}`, timestamp: t }));
		expect(mergeDeferredLogs(host, phone).map((log) => log.id)).toEqual([
			'phone-1',
			'phone-2',
			'host-3',
			'host-4',
			'host-5',
		]);
		expect(mergeDeferredLogs(host, phone, 3).map((log) => log.id)).toEqual([
			'host-3',
			'host-4',
			'host-5',
		]);
	});
});

type Item = { id?: string; v: number };
const keyOf = (item: Item) => item.id;

describe('mergeDeferredItems', () => {
	it('keeps stored order, replaces matching keys in place, and appends new ones', () => {
		const merged = mergeDeferredItems<Item>(
			[
				{ id: 'a', v: 1 },
				{ id: 'b', v: 1 },
			],
			[
				{ id: 'b', v: 2 },
				{ id: 'c', v: 1 },
			],
			keyOf
		);
		expect(merged).toEqual([
			{ id: 'a', v: 1 },
			{ id: 'b', v: 2 },
			{ id: 'c', v: 1 },
		]);
	});

	it('appends keyless items rather than collapsing them', () => {
		expect(mergeDeferredItems<Item>([{ v: 1 }], [{ v: 2 }], keyOf)).toEqual([{ v: 1 }, { v: 2 }]);
	});

	it('keeps the newest entries when a limit applies', () => {
		const merged = mergeDeferredItems(['a', 'b'], ['c'], (s) => s, 2);
		expect(merged).toEqual(['b', 'c']);
	});

	it('treats missing sides as empty', () => {
		expect(mergeDeferredItems<Item>(undefined, undefined, keyOf)).toEqual([]);
	});
});

describe('trimPersistedLogs', () => {
	const row = (id: string, source: string) => ({ id, source });
	const ids = (logs: { id: string }[]) => logs.map((log) => log.id);

	it('returns the same array when it is within the limit', () => {
		const logs = [row('u1', 'user'), row('t1', 'tool')];
		expect(trimPersistedLogs(logs, 2)).toBe(logs);
	});

	it('drops the oldest tool and thinking rows before any prompt or reply (#2266)', () => {
		// One long turn with Show Thinking on: its activity rows used to push the
		// earlier prompt and reply out of the stored window.
		const logs = [
			row('u1', 'user'),
			row('a1', 'stdout'),
			row('u2', 'user'),
			row('k1', 'thinking'),
			row('t1', 'tool'),
			row('t2', 'tool'),
			row('a2', 'stdout'),
		];
		expect(ids(trimPersistedLogs(logs, 5))).toEqual(['u1', 'a1', 'u2', 't2', 'a2']);
	});

	it('drops the oldest of the other rows once no tool or thinking row is left', () => {
		const logs = [
			row('t1', 'tool'),
			row('u1', 'user'),
			row('a1', 'stdout'),
			row('u2', 'user'),
			row('a2', 'stdout'),
		];
		expect(ids(trimPersistedLogs(logs, 3))).toEqual(['a1', 'u2', 'a2']);
	});

	it('keeps every prompt and reply of a tab whose overflow is all activity', () => {
		const conversation = Array.from({ length: 20 }, (_, i) =>
			row(`c${i}`, i % 2 ? 'stdout' : 'user')
		);
		const activity = Array.from({ length: MAX_PERSISTED_SESSION_LOGS }, (_, i) =>
			row(`t${i}`, i % 3 ? 'tool' : 'thinking')
		);
		const trimmed = trimPersistedLogs([...conversation, ...activity]);
		expect(trimmed).toHaveLength(MAX_PERSISTED_SESSION_LOGS);
		expect(ids(trimmed.slice(0, 20))).toEqual(ids(conversation));
		expect(ids(trimmed.slice(20))).toEqual(ids(activity.slice(20)));
	});
});

describe('trimPersistedTabLogs', () => {
	const row = (id: string, source: string) => ({ id, source });
	const logs = Array.from({ length: MAX_PERSISTED_SESSION_LOGS + 5 }, (_, i) =>
		row(`r${i}`, i % 2 ? 'tool' : 'user')
	);

	it('caps an ordinary tab the way trimPersistedLogs does', () => {
		expect(trimPersistedTabLogs({}, logs)).toEqual(trimPersistedLogs(logs));
	});

	it('keeps the whole transcript of a document chat', () => {
		expect(trimPersistedTabLogs({ documentOrigin: { path: '/docs/plan.md' } }, logs)).toBe(logs);
	});
});
