import { describe, it, expect } from 'vitest';
import {
	compactRemoteSessionPairForWire,
	hydrateRemoteSessionLogs,
	MAX_PERSISTED_SESSION_LOGS,
	mergeDeferredItems,
	mergeDeferredLogs,
	trimPersistedLogs,
	trimPersistedTabLogs,
} from '../../shared/deferredSessionContent';
import { mergeSessionPersistenceChanges } from '../../shared/sessionPersistenceMerge';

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

describe('remote session wire compaction and hydration', () => {
	it('strips host-owned log bodies to lightweight stubs and hydrates them back on the host', () => {
		const bigText = 'M'.repeat(50_000);
		const stored = {
			id: 's1',
			name: 'Agent',
			aiTabs: [
				{
					id: 't1',
					logs: [
						{ id: 'l1', text: bigText, timestamp: 1 },
						{ id: 'l2', text: bigText, timestamp: 2 },
						{ id: 'cmd1', text: 'ls', shellCommand: { command: 'ls' }, timestamp: 3 },
					],
				},
			],
			aiLogs: [{ id: 'a1', text: bigText }],
			shellLogs: [{ id: 'sh1', text: bigText }],
		};
		const baseline = structuredClone(stored);
		// Simulate renaming the agent and deleting l2 while keeping l1 and updating cmd1.
		const incoming = {
			...structuredClone(stored),
			name: 'Renamed Agent',
			aiTabs: [
				{
					id: 't1',
					logs: [
						{ id: 'l1', text: bigText, timestamp: 1 },
						{ id: 'cmd1', text: 'ls -la', shellCommand: { command: 'ls -la' }, timestamp: 3 },
					],
				},
			],
		};

		const rawSize = JSON.stringify([incoming, baseline]).length;
		const compacted = compactRemoteSessionPairForWire(incoming, baseline);
		const compactedSize = JSON.stringify([compacted.incoming, compacted.baseline]).length;

		// Wire payload drops sharply by stubbing shared host-owned rows (only deleted l2 keeps its
		// observed baseline body for three-way conflict evidence).
		expect(compactedSize).toBeLessThan(rawSize * 0.25);
		expect(compacted.incoming.aiTabs[0].logs[0]).toEqual({ id: 'l1', __logStub: true });
		// Shell command cards remain intact (never stubbed).
		expect(compacted.incoming.aiTabs[0].logs[1]).toMatchObject({
			id: 'cmd1',
			text: 'ls -la',
			shellCommand: { command: 'ls -la' },
		});
		expect(compacted.baseline?.aiTabs[0].logs[0]).toEqual({ id: 'l1', __logStub: true });
		expect(compacted.baseline?.aiTabs[0].logs[1]).toEqual(baseline.aiTabs[0].logs[1]);
		expect(compacted.baseline?.aiTabs[0].logs.map((l) => l.id)).toEqual(['l1', 'l2', 'cmd1']);

		// Host hydrates stubs back to full stored rows before merge; deleted l2 stays absent.
		const hydratedIncoming = hydrateRemoteSessionLogs(compacted.incoming, stored)!;
		const hydratedBaseline = hydrateRemoteSessionLogs(compacted.baseline, stored)!;
		expect(hydratedIncoming.aiTabs[0].logs[0]).toEqual(stored.aiTabs[0].logs[0]);
		expect(hydratedIncoming.aiTabs[0].logs.map((l) => l.id)).toEqual(['l1', 'cmd1']);
		expect(hydratedBaseline.aiTabs[0].logs).toEqual(stored.aiTabs[0].logs);
		expect(hydratedIncoming.aiLogs).toEqual(stored.aiLogs);
		expect(hydratedIncoming.shellLogs).toEqual(stored.shellLogs);

		// Stray stubs for trimmed/unknown rows are dropped so __logStub never reaches disk.
		const sanitized = hydrateRemoteSessionLogs(
			{ id: 's1', aiTabs: [{ id: 't1', logs: [{ id: 'gone', __logStub: true }] }] },
			stored
		)!;
		expect(sanitized.aiTabs[0].logs).toEqual([]);
	});

	it('preserves baseline-only deleted rows intact so concurrent host edits survive three-way merge', () => {
		const observedRow = { id: 'l2', text: 'initial response', timestamp: 2 };
		const hostAppendedRow = { id: 'l2', text: 'initial response + appended chunk', timestamp: 2 };
		const baseline = {
			id: 's1',
			aiTabs: [
				{
					id: 't1',
					logs: [{ id: 'l1', text: 'prompt', timestamp: 1 }, observedRow],
				},
			],
		};
		// Stale client deleted l2 based on the earlier observedRow.
		const incoming = {
			id: 's1',
			aiTabs: [
				{
					id: 't1',
					logs: [{ id: 'l1', text: 'prompt', timestamp: 1 }],
				},
			],
		};
		const storedOnHost = {
			id: 's1',
			aiTabs: [
				{
					id: 't1',
					logs: [{ id: 'l1', text: 'prompt', timestamp: 1 }, hostAppendedRow],
				},
			],
		};

		const compacted = compactRemoteSessionPairForWire(incoming, baseline);
		// l1 is shared and stubbed; deleted l2 keeps its original observed body in baseline.
		expect(compacted.baseline?.aiTabs[0].logs[0]).toEqual({ id: 'l1', __logStub: true });
		expect(compacted.baseline?.aiTabs[0].logs[1]).toEqual(observedRow);

		const hydratedIncoming = hydrateRemoteSessionLogs(compacted.incoming, storedOnHost)!;
		const hydratedBaseline = hydrateRemoteSessionLogs(compacted.baseline, storedOnHost)!;
		const merged = mergeSessionPersistenceChanges(
			hydratedIncoming,
			storedOnHost,
			hydratedBaseline,
			true,
			false
		);
		// Host's concurrently appended l2 is preserved rather than erased by the stale deletion.
		expect(merged.aiTabs[0].logs).toEqual(storedOnHost.aiTabs[0].logs);
	});

	it('compacts equal aiLogs and shellLogs even when object key order differs', () => {
		const incoming = {
			id: 's1',
			aiTabs: [],
			aiLogs: [{ text: 'hello', id: 'a1', source: 'ai', timestamp: 1 }],
			shellLogs: [{ timestamp: 2, source: 'stdout', id: 'sh1', text: 'world' }],
		};
		const baseline = {
			id: 's1',
			aiTabs: [],
			aiLogs: [{ id: 'a1', timestamp: 1, source: 'ai', text: 'hello' }],
			shellLogs: [{ id: 'sh1', text: 'world', timestamp: 2, source: 'stdout' }],
		};

		const compacted = compactRemoteSessionPairForWire(incoming, baseline);
		expect(compacted.incoming.aiLogs).toEqual([{ id: 'a1', __logStub: true }]);
		expect(compacted.baseline?.aiLogs).toEqual([{ id: 'a1', __logStub: true }]);
		expect(compacted.incoming.shellLogs).toEqual([{ id: 'sh1', __logStub: true }]);
		expect(compacted.baseline?.shellLogs).toEqual([{ id: 'sh1', __logStub: true }]);
	});
});
