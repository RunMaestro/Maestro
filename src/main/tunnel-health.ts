/**
 * Health watchdog for a running cloudflared tunnel.
 *
 * TunnelManager restarts cloudflared when the process exits. A cloudflared can
 * also stay alive with zero edge connections while its quick-tunnel hostname
 * stops resolving: the process never exits, so exit supervision never fires
 * and the app keeps advertising a dead address (issue #2422). This monitor
 * probes the tunnel while it runs and asks for a restart once it has been
 * confirmed down for long enough.
 *
 * Two probes per check:
 * - cloudflared's own `/ready` on its loopback metrics server (edge connection
 *   count). 200 is up, 503 is down.
 * - the public URL: a DNS lookup (NXDOMAIN is down for a quick tunnel), then an
 *   HTTP request (Cloudflare answers 530 when no connector serves the hostname).
 *
 * A check is DOWN only when the public probe says down and `/ready` does not
 * say up. A public "down" is an answer from a DNS server or from Cloudflare, so
 * it also proves the machine is online: an offline machine gets transport
 * errors, which count as unknown and never as down. When cloudflared reports
 * live edge connections, a restart of the connector cannot help, so it is not
 * asked for.
 */

import { promises as dns } from 'dns';
import { fetchWithTimeout, fetchWithBodyTimeout } from './utils/fetchWithTimeout';
import type { TunnelHealth } from '../shared/liveMode';

export type { TunnelHealth, TunnelHealthState } from '../shared/liveMode';

/** The outcome of one probe. `unknown` never counts toward a restart. */
export type ProbeVerdict = 'up' | 'down' | 'unknown';

export interface ProbeResult {
	verdict: ProbeVerdict;
	/** Plain-words reason, shown in `maestro-cli live status`. */
	detail: string | null;
}

/** cloudflared's `/ready` answer, plus its edge connection count when known. */
export interface ReadyProbeResult extends ProbeResult {
	connections: number | null;
}

export interface TunnelHealthProbes {
	ready(metricsAddress: string): Promise<ReadyProbeResult>;
	publicUrl(url: string, options: { nxdomainIsDown: boolean }): Promise<ProbeResult>;
}

/** Wait after the tunnel connects before the first check (DNS propagation). */
export const HEALTH_FIRST_CHECK_DELAY_MS = 30_000;
/** Gap between checks. */
export const HEALTH_CHECK_INTERVAL_MS = 20_000;
/** How long a down streak must last before a restart. */
export const HEALTH_DOWN_THRESHOLD_MS = 60_000;
/** How many down checks a streak needs before a restart. */
export const HEALTH_MIN_DOWN_CHECKS = 3;
const READY_PROBE_TIMEOUT_MS = 5_000;
const PUBLIC_PROBE_TIMEOUT_MS = 10_000;

/** cloudflared logs the address of its metrics server at startup. */
const METRICS_ADDRESS_PATTERN = /Starting metrics server on ([^\s/]+)\/metrics/i;

/** The metrics server address cloudflared printed, or null when not seen yet. */
export function parseMetricsAddress(output: string): string | null {
	return output.match(METRICS_ADDRESS_PATTERN)?.[1] ?? null;
}

/** DNS error codes that mean the name does not exist (an authoritative answer). */
const NXDOMAIN_CODES = new Set(['ENOTFOUND']);

function errorCode(error: unknown): string {
	return (error as { code?: string } | null)?.code ?? 'error';
}

export const defaultTunnelHealthProbes: TunnelHealthProbes = {
	async ready(metricsAddress) {
		try {
			return await fetchWithBodyTimeout(
				`http://${metricsAddress}/ready`,
				async (response) => {
					let connections: number | null = null;
					try {
						const body = (await response.json()) as { readyConnections?: unknown };
						if (typeof body.readyConnections === 'number') connections = body.readyConnections;
					} catch {
						// Body is not JSON: the status code alone decides.
					}
					if (response.status === 200) return { verdict: 'up', detail: null, connections };
					if (response.status === 503) {
						return {
							verdict: 'down',
							detail: 'cloudflared has no connection to the Cloudflare edge',
							connections: connections ?? 0,
						};
					}
					return {
						verdict: 'unknown',
						detail: `cloudflared /ready answered ${response.status}`,
						connections,
					};
				},
				{},
				READY_PROBE_TIMEOUT_MS
			);
		} catch (error) {
			return {
				verdict: 'unknown',
				detail: `cloudflared metrics unreachable (${errorCode(error)})`,
				connections: null,
			};
		}
	},

	async publicUrl(url, { nxdomainIsDown }) {
		let hostname: string;
		try {
			hostname = new URL(url).hostname;
		} catch {
			return { verdict: 'unknown', detail: 'tunnel URL is not a valid URL' };
		}
		// c-ares, not getaddrinfo: an offline macOS can report ENOTFOUND from
		// getaddrinfo, while c-ares reports NXDOMAIN only on a server's answer.
		try {
			await dns.resolve4(hostname);
		} catch (error) {
			const code = errorCode(error);
			if (NXDOMAIN_CODES.has(code)) {
				return nxdomainIsDown
					? { verdict: 'down', detail: `${hostname} does not resolve (NXDOMAIN)` }
					: {
							verdict: 'unknown',
							detail: `${hostname} does not resolve; check its DNS route in Cloudflare`,
						};
			}
			// ENODATA (no A record, e.g. IPv6 only) falls through to the HTTP probe.
			if (code !== 'ENODATA') {
				return { verdict: 'unknown', detail: `DNS lookup failed (${code})` };
			}
		}
		try {
			const response = await fetchWithTimeout(
				url,
				{ method: 'GET', redirect: 'manual' },
				PUBLIC_PROBE_TIMEOUT_MS
			);
			void response.body?.cancel().catch(() => undefined);
			if (response.status === 530) {
				return { verdict: 'down', detail: 'Cloudflare reports no tunnel for this address (530)' };
			}
			// Any other answer came through the tunnel, or at least reached a live
			// connector (a 502 means the tunnel is up and the origin is not).
			return { verdict: 'up', detail: null };
		} catch (error) {
			return { verdict: 'unknown', detail: `public URL unreachable (${errorCode(error)})` };
		}
	},
};

