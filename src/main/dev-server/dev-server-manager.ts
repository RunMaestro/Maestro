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
import fs from 'fs';
import net from 'net';
import path from 'path';
import { logger } from '../utils/logger';
import { getExpandedEnv } from '../utils/cliDetection';
import { isWindows } from '../../shared/platformDetection';
import {
	buildDevServerExternalUrl,
	buildDevServerProxyPath,
	buildDevServerStableUrl,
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
const MAX_AUTO_RESTARTS = 5;
const RESTART_HEALTHY_RESET_MS = 30_000;
const RESTART_BASE_DELAY_MS = 1_500;
const RESTART_MAX_DELAY_MS = 20_000;

interface PersistedDevServerRecord {
	id?: string;
	kind: DevServerKind;
	sessionId: string | null;
	sessionName: string | null;
	cwd: string | null;
	runCwd?: string | null;
	command: string | null;
	label: string;
	port: number | null;
	protocol?: 'http:' | 'https:';
	hostHeader?: string | null;
}

const VALID_SERVER_ID_RE = /^srv-[a-f0-9]{8}$/;

function isExistingDirectory(dirPath: string): boolean {
	try {
		return fs.statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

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
	/** True when `tunnelBaseUrl` is verified reachable in public DNS (defaults to true when omitted). */
	tunnelReady?: boolean;
	stableLinkSlug?: string | null;
	stableLinkBaseUrl?: string | null;
	excludedPorts: ReadonlySet<number>;
}

interface InternalDevServer {
	id: string;
	sessionId: string | null;
	sessionName: string | null;
	cwd: string | null;
	runCwd: string | null;
	defaultPort: number | null;
	kind: DevServerKind;
	status: DevServerStatus;
	label: string;
	framework: DevServerFramework | null;
	command: string | null;
	port: number | null;
	host: string;
	protocol: 'http:' | 'https:';
	hostHeader: string | null;
	pid: number | null;
	startedAt: number;
	error: string | null;
	logs: string[];
	process: ChildProcess | null;
	staticServer: BuiltinStaticServer | null;
	stopping: boolean;
	hasBeenRunning: boolean;
	restartCount: number;
	healthySince: number | null;
	restartTimer: ReturnType<typeof setTimeout> | null;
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
	private persistencePath: string | null = null;
	private restartDelayOverrideMs: number | null = null;

	/** Wire the live WebServer/TunnelManager URL resolver. */
	setUrlContextProvider(provider: () => DevServerUrlContext): void {
		this.urlContextProvider = provider;
	}

	/** Configure the on-disk JSON file used to keep dev servers alive across restarts. */
	configurePersistence(filePath: string | null): void {
		this.persistencePath = filePath;
	}

	/** Override the port probe in unit tests. */
	setPortProbeForTests(fn: (port: number, timeoutMs?: number) => Promise<boolean>): void {
		this.portProbeFn = (port, timeoutMs) =>
			fn(port, timeoutMs).then((ok) => (ok ? '127.0.0.1' : null));
	}

	/** Override the crash auto-restart delay in unit tests. */
	setRestartDelayForTests(delayMs: number | null): void {
		this.restartDelayOverrideMs = delayMs;
	}

	private savePersistedServers(): void {
		if (!this.persistencePath) return;
		const records: PersistedDevServerRecord[] = [];
		for (const server of this.servers.values()) {
			if (server.status === 'stopped' || server.stopping) continue;
			if (server.kind === 'managed' && !server.cwd) continue;
			if (server.kind === 'detected' && server.port === null) continue;
			records.push({
				id: server.id,
				kind: server.kind,
				sessionId: server.sessionId,
				sessionName: server.sessionName,
				cwd: server.cwd,
				...(server.runCwd ? { runCwd: server.runCwd } : {}),
				command: server.command,
				label: server.label,
				port: server.port ?? server.defaultPort,
				...(server.protocol === 'https:' ? { protocol: 'https:' } : {}),
				...(server.hostHeader ? { hostHeader: server.hostHeader } : {}),
			});
		}
		try {
			fs.mkdirSync(path.dirname(this.persistencePath), { recursive: true });
			const tmpPath = `${this.persistencePath}.tmp`;
			fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, servers: records }, null, 2), 'utf-8');
			fs.renameSync(tmpPath, this.persistencePath);
		} catch (err) {
			logger.warn(
				`Failed to persist dev servers: ${err instanceof Error ? err.message : String(err)}`,
				LOG_CONTEXT
			);
		}
	}

	/**
	 * Restore previously active dev servers on Maestro startup so managed servers
	 * restart automatically and still-listening local ports are re-exposed through
	 * the tunnel without manual intervention.
	 */
	async restorePersistedServers(): Promise<number> {
		if (!this.persistencePath) return 0;
		let raw: string;
		try {
			raw = fs.readFileSync(this.persistencePath, 'utf-8');
		} catch {
			return 0;
		}

		let records: PersistedDevServerRecord[] = [];
		try {
			const parsed = JSON.parse(raw) as { servers?: unknown };
			if (Array.isArray(parsed.servers)) {
				records = parsed.servers.filter(
					(r): r is PersistedDevServerRecord =>
						!!r &&
						typeof r === 'object' &&
						((r as PersistedDevServerRecord).kind === 'managed' ||
							(r as PersistedDevServerRecord).kind === 'detected')
				);
			}
		} catch {
			return 0;
		}

		let restored = 0;
		for (const rec of records) {
			if (rec.kind === 'managed' && rec.cwd && isExistingDirectory(rec.cwd)) {
				const resolvedRunCwd =
					rec.runCwd && isExistingDirectory(rec.runCwd)
						? rec.runCwd
						: detectProjectDevServer(rec.cwd)?.runCwd;
				const res = await this.start({
					id: rec.id,
					cwd: rec.cwd,
					runCwd: resolvedRunCwd,
					command: rec.command ?? undefined,
					port: isValidDevServerPort(rec.port) ? rec.port : undefined,
					label: rec.label || undefined,
					protocol: rec.protocol,
					hostHeader: rec.hostHeader ?? undefined,
					sessionId: rec.sessionId ?? undefined,
					sessionName: rec.sessionName ?? undefined,
				});
				if (res.success) restored += 1;
				continue;
			}

			if (rec.kind === 'detected' && isValidDevServerPort(rec.port)) {
				const probedHost = await this.portProbeFn(rec.port);
				if (probedHost) {
					const exposed = await this.exposePort({
						id: rec.id,
						port: rec.port,
						sessionId: rec.sessionId ?? undefined,
						sessionName: rec.sessionName ?? undefined,
						cwd: rec.cwd ?? undefined,
						label: rec.label || undefined,
					});
					if (exposed.success && exposed.server) {
						const internal = this.servers.get(exposed.server.id);
						if (internal) {
							let mutated = false;
							if (probedHost !== '127.0.0.1') {
								internal.host = probedHost;
								mutated = true;
							}
							if (rec.protocol === 'https:') {
								internal.protocol = 'https:';
								mutated = true;
							}
							if (rec.hostHeader) {
								internal.hostHeader = rec.hostHeader;
								mutated = true;
							}
							if (mutated) {
								this.savePersistedServers();
								this.emitChanged();
							}
						}
						restored += 1;
					}
				} else if (rec.cwd && isExistingDirectory(rec.cwd) && detectProjectDevServer(rec.cwd)) {
					// The external server died while Maestro was closed; revive it as managed.
					const res = await this.start({
						id: rec.id,
						cwd: rec.cwd,
						port: rec.port,
						label: rec.label || undefined,
						protocol: rec.protocol,
						hostHeader: rec.hostHeader ?? undefined,
						sessionId: rec.sessionId ?? undefined,
						sessionName: rec.sessionName ?? undefined,
					});
					if (res.success) restored += 1;
				}
			}
		}

		if (restored > 0) {
			logger.info(`Restored ${restored} persisted dev server(s)`, LOG_CONTEXT);
		}
		return restored;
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
		const formattedHost = entry.hostHeader
			? entry.hostHeader
			: entry.host.includes(':')
				? `[${entry.host}]`
				: entry.host;
		const localUrl = hasPort ? `${entry.protocol}//${formattedHost}:${entry.port}` : null;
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
		const tunnelReady = Boolean(tunnelUrl) && (ctx.tunnelReady ?? true);
		const stableUrl =
			hasPort && ctx.previewToken && ctx.stableLinkSlug && ctx.stableLinkBaseUrl
				? buildDevServerStableUrl(
						ctx.stableLinkBaseUrl,
						ctx.stableLinkSlug,
						ctx.previewToken,
						entry.id
					)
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
			tunnelReady,
			stableUrl,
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
	getProxyTarget(serverId: string): {
		host: string;
		port: number;
		protocol: 'http:' | 'https:';
		hostHeader: string | null;
	} | null {
		const entry = this.servers.get(serverId);
		if (!entry || entry.port === null) return null;
		if (entry.status !== 'running' && entry.status !== 'starting') return null;
		const { excludedPorts } = this.urlContextProvider();
		if (excludedPorts.has(entry.port)) return null;
		return {
			host: entry.host,
			port: entry.port,
			protocol: entry.protocol,
			hostHeader: entry.hostHeader,
		};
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
		// Reuse existing running managed server for the same cwd unless restart requested,
		// and prune any stale errored/stopped entries for the same cwd so duplicates never pile up.
		let restartedFrom: InternalDevServer | null = null;
		const staleIdsForCwd: string[] = [];
		for (const existing of this.servers.values()) {
			if (existing.kind !== 'managed' || existing.cwd !== resolvedCwd) continue;
			if (existing.status === 'running' || existing.status === 'starting') {
				if (!request.restart) {
					return { success: true, server: this.toPublicEntry(existing) };
				}
				restartedFrom = existing;
				staleIdsForCwd.push(existing.id);
			} else {
				restartedFrom = restartedFrom ?? existing;
				staleIdsForCwd.push(existing.id);
			}
		}
		for (const staleId of staleIdsForCwd) {
			await this.stop(staleId);
		}

		// An explicit start (or restart) clears any prior user-stop suppression for this folder.
		this.userStoppedCwds.delete(resolvedCwd);

		let detected: DetectedDevCommand | null = null;
		let command: string | null = request.command?.trim() || null;
		let framework: DevServerFramework = restartedFrom?.framework ?? 'custom';
		let label = request.label?.trim() || '';
		let defaultPort: number | null = isValidDevServerPort(request.port) ? request.port : null;
		let staticRoot: string | null = null;
		let runCwd: string | null = request.runCwd?.trim()
			? path.resolve(request.runCwd.trim())
			: (restartedFrom?.runCwd ?? null);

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
			runCwd = runCwd ?? detected.runCwd ?? null;
		} else {
			label = label || command;
		}

		const id =
			request.id && VALID_SERVER_ID_RE.test(request.id) && !this.servers.has(request.id)
				? request.id
				: generateServerId();
		const entry: InternalDevServer = {
			id,
			sessionId: request.sessionId ?? restartedFrom?.sessionId ?? null,
			sessionName: request.sessionName ?? restartedFrom?.sessionName ?? null,
			cwd: resolvedCwd,
			runCwd,
			defaultPort,
			kind: 'managed',
			status: 'starting',
			label,
			framework,
			command,
			port: null,
			host: '127.0.0.1',
			protocol: request.protocol ?? restartedFrom?.protocol ?? 'http:',
			hostHeader: request.hostHeader?.trim() || restartedFrom?.hostHeader || null,
			pid: null,
			startedAt: Date.now(),
			error: null,
			logs: [],
			process: null,
			staticServer: null,
			stopping: false,
			hasBeenRunning: false,
			restartCount: 0,
			healthySince: null,
			restartTimer: null,
		};

		// Built-in static server path (zero external binary dependencies).
		if (framework === 'static' && staticRoot) {
			try {
				const staticSrv = await startBuiltinStaticServer(staticRoot, defaultPort ?? 0);
				entry.staticServer = staticSrv;
				entry.port = staticSrv.port;
				entry.status = 'running';
				entry.hasBeenRunning = true;
				entry.healthySince = Date.now();
				entry.logs.push(`Serving ${staticSrv.rootDir} on http://127.0.0.1:${staticSrv.port}`);
				this.servers.set(id, entry);
				this.savePersistedServers();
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
		this.savePersistedServers();
		this.emitChanged();

		const readyTimeoutMs = request.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
		await this.launchManagedProcess(entry, readyTimeoutMs);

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

	private async launchManagedProcess(
		entry: InternalDevServer,
		readyTimeoutMs: number
	): Promise<void> {
		if (!entry.command || !entry.cwd || entry.stopping) return;

		const spawnCwd = entry.runCwd ?? entry.cwd;
		const baseEnv = getExpandedEnv();
		const env: NodeJS.ProcessEnv = {
			...baseEnv,
			BROWSER: 'none',
			HOST: '127.0.0.1',
			...(entry.defaultPort ? { PORT: String(entry.defaultPort) } : {}),
		};

		let proc: ChildProcess;
		try {
			proc = spawnShellCommand(entry.command, spawnCwd, env);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			entry.status = 'error';
			entry.error = `Failed to spawn dev server: ${msg}`;
			this.emitChanged();
			return;
		}

		entry.process = proc;
		entry.pid = proc.pid ?? null;

		const { excludedPorts } = this.urlContextProvider();

		await new Promise<void>((resolve) => {
			let settled = false;
			let pollTimer: ReturnType<typeof setInterval> | null = null;
			let hostBannerGraceTimer: ReturnType<typeof setTimeout> | null = null;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				if (hostBannerGraceTimer) {
					clearTimeout(hostBannerGraceTimer);
					hostBannerGraceTimer = null;
				}
				if (pollTimer) {
					clearInterval(pollTimer);
					pollTimer = null;
				}
				resolve();
			};

			const onPortFound = (
				port: number,
				discoveredHost?: '127.0.0.1' | '::1',
				discoveredProtocol?: 'http:' | 'https:',
				discoveredHostHeader?: string
			) => {
				if (excludedPorts.has(port)) return;
				if (
					entry.port !== port ||
					entry.status !== 'running' ||
					(discoveredProtocol && entry.protocol !== discoveredProtocol) ||
					(discoveredHostHeader && entry.hostHeader !== discoveredHostHeader)
				) {
					entry.port = port;
					entry.defaultPort = port;
					if (discoveredProtocol) {
						entry.protocol = discoveredProtocol;
					}
					if (discoveredHostHeader) {
						entry.hostHeader = discoveredHostHeader;
					}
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
					entry.hasBeenRunning = true;
					entry.healthySince = Date.now();
					// Remove any duplicate passive detected entry for the same port.
					for (const [otherId, other] of this.servers.entries()) {
						if (otherId !== entry.id && other.kind === 'detected' && other.port === port) {
							this.servers.delete(otherId);
						}
					}
					this.savePersistedServers();
					logger.info(`Managed dev server ${entry.id} listening on port ${port}`, LOG_CONTEXT);
					this.emitChanged();
				}
				// When the first banner line is bare localhost/127.0.0.1, wait briefly
				// (50ms) in case Vite prints a named local host (e.g. app.local.corva.ai)
				// on the very next stdout chunk before resolving start().
				if (!entry.hostHeader && !discoveredHostHeader && !settled) {
					if (!hostBannerGraceTimer) {
						hostBannerGraceTimer = setTimeout(() => {
							hostBannerGraceTimer = null;
							finish();
						}, 50);
						hostBannerGraceTimer.unref?.();
					}
					return;
				}
				finish();
			};

			const handleChunk = (buf: Buffer) => {
				const text = buf.toString();
				this.appendLogs(entry, text);
				const found = extractLoopbackUrls(text, excludedPorts);
				if (found.length === 0) return;
				// Prefer a named local dev host (e.g. app.local.corva.ai) over bare
				// localhost/127.0.0.1 so domain-scoped cookies (e.g. .corva.ai) work
				// when Vite prints both "Local: https://localhost:PORT/" and
				// "Network: https://app.local.corva.ai:PORT/".
				const preferred = found.find((item) => Boolean(item.hostname)) ?? found[0];
				if (entry.port === null) {
					onPortFound(preferred.port, undefined, preferred.protocol, preferred.hostname);
				} else if (!entry.hostHeader && preferred.hostname && preferred.port === entry.port) {
					onPortFound(preferred.port, undefined, preferred.protocol, preferred.hostname);
				}
			};

			proc.stdout?.on('data', handleChunk);
			proc.stderr?.on('data', handleChunk);

			proc.on('error', (err) => {
				if (entry.process !== proc) return;
				entry.status = 'error';
				entry.error = `Process error: ${err.message}`;
				logger.error(`Dev server ${entry.id} error: ${err.message}`, LOG_CONTEXT);
				this.emitChanged();
				finish();
			});

			proc.on('exit', (code, signal) => {
				if (entry.process !== proc) return;
				entry.process = null;
				entry.pid = null;
				if (entry.stopping || !this.servers.has(entry.id)) {
					entry.status = 'stopped';
					this.emitChanged();
					finish();
					return;
				}

				if (
					entry.healthySince !== null &&
					Date.now() - entry.healthySince >= RESTART_HEALTHY_RESET_MS
				) {
					entry.restartCount = 0;
				}
				entry.healthySince = null;

				if (entry.hasBeenRunning && entry.command && entry.restartCount < MAX_AUTO_RESTARTS) {
					entry.restartCount += 1;
					const delayMs =
						this.restartDelayOverrideMs !== null
							? this.restartDelayOverrideMs
							: Math.min(
									RESTART_MAX_DELAY_MS,
									RESTART_BASE_DELAY_MS * 2 ** (entry.restartCount - 1)
								);
					entry.status = 'starting';
					entry.port = null;
					entry.error = null;
					const exitDesc = `code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''}`;
					this.appendLogs(
						entry,
						`[Maestro] Dev server exited unexpectedly (${exitDesc}). Auto-restarting (${entry.restartCount}/${MAX_AUTO_RESTARTS}) in ${delayMs}ms...`
					);
					logger.warn(
						`Dev server ${entry.id} exited unexpectedly (${exitDesc}); auto-restarting (${entry.restartCount}/${MAX_AUTO_RESTARTS}) in ${delayMs}ms`,
						LOG_CONTEXT
					);
					this.emitChanged();
					entry.restartTimer = setTimeout(() => {
						entry.restartTimer = null;
						if (entry.stopping || !this.servers.has(entry.id)) return;
						void this.launchManagedProcess(entry, DEFAULT_READY_TIMEOUT_MS);
					}, delayMs);
					entry.restartTimer.unref?.();
					finish();
					return;
				}

				entry.status = 'error';
				entry.error = `Dev server exited (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})`;
				logger.warn(`Dev server ${entry.id} exited unexpectedly: ${entry.error}`, LOG_CONTEXT);
				this.emitChanged();
				finish();
			});

			// Fallback TCP probe on expected default port for servers that stay silent.
			if (entry.defaultPort && !excludedPorts.has(entry.defaultPort)) {
				const probePort = entry.defaultPort;
				pollTimer = setInterval(() => {
					if (entry.port !== null || entry.status !== 'starting' || entry.process !== proc) {
						if (pollTimer) {
							clearInterval(pollTimer);
							pollTimer = null;
						}
						return;
					}
					void this.portProbeFn(probePort).then((probedHost) => {
						if (probedHost && entry.port === null && entry.status === 'starting') {
							onPortFound(probePort, probedHost);
						}
					});
				}, PORT_POLL_INTERVAL_MS);
			}

			const timeout = setTimeout(() => {
				finish();
			}, readyTimeoutMs);
		});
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

		const id =
			request.id && VALID_SERVER_ID_RE.test(request.id) && !this.servers.has(request.id)
				? request.id
				: generateServerId();
		const entry: InternalDevServer = {
			id,
			sessionId: request.sessionId ?? null,
			sessionName: request.sessionName ?? null,
			cwd: request.cwd ? path.resolve(request.cwd) : null,
			runCwd: null,
			defaultPort: request.port,
			kind: 'detected',
			status: 'running',
			label: request.label?.trim() || `Local server :${request.port}`,
			framework: null,
			command: null,
			port: request.port,
			host: '127.0.0.1',
			protocol: request.protocol === 'https:' ? 'https:' : 'http:',
			hostHeader: request.hostHeader?.trim() || null,
			pid: null,
			startedAt: Date.now(),
			error: null,
			logs: [],
			process: null,
			staticServer: null,
			stopping: false,
			hasBeenRunning: true,
			restartCount: 0,
			healthySince: Date.now(),
			restartTimer: null,
		};
		this.servers.set(id, entry);
		this.savePersistedServers();
		this.emitChanged();
		logger.info(`Exposed local port ${request.port} as dev server ${id}`, LOG_CONTEXT);

		return { success: true, server: this.toPublicEntry(entry) };
	}

	/**
	 * Resolve a loopback URL (e.g. from a Browser Tab opened to `http://localhost:5173/app`)
	 * into a proxied preview URL through Maestro's WebServer / tunnel, auto-registering
	 * the port if it is reachable on loopback (or reviving a detectable workspace server
	 * when the local port died).
	 */
	async resolveLoopbackUrl(
		rawUrl: string,
		meta?: { sessionId?: string; sessionName?: string; cwd?: string }
	): Promise<ResolveDevServerUrlResult> {
		const target = parseLoopbackTarget(rawUrl);
		if (!target) {
			return { success: false, error: 'URL is not a loopback address with an explicit port' };
		}

		const {
			previewToken,
			lanBaseUrl,
			tunnelBaseUrl,
			tunnelReady: ctxTunnelReady,
			stableLinkSlug,
			stableLinkBaseUrl,
			excludedPorts,
		} = this.urlContextProvider();
		if (excludedPorts.has(target.port)) {
			return { success: false, error: 'Cannot proxy Maestro internal port' };
		}

		// Find existing entry for this port, or probe and auto-register it.
		let entry: InternalDevServer | undefined;
		let revived = false;
		for (const existing of this.servers.values()) {
			if (existing.port === target.port && existing.status !== 'stopped') {
				entry = existing;
				break;
			}
		}

		if (entry) {
			let updated = false;
			if (!entry.cwd && meta?.cwd) {
				entry.cwd = path.resolve(meta.cwd);
				updated = true;
			}
			if (target.protocol === 'https:' && entry.protocol !== 'https:') {
				entry.protocol = 'https:';
				updated = true;
			}
			if (target.hostname && entry.hostHeader !== target.hostname) {
				entry.hostHeader = target.hostname;
				updated = true;
			}
			if (updated) {
				this.savePersistedServers();
				this.emitChanged();
			}
		}

		if (!entry) {
			const reachable = await this.portProbeFn(target.port);
			if (reachable) {
				const exposed = await this.exposePort({
					port: target.port,
					sessionId: meta?.sessionId,
					sessionName: meta?.sessionName,
					cwd: meta?.cwd,
					label: meta?.sessionName ? `${meta.sessionName} :${target.port}` : `Port ${target.port}`,
				});
				if (!exposed.success || !exposed.server) {
					return { success: false, error: exposed.error ?? 'Failed to register local port' };
				}
				entry = this.servers.get(exposed.server.id);
				if (entry) {
					let updated = false;
					if (reachable !== '127.0.0.1') {
						entry.host = reachable;
						updated = true;
					}
					if (target.protocol === 'https:') {
						entry.protocol = 'https:';
						updated = true;
					}
					if (target.hostname) {
						entry.hostHeader = target.hostname;
						updated = true;
					}
					if (updated) {
						this.savePersistedServers();
						this.emitChanged();
					}
				}
			} else if (meta?.cwd) {
				const resolvedMetaCwd = path.resolve(meta.cwd);
				if (
					!this.userStoppedCwds.has(resolvedMetaCwd) &&
					detectProjectDevServer(resolvedMetaCwd) !== null
				) {
					logger.info(
						`Port ${target.port} is down; reviving project dev server in ${resolvedMetaCwd}`,
						LOG_CONTEXT
					);
					const started = await this.start({
						cwd: resolvedMetaCwd,
						sessionId: meta.sessionId,
						sessionName: meta.sessionName,
						port: target.port,
					});
					if (started.success && started.server) {
						entry = this.servers.get(started.server.id);
						revived = true;
					}
				}
			}

			if (!entry) {
				return {
					success: false,
					error: `Nothing is listening on localhost:${target.port}`,
				};
			}
		}

		const resolvedPort = entry.port ?? target.port;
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
		const tunnelReady = Boolean(tunnelUrl) && (ctxTunnelReady ?? true);
		const stableUrl =
			previewToken && stableLinkSlug && stableLinkBaseUrl
				? buildDevServerStableUrl(stableLinkBaseUrl, stableLinkSlug, previewToken, entry.id)
				: null;

		return {
			success: true,
			serverId: entry.id,
			port: resolvedPort,
			proxyPath,
			lanUrl,
			tunnelUrl,
			tunnelReady,
			stableUrl,
			...(revived ? { revived: true } : {}),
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

		// Prefer named local dev hosts (e.g. app.local.corva.ai) over bare localhost/127.0.0.1.
		const prioritized = [
			...candidates.filter((c) => Boolean(c.hostname)),
			...candidates.filter((c) => !c.hostname),
		];
		for (const candidate of prioritized) {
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
						protocol: candidate.protocol,
						hostHeader: candidate.hostname,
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
		options?: { immediate?: boolean; preservePersistence?: boolean }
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

		if (entry.restartTimer) {
			clearTimeout(entry.restartTimer);
			entry.restartTimer = null;
		}

		if (entry.cwd && options?.preservePersistence !== true) {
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
		if (options?.preservePersistence !== true) {
			this.savePersistedServers();
		}
		this.emitChanged();
		logger.info(`Stopped dev server ${entry.id}`, LOG_CONTEXT);
		return { success: true };
	}

	/** Stop all dev servers (called on app quit or `dev-server stop --all`). */
	async stopAll(options?: { immediate?: boolean; preservePersistence?: boolean }): Promise<void> {
		const ids = [...this.servers.keys()];
		await Promise.all(ids.map((id) => this.stop(id, options)));
	}
}

export const devServerManager = new DevServerManager();
