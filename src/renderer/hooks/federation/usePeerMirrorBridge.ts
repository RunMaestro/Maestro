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

import { useEffect, useRef } from 'react';
import type { MirrorPush } from '../../../shared/maestro-lib/client/peer-mirror';
import {
	WEB_BRIDGE_RECONCILE_EVENT,
	type WebBridgeReconcileDetail,
} from '../../../shared/webClientConfig';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import { useFederationAutoStore } from '../../stores/federationAutoStore';
import { logger } from '../../utils/logger';
import {
	feedHostedAutoRunActivity,
	flushHostedAutoRunActivity,
	startHostedAgentSync,
} from '../../services/hostedAgentSync';
import { noteHostSignInFailure } from '../../services/hostSignInFailure';
import { startHostedShellFollowing } from '../../services/hostedShellCommand';
import { useIsLifecycleOwner } from '../../contexts/WindowContext';
import {
	followFederationStationLinks,
	refreshFederationStationLinks,
	startFederationStationSync,
} from '../../services/federationStations';
import { clearHostReportRequests } from '../../services/peerMirror';
import { useEventListener } from '../utils/useEventListener';

export function usePeerMirrorBridge(): void {
	const isLifecycleOwner = useIsLifecycleOwner();
	const reconcileRef = useRef<((event: Event) => void) | null>(null);

	useEventListener(WEB_BRIDGE_RECONCILE_EVENT, (event) => {
		reconcileRef.current?.(event);
	});

	useEffect(() => {
		const store = usePeerMirrorStore.getState();
		const api = window.maestro?.federation;
		if (!api) {
			store.reset();
			return;
		}

		let disposed = false;
		let pending: Array<MirrorPush | null> | null = [];
		const applyMirrorPush = (push: MirrorPush) => {
			usePeerMirrorStore.getState().applyPush(push);
			// One window asks for the sign-in, the one that owns app-wide effects.
			if (isLifecycleOwner) noteHostSignInFailure(push);
		};
		const offEvent = api.onEvent((push) => {
			if (disposed) return;
			// A hosted run's reasoning and tool calls are fed as they come; the store holds none.
			if (feedHostedAutoRunActivity(push)) return;
			if (pending) pending.push(push);
			else applyMirrorPush(push);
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
		const stopHostedSync = startHostedAgentSync({
			announcesRunEnds: isLifecycleOwner,
			readOnlyProjection: !isLifecycleOwner,
		});
		const stopShellFollowing = startHostedShellFollowing();

		let loadSeq = 0;
		let activeAuthoritativeSeq = 0;
		const replay = () => {
			const queued = pending ?? [];
			pending = null;
			const { reset } = usePeerMirrorStore.getState();
			for (const push of queued) {
				if (push) applyMirrorPush(push);
				else reset();
			}
		};

		const reloadSnapshot = async (options?: {
			initial?: boolean;
			signal?: AbortSignal;
			authoritative?: boolean;
		}): Promise<void> => {
			// Never let a background/non-authoritative reconcile supersede an active authoritative load.
			if (!options?.authoritative && activeAuthoritativeSeq > 0) {
				return;
			}
			const seq = ++loadSeq;
			if (options?.authoritative) {
				activeAuthoritativeSeq = seq;
			}
			// Preserve pushes already buffered by an earlier in-flight load until hydrate/replay consumes them.
			if (pending === null) pending = [];
			try {
				if (options?.signal?.aborted) {
					if (!disposed && seq === loadSeq) replay();
					return;
				}
				const [snapshot] = await Promise.all([
					api.snapshot(),
					// Initial boot already syncs station links via `followFederationStationLinks()`;
					// reconnect reconciles refresh them alongside the mirror snapshot.
					options?.initial
						? Promise.resolve()
						: refreshFederationStationLinks({ throwOnError: options?.authoritative === true }),
				]);
				if (disposed || seq !== loadSeq) return;
				if (options?.signal?.aborted) {
					replay();
					return;
				}
				usePeerMirrorStore.getState().hydrate(snapshot.peers, {
					revision: snapshot.revision,
					generation: snapshot.generation,
				});
				replay();
			} catch (error: unknown) {
				if (disposed || seq !== loadSeq) return;
				if (options?.initial) {
					// The pushes alone still build the mirror up; only the head start is lost.
					logger.warn('[Federation] Could not load the peer mirror snapshot', undefined, error);
					usePeerMirrorStore.getState().hydrate([]);
					replay();
					return;
				}
				replay();
				if (options?.authoritative) throw error;
				logger.warn('[Federation] Could not reload the peer mirror snapshot', undefined, error);
			} finally {
				if (activeAuthoritativeSeq === seq) {
					activeAuthoritativeSeq = 0;
				}
			}
		};

		const handleReconcile = (event: Event) => {
			if (disposed) return;
			const detail = (event as CustomEvent<WebBridgeReconcileDetail>).detail;
			const authoritative =
				detail?.authoritative === true || typeof detail?.waitUntil === 'function';
			const reconcilePromise = reloadSnapshot({
				signal: detail?.signal,
				authoritative,
			});
			if (typeof detail?.waitUntil === 'function') {
				detail.waitUntil(reconcilePromise);
			} else {
				void reconcilePromise;
			}
		};
		reconcileRef.current = handleReconcile;

		void reloadSnapshot({ initial: true });

		return () => {
			disposed = true;
			reconcileRef.current = null;
			offEvent();
			offReset();
			offAuto?.();
			offStationLinks();
			stopStationSync?.();
			stopHostedSync();
			stopShellFollowing();
			clearHostReportRequests();
			flushHostedAutoRunActivity();
			useFederationAutoStore.getState().reset();
			usePeerMirrorStore.getState().reset();
		};
	}, [isLifecycleOwner]);
}
