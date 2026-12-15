/**
 * Lightweight shared registry for the process-wide Federation pairing session and
 * desktop station broadcast helper. Kept free of Electron `safeStorage` imports so
 * importing IPC/WebSocket modules never eagerly loads `DeviceCredentials`.
 */

import type { SafeSendFn } from '../utils/safe-send';
import type { FederationPairingSession } from './pairing-session';
import type { LinkedStationRecord } from './stations-store';

/** Broadcast channel for linked Federation stations changes. */
export const FEDERATION_STATIONS_CHANGED_CHANNEL = 'federation:stationsChanged';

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
		const create = async (): Promise<FederationPairingSession> => {
			if (sharedPairingSessionFactory) {
				const session = await sharedPairingSessionFactory();
				sharedPairingSession = session;
				return session;
			}
			const mod = await import('./pairing-session');
			const session = mod.createDefaultFederationPairingSession(sharedSafeSend ?? undefined);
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
