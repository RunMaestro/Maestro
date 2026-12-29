/**
 * DevServerManager - automatic project dev server orchestration and tunnel
 * proxy registry.
 *
 * Supports two complementary flows:
 * 1. Managed dev servers: auto-detect how to run a workspace (Vite, Next.js,
 *    Python, Go, Rust, Rails, static HTML, or `.maestro/dev-server.json`),
 *    spawn and supervise the process, learn its listening loopback port, and
 *    tear down the process tree cleanly on stop/quit.
 * 2. Detected / exposed dev servers: watch terminal & agent output (or Browser
 *    Tab navigation) for `localhost:<port>` URLs, verify the port is actively
 *    listening on loopback, and register it so Maestro's WebServer proxies it
 *    immediately over both LAN and the Cloudflare tunnel.
 */

import { ChildProcess, spawn, execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import net from 'net';
import path from 'path';
import { logger } from '../utils/logger';
import { getExpandedEnv } from '../utils/cliDetection';
import { isWindows } from '../../shared/platformDetection';
import {
	buildDevServerExternalUrl,
	buildDevServerProxyPath,
	extractLoopbackUrls,
	isValidDevServerPort,
	parseLoopbackTarget,
	type DetectedDevCommand,
	type DevServerEntry,
	type DevServerFramework,
	type DevServerKind,
	type DevServerStatus,
	type ExposeDevServerRequest,
	type ExposeDevServerResult,
	type ResolveDevServerUrlResult,
	type StartDevServerRequest,
	type StartDevServerResult,
} from '../../shared/devServer';
import { detectProjectDevServer } from './project-detector';
import { startBuiltinStaticServer, type BuiltinStaticServer } from './static-server';

const LOG_CONTEXT = 'DevServerManager';
const MAX_LOG_LINES = 100;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const PORT_PROBE_TIMEOUT_MS = 350;
const PORT_POLL_INTERVAL_MS = 250;
const SIGTERM_GRACE_MS = 3_000;

/**
 * Matches agent output cues indicating the agent built or referenced a local
 * web app / dev server that should be auto-started if not already listening.
 */
const DEV_SERVER_TURN_SIGNAL_PATTERN =
	/\b(?:npm\s+run\s+dev|pnpm\s+(?:run\s+)?dev|yarn\s+dev|bun\s+(?:run\s+)?dev|vite\b|next\s+dev|nuxt\s+dev|astro\s+dev|uvicorn\b|flask\s+run|manage\.py\s+runserver|dev\s+server|development\s+server|live\s+preview|open\s+in\s+(?:a\s+|your\s+)?browser|index\.html)\b/i;

interface ObservedSessionContext {
	cwd: string;
	sessionName: string | null;
	sawDevServerSignal: boolean;
}

export interface DevServerUrlContext {
	previewToken: string | null;
	lanBaseUrl: string | null;
	tunnelBaseUrl: string | null;
	excludedPorts: ReadonlySet<number>;
}

interface InternalDevServer {
	id: string;
	sessionId: string | null;
	sessionName: string | null;
	cwd: string | null;
	kind: DevServerKind;
	status: DevServerStatus;
	label: string;
	framework: DevServerFramework | null;
	command: string | null;
	port: number | null;
	host: string;
	pid: number | null;
	startedAt: number;
	error: string | null;
	logs: string[];
	process: ChildProcess | null;
	staticServer: BuiltinStaticServer | null;
	stopping: boolean;
}

/**
 * Probe which loopback host (`127.0.0.1` or `::1`) is actively accepting TCP connections.
 */
export function probeLoopbackHost(
	port: number,
	timeoutMs: number = PORT_PROBE_TIMEOUT_MS
): Promise<'127.0.0.1' | '::1' | null> {
	if (!isValidDevServerPort(port)) return Promise.resolve(null);

	const tryHost = (host: '127.0.0.1' | '::1'): Promise<boolean> =>
		new Promise((resolve) => {
			const socket = net.connect({ host, port });
			let settled = false;
			const finish = (ok: boolean) => {
				if (settled) return;
				settled = true;
				socket.destroy();
				resolve(ok);
			};
			socket.setTimeout(timeoutMs, () => finish(false));
			socket.once('connect', () => finish(true));
			socket.once('error', () => finish(false));
		});

	// Try IPv4 loopback first, then IPv6 loopback (Next.js/Vite sometimes bind ::1 only).
	return tryHost('127.0.0.1').then((v4) =>
		v4 ? '127.0.0.1' : tryHost('::1').then((v6) => (v6 ? '::1' : null))
	);
}

/**
 * Probe whether a TCP service is actively accepting connections on loopback.
 */
export function probeLoopbackPort(
	port: number,
	timeoutMs: number = PORT_PROBE_TIMEOUT_MS
): Promise<boolean> {
	return probeLoopbackHost(port, timeoutMs).then((host) => host !== null);
}

function generateServerId(): string {
	return `srv-${randomBytes(4).toString('hex')}`;
}

function killProcessTree(proc: ChildProcess, immediate = false): Promise<void> {
	const pid = proc.pid;
	if (!pid) return Promise.resolve();

	if (isWindows()) {
		try {
			execFileSync('taskkill', ['/pid', String(pid), '/t', '/f'], { timeout: 5000 });
		} catch {
			// Process may already have exited.
		}
		return Promise.resolve();
	}

	if (immediate) {
		try {
			process.kill(-pid, 'SIGKILL');
		} catch {
			try {
				proc.kill('SIGKILL');
			} catch {
				// Already dead.
			}
		}
		return Promise.resolve();
	}

	return new Promise<void>((resolve) => {
		let finished = false;
		const done = () => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			resolve();
		};

		proc.once('exit', done);

		// Kill the detached process group so child dev-server workers (vite, esbuild,
		// uvicorn reloader) exit alongside the shell wrapper.
		try {
			process.kill(-pid, 'SIGTERM');
		} catch {
			try {
				proc.kill('SIGTERM');
			} catch {
				done();
				return;
			}
		}

		const timer = setTimeout(() => {
			try {
				process.kill(-pid, 'SIGKILL');
			} catch {
				try {
					proc.kill('SIGKILL');
				} catch {
					// Already dead.
				}
			}
			done();
		}, SIGTERM_GRACE_MS);
	});
}

