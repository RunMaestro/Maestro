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
import { willUpdateRestartResumeAutoRuns } from '../../../shared/updateRollback';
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
	const clearCommitted = useRestartPendingStore((s) => s.clearCommitted);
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

			const isCurrentRequest = () => useRestartPendingStore.getState().requestId === startRequestId;
			const isRestartCancelled = () =>
				unmountedRef.current || !isCurrentRequest() || !useRestartPendingStore.getState().mode;

			evaluatingRef.current = true;
			try {
				// For update restarts, verify the updater still has a downloaded
				// package ready and derive whether the target is a forward update or
				// a rollback from the actual updater status so a rollback started
				// outside UpdateCheckModal (e.g. CLI) never gets save-and-resume.
				let effectiveAllowAutoRunResume = allowAutoRunResume;
				let expectedVersion: string | undefined;
				if (activeMode === 'update') {
					try {
						const status = await window.maestro.updates.getStatus?.();
						if (disposed || isRestartCancelled()) return;
						if (status) {
							if (status.status === 'downloading') {
								logger.debug('[RestartWhenIdle] Waiting for update download to finish');
								return;
							}
							if (status.status !== 'downloaded') {
								if (!isCurrentRequest()) return;
								clear();
								notifyToast({
									type: 'error',
									title: 'Restart Canceled',
									message: status.error || 'The downloaded update is no longer ready to install.',
									dismissible: true,
								});
								return;
							}
							expectedVersion = status.info?.version;
							effectiveAllowAutoRunResume = willUpdateRestartResumeAutoRuns(
								effectiveAllowAutoRunResume ? 'update' : 'rollback',
								expectedVersion,
								__APP_VERSION__
							);
						}
					} catch (error) {
						// Unknown target: treat it as a rollback and never save and resume.
						logger.warn('[RestartWhenIdle] Could not read update status', undefined, {
							error: String(error),
						});
						effectiveAllowAutoRunResume = false;
					}
				}
				if (disposed || isRestartCancelled()) return;

				const decision = await evaluateAutoUpdateRestart(undefined, {
					allowAutoRunResume: effectiveAllowAutoRunResume,
				});
				if (disposed || isRestartCancelled()) return;
				if (decision.action === 'wait') {
					logger.debug('[RestartWhenIdle] Waiting to restart', undefined, decision);
					return;
				}
				restartingRef.current = true;
				const result = await performDeferredRestart(activeMode, decision, {
					allowAutoRunResume: effectiveAllowAutoRunResume,
					expectedVersion,
					isCancelled: isRestartCancelled,
					onCommit: markCommitted,
				});
				if (result.ok) {
					if (isCurrentRequest()) clear();
					return;
				}
				if (result.stage === 'cancelled' || result.stage === 'busy') {
					if (result.stage === 'busy' && isCurrentRequest()) {
						clearCommitted();
					}
					restartingRef.current = false;
					return;
				}
				restartingRef.current = false;
				if (!isCurrentRequest()) return;
				clear();
				notifyToast({
					type: 'error',
					title: 'Restart Canceled',
					message:
						result.stage === 'draft'
							? result.message
							: result.stage === 'save'
								? `Could not save Auto Run progress: ${ipcErrorMessage(result.error)}`
								: result.stage === 'flush'
									? `Could not save sessions before restarting: ${ipcErrorMessage(result.error)}`
									: result.stage === 'checkpoint'
										? `Could not update Auto Run restart checkpoints: ${ipcErrorMessage(result.error)}`
										: result.message,
					dismissible: true,
				});
			} catch (error) {
				restartingRef.current = false;
				logger.error('[RestartWhenIdle] Evaluation failed', undefined, {
					error: String(error),
				});
				if (!isCurrentRequest()) return;
				clear();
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
		clearCommitted,
		clear,
		maxWaitHours,
		anySessionBusy,
		anyQueuedWork,
		anyBatchRunning,
		anyGroupChatBusy,
	]);
}
