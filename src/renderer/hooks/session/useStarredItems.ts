/**
 * useStarredItems - single source of truth for the Left Bar "Starred Sessions"
 * section.
 *
 * Previously the starred list (open starred AI tabs + closed/named starred
 * sessions loaded async from disk) and its activation handler were computed
 * locally inside SessionList.tsx. Keyboard navigation lives in App.tsx and
 * could not see that list, so Cmd+[ / Cmd+] cycling skipped starred sessions
 * entirely. Lifting it here lets the render (SessionList) and the cycle
 * (cycleSession / useCycleSession) consume one owner.
 *
 * Reads sessions + showStarredSessionsSection directly from the stores; takes
 * the cross-agent jump + confirmation primitives (which originate in App) as
 * deps.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { isWebDesktop } from '../../utils/runtimeContext';
import { isPhoneLayout } from '../ui/useViewportBreakpoint';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { updateSessionWith } from '../../stores/sessionStore';
import { focusAiTabInSession, getTabDisplayName } from '../../utils/tabHelpers';
import { onStarredSessionsChanged, persistSessionStarred } from '../../utils/starredSessions';
import { captureException } from '../../utils/sentry';
import { filterSessionsVisibleInSidebar } from '../../utils/sessionVisibility';
import { canonicalJson } from '../../../shared/canonicalJson';
import { memoizeByIdentity } from '../../../shared/memoizeByIdentity';
import { resolveTabProvider } from '../../utils/providerTabSessions';
import { collectSnoozedAiTabs } from '../../utils/snoozeHelpers';
import type { AITab, Session } from '../../types';

// ============================================================================
// Star/open-tab signature
// ============================================================================

// Cached per object: the store runs this on every update, and agents here hold
// hundreds of hidden tabs. Only an agent or tab that was replaced is read again.
const tabStarSignature = memoizeByIdentity((tab: AITab) =>
	canonicalJson([
		tab.id,
		tab.starred ?? false,
		tab.hasUnread ?? false,
		tab.tabProvider ?? null,
		tab.pendingTranslation ?? null,
		tab.agentSessionId ?? null,
		Object.entries(tab.providerSessions ?? {}).map(([provider, slot]) => [
			provider,
			slot?.agentSessionId ?? null,
		]),
		getTabDisplayName(tab),
	])
);

const agentStarSignature = memoizeByIdentity((sess: Session) => {
	const tabs = (sess.aiTabs ?? []).map((tab) => tabStarSignature(tab)).join(',');
	return `${sess.id}|${sess.name}|${sess.toolType}|${sess.projectRoot}|${Object.keys(
		sess.providerOverrides ?? {}
	)
		.sort()
		.join(',')}|${tabs}`;
});

// ============================================================================
// Types
// ============================================================================

/**
 * A single row in the "Starred Sessions" section. `open` rows are starred AI
 * tabs of currently-loaded agents (activation just focuses the tab). `closed`
 * rows are starred named sessions on disk whose conversation is not open
 * (activation resumes them against their owning agent, and may have aged out).
 */
export type StarredItem =
	| {
			kind: 'open';
			key: string;
			displayName: string;
			agentName: string;
			parentSessionId: string;
			tabId: string;
			/** The tab holds a reply the user has not seen (drawn as the agent-row red dot). */
			hasUnread: boolean;
	  }
	| {
			kind: 'closed';
			key: string;
			displayName: string;
			agentName: string;
			parentSessionId: string;
			agentId: string;
			agentSessionId: string;
			projectPath: string;
			sessionName: string;
	  };

export interface UseStarredItemsDeps {
	/**
	 * Jump to a closed/named starred session, switching to its owning agent and
	 * resuming. Resolves to `false` when the conversation has aged out so we can
	 * offer to remove the now-dangling star.
	 */
	onJumpToStarredSession?: (
		agentId: string,
		projectPath: string,
		agentSessionId: string,
		sessionName: string,
		parentSessionId: string
	) => Promise<boolean>;
	/** Confirmation dialog used to offer removing an aged-out star. */
	showConfirmation?: (message: string, onConfirm: () => void | Promise<void>) => void;
	/**
	 * Multi-window: restrict the Starred section to agents THIS window owns, keyed
	 * on each item's `parentSessionId` (the owning agent). So each window's Starred
	 * list - and the Cmd+[/] cycling that shares this list - reflects only the
	 * agents visible in it. Omitted / returns true outside a WindowProvider
	 * (single-window app, web, isolation tests), leaving the list unscoped.
	 */
	ownsSession?: (sessionId: string) => boolean;
}

