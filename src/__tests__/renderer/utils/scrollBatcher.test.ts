import { describe, expect, it, vi } from 'vitest';
import { createScrollBatcher } from '../../../renderer/utils/scrollBatcher';

/** A `send` whose round trips the test settles by hand. */
function heldSend() {
	const trips: PromiseWithResolvers<void>[] = [];
	const send = vi.fn((_at: string, _dx: number, _dy: number) => {
		const trip = Promise.withResolvers<void>();
		trips.push(trip);
		return trip.promise;
	});
	return { send, trips };
}

describe('createScrollBatcher', () => {
	it('sends one step at a time and adds up what arrives meanwhile, losing no distance', async () => {
		const { send, trips } = heldSend();
		const scroll = createScrollBatcher(send);
		scroll.push('a', 0, 10);
		scroll.push('b', 1, 20);
		scroll.push('c', 2, -5);
		expect(send.mock.calls).toEqual([['a', 0, 10]]);
		trips[0].resolve();
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { interval: 5 });
		expect(send).toHaveBeenLastCalledWith('c', 3, 15);
	});

	it('flushes what waits, so a click after it acts on the scrolled page', () => {
		const { send } = heldSend();
		const scroll = createScrollBatcher(send);
		scroll.push('a', 0, 10);
		scroll.push('b', 0, 20);
		scroll.flush();
		scroll.flush();
		expect(send.mock.calls).toEqual([
			['a', 0, 10],
			['b', 0, 20],
		]);
	});

	it('goes on after a step that failed', async () => {
		const { send, trips } = heldSend();
		const scroll = createScrollBatcher(send);
		scroll.push('a', 0, 10);
		scroll.push('b', 0, 20);
		trips[0].reject(new Error('disconnected'));
		await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith('b', 0, 20), { interval: 5 });
	});
});
