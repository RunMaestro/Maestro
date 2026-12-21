/**
 * WindowContext
 *
 * Teaches the renderer that it is one of several windows. Every window learns
 * its own identity (`windowId` / `isMainWindow`) and the set of agents
 * (sessions) whose tab strips belong to it (`sessionIds` / `activeSessionId`).
 *
 * Identity comes from two sources:
 *   - `isMainWindow` and the initial `windowId` are read synchronously from the
 *     `?windowId=` query param the main process appends to a secondary window's
 *     entry URL (`buildEntryUrl` in `app-lifecycle/window-manager.ts`). The
 *     primary window loads the bare URL with no param, so a missing param means
 *     "this is the primary window".
 *   - Owned agents are hydrated from the main-process {@link WindowRegistry} via
 *     `window.maestro.windows.getState()`.
 *
 * Single-window-per-agent invariant: an agent lives in exactly one window.
 * `openSession` therefore focuses the owning window instead of stealing an
 * agent that already lives elsewhere.
 *
 * Staying in sync: the main process broadcasts `windows:sessionMoved` to every
 * window whenever session ownership changes (`WindowRegistry.moveSession` /
 * `setSessionsForWindow`). This provider subscribes via
 * `window.maestro.windows.onSessionMoved` and re-runs `hydrate` on each
 * broadcast, so a window's scoped agents and the Left Bar's cross-window badges
 * follow an agent entering or leaving any window.
 */

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from 'react';
import { formatWindowTitle, type WindowInfo } from '../../shared/window-types';
import type { WindowCommandResult } from '../../shared/windowCommands';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import { selectNeedsInputCount, useSessionStore } from '../stores/sessionStore';
import { notifyToast } from '../stores/notificationStore';
import { selectGroupsPlusEnabled, useSettingsStore } from '../stores/settingsStore';
import { collectGroupAgentIds } from '../utils/windowTargets';
import { runRemoteWindowCommand } from '../services/windowCommands';
import { isWebDesktop } from '../utils/runtimeContext';
import { projectStationSidebar, stationRemoteOfGroup } from '../hooks/federation/useStationSidebar';
import { useFederationStationStore } from '../services/federationStations';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import type { Session } from '../types';

/**
 * Reads the `windowId` query param from the renderer URL. Returns `null` for
 * the primary window (which loads without the param) or when there is no DOM.
 */
function readWindowIdParam(): string | null {
	if (typeof window === 'undefined') return null;
	try {
		return new URLSearchParams(window.location.search).get('windowId');
	} catch {
		return null;
	}
}

/**
 * The agents scoped to a window plus which one is focused. Kept as one piece of
 * state so the active agent always stays consistent with the owned set (e.g.
 * when a tab closes).
 */
interface WindowScope {
	sessionIds: string[];
	activeSessionId: string | null;
}

