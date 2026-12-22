/**
 * Persistence IPC Handlers
 *
 * This module handles IPC calls for:
 * - Settings: get/set/getAll
 * - Sessions: getAll/setAll
 * - Groups: getAll/setAll
 * - CLI activity: getActivity
 *
 * Extracted from main/index.ts to improve code organization.
 */

import { ipcMain, app, BrowserWindow } from 'electron';
import Store from 'electron-store';
import * as path from 'path';
import * as fs from 'fs/promises';
import { logger } from '../../utils/logger';
import { noteSentryAgentInventory } from '../../utils/sentry';
import { isWebContentsAvailable } from '../../utils/safe-send';
import {
	broadcastBridgeEvent,
	isBridgeInvokeEvent,
} from '../../web-server/handlers/bridgeHandlers';
import { forgetAgentActors } from '../../web-server/auth/turn-attribution';
import { getAutoRunLaunchQueue } from '../../autorun/autorun-launch-queue';
import { screenWebSettingWrite } from '../../../shared/webLogin';
import { getThemeById } from '../../themes';
import { WebServer } from '../../web-server';
import {
	WEB_SETTINGS_BROADCAST_KEYS,
	buildWebSettingsSnapshot,
} from '../../web-server/web-settings-snapshot';

// Re-export types from canonical source so existing imports from './persistence' still work
export type { MaestroSettings, SessionsData, GroupsData } from '../../stores/types';
import type { MaestroSettings, SessionsData, GroupsData, StoredSession } from '../../stores/types';
import type { Group, SessionCliActivity } from '../../../shared/types';
import type { PluginEvent } from '../../../shared/plugins/events';
import { buildSessionLifecycleEvents } from './plugin-session-events';
import { relocateSessionImages, resolveToDataUrl } from '../../storage/session-image-store';
import { backupGroupsBeforeWipe } from '../../stores/groups-backup';
import { backupSessionsBeforeWipe } from '../../stores/sessions-backup';
import { createKeyedWriteQueue } from '../../utils/atomic-json-store';
import { clearGhCache } from '../../utils/cliDetection';
import { mergeLifetimeCounter, mergeUsagePeaks, type UsagePeaks } from '../../../shared/usagePeaks';
import { mergeAutoRunStats } from '../../../shared/autoRunStatsMerge';
import { mergeKeyboardMasteryStats } from '../../../shared/keyboardMasteryMerge';
import { dropOrphanedTabs } from '../../../shared/tabStripMembership';
import { compactSessionToolOutputs } from '../../../shared/toolOutput';
import {
	mergeDeferredSessionContent,
	projectWebSession,
	readDeferredContent,
} from '../../stores/deferred-session-content';

/**
 * Shallow-compare cliActivity for the diff broadcast.
 *
 * Replaces a previous `JSON.stringify(prev) !== JSON.stringify(curr)` per
 * session per persistence flush, which was 2× O(stringify) per call. The
 * cliActivity producer (`useCliActivityMonitoring`) only ever sets the field
 * to `undefined` or to `{ playbookId, playbookName, startedAt }`, so a 4-step
 * primitive comparison is equivalent at all real call sites and an order of
 * magnitude cheaper.
 */
function cliActivityChanged(
	prev: SessionCliActivity | null | undefined,
	curr: SessionCliActivity | null | undefined
): boolean {
	// Existence change (one is null/undefined, the other isn't) - broadcast.
	if (!prev !== !curr) return true;
	// Both are nullish - no change.
	if (!prev || !curr) return false;
	// Both present - compare known fields.
	return (
		prev.playbookId !== curr.playbookId ||
		prev.playbookName !== curr.playbookName ||
		prev.startedAt !== curr.startedAt
	);
}

/**
 * Tell every OTHER window that settings changed on disk.
 *
 * The settings file watcher deliberately ignores writes the app makes itself
 * (see stores/write-tracker.ts): echoing a renderer's own write back to it
 * triggers an async `loadAllSettings()` that overwrites whatever the user is
 * typing, which is how the Conductor Profile textarea kept losing characters
 * and snapping the caret to the end. Peer windows still have to hear about it,
 * so route that here - immediately, and only to windows that did not write.
 */
function notifyPeerWindows(senderWebContentsId: number | undefined): void {
	for (const win of BrowserWindow.getAllWindows()) {
		if (!isWebContentsAvailable(win)) continue;
		if (win.webContents.id === senderWebContentsId) continue;
		win.webContents.send('settings:externalChange');
	}
}

/**
 * Agent lifecycle deltas pushed to every OTHER client after a sessions write.
 *
 * Desktop windows and web-desktop clients each run their own renderer with its
 * own session tree, and every one of them flushes that tree back to the same
 * store file. Without a push, a client only ever learns what the others did by
 * reloading: an agent created in the browser never appeared on the desktop, and
 * an agent closed in the browser was resurrected the moment the desktop's stale
 * copy went dirty and was merged back in (issues #1398 / #1492).
 */
export interface SessionLifecycleSyncPayload {
	/** Agents that entered the store, as stored. Restored verbatim by the peer. */
	added: StoredSession[];
	/** Agents that left the store. Peers drop them from their own list. */
	removedIds: string[];
}