export interface UseStarredItemsReturn {
	/** Combined open + closed starred rows, sorted by display name. */
	starredItems: StarredItem[];
	/** Activate a starred row (focus its tab, or resume a closed session). */
	activateStarredItem: (item: StarredItem) => Promise<void>;
}

/** A starred session on disk, as the closed/named cache holds it. */
interface StarredNamedSession {
	agentId: string;
	agentSessionId: string;
	projectPath: string;
	sessionName: string;
	lastActivityAt?: number;
}

// ============================================================================
// Helpers
// ============================================================================

const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/**
 * The loaded agent a closed starred session resumes against: one in its folder that runs its
 * provider or has a tab or settings for it, else any agent in the folder.
 */
function findParentAgent(sessions: Session[], closed: StarredNamedSession): Session | undefined {
	return (
		sessions.find(
			(s) =>
				normalizePath(s.projectRoot) === normalizePath(closed.projectPath) &&
				(s.toolType === closed.agentId ||
					s.aiTabs?.some(
						(t) =>
							resolveTabProvider(t, s) === closed.agentId ||
							t.providerSessions?.[
								closed.agentId as keyof NonNullable<typeof t.providerSessions>
							] !== undefined
					) ||
					s.providerOverrides?.[closed.agentId as keyof NonNullable<typeof s.providerOverrides>] !==
						undefined)
		) ?? sessions.find((s) => normalizePath(s.projectRoot) === normalizePath(closed.projectPath))
	);
}

/** Whether a starred tab lost the provider session its star was written to. */
const isUnlinkedStar = (tab: AITab) => !!tab.starred && !!tab.name && !tab.agentSessionId;

/**
 * Starred tabs that lost their provider session id, paired with the closed
 * session on disk that is the same conversation.
 *
 * - Local Claude agents only: that resume restores Maestro's copy of a deleted
 *   transcript, so the id is good even when Claude no longer has the file.
 * - Not when another agent uses the same folder. The listing knows the folder a
 *   session ran in, not the agent, so the match could be the other agent's
 *   conversation: open in another window, or parked under another provider.
 * - One starred tab and one closed session with that name in the agent. Anything
 *   else is a guess.
 * - Not a tab with a session parked under another provider: a provider switch
 *   cleared its id on purpose, and its star belongs to that other session.
 */
function findTabsToRelink(
	sessions: Session[],
	closedSessions: StarredNamedSession[]
): Array<{ parentSessionId: string; tabId: string; agentSessionId: string }> {
	return sessions.flatMap((session) => {
		const tabs = session.aiTabs ?? [];
		const unlinked = tabs.filter(isUnlinkedStar);
		if (unlinked.length === 0) return [];
		if (session.toolType !== 'claude-code' || session.sessionSshRemoteConfig?.enabled) return [];
		const folder = normalizePath(session.projectRoot);
		if (sessions.some((s) => s !== session && normalizePath(s.projectRoot) === folder)) return [];
		// A session another tab already holds, asleep or not, is that tab's.
		const heldIds = new Set(
			[...tabs, ...(session.snoozedTabs ?? []).flatMap(collectSnoozedAiTabs)].map(
				(t) => t.agentSessionId
			)
		);
		const closed = closedSessions.filter(
			(c) => !heldIds.has(c.agentSessionId) && findParentAgent(sessions, c)?.id === session.id
		);
		return unlinked.flatMap((tab) => {
			if (tab.state === 'busy' || tab.awaitingSessionId) return [];
			if (resolveTabProvider(tab, session) !== 'claude-code') return [];
			if (Object.values(tab.providerSessions ?? {}).some((slot) => slot?.agentSessionId)) return [];
			if (tabs.some((t) => t !== tab && t.starred && t.name === tab.name)) return [];
			const matches = closed.filter((c) => c.sessionName === tab.name);
			if (matches.length !== 1) return [];
			return [
				{
					parentSessionId: session.id,
					tabId: tab.id,
					agentSessionId: matches[0].agentSessionId,
				},
			];
		});
	});
}

// ============================================================================
// Hook
// ============================================================================