export interface WindowContextValue {
	/** This window's stable ID. `null` only briefly before the first hydrate. */
	windowId: string | null;
	/** True for the primary window (loaded without a `windowId` param). */
	isMainWindow: boolean;
	/**
	 * This window's own 1-based number in registry order (primary = 1), matching
	 * the Left Bar's WindowBadge numbering. Drives the OS window-title badge so
	 * users can tell windows apart in Cmd+Tab / Mission Control. `null` only
	 * briefly before the first hydrate populates the window list (a secondary
	 * knows it is not the primary but not yet its position).
	 */
	windowNumber: number | null;
	/** Agent (session) IDs whose tab strips belong to THIS window. */
	sessionIds: string[];
	/** The agent currently focused in this window, or `null` when it owns none. */
	activeSessionId: string | null;
	/**
	 * Whether THIS window should surface the given agent's tab strip. The primary
	 * window is the catch-all owner (every agent no secondary window has claimed);
	 * a secondary window owns exactly the agents in its scoped `sessionIds`. The
	 * main tab bar uses this to scope which agent's tabs it renders.
	 */
	ownsSession: (sessionId: string) => boolean;
	/**
	 * If the given agent is currently surfaced by a DIFFERENT window than this
	 * one, returns that window's id plus its human-facing number (1-based, primary
	 * = 1, in registry order). Returns `null` when this window already surfaces the
	 * agent (or nothing is hydrated yet). Drives the Left Bar's "open in window N"
	 * badge and routes a row click to focus that window instead of stealing the
	 * agent (single-window-per-agent).
	 */
	getSessionWindow: (sessionId: string) => { windowId: string; windowNumber: number } | null;
	/**
	 * Every open window, in registry order (primary first). Exposed so agent-level
	 * "move to window" surfaces (the Left Bar context menu and Cmd+K palette) can
	 * enumerate destinations and label each by its lead agent. Empty until the
	 * first hydrate (the single-window common case).
	 */
	windows: WindowInfo[];
	/**
	 * Open/focus an agent in THIS window. If the agent already lives in another
	 * window, focuses that window instead of stealing it (single-window-per-agent).
	 */
	openSession: (sessionId: string) => Promise<void>;
	/**
	 * Claim a just-created agent for THIS window so its tab strip surfaces here on
	 * the very next render and it is never momentarily shown by the primary
	 * window's catch-all (spawn flicker). Call this when an agent is created from
	 * this window's UI, before its process starts emitting output. The primary
	 * window already surfaces any unclaimed agent, so it only focuses locally; a
	 * secondary window additionally records ownership in the registry so the
	 * primary excludes the agent and the layout persists to it.
	 */
	registerNewSession: (sessionId: string) => Promise<void>;
	/** Remove an agent's tab strip from this window (does not delete the agent). */
	closeTab: (sessionId: string) => void;
	/**
	 * Detach an agent into a brand-new window. The agent leaves whichever window
	 * currently surfaces it (its owner, resolved from the registry) - NOT
	 * necessarily this window, since every window's Left Bar can move any agent.
	 * Pass `bounds` to position the new window; omit it to let the main process
	 * pick a default position.
	 */
	moveSessionToNewWindow: (
		sessionId: string,
		bounds?: { x: number; y: number }
	) => Promise<WindowMoveResult>;
	/**
	 * Move an agent into an EXISTING window, leaving its current owner. The
	 * destination surfaces the agent in its tab bar and activates it via the
	 * `windows:sessionMoved` broadcast; this transfers registry ownership from the
	 * agent's owner (resolved from the registry, not assumed to be this window) to
	 * `targetWindowId`. No-op when the target already owns the agent.
	 */
	moveSessionToWindow: (sessionId: string, targetWindowId: string) => Promise<WindowMoveResult>;
	/**
	 * Detach every agent in a group (plus its subgroups when Groups+ nesting is
	 * on, and every member's worktree children) into ONE brand-new window. Each
	 * agent leaves whichever window currently surfaces it, so a group already
	 * split across windows is gathered back together.
	 */
	moveGroupToNewWindow: (groupId: string) => Promise<WindowMoveResult>;
	/**
	 * Move every agent in a group into an EXISTING window. Members already there
	 * are left alone, so this also gathers a split group. Same membership rules
	 * as {@link moveGroupToNewWindow}.
	 */
	moveGroupToWindow: (groupId: string, targetWindowId: string) => Promise<WindowMoveResult>;
	/**
	 * Set (or clear, via an empty string) a window's user-assigned name. Any window
	 * may rename any window (the affordance lives in the Left Bar's Move to Window
	 * submenu). The name persists and is broadcast to every window so labels
	 * refresh. No-op outside a multi-window context (no windowId yet).
	 */
	renameWindow: (windowId: string, name: string) => Promise<void>;
	/**
	 * True while a tab from ANOTHER window is being dragged over THIS window as a
	 * candidate dock target. The main process pushes the toggle on
	 * `windows:highlightDropZone` (sent only to the hovered window); the tab bar
	 * reads this to light up its drop zone. False whenever no cross-window drag is
	 * hovering this window.
	 *
	 * INERT as of the agent-level move rework (2026-07): the tab drag-out/dock
	 * gesture that drove this was removed in favour of the Left Bar "Move to
	 * Window" menu + Cmd+K commands, so nothing sets this to true anymore. Kept
	 * (with its `onHighlightDropZone` subscription below and the
	 * `windows:highlightDropZone`/`findWindowAtPoint`/`getBounds` IPC) as
	 * dead-but-wired scaffolding, pending a follow-up removal sweep. Safe to delete
	 * as one unit; no live caller reads it.
	 */
	isDropTarget: boolean;
}

/**
 * What a move reports back. The menus ignore it; `maestro-cli window` relays it,
 * so a blocked or empty move is an error the caller sees rather than a silent
 * no-op. `moved: false` with no `error` means everything was already there.
 */
export interface WindowMoveResult {
	moved: boolean;
	/** The destination window (the new one, for a move into a new window). */
	windowId?: string;
	/** Every agent id that changed windows, worktree children included. */
	movedAgentIds?: string[];
	error?: string;
}

