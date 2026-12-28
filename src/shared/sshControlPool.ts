/**
 * POSIX OpenSSH ControlMaster connection multiplexing pool.
 *
 * Repeated one-shot SSH commands (git status polls, remote file reads, tree
 * walks, agent probes) pay a full TCP + SSH handshake on every call without
 * multiplexing. On POSIX hosts (macOS and Linux), OpenSSH supports
 * `ControlMaster=auto` + `ControlPath=<socket>` + `ControlPersist=60s`, turning
 * subsequent invocations into ~10ms local Unix-socket RPCs.
 *
 * Design invariants:
 * - Strictly disabled on Windows (Windows OpenSSH has no Unix-socket
 *   ControlMaster support).
 * - Respects user `ControlMaster` / `ControlPath` / `ControlPersist` overrides
 *   both in `config.sshOptions` and in the effective OpenSSH config (`ssh -G`,
 *   cached per pool lifetime per `(host, port, username, sshConfigPath)`), and
 *   never interferes with `ssh-forward.ts`'s private `-S` forward masters.
 * - Uses a private `0700` temp directory with socket paths strictly <= 86 bytes
 *   (macOS `sockaddr_un.sun_path` is 104 bytes and OpenSSH appends a ~17-byte
 *   random suffix when binding).
 * - Keyed by SHA-256 hash of `user@host:port:privateKeyPath:sshConfigPath` plus
 *   normalized `sshOptions` so transport changes never reuse a mismatched master.
 * - Per-key cold-start dial barrier serializes ONLY master establishment: waiting
 *   callers are released as soon as the master socket appears on disk (even while
 *   the first command continues running) or fall back to an independent dial if
 *   master establishment exceeds a short budget (5s).
 * - Stale-socket detection evicts dead sockets automatically; one-shot replay is
 *   opt-in (`retryOnStale: true`) for idempotent read-only callers only.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isWindows } from './platformDetection';
import { hasUserControlMasterOptions } from './sshOptions';
import type { SshRemoteConfig } from './types';

/**
 * Maximum byte length of a generated ControlPath.
 * macOS sun_path is 104 bytes; OpenSSH appends a 17-byte `.XXXXXXXXXXXXXXXX`
 * temp suffix during bind, leaving 86 bytes as a safe ceiling.
 */
export const MAX_SSH_CONTROL_PATH_BYTES = 86;

/** Default idle lifetime for background ControlMaster processes. */
export const DEFAULT_SSH_CONTROL_PERSIST = '60s';

/**
 * Maximum time concurrent callers wait for a cold-start master socket before
 * falling back to an independent dial. Prevents a hung dial or slow setup
 * script from blocking unrelated background polls.
 */
export const DEFAULT_COLD_START_BUDGET_MS = 5_000;

/** Interval used to detect when a cold-start dial has published its listening socket. */
export const DEFAULT_SOCKET_POLL_INTERVAL_MS = 50;

/** Sentinel values appended after `Include` when probing effective OpenSSH config via `ssh -G`. */
const SSH_PROBE_CONTROL_MASTER = 'autoask';
const SSH_PROBE_CONTROL_PATH = '/__maestro_probe__';
const SSH_PROBE_CONTROL_PERSIST = '123456';

/** Patterns emitted by OpenSSH when an existing ControlPath socket is stale or broken. */
const STALE_CONTROL_SOCKET_PATTERNS: readonly RegExp[] = [
	/ControlSocket .+ already exists, disabling multiplexing/i,
	/mux_client_request_session:/i,
	/mux_client_hello_exchange:/i,
	/Control socket connect\(.+\):/i,
	/mux_client_read_packet:/i,
	/muxserver_listen/i,
	/Master running \(pid=\d+\)/i,
];

/**
 * True when OpenSSH stderr indicates a dead/stale ControlMaster socket that can
 * be recovered by removing the socket and dialing a fresh master.
 */
export function isStaleControlSocketError(stderr: string): boolean {
	if (!stderr) return false;
	return STALE_CONTROL_SOCKET_PATTERNS.some((pattern) => pattern.test(stderr));
}

function extractSshConfigPath(config: SshRemoteConfig): string {
	return typeof (config as { sshConfigPath?: unknown }).sshConfigPath === 'string'
		? ((config as { sshConfigPath?: string }).sshConfigPath ?? '').trim()
		: config.useSshConfig
			? 'default'
			: '';
}

/**
 * Stable identity key for caching effective `ssh -G` config resolution per
 * `(host, port, username, sshConfigPath)`.
 */
