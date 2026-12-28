/**
 * Assembling an `ssh` invocation for a configured remote, and describing what
 * went wrong when one fails.
 *
 * This is the layer ABOVE `sshOptions.ts`: that module owns the `-o` list, this
 * one owns the rest of the command line (identity file, port, destination) plus
 * the connection probe both the desktop and the CLI run to answer "does this
 * remote actually work?".
 *
 * It lives in `shared/` for the same reason `sshOptions.ts` does. A remote that
 * tests green and then connects with a different option set is the exact bug the
 * shared resolver was written to end, and a CLI that assembled its own probe
 * would reintroduce it one level up: `maestro-cli test-ssh-remote` would be
 * reporting on a command nobody ever runs. `SshRemoteManager` and the CLI verb
 * both call these, so a change to how Maestro dials a host reaches both at once.
 *
 * It imports only other plain `shared/` modules, so it stays safe for the esbuild
 * CLI bundle, which cannot link native modules.
 */

import { canonicalJson } from './canonicalJson';
import { expandTilde } from './pathUtils';
import { buildSshOptionArgs } from './sshOptions';
import type { SshRemoteConfig } from './types';

/**
 * Marker the probe echoes before anything else.
 *
 * The probe cannot simply trust exit code 0: a login shell that prints a banner,
 * an rc file that writes to stdout, or a `ProxyCommand` that fails open all
 * produce output on a successful-looking connection. Requiring a known first
 * line is what tells "the remote ran our command" apart from "something
 * answered".
 */
export const SSH_PROBE_MARKER = 'SSH_OK';

/** Emitted by the probe when `command -v <agent>` finds nothing on the remote. */
export const SSH_PROBE_AGENT_MISSING = 'AGENT_NOT_FOUND';

/** Optional overrides when assembling a non-interactive SSH connection invocation. */
export interface BuildSshConnectionArgsOptions {
	/** Optional POSIX ControlPath socket for OpenSSH connection multiplexing. */
	controlPath?: string;
	/** Optional ControlPersist duration (defaults to `'60s'` when `controlPath` is set). */
	controlPersist?: string;
}

/**
 * Command-line arguments for connecting to `config`, everything up to but not
 * including the remote command itself.
 *
 * `-T` disables TTY allocation, which keeps the remote from sourcing the
 * interactive rc files that would otherwise pollute stdout. The `-o` list comes
 * from the shared resolver, so this cannot drift from what an agent spawn uses.
 */
export function buildSshConnectionArgs(
	config: SshRemoteConfig,
	options?: BuildSshConnectionArgsOptions
): string[] {
	const args: string[] = ['-T'];

	// Only pass an identity when one is configured. Left empty, ssh falls back to
	// ~/.ssh/config and the agent, which is how a tunnelled remote authenticates
	// when its transport carries the credential rather than a key file.
	if (config.privateKeyPath && config.privateKeyPath.trim()) {
		args.push('-i', expandTilde(config.privateKeyPath));
	}

	args.push(
		...buildSshOptionArgs(
			config.sshOptions,
			options?.controlPath
				? { controlPath: options.controlPath, controlPersist: options.controlPersist }
				: undefined
		)
	);

	// An ssh-config remote gets its port from the Host block unless the user
	// overrode it, so passing 22 explicitly would shadow a non-default HostName
	// port the config had already resolved.
	if (!config.useSshConfig || config.port !== 22) {
		args.push('-p', config.port.toString());
	}

	args.push(
		config.username && config.username.trim() ? `${config.username}@${config.host}` : config.host
	);

	return args;
}

/**
 * The remote command the probe runs.
 *
 * `command -v` rather than `which`: `which` is not POSIX and is absent from some
 * minimal images, where its own "not found" would be misread as the agent being
 * missing.
 */
export function buildSshProbeCommand(agentCommand?: string): string {
	const base = `echo "${SSH_PROBE_MARKER}" && hostname`;
	if (!agentCommand) return base;
	return `${base} && command -v ${agentCommand} 2>/dev/null || echo "${SSH_PROBE_AGENT_MISSING}"`;
}

/**
 * Turn ssh's stderr into something a user can act on.
 *
 * Every branch names the thing to go change. Unrecognized output is returned
 * verbatim rather than replaced with a generic failure, because an exotic
 * transport reports its own errors through this channel and the raw text is the
 * only diagnostic there is: a tailcat or cloudflared `ProxyCommand` that cannot
 * reach its relay says so in words this function has never heard of.
 */
