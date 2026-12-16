import { useEffect, useRef } from 'react';
import {
	useSessionStore,
	selectIsAnySessionBusy,
	selectHasAnyRunnableQueuedWork,
} from '../../stores/sessionStore';
import { selectHasAnyActiveBatch, useBatchStore } from '../../stores/batchStore';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useRestartPendingStore } from '../../stores/restartPendingStore';
import { notifyToast } from '../../stores/notificationStore';
import { useIsLifecycleOwner } from '../../contexts/WindowContext';
import { getBusyGroupChatIds } from '../../utils/groupChatStatus';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { logger } from '../../utils/logger';
import {
	AUTO_UPDATE_EVALUATE_INTERVAL_MS,
	evaluateAutoUpdateRestart,
	performDeferredRestart,
} from '../../services/autoUpdate';

/**
 * Watches a deferred restart request (`update` or `relaunch`) and carries it
 * out once `src/shared/autoUpdatePolicy.ts` allows it.
 *
 * Interactive turns, queued work, busy group chats, and active Cue runs hold
 * the restart. Auto Runs projected to finish within
 * `autoInstallUpdatesMaxWaitHours` finish first; longer or unbounded resumable
 * runs are saved and resumed on the next launch.
 *
 * Runs only in the lifecycle-owner window so secondary windows and web-desktop
 * tabs never restart the host process. Fires at most once per armed request;
 * a failed save or refused relaunch cancels the request and notifies the user.
 */
export function useRestartWhenIdle(): void {
	const isLifecycleOwner = useIsLifecycleOwner();
	const mode = useRestartPendingStore((s) => s.mode);
	const downloadKind = useRestartPendingStore((s) => s.downloadKind);
	const markCommitted = useRestartPendingStore((s) => s.markCommitted);
	const clear = useRestartPendingStore((s) => s.clear);
	const maxWaitHours = useSettingsStore((s) => s.autoInstallUpdatesMaxWaitHours);

	// Activity signals: their changes are the likeliest moments the restart
	// becomes possible, so each one re-runs the evaluation immediately.
	const anySessionBusy = useSessionStore(selectIsAnySessionBusy);
	const anyQueuedWork = useSessionStore(selectHasAnyRunnableQueuedWork);
	const anyBatchRunning = useBatchStore(selectHasAnyActiveBatch);
	const anyGroupChatBusy = useGroupChatStore(
		(s) => getBusyGroupChatIds(s.groupChats, s).length > 0
	);

	const evaluatingRef = useRef(false);
	const restartingRef = useRef(false);
	const unmountedRef = useRef(false);

	useEffect(() => {
		unmountedRef.current = false;
		return () => {
			unmountedRef.current = true;
		};
	}, []);

	useEffect(() => {
		if (!mode) {
			restartingRef.current = false;
			return;
		}
		if (!isLifecycleOwner) return;

		let disposed = false;
		const allowAutoRunResume = downloadKind !== 'rollback';

		const evaluate = async () => {
			if (disposed || evaluatingRef.current || restartingRef.current) return;
			const { mode: activeMode, requestId: startRequestId } = useRestartPendingStore.getState();
			if (!activeMode) return;

			const isRestartCancelled = () =>
				unmountedRef.current ||
				useRestartPendingStore.getState().requestId !== startRequestId ||
				!useRestartPendingStore.getState().mode;

			evaluatingRef.current = true;
			try {
				const decision = await evaluateAutoUpdateRestart(undefined, { allowAutoRunResume });
				if (disposed || isRestartCancelled()) return;
				if (decision.action === 'wait') {
					logger.debug('[RestartWhenIdle] Waiting to restart', undefined, decision);
					return;
				}
				restartingRef.current = true;
				const result = await performDeferredRestart(activeMode, decision, {
					allowAutoRunResume,
					isCancelled: isRestartCancelled,
					onCommit: markCommitted,
				});
				if (result.ok) {
					clear();
					return;
				}
				if (result.stage === 'cancelled' || result.stage === 'busy') {
					restartingRef.current = false;
					return;
				}
				clear();
				restartingRef.current = false;
				notifyToast({
					type: 'error',
					title: 'Restart Canceled',
					message:
						result.stage === 'save'
							? `Could not save Auto Run progress: ${ipcErrorMessage(result.error)}`
							: result.stage === 'flush'
								? `Could not save sessions before restarting: ${ipcErrorMessage(result.error)}`
								: result.message,
					dismissible: true,
				});
			} catch (error) {
				clear();
				restartingRef.current = false;
				logger.error('[RestartWhenIdle] Evaluation failed', undefined, {
					error: String(error),
				});
				notifyToast({
					type: 'error',
					title: 'Restart Canceled',
					message: ipcErrorMessage(error, 'Could not restart Maestro.'),
					dismissible: true,
				});
			} finally {
				evaluatingRef.current = false;
			}
		};

		void evaluate();
		const interval = setInterval(() => void evaluate(), AUTO_UPDATE_EVALUATE_INTERVAL_MS);
		return () => {
			disposed = true;
			clearInterval(interval);
		};
	}, [
		isLifecycleOwner,
		mode,
		downloadKind,
		markCommitted,
		clear,
		maxWaitHours,
		anySessionBusy,
		anyQueuedWork,
		anyBatchRunning,
		anyGroupChatBusy,
	]);
}
