/**
 * Multi-Window IPC Handlers
 *
 * Exposes the `windows:*` channel surface that lets the renderer enumerate,
 * create, focus, and close windows, and inspect/move the agents (sessions) each
 * window owns. The {@link WindowRegistry} is the single source of truth for
 * window<->session ownership; these handlers are a thin transport layer over it
 * plus the window manager's secondary-window factory.
 *
 * Window construction (with all its security hardening) stays in
 * `app-lifecycle/window-manager.ts` - `windows:create` delegates to the
 * manager's `createSecondaryWindow`, which registers the new window itself.
 */

import { ipcMain } from 'electron';
import type {
	WindowBounds,
	WindowHighlightDropZonePayload,
	WindowInfo,
	WindowPanelState,
	WindowSessionMovedPayload,
	WindowState,
} from '../../../shared/window-types';
import type { RegisteredWindow, WindowRegistry } from '../../window-registry';
import type { WindowManager } from '../../app-lifecycle/window-manager';
import { registeredWindowToWindowState } from '../../window-state-persistence';
import { requireDependency, withIpcErrorLogging } from '../../utils/ipcHandler';
import { logger } from '../../utils/logger';

const LOG_CONTEXT = '[Windows]';

/**
 * Channel the main process broadcasts on whenever window<->session ownership
 * changes. Every open window's renderer listens (see the preload
 * `windows.onSessionMoved` API + `WindowContext`) and refreshes which agents it
 * surfaces plus the Left Bar's cross-window badges.
 */
export const WINDOW_SESSION_MOVED_CHANNEL = 'windows:sessionMoved';

/**
 * Channel the main process pushes to a single window's renderer to toggle its
 * tab-bar drop-zone highlight while a tab is dragged over it from another window
 * (Phase 3 tab drag-out feedback). Unlike {@link WINDOW_SESSION_MOVED_CHANNEL}
 * (broadcast to all), this is sent only to the window named in the payload - it
 * is a transient hover affordance, not an ownership change every window must see.
 */
export const WINDOW_HIGHLIGHT_DROP_ZONE_CHANNEL = 'windows:highlightDropZone';

/**
 * Dependencies for the windows handlers. Both are getters because the registry
 * and window manager are constructed at app-ready, after handler registration
 * runs; a getter lets the handlers resolve the live instance lazily (and report
 * a clear "not initialized" error if called before wiring).
 */
export interface WindowsHandlerDependencies {
	getWindowRegistry: () => WindowRegistry | null;
	getWindowManager: () => WindowManager | null;
}

/**
 * Lightweight runtime view of a window for `windows:list` / `windows:create`.
 * `activeSessionId` is renderer-driven state the registry does not track yet, so
 * it is reported as `null` until later phases wire per-window active-agent state.
 */
function toWindowInfo(entry: RegisteredWindow): WindowInfo {
	return {
		id: entry.id,
		isMain: entry.isMain,
		sessionIds: [...entry.sessionIds],
		activeSessionId: null,
		name: entry.name,
	};
}

/**
 * True for the synthetic event a web-desktop bridge invoke arrives on
 * (`FAKE_EVENT` in `web-server/handlers/bridgeHandlers.ts`), which carries no
 * `sender` because a web client has no `WebContents` of its own.
 */
function isBridgeEvent(event: Electron.IpcMainInvokeEvent | undefined): boolean {
	return (event as { type?: string } | undefined)?.type === 'bridge';
}

/**
 * Resolve the registry entry for the window that sent an IPC message.
 *
 * Pass `allowBridge` ONLY from a read. A web-desktop client mirrors the primary
 * window, so answering a read for it is right - without this every
 * window-scoped read returned "unknown caller" and a remote page got `null`
 * window state during boot.
 *
 * A write must not opt in. `registerSession` and `setPanelState` both document
 * that a window only ever mutates itself, and resolving a web client to some
 * window would break that: with two windows open, a remote agent-create would
 * claim the agent into a window the remote user never chose, and a remote panel
 * collapse would silently rewrite a desktop window's persisted state. Reads
 * answering for the primary are defensible; writes landing on it are not.
 *
 * The sender -> window resolution itself lives on `registry.findBySender`, so
 * A Cappella (which scopes a voice session to the window that opened it) does
 * not need a second copy of it. Only the bridge carve-out is local.
 */
function resolveCallingWindow(
	event: Electron.IpcMainInvokeEvent,
	registry: WindowRegistry,
	{ allowBridge = false }: { allowBridge?: boolean } = {}
): RegisteredWindow | undefined {
	if (!event?.sender) {
		// Resolve the PRIMARY window explicitly rather than "whichever window is
		// first". BrowserWindow.getAllWindows() has no documented ordering, and a
		// nondeterministic answer here would be read as the caller's identity.
		if (allowBridge && isBridgeEvent(event)) {
			return registry.getAll().find((entry) => entry.isMain);
		}
		// No sender and not a bridge read: resolve to "no window" rather than
		// letting BrowserWindow.fromWebContents throw on the missing WebContents.
		return undefined;
	}
	return registry.findBySender(event.sender);
}