function spawnShellCommand(command: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
	if (isWindows()) {
		return spawn('cmd.exe', ['/d', '/s', '/c', command], {
			cwd,
			env,
			windowsHide: true,
		});
	}
	const shell = env.SHELL || '/bin/sh';
	return spawn(shell, ['-c', command], {
		cwd,
		env,
		detached: true,
	});
}

export class DevServerManager {
	private servers = new Map<string, InternalDevServer>();
	private changeListeners = new Set<(servers: DevServerEntry[]) => void>();
	private urlContextProvider: () => DevServerUrlContext = () => ({
		previewToken: null,
		lanBaseUrl: null,
		tunnelBaseUrl: null,
		excludedPorts: new Set<number>(),
	});
	private pendingProbes = new Set<number>();
	private observedSessions = new Map<string, ObservedSessionContext>();
	private userStoppedCwds = new Set<string>();
	private portProbeFn: (port: number, timeoutMs?: number) => Promise<'127.0.0.1' | '::1' | null> =
		probeLoopbackHost;
	private inFlightStarts = new Map<string, Promise<StartDevServerResult>>();

	/** Wire the live WebServer/TunnelManager URL resolver. */
	setUrlContextProvider(provider: () => DevServerUrlContext): void {
		this.urlContextProvider = provider;
	}

	/** Override the port probe in unit tests. */
	setPortProbeForTests(fn: (port: number, timeoutMs?: number) => Promise<boolean>): void {
		this.portProbeFn = (port, timeoutMs) =>
			fn(port, timeoutMs).then((ok) => (ok ? '127.0.0.1' : null));
	}

	/** Subscribe to any server list/status/URL change. */
	onChange(listener: (servers: DevServerEntry[]) => void): () => void {
		this.changeListeners.add(listener);
		return () => {
			this.changeListeners.delete(listener);
		};
	}

	/** Re-broadcast current server entries (e.g. when Live Mode or Tunnel URL changes). */
	notifyUrlsChanged(): void {
		if (this.servers.size === 0) return;
		this.emitChanged();
	}

