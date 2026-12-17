/**
 * quitWhenIdleStore.ts
 *
 * Tracks whether the user armed "Quit when idle" from the quit-confirmation
 * modal. When armed, the app stays open but a watcher (useQuitWhenIdle) polls
 * for active operations and quits automatically once everything goes idle.
 */

import { create } from 'zustand';

interface QuitWhenIdleState {
	/** True while the app is waiting for operations to finish before quitting. */
	armed: boolean;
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
}

export const useQuitWhenIdleStore = create<QuitWhenIdleState>((set) => ({
	armed: false,
	resumeAutoRuns: false,
	arm: (options) => set({ armed: true, resumeAutoRuns: options?.resumeAutoRuns ?? false }),
	cancel: () => set({ armed: false, resumeAutoRuns: false }),
}));
