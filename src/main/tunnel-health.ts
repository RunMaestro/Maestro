/**
 * Reachability checks for the Remote Control Cloudflare tunnel.
 *
 * A live cloudflared process is not proof of a working tunnel. cloudflared can
 * stay alive for days with zero edge connections while Cloudflare deletes the
 * quick-tunnel hostname (NXDOMAIN). The process supervisor in tunnel-manager.ts
 * reacts to process exits only, so this module watches the tunnel from both
 * sides: cloudflared's own `/ready` endpoint (edge connections) and the public
 * URL (DNS, then an HTTP request to the web server's TUNNEL_PROBE_PATH through
 * Cloudflare). When the tunnel stays down, the monitor asks its owner to
 * restart it.
 */

import { randomUUID } from 'crypto';
import { lookup as dnsLookup } from 'dns/promises';
import { fetchWithTimeout, isFetchTimeoutError } from './utils/fetchWithTimeout';
import { logger } from './utils/logger';
import { TUNNEL_HEALTH_GRACE_MS, type TunnelHealth } from '../shared/liveMode';

/**
 * The address of cloudflared's metrics server, from its log. cloudflared is
 * started with `--metrics 127.0.0.1:0`, so the port is only known from this
 * line, which it prints after the quick-tunnel URL.
 */
export const CLOUDFLARED_METRICS_PATTERN = /Starting metrics server on ([^\s/]+)\/metrics/i;

/**
 * A Cloudflare edge host that cloudflared itself dials. If it resolves while
 * the tunnel hostname does not, the tunnel hostname is really gone (NXDOMAIN)
 * and this machine is not simply offline.
 */
export const TUNNEL_EDGE_HOST = 'region1.v2.argotunnel.com';

/**
 * The path the public URL is probed on. The web server gives every visitor
 * without a token the same bare 404, so a fixed health route would give it away.
 * This one is random per launch and known only to this process: it proves the
 * tunnel reaches THIS server, needs no Web Login exemption, and keeps the
 * security token out of the probe.
 */
export const TUNNEL_PROBE_PATH = `/${randomUUID()}`;

/** Cloudflare answers 530 (error 1033) when no cloudflared serves the hostname. */
const CLOUDFLARE_NO_TUNNEL_STATUS = 530;

const METRICS_TIMEOUT_MS = 3000;
const PUBLIC_TIMEOUT_MS = 10000;

/** Probe cadence. How long a restart waits is TUNNEL_HEALTH_GRACE_MS in shared/liveMode. */
export const TUNNEL_HEALTH_INTERVAL_MS = 20000;
/** A restart also needs this many consecutive down probes, so one bad probe after a long gap cannot trigger it. */
export const TUNNEL_HEALTH_MIN_DOWN_PROBES = 3;

/** What to probe: the tunnel's public URL and, once known, cloudflared's metrics address. */
export interface TunnelProbeTarget {
	url: string;
	metricsAddress: string | null;
	/** The user's own tunnel on a hostname they routed in Cloudflare (not a quick tunnel). */
	named?: boolean;
}

export type TunnelProbeVerdict = 'up' | 'down' | 'unknown';

export interface TunnelProbeResult {
	verdict: TunnelProbeVerdict;
	connections: number | null;
	detail: string;
	/** `up` on cloudflared's word only: the public URL check was inconclusive (see `detail`). */
	unconfirmed?: boolean;
}

/** Network calls the probes make, injectable for tests. */
export interface TunnelProbeDeps {
	fetch: (url: string, init: RequestInit, timeoutMs: number) => Promise<Response>;
	lookup: (hostname: string) => Promise<unknown>;
}

const defaultProbeDeps: TunnelProbeDeps = {
	fetch: fetchWithTimeout,
	lookup: (hostname) => dnsLookup(hostname),
};