export interface TunnelHealthMonitorOptions {
	/** The public tunnel URL (no token path). */
	url: string;
	/** cloudflared's metrics server, or a getter that returns null until it is known. */
	metricsAddress: () => string | null;
	/** True for a quick tunnel: a vanished hostname is fixed by a restart. */
	nxdomainIsDown: boolean;
	/** Called once when the tunnel has been down long enough; the monitor stops. */
	onUnhealthy: (health: TunnelHealth) => void;
	probes?: TunnelHealthProbes;
	now?: () => number;
	firstCheckDelayMs?: number;
	intervalMs?: number;
	downThresholdMs?: number;
	minDownChecks?: number;
}

/**
 * Probes one tunnel connection on a timer. One monitor per established
 * connection: the owner stops it when cloudflared exits or the tunnel stops.
 */
export class TunnelHealthMonitor {
	private readonly probes: TunnelHealthProbes;
	private readonly now: () => number;
	private readonly intervalMs: number;
	private readonly firstCheckDelayMs: number;
	private readonly downThresholdMs: number;
	private readonly minDownChecks: number;
	private timer: NodeJS.Timeout | null = null;
	private stopped = false;
	private downChecks = 0;
	private health: TunnelHealth = {
		state: 'checking',
		lastCheckedAt: null,
		downSince: null,
		edgeConnections: null,
		detail: null,
	};

	constructor(private readonly options: TunnelHealthMonitorOptions) {
		this.probes = options.probes ?? defaultTunnelHealthProbes;
		this.now = options.now ?? Date.now;
		this.intervalMs = options.intervalMs ?? HEALTH_CHECK_INTERVAL_MS;
		this.firstCheckDelayMs = options.firstCheckDelayMs ?? HEALTH_FIRST_CHECK_DELAY_MS;
		this.downThresholdMs = options.downThresholdMs ?? HEALTH_DOWN_THRESHOLD_MS;
		this.minDownChecks = options.minDownChecks ?? HEALTH_MIN_DOWN_CHECKS;
	}

	start(): void {
		this.schedule(this.firstCheckDelayMs);
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	getHealth(): TunnelHealth {
		return { ...this.health };
	}

	private schedule(delayMs: number): void {
		if (this.stopped) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			const next = () => {
				if (this.health.state !== 'restarting') this.schedule(this.intervalMs);
			};
			// The probes catch their own failures; anything else is a bug that
			// must still reach Sentry, without ending the watchdog.
			void this.check().then(next, (error: unknown) => {
				next();
				throw error;
			});
		}, delayMs);
	}

	/** Run one check now. Exposed for tests; the timer calls it otherwise. */
	async check(): Promise<void> {
		if (this.stopped) return;
		const metricsAddress = this.options.metricsAddress();
		const [ready, publicProbe] = await Promise.all([
			metricsAddress
				? this.probes.ready(metricsAddress)
				: Promise.resolve<ReadyProbeResult>({
						verdict: 'unknown',
						detail: null,
						connections: null,
					}),
			this.probes.publicUrl(this.options.url, { nxdomainIsDown: this.options.nxdomainIsDown }),
		]);
		if (this.stopped) return;

		const now = this.now();
		// A long gap between checks means the machine slept: what was down before
		// says nothing about now, so the streak starts over.
		const lastCheckedAt = this.health.lastCheckedAt;
		if (lastCheckedAt !== null && now - lastCheckedAt > this.intervalMs * 3) {
			this.downChecks = 0;
			this.health.downSince = null;
		}
		this.health.lastCheckedAt = now;
		this.health.edgeConnections = ready.connections;

		const down = publicProbe.verdict === 'down' && ready.verdict !== 'up';
		const up = publicProbe.verdict === 'up' || ready.verdict === 'up';

		if (down) {
			this.downChecks += 1;
			this.health.downSince ??= now;
			this.health.state = 'unreachable';
			this.health.detail = [publicProbe.detail, ready.verdict === 'down' ? ready.detail : null]
				.filter(Boolean)
				.join('; ');
			if (
				this.downChecks >= this.minDownChecks &&
				now - this.health.downSince >= this.downThresholdMs
			) {
				this.health.state = 'restarting';
				this.stop();
				this.options.onUnhealthy(this.getHealth());
			}
			return;
		}
		if (up) {
			this.downChecks = 0;
			this.health.downSince = null;
			this.health.state = 'healthy';
			this.health.detail = null;
			return;
		}
		// Neither probe could tell: keep the streak as it is and say why.
		if (this.health.state === 'checking' || this.health.state === 'healthy') {
			this.health.detail = publicProbe.detail ?? ready.detail;
		}
	}
}