/**
 * Subscribe to the {@link WindowRegistry} change signal and broadcast session
 * ownership moves to every open window on {@link WINDOW_SESSION_MOVED_CHANNEL}.
 *
 * Forwarded mutations: `moveSession` (emits `session-moved`),
 * `setSessionsForWindow` (emits `sessions-changed`), `setName` (emits
 * `name-changed`, so every window's Left Bar / palette labels refresh), and
 * `remove` (emits `removed`, so a closed window vanishes from every renderer's
 * window list - the "Move to Window" menu must not offer a window that no longer
 * exists). Window OPEN (`created`) is not broadcast - a new window always arrives
 * with the agent it owns via a following `session-moved`, which re-hydrates
 * everyone. `panel-changed` is window-local UI and deliberately not forwarded.
 * The broadcast goes to ALL windows (not just the ones named in the change)
 * because cross-window badges + the window list depend on the full registry;
 * each renderer re-reads it and decides what changed for it.
 *
 * Returns an unsubscribe function so callers (and tests) can tear the
 * subscription down.
 */
export function wireWindowRegistryBroadcast(registry: WindowRegistry): () => void {
	return registry.onChange((change) => {
		if (
			change.type !== 'session-moved' &&
			change.type !== 'sessions-changed' &&
			change.type !== 'name-changed' &&
			change.type !== 'removed'
		) {
			return;
		}
		const payload: WindowSessionMovedPayload = {
			type: change.type,
			windowId: change.windowId,
			sessionId: change.sessionId,
			fromWindowId: change.fromWindowId,
			toWindowId: change.toWindowId,
		};
		for (const entry of registry.getAppWindows()) {
			const { browserWindow } = entry;
			if (browserWindow.isDestroyed()) continue;
			const { webContents } = browserWindow;
			if (webContents.isDestroyed()) continue;
			webContents.send(WINDOW_SESSION_MOVED_CHANNEL, payload);
		}
	});
}

/**
 * Subscribe to the {@link WindowRegistry} change signal and close any SECONDARY
 * window whose agent set has dropped to zero. Moving the last agent out of a
 * secondary window leaves it with no tab strip and nothing it can surface (every
 * agent is owned by some window, and clicking one focuses that window), so the
 * empty shell is closed automatically - the agent-level counterpart to the
 * primary-empty guard on the renderer side.
 *
 * Only reacts to the ownership mutations (`session-moved` / `sessions-changed`);
 * an emptied window's own `closed` handler runs the normal reclaim path (a no-op
 * here, since it owns nothing) and removes it from the registry. The primary is
 * never closed. Returns an unsubscribe function for teardown/tests.
 */
export function wireEmptySecondaryWindowAutoClose(registry: WindowRegistry): () => void {
	return registry.onChange((change) => {
		if (change.type !== 'session-moved' && change.type !== 'sessions-changed') return;
		for (const entry of registry.getAppWindows()) {
			if (entry.isMain) continue;
			if (entry.sessionIds.length > 0) continue;
			if (entry.browserWindow.isDestroyed()) continue;
			entry.browserWindow.close();
		}
	});
}

/**
 * Register all `windows:*` IPC handlers.
 */
