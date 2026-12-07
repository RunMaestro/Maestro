/**
 * Phase 2D: First-Party Plugin Supervisor Hooks for Maestro Crew (`com.maestro.crew`).
 *
 * 100% Electron-free (`FirstPartySupervisorHooks` imported cleanly from
 * `src/main/plugins/first-party-bridge.ts`).
 *
 * Lifecycle Guarantees (board.md Post #11 Floor #5, Post #18 & Post #19):
 * - `reconcile()`: starts the Crew observer and triggers ONLY the fast, read-only
 *   `checkReadiness()` probe (NEVER silently downloads repos or mutates harness configs).
 * - `stopAll()`: synchronously closes EVERY watcher, debounce/coalescing timer,
 *   read-only SQLite handle, in-flight setup install (`AbortController`), live tap,
 *   and local cache handle (`0` leaked handles on disable/revoke/quit).
 */

import type { FirstPartySupervisorHooks } from '../plugins/first-party-bridge';

/** Narrow lifecycle slice of `CrewService` required by the first-party bridge. */
export interface CrewServiceLifecycle {
	isStarted(): boolean;
	start(): Promise<unknown>;
	stopAll(): void;
}

export interface CrewSupervisorHooksOptions {
	/** Optional error handler for async read-only probe failures during `reconcile()`. */
	onError?: (operation: 'reconcile' | 'stopAll', err: unknown) => void;
}

/**
 * Create `FirstPartySupervisorHooks` binding `CREW_FIRST_PARTY_PLUGIN` (`com.maestro.crew`)
 * into `FirstPartyPluginBridge` and `createEncoreFeatureLifecycle`.
 */
export function createCrewSupervisorHooks(
	getService: () => CrewServiceLifecycle | null,
	options: CrewSupervisorHooksOptions = {}
): FirstPartySupervisorHooks {
	return {
		reconcile: () => {
			const service = getService();
			if (!service || service.isStarted()) return;
			void service.start().catch((err) => {
				options.onError?.('reconcile', err);
			});
		},
		stopAll: () => {
			const service = getService();
			if (!service) return;
			try {
				service.stopAll();
			} catch (err) {
				options.onError?.('stopAll', err);
			}
		},
	};
}
