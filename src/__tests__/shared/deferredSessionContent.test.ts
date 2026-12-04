import { describe, it, expect } from 'vitest';
import { mergeDeferredItems, mergeDeferredLogs } from '../../shared/deferredSessionContent';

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
