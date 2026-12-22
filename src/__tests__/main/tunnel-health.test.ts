/**
 * Tunnel health watchdog (issue #2422): how each probe reads cloudflared and
 * Cloudflare, and when a down streak earns a restart.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
	resolve4: vi.fn(),
	fetchWithTimeout: vi.fn(),
	fetchWithBodyTimeout: vi.fn(),
}));

vi.mock('dns', async (importOriginal) => {
	const actual = await importOriginal<typeof import('dns')>();
	const promises = { ...actual.promises, resolve4: mocks.resolve4 };
	return { ...actual, default: { ...actual, promises }, promises };
});

vi.mock('../../main/utils/fetchWithTimeout', () => ({
	fetchWithTimeout: mocks.fetchWithTimeout,
	fetchWithBodyTimeout: mocks.fetchWithBodyTimeout,
}));

import {
	TunnelHealthMonitor,
	defaultTunnelHealthProbes,
	parseMetricsAddress,
	type ProbeResult,
	type ReadyProbeResult,
	type TunnelHealthProbes,
} from '../../main/tunnel-health';
import { describeTunnelHealth } from '../../shared/liveMode';

const dnsError = (code: string) => Object.assign(new Error(code), { code });

function response(status: number, body?: unknown): Response {
	return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

describe('parseMetricsAddress', () => {
	it('reads the address cloudflared bound', () => {
		expect(
			parseMetricsAddress(
				'2026-12-21T10:00:00Z INF Starting metrics server on 127.0.0.1:53552/metrics'
			)
		).toBe('127.0.0.1:53552');
		expect(parseMetricsAddress('INF Requesting new quick Tunnel')).toBeNull();
	});
});

describe('default probes', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.fetchWithBodyTimeout.mockImplementation(
			async (_url: string, consume: (r: Response) => Promise<unknown>) =>
				consume(mocks.fetchWithTimeout())
		);
	});

	it('/ready: 200 is up, 503 is down with the connection count', async () => {
		mocks.fetchWithTimeout.mockReturnValueOnce(response(200, { status: 200, readyConnections: 4 }));
		await expect(defaultTunnelHealthProbes.ready('127.0.0.1:1')).resolves.toEqual({
			verdict: 'up',
			detail: null,
			connections: 4,
		});
		mocks.fetchWithTimeout.mockReturnValueOnce(response(503, { status: 503, readyConnections: 0 }));
		await expect(defaultTunnelHealthProbes.ready('127.0.0.1:1')).resolves.toMatchObject({
			verdict: 'down',
			connections: 0,
		});
	});

	it('/ready: an unreachable metrics server is unknown, not down', async () => {
		mocks.fetchWithBodyTimeout.mockRejectedValueOnce(dnsError('ECONNREFUSED'));
		await expect(defaultTunnelHealthProbes.ready('127.0.0.1:1')).resolves.toMatchObject({
			verdict: 'unknown',
		});
	});

	it('public URL: NXDOMAIN is down for a quick tunnel, unknown for a named one', async () => {
		mocks.resolve4.mockRejectedValue(dnsError('ENOTFOUND'));
		await expect(
			defaultTunnelHealthProbes.publicUrl('https://gone.trycloudflare.com', {
				nxdomainIsDown: true,
			})
		).resolves.toMatchObject({ verdict: 'down', detail: expect.stringMatching(/NXDOMAIN/) });
		await expect(
			defaultTunnelHealthProbes.publicUrl('https://maestro.example.com', { nxdomainIsDown: false })
		).resolves.toMatchObject({ verdict: 'unknown' });
		expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();
	});

	it('public URL: a DNS transport failure (offline) is unknown', async () => {
		mocks.resolve4.mockRejectedValue(dnsError('ECONNREFUSED'));
		await expect(
			defaultTunnelHealthProbes.publicUrl('https://x.trycloudflare.com', { nxdomainIsDown: true })
		).resolves.toMatchObject({ verdict: 'unknown' });
	});

	it("public URL: Cloudflare's 530 is down, any other answer is up", async () => {
		mocks.resolve4.mockResolvedValue(['104.16.230.132']);
		mocks.fetchWithTimeout.mockResolvedValueOnce(response(530));
		await expect(
			defaultTunnelHealthProbes.publicUrl('https://x.trycloudflare.com', { nxdomainIsDown: true })
		).resolves.toMatchObject({ verdict: 'down' });
		// 502: the tunnel is up and the origin is not; a restart would not help.
		mocks.fetchWithTimeout.mockResolvedValueOnce(response(502));
		await expect(
			defaultTunnelHealthProbes.publicUrl('https://x.trycloudflare.com', { nxdomainIsDown: true })
		).resolves.toEqual({ verdict: 'up', detail: null });
		mocks.fetchWithTimeout.mockRejectedValueOnce(dnsError('ETIMEDOUT'));
		await expect(
			defaultTunnelHealthProbes.publicUrl('https://x.trycloudflare.com', { nxdomainIsDown: true })
		).resolves.toMatchObject({ verdict: 'unknown' });
	});
});

describe('TunnelHealthMonitor', () => {
	const DOWN_READY: ReadyProbeResult = { verdict: 'down', detail: 'no edge', connections: 0 };
	const UP_READY: ReadyProbeResult = { verdict: 'up', detail: null, connections: 2 };
	const DOWN_PUBLIC: ProbeResult = { verdict: 'down', detail: 'NXDOMAIN' };
	const UNKNOWN_PUBLIC: ProbeResult = { verdict: 'unknown', detail: 'DNS lookup failed' };

	function setup() {
		let now = 0;
		const probes: TunnelHealthProbes = {
			ready: vi.fn().mockResolvedValue(DOWN_READY),
			publicUrl: vi.fn().mockResolvedValue(DOWN_PUBLIC),
		};
		const onUnhealthy = vi.fn();
		const monitor = new TunnelHealthMonitor({
			url: 'https://x.trycloudflare.com',
			metricsAddress: () => '127.0.0.1:1',
			nxdomainIsDown: true,
			onUnhealthy,
			probes,
			now: () => now,
		});
		const checkAt = async (t: number) => {
			now = t;
			await monitor.check();
		};
		return { monitor, probes, onUnhealthy, checkAt };
	}

	it('asks for a restart only after 60s and 3 down checks', async () => {
		const { monitor, onUnhealthy, checkAt } = setup();
		await checkAt(0);
		await checkAt(20_000);
		await checkAt(40_000);
		expect(onUnhealthy).not.toHaveBeenCalled();
		expect(monitor.getHealth()).toMatchObject({ state: 'unreachable', downSince: 0 });
		await checkAt(60_000);
		expect(onUnhealthy).toHaveBeenCalledTimes(1);
		expect(monitor.getHealth().state).toBe('restarting');
	});

	it('an up check clears the streak', async () => {
		const { probes, onUnhealthy, checkAt, monitor } = setup();
		await checkAt(0);
		await checkAt(20_000);
		vi.mocked(probes.ready).mockResolvedValueOnce(UP_READY);
		await checkAt(40_000);
		expect(monitor.getHealth()).toMatchObject({
			state: 'healthy',
			downSince: null,
			edgeConnections: 2,
		});
		await checkAt(60_000);
		await checkAt(80_000);
		expect(onUnhealthy).not.toHaveBeenCalled();
	});

	it('unknown checks neither count toward nor clear the streak', async () => {
		const { probes, onUnhealthy, checkAt } = setup();
		await checkAt(0);
		vi.mocked(probes.publicUrl).mockResolvedValueOnce(UNKNOWN_PUBLIC);
		await checkAt(20_000);
		await checkAt(40_000);
		expect(onUnhealthy).not.toHaveBeenCalled(); // only 2 down checks so far
		await checkAt(60_000);
		expect(onUnhealthy).toHaveBeenCalledTimes(1);
	});

	it('a sleep-sized gap between checks starts the streak over', async () => {
		const { onUnhealthy, checkAt, monitor } = setup();
		await checkAt(0);
		await checkAt(20_000);
		// The machine slept for an hour.
		await checkAt(3_620_000);
		expect(monitor.getHealth().downSince).toBe(3_620_000);
		expect(onUnhealthy).not.toHaveBeenCalled();
	});
});

describe('describeTunnelHealth', () => {
	it('says how long the tunnel has been unreachable and why', () => {
		expect(
			describeTunnelHealth(
				{
					state: 'unreachable',
					lastCheckedAt: 45_000,
					downSince: 0,
					edgeConnections: 0,
					detail: 'x.trycloudflare.com does not resolve (NXDOMAIN)',
				},
				45_000
			)
		).toBe(
			'unreachable for 45s (0 edge connections) - x.trycloudflare.com does not resolve (NXDOMAIN)'
		);
		expect(
			describeTunnelHealth({
				state: 'healthy',
				lastCheckedAt: 1,
				downSince: null,
				edgeConnections: 1,
				detail: null,
			})
		).toBe('healthy (1 edge connection)');
	});

	it('does not call a tunnel healthy when the latest checks could not confirm it', () => {
		expect(
			describeTunnelHealth({
				state: 'healthy',
				lastCheckedAt: 1,
				downSince: null,
				edgeConnections: null,
				detail: 'public URL unreachable (ENETUNREACH)',
			})
		).toBe('healthy, last check unconfirmed - public URL unreachable (ENETUNREACH)');
	});
});