/** Read each window's visible station relationships, retaining raw local worktree units. */
function agentMoveSessions(resolveOwner: (sessionId: string) => string | null): Session[] {
	const { sessions, groups } = useSessionStore.getState();
	const { links } = useFederationStationStore.getState();
	if (!links.some((link) => link.linked)) return sessions;
	const peers = Object.values(usePeerMirrorStore.getState().peers);
	const hosting = useSettingsStore.getState().federationHostedAgents === true;
	const project = (rows: Session[]) =>
		projectStationSidebar(rows, groups, links, peers, hosting, false).sessions;

	// A station's pointers are deduplicated separately in each window. Prefer the
	// parent row actually shown beside a worktree over the global canonical pointer.
	const sessionsByOwner = new Map<string | null, Session[]>();
	for (const session of sessions) {
		const owner = resolveOwner(session.id);
		const owned = sessionsByOwner.get(owner) ?? [];
		owned.push(session);
		sessionsByOwner.set(owner, owned);
	}
	const localRows = new Map(
		[...sessionsByOwner.values()].flatMap(project).map((session) => [session.id, session])
	);

	// Only when the parent lives elsewhere, consult the all-session projection.
	// Use the host identity rather than a local row ID, since a duplicate child
	// can be visible in its window without surviving global deduplication.
	const globalRows = new Map<string, Map<string, Session>>();
	for (const row of project(sessions)) {
		const remoteId = stationRemoteOfGroup(row.groupId);
		const pointer = readLiftedTo(row.liftedTo);
		if (!remoteId || !pointer) continue;
		const hostRows = globalRows.get(remoteId) ?? new Map<string, Session>();
		hostRows.set(pointer.agentId, row);
		globalRows.set(remoteId, hostRows);
	}
	const knownAgents = new Map(
		peers.map((peer) => [peer.remoteId, new Set(peer.agents.map((agent) => agent.id))])
	);
	// Registry moves and the primary-empty guard still account for every stored
	// row, including pointers omitted by a window's sidebar projection.
	return sessions.map((session) => {
		const row = localRows.get(session.id);
		const remoteId = stationRemoteOfGroup(row?.groupId);
		const pointer = readLiftedTo(row?.liftedTo);
		if (!row || !remoteId || !pointer || !knownAgents.get(remoteId)?.has(pointer.agentId))
			return session;
		const parentSessionId =
			row.parentSessionId ?? globalRows.get(remoteId)?.get(pointer.agentId)?.parentSessionId;
		return { ...row, parentSessionId };
	});
}

/** Worktrees move with their top-level agent, including when a child is the target. */
function resolveAgentUnit(sessions: Session[], sessionId: string): string[] {
	const target = sessions.find((session) => session.id === sessionId);
	const rootId = target?.parentSessionId ?? sessionId;
	return [
		rootId,
		...sessions
			.filter((session) => session.parentSessionId === rootId)
			.map((session) => session.id),
	];
}

const WindowContext = createContext<WindowContextValue | null>(null);

/**
 * Pick the agent to focus after `removed` leaves the window. Mirrors the usual
 * tab-close behaviour: prefer the neighbour to the left, else the new first
 * tab, else nothing. A no-op (returns `current`) when the removed agent was not
 * the active one.
 */
function pickNextActive(
	sessionIds: string[],
	removed: string,
	current: string | null
): string | null {
	if (current !== removed) return current;
	const idx = sessionIds.indexOf(removed);
	const remaining = sessionIds.filter((id) => id !== removed);
	if (remaining.length === 0) return null;
	const nextIdx = Math.min(Math.max(0, idx - 1), remaining.length - 1);
	return remaining[nextIdx] ?? null;
}

/** Drop an agent from a window scope, re-pointing the active agent if needed. */
function removeFromScope(prev: WindowScope, sessionId: string): WindowScope {
	if (!prev.sessionIds.includes(sessionId)) return prev;
	return {
		sessionIds: prev.sessionIds.filter((id) => id !== sessionId),
		activeSessionId: pickNextActive(prev.sessionIds, sessionId, prev.activeSessionId),
	};
}

