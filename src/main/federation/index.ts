/**
 * The Federation peer mirror's place in the main process: the one service instance, the runtime
 * that starts it while hosted agents are on and stops it when they turn off or the app quits, and
 * the push channels.
 *
 * Federation runs only while hosted agents are on (`followHostingSetting()`). Then the service
 * probes every enabled SSH remote that has not opted out (`federation: false`), one at a time, and
 * mirrors the ones that run a host. A remote without a host is probed once and left alone until
 * something changes (see `PeerMirrorService`). Off, nothing of it runs and no remote is dialed.
 */

import { getSshForwardManager } from '../../shared/maestro-lib/client/ssh-forward';
import { createWsMaestroClient } from '../../shared/maestro-lib/client/ws-client';
import type { MirrorPush } from '../../shared/maestro-lib/client/peer-mirror';
import type { SshRemoteConfig } from '../../shared/types';
import { captureException } from '../utils/sentry';
import {
	forgetAllHostConnections,
	noteHostedAgentsChanged as noteHostOutagesChanged,
} from '../ssh-reachability';
import type { SafeSendFn } from '../utils/safe-send';
import { PeerMirrorService, type PeerMirrorServiceDeps } from './peer-mirror-service';
import { followHostingSetting, type HostingSetting } from './hosting-gate';
import {
	autoFederationSnapshot,
	emitMirrorPush,
	FEDERATION_AUTO_CHANNEL,
	getAutoFederation,
	getPeerMirrorService,
	onMirrorPush,
	runAutoFederationNow,
	setAutoFederation,
	setPeerMirrorService,
} from './auto-state';

export { PeerMirrorService } from './peer-mirror-service';
export {
	createFederationStationsStore,
	getFederationStationsStore,
	setFederationStationsStoreForTests,
	type FederationStationsStore,
	type FederationStationsStoreOptions,
	type LinkedStationRecord,
	type LinkedStationsListener,
} from './stations-store';
export {
	createPairedStationId,
	createPairedStationsStore,
	getPairedStationsStore,
	isPairedStationId,
	PAIRED_STATION_ID_PREFIX,
	setPairedStationsStoreForTests,
	type PairedStationConfig,
	type PairedStationsStore,
	type PairedStationsStoreOptions,
	type PairedStationTransport,
	type PairedStationTransportKind,
} from './paired-stations-store';
export { acquireLocalHostLease, localHostStation } from './local-host-transport';
export {
	acquirePairedTransportLease,
	CLOUDFLARE_TUNNEL_CHANGED_MESSAGE,
	formatPairedConnectError,
	type PairedTransportDeps,
} from './paired-transport';
export {
	autoFederationSnapshot,
	FEDERATION_AUTO_CHANNEL,
	getAutoFederation,
	getPeerMirrorService,
	onMirrorPush,
	runAutoFederationNow,
	setAutoFederation,
};

/** One change to a mirrored peer, pushed to every window: a `MirrorPush`. */
export const FEDERATION_EVENT_CHANNEL = 'federation:event';
/** The service stopped: every window drops what it mirrors. */
export const FEDERATION_RESET_CHANNEL = 'federation:reset';

// The come-home job's holder lives beside the job, so the spawn refusal can read it without this
// module's imports.
export { getComeHomeRunner, setComeHomeRunner } from './come-home';

export interface FederationRuntimeDeps {
	/** The stored SSH remotes. */
	readRemotes(): SshRemoteConfig[];
	/** Call `onChange` when the stored SSH remotes change. Returns the unsubscribe. */
	watchRemotes(onChange: () => void): () => void;
	/** Optional stored paired (zero-SSH) Federation stations. */
	readPairedStations?: PeerMirrorServiceDeps['readPairedStations'];
	/** Optional watcher for paired Federation station changes. */
	watchPairedStations?: PeerMirrorServiceDeps['watchPairedStations'];
	/** Optional transport lease factory for paired Federation stations. */
	acquirePairedTransport?: PeerMirrorServiceDeps['acquirePairedTransport'];
	/** The all-windows push. */
	safeSend: SafeSendFn;
	/** Whether an agent on this machine is hosted on `peerId` (`PeerMirrorServiceDeps.hostsAgents`). */
	hostsAgents?: PeerMirrorServiceDeps['hostsAgents'];
	/** Settings -> Environment on this machine (`PeerMirrorServiceDeps.readShellEnvVars`). */
	readShellEnvVars?: PeerMirrorServiceDeps['readShellEnvVars'];
	/** Join a connected paired station to the agent link (`PeerMirrorServiceDeps.connectAgentLink`). */
	connectAgentLink?: PeerMirrorServiceDeps['connectAgentLink'];
	/** Test seam: build the service from these deps instead of the real forward and client. */
	overrides?: Partial<PeerMirrorServiceDeps>;
}