export function useStarredItems(deps: UseStarredItemsDeps): UseStarredItemsReturn {
	const { onJumpToStarredSession, showConfirmation, ownsSession } = deps;

	// PERF: Star/open-tab signature only - streaming log/token flushes must not wake
	// App via this hook. List builders read sessions at memo/event time via getState().
	const starredOpenSignature = useSessionStore((s) =>
		s.sessions.map((sess) => agentStarSignature(sess)).join('\n')
	);
	const sessionCount = useSessionStore((s) => s.sessions.length);
	const showStarredSessionsSection = useSettingsStore((s) => s.showStarredSessionsSection);
	const leftSidebarOpen = useUIStore((s) => s.leftSidebarOpen);
	const prevSidebarOpenRef = useRef(leftSidebarOpen);
	// On web-desktop, defer scanning all closed/named sessions off the critical
	// cold-boot path (500ms+ host disk scan) until 3s after mount, or immediately
	// if a phone user actively opens the drawer after initial collapse.
	const [webBootReady, setWebBootReady] = useState(() => !isWebDesktop());
	useEffect(() => {
		const openedByUser = leftSidebarOpen && !prevSidebarOpenRef.current;
		prevSidebarOpenRef.current = leftSidebarOpen;
		if (webBootReady) return;
		if (openedByUser && isPhoneLayout()) {
			setWebBootReady(true);
			return;
		}
		const timer = setTimeout(() => setWebBootReady(true), 3000);
		return () => clearTimeout(timer);
	}, [webBootReady, leftSidebarOpen]);
	// Pianola survives in the store while its Encore flag is off; a star inside it
	// must not resurface the hidden agent in the Starred section (or in the
	// Cmd+[ / Cmd+] order that shares this list).
	const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures?.pianola);

	// Closed/named starred sessions are loaded lazily from disk (the parent agent
	// may not even be open). Cached here and refreshed when the agent list changes
	// or any star toggles, so the section stays in sync without a reload.
	const [starredNamedSessions, setStarredNamedSessions] = useState<StarredNamedSession[]>([]);

	const loadStarredNamedSessions = useCallback(async () => {
		if (!showStarredSessionsSection) return;
		try {
			const all = await window.maestro.agentSessions.getAllNamedSessions();
			setStarredNamedSessions(
				all
					.filter((s) => s.starred === true)
					.map((s) => ({
						agentId: s.agentId,
						agentSessionId: s.agentSessionId,
						projectPath: s.projectPath,
						sessionName: s.sessionName,
						lastActivityAt: s.lastActivityAt,
					}))
			);
		} catch (err) {
			captureException(err, { extra: { context: 'useStarredItems.loadStarredNamedSessions' } });
		}
	}, [showStarredSessionsSection]);

	// Refresh the closed/named cache when the agent count changes (a new session
	// may have been starred) and whenever any star toggles anywhere in the app
	// (so unstarring removes the row immediately instead of leaving a stale
	// closed twin behind).
	useEffect(() => {
		if (!webBootReady) return;
		void loadStarredNamedSessions();
	}, [loadStarredNamedSessions, sessionCount, webBootReady]);
	useEffect(
		() => onStarredSessionsChanged(() => void loadStarredNamedSessions()),
		[loadStarredNamedSessions]
	);

	// A starred tab can lose its session id while the star stays on the session it
	// had (an account switch after the provider deleted the transcript). Give the
	// tab its session back, so it is one row and its next message resumes the
	// conversation instead of starting an empty one.
	//
	// Runs only on a fresh disk listing, never on a tab change: a session the
	// provider has just reported missing can still be in the cached list, and
	// putting its id back would fail the next message the same way. Ownership is
	// read through a ref for that reason: moving an agent between windows must not
	// run this against the cached list.
	const ownsSessionRef = useRef(ownsSession);
	ownsSessionRef.current = ownsSession;
	useEffect(() => {
		const { sessions } = useSessionStore.getState();
		for (const link of findTabsToRelink(sessions, starredNamedSessions)) {
			if (ownsSessionRef.current?.(link.parentSessionId) === false) continue;
			updateSessionWith(link.parentSessionId, (s) => ({
				...s,
				aiTabs: s.aiTabs.map((t) =>
					t.id === link.tabId && isUnlinkedStar(t)
						? { ...t, agentSessionId: link.agentSessionId }
						: t
				),
			}));
		}
	}, [starredNamedSessions]);

	// Combine open starred AI tabs with closed starred named sessions into the
	// flat list rendered by the "Starred Sessions" Left Bar section.
	const starredItems = useMemo<StarredItem[]>(() => {
		if (!showStarredSessionsSection) return [];
		const sessions = filterSessionsVisibleInSidebar(useSessionStore.getState().sessions, {
			pianolaEnabled,
		});
		const items: StarredItem[] = [];
		// Suppress a closed/named row whenever its conversation is already open as a
		// tab, regardless of that tab's star state. Tracking every open tab's
		// agentSessionId (not just starred ones) prevents a restored session from
		// rendering twice - once as the open tab and once as its lingering closed
		// twin - which is the duplication seen when restoring an aged-out star.
		const openAgentSessionIds = new Set<string>();
		// The same tab can also outlive its session: once it moves on to a new one,
		// the old session keeps its star and name on disk. Within one agent, an open
		// starred tab therefore stands for every closed session with its name, and a
		// tab that lost its session yields to an open tab that still has one.
		const openStarNames = new Set<string>();
		const nameKey = (parentSessionId: string, name: string) => `${parentSessionId}\n${name}`;
		for (const s of sessions) {
			if (!s.aiTabs) continue;
			const linkedNames = new Set(
				s.aiTabs.filter((t) => t.starred && t.agentSessionId).map((t) => t.name)
			);
			for (const t of s.aiTabs) {
				const provider = resolveTabProvider(t, s);
				const slots = { ...t.providerSessions, [provider]: t };
				for (const [owner, slot] of Object.entries(slots)) {
					if (slot?.agentSessionId)
						openAgentSessionIds.add(
							canonicalJson([owner, normalizePath(s.projectRoot), slot.agentSessionId])
						);
				}
				if (!t.starred) continue;
				if (t.name) openStarNames.add(nameKey(s.id, t.name));
				if (isUnlinkedStar(t) && linkedNames.has(t.name)) continue;
				items.push({
					kind: 'open',
					key: `open:${s.id}:${t.id}`,
					displayName: getTabDisplayName(t),
					agentName: s.name,
					parentSessionId: s.id,
					tabId: t.id,
					hasUnread: !!t.hasUnread,
				});
			}
		}
		for (const closed of starredNamedSessions) {
			if (
				openAgentSessionIds.has(
					canonicalJson([closed.agentId, normalizePath(closed.projectPath), closed.agentSessionId])
				)
			)
				continue;
			const parent = findParentAgent(sessions, closed);
			if (!parent || openStarNames.has(nameKey(parent.id, closed.sessionName))) continue;
			items.push({
				kind: 'closed',
				key: `closed:${parent.id}:${closed.agentId}:${closed.agentSessionId}`,
				displayName: closed.sessionName,
				agentName: parent.name,
				parentSessionId: parent.id,
				agentId: closed.agentId,
				agentSessionId: closed.agentSessionId,
				projectPath: closed.projectPath,
				sessionName: closed.sessionName,
			});
		}
		// Multi-window: keep only starred rows whose owning agent (parentSessionId)
		// belongs to this window. `ownsSession` is null-safe true outside a
		// WindowProvider, so the single-window list is unchanged.
		const scoped = ownsSession ? items.filter((i) => ownsSession(i.parentSessionId)) : items;
		scoped.sort((a, b) => a.displayName.localeCompare(b.displayName));
		return scoped;
		// starredOpenSignature pins star/open-tab fields without a full sessions[] sub.
	}, [
		showStarredSessionsSection,
		starredOpenSignature,
		starredNamedSessions,
		ownsSession,
		pianolaEnabled,
	]);

	const activateStarredItem = useCallback(
		async (item: StarredItem) => {
			// Dismiss any active group chat first. App gates the group chat view on a
			// truthy activeGroupChatId and renders it on top of the session view, so
			// setting activeSessionId alone leaves the group chat covering everything
			// and the click appears to do nothing. Agent-row clicks clear it via a
			// wrapper (SessionList); mirror that here so both the open (early-return)
			// and closed paths navigate out of group chat. See issue #1175.
			useGroupChatStore.getState().setActiveGroupChatId(null);
			useSessionStore.getState().setActiveSessionId(item.parentSessionId);
			if (item.kind === 'open') {
				// focusAiTabInSession, not a hand-rolled patch: a starred tab that has
				// been folded into a tiled group has no standalone chip, so setting
				// activeTabId alone left the panel on whatever was showing (or rendered
				// the tab as a dedicated view outside its group). The shared transform
				// activates the owning group and focuses that tab's PANE instead, and
				// reveals a hidden tab on the way.
				updateSessionWith(item.parentSessionId, (s) => focusAiTabInSession(s, item.tabId));
				return;
			}
			// Closed session: ask the owning agent to resume it. If it can't be
			// loaded the conversation has aged out (no longer on disk), so offer to
			// remove the now-dangling star instead of silently doing nothing.
			const opened = await onJumpToStarredSession?.(
				item.agentId,
				item.projectPath,
				item.agentSessionId,
				item.sessionName,
				item.parentSessionId
			);
			if (opened === false) {
				showConfirmation?.(
					`"${item.sessionName}" is no longer available. It has aged out and its conversation could not be loaded. Remove the star?`,
					async () => {
						await persistSessionStarred(item, false);
						// Drop it from the local list so the section updates immediately.
						setStarredNamedSessions((prev) =>
							prev.filter(
								(s) =>
									!(
										s.agentId === item.agentId &&
										s.agentSessionId === item.agentSessionId &&
										s.projectPath === item.projectPath
									)
							)
						);
					}
				);
			}
		},
		[onJumpToStarredSession, showConfirmation]
	);

	return { starredItems, activateStarredItem };
}
