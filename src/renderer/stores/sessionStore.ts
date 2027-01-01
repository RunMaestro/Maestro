/**
 * sessionStore - Zustand store for centralized session and group state management
 *
 * All session, group, active session, bookmark, worktree tracking, and
 * initialization states live here. Components subscribe to individual slices
 * via selectors to avoid unnecessary re-renders.
 *
 * Key advantages:
 * - Selector-based subscriptions: components only re-render when their slice changes
 * - No refs needed: store.getState() gives current state anywhere
 * - Works outside React: services and orchestrators can read/write store directly
 *
 * Can be used outside React via useSessionStore.getState() / useSessionStore.setState().
 */

import { create } from 'zustand';
import { resolve } from './utils';
import type { Session, Group, LogEntry, AITab, FilePreviewTab } from '../types';
import type { BrowserTab } from '../../shared/browserPage';
import { generateId } from '../utils/ids';
import { getActiveTab } from '../utils/tabHelpers';
import { hasRunnableQueueItem, isRunnableQueueItem } from '../utils/executionQueue';
import { isAgentWorking } from '../utils/sendMenu';
import { logger } from '../utils/logger';
import { persistActiveSessionId } from '../utils/activeSessionPersistence';
import { useUIStore } from './uiStore';
import {
	normalizeGroupHierarchy,
	removeGroupAndPromoteChildren,
	setGroupCollapsed as updateGroupCollapsed,
	setGroupParent as updateGroupParent,
} from '../../shared/groupHierarchy';
import { useContextTimelineStore } from './contextTimelineStore';
import { isBridgeTransportError } from '../../shared/bridgeError';
import { prependMergedContext } from '../../shared/maestro-lib/turns/prompt';
import { mapAgentAiTabs } from '../../shared/maestro-lib/translation/session';
import { forgetContextTimelineCaptures } from '../services/contextTimelineHydration';

// ============================================================================
// Store Types
// ============================================================================

export interface SessionStoreState {
	// Core entities
	sessions: Session[];
	groups: Group[];
	groupPersistenceBaseline: Group[];

	// Active session
	activeSessionId: string;

	// Initialization
	sessionsLoaded: boolean;
	initialLoadComplete: boolean;

	// Authoritative recovery retires state-event work from the previous inventory.
	sessionReconciliationGeneration: number;
	initialFileTreeReady: boolean;

	// True only once the group registry has been READ back successfully. Group
	// persistence is gated on it, because an empty in-memory registry means two
	// very different things - "this user has no groups" and "the registry could
	// not be read" - and only the second must never be written to disk.
	groupsLoaded: boolean;

	// True only once the session registry has been READ back successfully.
	// Distinct from `sessionsLoaded`, which is the splash-screen flag and is set
	// in a `finally` whether or not the read worked. The flush in
	// `useDebouncedPersistence` refuses to write while this is false, because
	// the alternative is writing an unread (empty) tree over every agent.
	sessionsReadOk: boolean;

	// Worktree tracking (prevents re-discovery of manually removed worktrees)
	removedWorktreePaths: Set<string>;

	// Navigation cycling position (for Cmd+J/K session cycling)
	cyclePosition: number;
}

export interface SessionStoreActions {
	// === Session CRUD ===

	/**
	 * Set the sessions array. Supports both direct value and functional updater
	 * to match React's setState signature (200+ call sites use the updater form).
	 */
	setSessions: (sessions: Session[] | ((prev: Session[]) => Session[])) => void;

	/** Add a single session to the end of the list. */
	addSession: (session: Session) => void;

	/** Remove a session by ID. */
	removeSession: (id: string) => void;

	/**
	 * Update a session by ID with a partial update or updater function.
	 * Skips state update if the session is not found or the updater returns the same reference.
	 */
	updateSession: (id: string, updates: SessionUpdater) => void;