/** Channel name for {@link SessionLifecycleSyncPayload} pushes. */
export const SESSION_LIFECYCLE_SYNC_CHANNEL = 'sessions:lifecycleSync';

/**
 * How many closed agent ids are remembered as tombstones.
 *
 * A peer's flush can already be in flight when a close lands, and that flush
 * carries the agent as a plain update - `setMany` appends an id it does not
 * recognise, so the agent the user just closed comes straight back. Refusing a
 * tombstoned id is what stops that.
 *
 * The bound is a COUNT rather than an age: "this agent was deliberately closed"
 * does not stop being true after a minute, and a client can be away far longer
 * than any window worth picking (a suspended mobile browser, a laptop lid). Ids
 * are never reused - every agent is created with a fresh one - so a tombstone
 * has nothing to block but a stale write, and the cap is only here to keep the
 * map from growing without end across a long-running process.
 */
const REMOVED_SESSION_TOMBSTONE_LIMIT = 1000;

/**
 * Send an agent lifecycle delta to every client except the one that wrote it.
 *
 * Electron windows are addressed individually so the sender can be skipped by
 * webContents id. Web-desktop clients go out through the bridge, which has no
 * per-client identity - a web sender therefore hears its own delta back, which
 * is harmless: applying it is a no-op (the added agent is already in its tree,
 * the removed one already gone).
 */
function broadcastSessionLifecycle(
	senderWebContentsId: number | undefined,
	payload: SessionLifecycleSyncPayload
): void {
	if (payload.added.length === 0 && payload.removedIds.length === 0) return;
	for (const win of BrowserWindow.getAllWindows()) {
		if (!isWebContentsAvailable(win)) continue;
		if (win.webContents.id === senderWebContentsId) continue;
		win.webContents.send(SESSION_LIFECYCLE_SYNC_CHANNEL, payload);
	}
	broadcastBridgeEvent(SESSION_LIFECYCLE_SYNC_CHANNEL, [
		{ ...payload, added: payload.added.map(projectWebSession) },
	]);
}

/**
 * The webContents id behind an IPC call, or undefined when there isn't one.
 *
 * A web-desktop call arrives through the bridge's synthetic event, which
 * carries no `sender` at all, so this must never dereference it blindly.
 */
function senderWebContentsIdOf(event: unknown): number | undefined {
	const sender = (event as { sender?: { id?: number; isDestroyed?: () => boolean } } | undefined)
		?.sender;
	if (!sender || typeof sender.id !== 'number') return undefined;
	try {
		if (sender.isDestroyed?.()) return undefined;
	} catch {
		return undefined;
	}
	return sender.id;
}

/**
 * Dependencies required for persistence handlers
 */
export interface PersistenceHandlerDependencies {
	settingsStore: Store<MaestroSettings>;
	sessionsStore: Store<SessionsData>;
	groupsStore: Store<GroupsData>;
	getWebServer: () => WebServer | null;
	/**
	 * Optional sink for metadata-only plugin lifecycle events. Wired to
	 * `pluginEventBus.emit` in index.ts; left undefined in tests / when the
	 * plugin subsystem is absent (emits are then simply skipped).
	 */
	emitPluginEvent?: (event: PluginEvent) => void;
	/** Resolve only after the deferred sessions document reaches disk. */
	flushSessionWrites: () => Promise<void>;
}

/**
 * Handles exposed by {@link registerPersistenceHandlers} for callers that emit
 * `session.activated` outside the debounced `setActiveSessionId` flush.
 */
export interface PersistenceHandlers {
	/**
	 * Record that a session was activated through a path OTHER than this module's
	 * debounced flush - specifically the plugin focus verbs in index.ts, which
	 * emit `session.activated` directly onto the same plugin event bus. Without
	 * this, the two emit paths keep separate dedupe state: the plugin emits B
	 * while `flushSessionActivated` still believes the last emitted id is A, so a
	 * later user navigation back to A is wrongly suppressed and subscribers stay
	 * stuck on B. Call this AFTER emitting so both paths share one last-emitted id.
	 */
	noteSessionActivated: (sessionId: string) => void;
}

/**
 * Register all persistence-related IPC handlers.
 */
