/**
 * The running browser tunnels: `BrowserTunnelService` over this app's stores, Electron's sessions,
 * and the two ways to reach a machine. Nothing dials until a remote agent's browser tab opens.
 */

import { session, webContents, type Session, type WebContents } from 'electron';
import {
	browserRouteKey,
	browserRouteOf,
	runsOnAnotherMachine,
	type BrowserTunnelEvent,
	type BrowserTunnelSessionLike,
	type BrowserTunnelStatus,
} from '../../shared/browserTunnel';
import { isPairedStationRemoteId } from '../../shared/executionTarget';
import { isAllowedBrowserTabPartition } from '../../shared/browserTabPartition';
import type {
	SshForwardManager,
	SshSocksEndpoint,
} from '../../shared/maestro-lib/client/ssh-forward';
import {
	getBootstrapStore,
	getSessionsStore,
	getSettingsStore,
	getSshRemoteById,
} from '../stores/getters';
import { watchStoreValue } from '../stores/store-watch';
import { logger } from '../utils/logger';
import { sshRemoteTunnel } from './remote-tunnel';
import { BrowserTunnelService, type TunnelMachine } from './service';

const LOG_CONTEXT = 'BrowserTunnel';
const IDLE_SWEEP_MS = 60_000;

let service: BrowserTunnelService | undefined;
let sshTunnels: SshForwardManager<SshSocksEndpoint> | undefined;
let stopWatching: (() => void) | undefined;
let send: (event: BrowserTunnelEvent) => void = () => {};
/** The partition behind a session the service routes, for a guest that only knows its session. */
const partitionOfSession = new WeakMap<Session, string>();

function browserPartitionSession(partition: string): Session {
	const tabSession = session.fromPartition(partition);
	partitionOfSession.set(tabSession, partition);
	return tabSession;
}

function sshMachine(remoteId: string): TunnelMachine {
	const remote = getSshRemoteById(remoteId);
	if (!remote) {
		return {
			name: 'the SSH remote',
			configKey: '',
			problem: 'The SSH remote of this agent no longer exists. Pick another one in its settings.',
			open: () => {
				throw new Error('No such SSH remote.');
			},
		};
	}
	const name = remote.name || remote.host;
	return {
		name,
		configKey: JSON.stringify(remote),
		...(remote.enabled === false
			? { problem: `The SSH remote "${name}" is turned off. Turn it on in Settings.` }
			: {}),
		open: () => {
			const { createSshSocksManager } =
				require('../../shared/maestro-lib/client/ssh-forward') as typeof import('../../shared/maestro-lib/client/ssh-forward');
			sshTunnels ??= createSshSocksManager();
			return sshRemoteTunnel(sshTunnels.acquire(remote));
		},
	};
}

function pairedMachine(remoteId: string): TunnelMachine {
	const { getPairedStationsStore } =
		require('../federation/paired-stations-store') as typeof import('../federation/paired-stations-store');
	const station = getPairedStationsStore().get(remoteId);
	if (!station) {
		return {
			name: 'the paired host',
			configKey: '',
			problem: 'The host of this agent is no longer paired with this computer.',
			open: () => {
				throw new Error('No such paired host.');
			},
		};
	}
	const name = station.displayName || station.stationId;
	return {
		name,
		configKey: JSON.stringify([station.instanceId, station.transport, station.enabled]),
		...(station.enabled ? {} : { problem: `The paired host "${name}" is turned off.` }),
		open: () => {
			const { acquirePairedTransportLease } =
				require('../federation/paired-transport') as typeof import('../federation/paired-transport');
			const { getFederationDeviceCredentials } =
				require('../federation/pairing-session') as typeof import('../federation/pairing-session');
			const { getOrCreateHostInstanceId } =
				require('../web-server/host-identity') as typeof import('../web-server/host-identity');
			const { pairedRemoteTunnel } = require('./paired-tunnel') as typeof import('./paired-tunnel');
			return pairedRemoteTunnel(
				acquirePairedTransportLease(station, {
					credentials: getFederationDeviceCredentials(),
					selfInstanceId: () => getOrCreateHostInstanceId(getBootstrapStore()),
				}),
				{ machine: name }
			);
		},
	};
}

