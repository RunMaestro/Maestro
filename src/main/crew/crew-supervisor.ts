/**
 * Phase 2D: First-Party Plugin Supervisor Hooks for Maestro Crew (`com.maestro.crew`).
 *
 * 100% Electron-free (`FirstPartySupervisorHooks` imported cleanly from
 * `src/main/plugins/first-party-bridge.ts`).
 *
 * Lifecycle Guarantees (board.md Post #11 Floor #5, Post #18 & Post #19):
 * - `reconcile()`: starts the Crew observer and triggers ONLY the fast, read-only
 *   `checkReadiness()` probe (NEVER silently downloads repos or mutates harness configs).
 *   If a prior active setup install is still stopping, waits for child cleanup before starting.
 * - `stopAll()`: synchronously closes EVERY watcher, debounce/coalescing timer,
 *   read-only SQLite handle, live tap, and local cache handle (`0` leaked handles when idle).
 *   When a setup install child is active, requests cancellation via `AbortController` and
 *   transitions the lifecycle to `'stopping'` until child cleanup finishes (`waitForStop()`),
 *   preventing a new install from starting until cleanup completes.
 */

import type { FirstPartySupervisorHooks } from '../plugins/first-party-bridge';

/** Narrow lifecycle slice of `CrewService` required by the first-party bridge. */
export interface CrewServiceLifecycle {
	isStarted(): boolean;
	getLifecycleState?(): 'stopped' | 'running' | 'stopping';
	waitForStop?(): Promise<void>;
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
	let generation = 0;

	return {
		reconcile: () => {
			const service = getService();
			if (!service || service.isStarted()) return;
			const startGen = ++generation;
			const runStart = (): void => {
				if (generation !== startGen || service.isStarted()) return;
				void service.start().catch((err) => {
					options.onError?.('reconcile', err);
				});
			};
			if (
				service.getLifecycleState?.() === 'stopping' &&
				typeof service.waitForStop === 'function'
			) {
				void service
					.waitForStop()
					.then(() => {
						runStart();
					})
					.catch((err) => {
						options.onError?.('reconcile', err);
					});
				return;
			}
			runStart();
		},
		stopAll: () => {
			generation += 1;
			const service = getService();
			if (!service) return;
			try {
				service.stopAll();
				if (
					service.getLifecycleState?.() === 'stopping' &&
					typeof service.waitForStop === 'function'
				) {
					void service.waitForStop().catch((err) => {
						options.onError?.('stopAll', err);
					});
				}
			} catch (err) {
				options.onError?.('stopAll', err);
			}
		},
	};
}
