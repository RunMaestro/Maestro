/**
 * quitWhenIdleStore.ts
 *
 * Tracks whether the user armed "Quit when idle" from the quit-confirmation
 * modal. When armed, the app stays open but a watcher (useQuitWhenIdle) polls
 * for active operations and quits automatically once everything goes idle.
 *
 * "Quit after active agents finish" is the same deferred quit with the execution
 * queues held (`queueHeld`): running turns end, nothing queued starts, and the
 * saved queues run on the next launch. Each window drains the queues of its own
 * agents, so main relays the hold to all of them (`app:setQuitQueueHold`).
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
	/**
	 * True while no queued message may start on its own, because the app quits once
	 * the running turns end. Set in every window, and separate from `armed`: it
	 * stays on while the quit saves, so a queue cannot start a turn the quit cuts.
	 */
	queueHeld: boolean;
	/** Arm the deferred quit - the watcher will quit once nothing is running. */
	arm: (options?: { resumeAutoRuns?: boolean; holdQueue?: boolean }) => void;
	/**
	 * Cancel the deferred quit - the app keeps running normally. When another window
	 * armed it, this only asks: that window alone knows whether the quit already saves,
	 * and the queues here stay held until its release arrives.
	 */
	cancel: () => void;
	/** Mark whether an idle quit is currently executing `quitApp()`. */
	setQuitting: (quitting: boolean) => void;
	/** The idle check passed: stop waiting and start the quit, with any queue hold kept. */
	beginQuit: () => void;
	/**
	 * Main relayed the hold. In the window that armed the quit, a release is another
	 * window's request to cancel: refused once the quit saves, else shared with all.
	 */
	applyQueueHold: (held: boolean) => void;
}

/** Set the hold here and in every other window. */
function shareQueueHold(held: boolean): void {
	window.maestro?.app?.setQuitQueueHold?.(held);
}

export const useQuitWhenIdleStore = create<QuitWhenIdleState>((set, get) => ({
	armed: false,
	quitting: false,
	resumeAutoRuns: false,
	queueHeld: false,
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
		const holdQueue = options?.holdQueue ?? false;
		const holdChanged = get().queueHeld !== holdQueue;
		set({
			armed: true,
			resumeAutoRuns: options?.resumeAutoRuns ?? false,
			queueHeld: holdQueue,
		});
		if (holdChanged) shareQueueHold(holdQueue);
		if (replacedRestart) {
			notifyToast({
				type: 'info',
				title: 'Restart When Idle Replaced',
				message: 'Pending restart was replaced by Quit When Idle.',
				dismissible: true,
			});
		}
	},
	cancel: () => {
		const { armed, quitting, queueHeld } = get();
		if (queueHeld && !armed && !quitting) {
			shareQueueHold(false);
			return;
		}
		set({ armed: false, resumeAutoRuns: false, queueHeld: false });
		if (queueHeld) shareQueueHold(false);
	},
	setQuitting: (quitting) => set({ quitting }),
	beginQuit: () => set({ quitting: true, armed: false, resumeAutoRuns: false }),
	applyQueueHold: (held) => {
		if (held) {
			set({ queueHeld: true });
			return;
		}
		const { armed, quitting, queueHeld } = get();
		if (quitting || !queueHeld) return;
		if (armed) get().cancel();
		else set({ queueHeld: false });
	},
}));

/**
 * Whether a deferred quit holds every execution queue. Every path that starts a
 * queued item on its own checks it; Force Send and the like stay the user's call.
 * Passes as the `isHeld` predicate of the queue walkers in `executionQueue.ts`.
 */
export function isQueueHeldForQuit(): boolean {
	return useQuitWhenIdleStore.getState().queueHeld;
}