	/**
	 * Update a specific AI tab on a session by ID with a partial update or updater function.
	 * Skips state update if the session/tab is not found or the updater returns the same reference.
	 */
	updateAiTab: (sessionId: string, tabId: string, updater: TabUpdater<AITab>) => void;

	/**
	 * Update the active AI tab of the active session with a partial update or updater function.
	 * No-op if there is no active session or active AI tab.
	 */
	updateActiveAiTab: (updater: TabUpdater<AITab>) => void;

	// === Active session ===

	/**
	 * Set the active session ID.
	 * Resets cycle position (so next Cmd+J/K starts fresh).
	 */
	setActiveSessionId: (id: string) => void;

	/**
	 * Set the active session ID from persisted state on startup.
	 * Updates local state only - does not write back to disk.
	 */
	hydrateActiveSessionId: (id: string) => void;

	/**
	 * Set the active session ID without resetting cycle position.
	 * Used internally by session cycling (Cmd+J/K).
	 */
	setActiveSessionIdInternal: (id: string | ((prev: string) => string)) => void;

	// === Groups ===

	/**
	 * Set the groups array. Supports both direct value and functional updater.
	 */
	setGroups: (groups: Group[] | ((prev: Group[]) => Group[])) => void;

	/** Add a single group. */
	addGroup: (group: Group) => void;

	/** Remove a group by ID. */
	removeGroup: (id: string) => void;

	/** Update a group by ID with a partial update. */
	updateGroup: (id: string, updates: Partial<Group>) => void;

	/** Move a group to the top level or below a valid root group. */
	setGroupParent: (groupId: string, parentGroupId: string | undefined) => void;

	/** Fold (`true`) or unfold (`false`) a group in the Left Bar. */
	setGroupCollapsed: (id: string, collapsed: boolean) => void;

	/** Toggle a group's collapsed state. */
	toggleGroupCollapsed: (id: string) => void;

	// === Initialization ===

	setSessionsLoaded: (loaded: boolean | ((prev: boolean) => boolean)) => void;
	setInitialLoadComplete: (complete: boolean | ((prev: boolean) => boolean)) => void;
	setGroupsLoaded: (loaded: boolean | ((prev: boolean) => boolean)) => void;
	setSessionsReadOk: (ok: boolean | ((prev: boolean) => boolean)) => void;
	setInitialFileTreeReady: (ready: boolean | ((prev: boolean) => boolean)) => void;

	// === Bookmarks ===

	/** Toggle the bookmark flag on a session. */
	toggleBookmark: (sessionId: string) => void;

	// === Worktree tracking ===

	/** Mark a worktree path as removed (prevents re-discovery during this session). */
	addRemovedWorktreePath: (path: string) => void;

	/** Replace the entire removed worktree paths set. */
	setRemovedWorktreePaths: (paths: Set<string> | ((prev: Set<string>) => Set<string>)) => void;

	// === Navigation ===

	setCyclePosition: (pos: number) => void;
	resetCyclePosition: () => void;

	// === Log management ===

	/**
	 * Add a log entry to a specific tab's logs (or active tab if no tabId provided).
	 * Used for slash commands, system messages, queued items, etc.
	 */
	addLogToTab: (
		sessionId: string,
		logEntry: Omit<LogEntry, 'id' | 'timestamp'> & { id?: string; timestamp?: number },
		tabId?: string
	) => void;
}

export type SessionUpdater = Partial<Session> | ((session: Session) => Session);
export type TabUpdater<T> = Partial<T> | ((tab: T) => T);

export type SessionStore = SessionStoreState & SessionStoreActions;

// ============================================================================
// Helpers
// ============================================================================

function applyPatch<T>(item: T, updater: Partial<T> | ((item: T) => T)): T {
	return typeof updater === 'function' ? updater(item) : { ...item, ...updater };
}

/**
 * Pure helper to update a single session by ID inside a sessions array.
 * Returns the original array reference when the session is not found or unchanged.
 */
