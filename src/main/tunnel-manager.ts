import { ChildProcess, spawn, execFileSync } from 'child_process';
import { logger } from './utils/logger';
import { getCloudflaredPath, isCloudflaredInstalled, getExpandedEnv } from './utils/cliDetection';
import { isWindows } from '../shared/platformDetection';
import { isTunnelToken, type NamedTunnelConfig } from '../shared/liveMode';
import {
	TunnelHealthMonitor,
	defaultTunnelHealthProbes,
	parseMetricsAddress,
	type TunnelHealth,
	type TunnelHealthProbes,
} from './tunnel-health';

export type { TunnelHealth } from './tunnel-health';

export interface TunnelStatus {
	isRunning: boolean;
	url: string | null;
	error: string | null;
	/** The health watchdog's view while the tunnel runs; absent otherwise. */
	health?: TunnelHealth;
}

/**
 * Loopback metrics server for cloudflared, on a port the OS picks. Its `/ready`
 * endpoint reports the edge connection count to the health watchdog; the
 * address cloudflared bound is read back from its log.
 */
const CLOUDFLARED_METRICS_ARGS = ['--metrics', '127.0.0.1:0'];

export interface TunnelResult {
	success: boolean;
	url?: string;
	error?: string;
}

// Supervision tuning. Quick tunnels (trycloudflare.com) are ephemeral: Cloudflare
// tears them down on network changes, Wi-Fi roams, and sleep/wake, and the process
// exits. Without a supervisor the app is left displaying a dead hostname that no
// longer resolves (ERR_NAME_NOT_RESOLVED). We respawn with exponential backoff and
// give up only after a run of consecutive failures (e.g. cloudflared removed).
const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
const MAX_CONSECUTIVE_FAILURES = 6;
const STARTUP_TIMEOUT_MS = 30000;
/** How long a SIGTERM gets before cloudflared is SIGKILLed (POSIX). */
const SIGTERM_GRACE_MS = 3000;

/** A quick tunnel prints its address; this pulls it out of cloudflared's log. */
const QUICK_TUNNEL_URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

/**
 * A named tunnel prints no address (the hostname is routed in Cloudflare), so
 * the first registered edge connection is the signal that it is up.
 */
const NAMED_TUNNEL_CONNECTED_PATTERN = /Registered tunnel connection/i;

/**
 * cloudflared output that no retry can fix: a wrong token, a deleted tunnel, or
 * missing credentials. Supervision stops on these instead of spending its
 * retries. A token that parses but names no live tunnel never exits on its own
 * (cloudflared retries forever with "Register tunnel error from server side"),
 * so the first match also ends the process.
 */
