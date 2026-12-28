/**
 * @file tunnel-address.test.ts
 * @description Waiting for a new quick tunnel's DNS record, and giving up on
 * the check (never on the tunnel) when it cannot answer.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../main/utils/fetchWithTimeout', () => ({
	fetchWithTimeout: vi.fn(),
}));

import { fetchWithTimeout } from '../../../main/utils/fetchWithTimeout';
import { waitForTunnelAddress } from '../../../main/web-server/tunnel-address';

const fetchMock = vi.mocked(fetchWithTimeout);
const ORIGIN = 'https://brave-fox.trycloudflare.com';
const MISSING = { Status: 3 };
const FOUND = { Status: 0, Answer: [{ data: '104.16.230.132' }] };

function dnsReply(body: unknown) {
	return { ok: true, status: 200, json: async () => body } as Response;
}

describe('waitForTunnelAddress', () => {
	const onPending = vi.fn();
	const isCancelled = vi.fn(() => false);

	beforeEach(() => {
		vi.resetAllMocks();
		isCancelled.mockReturnValue(false);
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	async function run() {
		const done = waitForTunnelAddress(ORIGIN, { onPending, isCancelled });
		await vi.runAllTimersAsync();
		await done;
	}

	it('returns at once when the address already works', async () => {
		fetchMock.mockResolvedValue(dnsReply(FOUND));
		await run();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(String(fetchMock.mock.calls[0][0])).toContain('name=brave-fox.trycloudflare.com');
		expect(onPending).not.toHaveBeenCalled();
	});

	it('polls until the record appears and reports pending once', async () => {
		fetchMock
			.mockResolvedValueOnce(dnsReply(MISSING))
			.mockResolvedValueOnce(dnsReply(MISSING))
			.mockResolvedValue(dnsReply(FOUND));
		await run();
		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(onPending).toHaveBeenCalledTimes(1);
	});

	it('stops checking when lookups keep failing', async () => {
		fetchMock.mockRejectedValue(new Error('blocked'));
		await run();
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it('stops waiting after thirty minutes', async () => {
		fetchMock.mockResolvedValue(dnsReply(MISSING));
		const start = Date.now();
		await run();
		expect(Date.now() - start).toBe(30 * 60_000);
	});

	it('ends when the wait is cancelled', async () => {
		fetchMock.mockResolvedValue(dnsReply(MISSING));
		onPending.mockImplementation(() => {
			isCancelled.mockReturnValue(true);
		});
		await run();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});