export function mapSessionById(
	sessions: Session[],
	sessionId: string,
	updater: SessionUpdater
): Session[] {
	let changed = false;
	const next = sessions.map((session) => {
		if (session.id !== sessionId) return session;
		const updated = applyPatch(session, updater);
		if (updated !== session) changed = true;
		return updated;
	});
	return changed ? next : sessions;
}

/**
 * Pure helper to update a single tab by ID inside a tab array.
 * Returns the original array reference when the tab is not found or unchanged.
 */
export function mapSessionTab<T extends { id: string }>(
	tabs: T[],
	tabId: string,
	updater: TabUpdater<T>
): T[] {
	let changed = false;
	const nextTabs = tabs.map((tab) => {
		if (tab.id !== tabId) return tab;
		const updated = applyPatch(tab, updater);
		if (updated !== tab) changed = true;
		return updated;
	});
	return changed ? nextTabs : tabs;
}

// ============================================================================
// Store Implementation
// ============================================================================

export const useSessionStore = create<SessionStore>()((set, get) => ({
	// --- State ---
	sessions: [],
	groups: [],
	groupPersistenceBaseline: [],
	activeSessionId: '',
	sessionsLoaded: false,
	initialLoadComplete: false,
	sessionReconciliationGeneration: 0,
	initialFileTreeReady: false,
	groupsLoaded: false,
	sessionsReadOk: false,
	removedWorktreePaths: new Set(),
	cyclePosition: -1,

	// --- Actions ---

	// Session CRUD
	setSessions: (v) =>
		set((s) => {
			const newSessions = resolve(v, s.sessions);
			// Skip if same reference (no-op update)
			if (newSessions === s.sessions) return s;
			// Most delete flows (single-agent, group delete) filter the array and
			// call setSessions directly rather than removeSession, so prune the
			// context-timeline buffers of any agent that disappeared here. Guard on
			// length so the common update path (same count) pays nothing.
			if (newSessions.length < s.sessions.length) {
				const liveIds = new Set(newSessions.map((sess) => sess.id));
				for (const sess of s.sessions) {
					if (!liveIds.has(sess.id)) {
						useContextTimelineStore.getState().removeSession(sess.id);
						forgetContextTimelineCaptures(sess.id);
						pruneInFlightProviderHandoffsForSession(sess.id);
					}
				}
			}
			return { sessions: newSessions };
		}),

	addSession: (session) => set((s) => ({ sessions: [...s.sessions, session] })),

	removeSession: (id) =>
		set((s) => {
			const filtered = s.sessions.filter((session) => session.id !== id);
			// Skip if nothing was removed
			if (filtered.length === s.sessions.length) return s;
			// Drop the deleted agent's context-timeline buffer so it doesn't leak,
			// and main's raw capture log with it.
			useContextTimelineStore.getState().removeSession(id);
			forgetContextTimelineCaptures(id);
			pruneInFlightProviderHandoffsForSession(id);
			return { sessions: filtered };
		}),

	updateSession: (id, updates) => get().setSessions((prev) => mapSessionById(prev, id, updates)),

	updateAiTab: (sessionId, tabId, updater) =>
		get().updateSession(sessionId, (session) => {
			const tabs = session.aiTabs || [];
			const nextTabs = mapSessionTab(tabs, tabId, updater);
			return nextTabs === tabs ? session : { ...session, aiTabs: nextTabs };
		}),

	updateActiveAiTab: (updater) => {
		const session = selectActiveSession(get());
		if (!session) return;
		const activeTab = getActiveTab(session);
		if (!activeTab) return;
		get().updateAiTab(session.id, activeTab.id, updater);
	},

	// Active session
	setActiveSessionId: (id) => {
		set({ activeSessionId: id, cyclePosition: -1 });
		// Activating an agent through the public setter (clicks, external jumps)
		// clears the Starred/Group-Chat keyboard cursor so a stale non-agent
		// highlight never lingers. The cycle re-sets it afterward when it lands on
		// a starred row (see useCycleSession.activateVisualItem).
		useUIStore.getState().setSidebarExtraSelection(null);
		// Fire-and-forget: persist for restore on next launch. Not awaited - UI
		// state must update synchronously; if the write fails the only consequence
		// is the session won't be pre-selected on next launch (falls back to first
		// session). Routed through the helper because a web-desktop client keeps
		// its own focused agent rather than sharing the desktop's.
		persistActiveSessionId(id);
	},

	hydrateActiveSessionId: (id) => set({ activeSessionId: id, cyclePosition: -1 }),

	setActiveSessionIdInternal: (v) => {
		set((s) => ({ activeSessionId: resolve(v, s.activeSessionId) }));
	},

	// Groups
	setGroups: (v) =>
		set((s) => {
			const newGroups = normalizeGroupHierarchy(resolve(v, s.groups));
			if (newGroups === s.groups) return s;
			return { groups: newGroups };
		}),

	addGroup: (group) =>
		set((s) => ({
			groups: normalizeGroupHierarchy([...s.groups, group]),
		})),

	removeGroup: (id) =>
		set((s) => {
			const groups = removeGroupAndPromoteChildren(s.groups, id);
			if (groups.length === s.groups.length) return s;
			return { groups };
		}),

	updateGroup: (id, updates) =>
		set((s) => {
			const hasParentGroupUpdate = Object.prototype.hasOwnProperty.call(updates, 'parentGroupId');
			const { parentGroupId, ...otherUpdates } = updates;
			const groupsWithParentUpdate = hasParentGroupUpdate
				? updateGroupParent(s.groups, id, parentGroupId)
				: s.groups;

			if (Object.keys(otherUpdates).length === 0) {
				return groupsWithParentUpdate === s.groups ? s : { groups: groupsWithParentUpdate };
			}

			let found = false;
			const groups = groupsWithParentUpdate.map((group) => {
				if (group.id === id) {
					found = true;
					return { ...group, ...otherUpdates };
				}
				return group;
			});
			if (!found) return s;
			return { groups };
		}),

	setGroupParent: (groupId, parentGroupId) =>
		set((s) => {
			const groups = updateGroupParent(s.groups, groupId, parentGroupId);
			return groups === s.groups ? s : { groups };
		}),

	setGroupCollapsed: (id, collapsed) =>
		set((s) => {
			const groups = updateGroupCollapsed(s.groups, id, collapsed);
			return groups === s.groups ? s : { groups };
		}),

	toggleGroupCollapsed: (id) => {
		const group = get().groups.find((g) => g.id === id);
		if (group) get().setGroupCollapsed(id, !group.collapsed);
	},

	// Initialization
	setSessionsLoaded: (v) => set((s) => ({ sessionsLoaded: resolve(v, s.sessionsLoaded) })),
	setInitialLoadComplete: (v) =>
		set((s) => ({ initialLoadComplete: resolve(v, s.initialLoadComplete) })),
	setGroupsLoaded: (v) => set((s) => ({ groupsLoaded: resolve(v, s.groupsLoaded) })),
	setSessionsReadOk: (v) => set((s) => ({ sessionsReadOk: resolve(v, s.sessionsReadOk) })),
	setInitialFileTreeReady: (v) =>
		set((s) => ({ initialFileTreeReady: resolve(v, s.initialFileTreeReady) })),

	// Bookmarks
	toggleBookmark: (sessionId) =>
		get().updateSession(sessionId, (session) => ({
			...session,
			bookmarked: !session.bookmarked,
		})),

	// Worktree tracking
	addRemovedWorktreePath: (path) =>
		set((s) => {
			const newPaths = new Set(s.removedWorktreePaths);
			newPaths.add(path);
			return { removedWorktreePaths: newPaths };
		}),

	setRemovedWorktreePaths: (v) =>
		set((s) => ({
			removedWorktreePaths: resolve(v, s.removedWorktreePaths),
		})),

	// Navigation
	setCyclePosition: (pos) => set({ cyclePosition: pos }),
	resetCyclePosition: () => set({ cyclePosition: -1 }),

	// Log management
	addLogToTab: (sessionId, logEntry, tabId?) => {
		const entry: LogEntry = {
			id: logEntry.id || generateId(),
			timestamp: logEntry.timestamp || Date.now(),
			source: logEntry.source,
			text: logEntry.text,
			...(logEntry.images && { images: logEntry.images }),
			...(logEntry.delivered !== undefined && { delivered: logEntry.delivered }),
			...('aiCommand' in logEntry && logEntry.aiCommand && { aiCommand: logEntry.aiCommand }),
			// A queued command's card is written here (see agentStore). Its
			// stamps have to survive, or a failed dispatch cannot take the card
			// back out and nothing can tell which queued item the card is.
			...(logEntry.queuedItemId && { queuedItemId: logEntry.queuedItemId }),
			...(logEntry.forceParallel && { forceParallel: true }),
			...(logEntry.sentFrom && { sentFrom: logEntry.sentFrom }),
			...(logEntry.typed && { typed: logEntry.typed }),
		};

		get().updateSession(sessionId, (session) => {
			const targetTab = tabId
				? session.aiTabs.find((tab) => tab.id === tabId)
				: getActiveTab(session);

			if (!targetTab) {
				logger.error(
					'[addLogToTab] No target tab found - session has no aiTabs, this should not happen'
				);
				return session;
			}

			return {
				...session,
				aiTabs: mapSessionTab(session.aiTabs, targetTab.id, (tab) => ({
					...tab,
					logs: [...tab.logs, entry],
				})),
			};
		});
	},
}));

