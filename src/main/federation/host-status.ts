/**
 * The desktop's check of an SSH remote's Maestro host (Edit Agent > SSH > Hosted agent): is
 * Maestro installed there, is its host running, and is it new enough to run hosted agents.
 *
 * The work is `discoverRemoteHost()` and `buildRemoteHostStatusReport()`, the same pair
 * `maestro-cli remote-host status` runs, so the two cannot drift. It reads only, and it never dials
 * a remote that is disabled or opted out of hosted agents. When the mirror runs, the ssh call goes
 * through its one SSH queue (`exclusive()`), so it never dials beside a probe of the same remote.
 */

import { isFederationRemote } from '../../shared/federationRemote';
import { federationOffMessage } from '../../shared/maestro-lib/client/peer-connection';
import {
	RemoteDiscoveryError,
	discoverRemoteHost,
} from '../../shared/maestro-lib/client/remote-discovery';
import {
	buildRemoteHostStatusReport,
	type RemoteHostStatusReport,
} from '../../shared/maestro-lib/client/remote-host-status';
import type { SshRemoteConfig } from '../../shared/types';
import type { PeerMirrorService } from './peer-mirror-service';

export type DesktopHostStatusAnswer =
	| { ok: true; report: RemoteHostStatusReport }
	| { ok: false; code: string; error: string };

export interface DesktopHostStatusDeps {
	readRemotes(): SshRemoteConfig[];
	service(): PeerMirrorService | null;
	/** This app's version. */
	localVersion(): string;
	discover?: typeof discoverRemoteHost;
}

/** Check the host on one SSH remote by id. A refusal or an ssh failure is `{ ok: false }`. */
export async function hostStatusFromDesktop(
	remoteId: string,
	deps: DesktopHostStatusDeps
): Promise<DesktopHostStatusAnswer> {
	const remote = deps.readRemotes().find((candidate) => candidate.id === remoteId);
	if (!remote) return { ok: false, code: 'REMOTE_NOT_FOUND', error: 'SSH remote not found' };
	if (remote.enabled === false) {
		return {
			ok: false,
			code: 'REMOTE_DISABLED',
			error: `SSH remote "${remote.name}" is disabled. Enable it in Settings > SSH Hosts first.`,
		};
	}
	if (!isFederationRemote(remote)) {
		return { ok: false, code: 'PEER_FEDERATION_OFF', error: federationOffMessage(remote) };
	}
	const discover = deps.discover ?? discoverRemoteHost;
	const run = () => discover(remote);
	const service = deps.service();
	try {
		const found = service ? await service.exclusive(run) : await run();
		return {
			ok: true,
			report: buildRemoteHostStatusReport(remote, found, deps.localVersion()),
		};
	} catch (error) {
		if (error instanceof RemoteDiscoveryError) {
			return { ok: false, code: error.code, error: error.message };
		}
		throw error;
	}
}