	private emitChanged(): void {
		const snapshot = this.list();
		for (const listener of this.changeListeners) {
			try {
				listener(snapshot);
			} catch (err) {
				logger.warn(`DevServer change listener threw: ${String(err)}`, LOG_CONTEXT);
			}
		}
	}

	private toPublicEntry(entry: InternalDevServer): DevServerEntry {
		const ctx = this.urlContextProvider();
		const hasPort = entry.port !== null && entry.status !== 'stopped';
		const formattedHost = entry.host.includes(':') ? `[${entry.host}]` : entry.host;
		const localUrl = hasPort ? `http://${formattedHost}:${entry.port}` : null;
		const proxyPath =
			hasPort && ctx.previewToken ? buildDevServerProxyPath(ctx.previewToken, entry.id) : null;
		const lanUrl =
			hasPort && ctx.previewToken && ctx.lanBaseUrl
				? buildDevServerExternalUrl(ctx.lanBaseUrl, ctx.previewToken, entry.id)
				: null;
		const tunnelUrl =
			hasPort && ctx.previewToken && ctx.tunnelBaseUrl
				? buildDevServerExternalUrl(ctx.tunnelBaseUrl, ctx.previewToken, entry.id)
				: null;

		return {
			id: entry.id,
			sessionId: entry.sessionId,
			sessionName: entry.sessionName,
			cwd: entry.cwd,
			kind: entry.kind,
			status: entry.status,
			label: entry.label,
			framework: entry.framework,
			command: entry.command,
			port: entry.port,
			host: entry.host,
			pid: entry.pid,
			startedAt: entry.startedAt,
			error: entry.error,
			localUrl,
			proxyPath,
			lanUrl,
			tunnelUrl,
			logsTail: entry.logs.slice(-50),
		};
	}

	private appendLogs(entry: InternalDevServer, rawChunk: string): void {
		const lines = rawChunk.replace(/\r\n/g, '\n').split('\n');
		for (const line of lines) {
			if (!line.trim()) continue;
			entry.logs.push(line);
			if (entry.logs.length > MAX_LOG_LINES) {
				entry.logs.shift();
			}
		}
	}

	/** List all active dev servers (optional session filter). */
	list(sessionId?: string): DevServerEntry[] {
		const entries: DevServerEntry[] = [];
		for (const server of this.servers.values()) {
			if (sessionId && server.sessionId !== sessionId) continue;
			entries.push(this.toPublicEntry(server));
		}
		return entries.sort((a, b) => b.startedAt - a.startedAt);
	}

	/** Look up a server by id or numeric port string. */
	get(idOrPort: string): DevServerEntry | null {
		const direct = this.servers.get(idOrPort);
		if (direct) return this.toPublicEntry(direct);
		const asPort = Number(idOrPort);
		if (isValidDevServerPort(asPort)) {
			for (const s of this.servers.values()) {
				if (s.port === asPort) return this.toPublicEntry(s);
			}
		}
		return null;
	}

	/** Return the loopback proxy target for `DevServerProxyRoutes`, or null if refused. */
	getProxyTarget(serverId: string): { host: string; port: number } | null {
		const entry = this.servers.get(serverId);
		if (!entry || entry.port === null) return null;
		if (entry.status !== 'running' && entry.status !== 'starting') return null;
		const { excludedPorts } = this.urlContextProvider();
		if (excludedPorts.has(entry.port)) return null;
		return { host: entry.host, port: entry.port };
	}

	/** Read buffered stdout/stderr lines for a server. */
	getLogs(idOrPort: string, tail: number = 50): string[] | null {
		const direct =
			this.servers.get(idOrPort) ??
			[...this.servers.values()].find((s) => s.port === Number(idOrPort));
		if (!direct) return null;
		const clamped = Math.max(1, Math.min(MAX_LOG_LINES, tail));
		return direct.logs.slice(-clamped);
	}

	/** Auto-detect how to start a dev server in `cwd`. */
	detect(cwd: string): DetectedDevCommand | null {
		return detectProjectDevServer(cwd);
	}