export function WindowProvider({ children }: { children: ReactNode }) {
	// Window scoping is a DESKTOP display concept: it decides which Electron
	// window surfaces an agent. A web-desktop client is not a window - it
	// mirrors every agent, always. It must therefore never hydrate the window
	// registry (whose ownership map would make useOwnedSessionGate and
	// useWindowOwnsSession silently drop events/views for agents owned by a
	// secondary desktop window) and must answer ownsSession with a permit-all.
	// This makes the web build's permissiveness explicit by design rather than
	// an accident of `windows:getState` failing over the bridge.
	const windowScoped = useMemo(() => !isWebDesktop(), []);
	// Session.state is the agent-level input-request signal. AI tabs only track
	// idle/busy; unread output and idle conversations do not imply a request.
	// Select a number so transcript updates do not re-render this root provider.
	const waitingInputCount = useSessionStore((state) =>
		windowScoped ? 0 : selectNeedsInputCount(state)
	);
	// isMainWindow and the initial windowId are known synchronously from the URL,
	// so the very first render already reflects the correct window identity.
	const paramWindowId = useMemo(() => readWindowIdParam(), []);
	const isMainWindow = paramWindowId === null;
	const [windowId, setWindowId] = useState<string | null>(paramWindowId);
	const [scope, setScope] = useState<WindowScope>({ sessionIds: [], activeSessionId: null });
	// Every open window, in registry order (primary first). This is the single
	// source for cross-window ownership: which window surfaces an agent and its
	// 1-based number. Empty (single-window common case) until the first hydrate.
	const [windows, setWindows] = useState<WindowInfo[]>([]);
	// True while a tab from another window is being dragged over this one as a
	// dock target (driven by the `windows:highlightDropZone` push). Transient
	// drag-feedback state; cleared by the source window on drag end.
	const [isDropTarget, setIsDropTarget] = useState(false);

	const hydrateInFlightRef = useRef<Promise<void> | null>(null);
	const hydratePendingRef = useRef(false);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	/**
	 * Pull this window's owned agents + active agent from the main-process
	 * registry, plus the full window list (for cross-window ownership). Reused on
	 * mount and when a `windows:sessionMoved` broadcast says ownership changed.
	 * Coalesces concurrent triggers into a single in-flight read plus at most one
	 * trailing re-run if another broadcast arrived mid-flight.
	 */
	const hydrate = useCallback(async () => {
		// Never hydrate on web-desktop: the registry describes Electron windows,
		// and adopting its ownership map would scope (i.e. drop) agents here.
		if (!windowScoped) return;
		if (hydrateInFlightRef.current) {
			hydratePendingRef.current = true;
			return hydrateInFlightRef.current;
		}
		const run = (async () => {
			try {
				do {
					hydratePendingRef.current = false;
					// Each call degrades to null independently so one failed invoke (e.g. a
					// transient IPC error) can't kill the whole hydrate with an unhandled
					// rejection - this runs behind `void hydrate()`.
					const [state, allWindows] = await Promise.all([
						window.maestro.windows.getState().catch(() => null),
						window.maestro.windows.list().catch(() => null),
					]);
					if (!mountedRef.current) return;
					if (!state) continue;
					// The primary window has no URL param, so adopt the registry's id for it.
					setWindowId((prev) => prev ?? state.id);
					setScope({ sessionIds: state.sessionIds, activeSessionId: state.activeSessionId });
					setWindows(allWindows ?? []);
				} while (hydratePendingRef.current && mountedRef.current);
			} finally {
				hydrateInFlightRef.current = null;
				hydratePendingRef.current = false;
			}
		})();
		hydrateInFlightRef.current = run;
		return run;
	}, [windowScoped]);

	useEffect(() => {
		void hydrate();
	}, [hydrate]);

	// Refresh on every `windows:sessionMoved` broadcast so this window follows an
	// agent entering or leaving any window. We subscribe through the preload
	// callback rather than `useEventListener`: under contextIsolation a main->
	// renderer IPC broadcast surfaces as a callback (the codebase's own bridge in
	// `useRemoteIntegration` does the IPC->DOM re-dispatch in a renderer hook, not
	// the preload), and WindowContext is the single, root-level consumer here, so
	// a direct subscription with cleanup is the simplest reliable wiring. Any
	// ownership change can shift this window's cross-window badges, so we always
	// re-hydrate (the full registry read) instead of diffing the payload.
	useEffect(() => {
		const unsubscribe = window.maestro.windows.onSessionMoved(() => {
			void hydrate();
		});
		return unsubscribe;
	}, [hydrate]);

	// Light up this window's tab-bar drop zone while a tab from another window is
	// dragged over it. The main process sends the toggle only to the hovered
	// window; we still compare against our own id defensively. Null-safe so a
	// preload without the channel (web build / isolation tests) simply never
	// highlights instead of throwing.
	//
	// INERT as of the agent-level move rework (2026-07): no window emits the
	// `windows:highlightDropZone` push anymore (it was fired by the removed tab
	// drag-out gesture), so this subscription never fires. Retained with
	// `isDropTarget` above as one removable unit pending the cleanup sweep.
	useEffect(() => {
		const subscribe = window.maestro?.windows?.onHighlightDropZone;
		if (!subscribe) return;
		const unsubscribe = subscribe((payload) => {
			if (windowId && payload.windowId && payload.windowId !== windowId) return;
			setIsDropTarget(payload.active);
		});
		return unsubscribe;
	}, [windowId]);

	// Agents claimed by OTHER windows. The primary window is the catch-all owner,
	// so it needs to know which agents a secondary window has taken over to scope
	// its tab bar correctly. Derived from the window list so there is one source.
	const sessionsOwnedElsewhere = useMemo(() => {
		const set = new Set<string>();
		for (const win of windows) {
			if (win.id === windowId) continue;
			for (const sid of win.sessionIds) set.add(sid);
		}
		return set;
	}, [windows, windowId]);

	// Agents explicitly claimed by ANY secondary window (window-independent, unlike
	// `sessionsOwnedElsewhere`). An agent NOT in this set is a primary catch-all
	// agent. Used to resolve an agent's true owner and to guard the primary against
	// being emptied, regardless of which window initiated the move.
	const secondaryClaimedSessionIds = useMemo(() => {
		const set = new Set<string>();
		for (const win of windows) {
			if (win.isMain) continue;
			for (const sid of win.sessionIds) set.add(sid);
		}
		return set;
	}, [windows]);

	// The window that currently surfaces an agent: the secondary window that
	// claimed it, else the primary (catch-all owner). Falls back to this window's
	// id before the registry has hydrated. This is the true move source - a move
	// initiated from any window's Left Bar must leave the agent's real owner, not
	// the initiating window.
	const resolveOwnerWindowId = useCallback(
		(sessionId: string): string | null => {
			const claimant = windows.find((win) => !win.isMain && win.sessionIds.includes(sessionId));
			if (claimant) return claimant.id;
			const primary = windows.find((win) => win.isMain);
			return primary?.id ?? windowId;
		},
		[windows, windowId]
	);

	// This window's own 1-based number, derived from its position in the registry
	// order (primary first) so it always matches the Left Bar's cross-window
	// badge. Before the first hydrate the window list is empty: the primary is
	// known to be #1 from the URL, while a secondary's position is not yet known.
	const windowNumber = useMemo<number | null>(() => {
		if (windowId && windows.length > 0) {
			const idx = windows.findIndex((win) => win.id === windowId);
			if (idx !== -1) return idx + 1;
		}
		return isMainWindow ? 1 : null;
	}, [windowId, windows, isMainWindow]);

	// This window's own user-assigned name (if any), read from the hydrated window
	// list. Drives the OS title so a renamed window is identifiable in Cmd+Tab.
	const ownName = useMemo(
		() => windows.find((win) => win.id === windowId)?.name,
		[windows, windowId]
	);

	// Browser clients show the number of agents awaiting input across all windows.
	// Reflect a secondary native window's name (or number, "Maestro [2]") in its OS title
	// so users can tell windows apart in Cmd+Tab / Mission Control. A custom name
	// wins over the number badge. Only secondary windows get a badge; the primary
	// keeps its descriptive HTML title untouched. Re-runs whenever a hydrate shifts
	// this window's number or its name changes.
	useEffect(() => {
		if (typeof document === 'undefined') return;
		if (!windowScoped) {
			document.title = waitingInputCount > 0 ? `(${waitingInputCount}) Maestro` : 'Maestro';
			return;
		}
		if (isMainWindow || windowNumber === null) return;
		document.title = ownName && ownName.length > 0 ? ownName : formatWindowTitle(windowNumber);
	}, [windowScoped, waitingInputCount, isMainWindow, windowNumber, ownName]);

	const ownsSession = useCallback(
		(sessionId: string): boolean => {
			// A web-desktop client mirrors every agent - permit-all by design.
			if (!windowScoped) return true;
			// The primary window surfaces every agent that no secondary window has
			// explicitly claimed; a secondary window owns exactly its scoped set.
			return isMainWindow
				? !sessionsOwnedElsewhere.has(sessionId)
				: scope.sessionIds.includes(sessionId);
		},
		[windowScoped, isMainWindow, sessionsOwnedElsewhere, scope.sessionIds]
	);

	const getSessionWindow = useCallback(
		(sessionId: string): { windowId: string; windowNumber: number } | null => {
			if (windows.length === 0) return null;
			// A secondary window's explicit claim wins; otherwise the primary window
			// is the catch-all owner. Window number is the 1-based position in the
			// registry's window list (primary first).
			let ownerIdx = -1;
			let primaryIdx = -1;
			for (let i = 0; i < windows.length; i++) {
				const win = windows[i];
				if (win.isMain) primaryIdx = i;
				if (!win.isMain && win.sessionIds.includes(sessionId)) {
					ownerIdx = i;
					break;
				}
			}
			const idx = ownerIdx !== -1 ? ownerIdx : primaryIdx;
			if (idx === -1) return null;
			const owner = windows[idx];
			// No badge for an agent this window already surfaces.
			if (owner.id === windowId) return null;
			return { windowId: owner.id, windowNumber: idx + 1 };
		},
		[windows, windowId]
	);

	const openSession = useCallback(
		async (sessionId: string) => {
			const ownerWindowId = await window.maestro.windows.getForSession(sessionId);
			if (ownerWindowId && ownerWindowId !== windowId) {
				// Lives in another window - focus it rather than stealing the agent.
				await window.maestro.windows.focusWindow(ownerWindowId);
				return;
			}
			// Owned here, or owned by no window yet: open/focus it locally.
			setScope((prev) => ({
				sessionIds: prev.sessionIds.includes(sessionId)
					? prev.sessionIds
					: [...prev.sessionIds, sessionId],
				activeSessionId: sessionId,
			}));
		},
		[windowId]
	);

	const closeTab = useCallback((sessionId: string) => {
		setScope((prev) => removeFromScope(prev, sessionId));
	}, []);

	const registerNewSession = useCallback(
		async (sessionId: string) => {
			// Surface the agent in THIS window immediately. The scope update is
			// synchronous, so the creating window's tab strip shows the agent on the
			// next render with no async gap (the source of spawn flicker).
			setScope((prev) => ({
				sessionIds: prev.sessionIds.includes(sessionId)
					? prev.sessionIds
					: [...prev.sessionIds, sessionId],
				activeSessionId: sessionId,
			}));
			// The primary window is the catch-all owner: it already surfaces any
			// unclaimed agent, so no registry write is needed (and none of the saved
			// primary sessionIds drive its ownership). A secondary window must record
			// the claim so the primary's catch-all excludes the agent and the layout
			// persists the agent to this window.
			if (isMainWindow) return;
			await window.maestro.windows.registerSession(sessionId);
		},
		[isMainWindow]
	);

	/**
	 * Guard against emptying the primary window. The primary is the catch-all
	 * owner, so it must always surface at least one agent; a move that would take
	 * every remaining agent out of it is blocked (with a toast) rather than
	 * leaving the user with no primary tab strip. Secondary windows are NOT
	 * guarded - they may be emptied and the main process auto-closes them.
	 *
	 * Owner-aware, not initiator-aware: any window's Left Bar / palette can move
	 * any agent, so the guard keys off whether each moving AGENT is a primary
	 * catch-all agent (not claimed by a secondary), never off which window is
	 * initiating. A secondary-owned agent moving out never touches the primary.
	 *
	 * Counts top-level agents and split worktrees whose parent is owned by a
	 * secondary window. A split worktree may be the primary's only agent. An
	 * agent the store doesn't track (e.g. isolation tests) fails open so a
	 * legitimate move is never wrongly blocked.
	 *
	 * Returns the reason when the move was blocked (and the toast fired) so
	 * callers can bail before mutating any window state, else `null`.
	 */
	const blocksEmptyingPrimary = useCallback(
		(sessions: Session[], movingSessionIds: string[]): string | null => {
			const moving = new Set(movingSessionIds);
			const topLevelPrimaryAgents = sessions.filter(
				(session) =>
					!secondaryClaimedSessionIds.has(session.id) &&
					(!session.parentSessionId || secondaryClaimedSessionIds.has(session.parentSessionId))
			);
			const movingFromPrimary = topLevelPrimaryAgents.filter((session) => moving.has(session.id));
			if (movingFromPrimary.length === 0) return null;
			if (topLevelPrimaryAgents.length > movingFromPrimary.length) return null;
			const message =
				movingFromPrimary.length > 1
					? 'These are the last agents in the primary window. Keep at least one agent here.'
					: 'This is the last agent in the primary window. Keep at least one agent here.';
			notifyToast({ color: 'yellow', title: "Can't empty the primary window", message });
			return message;
		},
		[secondaryClaimedSessionIds]
	);

	/**
	 * Move a set of agent units (each a top-level agent plus its worktree
	 * children) into ONE brand-new window. Every member leaves its own current
	 * owner, so units that started in different windows all land together.
	 */
	const moveUnitsToNewWindow = useCallback(
		async (rootIds: string[], bounds?: { x: number; y: number }): Promise<WindowMoveResult> => {
			const sessions = agentMoveSessions(resolveOwnerWindowId);
			const allIds = [...new Set(rootIds.flatMap((id) => resolveAgentUnit(sessions, id)))];
			if (allIds.length === 0) return { moved: false, error: 'No agents to move' };
			const blocked = blocksEmptyingPrimary(sessions, allIds);
			if (blocked) return { moved: false, error: blocked };
			const moves: Array<{ sessionId: string; fromWindowId: string }> = [];
			for (const id of allIds) {
				const source = resolveOwnerWindowId(id) ?? windowId;
				if (!source) return { moved: false, error: 'Window registry is not ready' };
				moves.push({ sessionId: id, fromWindowId: source });
			}
			const created = await window.maestro.windows.create(allIds, bounds);
			if (!created) return { moved: false, error: 'Could not create a new window' };
			// Transfer each member from its own source; batch the broadcasts when possible.
			if (moves.length > 1 && typeof window.maestro.windows.moveSessions === 'function') {
				await window.maestro.windows.moveSessions(moves, created.id);
			} else {
				for (const move of moves) {
					await window.maestro.windows.moveSession(move.sessionId, move.fromWindowId, created.id);
				}
			}
			// No-op unless this window happened to own a member; the broadcast handles
			// the rest.
			setScope((prev) => allIds.reduce((acc, id) => removeFromScope(acc, id), prev));
			return { moved: true, windowId: created.id, movedAgentIds: allIds };
		},
		[windowId, resolveOwnerWindowId, blocksEmptyingPrimary]
	);

	/**
	 * Move a set of agent units into an EXISTING window. Members already there
	 * are skipped, so even a split worktree unit can be gathered.
	 */
	const moveUnitsToWindow = useCallback(
		async (rootIds: string[], targetWindowId: string): Promise<WindowMoveResult> => {
			const sessions = agentMoveSessions(resolveOwnerWindowId);
			const allIds = [...new Set(rootIds.flatMap((id) => resolveAgentUnit(sessions, id)))];
			const moves: Array<{ sessionId: string; fromWindowId: string }> = [];
			for (const id of allIds) {
				const source = resolveOwnerWindowId(id) ?? windowId;
				if (source && source !== targetWindowId) {
					moves.push({ sessionId: id, fromWindowId: source });
				}
			}
			if (moves.length === 0) return { moved: false, windowId: targetWindowId, movedAgentIds: [] };
			const blocked = blocksEmptyingPrimary(
				sessions,
				moves.map((move) => move.sessionId)
			);
			if (blocked) return { moved: false, error: blocked };
			const movedIds: string[] = [];
			if (moves.length > 1 && typeof window.maestro.windows.moveSessions === 'function') {
				const result = await window.maestro.windows.moveSessions(moves, targetWindowId);
				if (result?.moved && Array.isArray(result.movedIds)) {
					movedIds.push(...result.movedIds);
				}
			} else {
				for (const move of moves) {
					const result = await window.maestro.windows.moveSession(
						move.sessionId,
						move.fromWindowId,
						targetWindowId
					);
					if (result?.moved) movedIds.push(move.sessionId);
				}
			}
			// Only drop members from this window once the registry confirms a move,
			// so a failed transfer never strands an agent (owned by no window).
			if (movedIds.length === 0) {
				return { moved: false, error: 'The window registry refused the move' };
			}
			if (targetWindowId !== windowId) {
				setScope((prev) => movedIds.reduce((acc, id) => removeFromScope(acc, id), prev));
			}
			return { moved: true, windowId: targetWindowId, movedAgentIds: movedIds };
		},
		[windowId, resolveOwnerWindowId, blocksEmptyingPrimary]
	);

	// Move the whole unit (top-level parent + its worktree children) so the
	// worktrees follow their agent (option A).
	const moveSessionToNewWindow = useCallback(
		(sessionId: string, bounds?: { x: number; y: number }) =>
			moveUnitsToNewWindow([sessionId], bounds),
		[moveUnitsToNewWindow]
	);

	const moveSessionToWindow = useCallback(
		(sessionId: string, targetWindowId: string) => moveUnitsToWindow([sessionId], targetWindowId),
		[moveUnitsToWindow]
	);

	// A group's members, read from the store at gesture time. Subgroups ride along
	// only when Groups+ nesting is on, because only then do they render inside the
	// group the user right-clicked.
	const resolveGroupRoots = useCallback((groupId: string): string[] => {
		const { sessions, groups } = useSessionStore.getState();
		return collectGroupAgentIds(
			sessions,
			groups,
			groupId,
			selectGroupsPlusEnabled(useSettingsStore.getState())
		);
	}, []);

	const moveGroupToNewWindow = useCallback(
		async (groupId: string) => {
			const roots = resolveGroupRoots(groupId);
			if (roots.length === 0) return { moved: false, error: 'This group has no agents to move' };
			return moveUnitsToNewWindow(roots);
		},
		[moveUnitsToNewWindow, resolveGroupRoots]
	);

	const moveGroupToWindow = useCallback(
		async (groupId: string, targetWindowId: string) => {
			const roots = resolveGroupRoots(groupId);
			if (roots.length === 0) return { moved: false, error: 'This group has no agents to move' };
			return moveUnitsToWindow(roots, targetWindowId);
		},
		[moveUnitsToWindow, resolveGroupRoots]
	);

	const renameWindow = useCallback(async (targetWindowId: string, name: string) => {
		if (!targetWindowId) return;
		// The main process broadcasts name-changed, which re-hydrates every window's
		// window list (see the onSessionMoved subscription), so the label refreshes
		// here and in any other window without a local optimistic update.
		await window.maestro.windows.setName(targetWindowId, name);
	}, []);

	const value = useMemo<WindowContextValue>(
		() => ({
			windowId,
			isMainWindow,
			windowNumber,
			sessionIds: scope.sessionIds,
			activeSessionId: scope.activeSessionId,
			ownsSession,
			getSessionWindow,
			windows,
			openSession,
			registerNewSession,
			closeTab,
			moveSessionToNewWindow,
			moveSessionToWindow,
			moveGroupToNewWindow,
			moveGroupToWindow,
			renameWindow,
			isDropTarget,
		}),
		[
			windowId,
			isMainWindow,
			windowNumber,
			scope.sessionIds,
			scope.activeSessionId,
			ownsSession,
			getSessionWindow,
			windows,
			openSession,
			registerNewSession,
			closeTab,
			moveSessionToNewWindow,
			moveSessionToWindow,
			moveGroupToNewWindow,
			moveGroupToWindow,
			renameWindow,
			isDropTarget,
		]
	);

	// Answer `maestro-cli window` through the very methods the menus call. Only
	// the primary window listens: main routes every window command to it, and it
	// can move any agent because the move methods are owner-aware. A ref keeps
	// the subscription stable while the methods it calls track the latest state.
	const valueRef = useRef(value);
	valueRef.current = value;
	useEffect(() => {
		if (!windowScoped || !isMainWindow) return;
		const subscribe = window.maestro?.windows?.onRemoteCommand;
		if (!subscribe) return;
		return subscribe((request, responseChannel) => {
			const reply = (result: WindowCommandResult) =>
				window.maestro.windows.sendRemoteCommandResponse(responseChannel, result);
			runRemoteWindowCommand(request, valueRef.current).then(reply, (error: unknown) =>
				reply({ success: false, error: error instanceof Error ? error.message : String(error) })
			);
		});
	}, [windowScoped, isMainWindow]);

	return <WindowContext.Provider value={value}>{children}</WindowContext.Provider>;
}

