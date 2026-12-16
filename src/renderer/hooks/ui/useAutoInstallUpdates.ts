import { useEffect, useRef, useState } from 'react';
import { useSettingsStore } from '../../stores/settingsStore';
import {
	selectIsAnySessionBusy,
	selectHasAnyRunnableQueuedWork,
	useSessionStore,
} from '../../stores/sessionStore';
import { selectHasAnyActiveBatch, useBatchStore } from '../../stores/batchStore';
import { useIsLifecycleOwner } from '../../contexts/WindowContext';
import { notifyToast } from '../../stores/notificationStore';
import { logger } from '../../utils/logger';
import {
	AUTO_UPDATE_EVALUATE_INTERVAL_MS,
	evaluateAutoUpdateRestart,
	isForwardUpdate,
	performAutoUpdateRestart,
} from '../../services/autoUpdate';

/**
 * Automatic updates: once a forward update has downloaded and the user opted
 * in (`autoInstallUpdates`), restart into it as soon as the rules in
 * `src/shared/autoUpdatePolicy.ts` allow.
 *
 * Re-evaluates whenever activity changes (an agent going idle, an Auto Run
 * ending) and once a minute, since an Auto Run's projection moves with its
 * pace. Runs in the lifecycle-owner window only, so two windows never race to
 * restart.
 *
 * The download itself is started by the update check in `useAppInitialization`.
 */
export function useAutoInstallUpdates(): void {
	const isLifecycleOwner = useIsLifecycleOwner();
	const settingsLoaded = useSettingsStore((s) => s.settingsLoaded);
	const enabled = useSettingsStore((s) => s.autoInstallUpdates);
	const maxWaitHours = useSettingsStore((s) => s.autoInstallUpdatesMaxWaitHours);
	const [downloadedVersion, setDownloadedVersion] = useState<string | null>(null);

	// Activity signals: their changes are the likeliest moments the restart
	// becomes possible, so each one re-runs the evaluation below.
	const anySessionBusy = useSessionStore(selectIsAnySessionBusy);
	const anyQueuedWork = useSessionStore(selectHasAnyRunnableQueuedWork);
	const anyBatchRunning = useBatchStore(selectHasAnyActiveBatch);

	const active = isLifecycleOwner && settingsLoaded && enabled;

	const evaluatingRef = useRef(false);
	const restartingRef = useRef(false);

	// Track the downloaded version, including a download that finished before
	// this hook mounted. Clear `restartingRef` if a late updater error arrives
	// after an accepted install so a later downloaded update is not stuck.
	useEffect(() => {
		if (!active) return;
		let cancelled = false;
		const apply = (status: { status: string; info?: { version: string } }) => {
			if (cancelled) return;
			if (status.status === 'error') {
				restartingRef.current = false;
			}
			const version = status.status === 'downloaded' ? status.info?.version : undefined;
			setDownloadedVersion(isForwardUpdate(version, __APP_VERSION__) ? (version as string) : null);
		};
		void window.maestro.updates.getStatus().then(apply);
		const unsubscribe = window.maestro.updates.onStatus(apply);
		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, [active]);

	// Announce once per version that the update will install on its own.
	const announcedRef = useRef<string | null>(null);
	useEffect(() => {
		if (!active || !downloadedVersion || announcedRef.current === downloadedVersion) return;
		announcedRef.current = downloadedVersion;
		notifyToast({
			type: 'info',
			title: `Maestro ${downloadedVersion} Ready`,
			message:
				'Maestro will restart into the update once agents are idle. Long Auto Runs resume where they left off.',
		});
	}, [active, downloadedVersion]);

	useEffect(() => {
		if (!active || !downloadedVersion) return;

		const evaluate = async () => {
			if (evaluatingRef.current || restartingRef.current) return;
			evaluatingRef.current = true;
			try {
				const decision = await evaluateAutoUpdateRestart();
				if (decision.action === 'wait') {
					logger.debug('[AutoUpdate] Waiting to restart into update', undefined, decision);
					return;
				}
				restartingRef.current = true;
				const restarted = await performAutoUpdateRestart(decision, {
					expectedVersion: downloadedVersion,
				});
				if (!restarted) restartingRef.current = false;
			} catch (error) {
				restartingRef.current = false;
				logger.error('[AutoUpdate] Evaluation failed', undefined, { error: String(error) });
			} finally {
				evaluatingRef.current = false;
			}
		};

		void evaluate();
		const interval = setInterval(() => void evaluate(), AUTO_UPDATE_EVALUATE_INTERVAL_MS);
		return () => clearInterval(interval);
	}, [active, downloadedVersion, maxWaitHours, anySessionBusy, anyQueuedWork, anyBatchRunning]);
}
