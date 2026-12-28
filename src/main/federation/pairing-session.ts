/**
 * Reusable main-process pairing session for zero-SSH Federation stations.
 *
 * Wraps `DiscoveryController` with `purpose = 'federation'` and the shared
 * OS-encrypted `DeviceCredentials` store so pairing completes directly into
 * `PairedStationsStore` and `FederationStationsStore` without touching any
 * Lite window or exposing credentials to renderers.
 */

import type { DiscoveryPairingState } from '../../shared/lite-discovery';
import type { LiteProfile } from '../../shared/lite-control';
import { DeviceCredentials } from '../lite/device-credentials';
import { DiscoveryController, type DiscoveredConnection } from '../lite/discovery/controller';
import type { PairedDevicePurpose } from '../lite/pairing/protocol';
import { getAppUserDataDir } from '../utils/app-user-data';
import type { SafeSendFn } from '../utils/safe-send';
import { getPeerMirrorService } from './auto-state';
import {
	createPairedStationId,
	getPairedStationsStore,
	type PairedStationConfig,
	type PairedStationTransportKind,
	type PairedStationsStore,
} from './paired-stations-store';
import { getFederationStationsStore, type FederationStationsStore } from './stations-store';

import {
	FEDERATION_STATIONS_CHANGED_CHANNEL,
	broadcastFederationStationsChanged,
	ensureSharedFederationPairingSession,
	getSharedFederationPairingSession,
	setSharedFederationPairingSession,
	setSharedFederationPairingSessionFactory,
	setSharedFederationSafeSend,
	type SharedFederationPairingSessionFactory,
} from './pairing-registry';

/** Desktop-only push channel for Federation pairing/discovery state snapshots. */
export const FEDERATION_PAIR_STATE_CHANNEL = 'federation:pairState';

export {
	FEDERATION_STATIONS_CHANGED_CHANNEL,
	broadcastFederationStationsChanged,
	ensureSharedFederationPairingSession,
	getSharedFederationPairingSession,
	setSharedFederationPairingSession,
	setSharedFederationPairingSessionFactory,
	setSharedFederationSafeSend,
	type SharedFederationPairingSessionFactory,
};

export interface FederationPairStartConfig {
	tailscale?: boolean;
	lan?: boolean;
}

export interface FederationPairRequestPayload {
	key: string;
	generation: number;
	name: string;
	silent?: boolean;
}

export interface PairingControllerLike {
	snapshot(): DiscoveryPairingState;
	control(action: string, payload: unknown): Promise<void>;
	close(): void;
}

export type PairingControllerFactory = (
	changed: () => void,
	profiles: () => LiteProfile[],
	connect: (connection: DiscoveredConnection) => void,
	revoked: (reason: string) => void,
	credentials: DeviceCredentials,
	purpose: PairedDevicePurpose,
	selfInstanceId?: () => string | undefined
) => PairingControllerLike;

export interface FederationPairingSessionDeps {
	pairedStationsStore: PairedStationsStore;
	stationsStore: FederationStationsStore;
	credentials: DeviceCredentials;
	/** Returns this Maestro instance's own host ID so self-pairing is refused. */
	selfInstanceId?: () => string | undefined;
	/** Broadcast helper for desktop-only `federation:pairState` and `federation:stationsChanged`. */
	safeSend?: SafeSendFn;
	/** Trigger peer mirror reconciliation (or forced paired station reconnect) after a station is paired. */
	reconcilePeerMirror?: (stationId?: string) => void;
	/** Clock seam for tests. */
	now?: () => number;
	/** Test seam for substituting `DiscoveryController`. */
	createController?: PairingControllerFactory;
}

const SELF_PAIR_ERROR = 'Cannot pair this Maestro instance with itself.';

let sharedDeviceCredentials: DeviceCredentials | null = null;

/**
 * Shared main-process `DeviceCredentials` instance used by both Federation pairing
 * and paired transport leases so in-memory credential state never diverges.
 */
export function getFederationDeviceCredentials(userDataDir?: string): DeviceCredentials {
	if (!sharedDeviceCredentials) {
		sharedDeviceCredentials = new DeviceCredentials(userDataDir ?? getAppUserDataDir());
	}
	return sharedDeviceCredentials;
}

/** Test seam for swapping or resetting the shared Federation `DeviceCredentials` instance. */
export function setFederationDeviceCredentialsForTests(
	credentials: DeviceCredentials | null
): void {
	sharedDeviceCredentials = credentials;
}

/** Create the default live `FederationPairingSession` wired to the shared stores. */
export function createDefaultFederationPairingSession(
	safeSend?: SafeSendFn
): FederationPairingSession {
	return new FederationPairingSession({
		pairedStationsStore: getPairedStationsStore(),
		stationsStore: getFederationStationsStore(),
		credentials: getFederationDeviceCredentials(),
		safeSend,
		reconcilePeerMirror: (stationId) =>
			stationId
				? getPeerMirrorService()?.reconnectPairedStation(stationId)
				: getPeerMirrorService()?.reconcile(),
	});
}

