/**
 * The transport to the headless host on this computer: its loopback port, read from the discovery
 * file in its data directory. No SSH, no pairing. The token in that file is what admits a client,
 * and only this user can read it.
 */

import { LOCAL_HOST_STATION_ID, LOCAL_HOST_STATION_NAME } from '../../shared/hostAttach';
import type { LocalStationConfig } from '../../shared/federationCommands';
import type { ExplicitHostEndpoint } from '../../shared/maestro-lib/client/discovery';
import {
	PeerConnectError,
	type PeerTransportLease,
	type PeerTransportLeaseState,
} from '../../shared/maestro-lib/client/peer-connection';
import { resolveMaestroPaths } from '../../shared/maestro-lib/paths/resolve';
import { readLiveCliServer } from '../../shared/maestro-lib/runtime/data-dir-lock';

/** How often the host's discovery file is looked at: cheap, and a host that restarts moves port. */
const WATCH_INTERVAL_MS = 2_000;

/** The host on this computer, as the mirror's list of stations carries it. Never stored. */
export function localHostStation(hostDir: string): LocalStationConfig {
	return {
		stationId: LOCAL_HOST_STATION_ID,
		displayName: LOCAL_HOST_STATION_NAME,
		instanceId: LOCAL_HOST_STATION_ID,
		transport: { kind: 'local', origin: hostDir },
		enabled: true,
		createdAt: 0,
	};
}

export interface LocalHostLeaseDeps {
	/** The host's live endpoint, or null when no host serves the directory. */
	readEndpoint?(): (ExplicitHostEndpoint & { startedAt?: number }) | null;
}

function readHostEndpoint(
	hostDir: string
): ReturnType<NonNullable<LocalHostLeaseDeps['readEndpoint']>> {
	const info = readLiveCliServer(resolveMaestroPaths({ env: { MAESTRO_USER_DATA: hostDir } }));
	return info && { ...info, kind: 'forwarded' };
}

export function acquireLocalHostLease(
	station: LocalStationConfig,
	deps: LocalHostLeaseDeps = {}
): PeerTransportLease {
	const read = deps.readEndpoint ?? (() => readHostEndpoint(station.transport.origin));
	const listeners = new Set<(state: PeerTransportLeaseState) => void>();
	let state: PeerTransportLeaseState = { status: 'starting' };
	let served: string | undefined;

	const set = (next: PeerTransportLeaseState): void => {
		state = next;
		for (const listener of [...listeners]) listener(next);
	};
	const down = (): PeerConnectError =>
		new PeerConnectError(
			'host-down',
			'The background host on this computer is not running. Restart Maestro to open its agents here.',
			station.displayName
		);
	const look = (): void => {
		if (state.status === 'stopped') return;
		const endpoint = read();
		if (!endpoint) {
			served = undefined;
			if (state.status !== 'down') {
				set({ status: 'down', error: down(), retryInMs: WATCH_INTERVAL_MS });
			}
			return;
		}
		const identity = JSON.stringify(endpoint);
		if (identity === served) return;
		// Another host took the place of the one served until now: the client must drop the old one.
		if (served !== undefined) set({ status: 'down', error: down(), retryInMs: 0 });
		served = identity;
		set({ status: 'up', endpoint });
	};

	look();
	const timer = setInterval(look, WATCH_INTERVAL_MS);
	timer.unref?.();

	return {
		remoteId: station.stationId,
		state: () => state,
		ready: async () => {
			look();
			if (state.status === 'up') return state.endpoint;
			throw state.status === 'down' ? state.error : down();
		},
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		restart: look,
		async release() {
			clearInterval(timer);
			if (state.status !== 'stopped') set({ status: 'stopped' });
			listeners.clear();
		},
	};
}
