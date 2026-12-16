/**
 * restartPendingStore - tracks a deferred "restart when idle" request.
 *
 * `mode` tells `useRestartWhenIdle` what to do once the policy in
 * `src/shared/autoUpdatePolicy.ts` allows a restart:
 * - `'update'`: install the downloaded update (`window.maestro.updates.install()`).
 * - `'relaunch'`: relaunch into the build currently on disk (`window.maestro.app.relaunch()`).
 *
 * `downloadKind` distinguishes a forward `'update'` from a `'rollback'` so
 * rollbacks never save-and-stop Auto Runs that an older build may not resume.
 *
 * `committed` becomes true at the point of no return (immediately before
 * `updates.install()` or `app.relaunch()`), after which Cancel is disabled.
 */

import { create } from 'zustand';
import type { UpdateDownloadKind } from '../../shared/updateRollback';
import { notifyToast } from './notificationStore';
import { useQuitWhenIdleStore } from './quitWhenIdleStore';

export type RestartPendingMode = 'update' | 'relaunch';
export type DownloadKind = UpdateDownloadKind;

interface RestartPendingState {
	/** Active deferred restart mode, or null when nothing is pending. */
	mode: RestartPendingMode | null;
	/** Whether an `'update'` restart is for a forward update or a rollback. */
	downloadKind: DownloadKind | null;
	/** True once the restart has passed the point of no return. */
	committed: boolean;
	/** Monotonic counter bumped on every arm/cancel/clear to reject stale async callbacks. */
	requestId: number;
	/** Arm a deferred restart with the given action. */
	requestRestart: (
		mode: RestartPendingMode,
		options?: { downloadKind?: DownloadKind | null }
	) => void;
	/** Mark the active restart as committed (point of no return). */
	markCommitted: () => void;
	/** Re-enable Cancel if main declined commit as busy and the watcher returns to waiting. */
	clearCommitted: () => void;
	/** Cancel any pending restart unless already past the point of no return. */
	cancel: () => void;
	/** Unconditionally clear pending state after execution finishes or fails. */
	clear: () => void;
}

export const useRestartPendingStore = create<RestartPendingState>((set) => ({
	mode: null,
	downloadKind: null,
	committed: false,
	requestId: 0,
	requestRestart: (mode, options) => {
		if (useQuitWhenIdleStore.getState().quitting) {
			notifyToast({
				type: 'error',
				title: 'Quit Already In Progress',
				message: 'Maestro is already quitting; Restart When Idle cannot replace it.',
				dismissible: true,
			});
			return;
		}
		let replacedQuit = false;
		set((s) => {
			if (s.committed) return s;
			if (useQuitWhenIdleStore.getState().armed) {
				useQuitWhenIdleStore.getState().cancel();
				replacedQuit = true;
			}
			return {
				mode,
				downloadKind: mode === 'update' ? (options?.downloadKind ?? 'update') : null,
				committed: false,
				requestId: s.requestId + 1,
			};
		});
		if (replacedQuit) {
			notifyToast({
				type: 'info',
				title: 'Quit When Idle Replaced',
				message: 'Pending quit was replaced by Restart When Idle.',
				dismissible: true,
			});
		}
	},
	markCommitted: () => set({ committed: true }),
	clearCommitted: () => set({ committed: false }),
	cancel: () =>
		set((s) =>
			s.committed
				? s
				: { mode: null, downloadKind: null, committed: false, requestId: s.requestId + 1 }
		),
	clear: () =>
		set((s) => ({
			mode: null,
			downloadKind: null,
			committed: false,
			requestId: s.requestId + 1,
		})),
}));