export function describeSshConnectionError(stderr: string): string | undefined {
	// When ssh printed nothing, Node's execFile message stands in for stderr:
	// "Command failed: <the whole command line>". That line is ours, not ssh's,
	// and it carries every -o option, a ProxyCommand credential included (a
	// tailcat auth key reached the Federation peer list this way). Drop it
	// before anything reads the text, so it is never shown and never matched.
	const nodeWrapped = stderr.trimStart().startsWith('Command failed:');
	const text = nodeWrapped ? stderr.trimStart().replace(/^Command failed:[^\n]*\n?/, '') : stderr;
	const lower = text.toLowerCase();

	if (lower.includes('permission denied')) {
		return 'Authentication failed. Check username and private key.';
	}
	if (lower.includes('connection refused')) {
		return 'Connection refused. Check host and port.';
	}
	if (lower.includes('connection timed out') || lower.includes('timed out')) {
		return 'Connection timed out. Check host and network.';
	}
	if (lower.includes('no route to host')) {
		return 'No route to host. Check host address and network.';
	}
	if (lower.includes('could not resolve hostname') || lower.includes('name or service not known')) {
		return 'Could not resolve hostname. Check the host address.';
	}
	if (lower.includes('remote host identification has changed')) {
		return 'SSH host key changed. Verify server identity and update known_hosts.';
	}
	if (lower.includes('passphrase')) {
		return 'Private key has a passphrase. Key-based auth requires passphrase-less keys.';
	}
	if (lower.includes('no such file')) {
		return 'Private key file not found.';
	}

	const trimmed = text.trim();
	if (nodeWrapped && !trimmed) {
		return 'ssh exited without printing an error. The host or its ProxyCommand may be down.';
	}
	return trimmed || undefined;
}

/**
 * The exit code `ssh` uses for its OWN failures: it could not reach the host,
 * the tunnel (`ProxyCommand`) died, or authentication failed. A remote command
 * that ran and failed exits with its own code, so 255 means "never got there".
 */
export const SSH_CONNECTION_FAILED_EXIT_CODE = 255;

/**
 * True when an ssh run failed to CONNECT, as opposed to the remote command
 * running and failing.
 */
export function isSshConnectionFailure(exitCode: number | string): boolean {
	return exitCode === SSH_CONNECTION_FAILED_EXIT_CODE;
}

/**
 * Lines only the ssh CLIENT prints, and only when no session opened: the host
 * refused, timed out or could not be routed to or resolved, the host key did not
 * verify, or authentication failed. Matched per line, anchored to ssh's own
 * wording, because the remote side writes to the same stderr: a remote shell's
 * `bash: x: Permission denied` must never read as ssh's
 * `me@box: Permission denied (publickey).`.
 */
const SSH_PRE_SESSION_LINES: readonly RegExp[] = [
	/^ssh: connect to host \S+ port \d+: (Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable)$/i,
	/^ssh: Could not resolve hostname \S+: /i,
	/^\S+: Permission denied \([a-z0-9,-]+\)\.?$/i,
	/^Host key verification failed\.$/i,
	/^@\s+WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\s+@$/i,
];

/**
 * True only when ssh's stderr PROVES it failed before a session opened, so no
 * remote command can have run. Exit 255 alone does not say that: ssh exits 255
 * too when a working connection drops mid-command, after the remote side has
 * acted. A caller that must never repeat a remote side effect treats anything
 * this does not recognize as "it may have run".
 */
export function sshFailedBeforeSession(stderr: string): boolean {
	return stderr
		.split(/\r?\n/)
		.map((line) => line.trim())
		.some((line) => SSH_PRE_SESSION_LINES.some((pattern) => pattern.test(line)));
}

/** What to call a remote: the name the user gave it, or its host. */
export function sshRemoteLabel(remote: Pick<SshRemoteConfig, 'name' | 'host'>): string {
	return remote.name?.trim() || remote.host;
}

/**
 * The message for an ssh run that never reached the host, naming the remote so
 * the user knows which link is down: `Unable to connect to "pedtome" over SSH.
 * tailcat Ping: context deadline exceeded; Connection closed by ...`.
 */