export function sshConfigProbeKey(config: SshRemoteConfig): string {
	const user = config.username?.trim() || '';
	const sshConfigPath = extractSshConfigPath(config);
	return `${user}@${config.host}:${config.port}:${sshConfigPath}`;
}

/**
 * Stable identity key for a remote's ControlMaster connection.
 * Includes user, host, port, privateKeyPath, sshConfigPath/useSshConfig, and
 * normalized sshOptions so changing any transport detail uses a distinct socket.
 */
export function sshControlKey(config: SshRemoteConfig): string {
	const user = config.username?.trim() || '';
	const keyPath = config.privateKeyPath?.trim() || '';
	const sshConfigPath = extractSshConfigPath(config);
	const normalizedOptions = config.sshOptions
		? Object.keys(config.sshOptions)
				.sort((a, b) => a.trim().toLowerCase().localeCompare(b.trim().toLowerCase()))
				.map((k) => `${k.trim().toLowerCase()}=${config.sshOptions![k]}`)
				.join('\0')
		: '';
	return `${user}@${config.host}:${config.port}:${keyPath}:${sshConfigPath}:${normalizedOptions}`;
}

export interface ParsedSshConfigProbe {
	controlMaster?: string;
	controlPath?: string;
	controlPersist?: string;
	/**
	 * True only when all three sentinel fallback values survived OpenSSH's
	 * first-wins config evaluation, proving the user did NOT set ControlMaster,
	 * ControlPath, or ControlPersist (including `ControlMaster no` / `ControlPath none`).
	 */
	canInjectMaestroControlMaster: boolean;
}

/**
 * Parse `ssh -G` stdout from our `Include`-plus-sentinel probe config.
 *
 * Because OpenSSH applies first-wins semantics, any user-defined
 * `ControlMaster` (including `no`), `ControlPath` (including `none`), or
 * `ControlPersist` in `~/.ssh/config` or `/etc/ssh/ssh_config` overrides the
 * trailing `Host *` sentinels and causes `canInjectMaestroControlMaster` to
 * evaluate to `false`.
 */
export function parseEffectiveSshControlConfig(stdout: string): ParsedSshConfigProbe {
	let controlMaster: string | undefined;
	let controlPath: string | undefined;
	let controlPersist: string | undefined;

	for (const rawLine of stdout.split('\n')) {
		const line = rawLine.replace(/\r$/, '').trim();
		if (!line) continue;
		const spaceIdx = line.indexOf(' ');
		if (spaceIdx <= 0) continue;
		const key = line.slice(0, spaceIdx).toLowerCase();
		const value = line.slice(spaceIdx + 1).trim();
		if (key === 'controlmaster') {
			controlMaster = value.toLowerCase();
		} else if (key === 'controlpath') {
			controlPath = value;
		} else if (key === 'controlpersist') {
			controlPersist = value.toLowerCase();
		}
	}

	const canInjectMaestroControlMaster =
		controlMaster === SSH_PROBE_CONTROL_MASTER &&
		controlPath === SSH_PROBE_CONTROL_PATH &&
		(controlPersist === SSH_PROBE_CONTROL_PERSIST ||
			controlPersist === `${SSH_PROBE_CONTROL_PERSIST}s`);

	return {
		controlMaster,
		controlPath,
		controlPersist,
		canInjectMaestroControlMaster,
	};
}

export interface SshControlPoolDeps {
	isWindows: () => boolean;
	tmpdir: () => string;
	mkdtempSync: (prefix: string) => string;
	chmodSync: (target: string, mode: number) => void;
	existsSync: (target: string) => boolean;
	unlinkSync: (target: string) => void;
	rmSync: (target: string, options: { recursive: boolean; force: boolean }) => void;
	closeMaster: (controlPath: string) => Promise<void>;
	/**
	 * Probe effective OpenSSH config (`ssh -G`) for `config`. Returns `true`
	 * only if the user has not configured or disabled ControlMaster/ControlPath.
	 */
	probeSshConfig: (config: SshRemoteConfig, poolDir: string) => Promise<boolean>;
	/** Maximum wait for cold-start master establishment before independent fallback. */
	coldStartBudgetMs: number;
	/** Poll cadence for detecting socket publication during cold-start establishment. */
	socketPollIntervalMs: number;
}

const defaultCloseMaster = (controlPath: string): Promise<void> =>
	new Promise((resolve) => {
		const child = execFile(
			'ssh',
			['-F', 'none', '-S', controlPath, '-O', 'exit', '_'],
			{ timeout: 2000 },
			() => resolve()
		);
		child.unref?.();
	});

