import { useEffect, useMemo, useState } from 'react';
import type { Session } from '../../types';
import type { BrowserTab } from '../../../shared/browserPage';
import { useSettingsStore } from '../../stores/settingsStore';
import { DEFAULT_BROWSER_TAB_KEEP_ALIVE_IDLE_MINUTES } from '../../stores/settingsBrowserTabsSlice';
import {
	useCoworkingBrowserKeepAliveStore,
	activePinnedTabIds,
} from '../../stores/coworkingBrowserKeepAliveStore';

export interface MountedBrowserTabEntry {
	session: Session;
	tab: BrowserTab;
}

interface IdleTabEntry {
	sessionId: string;
	tabId: string;
	lastUsedAt: number;
	/** Timestamp when the tab became inactive, or null while currently visible. */
	backgroundedAt: number | null;
}

/**
 * Tracks browser tab IDs currently mounted inside MainPanelContent so
 * CoworkingBackgroundBrowsers never mounts a duplicate view for a tab
 * already kept warm across agent switches.
 */
const mainPanelMountedTabIds = new Set<string>();

export function isBrowserTabMountedInMainPanel(tabId: string): boolean {
	return mainPanelMountedTabIds.has(tabId);
}

function getGroupBrowserLeafIds(session: Session | null): string[] {
	const activeGroup =
		session?.activeGroupId != null
			? session.tabGroups?.find((g) => g.id === session.activeGroupId)
			: undefined;
	if (!activeGroup) return [];
	const ids: string[] = [];
	const walk = (node: (typeof activeGroup)['layout']): void => {
		if (node.kind === 'leaf') {
			if (node.tab.type === 'browser') ids.push(node.tab.id);
			return;
		}
		node.children.forEach(walk);
	};
	walk(activeGroup.layout);
	return ids;
}

function resolveIdleMs(rawMinutes: number | undefined): number {
	const minutes = Math.min(
		240,
		Math.max(
			1,
			Math.floor(rawMinutes ?? DEFAULT_BROWSER_TAB_KEEP_ALIVE_IDLE_MINUTES) ||
				DEFAULT_BROWSER_TAB_KEEP_ALIVE_IDLE_MINUTES
		)
	);
	return minutes * 60_000;
}

/**
 * Decides which of the active agent's browser tabs stay mounted.
 *
 * Policy comes from the `browserTabKeepAlive` setting:
 *  - 'idle'   - dynamic time-based keep-alive (default): keeps visited tabs
 *               mounted while inactive and automatically unloads them after
 *               `browserTabKeepAliveIdleMinutes` of inactivity (capped by
 *               `browserTabKeepAliveLimit`).
 *  - 'off'    - only the active browser tab is mounted (lowest memory; page
 *               reloads on return). This reproduces the original behavior.
 *  - 'recent' - keep the N most-recently-active browser tabs mounted (LRU),
 *               where N is `browserTabKeepAliveLimit`.
 *  - 'all'    - keep every browser tab in the active agent mounted.
 *
 * Scope for this hook is the ACTIVE agent only. Use `useMountedBrowserTabs` in
 * MainPanelContent for cross-agent idle keep-alive.
 *
 * @returns Ordered list of browser tab ids to mount (stable in live-tab order so
 *   React never reorders the underlying DOM nodes).
 */
