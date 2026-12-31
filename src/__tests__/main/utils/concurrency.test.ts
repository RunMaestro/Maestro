import { describe, expect, it, vi } from 'vitest';
import { createSingleFlight } from '../../../main/utils/concurrency';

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
