/**
 * restartPendingStore - tracks a deferred "restart when idle" request.
 *
 * `mode` tells `useRestartWhenIdle` what to do once the policy in
 * `src/shared/autoUpdatePolicy.ts` allows a restart:
 * - `'update'`: install the downloaded update (`window.maestro.updates.install()`).
 * - `'relaunch'`: relaunch into the build currently on disk (`window.maestro.app.relaunch()`).
 */

import { create } from 'zustand';

export type RestartPendingMode = 'update' | 'relaunch';

interface RestartPendingState {
	/** Active deferred restart mode, or null when nothing is pending. */
	mode: RestartPendingMode | null;
	/** Arm a deferred restart with the given action. */
	requestRestart: (mode: RestartPendingMode) => void;
	/** Clear any pending restart. */
	cancel: () => void;
}

export const useRestartPendingStore = create<RestartPendingState>((set) => ({
	mode: null,
	requestRestart: (mode) => set({ mode }),
	cancel: () => set({ mode: null }),
}));