const NAMED_TUNNEL_FATAL_PATTERNS: Array<{ pattern: RegExp; message: string }> = [
	{
		pattern: /tunnel token is not valid|invalid tunnel secret|Unauthorized/i,
		message: 'Cloudflare rejected the tunnel token. Copy it again from the Cloudflare dashboard.',
	},
	{
		pattern: /Register tunnel error from server side/i,
		message:
			'Cloudflare refused this tunnel: it was deleted, or the token is wrong. Copy the token again from the Cloudflare dashboard.',
	},
	{
		pattern: /credentials file .*(doesn't exist|not found)|Tunnel credentials file/i,
		message:
			'No credentials for this tunnel on this machine. Run `cloudflared tunnel create <name>` here, or use a tunnel token.',
	},
	{
		pattern: /Cannot determine default origin certificate|tunnel .* not found/i,
		message:
			'cloudflared cannot find that tunnel. Run `cloudflared tunnel login`, or use a tunnel token.',
	},
];

/**
 * The cloudflared command line and environment for a tunnel to `port`. The
 * token goes in TUNNEL_TOKEN, never on the command line, where any local user
 * could read it with `ps`.
 */
export function buildCloudflaredInvocation(
	port: number,
	named: NamedTunnelConfig | null,
	baseEnv: NodeJS.ProcessEnv
): { args: string[]; env: NodeJS.ProcessEnv } {
	// 127.0.0.1, not `localhost`: the web server listens on IPv4 only, and
	// `localhost` can resolve to ::1 first.
	const origin = `http://127.0.0.1:${port}`;
	if (!named) {
		return {
			args: ['tunnel', ...CLOUDFLARED_METRICS_ARGS, '--url', origin, '--protocol', 'http2'],
			env: baseEnv,
		};
	}
	const tunnel = named.tunnel.trim();
	const runArgs = [
		'tunnel',
		...CLOUDFLARED_METRICS_ARGS,
		'--protocol',
		'http2',
		'run',
		'--url',
		origin,
	];
	if (isTunnelToken(tunnel)) {
		return { args: runArgs, env: { ...baseEnv, TUNNEL_TOKEN: tunnel } };
	}
	return { args: [...runArgs, tunnel], env: baseEnv };
}

export interface TunnelManagerOptions {
	/** Health probes (tests pass fakes); defaults to the real loopback, DNS and HTTP probes. */
	healthProbes?: TunnelHealthProbes;
}

export class TunnelManager {
	private process: ChildProcess | null = null;
	private url: string | null = null;
	private error: string | null = null;
	private stopping = false;

	// Health watchdog for the current connection (null until it connects). It
	// catches a cloudflared that stays alive but lost the edge, which exit
	// supervision cannot see.
	private health: TunnelHealthMonitor | null = null;
	// Set when the watchdog kills cloudflared, so the exit reports why.
	private healthRestartReason: string | null = null;

	constructor(private readonly options: TunnelManagerOptions = {}) {}

	// Supervision state. When `supervise` is true, an unexpected process exit
	// triggers an automatic restart. `stop()` clears it so a user-initiated stop
	// stays stopped.
	private supervise = false;
	private supervisedPort: number | null = null;
	// The user's own tunnel for this run, or null for a quick tunnel.
	private named: NamedTunnelConfig | null = null;
	private restartTimer: NodeJS.Timeout | null = null;
	private backoffMs = INITIAL_BACKOFF_MS;
	private consecutiveFailures = 0;

	// Bumped by stop(). A start that sees a different value after an await was
	// stopped while it waited, so it must not spawn or report success.
	private generation = 0;
	private establishedListeners = new Set<(url: string) => void>();

	/** Call `listener` with the URL each time a tunnel connects, including supervised reconnects. */
	onEstablished(listener: (url: string) => void): () => void {
		this.establishedListeners.add(listener);
		return () => {
			this.establishedListeners.delete(listener);
		};
	}

	/**
	 * Start a tunnel to `port`: a quick tunnel (new trycloudflare.com address)
	 * or, with `named`, the user's own tunnel on its fixed hostname.
	 */
	async start(port: number, named: NamedTunnelConfig | null = null): Promise<TunnelResult> {
		// Validate port number
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			return { success: false, error: `Invalid port number: ${port}` };
		}

		// Stop any existing tunnel first (also cancels supervision + timers)
		await this.stop();
		const generation = this.generation;

		// Ensure cloudflared is installed and get its path
		const installed = await isCloudflaredInstalled();
		if (generation !== this.generation) {
			return { success: false, error: 'Tunnel start was cancelled' };
		}
		if (!installed) {
			return { success: false, error: 'cloudflared is not installed' };
		}

		// Enable supervision for this port before the first spawn so an early
		// death (network flap during startup) is retried rather than left dead.
		this.supervise = true;
		this.supervisedPort = port;
		this.named = named;
		this.backoffMs = INITIAL_BACKOFF_MS;
		this.consecutiveFailures = 0;

		return this.spawnTunnel(port);
	}

	/**
	 * Spawn a single cloudflared tunnel for `port`. Resolves once the tunnel is
	 * up (a quick tunnel's trycloudflare.com URL is parsed, or a named tunnel
	 * registers its first connection) or on timeout/early-exit (failure).
	 * Unexpected exits while supervising trigger an automatic restart via the
	 * exit handler; the returned promise reflects only this individual attempt.
	 */
	private spawnTunnel(port: number): Promise<TunnelResult> {
		const cloudflaredBinary = getCloudflaredPath() || 'cloudflared';
		const named = this.named;

		return new Promise((resolve) => {
			this.stopping = false;
			// stop() bumps this. A URL this process prints after a stop (during
			// the SIGTERM wait) must not count as a connection.
			const generation = this.generation;
			logger.info(
				named
					? `Starting cloudflared named tunnel for ${named.hostname} -> port ${port} using ${cloudflaredBinary}`
					: `Starting cloudflared tunnel for port ${port} using ${cloudflaredBinary}`,
				'TunnelManager'
			);

			// Pass the expanded env so the fallback bare 'cloudflared' name resolves
			// even when the app was launched from the Dock (no shell PATH). The
			// absolute path from detection already works; this is belt-and-braces.
			const { args, env } = buildCloudflaredInvocation(port, named, getExpandedEnv());
			this.process = spawn(cloudflaredBinary, args, { env });

			let resolved = false;
			let outputBuffer = '';
			// Set when cloudflared reports a problem no restart can fix.
			let fatalError: string | null = null;

			// cloudflared can print its metrics address before or after the tunnel
			// URL, so read it with its own listener that stays until it is found.
			const proc = this.process;
			let metricsAddress: string | null = null;
			let metricsBuffer = '';
			const handleMetricsOutput = (data: Buffer) => {
				// Parse the whole buffer before trimming: one chunk can carry the
				// address line plus more than the retained suffix.
				metricsBuffer += data.toString();
				metricsAddress = parseMetricsAddress(metricsBuffer);
				if (metricsAddress) {
					proc.stderr?.off('data', handleMetricsOutput);
					proc.stdout?.off('data', handleMetricsOutput);
					return;
				}
				metricsBuffer = metricsBuffer.slice(-4096);
			};
			proc.stderr?.on('data', handleMetricsOutput);
			proc.stdout?.on('data', handleMetricsOutput);

			// Timeout after STARTUP_TIMEOUT_MS
			const timeout = setTimeout(() => {
				if (!resolved) {
					resolved = true;
					logger.error('Tunnel startup timed out', 'TunnelManager');
					// Kill just this process; the exit handler decides whether to
					// schedule a supervised restart. Do NOT call stop() here - that
					// would cancel supervision.
					this.killCurrentProcess();
					resolve({ success: false, error: 'Tunnel startup timed out (30s)' });
				}
			}, STARTUP_TIMEOUT_MS);

			const handleOutput = (data: Buffer) => {
				const output = data.toString();
				outputBuffer += output;
				logger.info(`cloudflared output: ${output}`, 'TunnelManager');

				if (named && !fatalError) {
					fatalError =
						NAMED_TUNNEL_FATAL_PATTERNS.find(({ pattern }) => pattern.test(outputBuffer))
							?.message ?? null;
					if (fatalError && !resolved && generation === this.generation) {
						// Fail now rather than at the 30s timeout, and do not retry: the
						// next attempt would hit the same refusal.
						resolved = true;
						clearTimeout(timeout);
						this.error = fatalError;
						this.supervise = false;
						this.supervisedPort = null;
						logger.error(`Named tunnel cannot start: ${fatalError}`, 'TunnelManager');
						this.killCurrentProcess();
						resolve({ success: false, error: fatalError });
						return;
					}
				}

				// A quick tunnel's address is in the log; a named tunnel's is the
				// hostname the user routed, confirmed by its first registered connection.
				const establishedUrl = named
					? NAMED_TUNNEL_CONNECTED_PATTERN.test(outputBuffer)
						? `https://${named.hostname}`
						: null
					: (outputBuffer.match(QUICK_TUNNEL_URL_PATTERN)?.[0] ?? null);
				if (establishedUrl && !resolved && !this.stopping && generation === this.generation) {
					this.url = establishedUrl;
					this.error = null;
					// A fresh URL means the tunnel established - reset backoff so a
					// later drop recovers quickly instead of inheriting stale delay.
					this.consecutiveFailures = 0;
					this.backoffMs = INITIAL_BACKOFF_MS;
					clearTimeout(timeout);
					resolved = true;
					this.process?.stderr?.off('data', handleOutput);
					this.process?.stdout?.off('data', handleOutput);
					logger.info(`Tunnel established: ${this.url}`, 'TunnelManager');
					this.startHealthMonitor(establishedUrl, () => metricsAddress, !named);
					for (const listener of this.establishedListeners) listener(establishedUrl);
					resolve({ success: true, url: this.url });
				}
			};

			// cloudflared outputs the URL to stderr, but also listen on stdout as a fallback
			this.process.stderr?.on('data', handleOutput);
			this.process.stdout?.on('data', handleOutput);

			this.process.on('error', (err) => {
				clearTimeout(timeout);
				if (!resolved) {
					resolved = true;
					this.error = `Failed to start cloudflared: ${err.message}`;
					logger.error(this.error, 'TunnelManager');
					resolve({ success: false, error: this.error });
				}
				// If already resolved, an 'exit' will follow and drive supervision.
			});

			this.process.on('exit', (code) => {
				logger.info(`cloudflared exited with code ${code}`, 'TunnelManager');
				// A predecessor that outlived stop() (SIGKILL fallback) or was replaced
				// must not touch the replacement's state. Settle only this attempt.
				if (this.process !== proc) {
					clearTimeout(timeout);
					if (!resolved) {
						resolved = true;
						resolve({ success: false, error: `cloudflared exited unexpectedly (code ${code})` });
					}
					return;
				}
				this.stopHealthMonitor();
				const exitError =
					fatalError ??
					this.healthRestartReason ??
					`cloudflared exited unexpectedly (code ${code})`;
				this.healthRestartReason = null;
				if (!resolved) {
					resolved = true;
					clearTimeout(timeout);
					this.error = exitError;
					resolve({ success: false, error: this.error });
				} else if (!this.stopping) {
					this.error = exitError;
					logger.error(this.error, 'TunnelManager');
				}

				const wasStopping = this.stopping;
				this.process = null;
				this.stopping = false;

				// Unexpected exit while supervising: the stale URL is now invalid
				// (its DNS record is gone), so clear it and schedule a restart.
				if (this.supervise && !wasStopping) {
					this.url = null;
					this.onUnexpectedExit();
				}
			});
		});
	}

	/** Increment failure count and schedule a restart, or give up after too many. */
	private onUnexpectedExit(): void {
		this.consecutiveFailures += 1;
		if (this.consecutiveFailures > MAX_CONSECUTIVE_FAILURES) {
			this.error = `Tunnel failed to reconnect after ${MAX_CONSECUTIVE_FAILURES} attempts`;
			logger.error(this.error, 'TunnelManager');
			this.supervise = false;
			this.supervisedPort = null;
			return;
		}
		this.scheduleRestart();
	}

	/** Schedule one delayed respawn with exponential backoff. */
	private scheduleRestart(): void {
		if (this.restartTimer || !this.supervise || this.supervisedPort === null) {
			return;
		}
		const delay = this.backoffMs;
		this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
		logger.info(
			`Scheduling tunnel restart in ${delay}ms (failure ${this.consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES})`,
			'TunnelManager'
		);
		this.restartTimer = setTimeout(() => {
			this.restartTimer = null;
			if (!this.supervise || this.supervisedPort === null) {
				return;
			}
			// Fire and forget: success resets counters in handleOutput; failure
			// exits and re-enters onUnexpectedExit via the exit handler.
			void this.spawnTunnel(this.supervisedPort);
		}, delay);
	}

	/**
	 * Watch the connection that just came up. When it stays unreachable, kill
	 * cloudflared: the exit handler then restarts it under supervision, and the
	 * new connection's URL reaches every `onEstablished` listener (the Stable
	 * Link relay among them).
	 */
	private startHealthMonitor(
		url: string,
		metricsAddress: () => string | null,
		nxdomainIsDown: boolean
	): void {
		this.stopHealthMonitor();
		const monitor = new TunnelHealthMonitor({
			url,
			metricsAddress,
			nxdomainIsDown,
			probes: this.options.healthProbes ?? defaultTunnelHealthProbes,
			onUnhealthy: (health) => {
				if (this.health !== monitor || !this.supervise || this.stopping) return;
				this.healthRestartReason = `Tunnel stopped answering (${health.detail ?? 'unreachable'}); restarting`;
				logger.error(this.healthRestartReason, 'TunnelManager');
				this.killCurrentProcess();
			},
		});
		this.health = monitor;
		monitor.start();
	}

	private stopHealthMonitor(): void {
		this.health?.stop();
		this.health = null;
	}

	/** Kill the current cloudflared process without touching supervision state. */
	private killCurrentProcess(): void {
		const proc = this.process;
		if (!proc) return;
		if (isWindows() && proc.pid) {
			try {
				execFileSync('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { timeout: 5000 });
			} catch {
				// Already dead - fine.
			}
		} else {
			try {
				proc.kill('SIGTERM');
			} catch {
				// Already dead - fine.
			}
			// A wedged cloudflared can ignore SIGTERM and never exit. Escalate so the
			// restart that follows cannot wait forever on it.
			const escalate = setTimeout(() => {
				try {
					proc.kill('SIGKILL');
				} catch {
					// Process may already be dead
				}
			}, SIGTERM_GRACE_MS);
			proc.once('exit', () => clearTimeout(escalate));
		}
	}

	async stop(): Promise<void> {
		this.generation++;
		// Cancel supervision first so the impending exit is treated as intentional.
		this.supervise = false;
		this.supervisedPort = null;
		this.named = null;
		this.backoffMs = INITIAL_BACKOFF_MS;
		this.consecutiveFailures = 0;
		if (this.restartTimer) {
			clearTimeout(this.restartTimer);
			this.restartTimer = null;
		}
		this.stopHealthMonitor();
		this.healthRestartReason = null;

		if (this.process) {
			logger.info('Stopping tunnel', 'TunnelManager');
			this.stopping = true;
			const proc = this.process;

			if (isWindows() && proc.pid) {
				// On Windows, POSIX signals don't terminate process trees.
				// Use taskkill /t /f synchronously to ensure the process tree is
				// dead before the app exits (stop() is called during shutdown).
				try {
					execFileSync('taskkill', ['/pid', String(proc.pid), '/t', '/f'], {
						timeout: 5000,
					});
				} catch {
					// taskkill returns non-zero if the process is already dead, which is fine
				}
			} else {
				proc.kill('SIGTERM');
			}

			// Wait for process to exit with timeout
			await new Promise<void>((resolve) => {
				const timeout = setTimeout(() => {
					// Force kill if SIGTERM didn't work (POSIX only; Windows already used taskkill)
					if (!isWindows()) {
						try {
							proc.kill('SIGKILL');
						} catch {
							// Process may already be dead
						}
					}
					resolve();
				}, SIGTERM_GRACE_MS);

				proc.once('exit', () => {
					clearTimeout(timeout);
					resolve();
				});
			});

			this.process = null;
		}
		this.stopping = false;
		this.url = null;
		this.error = null;
	}

	getStatus(): TunnelStatus {
		const isRunning = this.process !== null && this.url !== null;
		return {
			isRunning,
			url: this.url,
			error: this.error,
			...(isRunning && this.health ? { health: this.health.getHealth() } : {}),
		};
	}
}

export const tunnelManager = new TunnelManager();