export function registerWindowsHandlers(deps: WindowsHandlerDependencies): void {
	const { getWindowRegistry, getWindowManager } = deps;

	// Create a secondary window (optionally owning some agents / sized to bounds).
	// The window manager builds + registers the window; we return its WindowInfo.
	ipcMain.handle(
		'windows:create',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'create' },
			async (sessionIds?: string[], bounds?: Partial<WindowState>): Promise<WindowInfo | null> => {
				const manager = requireDependency(getWindowManager, 'Window manager');
				const registry = requireDependency(getWindowRegistry, 'Window registry');
				const browserWindow = manager.createSecondaryWindow(sessionIds ?? [], bounds);
				const entry = registry
					.getAll()
					.find((candidate) => candidate.browserWindow === browserWindow);
				if (!entry) {
					// createSecondaryWindow registers the window itself, so this should
					// not happen; if the manager was built without the registry the
					// window opened untracked - surface it rather than fabricate an id.
					logger.warn('Created window is not tracked by the registry', LOG_CONTEXT);
					return null;
				}
				return toWindowInfo(entry);
			}
		)
	);

	// Close a window by ID. The primary window can never be closed this way -
	// quitting the app is the primary's only teardown path.
	ipcMain.handle(
		'windows:close',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'close' },
			async (windowId: string): Promise<{ closed: boolean; error?: string }> => {
				const registry = requireDependency(getWindowRegistry, 'Window registry');
				const entry = registry.get(windowId);
				if (!entry) return { closed: false, error: 'Window not found' };
				if (entry.isMain) return { closed: false, error: 'Cannot close the primary window' };
				if (!entry.browserWindow.isDestroyed()) entry.browserWindow.close();
				return { closed: true };
			}
		)
	);

	// Enumerate every open window.
	ipcMain.handle(
		'windows:list',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'list' },
			async (): Promise<WindowInfo[]> => {
				const registry = requireDependency(getWindowRegistry, 'Window registry');
				return registry.getAppWindows().map(toWindowInfo);
			}
		)
	);

	// Which window owns a given agent (session), or null if none does.
	ipcMain.handle(
		'windows:getForSession',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'getForSession' },
			async (sessionId: string): Promise<string | null> => {
				const registry = requireDependency(getWindowRegistry, 'Window registry');
				return registry.getWindowForSession(sessionId);
			}
		)
	);

	// Move an agent from one window to another.
	ipcMain.handle(
		'windows:moveSession',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'moveSession' },
			async (
				sessionId: string,
				fromWindowId: string,
				toWindowId: string
			): Promise<{ moved: boolean; error?: string }> => {
				const registry = requireDependency(getWindowRegistry, 'Window registry');
				if (!registry.get(fromWindowId) || !registry.get(toWindowId)) {
					return { moved: false, error: 'Unknown source or destination window' };
				}
				registry.moveSession(sessionId, fromWindowId, toWindowId);
				return { moved: true };
			}
		)
	);

	// Atomically move multiple agents to a target window in ONE IPC round-trip
	// and ONE registry broadcast instead of N moves / N broadcasts.
	ipcMain.handle(
		'windows:moveSessions',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'moveSessions' },
			async (
				moves: Array<{ sessionId: string; fromWindowId: string }>,
				toWindowId: string
			): Promise<{ moved: boolean; movedIds: string[]; error?: string }> => {
				const registry = requireDependency(getWindowRegistry, 'Window registry');
				const target = registry.get(toWindowId);
				if (!target) {
					return { moved: false, movedIds: [], error: 'Unknown destination window' };
				}
				if (!Array.isArray(moves) || moves.length === 0) {
					return { moved: false, movedIds: [] };
				}
				const validSessionIds: string[] = [];
				const seen = new Set<string>();
				for (const move of moves) {
					if (
						!move ||
						typeof move.sessionId !== 'string' ||
						typeof move.fromWindowId !== 'string'
					) {
						continue;
					}
					if (!registry.get(move.fromWindowId)) continue;
					if (seen.has(move.sessionId)) continue;
					seen.add(move.sessionId);
					validSessionIds.push(move.sessionId);
				}
				if (validSessionIds.length === 0) {
					return { moved: false, movedIds: [], error: 'Unknown source or destination window' };
				}
				// Strip all moved sessions from every non-target window silently, then commit
				// the target's updated list via setSessionsForWindow so wireWindowRegistryBroadcast
				// emits ONE broadcast and wireEmptySecondaryWindowAutoClose runs ONCE.
				const movingSet = new Set(validSessionIds);
				for (const entry of registry.getAll()) {
					if (entry.id === toWindowId) continue;
					if (entry.sessionIds.some((id) => movingSet.has(id))) {
						entry.sessionIds = entry.sessionIds.filter((id) => !movingSet.has(id));
					}
				}
				const nextTargetSessionIds = [
					...target.sessionIds.filter((id) => !movingSet.has(id)),
					...validSessionIds,
				];
				registry.setSessionsForWindow(toWindowId, nextTargetSessionIds);
				return { moved: true, movedIds: validSessionIds };
			}
		)
	);

	// Bring a window to the foreground (restoring it first if minimized).
	ipcMain.handle(
		'windows:focusWindow',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'focusWindow' },
			async (windowId: string): Promise<{ focused: boolean; error?: string }> => {
				const registry = requireDependency(getWindowRegistry, 'Window registry');
				const entry = registry.get(windowId);
				if (!entry || entry.browserWindow.isDestroyed()) {
					return { focused: false, error: 'Window not found' };
				}
				const { browserWindow } = entry;
				if (browserWindow.isMinimized()) browserWindow.restore();
				browserWindow.focus();
				return { focused: true };
			}
		)
	);

	// Find the window whose screen bounds contain a point (Phase 3 tab drag).
	// INERT as of the agent-level move rework (2026-07): this + `highlightDropZone`
	// + `getBounds` below only served the removed tab drag-out/dock gesture. No
	// renderer invokes them now (moves go through the Left Bar "Move to Window"
	// menu / Cmd+K). Left registered as dead-but-wired scaffolding pending a
	// follow-up removal sweep; delete the three together with their preload +
	// global.d.ts entries and `registry.findWindowAtPoint`.
	ipcMain.handle(
		'windows:findWindowAtPoint',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'findWindowAtPoint' },
			async (screenX: number, screenY: number): Promise<string | null> => {
				const registry = requireDependency(getWindowRegistry, 'Window registry');
				return registry.findWindowAtPoint(screenX, screenY);
			}
		)
	);

	// Toggle a window's tab-bar drop-zone highlight (Phase 3 tab drag-out). Sent
	// only to the target window's renderer; an unknown/destroyed window is a silent
	// no-op so a stale highlight request can never throw mid-drag.
	ipcMain.handle(
		'windows:highlightDropZone',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'highlightDropZone' },
			async (windowId: string, active: boolean): Promise<void> => {
				const registry = requireDependency(getWindowRegistry, 'Window registry');
				const entry = registry.get(windowId);
				if (!entry || entry.browserWindow.isDestroyed()) return;
				const { webContents } = entry.browserWindow;
				if (webContents.isDestroyed()) return;
				const payload: WindowHighlightDropZonePayload = { windowId, active };
				webContents.send(WINDOW_HIGHLIGHT_DROP_ZONE_CHANNEL, payload);
			}
		)
	);

	// The remaining two handlers resolve the *calling* window from event.sender,
	// so they take the raw (event, ...) form rather than withIpcErrorLogging
	// (which strips the event). Unexpected errors bubble to Sentry per policy.

	// Current window's full WindowState (bounds + owned agents).
	ipcMain.handle('windows:getState', (event: Electron.IpcMainInvokeEvent): WindowState | null => {
		const registry = requireDependency(getWindowRegistry, 'Window registry');
		const entry = resolveCallingWindow(event, registry, { allowBridge: true });
		return entry ? registeredWindowToWindowState(entry) : null;
	});

	// Claim a freshly-created agent for the CALLING window, making it that window's
	// owner before the agent's process starts emitting output (spawn-flicker fix).
	// Resolved from event.sender so a window only ever claims an agent into itself;
	// an unregistered caller is a silent no-op. The registry emits sessions-changed,
	// which wireWindowRegistryBroadcast forwards to every window so the primary's
	// catch-all and the cross-window badges drop the now-owned agent.
	ipcMain.handle(
		'windows:registerSession',
		(event: Electron.IpcMainInvokeEvent, sessionId: string): { registered: boolean } => {
			const registry = requireDependency(getWindowRegistry, 'Window registry');
			const entry = resolveCallingWindow(event, registry);
			if (!entry) return { registered: false };
			registry.registerSession(entry.id, sessionId);
			return { registered: true };
		}
	);

	// Persist the calling window's panel-collapse UI state (per-window, not a
	// global setting). Resolved from event.sender so a window only ever writes its
	// own state; an unregistered caller is a silent no-op. A later read via
	// windows:getState reflects the new value.
	ipcMain.handle(
		'windows:setPanelState',
		(event: Electron.IpcMainInvokeEvent, panel: Partial<WindowPanelState>): void => {
			const registry = requireDependency(getWindowRegistry, 'Window registry');
			const entry = resolveCallingWindow(event, registry);
			if (entry) registry.setPanelState(entry.id, panel);
		}
	);

	// Set (or clear, via empty string) a window's user-assigned name. Any window
	// may rename any window (the rename affordance lives in the Left Bar's Move to
	// Window submenu, which can target other windows), so this takes an explicit
	// windowId rather than resolving the caller. The registry emits `name-changed`,
	// which wireWindowRegistryBroadcast forwards to every renderer and the persist
	// listener saves to disk.
	ipcMain.handle(
		'windows:setName',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'setName' },
			async (windowId: string, name: string): Promise<{ renamed: boolean }> => {
				const registry = requireDependency(getWindowRegistry, 'Window registry');
				if (!registry.get(windowId)) return { renamed: false };
				registry.setName(windowId, name);
				return { renamed: true };
			}
		)
	);

	// On-screen bounds of a window. Defaults to the calling window; pass a
	// windowId to query a specific one (Phase 3 tab drag).
	// INERT as of the agent-level move rework (2026-07): only the removed tab
	// drag-out gesture read this (to snapshot bounds for drag-exit detection). See
	// the `findWindowAtPoint` note above - remove as part of the same sweep.
	ipcMain.handle(
		'windows:getBounds',
		(event: Electron.IpcMainInvokeEvent, windowId?: string): WindowBounds | null => {
			const registry = requireDependency(getWindowRegistry, 'Window registry');
			const entry = windowId
				? registry.get(windowId)
				: resolveCallingWindow(event, registry, { allowBridge: true });
			if (!entry || entry.browserWindow.isDestroyed()) return null;
			return entry.browserWindow.getBounds();
		}
	);
}