// ============================================================================
// Selector Helpers
// ============================================================================

/**
 * Select the active session object (derived from sessions + activeSessionId).
 * Falls back to first session if activeSessionId doesn't match, then null.
 *
 * @example
 * const activeSession = useSessionStore(selectActiveSession);
 */
export const selectActiveSession = (state: SessionStore): Session | null =>
	state.sessions.find((s) => s.id === state.activeSessionId) || state.sessions[0] || null;

/**
 * Select a specific session by ID.
 *
 * @example
 * const session = useSessionStore(selectSessionById('abc-123'));
 */
export const selectSessionById =
	(id: string) =>
	(state: SessionStore): Session | undefined =>
		state.sessions.find((s) => s.id === id);

/** Logical agents that need a decision, matching the Pianola dashboard badge. */
export const selectNeedsInputCount = (state: SessionStore): number =>
	state.sessions.filter(
		(session) => !session.isPianola && !session.parentSessionId && session.state === 'waiting_input'
	).length;

/**
 * Agents with a turn in flight right now (any tab), by the same test as the
 * Send menu. A switched-off Pianola is dormant, never working.
 */
export const selectWorkingAgentCount = (state: SessionStore): number =>
	state.sessions.filter((session) => !session.isPianola && isAgentWorking(session)).length;