	/**
	 * Auto-detect (if no command is provided) and start a managed dev server.
	 */
	async start(request: StartDevServerRequest): Promise<StartDevServerResult> {
		const cwd = request.cwd?.trim();
		if (!cwd) {
			return { success: false, error: 'Working directory (cwd) is required' };
		}

		const resolvedCwd = path.resolve(cwd);

		if (!request.restart) {
			const pending = this.inFlightStarts.get(resolvedCwd);
			if (pending) return pending;
		}

		const startPromise = this.startInternal(request, resolvedCwd).finally(() => {
			if (this.inFlightStarts.get(resolvedCwd) === startPromise) {
				this.inFlightStarts.delete(resolvedCwd);
			}
		});
		this.inFlightStarts.set(resolvedCwd, startPromise);
		return startPromise;
	}

	private async startInternal(
		request: StartDevServerRequest,
		resolvedCwd: string
	): Promise<StartDevServerResult> {
		// Reuse existing running managed server for the same cwd unless restart requested.
		for (const existing of this.servers.values()) {
			if (
				existing.kind === 'managed' &&
				existing.cwd === resolvedCwd &&
				(existing.status === 'running' || existing.status === 'starting')
			) {
				if (!request.restart) {
					return { success: true, server: this.toPublicEntry(existing) };
				}
				await this.stop(existing.id);
				break;
			}
		}

		// An explicit start (or restart) clears any prior user-stop suppression for this folder.
		this.userStoppedCwds.delete(resolvedCwd);

		let detected: DetectedDevCommand | null = null;
		let command: string | null = request.command?.trim() || null;
		let framework: DevServerFramework = 'custom';
		let label = request.label?.trim() || '';
		let defaultPort: number | null = isValidDevServerPort(request.port) ? request.port : null;
		let staticRoot: string | null = null;

		if (!command) {
			detected = detectProjectDevServer(resolvedCwd);
			if (!detected) {
				return {
					success: false,
					detected: null,
					error: `Could not auto-detect a dev server in ${resolvedCwd}. Pass --command or add .maestro/dev-server.json.`,
				};
			}
			command = detected.command;
			framework = detected.framework;
			label = label || detected.label;
			defaultPort = defaultPort ?? detected.defaultPort;
			staticRoot = detected.staticRoot ?? null;
		} else {
			label = label || command;
		}

		const id = generateServerId();
		const entry: InternalDevServer = {
			id,
			sessionId: request.sessionId ?? null,
			sessionName: request.sessionName ?? null,
			cwd: resolvedCwd,
			kind: 'managed',
			status: 'starting',
			label,
			framework,
			command,
			port: null,
			host: '127.0.0.1',
			pid: null,
			startedAt: Date.now(),
			error: null,
			logs: [],
			process: null,
			staticServer: null,
			stopping: false,
		};

		// Built-in static server path (zero external binary dependencies).
		if (framework === 'static' && staticRoot) {
			try {
				const staticSrv = await startBuiltinStaticServer(staticRoot, defaultPort ?? 0);
				entry.staticServer = staticSrv;
				entry.port = staticSrv.port;
				entry.status = 'running';
				entry.logs.push(`Serving ${staticSrv.rootDir} on http://127.0.0.1:${staticSrv.port}`);
				this.servers.set(id, entry);
				this.emitChanged();
				logger.info(
					`Started built-in static dev server ${id} for ${resolvedCwd} on port ${staticSrv.port}`,
					LOG_CONTEXT
				);
				return { success: true, server: this.toPublicEntry(entry), detected };
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return { success: false, detected, error: `Failed to start static server: ${msg}` };
			}
		}

		if (!command) {
			return { success: false, detected, error: 'No dev server command resolved' };
		}

		this.servers.set(id, entry);
		this.emitChanged();

		const baseEnv = getExpandedEnv();
		const env: NodeJS.ProcessEnv = {
			...baseEnv,
			BROWSER: 'none',
			HOST: '127.0.0.1',
			...(defaultPort ? { PORT: String(defaultPort) } : {}),
		};

		let proc: ChildProcess;
		try {
			proc = spawnShellCommand(command, resolvedCwd, env);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			entry.status = 'error';
			entry.error = `Failed to spawn dev server: ${msg}`;
			this.emitChanged();
			return { success: false, server: this.toPublicEntry(entry), detected, error: entry.error };
		}

		entry.process = proc;
		entry.pid = proc.pid ?? null;

		const readyTimeoutMs = request.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
		const { excludedPorts } = this.urlContextProvider();

		const waitReady = new Promise<void>((resolve) => {
			let settled = false;
			let pollTimer: ReturnType<typeof setInterval> | null = null;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				if (pollTimer) {
					clearInterval(pollTimer);
					pollTimer = null;
				}
				resolve();
			};

			const onPortFound = (port: number, discoveredHost?: '127.0.0.1' | '::1') => {
				if (excludedPorts.has(port)) return;
				if (entry.port !== port || entry.status !== 'running') {
					entry.port = port;
					if (discoveredHost) {
						entry.host = discoveredHost;
					} else {
						// Verify whether the server bound IPv4 or IPv6-only loopback.
						void this.portProbeFn(port).then((probedHost) => {
							if (probedHost && entry.host !== probedHost) {
								entry.host = probedHost;
								this.emitChanged();
							}
						});
					}
					entry.status = 'running';
					entry.error = null;
					// Remove any duplicate passive detected entry for the same port.
					for (const [otherId, other] of this.servers.entries()) {
						if (otherId !== id && other.kind === 'detected' && other.port === port) {
							this.servers.delete(otherId);
						}
					}
					logger.info(`Managed dev server ${id} listening on port ${port}`, LOG_CONTEXT);
					this.emitChanged();
				}
				finish();
			};

			const handleChunk = (buf: Buffer) => {
				const text = buf.toString();
				this.appendLogs(entry, text);
				const found = extractLoopbackUrls(text, excludedPorts);
				if (found.length > 0 && entry.port === null) {
					onPortFound(found[0].port);
				}
			};

			proc.stdout?.on('data', handleChunk);
			proc.stderr?.on('data', handleChunk);

			proc.on('error', (err) => {
				entry.status = 'error';
				entry.error = `Process error: ${err.message}`;
				logger.error(`Dev server ${id} error: ${err.message}`, LOG_CONTEXT);
				this.emitChanged();
				finish();
			});

			proc.on('exit', (code, signal) => {
				entry.process = null;
				entry.pid = null;
				if (entry.stopping) {
					entry.status = 'stopped';
				} else {
					entry.status = 'error';
					entry.error = `Dev server exited (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})`;
					logger.warn(`Dev server ${id} exited unexpectedly: ${entry.error}`, LOG_CONTEXT);
				}
				this.emitChanged();
				finish();
			});

			// Fallback TCP probe on expected default port for servers that stay silent.
			if (defaultPort && !excludedPorts.has(defaultPort)) {
				pollTimer = setInterval(() => {
					if (entry.port !== null || entry.status !== 'starting') {
						if (pollTimer) {
							clearInterval(pollTimer);
							pollTimer = null;
						}
						return;
					}
					void this.portProbeFn(defaultPort!).then((probedHost) => {
						if (probedHost && entry.port === null && entry.status === 'starting') {
							onPortFound(defaultPort!, probedHost);
						}
					});
				}, PORT_POLL_INTERVAL_MS);
			}

			const timeout = setTimeout(() => {
				finish();
			}, readyTimeoutMs);
		});

