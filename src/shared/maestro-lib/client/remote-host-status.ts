/**
 * What an SSH remote's Maestro host looks like from this machine, and whether it can run hosted
 * agents. One report for `maestro-cli remote-host status` and the desktop's Edit Agent > SSH tab
 * (`federation:hostStatus`), built from one `discoverRemoteHost()` answer, so the two cannot drift.
 *
 * Hosted agents need a host that can import an agent (`import_agent`, first shipped in
 * {@link MIN_HOSTED_AGENT_HOST_VERSION}). A remote with no Maestro, or an older one, is not a dead
 * end: Move to Host installs or upgrades this app's own `maestro-cli` there first.
 */

// Browser-safe: the renderer imports this module, so it takes only types from the ssh modules
// (`remote-discovery.ts` and `remote-uninstall.ts` reach child_process and fs).
import { compareVersions } from '../../pathUtils';
import type {
	RemoteCliLauncher,
	RemoteHostDiscovery,
	RemoteLingerWarning,
} from './remote-discovery';
import type { RemoteServiceStatus } from './remote-uninstall';

/** How a remote's Maestro version compares with this one. */
export type RemoteVersionSkew = 'none' | 'remote-older' | 'remote-newer' | 'unknown';

/**
 * Compare a remote's version with this side's. Case is folded first, because builds stamp `-RC`
 * where manifests write `-rc`. `unknown` when either side did not report one.
 */
export function remoteVersionSkew(local?: string, remote?: string): RemoteVersionSkew {
	if (!local || !remote) return 'unknown';
	const order = compareVersions(remote.toLowerCase(), local.toLowerCase());
	return order === 0 ? 'none' : order < 0 ? 'remote-older' : 'remote-newer';
}

/** The first Maestro release whose host can import an agent (`import_agent`). */
export const MIN_HOSTED_AGENT_HOST_VERSION = '1.1.1-RC';

/**
 * Whether the remote's Maestro can run hosted agents:
 * - `supported`: installed, at or past {@link MIN_HOSTED_AGENT_HOST_VERSION}.
 * - `not-installed`: no usable `maestro-cli` there.
 * - `too-old`: installed, older than the minimum.
 * - `version-unknown`: installed, but it reported no version (an install that predates the report).
 */
export type HostedAgentSupport = 'supported' | 'not-installed' | 'too-old' | 'version-unknown';

/**
 * What `remote-host status --json` prints. Never holds the token or the CLI secret. `linger: false`
 * (with `lingerFix`) is the remote's own warning, passed through: the host there may stop when the
 * SSH session that started it ends.
 */
export interface RemoteHostStatusReport extends RemoteLingerWarning {
	remote: { id: string; name: string };
	installed: boolean;
	/** `installed: false` only: what to install on the remote. */
	fix?: string;
	running?: boolean;
	launcher?: RemoteCliLauncher;
	/** The remote `maestro-cli --version`. */
	cliVersion?: string;
	/** The running host's version, from its discovery file. */
	hostVersion?: string;
	pid?: number;
	/** The host's port on the remote's loopback. */
	port?: number;
	/** This side's version. */
	localVersion: string;
	/** The running host's version (else the remote CLI's) against this side's. */
	skew: RemoteVersionSkew;
	/** Whether the remote's Maestro can run hosted agents. */
	hostedAgents: HostedAgentSupport;
	/** The version `hostedAgents` was judged against ({@link MIN_HOSTED_AGENT_HOST_VERSION}). */
	minHostVersion: string;
	/** The boot service Maestro registered there (`kind: 'none'` when there is none). */
	service?: RemoteServiceStatus;
	/** Why the boot service could not be read, when it could not. */
	serviceError?: string;
}

/** Whether a remote Maestro of `version` can run hosted agents. */
export function hostedAgentSupportFor(installed: boolean, version?: string): HostedAgentSupport {
	if (!installed) return 'not-installed';
	if (!version) return 'version-unknown';
	return compareVersions(version.toLowerCase(), MIN_HOSTED_AGENT_HOST_VERSION.toLowerCase()) < 0
		? 'too-old'
		: 'supported';
}

/** The status report for one remote from its discovery answer. */
export function buildRemoteHostStatusReport(
	remote: { id: string; name: string },
	found: RemoteHostDiscovery,
	localVersion: string
): RemoteHostStatusReport {
	const base = {
		remote: { id: remote.id, name: remote.name },
		localVersion,
		minHostVersion: MIN_HOSTED_AGENT_HOST_VERSION,
	};
	if (!found.installed) {
		return {
			...base,
			installed: false,
			fix: found.fix,
			skew: 'unknown',
			hostedAgents: 'not-installed',
		};
	}
	const common = {
		...base,
		installed: true,
		launcher: found.launcher,
		...(found.cliVersion ? { cliVersion: found.cliVersion } : {}),
		...(found.linger === false ? { linger: false as const } : {}),
		...(found.linger === false && found.lingerFix ? { lingerFix: found.lingerFix } : {}),
	};
	if (!found.running) {
		return {
			...common,
			running: false,
			skew: remoteVersionSkew(localVersion, found.cliVersion),
			hostedAgents: hostedAgentSupportFor(true, found.cliVersion),
		};
	}
	const { endpoint } = found;
	const remoteVersion = endpoint.version ?? found.cliVersion;
	return {
		...common,
		running: true,
		...(endpoint.version ? { hostVersion: endpoint.version } : {}),
		pid: endpoint.pid,
		port: endpoint.port,
		skew: remoteVersionSkew(localVersion, remoteVersion),
		hostedAgents: hostedAgentSupportFor(true, remoteVersion),
	};
}

/** One line on hosted agent support, for `remote-host status` and the desktop card. */
export function describeHostedAgentSupport(report: RemoteHostStatusReport): string {
	const version = report.hostVersion ?? report.cliVersion;
	switch (report.hostedAgents) {
		case 'supported':
			return `supported (${version})`;
		case 'not-installed':
			return 'Maestro is not installed on the remote. Move to Host installs it.';
		case 'too-old':
			return `Maestro ${version} on the remote is older than ${report.minHostVersion}. Upgrade the host to run hosted agents.`;
		case 'version-unknown':
			return `The remote's Maestro reported no version. Upgrade the host to run hosted agents (needs ${report.minHostVersion} or later).`;
	}
}