export const selectIsAnySessionBusy = (state: SessionStore): boolean =>
	state.sessions.some((s) => s.state === 'busy');

/**
 * Whether any agent still has queued work that would actually run.
 *
 * `busy` only means a turn is in flight RIGHT NOW, and the dequeue is atomic:
 * `applyQueuedItemDispatch` flips the session to `busy` and drops the item from
 * the queue in one update. So between two queued turns the agent is genuinely
 * `idle` with the next item still sitting in `executionQueue`, and anything
 * gating on busy alone reads that gap as "all work finished" - draining a
 * five-item queue hits that gap four times.
 *
 * Paused items deliberately do NOT count as work: a held item keeps its position
 * but is invisible to every dispatch path, so it can never start on its own and
 * must not suppress an idle signal forever. That rule lives in
 * `hasRunnableQueueItem`; do not re-derive `!item.paused` at a call site.
 */
export const selectHasAnyRunnableQueuedWork = (state: SessionStore): boolean =>
	state.sessions.some((s) => hasRunnableQueueItem(s.executionQueue ?? []));

/** How many queued messages would run on their own on this computer, across every agent. */
export const selectRunnableQueuedCount = (state: SessionStore): number =>
	state.sessions.reduce(
		(count, s) => count + (s.executionQueue ?? []).filter(isRunnableQueueItem).length,
		0
	);

