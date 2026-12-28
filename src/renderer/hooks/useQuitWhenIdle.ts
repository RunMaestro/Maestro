/**
 * useQuitWhenIdle.ts
 *
 * Watcher for the "Quit when idle" feature. When the user arms a deferred quit
 * (via the quit-confirmation modal), this hook polls every active-operation
 * source and quits the app the moment everything goes idle. When the user also
 * chose to resume Auto Runs, those runs are left out of "idle": the watcher
 * waits for the other work, saves the runs, and quits.
 *
 * Mounted once, near the top of the app. Does nothing until armed.
 */

import { useEffect } from 'react';
import { useQuitWhenIdleStore } from '../stores/quitWhenIdleStore';
import { useBatchStore } from '../stores/batchStore';
import { collectActiveOperations } from '../utils/collectActiveOperations';
import { selectResumableAutoRunIds } from '../services/autoRunRestartResume';
import { quitApp } from '../services/appQuit';

/** How often to re-check for idle while a quit is armed. */
const IDLE_POLL_INTERVAL_MS = 2000;

export function useQuitWhenIdle(): void {
	const armed = useQuitWhenIdleStore((s) => s.armed);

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
			if (!snapshot.hasActiveOperations) {
				useQuitWhenIdleStore.getState().setQuitting(true);
				useQuitWhenIdleStore.getState().cancel();
				try {
					await quitApp({ resumeAutoRuns });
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