function mapTransportKind(transport: LiteProfile['transport']): PairedStationTransportKind {
	if (transport === 'tailscale') return 'tailscale';
	if (transport === 'lan') return 'lan';
	if (transport === 'https') return 'cloudflare';
	throw new Error(`Unsupported paired station transport: ${transport}`);
}

export class FederationPairingSession {
	private readonly deps: FederationPairingSessionDeps;
	private readonly controller: PairingControllerLike;
	private readonly now: () => number;
	private pendingCompletion: Promise<void> | null = null;
	private completionError: string | undefined;
	private attemptId = 0;
	private requestedDisplayName: string | undefined;

	constructor(deps: FederationPairingSessionDeps) {
		this.deps = deps;
		this.now = deps.now ?? (() => Date.now());
		const factory: PairingControllerFactory =
			deps.createController ??
			((changed, profiles, connect, revoked, credentials, purpose, selfInstanceId) =>
				new DiscoveryController(
					changed,
					profiles,
					connect,
					revoked,
					credentials,
					purpose,
					selfInstanceId
				));

		this.controller = factory(
			() => this.emitState(),
			() => this.savedProfiles(),
			(connection) => this.handleDiscoveredConnection(connection),
			() => {
				// Revocation during cancel/re-request does not mutate stored stations.
			},
			deps.credentials,
			'federation',
			deps.selfInstanceId
		);
	}

	private savedProfiles(): LiteProfile[] {
		return this.deps.pairedStationsStore.list().map((station) => ({
			id: station.stationId,
			name: station.displayName,
			transport: station.transport.kind === 'cloudflare' ? 'https' : station.transport.kind,
			url: station.transport.origin,
			instanceId: station.instanceId,
		}));
	}

	private emitState(): void {
		this.deps.safeSend?.(FEDERATION_PAIR_STATE_CHANNEL, this.status());
	}

	private handleDiscoveredConnection(connection: DiscoveredConnection): void {
		const selfId = this.deps.selfInstanceId?.();
		const instanceId = connection.profile.instanceId?.trim();
		if (!instanceId) {
			throw new Error('Paired host did not provide an instance identifier.');
		}
		if (selfId && instanceId === selfId) {
			throw new Error(SELF_PAIR_ERROR);
		}
		this.completionError = undefined;
		const attempt = this.attemptId;
		const requestedName = this.requestedDisplayName;
		const task = this.completeConnection(connection, requestedName).then(
			() => {
				if (this.pendingCompletion !== task || this.attemptId !== attempt) return;
				this.pendingCompletion = null;
				this.requestedDisplayName = undefined;
				this.emitState();
			},
			(error) => {
				if (this.pendingCompletion !== task || this.attemptId !== attempt) return;
				this.pendingCompletion = null;
				this.requestedDisplayName = undefined;
				this.completionError = error instanceof Error ? error.message : String(error);
				// Clear the controller's delivered flag so a subsequent stop/import cannot revert
				// status() back to "connected" for a station that failed to persist.
				void this.controller.control('pair-cancel', undefined).catch(() => undefined);
				this.emitState();
			}
		);
		this.pendingCompletion = task;
	}

	/**
	 * Persist a completed paired connection into `PairedStationsStore`, link it in
	 * `FederationStationsStore`, broadcast `federation:stationsChanged`, and reconcile
	 * the running `PeerMirrorService`.
	 */
	async completeConnection(
		connection: DiscoveredConnection,
		requestedDisplayName?: string
	): Promise<PairedStationConfig> {
		const selfId = this.deps.selfInstanceId?.();
		const instanceId = connection.profile.instanceId?.trim();
		if (!instanceId) {
			throw new Error('Paired host did not provide an instance identifier.');
		}
		if (selfId && instanceId === selfId) {
			throw new Error(SELF_PAIR_ERROR);
		}

		const kind = mapTransportKind(connection.profile.transport);
		const origin = new URL(connection.profile.url).origin;
		const existing = this.deps.pairedStationsStore.findByInstanceId(instanceId);
		const stationId = existing?.stationId ?? createPairedStationId();
		const displayName =
			requestedDisplayName?.trim() ||
			connection.profile.name.trim() ||
			existing?.displayName ||
			instanceId;
		const tailscaleNodeId =
			kind === 'tailscale'
				? connection.peerId?.trim() || existing?.transport.tailscaleNodeId
				: undefined;

		const isNewStation = !existing;
		const station: PairedStationConfig = {
			stationId,
			displayName,
			instanceId,
			transport: {
				kind,
				origin,
				...(tailscaleNodeId ? { tailscaleNodeId } : {}),
			},
			// Stage brand-new stations disabled until their Left Bar link is persisted so the
			// mirror does not start connecting if link() fails.
			enabled: isNewStation ? false : existing.enabled,
			createdAt: existing?.createdAt ?? this.now(),
		};

		let saved = await this.deps.pairedStationsStore.upsert(station);
		const rollbackNewStation = async (unlinkFirst: boolean): Promise<void> => {
			if (!isNewStation) return;
			if (unlinkFirst) {
				await this.deps.stationsStore.unlink(saved.stationId).catch(() => undefined);
			}
			await this.deps.pairedStationsStore.remove(saved.stationId).catch(() => undefined);
		};
		try {
			await this.deps.stationsStore.link({
				remoteId: saved.stationId,
				name: saved.displayName,
			});
		} catch (error) {
			await rollbackNewStation(false);
			throw error;
		}
		if (!saved.enabled) {
			try {
				const activated = await this.deps.pairedStationsStore.setEnabled(saved.stationId, true);
				if (!activated) {
					await rollbackNewStation(true);
					throw new Error('Paired station was removed before pairing completed.');
				}
				saved = activated;
			} catch (error) {
				await rollbackNewStation(true);
				throw error;
			}
		}
		const links = await this.deps.stationsStore.list();
		this.deps.safeSend?.(FEDERATION_STATIONS_CHANGED_CHANNEL, links);
		if (this.deps.reconcilePeerMirror) {
			this.deps.reconcilePeerMirror(saved.stationId);
		} else {
			getPeerMirrorService()?.reconnectPairedStation(saved.stationId);
		}
		return saved;
	}

