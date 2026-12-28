/**
 * What the token-usage accessor tells the rest of the main process, without the
 * rest importing it: the conversations each collection counted, how the count of
 * the agents on other computers stands, and a way to ask for a fresh collection.
 *
 * The lifetime usage service (`../lifetime-usage/`) listens here, so lifetime
 * totals hold every conversation a dashboard range ever showed. It cannot import
 * the accessor directly: the accessor pulls in the stats database, the
 * Federation peer mirror and the storage registry, and the service runs inside
 * the agent sessions IPC module too.
 */

import type { SessionTokenBreakdown } from '../../../shared/tokenUsage';

/** Where a collection counted its conversations. */
export type TokenUsageOrigin = 'local' | 'remote';

/** One agent whose conversations are on another computer, as the counts name it. */
export interface RemoteCountAgent {
	name: string;
	provider: string;
	remoteId: string;
	projectPath: string;
}

/** How the count of the agents on other computers stands after the last read. */
export interface RemoteCountStatus {
	/** Agents the last refresh could not count (their computer did not answer). */
	notCounted: RemoteCountAgent[];
	/** Agents no refresh has asked about yet. */
	pending: RemoteCountAgent[];
	/** A refresh is still reading. */
	refreshing: boolean;
}

type ObservationListener = (
	breakdowns: readonly SessionTokenBreakdown[],
	origin: TokenUsageOrigin,
	/** The SSH remote of each remote breakdown, by its index. */
	remoteIds?: readonly string[]
) => void;

const listeners = new Set<ObservationListener>();
let remoteStatus: RemoteCountStatus = { notCounted: [], pending: [], refreshing: false };
let refresher: ((waitForRemote: boolean) => Promise<unknown>) | null = null;

/** Listen for the conversations each collection counts. Returns the unsubscribe. */
export function onTokenUsageObserved(listener: ObservationListener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Called by the accessor after a collection. A listener that throws never fails the read. */
export function emitTokenUsageObserved(
	breakdowns: readonly SessionTokenBreakdown[],
	origin: TokenUsageOrigin,
	remoteIds?: readonly string[]
): void {
	for (const listener of listeners) {
		try {
			listener(breakdowns, origin, remoteIds);
		} catch {
			// The listener owns its own reporting; the dashboard read goes on.
		}
	}
}

/** Called by the accessor whenever its view of the remote count changes. */
export function setRemoteCountStatus(status: RemoteCountStatus): void {
	remoteStatus = status;
}

/** The last remote count status the accessor reported. */
export function getRemoteCountStatus(): RemoteCountStatus {
	return remoteStatus;
}

/**
 * Called once by the accessor: how to refresh the count of the agents on other
 * computers (waiting for it, or in the background).
 */
export function registerTokenUsageRefresher(
	refresh: (waitForRemote: boolean) => Promise<unknown>
): void {
	refresher = refresh;
}

/**
 * Refresh the count of the agents on other computers, so what it counts reaches
 * the listeners. `waitForRemote` resolves once their computers answered (or
 * timed out); otherwise it resolves at once and the count lands later. A no-op
 * before the accessor is loaded. Never rejects.
 */
export async function requestTokenUsageRefresh(waitForRemote = false): Promise<void> {
	if (!refresher) return;
	await refresher(waitForRemote).catch(() => undefined);
}
