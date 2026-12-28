/**
 * The one per-host cap on concurrent one-shot SSH commands.
 *
 * With `ControlMaster` in a remote's ssh options, every command to that host is
 * a session on one shared connection, and sshd allows 10 of those by default
 * (`MaxSessions`). Past that it refuses the session and OpenSSH silently opens
 * a separate full connection instead, so a burst turns into dozens of
 * connections and the server can end up refusing every login.
 *
 * Remote file operations, git, agent detection and model discovery all take a
 * slot here, so their TOTAL stays under the server's limit. A cap per subsystem
 * would not do that. Agent turns, terminals and commands the user typed do not
 * take a slot: they live as long as the user wants them to, and the gap between
 * this cap and `MaxSessions` is left for them.
 */

import type { SshRemoteConfig } from '../../shared/types';
import { ConcurrencyLimiter } from './concurrency';

/**
 * Maximum concurrent one-shot SSH commands per remote host.
 *
 * 4 leaves 6 of sshd's default 10 sessions for agent turns and terminals. It
 * also stays below the burst threshold of tunneled transports such as
 * cloudflared, which drop connections when a recursive scan opens too many.
 */
export const MAX_CONCURRENT_SSH_PER_HOST = 4;

/**
 * How long one command may hold its slot. A clone, a push or a worktree setup
 * script can run for minutes, and four of them must not stop every file read
 * and git poll on that host. Past this age a command keeps running but counts
 * as long-lived, like an agent turn.
 */
export const SSH_SLOT_LEASE_MS = 30_000;

/** Limiters keyed by {@link sshHostKey}. */
const hostLimiters = new Map<string, ConcurrencyLimiter>();

/** Different users or ports on the same host are different connections. */
function sshHostKey(config: SshRemoteConfig): string {
	const user = config.username?.trim() || '';
	return `${user}@${config.host}:${config.port}`;
}

/** The limiter every one-shot command to this host shares. */
export function getSshHostLimiter(config: SshRemoteConfig): ConcurrencyLimiter {
	const key = sshHostKey(config);
	let limiter = hostLimiters.get(key);
	if (!limiter) {
		limiter = new ConcurrencyLimiter(MAX_CONCURRENT_SSH_PER_HOST);
		hostLimiters.set(key, limiter);
	}
	return limiter;
}

/**
 * Run `task` in one of the host's slots. The slot comes back when the task
 * settles or when its lease ends, whichever is first.
 */
export async function runInSshHostSlot<T>(
	config: SshRemoteConfig,
	task: () => Promise<T>
): Promise<T> {
	const limiter = getSshHostLimiter(config);
	await limiter.acquire();
	let held = true;
	const release = () => {
		if (!held) return;
		held = false;
		limiter.release();
	};
	const lease = setTimeout(release, SSH_SLOT_LEASE_MS);
	try {
		return await task();
	} finally {
		clearTimeout(lease);
		release();
	}
}

/** Test-only: forget every limiter so held slots cannot leak between tests. */
export function __resetSshHostLimitersForTest(): void {
	hostLimiters.clear();
}