function errorCode(err: unknown): string | undefined {
	const code = (err as NodeJS.ErrnoException | null)?.code;
	return typeof code === 'string' ? code : undefined;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Release a response body the probe does not read. */
function discardBody(response: Response): void {
	void response.body?.cancel().catch(() => {});
}

/** Ask cloudflared how many edge connections it holds (`GET /ready`). */
export async function probeCloudflaredReady(
	metricsAddress: string,
	deps: TunnelProbeDeps = defaultProbeDeps
): Promise<{ verdict: TunnelProbeVerdict; connections: number | null }> {
	try {
		const response = await deps.fetch(`http://${metricsAddress}/ready`, {}, METRICS_TIMEOUT_MS);
		const body = (await response.json().catch(() => null)) as { readyConnections?: unknown } | null;
		const connections = typeof body?.readyConnections === 'number' ? body.readyConnections : null;
		if (connections !== null) {
			return { verdict: connections > 0 ? 'up' : 'down', connections };
		}
		// No count in the body: `/ready` answers 200 when connected, 503 when not.
		if (response.status === 200) return { verdict: 'up', connections: null };
		if (response.status === 503) return { verdict: 'down', connections: 0 };
		return { verdict: 'unknown', connections: null };
	} catch {
		// Metrics unreadable (older cloudflared, port taken): say nothing.
		return { verdict: 'unknown', connections: null };
	}
}

/**
 * Probe the tunnel's public URL the way a remote browser reaches it: resolve
 * the hostname, then request the web server's TUNNEL_PROBE_PATH.
 * `offline` means this machine cannot resolve anything, so the result says
 * nothing about the tunnel and a restart could not help.
 */
export async function probePublicUrl(
	url: string,
	deps: TunnelProbeDeps = defaultProbeDeps,
	{ named = false }: { named?: boolean } = {}
): Promise<{ verdict: TunnelProbeVerdict | 'offline'; detail: string }> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return { verdict: 'unknown', detail: 'tunnel URL is not valid' };
	}

	try {
		await deps.lookup(parsed.hostname);
	} catch (err) {
		const code = errorCode(err);
		if (code === 'ENOTFOUND' || code === 'ENODATA') {
			try {
				await deps.lookup(TUNNEL_EDGE_HOST);
			} catch {
				return { verdict: 'offline', detail: 'DNS is not answering; this machine looks offline' };
			}
			// A named hostname is a DNS route the user made in Cloudflare. Restarting
			// cloudflared cannot create it, so its absence must not count as down.
			if (named) {
				return {
					verdict: 'unknown',
					detail: `${parsed.hostname} does not resolve; check its DNS route in Cloudflare`,
				};
			}
			return { verdict: 'down', detail: `${parsed.hostname} does not resolve (NXDOMAIN)` };
		}
		return { verdict: 'offline', detail: `DNS lookup failed (${code ?? errorMessage(err)})` };
	}

	try {
		const response = await deps.fetch(
			`${parsed.origin}${TUNNEL_PROBE_PATH}`,
			{ redirect: 'manual' },
			PUBLIC_TIMEOUT_MS
		);
		discardBody(response);
		if (response.ok) return { verdict: 'up', detail: 'public URL answered' };
		if (response.status === CLOUDFLARE_NO_TUNNEL_STATUS) {
			return { verdict: 'down', detail: 'Cloudflare reports no connected tunnel (HTTP 530)' };
		}
		return { verdict: 'unknown', detail: `public URL answered HTTP ${response.status}` };
	} catch (err) {
		// A timeout's own message quotes the URL, and `detail` is logged and shown.
		const reason = isFetchTimeoutError(err) ? 'timed out' : errorMessage(err);
		return { verdict: 'unknown', detail: `public URL request failed: ${reason}` };
	}
}

/**
 * One reachability verdict from both probes. The public probe wins when it is
 * conclusive (a remote browser sees what it sees); cloudflared reporting zero
 * edge connections counts as down unless the public URL still answers.
 */