/** The deps the real service runs on: the shared SSH forward manager and the WebSocket client. */
export function buildPeerMirrorServiceDeps(deps: FederationRuntimeDeps): PeerMirrorServiceDeps {
	return {
		readRemotes: deps.readRemotes,
		watchRemotes: deps.watchRemotes,
		...(deps.readPairedStations ? { readPairedStations: deps.readPairedStations } : {}),
		...(deps.watchPairedStations ? { watchPairedStations: deps.watchPairedStations } : {}),
		...(deps.acquirePairedTransport ? { acquirePairedTransport: deps.acquirePairedTransport } : {}),
		acquireForward: (remote) => getSshForwardManager().acquire(remote),
		createClient: (endpoint) => createWsMaestroClient({ endpoint }),
		push: (payload: MirrorPush) => {
			deps.safeSend(FEDERATION_EVENT_CHANNEL, payload);
			emitMirrorPush(payload);
		},
		reset: () => deps.safeSend(FEDERATION_RESET_CHANNEL),
		onError: (error, operation) => void captureException(error, { operation }),
		...(deps.hostsAgents ? { hostsAgents: deps.hostsAgents } : {}),
		...(deps.readShellEnvVars ? { readShellEnvVars: deps.readShellEnvVars } : {}),
		...(deps.connectAgentLink ? { connectAgentLink: deps.connectAgentLink } : {}),
		...deps.overrides,
	};
}

/** Start and stop the one peer mirror service. Both are idempotent. */
export interface FederationRuntime {
	/** Create and start the service, or settle the mirrored set when it already runs. */
	start(): void;
	/** Stop the service and forget it. */
	stop(): void;
}

export function createFederationRuntime(deps: FederationRuntimeDeps): FederationRuntime {
	/** Whether the service should run: the last call was `start()`. */
	let wanted = false;
	/**
	 * The stop of the previous service, until it finished. A new service starts only after it: the
	 * old stop ends with `federation:reset`, which would empty what a new service already pushed.
	 */
	let stopping: Promise<void> | null = null;
	const launch = (): void => {
		if (!wanted || getPeerMirrorService() || stopping) return;
		const next = new PeerMirrorService(buildPeerMirrorServiceDeps(deps));
		setPeerMirrorService(next);
		next.start();
	};
	return {
		start: () => {
			wanted = true;
			const current = getPeerMirrorService();
			if (current) {
				current.reconcile();
				return;
			}
			launch();
		},
		stop: () => {
			wanted = false;
			const running = getPeerMirrorService();
			setPeerMirrorService(null);
			if (!running) return;
			// The mirror reports no host from here on: an outage it raised must not outlive it.
			forgetAllHostConnections();
			const done = running
				.stop()
				.catch((error) => void captureException(error, { operation: 'federation:stop' }))
				.finally(() => {
					if (stopping === done) stopping = null;
					// Turned on again while the old service was stopping: start the new one now.
					launch();
				});
			stopping = done;
		},
	};
}

/**
 * What this machine hosts may have changed (a sessions write, the hosted agents setting): the host
 * outages and the mirror's redial pace follow it at once (`noteHostedAgentsChanged()` on each).
 */
export function noteHostedAgentsChanged(): void {
	noteHostOutagesChanged();
	getPeerMirrorService()?.noteHostedAgentsChanged();
}

/**
 * The boot start site: build the runtime and run it only while hosted agents are on. Returns the
 * dispose the app calls on quit (stops a running service).
 */
export function startFederationWhileHosting(
	deps: FederationRuntimeDeps & { hosting: HostingSetting }
): () => void {
	return followHostingSetting(deps.hosting, createFederationRuntime(deps));
}

/** Test seam. */
export function setPeerMirrorServiceForTests(next: PeerMirrorService | null): void {
	setPeerMirrorService(next);
}
