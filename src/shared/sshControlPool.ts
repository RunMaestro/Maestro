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
 *   in `config.sshOptions`, and never interferes with `ssh-forward.ts`'s
 *   private `-S` forward masters.
 * - Uses a private `0700` temp directory with socket paths strictly <= 86 bytes
 *   (macOS `sockaddr_un.sun_path` is 104 bytes and OpenSSH appends a ~17-byte
 *   random suffix when binding).
 * - Keyed by SHA-256 hash of `user@host:port:privateKeyPath:sshConfigPath` plus
 *   normalized `sshOptions` so transport changes never reuse a mismatched master.
 * - Per-key dial mutex serializes cold-start callers when no control socket
 *   exists yet, preventing concurrent `ProxyCommand` dials (e.g. tailcat) from
 *   racing while allowing full concurrency once the master socket is live.
 * - Stale-socket detection & one-shot retry evicts dead sockets automatically.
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

/**
 * Stable identity key for a remote's ControlMaster connection.
 * Includes user, host, port, privateKeyPath, sshConfigPath/useSshConfig, and
 * normalized sshOptions so changing any transport detail uses a distinct socket.
 */
export function sshControlKey(config: SshRemoteConfig): string {
	const user = config.username?.trim() || '';
	const keyPath = config.privateKeyPath?.trim() || '';
	const sshConfigPath =
		typeof (config as { sshConfigPath?: unknown }).sshConfigPath === 'string'
			? ((config as { sshConfigPath?: string }).sshConfigPath ?? '').trim()
			: config.useSshConfig
				? 'default'
				: '';
	const normalizedOptions = config.sshOptions
		? Object.keys(config.sshOptions)
				.sort((a, b) => a.trim().toLowerCase().localeCompare(b.trim().toLowerCase()))
				.map((k) => `${k.trim().toLowerCase()}=${config.sshOptions![k]}`)
				.join('\0')
		: '';
	return `${user}@${config.host}:${config.port}:${keyPath}:${sshConfigPath}:${normalizedOptions}`;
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

const defaultPoolDeps: SshControlPoolDeps = {
	isWindows,
	tmpdir: () => os.tmpdir(),
	mkdtempSync: (prefix) => fs.mkdtempSync(prefix),
	chmodSync: (target, mode) => fs.chmodSync(target, mode),
	existsSync: (target) => fs.existsSync(target),
	unlinkSync: (target) => fs.unlinkSync(target),
	rmSync: (target, options) => fs.rmSync(target, options),
	closeMaster: defaultCloseMaster,
};

export interface SshControlPoolRunOptions<T> {
	/**
	 * Optional custom detector for stale-socket results. By default, checks if
	 * `result` looks like `{ exitCode: number | string, stderr: string }` with
	 * non-zero exitCode and `isStaleControlSocketError(stderr)`.
	 */
	isStaleResult?: (result: T) => boolean;
	/**
	 * If false, disables the one-shot stale-socket retry (e.g. for non-idempotent
	 * remote mutations). Defaults to true.
	 */
	retryOnStale?: boolean;
}

export interface SshControlPool {
	isSupported: () => boolean;
	getControlPath: (config: SshRemoteConfig) => string | undefined;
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

/**
 * Create an isolated SSH ControlMaster pool instance.
 * Exported so unit tests can exercise POSIX behavior deterministically on any OS.
 */
export function createSshControlPool(overrides: Partial<SshControlPoolDeps> = {}): SshControlPool {
	const deps: SshControlPoolDeps = { ...defaultPoolDeps, ...overrides };
	let poolDir: string | null = null;
	const trackedSockets = new Set<string>();
	// Per-key cold-start dial mutex: only held while the socket does not yet exist.
	const activeDials = new Map<string, Promise<void>>();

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
		run: (controlPath: string) => Promise<T>
	): Promise<T> => {
		// Wait for any in-flight cold-start dial for this key.
		while (activeDials.has(key)) {
			await activeDials.get(key);
			// If the completed dial created the socket, proceed concurrently without re-locking!
			if (deps.existsSync(controlPath)) {
				return run(controlPath);
			}
		}

		let release!: () => void;
		const dialPromise = new Promise<void>((resolve) => {
			release = resolve;
		});
		activeDials.set(key, dialPromise);
		try {
			return await run(controlPath);
		} finally {
			activeDials.delete(key);
			release();
		}
	};

	const withControlPool = async <T>(
		config: SshRemoteConfig,
		run: (controlPath: string | undefined) => Promise<T>,
		options: SshControlPoolRunOptions<T> = {}
	): Promise<T> => {
		const controlPath = getControlPath(config);
		if (!controlPath) {
			return run(undefined);
		}

		const key = sshControlKey(config);
		const isStale = options.isStaleResult ?? defaultIsStaleResult;
		const retryOnStale = options.retryOnStale !== false;

		const execute = (): Promise<T> =>
			deps.existsSync(controlPath) ? run(controlPath) : runSerializedDial(key, controlPath, run);

		const result = await execute();
		if (retryOnStale && isStale(result)) {
			evictSocket(controlPath);
			trackedSockets.add(controlPath);
			return runSerializedDial(key, controlPath, run);
		}
		return result;
	};

	const cleanupDirSync = (): void => {
		const dir = poolDir;
		poolDir = null;
		trackedSockets.clear();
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

/** Remove a dead/stale ControlPath socket so the next caller dials fresh. */
export function evictSshControlSocket(controlPath: string): void {
	defaultPool.evictSocket(controlPath);
}

/**
 * Execute an SSH operation through the POSIX ControlMaster pool with per-key
 * cold-start dial serialization and optional stale-socket retry.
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
