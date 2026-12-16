/**
 * quitWhenIdleStore.ts
 *
 * Tracks whether the user armed "Quit when idle" from the quit-confirmation
 * modal. When armed, the app stays open but a watcher (useQuitWhenIdle) polls
 * for active operations and quits automatically once everything goes idle.
 */

import { create } from 'zustand';
import { notifyToast } from './notificationStore';
import { useRestartPendingStore } from './restartPendingStore';

interface QuitWhenIdleState {
	/** True while the app is waiting for operations to finish before quitting. */
	armed: boolean;
	/**
	 * True while an idle quit has passed the idle check and is awaiting `quitApp()`
	 * (saving Auto Runs / flushing sessions). Restart requests are refused during
	 * this window so they cannot race a quit already in progress.
	 */
	quitting: boolean;
	/**
	 * True when the user chose to resume Auto Runs on the next launch. Then a
	 * resumable Auto Run does not hold the quit up: the watcher waits only for
	 * the other work, saves the runs, and quits. False waits for every Auto Run
	 * to finish.
	 */
	resumeAutoRuns: boolean;
	/** Arm the deferred quit - the watcher will quit once nothing is running. */
	arm: (options?: { resumeAutoRuns?: boolean }) => void;
	/** Cancel the deferred quit - the app keeps running normally. */
	cancel: () => void;
	/** Mark whether an idle quit is currently executing `quitApp()`. */
	setQuitting: (quitting: boolean) => void;
}

export const useQuitWhenIdleStore = create<QuitWhenIdleState>((set) => ({
	armed: false,
	quitting: false,
	resumeAutoRuns: false,
	arm: (options) => {
		const restartState = useRestartPendingStore.getState();
		if (restartState.committed) {
			notifyToast({
				type: 'error',
				title: 'Restart Already In Progress',
				message: 'Maestro is already restarting; Quit When Idle cannot replace it.',
				dismissible: true,
			});
			return;
		}
		const replacedRestart = restartState.mode !== null;
		if (replacedRestart) {
			restartState.cancel();
		}
		set({ armed: true, resumeAutoRuns: options?.resumeAutoRuns ?? false });
		if (replacedRestart) {
			notifyToast({
				type: 'info',
				title: 'Restart When Idle Replaced',
				message: 'Pending restart was replaced by Quit When Idle.',
				dismissible: true,
			});
		}
	},
	cancel: () => set({ armed: false, resumeAutoRuns: false }),
	setQuitting: (quitting) => set({ quitting }),
}));
