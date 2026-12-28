/**
 * CLI Server Discovery
 *
 * The discovery file (`cli-server.json`) the Electron main process writes when
 * its WebSocket bridge is up, and the reads every client uses to find it: the
 * CLI, the TUI, and `maestro-cli tui --doctor`.
 *
 * Moved into maestro-lib from `src/shared/cli-server-discovery.ts`, which now
 * re-exports this module, so the library's bridge connection finds a running
 * desktop without reaching outside the library.
 *
 * The directory comes from `resolveUserDataDir()`, the same resolver the CLI's
 * agent store uses. A private lowercase `maestro` fallback used to live here, so
 * on a case-sensitive Linux install the CLI read agents from `~/.config/Maestro`
 * while looking for the app in `~/.config/maestro`, and reported the desktop as
 * not running while it was. It backs the no-argument reads the CLI has always
 * used. A caller that has already resolved its data directory (`--data-dir`,
 * `--dev`) reads with `readCliServerInfoFrom(userDataDir)` instead, so it cannot
 * end up on a different directory than the one it resolved.
 */

import * as fs from 'fs';
import * as path from 'path';
import { resolveUserDataDir } from '../paths/userDataDir';
import {
	atomicWriteFileSync,
	FileLockTimeoutError,
	withFileLockSync,
} from '../../crossProcessLock';
import { currentProcessIdentity, isCurrentProcess, probeProcess } from '../../processIdentity';

export interface CliServerInfo {
	port: number;
	token: string;
	pid: number;
	startedAt: number;
	/**
	 * Version of the desktop app that wrote this file (`app.getVersion()`).
	 * Optional: older builds did not write it, so a missing value itself signals
	 * an app predating version-skew detection. Read by `maestro-cli doctor` /
	 * `status` to compare against the CLI's own build version.
	 */
	version?: string;
	/**
	 * Per-boot secret the CLI presents on its WebSocket upgrade
	 * (`CLI_SECRET_HEADER`) so the Web Login gate admits it without a session
	 * cookie. Optional: an older app did not write it, and the gate simply
	 * stays closed to the CLI on such a build when Web Login is on.
	 */
	cliSecret?: string;
	/**
	 * Who wrote this file. Absent means the desktop app (every build before the
	 * detached host); `headless` is `maestro-cli host`, which serves the same
	 * bridge with no window. Read for the host label (`headless pid 812`).
	 */
	hostKind?: 'headless';
	/**
	 * The Cue lock owner token of the process that wrote this file
	 * (`cueEngineLockOwnerToken()`). `maestro-cli host` writes it so the CLI
	 * can tell whether the Cue lock is that host's own engine: a pid cannot,
	 * since two containers sharing a data directory both run as pid 1. Absent
	 * from the desktop app and from older hosts, which the CLI reads as "not
	 * the host's engine".
	 */
	cueLockToken?: string;
	/**
	 * Start-time token of `pid` (see `processIdentity.ts`), stamped by
	 * {@link writeCliServerInfo}. Lets readers tell the app that wrote this file
	 * from an unrelated process that inherited its pid after a crash. Absent
	 * from older builds and on Windows.
	 */
	startToken?: string;
}

/**
 * The live bridge of a host, as `maestro-cli host endpoint --json` prints it. The wire shape of
 * that verb: the CLI command builds its report from this type and Federation's remote discovery
 * (`remote-discovery.ts`) parses into it, so the two cannot drift.
 */
export interface HostEndpoint {
	port: number;
	/** Path token of the bridge WebSocket. Grants full control of the host. */
	token: string;
	/** Sent as the `x-maestro-cli-secret` header. Absent from a host that predates it. */
	cliSecret?: string;
	/** Version of the host that wrote the discovery file. */
	version?: string;
	/** Who serves it, as the discovery file says it. Absent means the desktop app, or an older CLI. */
	hostKind?: 'headless';
	pid: number;
}

/** WebSocket pathname served by a paired Maestro host's admission route. */
export const PAIRED_CONNECT_WS_PATH = '/.well-known/maestro/connect/ws';

/**
 * A bridge reached through Maestro's paired-device admission route (Tailscale relay, LAN relay,
 * or HTTPS/WSS tunnel) using a revocable device credential instead of an SSH forward.
 */
export interface PairedHostEndpoint {
	kind: 'paired';
	/** Full WebSocket URL: `ws://127.0.0.1:<relayPort>/.well-known/maestro/connect/ws` or `wss://<origin>/.well-known/maestro/connect/ws` */
	wsUrl: string;
	/** Paired device credential sent in `x-maestro-device-credential` header. */
	credential: string;
	/** Original host authority for loopback relays (`Host` header) so the host verifies its published origin. */
	hostHeader?: string;
	version?: string;
	hostKind?: CliServerInfo['hostKind'];
}

