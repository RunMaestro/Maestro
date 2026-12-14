/**
 * Lightweight state holders shared between `federation/index.ts` and
 * `ipc/handlers/federation.ts` so the IPC handler can manage
 * `AutoFederationCoordinator` synchronously without statically pulling in
 * `PeerMirrorService`, `ws-client`, or `ssh-forward` at cold boot.
 */

import type { MirrorPush } from '../../shared/maestro-lib/client/peer-mirror';
import {
	emptyAutoFederationSnapshot,
	type AutoFederationSnapshot,
} from '../../shared/federationAuto';
import type { AutoFederationCoordinator } from './auto-federation';
import type { PeerMirrorService } from './peer-mirror-service';

/** Pushes the automatic Federation snapshot to every window. */
export const FEDERATION_AUTO_CHANNEL = 'federation:auto';

let peerMirrorService: PeerMirrorService | null = null;
let autoFederation: AutoFederationCoordinator | null = null;
const pushListeners = new Set<(payload: MirrorPush) => void>();

/** The running peer mirror service, or null before boot started it and after quit stopped it. */
export function getPeerMirrorService(): PeerMirrorService | null {
	return peerMirrorService;
}

export function setPeerMirrorService(next: PeerMirrorService | null): void {
	peerMirrorService = next;
}

/** Follow every change the mirror pushes to the windows (the auto-federation coordinator does). */
export function onMirrorPush(listener: (payload: MirrorPush) => void): () => void {
	pushListeners.add(listener);
	return () => pushListeners.delete(listener);
}

/** Notify all registered mirror push listeners. */
export function emitMirrorPush(payload: MirrorPush): void {
	for (const listener of pushListeners) listener(payload);
}

/** The automatic Federation coordinator, once the IPC handlers built it. */
export function getAutoFederation(): AutoFederationCoordinator | null {
	return autoFederation;
}

export function setAutoFederation(next: AutoFederationCoordinator | null): void {
	autoFederation = next;
}

/**
 * What automatic Federation reports: the coordinator's snapshot, or, while it does not run (hosted
 * agents off), the idle one: nothing seen and no automatic moves in effect. The IPC and the CLI
 * bridge both answer this.
 */
export function autoFederationSnapshot(): AutoFederationSnapshot {
	return autoFederation?.snapshot() ?? emptyAutoFederationSnapshot(false);
}

/** Run Now: a pass while the coordinator runs; while it does not, the idle snapshot (nothing dials). */
export function runAutoFederationNow(): Promise<AutoFederationSnapshot> {
	return autoFederation
		? autoFederation.runNow()
		: Promise.resolve(emptyAutoFederationSnapshot(false));
}
