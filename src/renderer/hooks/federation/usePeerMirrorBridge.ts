/**
 * usePeerMirrorBridge - keep this window's `peerMirrorStore` in step with the main-process
 * Federation peer mirror. Mounted once, in App.
 *
 * Where there is no `window.maestro.federation` this does nothing and the store stays empty. The
 * browser build has it: the web bridge carries the mirror's reads and pushes, so a hosted agent
 * works there as it does in the desktop. It subscribes to `federation:event` FIRST and
 * then loads the snapshot; pushes that arrive while the snapshot is in flight are replayed on top of
 * it, so nothing the service sent in between is lost. `federation:reset` empties the store.
 *
 * It also starts the hosted-agent sync
 * (`startHostedAgentSync()`), which folds each hosted agent's host state into its Left Bar record,
 * so a hosted agent draws through the same Main Window and Right Bar as any agent. The lifecycle
 * owner also reconciles the membership of locally linked stations.
 */

import { useEffect } from 'react';
import type { MirrorPush } from '../../../shared/maestro-lib/client/peer-mirror';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import { useFederationAutoStore } from '../../stores/federationAutoStore';
import { logger } from '../../utils/logger';
import {
	feedHostedAutoRunActivity,
	flushHostedAutoRunActivity,
	startHostedAgentSync,
} from '../../services/hostedAgentSync';
import { useIsLifecycleOwner } from '../../contexts/WindowContext';
import {
	followFederationStationLinks,
	startFederationStationSync,
} from '../../services/federationStations';
import { clearHostReportRequests } from '../../services/peerMirror';

export function usePeerMirrorBridge(): void {
	const isLifecycleOwner = useIsLifecycleOwner();
	useEffect(() => {
		const store = usePeerMirrorStore.getState();
		const api = window.maestro?.federation;
		if (!api) {
			store.reset();
			return;
		}

		let disposed = false;
		let pending: Array<MirrorPush | null> | null = [];
		const offEvent = api.onEvent((push) => {
			if (disposed) return;
			// A hosted run's reasoning and tool calls are fed as they come; the store holds none.
			if (feedHostedAutoRunActivity(push)) return;
			if (pending) pending.push(push);
			else usePeerMirrorStore.getState().applyPush(push);
		});
		const offReset = api.onReset(() => {
			if (disposed) return;
			if (pending) pending.push(null);
			clearHostReportRequests();
			usePeerMirrorStore.getState().reset();
		});
		// Automatic Federation: the first snapshot is loaded quietly, later ones announce changes.
		const offAuto = api.onAuto?.((snapshot) => {
			if (!disposed) useFederationAutoStore.getState().applySnapshot(snapshot);
		});
		api
			.autoStatus?.()
			.then((snapshot) => {
				if (!disposed) useFederationAutoStore.getState().applySnapshot(snapshot, false);
			})
			.catch(() => {
				// The pushes alone keep the store current.
			});

		const offStationLinks = followFederationStationLinks();
		const stopStationSync = isLifecycleOwner ? startFederationStationSync() : undefined;
		const stopHostedSync = startHostedAgentSync({ announcesRunEnds: isLifecycleOwner });

		const replay = () => {
			const queued = pending ?? [];
			pending = null;
			const { applyPush, reset } = usePeerMirrorStore.getState();
			for (const push of queued) {
				if (push) applyPush(push);
				else reset();
			}
		};

		api
			.snapshot()
			.then((snapshot) => {
				if (disposed) return;
				usePeerMirrorStore.getState().hydrate(snapshot.peers);
				replay();
			})
			.catch((error: unknown) => {
				if (disposed) return;
				// The pushes alone still build the mirror up; only the head start is lost.
				logger.warn('[Federation] Could not load the peer mirror snapshot', undefined, error);
				usePeerMirrorStore.getState().hydrate([]);
				replay();
			});

		return () => {
			disposed = true;
			offEvent();
			offReset();
			offAuto?.();
			offStationLinks();
			stopStationSync?.();
			stopHostedSync();
			clearHostReportRequests();
			flushHostedAutoRunActivity();
			useFederationAutoStore.getState().reset();
			usePeerMirrorStore.getState().reset();
		};
	}, [isLifecycleOwner]);
}