const defaultProbeSshConfig = (config: SshRemoteConfig, poolDir: string): Promise<boolean> => {
	const explicitConfigPath =
		typeof (config as { sshConfigPath?: unknown }).sshConfigPath === 'string'
			? ((config as { sshConfigPath?: string }).sshConfigPath ?? '').trim()
			: '';
	const includeLines: string[] = [];
	if (explicitConfigPath) {
		if (/[\r\n"]/.test(explicitConfigPath)) {
			return Promise.resolve(false);
		}
		includeLines.push(`Include "${explicitConfigPath}"`);
	} else {
		const userConfigPath = path.join(os.homedir(), '.ssh', 'config');
		if (!/[\r\n"]/.test(userConfigPath)) {
			includeLines.push(`Include "${userConfigPath}"`);
		} else {
			includeLines.push('Include ~/.ssh/config');
		}
		includeLines.push('Include /etc/ssh/ssh_config');
	}

	const probeContent = [
		...includeLines,
		'Host *',
		`  ControlMaster ${SSH_PROBE_CONTROL_MASTER}`,
		`  ControlPath ${SSH_PROBE_CONTROL_PATH}`,
		`  ControlPersist ${SSH_PROBE_CONTROL_PERSIST}s`,
		'',
	].join('\n');

	const probeHash = createHash('sha256')
		.update(sshConfigProbeKey(config))
		.digest('hex')
		.slice(0, 12);
	const probeFile = path.join(poolDir, `p-${probeHash}.conf`);
	try {
		fs.writeFileSync(probeFile, probeContent, { mode: 0o600 });
	} catch {
		return Promise.resolve(false);
	}

	const args: string[] = ['-F', probeFile, '-G'];
	if (!config.useSshConfig || config.port !== 22) {
		args.push('-p', String(config.port));
	}
	const destination = config.username?.trim()
		? `${config.username.trim()}@${config.host}`
		: config.host;
	args.push(destination);

	return new Promise((resolve) => {
		const child = execFile('ssh', args, { timeout: 3000 }, (error, stdout) => {
			try {
				fs.unlinkSync(probeFile);
			} catch {
				// Best-effort cleanup of temp probe config.
			}
			if (error) {
				resolve(false);
				return;
			}
			resolve(parseEffectiveSshControlConfig(stdout).canInjectMaestroControlMaster);
		});
		child.unref?.();
	});
};

const defaultPoolDeps: SshControlPoolDeps = {
	isWindows,
	tmpdir: () => os.tmpdir(),
	mkdtempSync: (prefix) => fs.mkdtempSync(prefix),
	chmodSync: (target, mode) => fs.chmodSync(target, mode),
	existsSync: (target) => fs.existsSync(target),
	unlinkSync: (target) => fs.unlinkSync(target),
	rmSync: (target, options) => fs.rmSync(target, options),
	closeMaster: defaultCloseMaster,
	probeSshConfig: defaultProbeSshConfig,
	coldStartBudgetMs: DEFAULT_COLD_START_BUDGET_MS,
	socketPollIntervalMs: DEFAULT_SOCKET_POLL_INTERVAL_MS,
};

export interface SshControlPoolRunOptions<T> {
	/**
	 * Optional custom detector for stale-socket results. By default, checks if
	 * `result` looks like `{ exitCode: number | string, stderr: string }` with
	 * non-zero exitCode and `isStaleControlSocketError(stderr)`.
	 */
	isStaleResult?: (result: T) => boolean;
	/**
	 * If true, enables a one-shot stale-socket retry (ONLY for idempotent
	 * read-only callers). Defaults to false so arbitrary mutations are never
	 * replayed.
	 */
	retryOnStale?: boolean;
}

export interface SshControlPool {
	isSupported: () => boolean;
	getControlPath: (config: SshRemoteConfig) => string | undefined;
	resolveControlPath: (config: SshRemoteConfig) => Promise<string | undefined>;
	evictSocket: (controlPath: string) => void;
	withControlPool: <T>(
		config: SshRemoteConfig,
		run: (controlPath: string | undefined) => Promise<T>,
		options?: SshControlPoolRunOptions<T>
	) => Promise<T>;
	closeAll: () => Promise<void>;
	cleanupDirSync: () => void;
}

function defaultIsStaleResult(result: unknown): boolean {
	if (!result || typeof result !== 'object') return false;
	const candidate = result as { exitCode?: unknown; stderr?: unknown };
	if (candidate.exitCode === 0) return false;
	return typeof candidate.stderr === 'string' && isStaleControlSocketError(candidate.stderr);
}

type ColdStartOutcome = 'socket' | 'settled' | 'timeout';

interface ActiveDial {
	ready: Promise<ColdStartOutcome>;
}

/**
 * Create an isolated SSH ControlMaster pool instance.
 * Exported so unit tests can exercise POSIX behavior deterministically on any OS.
 */
export function createSshControlPool(overrides: Partial<SshControlPoolDeps> = {}): SshControlPool {
	const deps: SshControlPoolDeps = { ...defaultPoolDeps, ...overrides };
	let poolDir: string | null = null;
	const trackedSockets = new Set<string>();
	// Per-key cold-start master-establishment barrier: releases as soon as the
	// master socket appears on disk, the first dial settles, or the short budget expires.
	const activeDials = new Map<string, ActiveDial>();
	// Cached `ssh -G` probe per unique `(host, port, username, sshConfigPath)` for pool lifetime.
	const effectiveConfigCache = new Map<string, Promise<boolean>>();

	const isSupported = (): boolean => !deps.isWindows();

	const ensurePoolDir = (): string | null => {
		if (!isSupported()) return null;
		if (poolDir && deps.existsSync(poolDir)) return poolDir;

		// Sample socket filename is 18 bytes: `s-` + 16 lowercase hex chars.
		const sampleSocketName = 's-0123456789abcdef';
		const candidateBase = deps.tmpdir();
		const estimatedPath = path.posix.join(
			candidateBase.replace(/\\/g, '/'),
			'mssh-XXXXXX',
			sampleSocketName
		);
		const baseDir =
			Buffer.byteLength(estimatedPath, 'utf8') <= MAX_SSH_CONTROL_PATH_BYTES
				? candidateBase
				: '/tmp';

		try {
			const created = deps.mkdtempSync(path.join(baseDir, 'mssh-'));
			deps.chmodSync(created, 0o700);
			poolDir = created;
			return poolDir;
		} catch {
			return null;
		}
	};

	const getControlPath = (config: SshRemoteConfig): string | undefined => {
		if (!isSupported()) return undefined;
		if (hasUserControlMasterOptions(config.sshOptions)) return undefined;
		const dir = ensurePoolDir();
		if (!dir) return undefined;

		const hash16 = createHash('sha256').update(sshControlKey(config)).digest('hex').slice(0, 16);
		const controlPath = path.join(dir, `s-${hash16}`);
		if (Buffer.byteLength(controlPath, 'utf8') > MAX_SSH_CONTROL_PATH_BYTES) {
			return undefined;
		}
		trackedSockets.add(controlPath);
		return controlPath;
	};

	const canInjectForConfig = (config: SshRemoteConfig, dir: string): Promise<boolean> => {
		const probeKey = sshConfigProbeKey(config);
		let cached = effectiveConfigCache.get(probeKey);
		if (!cached) {
			cached = deps.probeSshConfig(config, dir).catch(() => false);
			effectiveConfigCache.set(probeKey, cached);
		}
		return cached;
	};

	const resolveControlPath = async (config: SshRemoteConfig): Promise<string | undefined> => {
		if (!isSupported()) return undefined;
		if (hasUserControlMasterOptions(config.sshOptions)) return undefined;
		const dir = ensurePoolDir();
		if (!dir) return undefined;
		const allowed = await canInjectForConfig(config, dir);
		if (!allowed) return undefined;
		return getControlPath(config);
	};

	const evictSocket = (controlPath: string): void => {
		trackedSockets.delete(controlPath);
		try {
			deps.unlinkSync(controlPath);
		} catch {
			// Already gone or inaccessible; ignore.
		}
	};

	const runSerializedDial = async <T>(
		key: string,
		controlPath: string,
		run: (controlPath: string | undefined) => Promise<T>
	): Promise<T> => {
		// Wait for any in-flight cold-start master establishment for this key.
		while (activeDials.has(key)) {
			const outcome = await activeDials.get(key)!.ready;
			// As soon as the master socket exists, proceed concurrently without re-locking.
			if (deps.existsSync(controlPath)) {
				return run(controlPath);
			}
			// If master establishment exceeded the short budget, fall back to an
			// independent dial instead of blocking behind a slow/hung first caller.
			if (outcome === 'timeout') {
				return run(undefined);
			}
		}

		let resolveReady!: (outcome: ColdStartOutcome) => void;
		const ready = new Promise<ColdStartOutcome>((resolve) => {
			resolveReady = resolve;
		});
		const dial: ActiveDial = { ready };
		let finished = false;
		const finishDial = (outcome: ColdStartOutcome): void => {
			if (finished) return;
			finished = true;
			clearInterval(pollTimer);
			clearTimeout(budgetTimer);
			if (activeDials.get(key) === dial) {
				activeDials.delete(key);
			}
			resolveReady(outcome);
		};

		activeDials.set(key, dial);

		const pollTimer = setInterval(() => {
			if (deps.existsSync(controlPath)) {
				finishDial('socket');
			}
		}, deps.socketPollIntervalMs);
		pollTimer.unref?.();

		const budgetTimer = setTimeout(() => {
			finishDial('timeout');
		}, deps.coldStartBudgetMs);
		budgetTimer.unref?.();

		try {
			return await run(controlPath);
		} finally {
			finishDial(deps.existsSync(controlPath) ? 'socket' : 'settled');
		}
	};

	const withControlPool = async <T>(
		config: SshRemoteConfig,
		run: (controlPath: string | undefined) => Promise<T>,
		options: SshControlPoolRunOptions<T> = {}
	): Promise<T> => {
		const controlPath = await resolveControlPath(config);
		if (!controlPath) {
			return run(undefined);
		}

		const key = sshControlKey(config);
		const isStale = options.isStaleResult ?? defaultIsStaleResult;
		const retryOnStale = options.retryOnStale === true;

		const execute = (): Promise<T> =>
			deps.existsSync(controlPath) ? run(controlPath) : runSerializedDial(key, controlPath, run);

		const result = await execute();
		if (isStale(result)) {
			evictSocket(controlPath);
			if (retryOnStale) {
				trackedSockets.add(controlPath);
				return runSerializedDial(key, controlPath, run);
			}
		}
		return result;
	};

	const cleanupDirSync = (): void => {
		const dir = poolDir;
		poolDir = null;
		trackedSockets.clear();
		effectiveConfigCache.clear();
		if (!dir) return;
		try {
			deps.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup on exit.
		}
	};

	const closeAll = async (): Promise<void> => {
		const sockets = [...trackedSockets];
		trackedSockets.clear();
		await Promise.all(
			sockets.map(async (sock) => {
				if (deps.existsSync(sock)) {
					await deps.closeMaster(sock).catch(() => undefined);
				}
				try {
					deps.unlinkSync(sock);
				} catch {
					// Already removed by master exit.
				}
			})
		);
		cleanupDirSync();
	};

	return {
		isSupported,
		getControlPath,
		resolveControlPath,
		evictSocket,
		withControlPool,
		closeAll,
		cleanupDirSync,
	};
}

const defaultPool = createSshControlPool();

// Best-effort synchronous temp-dir removal on process exit so no 0700 dirs linger.
if (typeof process !== 'undefined' && typeof process.once === 'function') {
	process.once('exit', () => {
		defaultPool.cleanupDirSync();
	});
}

/** True on platforms where OpenSSH ControlMaster multiplexing is supported (non-Windows). */
export function isSshMultiplexingSupported(): boolean {
	return defaultPool.isSupported();
}

/** Get the ControlPath socket for `config`, or `undefined` on Windows / user override. */
export function getSshControlPath(config: SshRemoteConfig): string | undefined {
	return defaultPool.getControlPath(config);
}

/**
 * Resolve the ControlPath socket for `config` after verifying effective
 * OpenSSH config (`ssh -G`, cached per pool lifetime).
 */
export function resolveSshControlPath(config: SshRemoteConfig): Promise<string | undefined> {
	return defaultPool.resolveControlPath(config);
}

/** Remove a dead/stale ControlPath socket so the next caller dials fresh. */
export function evictSshControlSocket(controlPath: string): void {
	defaultPool.evictSocket(controlPath);
}

/**
 * Execute an SSH operation through the POSIX ControlMaster pool with per-key
 * cold-start master-establishment serialization and optional stale-socket retry.
 */
export function withSshControlPool<T>(
	config: SshRemoteConfig,
	run: (controlPath: string | undefined) => Promise<T>,
	options?: SshControlPoolRunOptions<T>
): Promise<T> {
	return defaultPool.withControlPool(config, run, options);
}

/**
 * Gracefully stop all active Maestro ControlMaster processes and remove the
 * private 0700 socket directory. Safe to call multiple times or on Windows.
 */
export function closeAllSshControlMasters(): Promise<void> {
	return defaultPool.closeAll();
}
