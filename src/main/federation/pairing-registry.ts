/**
 * Lightweight shared registry for the process-wide Federation pairing session and
 * desktop station broadcast helper. Kept free of Electron `safeStorage` imports so
 * importing IPC/WebSocket modules never eagerly loads `DeviceCredentials`.
 */

import type { SafeSendFn } from '../utils/safe-send';
import type { DeviceCredentials } from '../lite/device-credentials';
import type { PairedStationsStore } from './paired-stations-store';
import type { FederationPairingSession } from './pairing-session';
import type { FederationStationsStore, LinkedStationRecord } from './stations-store';

/** Broadcast channel for linked Federation stations changes. */
export const FEDERATION_STATIONS_CHANGED_CHANNEL = 'federation:stationsChanged';

export type SharedFederationPairingSessionFactory = () =>
	| FederationPairingSession
	| Promise<FederationPairingSession>;

let sharedPairingSession: FederationPairingSession | null = null;
let sharedPairingSessionPromise: Promise<FederationPairingSession> | null = null;
const pendingCredentialCleanup = new Map<string, string>();
let sharedPairingSessionFactory: SharedFederationPairingSessionFactory | null = null;
let sharedSafeSend: SafeSendFn | null = null;

/** Register the desktop all-windows push helper so CLI mutations can broadcast station changes. */
export function setSharedFederationSafeSend(safeSend: SafeSendFn | null): void {
	sharedSafeSend = safeSend;
}

/** Read the currently registered push helper. */
export function getSharedFederationSafeSend(): SafeSendFn | null {
	return sharedSafeSend;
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
		const factory = sharedPairingSessionFactory;
		let pending: Promise<FederationPairingSession> | null = null;
		const create = async (): Promise<FederationPairingSession> => {
			const session = factory
				? await factory()
				: (await import('./pairing-session')).createDefaultFederationPairingSession(
						sharedSafeSend ?? undefined
					);
			if (sharedPairingSessionPromise !== pending) {
				session.close();
				return sharedPairingSession ?? (await ensureSharedFederationPairingSession());
			}
			sharedPairingSession = session;
			return session;
		};
		pending = create().catch((error) => {
			if (sharedPairingSessionPromise === pending) {
				sharedPairingSessionPromise = null;
			}
			throw error;
		});
		sharedPairingSessionPromise = pending;
	}
	return sharedPairingSessionPromise;
}

export interface RemovePairedStationDeps {
	pairedStationsStore?: PairedStationsStore;
	stationsStore?: FederationStationsStore;
	deviceCredentials?: DeviceCredentials;
	safeSend?: SafeSendFn;
}

/**
 * Remove a paired Zero-SSH station, unlink it from the Left Bar station list
 * (broadcasting the update to desktop windows), and forget its stored device
 * credential when no other paired station shares the same origin.
 *
 * Shared by desktop IPC (`federation:removePairedStation`) and CLI
 * (`maestro-cli federation unpair`) so both entry points run one implementation.
 */
export async function removePairedStation(
	stationId: string,
	deps: RemovePairedStationDeps = {}
): Promise<boolean> {
	const id = stationId.trim();
	if (!id) {
		throw new Error('Missing station id');
	}
	const { getPairedStationsStore, isPairedStationId } = await import('./paired-stations-store');
	if (!isPairedStationId(id)) {
		return false;
	}
	const pairedStore = deps.pairedStationsStore ?? getPairedStationsStore();
	const existing = pairedStore.get(id);
	const removed = await pairedStore.remove(id);
	if (removed && existing?.transport.origin) {
		pendingCredentialCleanup.set(id, existing.transport.origin);
	}
	const cleanupOrigin = existing?.transport.origin ?? pendingCredentialCleanup.get(id);
	// Always reconcile the Left Bar station link for paired IDs even if the paired record was
	// already deleted in a prior partial failure so retries never leave an orphaned station link.
	const stationsStore =
		deps.stationsStore ?? (await import('./stations-store')).getFederationStationsStore();
	const currentLinks = await stationsStore.list();
	const wasLinked = currentLinks.some((item) => item.remoteId === id && item.linked);
	if (wasLinked) {
		await stationsStore.unlink(id);
		const updatedLinks = await stationsStore.list();
		if (deps.safeSend) {
			deps.safeSend(FEDERATION_STATIONS_CHANGED_CHANNEL, updatedLinks);
		} else {
			broadcastFederationStationsChanged(updatedLinks);
		}
	}
	const hadPendingCleanup = pendingCredentialCleanup.has(id);
	if (cleanupOrigin) {
		const stillUsed = pairedStore.list().some((item) => item.transport.origin === cleanupOrigin);
		if (!stillUsed) {
			const credentials =
				deps.deviceCredentials ??
				(await import('./pairing-session')).getFederationDeviceCredentials();
			await credentials.forget(cleanupOrigin, undefined, 'federation');
		}
		pendingCredentialCleanup.delete(id);
	}
	return removed || wasLinked || hadPendingCleanup;
}