	/** Current discovery + pairing snapshot. */
	status(): DiscoveryPairingState {
		const base = this.controller.snapshot();
		if (this.completionError) {
			return {
				discovery: base.discovery,
				pairing: { phase: 'cancelled', error: this.completionError },
			};
		}
		if (
			base.pairing.phase === 'paired' ||
			(this.pendingCompletion && base.pairing.phase === 'connected')
		) {
			return {
				discovery: base.discovery,
				pairing: { ...base.pairing, phase: 'finishing' },
			};
		}
		return base;
	}

	async start(config: FederationPairStartConfig = {}): Promise<DiscoveryPairingState> {
		this.completionError = undefined;
		const currentPhase = this.controller.snapshot().pairing.phase;
		if (!this.pendingCompletion && currentPhase === 'connected') {
			await this.controller.control('pair-cancel', undefined);
		}
		await this.controller.control('discovery-start', {
			...(config.tailscale !== undefined ? { tailscale: Boolean(config.tailscale) } : {}),
			...(config.lan !== undefined ? { lan: Boolean(config.lan) } : {}),
		});
		return this.status();
	}

	async stop(): Promise<void> {
		await this.controller.control('discovery-stop', undefined);
	}

	async importInvitation(invitation: string): Promise<DiscoveryPairingState> {
		await this.controller.control('discovery-import', invitation);
		return this.status();
	}

	async request(payload: FederationPairRequestPayload): Promise<DiscoveryPairingState> {
		const trimmedName = payload.name.trim();
		const prevAttemptId = this.attemptId;
		const prevPendingCompletion = this.pendingCompletion;
		const prevRequestedDisplayName = this.requestedDisplayName;
		const prevCompletionError = this.completionError;
		const nextAttemptId = prevAttemptId + 1;
		this.attemptId = nextAttemptId;
		this.pendingCompletion = null;
		this.requestedDisplayName = trimmedName || undefined;
		this.completionError = undefined;
		try {
			// Interactive Federation pairing always skips reusing a saved credential so revoked grants
			// trigger a fresh PIN exchange without erasing the existing grant before replacement succeeds.
			await this.controller.control('pair-request', {
				...payload,
				...(!payload.silent ? { skipSavedCredential: true } : {}),
			});
		} catch (error) {
			if (this.attemptId === nextAttemptId && this.pendingCompletion === null) {
				this.attemptId = prevAttemptId;
				this.pendingCompletion = prevPendingCompletion;
				this.requestedDisplayName = prevRequestedDisplayName;
				this.completionError = prevCompletionError;
			}
			throw error;
		}
		if (this.pendingCompletion) {
			await this.pendingCompletion;
		}
		return this.status();
	}

	async submit(pin: string): Promise<DiscoveryPairingState> {
		await this.controller.control('pair-submit', pin);
		if (this.pendingCompletion) {
			await this.pendingCompletion;
		}
		return this.status();
	}

	async cancel(): Promise<DiscoveryPairingState> {
		this.attemptId++;
		this.pendingCompletion = null;
		this.requestedDisplayName = undefined;
		this.completionError = undefined;
		await this.controller.control('pair-cancel', undefined);
		return this.status();
	}

	/** Wait for any in-flight completion persistence (useful in tests and shutdown). */
	async flushPending(): Promise<void> {
		if (this.pendingCompletion) {
			await this.pendingCompletion;
		}
	}

	close(): void {
		this.controller.close();
	}
}