export function combineTunnelProbes(
	ready: { verdict: TunnelProbeVerdict; connections: number | null } | null,
	pub: { verdict: TunnelProbeVerdict | 'offline'; detail: string }
): TunnelProbeResult {
	const connections = ready?.connections ?? null;
	const edge =
		ready?.verdict === 'down'
			? 'cloudflared reports 0 edge connections'
			: connections !== null
				? `${connections} edge connection${connections === 1 ? '' : 's'}`
				: null;
	const detail = edge ? `${edge}; ${pub.detail}` : pub.detail;

	if (pub.verdict === 'offline') return { verdict: 'unknown', connections, detail };
	if (pub.verdict === 'down') return { verdict: 'down', connections, detail };
	if (pub.verdict === 'up') return { verdict: 'up', connections, detail };
	if (ready?.verdict === 'down') return { verdict: 'down', connections, detail };
	if (ready?.verdict === 'up') return { verdict: 'up', connections, detail, unconfirmed: true };
	return { verdict: 'unknown', connections, detail };
}

/** Probe a tunnel from both sides at once. */
export async function probeTunnelHealth(
	target: TunnelProbeTarget,
	deps: TunnelProbeDeps = defaultProbeDeps
): Promise<TunnelProbeResult> {
	const [ready, pub] = await Promise.all([
		target.metricsAddress ? probeCloudflaredReady(target.metricsAddress, deps) : null,
		probePublicUrl(target.url, deps, { named: target.named }),
	]);
	return combineTunnelProbes(ready, pub);
}

export interface TunnelHealthMonitorOptions {
	probe: (target: TunnelProbeTarget) => Promise<TunnelProbeResult>;
	/** The tunnel stayed down past the grace period: restart it. */
	onDown: (reason: string) => void;
	/** The health snapshot changed state. */
	onChange?: () => void;
	intervalMs?: number;
	graceMs?: number;
	minDownProbes?: number;
	now?: () => number;
}

function freshRunHealth(previous?: TunnelHealth): TunnelHealth {
	return {
		state: 'unknown',
		connections: null,
		detail: null,
		unconfirmed: false,
		lastCheckedAt: null,
		downSince: null,
		restarts: previous?.restarts ?? 0,
		lastRestartAt: previous?.lastRestartAt ?? null,
		lastRestartReason: previous?.lastRestartReason ?? null,
	};
}

/**
 * Probes one established tunnel on a timer and calls `onDown` once it has
 * been down for `graceMs` across at least `minDownProbes` probes. The owner
 * calls `watch` on every connect and `pause` when the process goes away;
 * restart counts survive both and clear only on `reset`.
 */
export class TunnelHealthMonitor {
	private readonly probe: TunnelHealthMonitorOptions['probe'];
	private readonly onDown: TunnelHealthMonitorOptions['onDown'];
	private readonly onChange: () => void;
	private readonly intervalMs: number;
	private readonly graceMs: number;
	private readonly minDownProbes: number;
	private readonly now: () => number;

	private target: TunnelProbeTarget | null = null;
	private timer: NodeJS.Timeout | null = null;
	// Bumped by watch/pause/reset so a probe that lands late is dropped.
	private epoch = 0;
	private consecutiveDown = 0;
	private lastProbeAt: number | null = null;
	private health: TunnelHealth = freshRunHealth();

	constructor(options: TunnelHealthMonitorOptions) {
		this.probe = options.probe;
		this.onDown = options.onDown;
		this.onChange = options.onChange ?? (() => {});
		this.intervalMs = options.intervalMs ?? TUNNEL_HEALTH_INTERVAL_MS;
		this.graceMs = options.graceMs ?? TUNNEL_HEALTH_GRACE_MS;
		this.minDownProbes = options.minDownProbes ?? TUNNEL_HEALTH_MIN_DOWN_PROBES;
		// Read the clock on each call, so a clock swapped in later (a test) is honored.
		this.now = options.now ?? (() => Date.now());
	}

