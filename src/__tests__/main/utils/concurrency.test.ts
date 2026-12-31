/**
 * Tests for the bounded-concurrency helpers.
 */

import { describe, it, expect, vi } from 'vitest';
import {
	ConcurrencyLimiter,
	createSingleFlight,
	mapWithConcurrency,
} from '../../../main/utils/concurrency';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('ConcurrencyLimiter', () => {
	it('runs at most `max` tasks at once and starts the rest in arrival order', async () => {
		const limiter = new ConcurrencyLimiter(2);
		const gates = [deferred<number>(), deferred<number>(), deferred<number>()];
		const started: number[] = [];
		const results = gates.map((gate, i) =>
			limiter.run(() => {
				started.push(i);
				return gate.promise;
			})
		);

		await flush();
		expect(started).toEqual([0, 1]);

		gates[1].resolve(1);
		await flush();
		expect(started).toEqual([0, 1, 2]);

		gates[0].resolve(0);
		gates[2].resolve(2);
		expect(await Promise.all(results)).toEqual([0, 1, 2]);
	});

	it('frees the slot when a task fails', async () => {
		const limiter = new ConcurrencyLimiter(1);
		await expect(limiter.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
		await expect(limiter.run(async () => 'next')).resolves.toBe('next');
	});

	it('pairs with manual acquire and release', async () => {
		const limiter = new ConcurrencyLimiter(1);
		await limiter.acquire();
		let second = false;
		const waiting = limiter.acquire().then(() => {
			second = true;
		});
		await flush();
		expect(second).toBe(false);
		limiter.release();
		await waiting;
		expect(second).toBe(true);
		limiter.release();
	});
});

describe('mapWithConcurrency', () => {
	it('keeps input order when tasks finish out of order', async () => {
		const result = await mapWithConcurrency([30, 10, 20], 2, async (ms) => {
			await new Promise((resolve) => setTimeout(resolve, ms));
			return ms;
		});
		expect(result).toEqual([30, 10, 20]);
	});
});

describe('createSingleFlight', () => {
	it('shares a running call per key and starts a new one after it settles', async () => {
		const share = createSingleFlight<string>();
		const start = vi.fn(async () => 'done');

		await expect(
			Promise.all([share('a', start), share('a', start), share('b', start)])
		).resolves.toEqual(['done', 'done', 'done']);
		expect(start).toHaveBeenCalledTimes(2);

		await share('a', start);
		expect(start).toHaveBeenCalledTimes(3);
	});

	it('rejects every sharer and does not remember the failure', async () => {
		const share = createSingleFlight<string>();
		const fail = vi.fn(async (): Promise<string> => {
			throw new Error('down');
		});

		const settled = await Promise.allSettled([share('a', fail), share('a', fail)]);
		expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected']);
		await expect(share('a', async () => 'up')).resolves.toBe('up');
	});
});