export function describeSshUnreachable(
	remote: Pick<SshRemoteConfig, 'name' | 'host'>,
	stderr: string
): string {
	const label = sshRemoteLabel(remote);
	const detail = describeSshConnectionError(stderr)
		?.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.join('; ');
	return `Unable to connect to "${label}" over SSH.${detail ? ` ${detail}` : ''}`;
}

/** Whether an error message is one {@link describeSshUnreachable} wrote: the host is down, not a bug. */
export function isSshUnreachableMessage(message: string): boolean {
	return /^Unable to connect to ".*" over SSH\./.test(message);
}

/** How often an unreachable remote is probed to notice it came back. */
export const SSH_RECOVERY_PROBE_INTERVAL_SECONDS = 30;

/**
 * A change in whether a remote can be reached, pushed from the main process on
 * `ssh-remote:reachability` (see `src/main/ssh-reachability.ts`). Sent once when
 * a remote is confirmed unreachable and once when it comes back, never per
 * failed operation.
 */
export interface SshReachabilityEvent {
	remoteId: string;
	/** The remote's display name, or its host when it has none. */
	remoteName: string;
	reachable: boolean;
	/** `describeSshUnreachable()` text; present only when `reachable` is false. */
	message?: string;
	/** Epoch ms the remote entered this state. */
	since: number;
	/**
	 * What is down. `ssh` (also when absent, from an older main process): ssh cannot reach the
	 * remote, so every agent on it is stuck. `host`: ssh works, but the Maestro host that runs
	 * this remote's hosted agents does not answer.
	 */
	cause?: RemoteOutageCause;
	/**
	 * With `reachable`: the outage ended because Maestro stopped tracking it (the remote was
	 * deleted, or is no longer a Federation peer), not because it answered. No recovery notice.
	 */
	cleared?: true;
}

/** What an outage on a remote is about: the SSH link itself, or the Maestro host behind it. */
export type RemoteOutageCause = 'ssh' | 'host';

/** The cause of an outage event, reading an absent field as `ssh`. */
export function outageCause(event: Pick<SshReachabilityEvent, 'cause'>): RemoteOutageCause {
	return event.cause === 'host' ? 'host' : 'ssh';
}

/** Parsed form of a probe's stdout. */
export interface SshProbeReading {
	/** True when the remote echoed the marker as its first line. */
	ok: boolean;
	/** The remote's `hostname`, when the probe got that far. */
	hostname?: string;
	/** Whether the probed agent binary resolved. Undefined when none was probed. */
	agentFound?: boolean;
}

/**
 * Read a probe's stdout.
 *
 * Split out from the running of it so both callers agree on what the output
 * means, and so the parsing is testable without spawning ssh.
 */
export function readSshProbeOutput(stdout: string, agentProbed: boolean): SshProbeReading {
	const lines = stdout.trim().split('\n');
	if (lines[0]?.trim() !== SSH_PROBE_MARKER) return { ok: false };

	const reading: SshProbeReading = { ok: true, hostname: lines[1]?.trim() || 'unknown' };
	if (agentProbed) {
		// A missing agent is reported on the line AFTER the hostname. An absent
		// third line means the shell produced nothing there, which is the same
		// answer as the sentinel: not found.
		reading.agentFound = Boolean(lines[2]?.trim()) && lines[2].trim() !== SSH_PROBE_AGENT_MISSING;
	}
	return reading;
}

/** The fields that decide which machine and account an SSH remote reaches, and how. */
type SshTarget = Pick<
	SshRemoteConfig,
	'host' | 'port' | 'username' | 'privateKeyPath' | 'useSshConfig' | 'sshOptions'
>;

/** Whether two records of an SSH remote reach the same place. A new name or color does not count. */
export function sameSshTarget(a: SshTarget, b: SshTarget): boolean {
	const target = (remote: SshTarget) =>
		canonicalJson({
			host: remote.host,
			port: remote.port || 22,
			username: remote.username,
			privateKeyPath: remote.privateKeyPath,
			useSshConfig: remote.useSshConfig === true,
			sshOptions: remote.sshOptions ?? {},
		});
	return target(a) === target(b);
}

/**
 * Whether an agent error is ssh failing to reach its host, which the outage
 * dialog reports for every agent on that remote at once.
 */
export function isSshTransportError(error: {
	type: string;
	sshRemoteId?: string;
}): error is { type: 'network_error'; sshRemoteId: string } {
	return error.type === 'network_error' && Boolean(error.sshRemoteId);
}
