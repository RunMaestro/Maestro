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
import {
	getFederationStationsStore,
	type FederationStationsStore,
	type LinkedStationRecord,
} from './stations-store';

/** Desktop-only push channel for Federation pairing/discovery state snapshots. */
export const FEDERATION_PAIR_STATE_CHANNEL = 'federation:pairState';

/** Broadcast channel for linked Federation stations changes. */
export const FEDERATION_STATIONS_CHANGED_CHANNEL = 'federation:stationsChanged';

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
	/** Trigger peer mirror reconciliation after a station is paired. */
	reconcilePeerMirror?: () => void;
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

export type SharedFederationPairingSessionFactory = () =>
	| FederationPairingSession
	| Promise<FederationPairingSession>;

let sharedPairingSession: FederationPairingSession | null = null;
let sharedPairingSessionPromise: Promise<FederationPairingSession> | null = null;
let sharedPairingSessionFactory: SharedFederationPairingSessionFactory | null = null;
let sharedSafeSend: SafeSendFn | null = null;

/** Register the desktop all-windows push helper so CLI mutations can broadcast station changes. */
export function setSharedFederationSafeSend(safeSend: SafeSendFn | null): void {
	sharedSafeSend = safeSend;
}

/** Broadcast linked station updates to desktop windows when a push helper is wired. */
export function broadcastFederationStationsChanged(links: LinkedStationRecord[]): void {
	sharedSafeSend?.(FEDERATION_STATIONS_CHANGED_CHANNEL, links);
}

/** Return the active shared `FederationPairingSession` if one has already been created. */
export function getSharedFederationPairingSession(): FederationPairingSession | null {
	return sharedPairingSession;
}

/**
 * Set or clear the shared `FederationPairingSession` singleton (used by IPC registration and tests).
 * Clears any pending creation promise so subsequent calls observe the new value immediately.
 */
export function setSharedFederationPairingSession(session: FederationPairingSession | null): void {
	sharedPairingSession = session;
	sharedPairingSessionPromise = null;
}

/**
 * Register the lazy factory used by `ensureSharedFederationPairingSession()` so both desktop UI
 * IPC handlers and CLI WebSocket commands drive the exact same session instance.
 */
export function setSharedFederationPairingSessionFactory(
	factory: SharedFederationPairingSessionFactory | null
): void {
	sharedPairingSessionFactory = factory;
	sharedPairingSessionPromise = null;
}

/**
 * Return the process-wide `FederationPairingSession`, creating it lazily on first use.
 * Concurrent callers share the same in-flight creation promise.
 */
export async function ensureSharedFederationPairingSession(): Promise<FederationPairingSession> {
	if (sharedPairingSession) return sharedPairingSession;
	if (!sharedPairingSessionPromise) {
		const create = async (): Promise<FederationPairingSession> => {
			const session = sharedPairingSessionFactory
				? await sharedPairingSessionFactory()
				: new FederationPairingSession({
						pairedStationsStore: getPairedStationsStore(),
						stationsStore: getFederationStationsStore(),
						credentials: getFederationDeviceCredentials(),
						safeSend: sharedSafeSend ?? undefined,
						reconcilePeerMirror: () => getPeerMirrorService()?.reconcile(),
					});
			sharedPairingSession = session;
			return session;
		};
		sharedPairingSessionPromise = create().catch((error) => {
			sharedPairingSessionPromise = null;
			throw error;
		});
	}
	return sharedPairingSessionPromise;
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
		const task = this.completeConnection(connection)
			.then(() => {
				this.emitState();
			})
			.catch((error) => {
				this.completionError = error instanceof Error ? error.message : String(error);
				this.emitState();
			})
			.finally(() => {
				if (this.pendingCompletion === task) {
					this.pendingCompletion = null;
				}
			});
		this.pendingCompletion = task;
	}

	/**
	 * Persist a completed paired connection into `PairedStationsStore`, link it in
	 * `FederationStationsStore`, broadcast `federation:stationsChanged`, and reconcile
	 * the running `PeerMirrorService`.
	 */
	async completeConnection(connection: DiscoveredConnection): Promise<PairedStationConfig> {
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
		const displayName = connection.profile.name.trim() || existing?.displayName || instanceId;
		const tailscaleNodeId =
			kind === 'tailscale'
				? connection.peerId?.trim() || existing?.transport.tailscaleNodeId
				: undefined;

		const station: PairedStationConfig = {
			stationId,
			displayName,
			instanceId,
			transport: {
				kind,
				origin,
				...(tailscaleNodeId ? { tailscaleNodeId } : {}),
			},
			enabled: true,
			createdAt: existing?.createdAt ?? this.now(),
		};

		const saved = await this.deps.pairedStationsStore.upsert(station);
		await this.deps.stationsStore.link({
			remoteId: saved.stationId,
			name: saved.displayName,
		});
		const links = await this.deps.stationsStore.list();
		this.deps.safeSend?.(FEDERATION_STATIONS_CHANGED_CHANNEL, links);
		if (this.deps.reconcilePeerMirror) {
			this.deps.reconcilePeerMirror();
		} else {
			getPeerMirrorService()?.reconcile();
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
		return base;
	}

	async start(config: FederationPairStartConfig = {}): Promise<DiscoveryPairingState> {
		this.completionError = undefined;
		await this.controller.control('discovery-start', {
			...(config.tailscale !== undefined ? { tailscale: Boolean(config.tailscale) } : {}),
			...(config.lan !== undefined ? { lan: Boolean(config.lan) } : {}),
		});
		return this.status();
	}

	async stop(): Promise<void> {
		this.completionError = undefined;
		await this.controller.control('discovery-stop', undefined);
	}

	async importInvitation(invitation: string): Promise<DiscoveryPairingState> {
		this.completionError = undefined;
		await this.controller.control('discovery-import', invitation);
		return this.status();
	}

	async request(payload: FederationPairRequestPayload): Promise<DiscoveryPairingState> {
		this.completionError = undefined;
		await this.controller.control('pair-request', payload);
		if (this.pendingCompletion) {
			await this.pendingCompletion;
		}
		return this.status();
	}

	async submit(pin: string): Promise<DiscoveryPairingState> {
		this.completionError = undefined;
		await this.controller.control('pair-submit', pin);
		if (this.pendingCompletion) {
			await this.pendingCompletion;
		}
		return this.status();
	}

	async cancel(): Promise<DiscoveryPairingState> {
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