// ============================================================================
// Non-React Access
// ============================================================================

/**
 * Look up a session by ID from the live store (outside React).
 */
export function getSessionById(id: string | null | undefined): Session | undefined {
	if (!id) return undefined;
	return useSessionStore.getState().sessions.find((s) => s.id === id);
}

/**
 * Read the active session from the live store (outside React).
 * Falls back to the first session if activeSessionId doesn't match, then null.
 */
export function getActiveSession(): Session | null {
	return selectActiveSession(useSessionStore.getState());
}

/**
 * Look up a specific AI tab on a session from the live store (outside React).
 */
export function getSessionAiTab(
	sessionId: string | null | undefined,
	tabId: string | null | undefined
): AITab | undefined {
	if (!sessionId || !tabId) return undefined;
	return getSessionById(sessionId)?.aiTabs?.find((t) => t.id === tabId);
}

/**
 * Patch a session by ID with a shallow `Partial<Session>` or updater outside React.
 */
export function updateSession(sessionId: string, updates: SessionUpdater): void {
	useSessionStore.getState().updateSession(sessionId, updates);
}

/**
 * Update a session by ID using a mapper function.
 * Convenience helper for call sites that need a full session -> session transform
 * rather than just a Partial<Session> update.
 *
 * Operates directly on the store outside of React - safe to call from callbacks.
 *
 * @example
 * updateSessionWith(activeSession.id, (s) => ({ ...s, batchRunnerPrompt: prompt }));
 */
export function updateSessionWith(sessionId: string, updater: (session: Session) => Session): void {
	useSessionStore.getState().updateSession(sessionId, updater);
}

type SessionTabListKey = 'aiTabs' | 'filePreviewTabs' | 'browserTabs';

function updateSessionTabList<K extends SessionTabListKey>(
	sessionId: string,
	key: K,
	tabId: string,
	updater: TabUpdater<NonNullable<Session[K]>[number]>
): void {
	useSessionStore.getState().updateSession(sessionId, (s) => {
		const tabs = (s[key] || []) as NonNullable<Session[K]>[number][];
		const nextTabs = mapSessionTab(tabs, tabId, updater);
		return nextTabs === tabs ? s : { ...s, [key]: nextTabs };
	});
}

/**
 * Update a specific AI tab within a session using a partial update or mapper function.
 * Operates directly on the store outside of React - safe to call from callbacks.
 *
 * @example
 * updateAiTab(sessionId, tabId, { autoSendOnActivate: false });
 * updateAiTab(sessionId, tabId, (tab) => ({ ...tab, autoSendOnActivate: false }));
 */
export function updateAiTab(sessionId: string, tabId: string, updater: TabUpdater<AITab>): void {
	useSessionStore.getState().updateAiTab(sessionId, tabId, updater);
}

/**
 * Update the active AI tab of the active session using a partial update or mapper function.
 * No-op if there is no active session or active AI tab.
 */
export function updateActiveAiTab(updater: TabUpdater<AITab>): void {
	useSessionStore.getState().updateActiveAiTab(updater);
}

/**
 * Update a specific file preview tab within a session using a partial update or mapper function.
 * The file-tab counterpart to {@link updateAiTab}.
 */
export function updateFileTab(
	sessionId: string,
	tabId: string,
	updater: TabUpdater<FilePreviewTab>
): void {
	updateSessionTabList(sessionId, 'filePreviewTabs', tabId, updater);
}

/**
 * Update a specific browser tab within a session using a partial update or mapper function.
 * The browser-tab counterpart to {@link updateAiTab}.
 */
