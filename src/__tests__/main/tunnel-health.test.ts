/**
 * @file tunnel-health.test.ts
 * @description Reachability probes and the health monitor for the Remote
 * Control Cloudflare tunnel. The failure these guard: cloudflared alive with
 * zero edge connections while its quick-tunnel hostname returns NXDOMAIN, and
 * Maestro still advertising the dead URL.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../main/utils/logger', () => ({
	logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import {
	CLOUDFLARED_METRICS_PATTERN,
	TUNNEL_EDGE_HOST,
	TUNNEL_PROBE_PATH,
	TunnelHealthMonitor,
	combineTunnelProbes,
	probeCloudflaredReady,
	probePublicUrl,
	probeTunnelHealth,
	type TunnelProbeDeps,
	type TunnelProbeResult,
} from '../../main/tunnel-health';
import { TUNNEL_HEALTH_GRACE_MS } from '../../shared/liveMode';

const QUICK_URL = 'https://abc-def.trycloudflare.com';
const NAMED_URL = 'https://maestro.example.com';

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

function nxdomain(): Error {
	return Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
}

function makeDeps(overrides: Partial<TunnelProbeDeps> = {}): TunnelProbeDeps {
	return {
		fetch: vi.fn(async () => jsonResponse(200, { status: 'ok' })),
		lookup: vi.fn(async () => ({ address: '104.16.0.1', family: 4 })),
		...overrides,
	};
}

describe('CLOUDFLARED_METRICS_PATTERN', () => {
	it('reads the metrics address from the cloudflared log line', () => {
		const line = '2026-12-22T01:57:39Z INF Starting metrics server on 127.0.0.1:62710/metrics';
		expect(line.match(CLOUDFLARED_METRICS_PATTERN)?.[1]).toBe('127.0.0.1:62710');
	});
});

describe('probeCloudflaredReady', () => {
	it('reports the edge connection count from /ready', async () => {
		const deps = makeDeps({
			fetch: vi.fn(async () => jsonResponse(200, { status: 200, readyConnections: 4 })),
		});
		await expect(probeCloudflaredReady('127.0.0.1:1234', deps)).resolves.toEqual({
			verdict: 'up',
			connections: 4,
		});
		expect(deps.fetch).toHaveBeenCalledWith('http://127.0.0.1:1234/ready', {}, expect.any(Number));
	});

	it('reports down when cloudflared holds zero connections (503)', async () => {
		const deps = makeDeps({
			fetch: vi.fn(async () => jsonResponse(503, { status: 503, readyConnections: 0 })),
		});
		await expect(probeCloudflaredReady('127.0.0.1:1234', deps)).resolves.toEqual({
			verdict: 'down',
			connections: 0,
		});
	});

	it('says nothing when the metrics server cannot be reached', async () => {
		const deps = makeDeps({
			fetch: vi.fn(async () => {
				throw new Error('ECONNREFUSED');
			}),
		});
		await expect(probeCloudflaredReady('127.0.0.1:1234', deps)).resolves.toEqual({
			verdict: 'unknown',
			connections: null,
		});
	});
});

describe('probePublicUrl', () => {
	it('is up when the probe path answers, and never sends the security token', async () => {
		const deps = makeDeps();
		await expect(probePublicUrl(`${QUICK_URL}/token`, deps)).resolves.toMatchObject({
			verdict: 'up',
		});
		expect(deps.fetch).toHaveBeenCalledWith(
			`${QUICK_URL}${TUNNEL_PROBE_PATH}`,
			{ redirect: 'manual' },
			expect.any(Number)
		);
	});

	it('is down when the hostname is NXDOMAIN but Cloudflare still resolves', async () => {
		const lookup = vi.fn(async (host: string) => {
			if (host === TUNNEL_EDGE_HOST) return { address: '198.41.200.53', family: 4 };
			throw nxdomain();
		});
		const deps = makeDeps({ lookup });
		const result = await probePublicUrl(QUICK_URL, deps);
		expect(result.verdict).toBe('down');
		expect(result.detail).toContain('NXDOMAIN');
		expect(deps.fetch).not.toHaveBeenCalled();
	});

	it('is inconclusive when a named hostname is NXDOMAIN: its DNS route is missing, a restart cannot fix it', async () => {
		const lookup = vi.fn(async (host: string) => {
			if (host === TUNNEL_EDGE_HOST) return { address: '198.41.200.53', family: 4 };
			throw nxdomain();
		});
		await expect(probePublicUrl(NAMED_URL, makeDeps({ lookup }), { named: true })).resolves.toEqual(
			{
				verdict: 'unknown',
				detail: 'maestro.example.com does not resolve; check its DNS route in Cloudflare',
			}
		);
	});

	it('is offline when nothing resolves, so a restart is not attempted', async () => {
		const deps = makeDeps({
			lookup: vi.fn(async () => {
				throw nxdomain();
			}),
		});
		await expect(probePublicUrl(QUICK_URL, deps)).resolves.toMatchObject({ verdict: 'offline' });
	});

	it('is down when Cloudflare answers 530 (no connected tunnel)', async () => {
		const deps = makeDeps({
			fetch: vi.fn(async () => new Response('error 1033', { status: 530 })),
		});
		await expect(probePublicUrl(QUICK_URL, deps)).resolves.toMatchObject({ verdict: 'down' });
	});

	it('is inconclusive on another HTTP status or a request failure', async () => {
		const bad = makeDeps({ fetch: vi.fn(async () => new Response('', { status: 502 })) });
		await expect(probePublicUrl(QUICK_URL, bad)).resolves.toMatchObject({ verdict: 'unknown' });
		const failed = makeDeps({
			fetch: vi.fn(async () => {
				throw new Error('timeout');
			}),
		});
		await expect(probePublicUrl(QUICK_URL, failed)).resolves.toMatchObject({ verdict: 'unknown' });
	});

	it("is inconclusive on the server's bare 404: the hostname reaches some other server", async () => {
		const deps = makeDeps({ fetch: vi.fn(async () => new Response(null, { status: 404 })) });
		await expect(probePublicUrl(NAMED_URL, deps, { named: true })).resolves.toEqual({
			verdict: 'unknown',
			detail: 'public URL answered HTTP 404',
		});
	});

	it('keeps the probe path out of the detail when the request times out', async () => {
		const deps = makeDeps({
			fetch: vi.fn(async (url: string) => {
				throw new DOMException(`Request to ${url} timed out after 10000ms`, 'TimeoutError');
			}),
		});
		const { detail } = await probePublicUrl(QUICK_URL, deps);
		expect(detail).toBe('public URL request failed: timed out');
	});
});

describe('combineTunnelProbes', () => {
	const up = { verdict: 'up' as const, connections: 4 };
	const zero = { verdict: 'down' as const, connections: 0 };

	it('trusts a conclusive public probe over the edge count', () => {
		expect(combineTunnelProbes(up, { verdict: 'down', detail: 'NXDOMAIN' }).verdict).toBe('down');
		expect(combineTunnelProbes(zero, { verdict: 'up', detail: 'ok' }).verdict).toBe('up');
	});

	it('is down on zero edge connections when the public probe is inconclusive', () => {
		const result = combineTunnelProbes(zero, { verdict: 'unknown', detail: 'timeout' });
		expect(result).toMatchObject({ verdict: 'down', connections: 0 });
		expect(result.detail).toContain('0 edge connections');
	});

	it('never reports down while this machine is offline', () => {
		expect(combineTunnelProbes(zero, { verdict: 'offline', detail: 'offline' }).verdict).toBe(
			'unknown'
		);
	});

	it('is unknown when neither probe is conclusive', () => {
		expect(combineTunnelProbes(null, { verdict: 'unknown', detail: 'x' }).verdict).toBe('unknown');
	});

	it('marks up as unconfirmed when only cloudflared vouches for it', () => {
		expect(combineTunnelProbes(up, { verdict: 'unknown', detail: 'HTTP 502' })).toEqual({
			verdict: 'up',
			connections: 4,
			detail: '4 edge connections; HTTP 502',
			unconfirmed: true,
		});
		expect(combineTunnelProbes(up, { verdict: 'up', detail: 'ok' })).not.toHaveProperty(
			'unconfirmed'
		);
	});
});

describe('probeTunnelHealth', () => {
	it('reproduces the field failure: 0 connections and NXDOMAIN is down', async () => {
		const deps = makeDeps({
			fetch: vi.fn(async () => jsonResponse(503, { status: 503, readyConnections: 0 })),
			lookup: vi.fn(async (host: string) => {
				if (host === TUNNEL_EDGE_HOST) return { address: '198.41.200.53', family: 4 };
				throw nxdomain();
			}),
		});
		const result = await probeTunnelHealth(
			{ url: QUICK_URL, metricsAddress: '127.0.0.1:20241' },
			deps
		);
		expect(result).toMatchObject({ verdict: 'down', connections: 0 });
	});

	it('keeps a named tunnel up, with its DNS-route detail, while its connector is ready', async () => {
		const deps = makeDeps({
			fetch: vi.fn(async () => jsonResponse(200, { status: 200, readyConnections: 4 })),
			lookup: vi.fn(async (host: string) => {
				if (host === TUNNEL_EDGE_HOST) return { address: '198.41.200.53', family: 4 };
				throw nxdomain();
			}),
		});
		const result = await probeTunnelHealth(
			{ url: NAMED_URL, metricsAddress: '127.0.0.1:20241', named: true },
			deps
		);
		expect(result).toEqual({
			verdict: 'up',
			connections: 4,
			detail:
				'4 edge connections; maestro.example.com does not resolve; check its DNS route in Cloudflare',
			unconfirmed: true,
		});
	});

	it('probes only the public URL until the metrics address is known', async () => {
		const deps = makeDeps();
		const result = await probeTunnelHealth({ url: QUICK_URL, metricsAddress: null }, deps);
		expect(result).toMatchObject({ verdict: 'up', connections: null });
		expect(deps.fetch).toHaveBeenCalledTimes(1);
	});
});

describe('TunnelHealthMonitor', () => {
	const INTERVAL = 20000;
	let clock: number;
	let probe: ReturnType<typeof vi.fn<(target: unknown) => Promise<TunnelProbeResult>>>;
	let onDown: ReturnType<typeof vi.fn<(reason: string) => void>>;
	let onChange: ReturnType<typeof vi.fn<() => void>>;
	let monitor: TunnelHealthMonitor;

	const down: TunnelProbeResult = { verdict: 'down', connections: 0, detail: 'NXDOMAIN' };
	const healthy: TunnelProbeResult = { verdict: 'up', connections: 4, detail: 'ok' };
	const offline: TunnelProbeResult = { verdict: 'unknown', connections: null, detail: 'offline' };

	/** Advance the fake clock by one interval and run one probe. */
	async function step(ms = INTERVAL): Promise<void> {
		clock += ms;
		await monitor.check();
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		clock = 1_000_000;
		probe = vi.fn(async () => healthy);
		onDown = vi.fn<(reason: string) => void>();
		onChange = vi.fn<() => void>();
		monitor = new TunnelHealthMonitor({
			probe,
			onDown,
			onChange,
			intervalMs: INTERVAL,
			now: () => clock,
		});
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it('reports nothing until it watches a tunnel', () => {
		expect(monitor.snapshot()).toBeNull();
	});

	it('probes on its own timer and reports healthy', async () => {
		monitor.watch({ url: QUICK_URL, metricsAddress: null });
		expect(monitor.snapshot()).toMatchObject({ state: 'unknown', lastCheckedAt: null });

		await vi.advanceTimersByTimeAsync(INTERVAL);
		expect(probe).toHaveBeenCalledWith({ url: QUICK_URL, metricsAddress: null });
		expect(monitor.snapshot()).toMatchObject({ state: 'healthy', connections: 4 });
		expect(onChange).toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(INTERVAL);
		expect(probe).toHaveBeenCalledTimes(2);
	});

	it('says when a healthy verdict rests on cloudflared alone, and clears it once confirmed', async () => {
		monitor.watch({ url: QUICK_URL, metricsAddress: null });
		await step();
		expect(monitor.snapshot()).toMatchObject({ state: 'healthy', unconfirmed: false });
		onChange.mockClear();

		probe.mockResolvedValueOnce({
			...healthy,
			detail: '4 edge connections; HTTP 502',
			unconfirmed: true,
		});
		await step();
		expect(monitor.snapshot()).toMatchObject({
			state: 'healthy',
			unconfirmed: true,
			detail: '4 edge connections; HTTP 502',
		});
		expect(onChange).toHaveBeenCalledTimes(1);

		await step();
		expect(monitor.snapshot()).toMatchObject({ state: 'healthy', unconfirmed: false });
		expect(onChange).toHaveBeenCalledTimes(2);
	});

	it('probes the metrics address once cloudflared prints it', async () => {
		monitor.watch({ url: QUICK_URL, metricsAddress: null });
		monitor.setMetricsAddress('127.0.0.1:20241');
		await monitor.check();
		expect(probe).toHaveBeenCalledWith({ url: QUICK_URL, metricsAddress: '127.0.0.1:20241' });
	});

	it('asks for a restart once the tunnel stays down past the grace period', async () => {
		probe.mockResolvedValue(down);
		monitor.watch({ url: QUICK_URL, metricsAddress: null });

		await step();
		expect(monitor.snapshot()).toMatchObject({ state: 'down', downSince: clock });
		await step();
		await step();
		expect(onDown).not.toHaveBeenCalled(); // 40s down so far

		await step(); // 60s down, 4 probes
		expect(onDown).toHaveBeenCalledTimes(1);
		expect(onDown.mock.calls[0][0]).toContain('NXDOMAIN');
		// It stops watching the dead tunnel; the owner restarts it and calls watch again.
		expect(monitor.snapshot()).toBeNull();

		monitor.watch({ url: 'https://new.trycloudflare.com', metricsAddress: null });
		expect(monitor.snapshot()).toMatchObject({
			state: 'unknown',
			restarts: 1,
			lastRestartAt: clock,
			lastRestartReason: expect.stringContaining('NXDOMAIN'),
		});
	});

	it('waits for the grace period even with many quick down probes', async () => {
		probe.mockResolvedValue(down);
		monitor.watch({ url: QUICK_URL, metricsAddress: null });
		for (let i = 0; i < 5; i++) await step(1000);
		expect(onDown).not.toHaveBeenCalled();
		expect(TUNNEL_HEALTH_GRACE_MS).toBeGreaterThan(5000);
	});

	it('starts over when the tunnel recovers on its own', async () => {
		probe.mockResolvedValue(down);
		monitor.watch({ url: QUICK_URL, metricsAddress: null });
		await step();
		await step();
		probe.mockResolvedValueOnce(healthy);
		await step();
		expect(monitor.snapshot()).toMatchObject({ state: 'healthy', downSince: null });
		await step();
		await step();
		expect(onDown).not.toHaveBeenCalled();
	});

	it('never restarts while this machine is offline', async () => {
		probe.mockResolvedValue(down);
		monitor.watch({ url: QUICK_URL, metricsAddress: null });
		await step();
		await step();
		probe.mockResolvedValueOnce(offline);
		await step();
		expect(monitor.snapshot()).toMatchObject({ state: 'unknown', downSince: null });
		await step();
		await step();
		expect(onDown).not.toHaveBeenCalled();
	});

	it('does not count time asleep as time down', async () => {
		probe.mockResolvedValue(down);
		monitor.watch({ url: QUICK_URL, metricsAddress: null });
		await step();
		await step(8 * 60 * 60 * 1000); // lid closed overnight
		expect(onDown).not.toHaveBeenCalled();
		expect(monitor.snapshot()).toMatchObject({ state: 'down', downSince: clock });
	});

	it('drops a probe that lands after the tunnel went away', async () => {
		let release: (r: TunnelProbeResult) => void = () => {};
		probe.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
		monitor.watch({ url: QUICK_URL, metricsAddress: null });
		const pending = monitor.check();
		monitor.pause();
		release(down);
		await pending;
		expect(monitor.snapshot()).toBeNull();
	});

	it('forgets the restart history on reset', async () => {
		probe.mockResolvedValue(down);
		monitor.watch({ url: QUICK_URL, metricsAddress: null });
		for (let i = 0; i < 4; i++) await step();
		monitor.reset();
		monitor.watch({ url: QUICK_URL, metricsAddress: null });
		expect(monitor.snapshot()).toMatchObject({ restarts: 0, lastRestartReason: null });
	});
});