	/** Start probing a freshly established tunnel. */
	watch(target: TunnelProbeTarget): void {
		this.stopTimer();
		this.epoch++;
		this.target = { ...target };
		this.consecutiveDown = 0;
		this.lastProbeAt = null;
		this.health = freshRunHealth(this.health);
		this.schedule();
	}

	/** cloudflared printed its metrics address after the tunnel came up. */
	setMetricsAddress(metricsAddress: string): void {
		if (this.target) this.target = { ...this.target, metricsAddress };
	}

	/** Stop probing; keep the restart history. */
	pause(): void {
		this.stopTimer();
		this.epoch++;
		this.target = null;
		this.consecutiveDown = 0;
		this.lastProbeAt = null;
		this.health = freshRunHealth(this.health);
	}

	/** Stop probing and forget the restart history (the user stopped the tunnel). */
	reset(): void {
		this.pause();
		this.health = freshRunHealth();
	}

	/** The health of the watched tunnel, or null when none is watched. */
	snapshot(): TunnelHealth | null {
		return this.target ? { ...this.health } : null;
	}

	/** Run one probe now. The timer calls this; tests may too. */
	async check(): Promise<void> {
		const target = this.target;
		if (!target) return;
		const epoch = this.epoch;
		let result: TunnelProbeResult;
		try {
			result = await this.probe(target);
		} catch (err) {
			result = {
				verdict: 'unknown',
				connections: null,
				detail: `probe failed: ${errorMessage(err)}`,
			};
		}
		if (epoch !== this.epoch || !this.target) return;
		this.record(result);
	}

	private schedule(): void {
		this.stopTimer();
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.check().finally(() => {
				if (this.target && !this.timer) this.schedule();
			});
		}, this.intervalMs);
		this.timer.unref?.();
	}

	private stopTimer(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	private record(result: TunnelProbeResult): void {
		const now = this.now();
		// A gap far past the interval means the machine slept. Time asleep is not
		// time down, and cloudflared needs a moment to reconnect after a wake.
		if (this.lastProbeAt !== null && now - this.lastProbeAt > this.intervalMs * 3) {
			this.consecutiveDown = 0;
			this.health.downSince = null;
		}
		this.lastProbeAt = now;

		const previousState = this.health.state;
		const previousUnconfirmed = this.health.unconfirmed;
		const health: TunnelHealth = {
			...this.health,
			connections: result.connections,
			detail: result.detail,
			unconfirmed: result.verdict === 'up' && result.unconfirmed === true,
			lastCheckedAt: now,
		};

		if (result.verdict === 'up') {
			health.state = 'healthy';
			health.downSince = null;
			this.consecutiveDown = 0;
		} else if (result.verdict === 'down') {
			health.state = 'down';
			health.downSince = health.downSince ?? now;
			this.consecutiveDown += 1;
		} else {
			// Offline or inconclusive: this run of down probes proves nothing.
			health.state = 'unknown';
			health.downSince = null;
			this.consecutiveDown = 0;
		}
		this.health = health;

		if (health.state !== previousState) {
			const log = health.state === 'down' ? logger.error : logger.info;
			log.call(logger, `Tunnel health: ${health.state} (${result.detail})`, 'TunnelHealth');
		}

		if (
			health.state === 'down' &&
			health.downSince !== null &&
			this.consecutiveDown >= this.minDownProbes &&
			now - health.downSince >= this.graceMs
		) {
			const reason = `Tunnel unreachable for ${Math.round((now - health.downSince) / 1000)}s: ${result.detail}`;
			const restarts = health.restarts + 1;
			this.pause();
			this.health = { ...this.health, restarts, lastRestartAt: now, lastRestartReason: reason };
			logger.error(`${reason}. Restarting the tunnel.`, 'TunnelHealth');
			this.onChange();
			this.onDown(reason);
			return;
		}

		if (health.state !== previousState || health.unconfirmed !== previousUnconfirmed) {
			this.onChange();
		}
	}
}
