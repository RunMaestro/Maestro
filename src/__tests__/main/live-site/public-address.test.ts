import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	spawn: vi.fn(),
	isInstalled: vi.fn(),
	waitForAddress: vi.fn(),
	fetch: vi.fn(),
}));
vi.mock('node:child_process', async (original) => ({
	...(await original<typeof import('node:child_process')>()),
	spawn: mocks.spawn,
}));
vi.mock('../../../main/utils/cliDetection', () => ({
	getCloudflaredPath: () => 'cloudflared',
	getExpandedEnv: () => ({}),
	isCloudflaredInstalled: mocks.isInstalled,
}));
vi.mock('../../../main/utils/fetchWithTimeout', () => ({ fetchWithTimeout: mocks.fetch }));
vi.mock('../../../main/web-server/tunnel-address', () => ({
	waitForTunnelAddress: mocks.waitForAddress,
}));

import { openPublicAddress } from '../../../main/live-site/public-address';

const URL_LINE = 'INF |  https://one-two-three.trycloudflare.com  |\n';
const CONNECTED_LINE = 'INF Registered tunnel connection connIndex=0\n';
let proc: EventEmitter & {
	stdout: PassThrough;
	stderr: PassThrough;
	kill: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
	proc = Object.assign(new EventEmitter(), {
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(() => proc.emit('exit', null)),
	});
	mocks.spawn.mockReset().mockReturnValue(proc);
	mocks.isInstalled.mockReset().mockResolvedValue(true);
	mocks.waitForAddress.mockReset().mockResolvedValue(true);
});

const spawned = () => vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled(), { interval: 5 });

it('is ready when the tunnel is connected and its name resolves', async () => {
	const address = openPublicAddress(6001, vi.fn());
	await spawned();
	expect(mocks.spawn.mock.calls[0][1]).toContain('http://127.0.0.1:6001');
	proc.stderr.write(URL_LINE);
	await new Promise((resolve) => setImmediate(resolve));
	expect(mocks.waitForAddress).not.toHaveBeenCalled();
	proc.stderr.write(CONNECTED_LINE);
	await expect(address.ready).resolves.toBe('https://one-two-three.trycloudflare.com');
});

it('tells its owner when the tunnel ends by itself, not when it was stopped', async () => {
	for (const isStopped of [false, true]) {
		const onLost = vi.fn();
		const address = openPublicAddress(6001, onLost);
		await spawned();
		proc.stderr.write(URL_LINE + CONNECTED_LINE);
		await address.ready;
		if (isStopped) address.stop();
		else proc.emit('exit', 1);
		expect(onLost).toHaveBeenCalledTimes(isStopped ? 0 : 1);
		mocks.spawn.mockClear();
	}
});

it('fails with a reason when there is no cloudflared, or it ends early', async () => {
	mocks.isInstalled.mockResolvedValueOnce(false);
	await expect(openPublicAddress(6001, vi.fn()).ready).rejects.toMatchObject({
		reason: 'no-address',
	});
	expect(mocks.spawn).not.toHaveBeenCalled();
	const address = openPublicAddress(6001, vi.fn());
	await spawned();
	proc.emit('exit', 1);
	await expect(address.ready).rejects.toMatchObject({ reason: 'no-address' });
});

it('ends the tunnel when Cloudflare never publishes the name', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		mocks.waitForAddress.mockImplementation(async (_origin, { isCancelled }) => {
			expect(isCancelled()).toBe(false);
			vi.setSystemTime(Date.now() + 11 * 60_000);
			expect(isCancelled()).toBe(true);
			return true;
		});
		const address = openPublicAddress(6001, vi.fn());
		await spawned();
		proc.stderr.write(URL_LINE + CONNECTED_LINE);
		await expect(address.ready).rejects.toMatchObject({ reason: 'address-timeout' });
		expect(proc.kill).toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

it('leaves nothing behind when cloudflared cannot be started', async () => {
	const before = process.listenerCount('exit');
	const address = openPublicAddress(6001, vi.fn());
	await spawned();
	proc.emit('error', new Error('ENOENT'));
	await expect(address.ready).rejects.toMatchObject({ reason: 'no-address' });
	expect(process.listenerCount('exit')).toBe(before);
});

it('waits for an answer of its own where the DNS check cannot tell', async () => {
	mocks.waitForAddress.mockResolvedValue(false);
	// No such name yet, then Cloudflare without a tunnel, then the live site.
	mocks.fetch
		.mockRejectedValueOnce(new Error('ENOTFOUND'))
		.mockResolvedValueOnce({ status: 530 })
		.mockResolvedValue({ status: 403 });
	const address = openPublicAddress(6001, vi.fn());
	await spawned();
	vi.useFakeTimers({ toFake: ['setTimeout'] });
	try {
		proc.stderr.write(URL_LINE + CONNECTED_LINE);
		for (let asked = 1; asked <= 3; asked++) {
			while (mocks.fetch.mock.calls.length < asked)
				await new Promise((resolve) => setImmediate(resolve));
			await vi.advanceTimersByTimeAsync(10_000);
		}
		await expect(address.ready).resolves.toMatch(/^https:/);
		expect(mocks.fetch).toHaveBeenCalledTimes(3);
	} finally {
		vi.useRealTimers();
	}
});