/**
 * Access the current window's identity and scoped agents. Throws if used
 * outside a {@link WindowProvider}.
 */
export function useWindowContext(): WindowContextValue {
	const context = useContext(WindowContext);
	if (!context) {
		throw new Error('useWindowContext must be used within a WindowProvider');
	}
	return context;
}

/**
 * Like {@link useWindowContext} but returns `null` instead of throwing when used
 * outside a {@link WindowProvider}. For components that mount both inside the
 * window-aware app and standalone (e.g. in isolation tests) - they degrade to
 * "no window scoping" rather than crashing.
 */
export function useWindowContextOptional(): WindowContextValue | null {
	return useContext(WindowContext);
}

/**
 * Whether this renderer is the ONE that owns app-wide side effects: the
 * desktop app's primary window. Secondary windows and every web-desktop browser
 * client run the same App and the same hooks, and a web-desktop page loads with
 * no `?windowId=` param, so it reads as `isMainWindow` too - `isMainWindow`
 * alone is not enough.
 *
 * Gate anything that must happen exactly once per event on this: a scan that
 * writes shared state, a leaderboard flush, a Cue time credit. Run in every
 * renderer, such work is done once per window and per browser tab.
 */
export function useIsLifecycleOwner(): boolean {
	const isMainWindow = useWindowContextOptional()?.isMainWindow ?? true;
	return isMainWindow && !isWebDesktop();
}

/**
 * Whether THIS window should surface (render) the given agent. A thin, null-safe
 * convenience over {@link WindowContextValue.ownsSession} for the common case of
 * gating an agent-scoped view on ownership:
 *   - Outside a {@link WindowProvider} (single-window app / isolation tests) it
 *     returns `true`, so callers keep today's unscoped behaviour.
 *   - When `sessionId` is null/undefined it returns `true` - there is no agent to
 *     gate, so the caller's own "no active agent" branch handles that case.
 *
 * The main tab bar, {@link MainPanel}, and {@link RightPanel} use this to fall
 * back to a clean empty state for an agent this window no longer owns (e.g. after
 * the agent moved to another window) instead of showing a stale view.
 */
export function useWindowOwnsSession(sessionId: string | null | undefined): boolean {
	const ctx = useWindowContextOptional();
	return !ctx || !sessionId || ctx.ownsSession(sessionId);
}