/**
 * A bridge a client dials directly instead of reading `cli-server.json`: either a loopback TCP
 * endpoint (for a Federation SSH remote, the laptop end of its SSH forward) or a paired-device
 * WebSocket endpoint (`PairedHostEndpoint`). A `HostEndpoint` or a `ForwardedHostEndpoint` is one
 * as it stands. `pid` and `version` only label the host: the pid belongs to the far machine and is
 * never checked here.
 */
export type ExplicitHostEndpoint =
	| (Pick<HostEndpoint, 'port' | 'token' | 'cliSecret'> & {
			kind?: 'forwarded';
			pid?: number;
			version?: string;
			/** Who serves it, as the discovery file says it. Absent means the desktop app. */
			hostKind?: CliServerInfo['hostKind'];
	  })
	| PairedHostEndpoint;

/**
 * Where a client finds an explicit endpoint: the endpoint itself, or a function the client calls
 * before every connection attempt (a reconnect included), so a host that restarted on a new port
 * is found again. An SSH forward lease's `ready` is one.
 */
export type ExplicitHostEndpointSource =
	| ExplicitHostEndpoint
	| (() => ExplicitHostEndpoint | Promise<ExplicitHostEndpoint>);

/** Type guard for paired-device explicit host endpoints. */
export function isPairedHostEndpoint(
	endpoint: ExplicitHostEndpoint
): endpoint is PairedHostEndpoint {
	return endpoint.kind === 'paired';
}

/**
 * Whether `endpoint` can be dialed:
 * - Forwarded endpoints: a TCP port and a URL-safe path token only, so a token from another
 *   machine cannot change the URL it is spliced into.
 * - Paired endpoints: a loopback `ws://127.0.0.1:<port>/.well-known/maestro/connect/ws` or
 *   `wss://<origin>/.well-known/maestro/connect/ws` URL plus a non-empty device credential.
 */