export function registerPersistenceHandlers(
	deps: PersistenceHandlerDependencies
): PersistenceHandlers {
	const {
		settingsStore,
		sessionsStore,
		groupsStore,
		getWebServer,
		emitPluginEvent,
		flushSessionWrites,
	} = deps;
	const sessionWriteQueue = createKeyedWriteQueue();
	const queueWrite =
		<TArgs extends unknown[], TResult>(handler: (...args: TArgs) => Promise<TResult>) =>
		(...args: TArgs): Promise<TResult> =>
			sessionWriteQueue.enqueue('sessions', () => handler(...args));

	// Ids closed by a client, newest last. Read by every write path to refuse a
	// stale peer flush that would resurrect a closed agent (see
	// REMOVED_SESSION_TOMBSTONE_LIMIT). A Set preserves insertion order, which is
	// what makes eviction oldest-first.
	const removedSessionTombstones = new Set<string>();

	const rememberRemovedSessions = (ids: Iterable<string>): void => {
		for (const id of ids) {
			// Re-adding moves the id to the end, so a repeatedly closed agent stays
			// young rather than ageing out on its first close.
			removedSessionTombstones.delete(id);
			removedSessionTombstones.add(id);
		}
		while (removedSessionTombstones.size > REMOVED_SESSION_TOMBSTONE_LIMIT) {
			const oldest = removedSessionTombstones.values().next().value;
			if (oldest === undefined) break;
			removedSessionTombstones.delete(oldest);
		}
	};

	/**
	 * The sessions of a write, minus any it would resurrect.
	 *
	 * An id counts as a resurrection when it was closed and is NOT currently
	 * stored - the write is re-adding it rather than updating a live agent.
	 * A projected browser record without a stored counterpart is stale even
	 * after its tombstone has aged out. New agents have no deferred marker.
	 */
	const dropResurrections = (
		sessions: StoredSession[],
		storedIds: Set<string>
	): StoredSession[] => {
		return sessions.filter((session) => {
			if (storedIds.has(session.id)) return true;
			if (!removedSessionTombstones.has(session.id) && !session.deferredContent) return true;
			logger.debug('Ignored resurrection of a closed session', 'Sessions', {
				sessionId: session.id,
			});
			return false;
		});
	};

	/**
	 * The sessions of a web-desktop write, with each stored agent's AI tabs kept
	 * as stored.
	 *
	 * The desktop owns the AI tab inventory: a browser client creates and closes
	 * tabs by asking the desktop (`web:requestNewTab` / `web:requestCloseTab`)
	 * and mirrors the result from its `tabs_changed` snapshots. Its own copy of
	 * `aiTabs` is therefore never newer than the store, and can be much older: a
	 * phone that resumes after hours suspended flushes the tree it held before it
	 * caught up, and merging that copy closed every tab the desktop opened while
	 * it was away and reverted every rename (issue #1985). Agents the store does
	 * not hold yet keep the client's tabs, since there is nothing to protect.
	 */
	const keepStoredAiTabs = (
		sessions: StoredSession[],
		storedById: Map<string, StoredSession>
	): StoredSession[] =>
		sessions.map((session) => {
			const stored = storedById.get(session.id);
			if (!stored || !Array.isArray(stored.aiTabs) || session.aiTabs === stored.aiTabs) {
				return session;
			}
			return { ...session, aiTabs: stored.aiTabs };
		});

	// PERF: coalesce activeSessionId disk writes.
	//
	// The renderer calls sessions:setActiveSessionId immediately on every session
	// AND tab switch. Because activeSessionId lives in the same store file as the
	// (potentially large) sessions array, each switch synchronously re-serializes
	// and writeFileSync's the ENTIRE sessions store just to record which one is
	// focused - a field trace flagged this store write path as hot. A trailing
	// debounce collapses a burst of rapid navigation into a single write.
	//
	// Correctness: `pendingActiveSessionId` is a read-through shadow so
	// sessions:getActiveSessionId always returns the latest value even before the
	// flush lands. Losing at most ~400ms of "which session was focused" on a hard
	// crash is harmless (it defaults to the first session on restart), and we
	// flush synchronously on quit so a normal exit never loses it.
	const ACTIVE_SESSION_ID_DEBOUNCE_MS = 400;
	let pendingActiveSessionId: string | null = null;
	let activeSessionIdTimer: NodeJS.Timeout | null = null;

	const flushActiveSessionId = (): void => {
		if (activeSessionIdTimer) {
			clearTimeout(activeSessionIdTimer);
			activeSessionIdTimer = null;
		}
		if (pendingActiveSessionId === null) return;
		const id = pendingActiveSessionId;
		pendingActiveSessionId = null;
		try {
			sessionsStore.set('activeSessionId', id);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			logger.warn(
				`Failed to persist activeSessionId: ${code || (err as Error).message}`,
				'Sessions'
			);
		}
	};

	// Guarantee the last focus is persisted on a normal quit. before-quit fires
	// before windows close; the write is synchronous so it completes in-line.
	app.on('before-quit', flushActiveSessionId);

	// Metadata-only `session.activated` for subscribed plugins (events:subscribe).
	// Its own debounce, deliberately much shorter than the 400ms disk debounce
	// above: that one exists to avoid re-serializing the sessions store and is too
	// slow to feel live in a plugin surface, while emitting on every raw call would
	// spray events as the user arrow-keys down the Left Bar. Trailing-edge, so a
	// burst of navigation yields one event for the session actually landed on.
	const SESSION_ACTIVATED_DEBOUNCE_MS = 100;
	let pendingActivatedSessionId: string | null = null;
	let lastEmittedActivatedSessionId: string | null = null;
	let sessionActivatedTimer: NodeJS.Timeout | null = null;

	const flushSessionActivated = (): void => {
		sessionActivatedTimer = null;
		const id = pendingActivatedSessionId;
		pendingActivatedSessionId = null;
		if (!id || !emitPluginEvent) return;
		// Re-focusing the session the plugins were last told about is a no-op.
		if (id === lastEmittedActivatedSessionId) return;
		lastEmittedActivatedSessionId = id;
		emitPluginEvent({
			topic: 'session.activated',
			at: new Date().toISOString(),
			// `tabId` is intentionally omitted: the renderer only reports which
			// SESSION is focused here, and the stored session record's tab state can
			// lag the live one. The field stays optional for a future caller that
			// does know the tab.
			payload: { sessionId: id },
		});
	};

	// Shared dedupe hook for the plugin focus path (see PersistenceHandlers).
	// The plugin verbs emit `session.activated` themselves, bypassing the flush
	// above, so they must record the id here or the two paths desync.
	const noteSessionActivated = (sessionId: string): void => {
		if (!sessionId) return;
		lastEmittedActivatedSessionId = sessionId;
		// Supersede any pending debounced flush: a queued activation for a DIFFERENT
		// session (e.g. the user navigated to A and its 100ms timer is still armed)
		// would otherwise fire after this direct plugin emit for B and re-announce
		// A, leaving subscribers on the wrong session - the same desync class this
		// hook exists to prevent, just via the timer path. Drop the queued id and
		// cancel the timer so the direct emit is authoritative.
		pendingActivatedSessionId = null;
		if (sessionActivatedTimer) {
			clearTimeout(sessionActivatedTimer);
			sessionActivatedTimer = null;
		}
	};

	// Settings management
	ipcMain.handle('settings:get', async (_, key: string) => {
		const value = settingsStore.get(key);
		logger.debug(`Settings read: ${key}`, 'Settings', { key, value });
		return value;
	});

	// Hands-on time is a counter every client adds to: the desktop window and
	// each web-desktop client run their own tracker. Writing the total through
	// `settings:set` let each client overwrite the others with its own stale
	// copy, so time went backwards, and every web client's write made each
	// desktop window reload all settings (#2346). The sum happens here, against
	// the value on disk, and no other window needs telling: nothing reacts to
	// this counter, and each client takes the new total from the return value.
	// Time a full disk refused is kept here and added to the next write, since
	// the tracker has already let go of it.
	let unsavedActiveTimeMs = 0;
	ipcMain.handle('settings:addTotalActiveTimeMs', async (_event, deltaMs: unknown) => {
		const current = settingsStore.get('totalActiveTimeMs');
		const stored = typeof current === 'number' && Number.isFinite(current) ? current : 0;
		if (typeof deltaMs !== 'number' || !Number.isFinite(deltaMs) || deltaMs <= 0) {
			return stored + unsavedActiveTimeMs;
		}
		const next = stored + unsavedActiveTimeMs + deltaMs;
		try {
			settingsStore.set('totalActiveTimeMs', next);
		} catch (err) {
			// ENOSPC / ENFILE are transient disk issues, as in settings:set below.
			// Anything else is unexpected and goes to Sentry.
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== 'ENOSPC' && code !== 'ENFILE') throw err;
			unsavedActiveTimeMs += deltaMs;
			logger.warn(`Failed to persist setting 'totalActiveTimeMs': ${code}`, 'Settings');
			return next;
		}
		unsavedActiveTimeMs = 0;
		logger.debug('Settings updated: totalActiveTimeMs', 'Settings', { value: next });
		return next;
	});

	ipcMain.handle('settings:set', async (event, key: string, rawValue: any) => {
		// A web client can send any JSON here, and electron-store reads an object
		// key as a batch of writes, which would slip past every per-key rule below.
		if (typeof key !== 'string' || key.length === 0) {
			throw new Error('settings:set requires a setting key string');
		}
		// A web client may not switch desktop-only Encore flags (Web Login).
		let value = rawValue;
		if (isBridgeInvokeEvent(event)) {
			const screened = screenWebSettingWrite(key, rawValue, () =>
				settingsStore.get('encoreFeatures')
			);
			if (!screened.ok) {
				logger.warn(`Refused web settings write: ${screened.error}`, 'Settings', { key });
				throw new Error(screened.error);
			}
			value = screened.value;
		}
		// `usageStats` holds lifetime high-water marks, so a write may only ever
		// raise them. Enforcing that here - against the value on disk rather than
		// against any caller's in-memory copy - is what makes the invariant hold
		// no matter who writes: a renderer that has not finished hydrating (its
		// copy is still zeroed), a second window with a staler copy, or the web
		// client. See src/shared/usagePeaks.ts for the incidents this prevents.
		// `autoRunStats` (Conductor time, runs, badges) is the same shape of
		// invariant and was lost the same way - see src/shared/autoRunStatsMerge.ts.
		// So was `keyboardMasteryStats` (used shortcuts, levels) - see
		// src/shared/keyboardMasteryMerge.ts.
		// `totalActiveTimeMs` (hands-on time) is added to through
		// `settings:addTotalActiveTimeMs`, but a browser tab still running a build
		// from before that handler writes its own stale total here. One such write
		// took a 247 hour counter back to near zero.
		const toPersist =
			key === 'usageStats'
				? mergeUsagePeaks(
						settingsStore.get('usageStats') as Partial<UsagePeaks> | undefined,
						value as Partial<UsagePeaks>
					)
				: key === 'autoRunStats'
					? mergeAutoRunStats(settingsStore.get('autoRunStats'), value)
					: key === 'keyboardMasteryStats'
						? mergeKeyboardMasteryStats(settingsStore.get('keyboardMasteryStats'), value)
						: key === 'totalActiveTimeMs'
							? mergeLifetimeCounter(settingsStore.get('totalActiveTimeMs'), value)
							: value;
		try {
			settingsStore.set(key, toPersist);
		} catch (err) {
			// ENOSPC / ENFILE errors are transient disk issues - log and return false
			// so the renderer doesn't see an unhandled rejection.
			const code = (err as NodeJS.ErrnoException).code;
			logger.warn(
				`Failed to persist setting '${key}': ${code || (err as Error).message}`,
				'Settings'
			);
			return false;
		}
		logger.info(`Settings updated: ${key}`, 'Settings', { key, value: toPersist });

		// Settings are global: cascade this change to every OTHER window so all
		// windows stay in unison (e.g. a theme switch applies everywhere at once).
		// This is the deterministic in-app path; the settings file watcher handles
		// external (maestro-cli) edits. The sender is skipped deliberately - see
		// notifyPeerWindows.
		notifyPeerWindows(event?.sender?.id);

		// Pointing at a different gh binary invalidates every cached gh fact:
		// detection, resolved path, and auth status were all reached against the
		// old one. Without this the new path is ignored until the app restarts.
		if (key === 'ghPath') {
			clearGhCache();
			logger.info('Cleared gh CLI detection cache after ghPath change', 'Settings');
		}

		const webServer = getWebServer();
		// Broadcast theme changes to connected web clients
		if (key === 'activeThemeId' && webServer && webServer.getWebClientCount() > 0) {
			const theme = getThemeById(value);
			if (theme) {
				webServer.broadcastThemeChange(theme);
				logger.info(`Broadcasted theme change to web clients: ${value}`, 'WebServer');
			}
		}

		// Broadcast Bionify reading-mode changes to connected web clients
		if (key === 'bionifyReadingMode' && webServer && webServer.getWebClientCount() > 0) {
			webServer.broadcastBionifyReadingModeChange(Boolean(value));
			logger.info(
				`Broadcasted Bionify reading mode change to web clients: ${Boolean(value)}`,
				'WebServer'
			);
		}

		// Broadcast custom commands changes to connected web clients
		if (key === 'customAICommands' && webServer && webServer.getWebClientCount() > 0) {
			webServer.broadcastCustomCommands(value);
			logger.info(
				`Broadcasted custom commands change to web clients: ${value.length} commands`,
				'WebServer'
			);
		}

		// Broadcast generic web-relevant settings to connected web clients so
		// desktop-originated edits land live (no reload required). The matching
		// web→desktop write path also calls broadcastSettingsChanged via the
		// same snapshot helper.
		if (WEB_SETTINGS_BROADCAST_KEYS.has(key) && webServer && webServer.getWebClientCount() > 0) {
			webServer.broadcastSettingsChanged(buildWebSettingsSnapshot(settingsStore));
		}

		return true;
	});

	ipcMain.handle('settings:getAll', async () => {
		const settings = settingsStore.store;
		logger.debug('All settings retrieved', 'Settings', { count: Object.keys(settings).length });
		return settings;
	});

	// Sessions persistence
	// The orphan repair runs on the first load of this process only, before any
	// renderer holds state. A later load (a reload, a second window, a browser
	// bootstrap) races renderers that are mid-write, where dropping a record is
	// never safe.
	let orphanRepairDone = false;
	const loadStoredSessions = async (): Promise<StoredSession[]> => {
		const sessions = sessionsStore.get('sessions', []);
		// Heal legacy sessions files: relocate any images still stored inline as
		// base64 data URLs into the content-addressed image store, returning
		// lightweight refs. Before this existed, pasted screenshots ballooned
		// maestro-sessions.json to hundreds of MB (264MB in one field trace),
		// freezing the main thread on every read/write. The scan is cheap and a
		// no-op once healed (already-relocated sessions carry only refs). We
		// rewrite the store once so the next launch reads the small file.
		try {
			const { sessions: relocated, relocated: imageCount } = await relocateSessionImages(sessions);
			let toolOutputCount = 0;
			// Tabs with no slot in the strip are closes that did not fully apply
			// (#2008). Restore would put each one back as a chip, so finish the
			// close here. Their transcripts stay in their provider sessions.
			let orphanedTabCount = 0;
			const repairOrphans = !orphanRepairDone;
			orphanRepairDone = true;
			const compacted = relocated.map((session) => {
				const { session: repaired, dropped } = repairOrphans
					? dropOrphanedTabs(session)
					: { session, dropped: 0 };
				orphanedTabCount += dropped;
				const result = compactSessionToolOutputs(repaired);
				toolOutputCount += result.compacted;
				return result.session;
			});
			if (imageCount > 0 || toolOutputCount > 0 || orphanedTabCount > 0) {
				sessionsStore.set('sessions', compacted);
				if (imageCount > 0) {
					logger.info(
						`Relocated ${imageCount} inline session image(s) out of maestro-sessions.json`,
						'Sessions'
					);
				}
				if (toolOutputCount > 0) {
					logger.info(
						`Compacted ${toolOutputCount} oversized tool result(s) in maestro-sessions.json`,
						'Sessions'
					);
				}
				if (orphanedTabCount > 0) {
					logger.info(
						`Removed ${orphanedTabCount} closed tab(s) left without a tab-strip slot in maestro-sessions.json`,
						'Sessions'
					);
				}
				logger.debug(`Loaded ${compacted.length} sessions from store`, 'Sessions');
				return compacted;
			}
		} catch (err) {
			// Never let migration block loading sessions. Fall through and return
			// the sessions as-is; the write boundary will retry on the next save.
			logger.warn(`Session migration on load failed: ${(err as Error).message}`, 'Sessions', err);
		}
		logger.debug(`Loaded ${sessions.length} sessions from store`, 'Sessions');
		return sessions;
	};
	ipcMain.handle('sessions:getAll', loadStoredSessions);
	ipcMain.handle('sessions:getBootstrap', async () =>
		(await loadStoredSessions()).map(projectWebSession)
	);
	ipcMain.handle(
		'sessions:getDeferredContent',
		async (_, sessionId: string, tabId: string | null, includeCommands: boolean) =>
			readDeferredContent(
				sessionsStore.get('sessions', []).find((item) => item.id === sessionId),
				sessionId,
				tabId,
				includeCommands
			)
	);

	// Resolve a `maestro-image://` reference (or passthrough data URL) back to a
	// data URL. Used by surfaces that cannot load the maestro-image protocol
	// directly (HTML export, clipboard copy, and any renderer code that needs the
	// raw bytes rather than an <img src>).
	ipcMain.handle('images:resolve', async (_, ref: string): Promise<string | null> => {
		return resolveToDataUrl(ref);
	});

	ipcMain.handle('sessions:getActiveSessionId', async () => {
		// Read-through the pending value so a debounced-but-not-yet-flushed write
		// is still visible to readers.
		if (pendingActiveSessionId !== null) return pendingActiveSessionId;
		return sessionsStore.get('activeSessionId', '');
	});

	ipcMain.handle('sessions:setActiveSessionId', async (_, id: string) => {
		// Coalesce rapid navigation into one disk write (see flushActiveSessionId).
		pendingActiveSessionId = id;
		if (activeSessionIdTimer) clearTimeout(activeSessionIdTimer);
		activeSessionIdTimer = setTimeout(flushActiveSessionId, ACTIVE_SESSION_ID_DEBOUNCE_MS);

		// Separate, shorter debounce for the plugin event (see flushSessionActivated).
		if (emitPluginEvent && typeof id === 'string' && id) {
			pendingActivatedSessionId = id;
			if (sessionActivatedTimer) clearTimeout(sessionActivatedTimer);
			sessionActivatedTimer = setTimeout(flushSessionActivated, SESSION_ACTIVATED_DEBOUNCE_MS);
		}
	});

	/**
	 * Incremental session persistence: merge a subset of dirty sessions into
	 * the existing stored sessions, optionally removing some by id.
	 *
	 * This is the preferred path for the renderer's debounced persistence -
	 * it avoids cloning + serializing the entire sessions tree on every
	 * change. `sessions:setAll` remains as the bootstrap path and as a
	 * fallback when no diff baseline is available.
	 *
	 * Semantics:
	 *  - `updates`: sessions to merge. If id matches an existing session,
	 *    replaces it. If id is new, appends it. Order of new sessions
	 *    follows the order in `updates`.
	 *  - `removeIds`: sessions to remove. Applied alongside updates; a
	 *    session in both lists is removed (remove wins).
	 *  - Sessions not mentioned in either list are preserved as-is.
	 *  - Broadcasts to web clients fire only for the touched sessions
	 *    (added / state-changed / explicitly removed).
	 */
	ipcMain.handle(
		'sessions:setMany',
		queueWrite(async (event, input: StoredSession[] = [], removeIds: string[] = []) => {
			// Relocate any freshly-pasted inline images (data URLs) in the dirty
			// sessions to the image store before they hit disk, so the sessions
			// JSON only ever grows by lightweight refs.
			const { sessions: relocatedUpdates } = await relocateSessionImages(input);
			const previousSessions = sessionsStore.get('sessions', []);
			const previousMap = new Map(previousSessions.map((s) => [s.id, s]));
			// Drop any agent this write would resurrect: another client closed it
			// moments ago and this flush was already in flight with a stale copy.
			const liveUpdates = dropResurrections(relocatedUpdates, new Set(previousMap.keys()));
			const updates = isBridgeInvokeEvent(event)
				? keepStoredAiTabs(liveUpdates, previousMap)
				: liveUpdates;
			const removeSet = new Set(removeIds);
			const updateMap = new Map(updates.map((s) => [s.id, s]));

			// Build merged array preserving the existing order. Apply updates and
			// skip removals in a single pass, then append any new sessions whose
			// ids weren't seen in the existing array.
			const merged: StoredSession[] = [];
			for (const prev of previousSessions) {
				if (removeSet.has(prev.id)) continue;
				const update = updateMap.get(prev.id);
				if (update) {
					merged.push(mergeDeferredSessionContent(update, prev));
					updateMap.delete(prev.id);
				} else {
					merged.push(prev);
				}
			}
			for (const newSession of updateMap.values()) {
				if (removeSet.has(newSession.id)) continue;
				merged.push(mergeDeferredSessionContent(newSession, undefined));
			}
			const sessionsToPersist = merged.map((session) => compactSessionToolOutputs(session).session);

			// Lifecycle logging (parallel to setAll's debug logs)
			for (const session of updates) {
				if (!previousMap.has(session.id) && !removeSet.has(session.id)) {
					logger.debug('Session created', 'Sessions', {
						sessionId: session.id,
						name: session.name,
						toolType: session.toolType,
						cwd: session.cwd,
					});
				}
			}
			for (const id of removeIds) {
				const prev = previousMap.get(id);
				if (prev) {
					logger.debug('Session destroyed', 'Sessions', {
						sessionId: prev.id,
						name: prev.name,
					});
				}
			}

			const webServer = getWebServer();
			if (webServer && webServer.getWebClientCount() > 0) {
				for (const session of updates) {
					if (removeSet.has(session.id)) continue;
					const prev = previousMap.get(session.id);
					if (prev) {
						if (
							prev.state !== session.state ||
							prev.inputMode !== session.inputMode ||
							prev.name !== session.name ||
							prev.cwd !== session.cwd ||
							cliActivityChanged(prev.cliActivity, session.cliActivity)
						) {
							webServer.broadcastSessionStateChange(session.id, session.state, {
								name: session.name,
								toolType: session.toolType,
								inputMode: session.inputMode,
								cwd: session.cwd,
								cliActivity: session.cliActivity,
							});
						}
					} else {
						webServer.broadcastSessionAdded({
							id: session.id,
							name: session.name,
							toolType: session.toolType,
							state: session.state,
							inputMode: session.inputMode,
							cwd: session.cwd,
							groupId: session.groupId || null,
							groupName: session.groupName || null,
							groupEmoji: session.groupEmoji || null,
							parentSessionId: session.parentSessionId || null,
							worktreeBranch: session.worktreeBranch || null,
						});
					}
				}
				for (const id of removeIds) {
					if (previousMap.has(id)) {
						webServer.broadcastSessionRemoved(id);
					}
				}
			}

			try {
				await backupSessionsBeforeWipe(previousSessions, sessionsToPersist, sessionsStore.path);
				sessionsStore.set('sessions', sessionsToPersist);
				// Preserve the renderer acknowledgement contract: true means this
				// revision reached disk, not merely the in-memory cache.
				await flushSessionWrites();
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				// Recoverable filesystem errors - the next debounced flush will
				// retry when conditions improve. Log warn and return false so
				// the renderer's flush path can mark the write as unconfirmed.
				if (code === 'ENOSPC' || code === 'ENFILE' || code === 'EMFILE') {
					logger.warn(`Failed to persist sessions (setMany): ${code}`, 'Sessions');
					return false;
				}
				// Anything else is unexpected - log error and rethrow so
				// withIpcErrorLogging surfaces it to Sentry. Per CLAUDE.md
				// §"Error Handling & Sentry", silent swallows hide bugs from
				// production telemetry.
				logger.error(
					`Unexpected error persisting sessions (setMany): ${(err as Error).message}`,
					'Sessions',
					err
				);
				throw err;
			}

			// Crash-report context (agent count + provider types); no-op unless changed.
			noteSentryAgentInventory(sessionsToPersist);

			// Tell the other clients (desktop windows + web-desktop) what entered and
			// left, so an agent created or closed in one of them stops being
			// invisible to - and resurrectable by - the rest.
			const removedIds = removeIds.filter((id) => previousMap.has(id));
			rememberRemovedSessions(removedIds);
			// A closed agent can never produce another turn, so drop whatever the
			// spawn path noted about who was driving its tabs.
			for (const id of removedIds) forgetAgentActors(id);
			// Nor can it run a queued Auto Run.
			for (const id of removedIds) getAutoRunLaunchQueue()?.forget(id);
			broadcastSessionLifecycle(senderWebContentsIdOf(event), {
				added: sessionsToPersist.filter((s) => !previousMap.has(s.id) && !removeSet.has(s.id)),
				removedIds,
			});

			// Surface metadata-only lifecycle events to subscribed plugins
			// (events:subscribe). Re-authorized per delivery against live grants.
			if (emitPluginEvent) {
				const at = new Date().toISOString();
				for (const event of buildSessionLifecycleEvents(previousMap, sessionsToPersist, at)) {
					emitPluginEvent(event);
				}
			}

			return true;
		})
	);

	ipcMain.handle(
		'sessions:setAll',
		queueWrite(async (event, input: StoredSession[]) => {
			// Relocate inline images (data URLs) out of the sessions before they hit
			// disk. setAll is the bootstrap/first-flush path, so this also migrates a
			// legacy in-memory sessions tree the first time it is persisted.
			const { sessions: relocatedSessions } = await relocateSessionImages(input);
			// Get previous sessions to detect changes
			const previousSessions = sessionsStore.get('sessions', []);
			const previousSessionMap = new Map(previousSessions.map((s) => [s.id, s]));
			// Same resurrection guard as setMany: a client that loaded before another
			// closed an agent still carries it, and this path would write it back.
			const liveSessions = dropResurrections(relocatedSessions, new Set(previousSessionMap.keys()));
			const sessions = isBridgeInvokeEvent(event)
				? keepStoredAiTabs(liveSessions, previousSessionMap)
				: liveSessions;
			const incomingIds = new Set(sessions.map((s) => s.id));
			// setAll is a client's opening snapshot, so an omitted id means the client
			// never saw that agent. Only setMany's explicit removeIds may delete one.
			for (const previousSession of previousSessions) {
				if (!incomingIds.has(previousSession.id)) {
					sessions.push(previousSession);
				}
			}
			const sessionsToPersist = sessions.map(
				(session) =>
					compactSessionToolOutputs(
						mergeDeferredSessionContent(session, previousSessionMap.get(session.id))
					).session
			);

			// Log session lifecycle events at DEBUG level
			for (const session of sessionsToPersist) {
				const prevSession = previousSessionMap.get(session.id);
				if (!prevSession) {
					// New session created
					logger.debug('Session created', 'Sessions', {
						sessionId: session.id,
						name: session.name,
						toolType: session.toolType,
						cwd: session.cwd,
					});
				}
			}
			const webServer = getWebServer();
			// Detect and broadcast changes to web clients
			if (webServer && webServer.getWebClientCount() > 0) {
				// Check for state changes in existing sessions
				for (const session of sessionsToPersist) {
					const prevSession = previousSessionMap.get(session.id);
					if (prevSession) {
						// Session exists - check if state or other tracked properties changed
						if (
							prevSession.state !== session.state ||
							prevSession.inputMode !== session.inputMode ||
							prevSession.name !== session.name ||
							prevSession.cwd !== session.cwd ||
							cliActivityChanged(prevSession.cliActivity, session.cliActivity)
						) {
							webServer.broadcastSessionStateChange(session.id, session.state, {
								name: session.name,
								toolType: session.toolType,
								inputMode: session.inputMode,
								cwd: session.cwd,
								cliActivity: session.cliActivity,
							});
						}
					} else {
						// New session added
						webServer.broadcastSessionAdded({
							id: session.id,
							name: session.name,
							toolType: session.toolType,
							state: session.state,
							inputMode: session.inputMode,
							cwd: session.cwd,
							groupId: session.groupId || null,
							groupName: session.groupName || null,
							groupEmoji: session.groupEmoji || null,
							parentSessionId: session.parentSessionId || null,
							worktreeBranch: session.worktreeBranch || null,
							autoRunFolderPath: session.autoRunFolderPath || null,
						});
					}
				}
			}

			try {
				sessionsStore.set('sessions', sessionsToPersist);
				await flushSessionWrites();
			} catch (err) {
				// ENOSPC, ENFILE, or JSON serialization failures are recoverable -
				// the next debounced write will succeed when conditions improve.
				// Log but don't throw so the renderer doesn't see an unhandled rejection.
				const code = (err as NodeJS.ErrnoException).code;
				logger.warn(`Failed to persist sessions: ${code || (err as Error).message}`, 'Sessions');
				return false;
			}

			// Crash-report context (agent count + provider types); no-op unless changed.
			noteSentryAgentInventory(sessionsToPersist);

			// Tell the other clients about agents this bootstrap flush introduced.
			// Only ADDITIONS travel from here: setAll is a client's opening statement
			// of its own tree, made before it can have heard about anything a peer
			// created since it loaded, so treating an absent id as a close would let
			// one client's stale snapshot delete another's live agents. Real closes
			// arrive as explicit `removeIds` through setMany.
			broadcastSessionLifecycle(senderWebContentsIdOf(event), {
				added: sessionsToPersist.filter((s) => !previousSessionMap.has(s.id)),
				removedIds: [],
			});

			// Surface metadata-only lifecycle events to subscribed plugins
			// (events:subscribe). Re-authorized per delivery against live grants.
			if (emitPluginEvent) {
				const at = new Date().toISOString();
				for (const event of buildSessionLifecycleEvents(
					previousSessionMap,
					sessionsToPersist,
					at
				)) {
					emitPluginEvent(event);
				}
			}

			return true;
		})
	);

	// Groups persistence
	ipcMain.handle('groups:getAll', async () => {
		return groupsStore.get('groups', []);
	});

	ipcMain.handle('groups:setAll', async (_, groups: Group[]) => {
		try {
			// Back the registry up before letting an empty one replace it.
			//
			// Emptying the group registry is unrecoverable: the group rows carry the
			// names, emoji and collapsed state, and nothing else on disk holds a
			// second copy. Agents keep their `groupId`, so the ids survive and point
			// at rows that no longer exist. A single bad write costs the user every
			// group they have.
			//
			// Deleting the last group is a legitimate thing to do, so this does not
			// refuse the write - it keeps a copy first, which turns a permanent loss
			// into a recoverable one. It sits here rather than in the renderer on
			// purpose: the CLI (`remove-group`) and the web bridge reach the store
			// through this same handler, so guarding at one caller would not cover
			// the others.
			await backupGroupsBeforeWipe(groupsStore, groups);
			groupsStore.set('groups', groups);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			logger.warn(`Failed to persist groups: ${code || (err as Error).message}`, 'Groups');
			return false;
		}
		return true;
	});

	// CLI activity (for detecting when CLI is running playbooks)
	ipcMain.handle('cli:getActivity', async () => {
		try {
			const cliActivityPath = path.join(app.getPath('userData'), 'cli-activity.json');
			const content = await fs.readFile(cliActivityPath, 'utf-8');
			const data = JSON.parse(content);
			return data.activities || [];
		} catch {
			// File doesn't exist or is invalid - return empty array
			return [];
		}
	});

	return { noteSessionActivated };
}
