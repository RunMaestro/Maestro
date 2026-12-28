import { useCallback, useEffect, useRef } from 'react';
import type { AITab, Session } from '../../types';
import { externalSyncTabKey, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { refreshTabFromExternalSession } from '../../services/ompSessionImporter';
import {
	isBridgeTransportReady,
	isExpectedBridgeError,
	WEB_BRIDGE_STATE_EVENT,
} from '../../../shared/bridgeError';
import { isTranscriptElsewhere } from '../../utils/transcriptParking';
import { WEB_BRIDGE_RECONCILE_EVENT } from '../../../shared/webClientConfig';

/** Live poll interval while visible and idle so phone/side-by-side terminals stay in sync. */
const IDLE_FALLBACK_INTERVAL_MS = 5_000;
/** Backoff poll interval when the backing file is not found on disk. */
const NOT_FOUND_BACKOFF_INTERVAL_MS = 30_000;
/** Minimum gap between non-forced checks to coalesce simultaneous `focus` + `visibilitychange` events. */
const MIN_CHECK_GAP_MS = 2_000;
/** Minimum gap between automatic background transcript reloads when an external CLI is actively streaming. */
const AUTO_REFRESH_MIN_GAP_MS = 4_000;
const POST_BUSY_COOLDOWN_MS = 3_000;
const POST_BUSY_SETTLE_DELAY_MS = 700;

export interface ExternalSessionSyncHookResult {
	outOfSync: boolean;
	refreshing: boolean;
	refresh: () => Promise<boolean>;
}

/**
 * Watches the active tab's backing CLI session on disk with minimal overhead:
 * - Zero background polling while hidden, busy, or already flagged out-of-sync.
 * - Coalesces `focus` + `visibilitychange` into a single check when returning
 *   from another app/terminal, with an inflight lock and 2.5s throttle.
 * - Subscribes only to primitive booleans (`outOfSync`, `refreshing`) so header
 *   re-renders happen only when the visual badge actually changes.
 */
export function useExternalSessionSync(
	enabled: boolean,
	session: Session | null | undefined,
	activeTab: AITab | null | undefined
): ExternalSessionSyncHookResult {
	const tabKey = session?.id && activeTab?.id ? externalSyncTabKey(session.id, activeTab.id) : null;
	const provider = session?.toolType;
	const cwd = session?.cwd;
	const agentSessionId = activeTab?.agentSessionId ?? null;
	const activeLogs = activeTab?.logs;
	const activeLogsCount = activeLogs?.length ?? 0;
	const lastLoadedLogTimestamp =
		activeLogs && activeLogs.length > 0 ? activeLogs[activeLogs.length - 1]?.timestamp : undefined;
	const isDeferred = Boolean(session && activeTab && isTranscriptElsewhere(session, activeTab));
	const isBusy = activeTab?.state === 'busy';
	const isRemote = Boolean(session?.sshRemoteId || session?.sessionSshRemoteConfig?.enabled);

	const outOfSync = useOmpWorkbenchStore((s) => {
		if (!tabKey || !agentSessionId) return false;
		const entry = s.externalSyncByTab[tabKey];
		return Boolean(entry?.outOfSync && entry.agentSessionId === agentSessionId);
	});
	const refreshing = useOmpWorkbenchStore((s) =>
		tabKey ? Boolean(s.externalSyncByTab[tabKey]?.refreshing) : false
	);

	const prevBusyRef = useRef<boolean>(false);
	const cooldownUntilByKeyRef = useRef<Map<string, number>>(new Map());
	const lastCheckedCompositeRef = useRef<string | null>(null);
	const lastCheckAtByKeyRef = useRef<Map<string, number>>(new Map());
	const lastAutoRefreshAtByKeyRef = useRef<Map<string, number>>(new Map());
	const notFoundUntilByKeyRef = useRef<Map<string, number>>(new Map());
	const checkGenRef = useRef<number>(0);
	const inflightRef = useRef<boolean>(false);
	const pendingRecheckRef = useRef<boolean>(false);
	const wasInactiveRef = useRef<boolean>(false);
	const autoHydratedRef = useRef<Set<string>>(new Set());

	// If an already-imported external thread opens with empty logs (e.g. imported
	// before a bridge fix or cleared locally), hydrate its transcript from disk once.
	useEffect(() => {
		if (!enabled || !session?.id || !activeTab?.id || !agentSessionId || isRemote) return;
		if (provider === 'terminal' || isBusy || isDeferred || activeLogsCount > 0) return;
		if (!isBridgeTransportReady()) return;
		const key = `${session.id}::${activeTab.id}::${agentSessionId}`;
		if (autoHydratedRef.current.has(key)) return;
		let cancelled = false;
		void refreshTabFromExternalSession(session.id, activeTab.id, { silent: true }).then((ok) => {
			if (!cancelled && ok) {
				autoHydratedRef.current.add(key);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [
		enabled,
		session?.id,
		activeTab?.id,
		agentSessionId,
		provider,
		isRemote,
		isBusy,
		isDeferred,
		activeLogsCount,
	]);

	const runCheckRef = useRef<(forceBaseline: boolean, bypassThrottle?: boolean) => Promise<void>>(
		async () => {}
	);

	const runCheck = useCallback(
		async (forceBaseline: boolean, bypassThrottle = false) => {
			if (!enabled || !tabKey || !provider || !agentSessionId || isRemote || isDeferred) return;
			if (provider === 'terminal') return;
			if (!isBridgeTransportReady()) return;
			if (inflightRef.current) {
				// Queue a re-check so rapid tab switches never silently drop the new tab's sync.
				pendingRecheckRef.current = true;
				return;
			}

			const now = Date.now();
			const lastCheckAt = lastCheckAtByKeyRef.current.get(tabKey) ?? 0;
			if (!forceBaseline && !bypassThrottle && now - lastCheckAt < MIN_CHECK_GAP_MS) {
				return;
			}
			const notFoundUntil = notFoundUntilByKeyRef.current.get(tabKey) ?? 0;
			if (!forceBaseline && !bypassThrottle && now < notFoundUntil) {
				return;
			}

			const cooldownUntil = cooldownUntilByKeyRef.current.get(tabKey) ?? 0;
			const treatAsBaseline = forceBaseline || isBusy || now < cooldownUntil;
			const myGen = ++checkGenRef.current;

			inflightRef.current = true;
			lastCheckAtByKeyRef.current.set(tabKey, now);
			try {
				const diskState = await window.maestro?.ompWorkbench?.getSessionSyncState({
					provider,
					sessionId: agentSessionId,
					cwd,
					ownerAgentId: session?.id,
				});
				// Drop stale response if the user switched tabs while disk stat was in-flight.
				if (checkGenRef.current !== myGen) return;
				if (!diskState) return;
				if (!diskState.found) {
					notFoundUntilByKeyRef.current.set(tabKey, Date.now() + NOT_FOUND_BACKOFF_INTERVAL_MS);
					return;
				}
				notFoundUntilByKeyRef.current.delete(tabKey);
				useOmpWorkbenchStore
					.getState()
					.recordSessionSyncCheck(
						tabKey,
						agentSessionId,
						diskState,
						treatAsBaseline,
						lastLoadedLogTimestamp
					);
				// Auto-pull live updates silently whenever an external CLI (e.g. agy in a
				// desktop terminal while watching on mobile) modifies this idle session on disk.
				const updated = useOmpWorkbenchStore.getState().externalSyncByTab[tabKey];
				const lastAuto = lastAutoRefreshAtByKeyRef.current.get(tabKey) ?? 0;
				if (
					!treatAsBaseline &&
					updated?.outOfSync &&
					!updated.refreshing &&
					session?.id &&
					activeTab?.id &&
					document.visibilityState === 'visible' &&
					Date.now() - lastAuto >= AUTO_REFRESH_MIN_GAP_MS
				) {
					lastAutoRefreshAtByKeyRef.current.set(tabKey, Date.now());
					void refreshTabFromExternalSession(session.id, activeTab.id, {
						silent: true,
						prefetchedDiskState: diskState,
					});
				}
			} catch (err) {
				// Clear throttle timestamp on transient bridge disconnects so post-reconnect
				// recovery can immediately re-check without waiting MIN_CHECK_GAP_MS.
				if (isExpectedBridgeError(err)) {
					lastCheckAtByKeyRef.current.delete(tabKey);
				}
			} finally {
				inflightRef.current = false;
				if (pendingRecheckRef.current) {
					pendingRecheckRef.current = false;
					queueMicrotask(() => {
						void runCheckRef.current(false, true);
					});
				}
			}
		},
		[
			enabled,
			tabKey,
			provider,
			agentSessionId,
			cwd,
			isBusy,
			isRemote,
			isDeferred,
			lastLoadedLogTimestamp,
			session?.id,
			activeTab?.id,
		]
	);
	runCheckRef.current = runCheck;

	// Track busy -> idle transitions so Maestro's own writes update the baseline cleanly
	useEffect(() => {
		if (!enabled || !tabKey || !agentSessionId) {
			prevBusyRef.current = isBusy;
			return;
		}
		if (isBusy) {
			cooldownUntilByKeyRef.current.set(tabKey, Date.now() + POST_BUSY_COOLDOWN_MS);
			prevBusyRef.current = true;
			return;
		}
		if (prevBusyRef.current && !isBusy) {
			prevBusyRef.current = false;
			cooldownUntilByKeyRef.current.set(tabKey, Date.now() + POST_BUSY_COOLDOWN_MS);
			const timer = setTimeout(() => {
				void runCheck(true, true);
			}, POST_BUSY_SETTLE_DELAY_MS);
			return () => clearTimeout(timer);
		}
		prevBusyRef.current = false;
	}, [enabled, tabKey, agentSessionId, isBusy, runCheck]);

	// Event-driven checks (tab switch + returning from blur/hidden + WS reconnect) + 5s live poll
	useEffect(() => {
		if (!enabled || !tabKey || !provider || !agentSessionId || isRemote || isDeferred) return;
		if (provider === 'terminal') return;

		const composite = `${tabKey}::${agentSessionId}`;
		if (lastCheckedCompositeRef.current !== composite) {
			lastCheckedCompositeRef.current = composite;
			checkGenRef.current += 1;
			notFoundUntilByKeyRef.current.delete(tabKey);
			void runCheck(false, true);
		}

		const markInactive = () => {
			wasInactiveRef.current = true;
		};

		const handleReturn = () => {
			if (document.visibilityState !== 'visible') {
				wasInactiveRef.current = true;
				return;
			}
			if (wasInactiveRef.current) {
				wasInactiveRef.current = false;
				void runCheck(false, false);
			}
		};

		const handleReconcile = (event: Event) => {
			const detail = (event as CustomEvent<{ authoritative?: boolean }>).detail;
			// Authoritative reconcile fires at the START of recovery while the bridge is
			// still fenced; wait for WEB_BRIDGE_STATE_EVENT ('connected') instead.
			if (detail?.authoritative) return;
			if (document.visibilityState === 'visible' && isBridgeTransportReady()) {
				notFoundUntilByKeyRef.current.delete(tabKey);
				void runCheck(false, true);
			}
		};

		const handleBridgeState = () => {
			if (document.visibilityState === 'visible' && isBridgeTransportReady()) {
				notFoundUntilByKeyRef.current.delete(tabKey);
				void runCheck(false, true);
			}
		};

		window.addEventListener('blur', markInactive);
		window.addEventListener('focus', handleReturn);
		document.addEventListener('visibilitychange', handleReturn);
		window.addEventListener(WEB_BRIDGE_RECONCILE_EVENT, handleReconcile);
		window.addEventListener(WEB_BRIDGE_STATE_EVENT, handleBridgeState);

		// Keep 5s polling alive while visible & idle even if `outOfSync` is true (so a
		// throttled or transiently failed auto-refresh retries automatically on the next tick).
		const interval = isBusy
			? null
			: setInterval(() => {
					if (document.visibilityState === 'visible' && isBridgeTransportReady()) {
						void runCheck(false, false);
					}
				}, IDLE_FALLBACK_INTERVAL_MS);

		return () => {
			window.removeEventListener('blur', markInactive);
			window.removeEventListener('focus', handleReturn);
			document.removeEventListener('visibilitychange', handleReturn);
			window.removeEventListener(WEB_BRIDGE_RECONCILE_EVENT, handleReconcile);
			window.removeEventListener(WEB_BRIDGE_STATE_EVENT, handleBridgeState);
			if (interval) clearInterval(interval);
		};
	}, [enabled, tabKey, provider, agentSessionId, isBusy, isRemote, isDeferred, runCheck]);

	const refresh = useCallback(async (): Promise<boolean> => {
		if (!session?.id || !activeTab?.id) return false;
		const key = externalSyncTabKey(session.id, activeTab.id);
		cooldownUntilByKeyRef.current.set(key, Date.now() + POST_BUSY_COOLDOWN_MS);
		lastCheckAtByKeyRef.current.set(key, Date.now());
		return refreshTabFromExternalSession(session.id, activeTab.id);
	}, [session?.id, activeTab?.id]);

	return {
		outOfSync,
		refreshing,
		refresh,
	};
}