export function isDialableEndpoint(endpoint: ExplicitHostEndpoint): boolean {
	if (!endpoint || typeof endpoint !== 'object') return false;
	if (isPairedHostEndpoint(endpoint)) {
		if (
			typeof endpoint.credential !== 'string' ||
			!endpoint.credential.trim() ||
			/[\r\n\u0000-\u001f\u007f]/.test(endpoint.credential)
		) {
			return false;
		}
		if (typeof endpoint.wsUrl !== 'string' || !endpoint.wsUrl) return false;
		if (endpoint.hostHeader !== undefined) {
			if (
				typeof endpoint.hostHeader !== 'string' ||
				!endpoint.hostHeader.trim() ||
				/[\s/?#\\\u0000-\u001f\u007f]/.test(endpoint.hostHeader)
			) {
				return false;
			}
		}
		try {
			const parsed = new URL(endpoint.wsUrl);
			if (parsed.username || parsed.password || parsed.hash) return false;
			if (parsed.pathname !== PAIRED_CONNECT_WS_PATH) return false;
			if (parsed.protocol === 'ws:') {
				if (parsed.hostname !== '127.0.0.1') return false;
				const port = Number(parsed.port);
				return Number.isInteger(port) && port > 0 && port <= 65535;
			}
			if (parsed.protocol === 'wss:') {
				if (!parsed.hostname) return false;
				if (parsed.port) {
					const port = Number(parsed.port);
					if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
				}
				return true;
			}
			return false;
		} catch {
			return false;
		}
	}
	return (
		Number.isInteger(endpoint.port) &&
		endpoint.port > 0 &&
		endpoint.port <= 65535 &&
		typeof endpoint.token === 'string' &&
		/^[\w.~-]+$/.test(endpoint.token)
	);
}

/** Maestro's data directory, as every other reader resolves it (`resolveUserDataDir()`). */
export function getConfigDir(): string {
	return resolveUserDataDir();
}

const DISCOVERY_FILE = 'cli-server.json';

/**
 * Owner-only permissions for the discovery file. The token in it grants full
 * control of the app, so other users on the machine must not read it. Ignored
 * on Windows, where the per-user AppData ACL does the same job.
 */
const DISCOVERY_FILE_MODE = 0o600;

/**
 * Absolute path of the discovery file. Exported so the web bridge can refuse
 * to hand it (and the CLI secret inside) to a browser.
 */
export function cliServerInfoPath(): string {
	return path.join(getConfigDir(), DISCOVERY_FILE);
}

/**
 * Run `fn` under the discovery file's cross-process lock. The lock only orders
 * this file's writers against each other (two app processes pointed at one data
 * directory, e.g. `dev:prod-data` next to a running production app); when
 * `fallbackUnlocked` is true (writes), a lock timeout falls through to running
 * `fn` unlocked, which is still safe from torn reads because every write is an
 * atomic rename. Deletion passes `fallbackUnlocked = false` so an unlocked
 * read-check-unlink cannot delete a peer's newer file.
 */
function withDiscoveryLock(userDataDir: string, fn: () => void, fallbackUnlocked = true): void {
	try {
		withFileLockSync(`${path.join(userDataDir, DISCOVERY_FILE)}.lock`, fn);
	} catch (error) {
		if (!(error instanceof FileLockTimeoutError)) throw error;
		if (fallbackUnlocked) fn();
	}
}

/**
 * Write CLI server info atomically (unique temp file, then rename). The file
 * holds the token and the CLI secret, so it is created owner-only (`0o600` on
 * POSIX).
 *
 * The writing process's start token is stamped on automatically when `info`
 * describes the calling process.
 */
export function writeCliServerInfo(info: CliServerInfo): void {
	writeCliServerInfoTo(getConfigDir(), info);
}

/**
 * `writeCliServerInfo` for a data directory the caller resolved: a detached host
 * serves the directory it was started on, which the environment may not name.
 */
export function writeCliServerInfoTo(userDataDir: string, info: CliServerInfo): void {
	const own = currentProcessIdentity();
	const stamped: CliServerInfo =
		info.startToken === undefined && info.pid === own.pid && own.startToken !== undefined
			? { ...info, startToken: own.startToken }
			: info;
	withDiscoveryLock(userDataDir, () => {
		atomicWriteFileSync(path.join(userDataDir, DISCOVERY_FILE), JSON.stringify(stamped, null, 2), {
			mode: DISCOVERY_FILE_MODE,
		});
	});
}

/**
 * Read CLI server info from the discovery file
 * Returns null if the file is missing or invalid
 */
export function readCliServerInfo(): CliServerInfo | null {
	return readCliServerInfoFrom(getConfigDir());
}

/**
 * Read CLI server info from the discovery file inside a data directory the
 * caller resolved. Returns null if the file is missing or invalid, with the
 * same validity rule as `readCliServerInfo`.
 */
export function readCliServerInfoFrom(userDataDir: string): CliServerInfo | null {
	try {
		return parseCliServerInfo(fs.readFileSync(path.join(userDataDir, DISCOVERY_FILE), 'utf-8'));
	} catch {
		return null;
	}
}

/**
 * Parse the contents of a discovery file. Returns null for anything that is
 * not valid JSON or lacks the four required fields. Separate from the read so
 * a caller with its own path (the TUI's `--doctor`) applies the same validity
 * rule as the CLI.
 */
export function parseCliServerInfo(raw: string): CliServerInfo | null {
	try {
		const data = JSON.parse(raw) as CliServerInfo;
		if (
			typeof data.port === 'number' &&
			typeof data.token === 'string' &&
			typeof data.pid === 'number' &&
			typeof data.startedAt === 'number'
		) {
			return data;
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Whether a process with this pid exists. `process.kill(pid, 0)` sends no
 * signal. EPERM means it exists but this caller cannot signal it: common for
 * sandboxed read-only monitors, and not a stale result.
 */
export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/**
 * Delete the CLI server discovery file (called on shutdown / server stop).
 *
 * Only removes a file THIS process wrote. When two app processes share a data
 * directory, the one that quits first used to delete the survivor's discovery
 * file, leaving the CLI unable to find a server that was still running. An
 * unreadable file is removed (it points nowhere anyway).
 */
export function deleteCliServerInfo(): void {
	const userDataDir = getConfigDir();
	removeDiscoveryFile(userDataDir, () => {
		const info = readCliServerInfoFrom(userDataDir);
		return !info || isCurrentProcess(info);
	});
}

/**
 * Delete the discovery file in a resolved data directory, but only while it still
 * names `onlyIfPid`: a host that exits late must not remove the file a newer host
 * has already published. Without `onlyIfPid` it is removed unconditionally.
 */
export function deleteCliServerInfoFrom(userDataDir: string, onlyIfPid?: number): void {
	removeDiscoveryFile(
		userDataDir,
		() => onlyIfPid === undefined || readCliServerInfoFrom(userDataDir)?.pid === onlyIfPid
	);
}

/**
 * Unlink the discovery file under its lock when `shouldRemove` still holds.
 * Never falls back to an unlocked unlink (a peer may have just published a newer
 * file), and never throws: this runs on shutdown paths.
 */
function removeDiscoveryFile(userDataDir: string, shouldRemove: () => boolean): void {
	try {
		withDiscoveryLock(
			userDataDir,
			() => {
				if (!shouldRemove()) return;
				try {
					fs.unlinkSync(path.join(userDataDir, DISCOVERY_FILE));
				} catch {
					// File may not exist, ignore
				}
			},
			false
		);
	} catch {
		// Shutdown path: never let discovery cleanup throw.
	}
}

/**
 * Check if the CLI server is still running by reading the discovery file
 * and verifying the process that wrote it is alive.
 *
 * A recorded start token must also match, so a pid recycled after a crash does
 * not read as a running server. EPERM (the process exists but this caller
 * cannot signal it) counts as alive: this is common for sandboxed read-only
 * monitors and must not turn a reachable desktop into a stale discovery result.
 * The authenticated WebSocket connection remains the authoritative
 * reachability check.
 */
export function isCliServerRunning(): boolean {
	const info = readCliServerInfo();
	if (!info) return false;
	return probeProcess(info) === 'alive';
}