export function updateBrowserTab(
	sessionId: string,
	tabId: string,
	updater: TabUpdater<BrowserTab>
): void {
	updateSessionTabList(sessionId, 'browserTabs', tabId, updater);
}

/**
 * Update an AI tab wherever its agent keeps it: the open tab, or every kept copy
 * of one that was closed or snoozed, so none of them comes back out of date.
 */
function updateKeptAiTab(sessionId: string, tabId: string, update: (tab: AITab) => AITab): void {
	if (getSessionAiTab(sessionId, tabId)) {
		updateAiTab(sessionId, tabId, update);
		return;
	}
	updateSessionWith(sessionId, (session) => ({
		...session,
		...mapAgentAiTabs(session, (tab: AITab) => (tab.id === tabId ? update(tab) : tab)),
	}));
}

/** The AI tab a message is sent from: the open tab, or one closed with a message still queued. */
function getSendingAiTab(sessionId: string, tabId: string): AITab | undefined {
	return (
		getSessionAiTab(sessionId, tabId) ??
		getSessionById(sessionId)?.orphanedThinkingTabs?.find((orphan) => orphan.id === tabId)
	);
}

/**
 * Prepend a tab's `pendingMergedContext` (set by merge, Send to Agent, and
 * session-not-found recovery) to the prompt about to be spawned, and clear it
 * so it is sent exactly once.
 *
 * Every spawn path must call this - the direct send AND the queue drain. A
 * send that lands in the execution queue used to dispatch through
 * `processQueuedItem`, which never read the context: the prompt went out bare
 * and the context sat on the tab until some later, unrelated message.
 *
 * A tab closed with a message still queued sends it from `orphanedThinkingTabs`,
 * so its context is taken from there. `mergedContext` is what a spawn that fails hands
 * to `restorePendingMergedContext`.
 *
 * Reads the live store, so it is safe to call from async spawn code.
 */
export function takePendingMergedContext(
	sessionId: string,
	tabId: string,
	prompt: string
): { prompt: string; mergedContext?: string } {
	const context = getSendingAiTab(sessionId, tabId)?.pendingMergedContext;
	if (!context) return { prompt };
	updateKeptAiTab(sessionId, tabId, (kept) => ({ ...kept, pendingMergedContext: undefined }));
	return { prompt: prependMergedContext(prompt, context), mergedContext: context };
}

/**
 * Put a taken merged context back when its turn did not start. A newer one on the tab stays.
 * The tab may have been closed or snoozed while the spawn was pending; then its kept copies get
 * the context, so it is there when the tab comes back.
 * Pass the failure as `error`: when the host may have run the turn all the same, the context stays
 * spent, or the next message would send it a second time.
 */
export function restorePendingMergedContext(
	sessionId: string,
	tabId: string,
	context: string | undefined,
	error?: unknown
): void {
	if (!context || (isBridgeTransportError(error) && error.submission === 'unknown')) return;
	updateKeptAiTab(sessionId, tabId, (tab) =>
		tab.pendingMergedContext ? tab : { ...tab, pendingMergedContext: context }
	);
}

const inFlightProviderHandoffs = new Map<string, NonNullable<AITab['pendingProviderHandoff']>>();

function handoffKey(sessionId: string, tabId: string): string {
	return `${sessionId}:${tabId}`;
}

function pruneInFlightProviderHandoffsForSession(sessionId: string): void {
	const prefix = `${sessionId}:`;
	for (const key of inFlightProviderHandoffs.keys()) {
		if (key.startsWith(prefix)) {
			inFlightProviderHandoffs.delete(key);
		}
	}
}

/** Test-only helper to inspect in-flight provider handoff map size. */
export function __getInFlightProviderHandoffCountForTests(): number {
	return inFlightProviderHandoffs.size;
}

/**
 * Peek a tab's destination-bound `pendingProviderHandoff` without clearing it yet.
 * Used by managed queue dispatches so the persisted tab still holds the handoff
 * while main-process spawn intent verification reads it from disk.
 */