		await waitReady;

		if (entry.status === 'error') {
			return {
				success: false,
				server: this.toPublicEntry(entry),
				detected,
				error: entry.error ?? 'Dev server failed to start',
			};
		}

		return {
			success: true,
			server: this.toPublicEntry(entry),
			detected,
		};
	}

	/**
	 * Expose an already-running local port through Maestro's WebServer and tunnel.
	 */
	async exposePort(request: ExposeDevServerRequest): Promise<ExposeDevServerResult> {
		if (!isValidDevServerPort(request.port)) {
			return { success: false, error: `Invalid port number: ${request.port}` };
		}

		const { excludedPorts } = this.urlContextProvider();
		if (excludedPorts.has(request.port)) {
			return {
				success: false,
				error: `Port ${request.port} belongs to Maestro itself and cannot be proxied`,
			};
		}

		// Reuse existing entry for the same port if already registered.
		for (const existing of this.servers.values()) {
			if (existing.port === request.port && existing.status !== 'stopped') {
				if (request.label && existing.kind === 'detected') {
					existing.label = request.label;
					this.emitChanged();
				}
				return { success: true, server: this.toPublicEntry(existing) };
			}
		}

		const id = generateServerId();
		const entry: InternalDevServer = {
			id,
			sessionId: request.sessionId ?? null,
			sessionName: request.sessionName ?? null,
			cwd: request.cwd ?? null,
			kind: 'detected',
			status: 'running',
			label: request.label?.trim() || `Local server :${request.port}`,
			framework: null,
			command: null,
			port: request.port,
			host: '127.0.0.1',
			pid: null,
			startedAt: Date.now(),
			error: null,
			logs: [],
			process: null,
			staticServer: null,
			stopping: false,
		};
		this.servers.set(id, entry);
		this.emitChanged();
		logger.info(`Exposed local port ${request.port} as dev server ${id}`, LOG_CONTEXT);

		return { success: true, server: this.toPublicEntry(entry) };
	}

	/**
	 * Resolve a loopback URL (e.g. from a Browser Tab opened to `http://localhost:5173/app`)
	 * into a proxied preview URL through Maestro's WebServer / tunnel, auto-registering
	 * the port if it is reachable on loopback.
	 */
	async resolveLoopbackUrl(
		rawUrl: string,
		meta?: { sessionId?: string; sessionName?: string }
	): Promise<ResolveDevServerUrlResult> {
		const target = parseLoopbackTarget(rawUrl);
		if (!target) {
			return { success: false, error: 'URL is not a loopback address with an explicit port' };
		}

		const { previewToken, lanBaseUrl, tunnelBaseUrl, excludedPorts } = this.urlContextProvider();
		if (excludedPorts.has(target.port)) {
			return { success: false, error: 'Cannot proxy Maestro internal port' };
		}

		// Find existing entry for this port, or probe and auto-register it.
		let entry: InternalDevServer | undefined;
		for (const existing of this.servers.values()) {
			if (existing.port === target.port && existing.status !== 'stopped') {
				entry = existing;
				break;
			}
		}

		if (!entry) {
			const reachable = await this.portProbeFn(target.port);
			if (!reachable) {
				return {
					success: false,
					error: `Nothing is listening on localhost:${target.port}`,
				};
			}
			const exposed = await this.exposePort({
				port: target.port,
				sessionId: meta?.sessionId,
				sessionName: meta?.sessionName,
				label: `Port ${target.port}`,
			});
			if (!exposed.success || !exposed.server) {
				return { success: false, error: exposed.error ?? 'Failed to register local port' };
			}
			entry = this.servers.get(exposed.server.id);
		}

		if (!entry) {
			return { success: false, error: 'Dev server registration failed' };
		}

		const proxyPath = previewToken
			? buildDevServerProxyPath(previewToken, entry.id, target.path)
			: null;
		const lanUrl =
			previewToken && lanBaseUrl
				? buildDevServerExternalUrl(lanBaseUrl, previewToken, entry.id, target.path)
				: null;
		const tunnelUrl =
			previewToken && tunnelBaseUrl
				? buildDevServerExternalUrl(tunnelBaseUrl, previewToken, entry.id, target.path)
				: null;

		return {
			success: true,
			serverId: entry.id,
			port: target.port,
			proxyPath,
			lanUrl,
			tunnelUrl,
		};
	}

	/**
	 * Observe raw process/terminal output for loopback dev server URLs.
	 * Fast-path exits immediately when the chunk contains no loopback marker.
	 * Verifies the port is actually accepting connections before registering,
	 * and records web/dev-server cues so finished AI turns can auto-start
	 * detected project dev servers when none is left listening.
	 */
	observeProcessOutput(
		sessionId: string,
		chunk: string,
		sessionName?: string | null,
		cwd?: string | null
	): void {
		const { excludedPorts } = this.urlContextProvider();
		const candidates = extractLoopbackUrls(chunk, excludedPorts);

		if (cwd) {
			const existing = this.observedSessions.get(sessionId);
			const sawSignal =
				existing?.sawDevServerSignal ||
				candidates.length > 0 ||
				DEV_SERVER_TURN_SIGNAL_PATTERN.test(chunk);
			this.observedSessions.set(sessionId, {
				cwd,
				sessionName: sessionName ?? existing?.sessionName ?? null,
				sawDevServerSignal: sawSignal,
			});
		}

		if (candidates.length === 0) return;

		for (const candidate of candidates) {
			const { port } = candidate;
			if (this.pendingProbes.has(port)) continue;
			const alreadyTracked = [...this.servers.values()].some(
				(s) => s.port === port && s.status !== 'stopped'
			);
			if (alreadyTracked) continue;

			this.pendingProbes.add(port);
			void this.portProbeFn(port)
				.then((probedHost) => {
					if (!probedHost) return;
					const stillTracked = [...this.servers.values()].some(
						(s) => s.port === port && s.status !== 'stopped'
					);
					if (stillTracked) return;
					const label = sessionName ? `${sessionName} :${port}` : `Detected :${port}`;
					void this.exposePort({
						port,
						sessionId,
						sessionName: sessionName ?? undefined,
						cwd: cwd ?? undefined,
						label,
					}).then((res) => {
						if (res.success && res.server && probedHost !== '127.0.0.1') {
							const internal = this.servers.get(res.server.id);
							if (internal) {
								internal.host = probedHost;
								this.emitChanged();
							}
						}
					});
				})
				.finally(() => {
					this.pendingProbes.delete(port);
				});
		}
	}

	/**
	 * Called when an interactive AI turn finishes. If the turn referenced or built
	 * a runnable web app and left no dev server running for that workspace,
	 * automatically start the detected project dev server so it is immediately
	 * reachable through Maestro's tunnel without manual clicks.
	 */
	async handleSessionTurnExit(sessionId: string, exitCode: number): Promise<boolean> {
		const ctx = this.observedSessions.get(sessionId);
		this.observedSessions.delete(sessionId);
		if (exitCode !== 0 || !ctx || !ctx.cwd || !ctx.sawDevServerSignal) {
			return false;
		}

		const resolvedCwd = path.resolve(ctx.cwd);
		if (this.userStoppedCwds.has(resolvedCwd)) {
			return false;
		}

		const alreadyActive = [...this.servers.values()].some(
			(s) =>
				s.status !== 'stopped' &&
				s.status !== 'error' &&
				(s.cwd === resolvedCwd || s.sessionId === sessionId)
		);
		if (alreadyActive) {
			return false;
		}

		const detected = detectProjectDevServer(resolvedCwd);
		if (!detected) {
			return false;
		}

		logger.info(
			`Auto-starting ${detected.label} dev server for session ${sessionId} in ${resolvedCwd}`,
			LOG_CONTEXT
		);
		const result = await this.start({
			sessionId,
			sessionName: ctx.sessionName ?? undefined,
			cwd: resolvedCwd,
		});
		return result.success;
	}

	/** Stop a managed server (killing its process tree) or unregister a detected port. */
	async stop(
		idOrPort: string,
		options?: { immediate?: boolean }
	): Promise<{ success: boolean; error?: string }> {
		let entry = this.servers.get(idOrPort);
		if (!entry) {
			const asPort = Number(idOrPort);
			if (isValidDevServerPort(asPort)) {
				entry = [...this.servers.values()].find((s) => s.port === asPort);
			}
		}
		if (!entry) {
			return { success: false, error: `Dev server "${idOrPort}" not found` };
		}

		if (entry.cwd) {
			this.userStoppedCwds.add(path.resolve(entry.cwd));
		}

		entry.stopping = true;
		if (entry.process) {
			const proc = entry.process;
			entry.process = null;
			entry.pid = null;
			await killProcessTree(proc, options?.immediate === true);
		}
		if (entry.staticServer) {
			try {
				await entry.staticServer.close();
			} catch {
				// Best-effort close.
			}
			entry.staticServer = null;
		}
		this.servers.delete(entry.id);
		this.emitChanged();
		logger.info(`Stopped dev server ${entry.id}`, LOG_CONTEXT);
		return { success: true };
	}

	/** Stop all dev servers (called on app quit or `dev-server stop --all`). */
	async stopAll(options?: { immediate?: boolean }): Promise<void> {
		const ids = [...this.servers.keys()];
		await Promise.all(ids.map((id) => this.stop(id, options)));
	}
}

export const devServerManager = new DevServerManager();