export function useBrowserTabMounting(activeSession: Session | null): string[] {
	const keepAlive = useSettingsStore((s) => s.browserTabKeepAlive);
	const keepAliveLimit = useSettingsStore((s) => s.browserTabKeepAliveLimit);
	const keepAliveIdleMinutes = useSettingsStore((s) => s.browserTabKeepAliveIdleMinutes);
	const idleMs = resolveIdleMs(keepAliveIdleMinutes);
	// Browser tabs a coworking agent is actively driving (TTL pins) must stay
	// mounted even when backgrounded, so the agent can keep interacting after the
	// user clicks away. Subscribing re-renders when a pin is added or lapses.
	const pins = useCoworkingBrowserKeepAliveStore((s) => s.pins);

	const sessionId = activeSession?.id ?? null;
	const activeBrowserTabId = activeSession?.activeBrowserTabId ?? null;
	const isBrowserModeVisible = activeSession?.inputMode === 'ai';
	const visibleBrowserTabId = isBrowserModeVisible ? activeBrowserTabId : null;
	// Stable key over the live browser tab ids (order-preserving) so memoization
	// doesn't churn when the session object is recreated without tab changes.
	const liveIdsKey = activeSession?.browserTabs?.map((t) => t.id).join(',') ?? '';

	// Browser tabs tiled into the active group MUST stay mounted regardless of the
	// keep-alive policy: while a group is active, `activeBrowserTabId` points at no
	// standalone tab, so the 'off'/'recent' policies would otherwise never mount a
	// tiled browser pane - its <webview> would be absent, leaving the pane blank.
	const groupBrowserLeafKey = useMemo(
		() => getGroupBrowserLeafIds(activeSession).join(','),
		[activeSession?.activeGroupId, activeSession?.tabGroups]
	);

	// Recency-ordered browser tab ids (most-recent first) for the CURRENT agent
	// only. Reset whenever the active agent changes so we never keep another
	// agent's tabs alive in 'recent' mode.
	const [recency, setRecency] = useState<{ sessionId: string | null; order: string[] }>({
		sessionId: null,
		order: [],
	});

	// Per-tab idle timestamps for 'idle' mode (active session).
	const [idleState, setIdleState] = useState<{ sessionId: string | null; entries: IdleTabEntry[] }>(
		{
			sessionId: null,
			entries: [],
		}
	);
	const [idleTick, setIdleTick] = useState(0);

	useEffect(() => {
		setRecency((prev) => {
			if (prev.sessionId !== sessionId) {
				return { sessionId, order: activeBrowserTabId ? [activeBrowserTabId] : [] };
			}
			if (activeBrowserTabId && prev.order[0] !== activeBrowserTabId) {
				return {
					sessionId,
					order: [activeBrowserTabId, ...prev.order.filter((id) => id !== activeBrowserTabId)],
				};
			}
			return prev;
		});
	}, [sessionId, activeBrowserTabId]);

	useEffect(() => {
		if (!sessionId) {
			setIdleState({ sessionId: null, entries: [] });
			return;
		}
		const now = Date.now();
		const liveSet = new Set(liveIdsKey ? liveIdsKey.split(',') : []);
		const visibleSet = new Set<string>();
		if (visibleBrowserTabId && liveSet.has(visibleBrowserTabId)) {
			visibleSet.add(visibleBrowserTabId);
		}
		if (isBrowserModeVisible && groupBrowserLeafKey) {
			for (const id of groupBrowserLeafKey.split(',')) {
				if (liveSet.has(id)) visibleSet.add(id);
			}
		}

		setIdleState((prev) => {
			const baseEntries = prev.sessionId === sessionId ? prev.entries : [];
			const nextMap = new Map<string, IdleTabEntry>();
			for (const entry of baseEntries) {
				if (!liveSet.has(entry.tabId)) continue;
				if (entry.backgroundedAt !== null && now - entry.backgroundedAt >= idleMs) continue;
				if (visibleSet.has(entry.tabId)) {
					nextMap.set(entry.tabId, {
						...entry,
						lastUsedAt: now,
						backgroundedAt: null,
					});
				} else {
					nextMap.set(entry.tabId, {
						...entry,
						backgroundedAt: entry.backgroundedAt ?? now,
					});
				}
			}
			for (const id of visibleSet) {
				if (!nextMap.has(id)) {
					nextMap.set(id, {
						sessionId,
						tabId: id,
						lastUsedAt: now,
						backgroundedAt: null,
					});
				}
			}
			return { sessionId, entries: [...nextMap.values()] };
		});
	}, [
		sessionId,
		visibleBrowserTabId,
		isBrowserModeVisible,
		liveIdsKey,
		groupBrowserLeafKey,
		idleMs,
	]);

	// Schedule one wake-up timer for the earliest expiring backgrounded tab.
	useEffect(() => {
		if (keepAlive !== 'idle') return;
		const now = Date.now();
		let earliestDelay: number | null = null;
		for (const entry of idleState.entries) {
			if (entry.backgroundedAt === null) continue;
			const remaining = entry.backgroundedAt + idleMs - now;
			if (earliestDelay === null || remaining < earliestDelay) {
				earliestDelay = remaining;
			}
		}
		if (earliestDelay === null) return;
		const timer = setTimeout(
			() => {
				const expiredAt = Date.now();
				setIdleState((prev) => ({
					...prev,
					entries: prev.entries.filter(
						(e) => e.backgroundedAt === null || expiredAt - e.backgroundedAt < idleMs
					),
				}));
				setIdleTick((t) => t + 1);
			},
			Math.max(0, earliestDelay)
		);
		return () => clearTimeout(timer);
	}, [keepAlive, idleState.entries, idleMs, idleTick]);

	return useMemo(() => {
		const liveIds = liveIdsKey ? liveIdsKey.split(',') : [];
		if (liveIds.length === 0) return [];
		const liveSet = new Set(liveIds);
		const groupLeaves = new Set(
			(groupBrowserLeafKey ? groupBrowserLeafKey.split(',') : []).filter((id) => liveSet.has(id))
		);

		const keep = new Set<string>();
		if (activeBrowserTabId && liveSet.has(activeBrowserTabId)) keep.add(activeBrowserTabId);
		for (const id of activePinnedTabIds(pins)) {
			if (liveSet.has(id)) keep.add(id);
		}

		if (keepAlive === 'all') {
			for (const id of liveIds) keep.add(id);
		} else if (keepAlive === 'recent') {
			const cap = Math.max(1, Math.floor(keepAliveLimit) || 1);
			const ordered = recency.order.filter((id) => liveSet.has(id));
			const withActive =
				activeBrowserTabId &&
				liveSet.has(activeBrowserTabId) &&
				!ordered.includes(activeBrowserTabId)
					? [activeBrowserTabId, ...ordered]
					: ordered;
			for (const id of withActive.slice(0, cap)) keep.add(id);
		} else if (keepAlive === 'idle') {
			const now = Date.now();
			const cap = Math.max(1, Math.floor(keepAliveLimit) || 10);
			const activeIdleEntries =
				idleState.sessionId === sessionId
					? idleState.entries
							.filter(
								(e) =>
									liveSet.has(e.tabId) &&
									(e.backgroundedAt === null || now - e.backgroundedAt < idleMs)
							)
							.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
					: [];
			for (const entry of activeIdleEntries.slice(0, cap)) {
				keep.add(entry.tabId);
			}
		}

		groupLeaves.forEach((id) => keep.add(id));
		if (keep.size === 0) return [];
		return liveIds.filter((id) => keep.has(id));
	}, [
		liveIdsKey,
		keepAlive,
		keepAliveLimit,
		idleMs,
		idleState,
		idleTick,
		sessionId,
		activeBrowserTabId,
		recency,
		pins,
		groupBrowserLeafKey,
	]);
}

