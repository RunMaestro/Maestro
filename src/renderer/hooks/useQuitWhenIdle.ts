/**
 * useQuitWhenIdle.ts
 *
 * Watcher for the "Quit when idle" feature. When the user arms a deferred quit
 * (via the quit-confirmation modal), this hook polls every active-operation
 * source and quits the app the moment everything goes idle. When the user also
 * chose to resume Auto Runs, those runs are left out of "idle": the watcher
 * waits for the other work, saves the runs, and quits.
 *
 * With "Quit after active agents finish" the execution queues are held in every
 * window (`queueHeld`), so only the turns already running hold the quit up.
 *
 * Mounted once per window, near the top of the app. Only follows the queue hold
 * until armed.
 */

import { useEffect } from 'react';
import { useQuitWhenIdleStore, isQueueHeldForQuit } from '../stores/quitWhenIdleStore';
import { useSessionStore } from '../stores/sessionStore';
import { useIsLifecycleOwner } from '../contexts/WindowContext';
import { useBatchStore } from '../stores/batchStore';
import { collectActiveOperations } from '../utils/collectActiveOperations';
import { selectResumableAutoRunIds } from '../services/autoRunRestartResume';
import { quitApp } from '../services/appQuit';

/** How often to re-check for idle while a quit is armed. */
const IDLE_POLL_INTERVAL_MS = 2000;

/**
 * Whether an agent still waits on another agent's answer to its last turn. The asking agent reads
 * idle then, so with the queues held nothing else would keep the quit from cutting that answer.
 */
function isAwaitingConsult(): boolean {
	return useSessionStore
		.getState()
		.sessions.some((s) => s.executionQueue?.some((item) => item.awaitingConsult));
}

export function useQuitWhenIdle(): void {
	const armed = useQuitWhenIdleStore((s) => s.armed);
	const isLifecycleOwner = useIsLifecycleOwner();

	// Follow the hold another window sets. The main window arms the quit, so a hold
	// still set when it loads is left over from a reload that lost the quit. Main
	// refuses that release while the quit saves, so every window then reads the hold.
	useEffect(() => {
		const { applyQueueHold } = useQuitWhenIdleStore.getState();
		const unsubscribe = window.maestro?.app?.onQuitQueueHold?.(applyQueueHold);
		if (!isQueueHeldForQuit()) {
			if (isLifecycleOwner) window.maestro?.app?.setQuitQueueHold?.(false);
			void window.maestro?.app?.getQuitQueueHold?.().then((held) => {
				if (held) applyQueueHold(true);
			});
		}
		return unsubscribe;
	}, [isLifecycleOwner]);

	useEffect(() => {
		if (!armed) {
			return;
		}

		let cancelled = false;

		const check = async (): Promise<void> => {
			// With "Resume Auto Runs" chosen, a run this client can save does not
			// hold the quit up: it is saved at quit time and continues on the next
			// launch. Without it, every Auto Run must finish first.
			const { resumeAutoRuns } = useQuitWhenIdleStore.getState();
			const ignoreAutoRunSessionIds = resumeAutoRuns
				? selectResumableAutoRunIds(useBatchStore.getState().batchRunStates)
				: [];
			const snapshot = await collectActiveOperations({ ignoreAutoRunSessionIds });
			// The user may have cancelled (or we already quit) while awaiting IPC.
			if (cancelled || !useQuitWhenIdleStore.getState().armed) {
				return;
			}
			if (!snapshot.hasActiveOperations && !(isQueueHeldForQuit() && isAwaitingConsult())) {
				// Not `cancel()`: that would release the queues while the quit saves.
				useQuitWhenIdleStore.getState().beginQuit();
				try {
					await quitApp({ resumeAutoRuns });
				} catch (error) {
					useQuitWhenIdleStore.getState().cancel();
					throw error;
				} finally {
					useQuitWhenIdleStore.getState().setQuitting(false);
				}
			}
		};

		const interval = setInterval(() => {
			void check();
		}, IDLE_POLL_INTERVAL_MS);

		// Run an immediate check so an already-idle app quits without waiting a tick.
		void check();

		return () => {
			cancelled = true;
			clearInterval(interval);
		};
	}, [armed]);
}