function getService(): BrowserTunnelService {
	if (service) return service;
	const sessionsStore = getSessionsStore();
	const settingsStore = getSettingsStore();
	const agents = (): (BrowserTunnelSessionLike & { id: string })[] =>
		sessionsStore.get('sessions', []);
	const created = new BrowserTunnelService({
		sessions: agents,
		machine: (remoteId) =>
			isPairedStationRemoteId(remoteId) ? pairedMachine(remoteId) : sshMachine(remoteId),
		partitionSession: browserPartitionSession,
		isPartitionOpen: (partition) => {
			const tabSession = session.fromPartition(partition);
			return webContents.getAllWebContents().some((contents) => contents.session === tabSession);
		},
		closeHostPages: (partition) => {
			const { closeBrowserPages } =
				require('../browser/browser-pages') as typeof import('../browser/browser-pages');
			closeBrowserPages(session.fromPartition(partition));
		},
		onStatus: (event) => send(event),
	});
	const reconcile = () => {
		created.reconcile().catch((error: unknown) => {
			logger.error(`Could not update a browser route: ${String(error)}`, LOG_CONTEXT);
		});
	};
	const { getPairedStationsStore } =
		require('../federation/paired-stations-store') as typeof import('../federation/paired-stations-store');
	const stops = [
		watchStoreValue({
			store: sessionsStore,
			key: 'sessions',
			// Only what decides a route, never an agent's tabs or transcripts.
			read: () =>
				agents().map((agent) => [
					agent.id,
					runsOnAnotherMachine(agent),
					browserRouteKey(browserRouteOf(agent)),
				]),
			onChange: reconcile,
		}),
		watchStoreValue({
			store: settingsStore,
			key: 'sshRemotes',
			read: () => settingsStore.get('sshRemotes', []),
			onChange: reconcile,
		}),
		getPairedStationsStore().watch(reconcile),
	];
	const sweep = setInterval(() => created.closeIdle(), IDLE_SWEEP_MS);
	sweep.unref();
	stopWatching = () => {
		clearInterval(sweep);
		for (const stop of stops) stop();
	};
	service = created;
	return created;
}

/** Where status changes go. Called once, while the IPC handlers register. */
export function configureBrowserTunnels(onStatus: (event: BrowserTunnelEvent) => void): void {
	send = onStatus;
}

/** Put a tab's route in place before its page mounts. See `BrowserTunnelService.prepare`. */
export function prepareBrowserPartition(partition: string): Promise<BrowserTunnelStatus> {
	return getService().prepare(partition);
}

/** The same for a page main opens itself: it waits until the tunnel is up or has failed. */
export function openBrowserPartition(partition: string): Promise<BrowserTunnelStatus> {
	return getService().open(partition);
}

export function browserPartitionStatus(partition: string): BrowserTunnelStatus {
	return getService().status(partition);
}

export function retryBrowserTunnel(partition: string): Promise<BrowserTunnelStatus> {
	return getService().retry(partition);
}

/** Why the attach gate must refuse a page on this partition, or null. */
export function browserPartitionAttachProblem(partition: string): string | null {
	return getService().attachProblem(partition);
}

/** Keep WebRTC on a tunneled page from sending UDP around the proxy, straight from this machine. */
export function applyBrowserTunnelGuestPolicy(guest: WebContents): void {
	const partition = partitionOfSession.get(guest.session);
	if (partition && service?.isTunneled(partition)) {
		guest.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
	}
}

/** The longest icon kept: it is stored with the tab. */
const MAX_FAVICON_BYTES = 32 * 1024;

/**
 * A tab's icon as a data URL, fetched the way its page was. The tab strip is part of the app
 * window, so an `<img>` there with the icon's own URL would ask this machine for it.
 */
export async function fetchBrowserPartitionIcon(
	partition: string,
	url: string
): Promise<string | null> {
	if (!isAllowedBrowserTabPartition(partition) || !/^https?:/i.test(url)) return null;
	if (getService().attachProblem(partition)) return null;
	try {
		const response = await session
			.fromPartition(partition)
			.fetch(url, { signal: AbortSignal.timeout(10_000) });
		const type = response.headers.get('content-type')?.split(';')[0].trim() ?? '';
		if (!response.ok || !type.startsWith('image/')) return null;
		const bytes = await readAtMost(response, MAX_FAVICON_BYTES);
		if (!bytes?.length) return null;
		return `data:${type};base64,${bytes.toString('base64')}`;
	} catch {
		// A page without a reachable icon shows the globe.
		return null;
	}
}

/** The body, or null when it is longer than `limit`: the rest of it is then never read. */
async function readAtMost(response: Response, limit: number): Promise<Buffer | null> {
	const chunks: Uint8Array[] = [];
	let length = 0;
	const reader = response.body?.getReader();
	for (;;) {
		const chunk = await reader?.read();
		if (!chunk || chunk.done) return Buffer.concat(chunks);
		length += chunk.value.length;
		if (length > limit) {
			await reader?.cancel();
			return null;
		}
		chunks.push(chunk.value);
	}
}

/** Whether the partition's pages load through another machine. */
export function isBrowserPartitionTunneled(partition: string): boolean {
	return service?.isTunneled(partition) ?? false;
}

/** End every tunnel. The signals go out before the first await, for a process that is exiting. */
export async function disposeBrowserTunnels(): Promise<void> {
	stopWatching?.();
	await Promise.all([service?.dispose(), sshTunnels?.dispose()]);
}