export function peekPendingProviderHandoff(
	sessionId: string,
	tabId: string,
	targetProvider: Session['toolType'],
	prompt: string
): { prompt: string; claimed?: NonNullable<AITab['pendingProviderHandoff']> } {
	const handoff = getSendingAiTab(sessionId, tabId)?.pendingProviderHandoff;
	if (!handoff || handoff.toProvider !== targetProvider) {
		return { prompt };
	}
	return { prompt: prependMergedContext(prompt, handoff.context), claimed: handoff };
}

/**
 * Consume a previously peeked `pendingProviderHandoff` after a managed spawn has
 * been accepted, recording it as in-flight so a failed turn still restores it.
 */
export function consumePendingProviderHandoff(
	sessionId: string,
	tabId: string,
	expected: NonNullable<AITab['pendingProviderHandoff']> | undefined
): void {
	if (!expected) return;
	const current = getSendingAiTab(sessionId, tabId)?.pendingProviderHandoff;
	if (
		!current ||
		current.toProvider !== expected.toProvider ||
		current.fromProvider !== expected.fromProvider ||
		current.context !== expected.context
	) {
		return;
	}
	updateKeptAiTab(sessionId, tabId, (tab) => ({ ...tab, pendingProviderHandoff: undefined }));
	inFlightProviderHandoffs.set(handoffKey(sessionId, tabId), expected);
}

/**
 * Claim a tab's destination-bound `pendingProviderHandoff` (queued by an inline
 * mid-thread CLI switch) when sending to `targetProvider`.
 *
 * Never wipes a handoff targeting a different provider (so a stale send racing
 * with a provider switch cannot destroy the newer switch's context). Records the
 * claimed handoff as in-flight so it can be restored if spawn fails OR if the
 * first turn on the destination CLI exits with an error before receiving an
 * `agentSessionId`.
 */
export function takePendingProviderHandoff(
	sessionId: string,
	tabId: string,
	targetProvider: Session['toolType'],
	prompt: string
): { prompt: string; claimed?: NonNullable<AITab['pendingProviderHandoff']> } {
	const peeked = peekPendingProviderHandoff(sessionId, tabId, targetProvider, prompt);
	if (!peeked.claimed) return { prompt };
	consumePendingProviderHandoff(sessionId, tabId, peeked.claimed);
	return peeked;
}

/**
 * Put a claimed provider handoff back when its turn did not start or failed. A newer one on the
 * tab stays. A tab closed or snoozed meanwhile gets it in its kept copies, as in
 * {@link restorePendingMergedContext}.
 */
export function restorePendingProviderHandoff(
	sessionId: string,
	tabId: string,
	claimed: NonNullable<AITab['pendingProviderHandoff']> | undefined
): void {
	if (!claimed) return;
	const key = handoffKey(sessionId, tabId);
	if (inFlightProviderHandoffs.get(key) === claimed) {
		inFlightProviderHandoffs.delete(key);
	}
	const session = getSessionById(sessionId);
	if (!session || session.toolType !== claimed.toProvider) return;
	updateKeptAiTab(sessionId, tabId, (tab) =>
		tab.pendingProviderHandoff ? tab : { ...tab, pendingProviderHandoff: claimed }
	);
}

/**
 * Settle an in-flight provider handoff when its turn exits. If the turn failed,
 * restore the handoff (for both fresh and resumed sessions) so an automatic
 * retry or follow-up message still carries the unseen prior thread context.
 */
export function settleInFlightProviderHandoff(
	sessionId: string,
	tabId: string,
	succeeded: boolean
): void {
	const key = handoffKey(sessionId, tabId);
	const claimed = inFlightProviderHandoffs.get(key);
	inFlightProviderHandoffs.delete(key);
	if (!succeeded) restorePendingProviderHandoff(sessionId, tabId, claimed);
}