/**
 * Full list of browser tabs to keep mounted in MainPanelContent.
 *
 * In 'idle' mode, keeps recently visited browser tabs alive across BOTH tab
 * switches and agent switches, automatically unloading each inactive tab once
 * it sits unused for `browserTabKeepAliveIdleMinutes` (capped by
 * `browserTabKeepAliveLimit` to bound memory). Entries are always emitted in
 * stable `(session order, tab order)` so switching tabs or agents never
 * reorders or reloads a <webview> or live dev-site <iframe>.
 *
 * In 'off', 'recent', and 'all' modes, scopes strictly to `activeSession` via
 * `useBrowserTabMounting`.
 */
export function useMountedBrowserTabs(
	activeSession: Session | null,
	sessions: Session[]
): MountedBrowserTabEntry[] {
	const keepAlive = useSettingsStore((s) => s.browserTabKeepAlive);
	const keepAliveLimit = useSettingsStore((s) => s.browserTabKeepAliveLimit);
	const keepAliveIdleMinutes = useSettingsStore((s) => s.browserTabKeepAliveIdleMinutes);
	const idleMs = resolveIdleMs(keepAliveIdleMinutes);
	const pins = useCoworkingBrowserKeepAliveStore((s) => s.pins);

	const activeSessionTabIds = useBrowserTabMounting(activeSession);

	const effectiveSessions = useMemo(() => {
		if (!activeSession) return sessions;
		const idx = sessions.findIndex((s) => s.id === activeSession.id);
		if (idx === -1) return [activeSession, ...sessions];
		if (sessions[idx] === activeSession) return sessions;
		const next = sessions.slice();
		next[idx] = activeSession;
		return next;
	}, [activeSession, sessions]);

	const allLiveTabsKey = useMemo(
		() =>
			effectiveSessions
				.map((s) => `${s.id}:${(s.browserTabs ?? []).map((t) => t.id).join(',')}`)
				.join('|'),
		[effectiveSessions]
	);

	const activeSessionId = activeSession?.id ?? null;
	const isBrowserModeVisible = activeSession?.inputMode === 'ai';
	const activeVisibleTabId = isBrowserModeVisible
		? (activeSession?.activeBrowserTabId ?? null)
		: null;
	const activeGroupLeafKey = useMemo(
		() => getGroupBrowserLeafIds(activeSession).join(','),
		[activeSession?.activeGroupId, activeSession?.tabGroups]
	);

	const [crossIdleEntries, setCrossIdleEntries] = useState<IdleTabEntry[]>([]);
	const [crossTick, setCrossTick] = useState(0);

	useEffect(() => {
		if (keepAlive !== 'idle') {
			setCrossIdleEntries((prev) => (prev.length === 0 ? prev : []));
			return;
		}
		const now = Date.now();
		const liveOwnerByTabId = new Map<string, string>();
		for (const s of effectiveSessions) {
			for (const t of s.browserTabs ?? []) {
				liveOwnerByTabId.set(t.id, s.id);
			}
		}

		const visibleNow = new Set<string>();
		if (activeSessionId) {
			if (activeVisibleTabId && liveOwnerByTabId.get(activeVisibleTabId) === activeSessionId) {
				visibleNow.add(activeVisibleTabId);
			}
			if (isBrowserModeVisible && activeGroupLeafKey) {
				for (const id of activeGroupLeafKey.split(',')) {
					if (liveOwnerByTabId.get(id) === activeSessionId) {
						visibleNow.add(id);
					}
				}
			}
		}

		setCrossIdleEntries((prev) => {
			const nextMap = new Map<string, IdleTabEntry>();
			for (const entry of prev) {
				const owner = liveOwnerByTabId.get(entry.tabId);
				if (!owner || owner !== entry.sessionId) continue;
				if (entry.backgroundedAt !== null && now - entry.backgroundedAt >= idleMs) continue;
				if (visibleNow.has(entry.tabId)) {
					nextMap.set(entry.tabId, {
						...entry,
						lastUsedAt: now,
						backgroundedAt: null,
					});
				} else {
					nextMap.set(entry.tabId, {
						...entry,
						backgroundedAt: entry.backgroundedAt ?? now,
					});
				}
			}
			for (const tabId of visibleNow) {
				if (!nextMap.has(tabId) && activeSessionId) {
					nextMap.set(tabId, {
						sessionId: activeSessionId,
						tabId,
						lastUsedAt: now,
						backgroundedAt: null,
					});
				}
			}
			return [...nextMap.values()];
		});
	}, [
		keepAlive,
		activeSessionId,
		activeVisibleTabId,
		isBrowserModeVisible,
		activeGroupLeafKey,
		allLiveTabsKey,
		idleMs,
		effectiveSessions,
	]);

	// Schedule one timer for the earliest expiring cross-session background tab.
	useEffect(() => {
		if (keepAlive !== 'idle') return;
		const now = Date.now();
		let earliestDelay: number | null = null;
		for (const entry of crossIdleEntries) {
			if (entry.backgroundedAt === null) continue;
			const remaining = entry.backgroundedAt + idleMs - now;
			if (earliestDelay === null || remaining < earliestDelay) {
				earliestDelay = remaining;
			}
		}
		if (earliestDelay === null) return;
		const timer = setTimeout(
			() => {
				const expiredAt = Date.now();
				setCrossIdleEntries((prev) =>
					prev.filter((e) => e.backgroundedAt === null || expiredAt - e.backgroundedAt < idleMs)
				);
				setCrossTick((t) => t + 1);
			},
			Math.max(0, earliestDelay)
		);
		return () => clearTimeout(timer);
	}, [keepAlive, crossIdleEntries, idleMs, crossTick]);

	const mounted = useMemo<MountedBrowserTabEntry[]>(() => {
		if (!activeSession) return [];
		if (keepAlive !== 'idle') {
			const byId = new Map((activeSession.browserTabs ?? []).map((t) => [t.id, t]));
			const list: MountedBrowserTabEntry[] = [];
			for (const tabId of activeSessionTabIds) {
				const tab = byId.get(tabId);
				if (tab) list.push({ session: activeSession, tab });
			}
			return list;
		}

		const now = Date.now();
		const cap = Math.max(1, Math.floor(keepAliveLimit) || 10);
		const keptIds = new Set<string>();

		// Always keep the active session's active tab, tiled group leaves, and coworking pins.
		if (activeSession.activeBrowserTabId) keptIds.add(activeSession.activeBrowserTabId);
		if (activeGroupLeafKey) {
			for (const id of activeGroupLeafKey.split(',')) keptIds.add(id);
		}
		for (const id of activePinnedTabIds(pins)) keptIds.add(id);

		// Add all non-expired cross-session idle entries up to the cap (most recently used first).
		const validIdle = crossIdleEntries
			.filter((e) => e.backgroundedAt === null || now - e.backgroundedAt < idleMs)
			.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
		for (const entry of validIdle.slice(0, cap)) {
			keptIds.add(entry.tabId);
		}

		if (keptIds.size === 0) return [];

		// Emit in stable (session order, browserTab order) so React never reorders
		// <webview> or <iframe> DOM nodes across tab or agent switches.
		const result: MountedBrowserTabEntry[] = [];
		for (const session of effectiveSessions) {
			for (const tab of session.browserTabs ?? []) {
				if (keptIds.has(tab.id)) {
					result.push({ session, tab });
				}
			}
		}
		return result;
	}, [
		activeSession,
		keepAlive,
		keepAliveLimit,
		idleMs,
		activeSessionTabIds,
		activeGroupLeafKey,
		pins,
		crossIdleEntries,
		crossTick,
		effectiveSessions,
	]);

	// Keep the shared set in sync so CoworkingBackgroundBrowsers skips tabs
	// already kept warm inside MainPanelContent.
	useEffect(() => {
		mainPanelMountedTabIds.clear();
		for (const { tab } of mounted) {
			mainPanelMountedTabIds.add(tab.id);
		}
		return () => {
			mainPanelMountedTabIds.clear();
		};
	}, [mounted]);

	return mounted;
}
