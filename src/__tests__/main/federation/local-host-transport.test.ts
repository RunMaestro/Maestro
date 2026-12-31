import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	acquireLocalHostLease,
	localHostStation,
	type LocalHostLeaseDeps,
} from '../../../main/federation/local-host-transport';
import type { PeerTransportLease } from '../../../shared/maestro-lib/client/peer-connection';

type Endpoint = ReturnType<NonNullable<LocalHostLeaseDeps['readEndpoint']>>;

describe('the transport to the headless host on this computer', () => {
	const first = { port: 4001, token: 'one', startedAt: 1 };
	const second = { port: 4002, token: 'two', startedAt: 2 };
	let endpoint: Endpoint;
	let lease: PeerTransportLease;
	let seen: string[];

	beforeEach(() => {
		vi.useFakeTimers();
		endpoint = first;
		seen = [];
		lease = acquireLocalHostLease(localHostStation('/data'), { readEndpoint: () => endpoint });
		lease.onChange((state) => seen.push(state.status));
	});
	afterEach(async () => {
		await lease.release();
		vi.useRealTimers();
	});

	it('hands out the endpoint of the host, and says nothing while it stays the same', async () => {
		await expect(lease.ready()).resolves.toEqual(first);
		vi.advanceTimersByTime(20_000);
		expect(seen).toEqual([]);
	});

	it('drops the old host before it offers the one that took its place', async () => {
		endpoint = second;
		vi.advanceTimersByTime(2_000);
		expect(seen).toEqual(['down', 'up']);
		await expect(lease.ready()).resolves.toEqual(second);
	});

	it('says once that the host stopped, and comes back with it', async () => {
		endpoint = null;
		vi.advanceTimersByTime(10_000);
		expect(seen).toEqual(['down']);
		await expect(lease.ready()).rejects.toMatchObject({ code: 'host-down' });
		endpoint = second;
		await expect(lease.ready()).resolves.toEqual(second);
	});

	it('stops looking once released', async () => {
		await lease.release();
		endpoint = null;
		vi.advanceTimersByTime(10_000);
		expect(seen).toEqual(['stopped']);
	});
});
