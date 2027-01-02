import { getDispatchCallbackRegistry } from '../../dispatch-callbacks';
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

import { markTipSeen, getTipById } from '../../../shared/didYouKnow';
import { ipcMain, app, BrowserWindow } from 'electron';
import Store from 'electron-store';
import * as path from 'path';
import * as fs from 'fs/promises';
import { logger } from '../../utils/logger';
import { captureException, noteSentryAgentInventory } from '../../utils/sentry';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { removeSessionCaptures } from '../../process-listeners/context-timeline-log';
import {
	broadcastBridgeEvent,
	hasBridgeSubscribers,
	isBridgeInvokeEvent,
	isCliBridgeInvokeEvent,
	onBridgeConnectedClientsChanged,
} from '../../web-server/handlers/bridgeHandlers';
import { forgetAgentActors } from '../../web-server/auth/turn-attribution';
import { deleteJourney } from '../../user-journey-manager';
import { getAutoRunLaunchQueue } from '../../autorun/autorun-launch-queue';
import { screenWebSettingWrite } from '../../../shared/webLogin';
import { getThemeById } from '../../themes';
import { WebServer } from '../../web-server';
import { broadcastDesktopQueueChanges } from '../../web-server/queue-change-broadcast';
import { broadcastStoredTabChanges } from '../../web-server/stored-tab-broadcast';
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
import {
	parkTabTranscript,
	parkedTranscripts,
	readParkedRows,
	withParkedTabsForOldClient,
	type ParkTranscriptResult,
	type ParkedTranscriptReadResult,
} from '../../storage/parked-transcript-store';
import type { ParkableRow, ParkableTab } from '../../../shared/parkedTranscript';
import { isAiTabProcessActive, type ProcessLivenessProbe } from '../../utils/agent-busy';
import { isAiTabRetryPending } from '../../utils/ai-tab-retry-state';
import { backupGroupsBeforeWipe } from '../../stores/groups-backup';
import { backupSessionsBeforeWipe } from '../../stores/sessions-backup';
import { createKeyedWriteQueue } from '../../utils/atomic-json-store';
import { clearGhCache } from '../../utils/cliDetection';
import { mergeLifetimeCounter, mergeUsagePeaks, type UsagePeaks } from '../../../shared/usagePeaks';
import { mergeAutoRunStats } from '../../../shared/autoRunStatsMerge';
import { mergeKeyboardMasteryStats } from '../../../shared/keyboardMasteryMerge';
import { dropOrphanedTabs } from '../../../shared/tabStripMembership';
import { compactSessionToolOutputs } from '../../../shared/toolOutput';
import { holdsFileTreeCache, withoutFileTreeCache } from '../../../shared/fileTreeCache';
import { withRestingAgent } from '../../../shared/aiTabTurnState';
import { withShellCardsClosed } from '../../../shared/chatShellCommands';
import { normalizeStoredClosedTabs } from '../../../shared/closedTabHistory';
import {
	keepHostFileTabBaseline,
	keepHostFileTabContent,
	keepHostTabLogs,
	mergeDeferredSessionContent,
	projectDesktopSession,
	projectWebSession,
	projectWebSessionForBroadcast,
	readDeferredContent,
	readDeferredFileTabContent,
	withStoredTabTranscript,
} from '../../stores/deferred-session-content';
import { hydrateRemoteSessionLogs } from '../../../shared/deferredSessionContent';
import { nativeCurrentTurns } from '../../pianola/current-turn';
import type { SessionTranscriptPatch } from '../../../shared/sessionTranscript';
import {
	buildSparseSessionDeltaPair,
	isSparseRow,
	mergeSessionPersistenceChanges,
	samePersistedValue,
} from '../../../shared/sessionPersistenceMerge';
import { isEncoreFeatureEnabled } from '../../../shared/encoreFeatureDefaults';
import { canonicalJson } from '../../../shared/canonicalJson';
import {
	applyAgentEnvVarChanges,
	carryEnvVarsAcrossProviderSwitch,
	listAgentEnvVars,
	parseAgentEnvVarChanges,
	type AgentEnvVarEntry,
	type AgentEnvVarRecords,
} from '../../../shared/agentEnvVarEdit';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { acpLaunchChanged } from '../../../shared/acp/capabilities';
import type {
	ConfirmQueueItem,
	ReleaseQueueItem,
	QueueItemReceipt,
	QueueItemReceiptRequest,
} from '../../stores/queue-item-receipt';
import { onStoreKeyWrite } from '../../stores/store-watch';
import { mergeGroupPersistenceChanges } from '../../../shared/groupHierarchy';
import { withFederationHostingDefaultOff } from '../../../shared/federationAuto';
import { isStationPointer, readLiftedTo } from '../../../shared/maestro-lib/agents/lift-pointer';
import { isHostingSwitchKey, readHostingSwitches } from '../../federation/hosting-gate';
import { migrateFederationHostingDefaultOff } from '../../stores/migrations/federation-hosting-default-off';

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
 * The agent list with one refused `sessions:setMany` taken back out (#2199): each record that save
 * wrote is put back as it was before it (or dropped, if the save added it), and each record it
 * removed is put back in its old place. A record another writer changed since (a plugin action,
 * which does not wait in the save queue) is kept as that writer left it, and so is every record
 * the save did not touch.
 */
export function undoRefusedSessionsSave<T extends { id: string }>(
	current: readonly T[],
	previous: readonly T[],
	written: readonly T[],
	touchedIds: ReadonlySet<string>
): T[] {
	const previousById = new Map(previous.map((session) => [session.id, session]));
	const writtenById = new Map(written.map((session) => [session.id, canonicalJson(session)]));
	const writtenRecords = new Map(written.map((session) => [session.id, session]));
	const result = current.flatMap((session) => {
		const mine = writtenById.get(session.id);
		if (!touchedIds.has(session.id) || mine === undefined) return [session];
		const before = previousById.get(session.id);
		if (mine === canonicalJson(session)) return before ? [before] : [];
		// Another writer changed this record since: take back only the fields this save wrote and
		// nobody changed after it (a refused Move Back's `liftedTo` and queue), keep the rest.
		if (!before) return [session];
		const ours = writtenRecords.get(session.id) as Record<string, unknown>;
		const prior = before as Record<string, unknown>;
		const merged: Record<string, unknown> = { ...(session as Record<string, unknown>) };
		for (const key of new Set([...Object.keys(ours), ...Object.keys(prior)])) {
			const now = merged[key];
			const wrote = ours[key];
			const same =
				now === undefined || wrote === undefined
					? now === wrote
					: canonicalJson(now) === canonicalJson(wrote);
			if (!same) continue;
			if (key in prior) merged[key] = prior[key];
			else delete merged[key];
		}
		return [merged as T];
	});
	// What the save removed and no writer added back since, in its old place.
	const present = new Set(current.map((session) => session.id));
	previous.forEach((session, index) => {
		if (writtenById.has(session.id) || present.has(session.id)) return;
		result.splice(Math.min(index, result.length), 0, session);
	});
	return result;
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
function notifyPeerWindows(
	senderWebContentsId: number | undefined,
	change?: { key: string; value: unknown }
): void {
	for (const win of BrowserWindow.getAllWindows()) {
		if (!isWebContentsAvailable(win)) continue;
		if (win.webContents.id === senderWebContentsId) continue;
		if (change !== undefined) {
			win.webContents.send('settings:externalChange', change);
		} else {
			win.webContents.send('settings:externalChange');
		}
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
	updated?: StoredSession[];
	baselines?: StoredSession[];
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
 * Which BrowserWindows hear agent lifecycle deltas. Defaults to all of them;
 * main narrows it to app windows at startup with
 * {@link setSessionLifecycleRecipientFilter}.
 */
let isSessionLifecycleRecipient: (win: BrowserWindow) => boolean = () => true;

/**
 * Restrict lifecycle deltas to the windows that consume them. Only app windows
 * mount `App`, and with it `useSessionLifecycleSync`. Quick Chat, the Cadenza
 * HUD, floating widgets and offscreen browser pages never listen, yet each
 * `webContents.send` structured-clones the whole payload (full copies of every
 * updated agent and its baseline). A Nov 2026 field trace put 291 of the 370
 * samples under this broadcast in those sends, and the sender window is already
 * skipped, so all of them went to windows that drop the message.
 */
export function setSessionLifecycleRecipientFilter(filter: (win: BrowserWindow) => boolean): void {
	isSessionLifecycleRecipient = filter;
}

/**
 * Send an agent lifecycle delta to every client except the one that wrote it.
 *
 * Electron windows are addressed individually so the sender can be skipped by
 * webContents id. Web-desktop clients go out through the bridge, which has no
 * per-client identity - a web sender therefore hears its own delta back, which
 * is harmless: applying it is a no-op (the added agent is already in its tree,
 * the removed one already gone).
 */
export function broadcastSessionLifecycle(
	senderWebContentsId: number | undefined,
	payload: SessionLifecycleSyncPayload
): void {
	if (payload.added.length === 0 && payload.removedIds.length === 0 && !payload.updated?.length)
		return;
	const desktopTargets = BrowserWindow.getAllWindows().filter(
		(win) =>
			isWebContentsAvailable(win) &&
			win.webContents.id !== senderWebContentsId &&
			isSessionLifecycleRecipient(win)
	);
	if (desktopTargets.length > 0) {
		let desktopPayload: SessionLifecycleSyncPayload | null = payload;
		if (payload.updated?.length) {
			const rawBaselineById = new Map(
				(payload.baselines ?? []).map((session) => [session.id, session])
			);
			const sparseDesktopUpdated: StoredSession[] = [];
			const sparseDesktopBaselines: StoredSession[] = [];
			for (const session of payload.updated) {
				const prev = rawBaselineById.get(session.id);
				if (prev) {
					const sparse = buildSparseSessionDeltaPair(session, prev);
					if (!sparse) continue;
					sparseDesktopUpdated.push(sparse.update);
					sparseDesktopBaselines.push(sparse.baseline);
				} else {
					sparseDesktopUpdated.push(session);
				}
			}
			if (
				payload.added.length === 0 &&
				payload.removedIds.length === 0 &&
				sparseDesktopUpdated.length === 0
			) {
				desktopPayload = null;
			} else {
				desktopPayload = {
					added: payload.added,
					removedIds: payload.removedIds,
					...(sparseDesktopUpdated.length > 0 && {
						updated: sparseDesktopUpdated,
						...(sparseDesktopBaselines.length > 0 && { baselines: sparseDesktopBaselines }),
					}),
				};
			}
		}
		if (desktopPayload) {
			for (const win of desktopTargets) {
				win.webContents.send(SESSION_LIFECYCLE_SYNC_CHANNEL, desktopPayload);
			}
		}
	}
	if (typeof hasBridgeSubscribers === 'function' && !hasBridgeSubscribers()) {
		return;
	}
	const projectedAdded = payload.added.map(projectWebSession);
	let projectedUpdated: StoredSession[] | undefined;
	let projectedBaselines: StoredSession[] | undefined;
	let sparseUpdated: StoredSession[] | undefined;
	let sparseBaselines: StoredSession[] | undefined;
	if (payload.updated?.length) {
		const rawBaselineById = new Map(
			(payload.baselines ?? []).map((session) => [session.id, session])
		);
		const baselineById = new Map(
			(payload.baselines ?? []).map((session) => [
				session.id,
				projectWebSessionForBroadcast(session),
			])
		);
		const changedFullUpdated: StoredSession[] = [];
		const changedFullBaselines: StoredSession[] = [];
		const changedSparseUpdated: StoredSession[] = [];
		const changedSparseBaselines: StoredSession[] = [];
		for (const session of payload.updated) {
			const rawPrev = rawBaselineById.get(session.id);
			const next = projectWebSessionForBroadcast(session, rawPrev);
			const prev = baselineById.get(session.id);
			if (prev) {
				// Avoid a spurious `createdAt` diff if `Date.now()` ticked 1ms between
				// projecting `baseline` and `session` for a legacy record lacking `createdAt`.
				if (!session.createdAt && !rawPrev?.createdAt && next.createdAt !== prev.createdAt) {
					next.createdAt = prev.createdAt;
				}
				// Skip broadcasts when only host-stripped transcript logs changed.
				// Ship full projected records to Federation/CLI/older clients and sparse field-only
				// delta pairs exclusively to bridge clients that advertise `?sparseLifecycle=1`.
				const sparse = buildSparseSessionDeltaPair(next, prev);
				if (!sparse) continue;
				changedFullUpdated.push(next);
				changedFullBaselines.push(prev);
				changedSparseUpdated.push(sparse.update);
				changedSparseBaselines.push(sparse.baseline);
			} else {
				changedFullUpdated.push(next);
				changedSparseUpdated.push(next);
			}
		}
		if (changedFullUpdated.length > 0) {
			projectedUpdated = changedFullUpdated;
			sparseUpdated = changedSparseUpdated;
			if (payload.baselines) {
				projectedBaselines = changedFullBaselines;
				sparseBaselines = changedSparseBaselines;
			}
		}
	}
	if (projectedAdded.length === 0 && payload.removedIds.length === 0 && !projectedUpdated?.length) {
		return;
	}
	const fullPayload: SessionLifecycleSyncPayload = {
		added: projectedAdded,
		removedIds: payload.removedIds,
		...(projectedUpdated?.length && {
			updated: projectedUpdated,
			...(projectedBaselines && { baselines: projectedBaselines }),
		}),
	};
	const sparsePayload = sparseUpdated?.length
		? {
				added: projectedAdded,
				removedIds: payload.removedIds,
				updated: sparseUpdated,
				...(sparseBaselines && { baselines: sparseBaselines }),
			}
		: undefined;
	const sparseArgs = sparsePayload ? [sparsePayload] : undefined;
	const hostedHere = (session: StoredSession) => !readLiftedTo(session.liftedTo);
	const added = fullPayload.added.filter(hostedHere);
	const updated = fullPayload.updated?.filter(hostedHere);
	if (added.length === projectedAdded.length && updated?.length === projectedUpdated?.length) {
		broadcastBridgeEvent(SESSION_LIFECYCLE_SYNC_CHANNEL, [fullPayload], sparseArgs);
		return;
	}

	// Browsers mirror the local desktop. Federation peers follow the CLI host roster.
	broadcastBridgeEvent(SESSION_LIFECYCLE_SYNC_CHANNEL, [fullPayload], sparseArgs, 'browser');
	if (added.length || updated?.length || payload.removedIds.length) {
		const visibleIds = new Set(updated?.map((session) => session.id));
		broadcastBridgeEvent(
			SESSION_LIFECYCLE_SYNC_CHANNEL,
			[
				{
					added,
					removedIds: payload.removedIds,
					...(updated?.length && {
						updated,
						...(projectedBaselines && {
							baselines: projectedBaselines.filter((session) => visibleIds.has(session.id)),
						}),
					}),
				},
			],
			undefined,
			'cli'
		);
	}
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
	getWindowForSession?: (sessionId: string) => BrowserWindow | null;
	/** Asked before a tab's transcript is parked: a tab with a running turn keeps its rows. */
	getProcessManager?: () => ProcessLivenessProbe | null | undefined;
	cancelQueueItem?: (agentId: string, tabId: string, itemId: string) => void;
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
	/** Called after a durable session write so Pianola can register new agents. */
	onSessionsPersisted?: (
		added: StoredSession[],
		current: StoredSession[],
		removedIds: string[]
	) => void | Promise<void>;
}

/**
 * Handles exposed by {@link registerPersistenceHandlers} for callers that emit
 * `session.activated` outside the debounced `setActiveSessionId` flush.
 */
export interface PersistenceHandlers {
	/** Internal host readback; deliberately has no renderer IPC registration. */
	confirmQueueItem: ConfirmQueueItem;
	releaseQueueItem: ReleaseQueueItem;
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

let unsubscribeBridgeConnectedClients: (() => void) | null = null;

/** The one queue every sessions save goes through; `registerPersistenceHandlers()` renews it. */
let sessionsSaveQueue = createKeyedWriteQueue();

/**
 * Run `task` alone among the sessions saves (`sessions:setMany`, `setAll`, queue receipts). A save
 * reads the store, awaits, and then writes the whole list, so a main-process write that lands
 * between the two is erased. A write that adds or removes an agent from outside this module goes
 * through here. Never await a renderer inside `task`: the renderer's own save waits behind it.
 */
export function runInSessionsSaveQueue<T>(task: () => Promise<T>): Promise<T> {
	return sessionsSaveQueue.enqueue('sessions', task);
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
		onSessionsPersisted,
	} = deps;
	const sessionWriteQueue = createKeyedWriteQueue();
	sessionsSaveQueue = sessionWriteQueue;
	const queueWrite =
		<TArgs extends unknown[], TResult>(handler: (...args: TArgs) => Promise<TResult>) =>
		(...args: TArgs): Promise<TResult> =>
			sessionWriteQueue.enqueue('sessions', () => handler(...args));

	const confirmQueueItem: ConfirmQueueItem = (input) => {
		// Pin the complete request before waiting behind any pending save. No
		// caller mutation can retarget the proof while flush/readback is in flight.
		const expected = canonicalJson(input.item);
		const request: QueueItemReceiptRequest = { ...input, item: JSON.parse(expected) };
		return sessionWriteQueue.enqueue('sessions', async (): Promise<QueueItemReceipt> => {
			if (
				!request.agentId ||
				!request.tabId ||
				!request.itemId ||
				!request.pendingAdmissionId ||
				request.item.id !== request.itemId ||
				request.item.tabId !== request.tabId ||
				request.item.pendingAdmissionId !== request.pendingAdmissionId ||
				(request.item.type !== 'message' && request.item.type !== 'command')
			)
				return { durable: false, reason: 'invalid-request' };

			// This is the SAME queue as setMany/setAll. Keep its lock through the
			// flush and authoritative readback; a snapshot from before flush is not
			// evidence. Errors reject and can never be mistaken for durable=true.
			await flushSessionWrites();
			let disk: SessionsData;
			try {
				disk = JSON.parse(await fs.readFile(sessionsStore.path, 'utf-8'));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT')
					return { durable: false, reason: 'store-unavailable' };
				throw error;
			}
			// Both disk and the live cache must agree. A different main-process
			// mutator during the asynchronous read must not yield stale evidence.
			for (const sessions of [disk.sessions, sessionsStore.get('sessions', [])]) {
				const session = sessions?.find((s) => s.id === request.agentId);
				if (!session) return { durable: false, reason: 'session-missing' };
				if (!session.aiTabs?.some((tab: { id: string }) => tab.id === request.tabId))
					return { durable: false, reason: 'tab-missing' };
				const items = session.executionQueue?.filter(
					(item: { id: string }) => item.id === request.itemId
				);
				if (!items?.length) return { durable: false, reason: 'item-missing' };
				if (items.length !== 1 || canonicalJson(items[0]) !== expected)
					return { durable: false, reason: 'item-changed' };
			}
			return { durable: true, request };
		});
	};

	let cancelPianolaQueueItemFn:
		| typeof import('../../pianola/pianola-new-tab-dispatch').cancelPianolaQueueItem
		| null = null;
	let pianolaStoreMod: typeof import('../../pianola/pianola-store-main') | null = null;
	const hasPendingAdmissions = (sessions: StoredSession[]): boolean =>
		sessions.some((agent) =>
			agent.executionQueue?.some((item: { pendingAdmissionId?: string }) =>
				Boolean(item.pendingAdmissionId)
			)
		);
	const ensureCancelPianolaQueueItem = async (sessions: StoredSession[]): Promise<void> => {
		if (
			deps.cancelQueueItem ||
			(cancelPianolaQueueItemFn && pianolaStoreMod) ||
			!hasPendingAdmissions(sessions)
		)
			return;
		const [dispatchMod, storeMod] = await Promise.all([
			import('../../pianola/pianola-new-tab-dispatch'),
			import('../../pianola/pianola-store-main'),
		]);
		cancelPianolaQueueItemFn = dispatchMod.cancelPianolaQueueItem;
		pianolaStoreMod = storeMod;
	};
	/**
	 * Cancel pending admissions when their queue row or owning tab disappears. Returns the rows
	 * cancelled, as `agentId/itemId`, so a refused save does not restore a row it can no longer release.
	 * Synchronous so there is zero await gap between `sessionsStore.get` and `sessionsStore.set`;
	 * callers warm `ensureCancelPianolaQueueItem` before reading `persistedBefore`.
	 */
	const noteQueueRemovals = (previous: StoredSession[], next: StoredSession[]): Set<string> => {
		const cancelled = new Set<string>();
		for (const agent of previous) {
			const current = next.find((s) => s.id === agent.id);
			for (const item of agent.executionQueue ?? []) {
				if (
					item.pendingAdmissionId &&
					(!current?.aiTabs?.some((tab: { id: string }) => tab.id === item.tabId) ||
						!current?.executionQueue?.some((row: { id: string }) => row.id === item.id))
				) {
					cancelled.add(`${agent.id}/${item.id}`);
					if (deps.cancelQueueItem) {
						deps.cancelQueueItem(agent.id, item.tabId, item.pendingAdmissionId);
					} else if (cancelPianolaQueueItemFn && pianolaStoreMod) {
						cancelPianolaQueueItemFn(
							pianolaStoreMod,
							getDispatchCallbackRegistry(),
							agent.id,
							item.tabId,
							item.pendingAdmissionId
						);
					}
				}
			}
		}
		return cancelled;
	};

	const releaseQueueItem: ReleaseQueueItem = (input, commit) => {
		const expected = canonicalJson(input.item);
		const request = JSON.parse(canonicalJson(input)) as Parameters<ReleaseQueueItem>[0];
		return sessionWriteQueue.enqueue('sessions', async () => {
			/** Revalidate tab identity, queue order and exact held intent before release and commit. */
			const assertRows = (sessions: StoredSession[], releasedGeneration?: string) => {
				const session = sessions?.find((s) => s.id === request.agentId);
				const tab = session?.aiTabs?.find((t: { id: string }) => t.id === request.tabId);
				const rows = session?.executionQueue ?? [];
				const item = rows.find((r: { id: string }) => r.id === request.itemId);
				const held = releasedGeneration
					? { ...request.item, admissionRelease: { generation: releasedGeneration } }
					: request.item;
				if (
					!session ||
					!tab ||
					tab.createdAt !== request.tabIdentity.createdAt ||
					tab.agentSessionId !== request.tabIdentity.agentSessionId ||
					!item ||
					request.item.id !== request.itemId ||
					request.item.tabId !== request.tabId ||
					request.item.pendingAdmissionId !== request.pendingAdmissionId ||
					!request.pendingAdmissionId ||
					item.paused ||
					session.agentErrorPaused ||
					rows.filter((r: { id: string }) => r.id === request.itemId).length !== 1 ||
					rows
						.slice(0, rows.indexOf(item))
						.some(
							(r: {
								tabId?: string;
								paused?: boolean;
								pendingAdmissionId?: string;
								awaitingConsult?: unknown;
								waitingForConnection?: boolean;
							}) =>
								r.waitingForConnection ||
								(r.pendingAdmissionId || r.awaitingConsult ? r.tabId === request.tabId : !r.paused)
						) ||
					canonicalJson({ ...item, paused: undefined }) !==
						canonicalJson({ ...held, paused: undefined })
				)
					throw new Error('DispatchQueueChangedOrPaused');
			};
			if (canonicalJson(request.item) !== expected) throw new Error('DispatchIntentMismatch');
			assertRows(sessionsStore.get('sessions', []));
			await flushSessionWrites();
			const disk = JSON.parse(await fs.readFile(sessionsStore.path, 'utf-8')) as SessionsData;
			assertRows(disk.sessions);
			const guard = () => assertRows(sessionsStore.get('sessions', []));
			guard();
			// No await between final read, journal intent and cache mutation.
			const release = commit(guard);
			guard();
			const sessions = sessionsStore.get('sessions', []).map((session) =>
				session.id !== request.agentId
					? session
					: {
							...session,
							executionQueue: session.executionQueue.map((item: { id: string }) =>
								item.id !== request.itemId
									? item
									: {
											...item,
											admissionRelease: { generation: release.generation },
										}
							),
						}
			);
			sessionsStore.set('sessions', sessions);
			await flushSessionWrites();
			const releasedDisk = JSON.parse(
				await fs.readFile(sessionsStore.path, 'utf-8')
			) as SessionsData;
			assertRows(releasedDisk.sessions, release.generation);
			const releasedGuard = () => {
				assertRows(sessionsStore.get('sessions', []), release.generation);
				release.guard();
			};
			releasedGuard();
			return { generation: release.generation, guard: releasedGuard };
		});
	};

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
		storedIds: Set<string>,
		remoteBaselineIds?: ReadonlySet<string>
	): StoredSession[] => {
		return sessions.filter((session) => {
			if (storedIds.has(session.id)) return true;
			if (
				!removedSessionTombstones.has(session.id) &&
				!session.deferredContent &&
				!remoteBaselineIds?.has(session.id)
			) {
				return true;
			}
			logger.debug('Ignored resurrection of a closed session', 'Sessions', {
				sessionId: session.id,
			});
			return false;
		});
	};

	const hasNonBridgeWebClients = (webServer: WebServer | null): boolean =>
		Boolean(
			webServer &&
			(typeof webServer.hasNonBridgeClients === 'function'
				? webServer.hasNonBridgeClients()
				: webServer.getWebClientCount() > 0)
		);

	/**
	 * Apply `keepHostTabLogs` only to tabs that actually carry `logs` in the incoming
	 * record. For sparse remote deltas that omit `aiTabs`/`snoozedTabs` or emit sparse
	 * tab rows without `logs` (e.g. a tab rename or star toggle), skip synthesizing
	 * `logs` so `mergeRecord` leaves stored host transcripts completely untouched.
	 */
	const keepHostTabLogsForDelta = (
		incoming: StoredSession,
		stored: StoredSession | undefined,
		baseline: StoredSession | undefined
	): StoredSession => {
		if (!stored) return incoming;
		const hasAiTabs = Array.isArray(incoming.aiTabs);
		const hasSnoozedTabs = Array.isArray(incoming.snoozedTabs);
		if (!hasAiTabs && !hasSnoozedTabs) return incoming;
		let anyLogsPresent = false;
		const omittedAiTabIds = new Set<string>();
		if (hasAiTabs) {
			for (const tab of incoming.aiTabs as Array<Record<string, unknown>>) {
				if (isSparseRow(tab) && !('logs' in tab)) {
					if (typeof tab.id === 'string') omittedAiTabIds.add(tab.id);
				} else {
					anyLogsPresent = true;
				}
			}
		}
		const omittedSnoozedAiIds = new Set<string>();
		if (hasSnoozedTabs) {
			for (const entry of incoming.snoozedTabs as Array<Record<string, unknown>>) {
				if (entry?.type === 'ai') {
					const nestedTab = entry.tab as Record<string, unknown> | undefined;
					if (isSparseRow(entry) && (!nestedTab || !('logs' in nestedTab))) {
						if (typeof entry.id === 'string') omittedSnoozedAiIds.add(entry.id);
					} else {
						anyLogsPresent = true;
					}
				} else if (entry?.type === 'group') {
					anyLogsPresent = true;
				}
			}
		}
		if (!anyLogsPresent) return incoming;
		const kept = keepHostTabLogs(incoming, stored, baseline);
		const patched: StoredSession = { ...kept };
		if (!hasAiTabs) {
			delete patched.aiTabs;
		} else if (omittedAiTabIds.size > 0 && Array.isArray(patched.aiTabs)) {
			patched.aiTabs = (patched.aiTabs as Array<Record<string, unknown>>).map((tab) => {
				if (typeof tab?.id === 'string' && omittedAiTabIds.has(tab.id)) {
					const { logs: _logs, ...rest } = tab;
					return rest;
				}
				return tab;
			});
		}
		if (!hasSnoozedTabs) {
			delete patched.snoozedTabs;
		} else if (omittedSnoozedAiIds.size > 0 && Array.isArray(patched.snoozedTabs)) {
			patched.snoozedTabs = (patched.snoozedTabs as Array<Record<string, unknown>>).map((entry) => {
				if (
					entry?.type === 'ai' &&
					typeof entry.id === 'string' &&
					omittedSnoozedAiIds.has(entry.id) &&
					entry.tab &&
					typeof entry.tab === 'object'
				) {
					const { logs: _logs, ...restTab } = entry.tab as Record<string, unknown>;
					return { ...entry, tab: restTab };
				}
				return entry;
			});
		}
		return patched;
	};

	/**
	 * A write's observed baselines by id, with images relocated like the write.
	 *
	 * The renderer keeps a pasted image as a data URL in memory while disk holds
	 * its `maestro-image://` ref. Left as-is, a baseline never equals the stored
	 * value, so the three-way merge reads every image field as a peer's edit and
	 * keeps the stored copy: a sent image stayed staged on disk and came back in
	 * the composer on reload. The store is content-addressed, so relocation maps
	 * the same bytes to the same ref the write and the stored tree carry.
	 */
	const observedBaselineMap = async (
		baselines: StoredSession[]
	): Promise<Map<string, StoredSession>> => {
		const { sessions } = await relocateSessionImages(baselines);
		return new Map(sessions.map((session) => [session.id, session]));
	};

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

	// Track app windows that queried `sessions:hasTranscriptSubscribers` so we can
	// push `sessions:transcriptSubscribersChanged` only when their active state flips.
	// When single-window desktop has 0 peer app windows + 0 connected/resumable web clients
	// + Pianola off, `useSessionTranscriptSync` skips `sessions:publishTranscript` IPC
	// completely while keeping `onTranscriptRequest` mounted for on-demand snapshots.
	const transcriptSubscriberWindows = new Map<number, boolean>();
	const watchedTranscriptSenders = new WeakSet<object>();
	let lastHadWebOrBridge = false;
	let lastHadConnectedWebClients = false;
	let lastHadNonBridgeClients = false;
	let webClientDisconnectPoll: ReturnType<typeof setInterval> | null = null;
	const stopWebClientDisconnectPoll = (): void => {
		if (webClientDisconnectPoll) {
			clearInterval(webClientDisconnectPoll);
			webClientDisconnectPoll = null;
		}
	};
	const hasConnectedWebClients = (): boolean => {
		const webServer = getWebServer();
		return Boolean(webServer && webServer.getWebClientCount() > 0);
	};
	const hasBridgeOrWebSubscribers = (): boolean => {
		if (typeof hasBridgeSubscribers === 'function' && hasBridgeSubscribers()) return true;
		return hasConnectedWebClients();
	};
	const hasTranscriptSubscribersFor = (windowWebContentsId: number | undefined): boolean => {
		if (isEncoreFeatureEnabled(settingsStore, 'pianola')) return true;
		if (hasBridgeOrWebSubscribers()) return true;
		for (const win of BrowserWindow.getAllWindows()) {
			if (
				isWebContentsAvailable(win) &&
				win.webContents.id !== windowWebContentsId &&
				isSessionLifecycleRecipient(win)
			) {
				return true;
			}
		}
		return false;
	};
	const TRANSCRIPT_SUBSCRIBERS_DEBOUNCE_MS = 75;
	let transcriptSyncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingBridgeConnectedHint: boolean | undefined = undefined;
	const cancelPendingTranscriptSync = (): void => {
		if (transcriptSyncDebounceTimer) {
			clearTimeout(transcriptSyncDebounceTimer);
			transcriptSyncDebounceTimer = null;
		}
		pendingBridgeConnectedHint = undefined;
	};
	const syncTranscriptSubscribers = (bridgeConnectedHint?: boolean): void => {
		cancelPendingTranscriptSync();
		const hasWebOrBridge = hasBridgeOrWebSubscribers();
		const hasConnectedWeb =
			bridgeConnectedHint !== undefined ? bridgeConnectedHint : hasConnectedWebClients();
		const hasNonBridge = hasNonBridgeWebClients(getWebServer());
		if (transcriptSubscriberWindows.size === 0) {
			stopWebClientDisconnectPoll();
			lastHadWebOrBridge = hasWebOrBridge;
			lastHadConnectedWebClients = hasConnectedWeb;
			lastHadNonBridgeClients = hasNonBridge;
			return;
		}
		const liveById = new Map<number, BrowserWindow>();
		for (const win of BrowserWindow.getAllWindows()) {
			if (isWebContentsAvailable(win)) liveById.set(win.webContents.id, win);
		}
		const webOrBridgeChanged = hasWebOrBridge !== lastHadWebOrBridge;
		const connectedWebChanged = hasConnectedWeb !== lastHadConnectedWebClients;
		const nonBridgeChanged = hasNonBridge !== lastHadNonBridgeClients;
		lastHadWebOrBridge = hasWebOrBridge;
		lastHadConnectedWebClients = hasConnectedWeb;
		lastHadNonBridgeClients = hasNonBridge;
		for (const [id, lastState] of [...transcriptSubscriberWindows]) {
			const win = liveById.get(id);
			if (!win) {
				transcriptSubscriberWindows.delete(id);
				continue;
			}
			const active = hasTranscriptSubscribersFor(id);
			if (active !== lastState || webOrBridgeChanged || connectedWebChanged || nonBridgeChanged) {
				transcriptSubscriberWindows.set(id, active);
				win.webContents.send('sessions:transcriptSubscribersChanged', active);
			}
		}
		if (
			(hasWebOrBridge || hasConnectedWeb || hasNonBridge) &&
			transcriptSubscriberWindows.size > 0
		) {
			if (!webClientDisconnectPoll) {
				webClientDisconnectPoll = setInterval(() => syncTranscriptSubscribers(), 5_000);
				webClientDisconnectPoll.unref?.();
			}
		} else {
			stopWebClientDisconnectPoll();
		}
	};
	const scheduleSyncTranscriptSubscribers = (bridgeConnectedHint?: boolean): void => {
		pendingBridgeConnectedHint = bridgeConnectedHint;
		if (transcriptSyncDebounceTimer) {
			clearTimeout(transcriptSyncDebounceTimer);
		}
		transcriptSyncDebounceTimer = setTimeout(() => {
			const hint = pendingBridgeConnectedHint;
			transcriptSyncDebounceTimer = null;
			pendingBridgeConnectedHint = undefined;
			syncTranscriptSubscribers(hint);
		}, TRANSCRIPT_SUBSCRIBERS_DEBOUNCE_MS);
		transcriptSyncDebounceTimer.unref?.();
	};
	unsubscribeBridgeConnectedClients?.();
	unsubscribeBridgeConnectedClients =
		typeof onBridgeConnectedClientsChanged === 'function'
			? (() => {
					const unsubscribe = onBridgeConnectedClientsChanged((connected) => {
						scheduleSyncTranscriptSubscribers(connected);
					});
					return () => {
						cancelPendingTranscriptSync();
						unsubscribe();
					};
				})()
			: null;
	app.on('browser-window-created', (_event, win) => {
		win.once?.('closed', () => {
			const id = !win.isDestroyed?.() ? win.webContents?.id : undefined;
			if (id !== undefined) transcriptSubscriberWindows.delete(id);
			syncTranscriptSubscribers();
		});
		syncTranscriptSubscribers();
	});
	// External writes (such as `maestro-cli encore enable pianola`) change `encoreFeatures`
	// outside the renderer IPC path; keep transcript subscribers in sync automatically.
	settingsStore.onDidChange?.('encoreFeatures', () => {
		syncTranscriptSubscribers();
	});

	// Guarantee the last focus is persisted on a normal quit. before-quit fires
	// before windows close; the write is synchronous so it completes in-line.
	app.on('before-quit', () => {
		unsubscribeBridgeConnectedClients?.();
		unsubscribeBridgeConnectedClients = null;
		cancelPendingTranscriptSync();
		stopWebClientDisconnectPoll();
		flushActiveSessionId();
	});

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
		// The two Federation switches read as the gate reads them (off until the default-off
		// migration ran), so no window acts on a hosting value the gate does not.
		const value = isHostingSwitchKey(key)
			? readHostingSwitches(settingsStore)[key]
			: settingsStore.get(key);
		logger.debug(`Settings read: ${key}`, 'Settings', { key, value });
		return value;
	});

	ipcMain.handle('settings:mediaStatus', async () => {
		const { getMediaToolStatus, resolveMediaRuntime } =
			await import('../../plugins/plugin-media-tools');
		return getMediaToolStatus(await resolveMediaRuntime(settingsStore.get('mediaModelDirectory')));
	});

	// Read/modify/write is synchronous in main, so different windows cannot
	// overwrite each other's additions. Reset remains the explicit settings:set.
	ipcMain.handle('settings:markDidYouKnowTipSeen', (event, id: unknown) => {
		if (typeof id !== 'string' || !getTipById(id)) throw new Error('Unknown discovery tip');
		const stored = settingsStore.get('didYouKnowSeenTipIds');
		const seenIds = Array.isArray(stored) ? stored : [];
		const next = markTipSeen(seenIds, id);
		if (next !== seenIds) {
			settingsStore.set('didYouKnowSeenTipIds', next);
			notifyPeerWindows(event?.sender?.id, { key: 'didYouKnowSeenTipIds', value: next });
		}
		return next;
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
		if (key.startsWith('mediaModelDirectory.')) return false;
		if (key === 'mediaModelDirectory') {
			try {
				const { resolveMediaModelDirectory } = await import('../../plugins/plugin-media-tools');
				value = await resolveMediaModelDirectory(value);
			} catch {
				return false;
			}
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
			// A switch written before the default-off migration ran (it failed to write at launch)
			// runs it first, so this write is the opt-in it means and the other switch's old `true`
			// does not come back with it.
			if (isHostingSwitchKey(key)) migrateFederationHostingDefaultOff(settingsStore);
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
		notifyPeerWindows(event?.sender?.id, { key, value: toPersist });
		if (key === 'encoreFeatures') {
			syncTranscriptSubscribers();
		}

		// Pointing at a different gh binary invalidates every cached gh fact:
		// detection, resolved path, and auth status were all reached against the
		// old one. Without this the new path is ignored until the app restarts.
		if (key === 'ghPath') {
			clearGhCache();
			logger.info('Cleared gh CLI detection cache after ghPath change', 'Settings');
		}

		const webServer = getWebServer();
		// Broadcast theme changes to connected non-bridge web clients
		if (key === 'activeThemeId' && hasNonBridgeWebClients(webServer)) {
			const theme = getThemeById(value);
			if (theme) {
				webServer!.broadcastThemeChange(theme);
				logger.info(`Broadcasted theme change to web clients: ${value}`, 'WebServer');
			}
		}

		// Broadcast Bionify reading-mode changes to connected non-bridge web clients
		if (key === 'bionifyReadingMode' && hasNonBridgeWebClients(webServer)) {
			webServer!.broadcastBionifyReadingModeChange(Boolean(value));
			logger.info(
				`Broadcasted Bionify reading mode change to web clients: ${Boolean(value)}`,
				'WebServer'
			);
		}

		// Broadcast custom commands changes to connected non-bridge web clients
		if (key === 'customAICommands' && hasNonBridgeWebClients(webServer)) {
			webServer!.broadcastCustomCommands(value);
			logger.info(
				`Broadcasted custom commands change to web clients: ${value.length} commands`,
				'WebServer'
			);
		}

		// Broadcast generic web-relevant settings to connected non-bridge web clients so
		// desktop-originated edits land live (no reload required). The matching
		// web→desktop write path also calls broadcastSettingsChanged via the
		// same snapshot helper.
		if (WEB_SETTINGS_BROADCAST_KEYS.has(key) && hasNonBridgeWebClients(webServer)) {
			webServer!.broadcastSettingsChanged(buildWebSettingsSnapshot(settingsStore));
		}

		return true;
	});

	ipcMain.handle('settings:getAll', async () => {
		// The Federation switches as the gate reads them; see `settings:get`.
		const settings = withFederationHostingDefaultOff(settingsStore.store);
		logger.debug('All settings retrieved', 'Settings', { count: Object.keys(settings).length });
		return settings;
	});

	// Sessions persistence
	// The orphan repair runs on the first load of this process only, before any
	// renderer holds state. A later load (a reload, a second window, a browser
	// bootstrap) races renderers that are mid-write, where dropping a record is
	// never safe.
	let orphanRepairDone = false;
	let sessionsHealed = false;
	let lastHealedSessionRefs: StoredSession[] | null = null;
	let internalSessionsStoreWrite = false;
	const sameSessionRefs = (a: StoredSession[], b: StoredSession[]): boolean => {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (a[i] !== b[i]) return false;
		}
		return true;
	};
	const writeSessionsToStore = (next: StoredSession[]): void => {
		internalSessionsStoreWrite = true;
		try {
			sessionsStore.set('sessions', next);
			if (sessionsHealed) {
				lastHealedSessionRefs = next.slice();
			}
		} finally {
			internalSessionsStoreWrite = false;
		}
	};
	// A write from outside this handler (an import, a plugin, a migration) can carry a record in the
	// old form, and it leaves `lastHealedSessionRefs` holding the records it replaced.
	const unsubscribeSessionsExternalChange = onStoreKeyWrite(sessionsStore, 'sessions', () => {
		if (!internalSessionsStoreWrite) {
			sessionsHealed = false;
			lastHealedSessionRefs = null;
		}
	});
	app.on('before-quit', () => unsubscribeSessionsExternalChange());
	const loadStoredSessions = async (): Promise<StoredSession[]> => {
		const sessions = sessionsStore.get('sessions', []);
		if (
			sessionsHealed &&
			lastHealedSessionRefs &&
			sameSessionRefs(sessions, lastHealedSessionRefs)
		) {
			logger.debug(`Loaded ${sessions.length} sessions from store`, 'Sessions');
			return sessions;
		}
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
			// Closed-tab stacks written before they were stored as pointers (or by a
			// raw write) carry whole transcripts and the legacy key. Bring them to
			// the stored form the renderer projects, so its next change merges.
			let closedTabCount = 0;
			// Tabs with no slot in the strip are closes that did not fully apply
			// (#2008). Restore would put each one back as a chip, so finish the
			// close here. Their transcripts stay in their provider sessions.
			let orphanedTabCount = 0;
			// Agents written by a path that skipped the renderer's persistence prep
			// carry their whole file-tree scan (45 MB across one user's agents).
			let fileTreeCount = 0;
			// A `!command` ends with the app that ran it, so a card stored as running is closed on the
			// first read of a launch. A hosted agent's card is its host's to close.
			let shellCardCount = 0;
			const firstRead = !orphanRepairDone;
			orphanRepairDone = true;
			const compacted = relocated.map((session) => {
				const { session: repaired, dropped } = firstRead
					? dropOrphanedTabs(session)
					: { session, dropped: 0 };
				orphanedTabCount += dropped;
				const normalized = normalizeStoredClosedTabs(repaired);
				if (normalized !== repaired) closedTabCount++;
				const result = compactSessionToolOutputs(normalized);
				toolOutputCount += result.compacted;
				if (holdsFileTreeCache(result.session)) fileTreeCount++;
				const compact = withoutFileTreeCache(result.session);
				const tabs = compact.aiTabs;
				if (!firstRead || !Array.isArray(tabs) || readLiftedTo(compact.liftedTo)) return compact;
				const aiTabs = withShellCardsClosed(tabs);
				if (aiTabs === tabs) return compact;
				shellCardCount++;
				return { ...compact, aiTabs };
			});
			if (
				imageCount > 0 ||
				toolOutputCount > 0 ||
				closedTabCount > 0 ||
				orphanedTabCount > 0 ||
				fileTreeCount > 0 ||
				shellCardCount > 0
			) {
				sessionsHealed = true;
				writeSessionsToStore(compacted);
				if (imageCount > 0) {
					logger.info(
						`Relocated ${imageCount} inline session image(s) out of maestro-sessions.json`,
						'Sessions'
					);
				}
				if (toolOutputCount > 0) {
					logger.info(
						`Compacted ${toolOutputCount} oversized tool call(s) or stored transcript(s) in maestro-sessions.json`,
						'Sessions'
					);
				}
				if (closedTabCount > 0) {
					logger.info(
						`Normalized the closed-tab history of ${closedTabCount} agent(s) in maestro-sessions.json`,
						'Sessions'
					);
				}
				if (orphanedTabCount > 0) {
					logger.info(
						`Removed ${orphanedTabCount} closed tab(s) left without a tab-strip slot in maestro-sessions.json`,
						'Sessions'
					);
				}
				if (fileTreeCount > 0) {
					logger.info(
						`Dropped the stored file-tree scan of ${fileTreeCount} agent(s) from maestro-sessions.json`,
						'Sessions'
					);
				}
				if (shellCardCount > 0) {
					logger.info(
						`Closed the command cards ${shellCardCount} agent(s) had running when the app stopped`,
						'Sessions'
					);
				}
				logger.debug(`Loaded ${compacted.length} sessions from store`, 'Sessions');
				return compacted;
			}
			sessionsHealed = true;
			lastHealedSessionRefs = sessions.slice();
		} catch (err) {
			// Never let migration block loading sessions. Fall through and return
			// the sessions as-is; the write boundary will retry on the next save.
			logger.warn(`Session migration on load failed: ${(err as Error).message}`, 'Sessions', err);
		}
		logger.debug(`Loaded ${sessions.length} sessions from store`, 'Sessions');
		return sessions;
	};
	ipcMain.handle('sessions:getAll', async (event) => {
		const sessions = await loadStoredSessions();
		const isFederationPeer =
			isBridgeInvokeEvent(event) && (event as { federationPeer?: unknown }).federationPeer === true;
		const visible = isFederationPeer ? sessions.filter((s) => !readLiftedTo(s.liftedTo)) : sessions;
		const projected = visible.map(projectDesktopSession);
		if (!isBridgeInvokeEvent(event)) return projected;
		// Only a client from before parked transcripts asks for whole agents over the bridge (a newer
		// one asks for `sessions:getBootstrap`). It would draw a marker as an empty chat.
		const whole: StoredSession[] = [];
		for (const session of projected) whole.push(await withParkedTabsForOldClient(session));
		return whole;
	});
	const TRANSCRIPT_REQUEST_TIMEOUT_MS = 5000;
	const transcriptRequests = new Map<
		string,
		{ sessionId: string; tabId: string; resolve: (patch: SessionTranscriptPatch) => void }
	>();
	const transcriptBatchRequests = new Map<
		string,
		{
			allowedTargetIds: Set<number>;
			onBatchReply: (senderId: number, patches: SessionTranscriptPatch[]) => void;
		}
	>();
	let nextTranscriptRequestId = 0;
	const readOwningTranscript = (
		sessionId: string,
		tabId: string,
		metadataOnly = false,
		timeoutMs = TRANSCRIPT_REQUEST_TIMEOUT_MS,
		explicitTargets?: BrowserWindow[]
	): Promise<SessionTranscriptPatch> =>
		new Promise((resolve, reject) => {
			// Target the owning window directly when known, fall back to all live windows when owner is unknown,
			// and fail fast if no live BrowserWindow exists instead of stalling 5s.
			const targets = explicitTargets
				? explicitTargets.filter((win) => isWebContentsAvailable(win))
				: (() => {
						const windows = BrowserWindow.getAllWindows().filter((win) =>
							isWebContentsAvailable(win)
						);
						if (windows.length === 0) return [];
						const owner = deps.getWindowForSession?.(sessionId);
						return owner && isWebContentsAvailable(owner) ? [owner] : windows;
					})();
			if (targets.length === 0) {
				reject(new Error('Owning host renderer did not provide the current transcript'));
				return;
			}
			const requestId = `transcript-${++nextTranscriptRequestId}`;
			let settled = false;
			const destroyCleanups: Array<() => void> = [];
			const pendingTargetIds = new Set(targets.map((win) => win.webContents.id));
			const cleanup = () => {
				clearTimeout(timeout);
				transcriptRequests.delete(requestId);
				for (const off of destroyCleanups) off();
				destroyCleanups.length = 0;
			};
			const fail = () => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(new Error('Owning host renderer did not provide the current transcript'));
			};
			const timeout = setTimeout(fail, timeoutMs);
			for (const win of targets) {
				const wc = win.webContents as unknown as {
					id: number;
					once?: (event: string, listener: () => void) => void;
					removeListener?: (event: string, listener: () => void) => void;
				};
				if (typeof wc.once === 'function') {
					const onDestroyed = () => {
						pendingTargetIds.delete(wc.id);
						if (pendingTargetIds.size === 0) fail();
					};
					wc.once('destroyed', onDestroyed);
					destroyCleanups.push(() => wc.removeListener?.('destroyed', onDestroyed));
				}
			}
			transcriptRequests.set(requestId, {
				sessionId,
				tabId,
				resolve: (logs) => {
					if (settled) return;
					settled = true;
					cleanup();
					resolve(logs);
				},
			});
			for (const win of targets) {
				win.webContents.send('sessions:transcriptRequest', {
					sessionId,
					tabId,
					requestId,
					metadataOnly,
				});
			}
		});
	const readOwningTranscriptBatch = (
		sessionIds: string[],
		targets: BrowserWindow[],
		metadataOnly = true
	): Promise<Map<string, SessionTranscriptPatch>> =>
		new Promise((resolve) => {
			const liveTargets = targets.filter((win) => isWebContentsAvailable(win));
			if (sessionIds.length === 0 || liveTargets.length === 0) {
				resolve(new Map());
				return;
			}
			const requestId = `transcript-batch-${++nextTranscriptRequestId}`;
			const requestedIds = new Set(sessionIds);
			const allowedTargetIds = new Set(liveTargets.map((win) => win.webContents.id));
			const pendingTargetIds = new Set(allowedTargetIds);
			const results = new Map<string, SessionTranscriptPatch>();
			let settled = false;
			let mainTimer: ReturnType<typeof setTimeout> | null = null;
			const destroyCleanups: Array<() => void> = [];
			const cleanup = () => {
				if (mainTimer) {
					clearTimeout(mainTimer);
					mainTimer = null;
				}
				transcriptBatchRequests.delete(requestId);
				for (const off of destroyCleanups) off();
				destroyCleanups.length = 0;
			};
			const finish = () => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(results);
			};
			mainTimer = setTimeout(finish, TRANSCRIPT_REQUEST_TIMEOUT_MS);
			for (const win of liveTargets) {
				const wc = win.webContents as unknown as {
					id: number;
					once?: (event: string, listener: () => void) => void;
					removeListener?: (event: string, listener: () => void) => void;
				};
				if (typeof wc.once === 'function') {
					const onDestroyed = () => {
						pendingTargetIds.delete(wc.id);
						if (pendingTargetIds.size === 0) finish();
					};
					wc.once('destroyed', onDestroyed);
					destroyCleanups.push(() => wc.removeListener?.('destroyed', onDestroyed));
				}
			}
			transcriptBatchRequests.set(requestId, {
				allowedTargetIds,
				onBatchReply: (senderId, patches) => {
					if (settled) return;
					for (const patch of patches) {
						if (
							patch &&
							typeof patch === 'object' &&
							patch.snapshot &&
							requestedIds.has(patch.sessionId) &&
							!results.has(patch.sessionId)
						) {
							results.set(patch.sessionId, patch);
						}
					}
					pendingTargetIds.delete(senderId);
					if (results.size >= requestedIds.size || pendingTargetIds.size === 0) {
						finish();
					}
				},
			});
			for (const win of liveTargets) {
				try {
					win.webContents.send('sessions:transcriptBatchRequest', {
						sessionIds,
						requestId,
						metadataOnly,
					});
				} catch {
					pendingTargetIds.delete(win.webContents.id);
				}
			}
			if (pendingTargetIds.size === 0) {
				finish();
			}
		});
	ipcMain.handle(
		'sessions:transcriptBatchResponse',
		(event, requestId: string, patches: SessionTranscriptPatch[]) => {
			const senderId = senderWebContentsIdOf(event);
			if (isBridgeInvokeEvent(event) || senderId === undefined) {
				throw new Error('Only the owning host renderer can publish transcript identities');
			}
			const request = transcriptBatchRequests.get(requestId);
			if (!request || !request.allowedTargetIds.has(senderId) || !Array.isArray(patches)) {
				return false;
			}
			request.onBatchReply(senderId, patches);
			return true;
		}
	);
	ipcMain.handle('sessions:hasTranscriptSubscribers', async (event) => {
		const senderId = senderWebContentsIdOf(event);
		const active = hasTranscriptSubscribersFor(senderId);
		if (senderId !== undefined) {
			transcriptSubscriberWindows.set(senderId, active);
			const sender = (
				event as { sender?: { once?: (ev: string, fn: () => void) => void } } | undefined
			)?.sender;
			if (sender && !watchedTranscriptSenders.has(sender)) {
				watchedTranscriptSenders.add(sender);
				sender.once?.('destroyed', () => {
					transcriptSubscriberWindows.delete(senderId);
					syncTranscriptSubscribers();
				});
			}
			// A new app window registering may turn an existing peer window from inactive to active.
			syncTranscriptSubscribers();
		}
		return active;
	});
	ipcMain.handle(
		'sessions:publishTranscript',
		(event, patch: SessionTranscriptPatch, requestId?: string) => {
			if (isBridgeInvokeEvent(event) || senderWebContentsIdOf(event) === undefined) {
				throw new Error('Only the owning host renderer can publish transcript identities');
			}
			if (requestId) {
				const request = transcriptRequests.get(requestId);
				if (
					request &&
					request.sessionId === patch.sessionId &&
					request.tabId === (patch.tabId ?? '') &&
					patch.snapshot
				) {
					request.resolve(patch);
					return true;
				}
				// Request replies are private, including expired or mismatched replies.
				return false;
			}
			const owner = deps.getWindowForSession?.(patch.sessionId);
			let ownerCommitted = false;
			if (
				owner &&
				isWebContentsAvailable(owner) &&
				owner.webContents.id === senderWebContentsIdOf(event)
			) {
				const committed = nativeCurrentTurns.commit(patch);
				ownerCommitted = committed !== undefined;
				if (committed) broadcastBridgeEvent('sessions:transcriptCommitted', [committed]);
			}
			for (const win of BrowserWindow.getAllWindows()) {
				if (
					isWebContentsAvailable(win) &&
					win.webContents.id !== senderWebContentsIdOf(event) &&
					isSessionLifecycleRecipient(win)
				) {
					win.webContents.send('sessions:transcriptSync', patch);
				}
			}
			broadcastBridgeEvent('sessions:transcriptSync', [patch]);
			return ownerCommitted;
		}
	);
	ipcMain.handle(
		'sessions:getBootstrap',
		async (event, options?: { includeLiveTranscripts?: boolean }) => {
			const stored = await loadStoredSessions();
			const isFederationPeer =
				isBridgeInvokeEvent(event) &&
				(event as { federationPeer?: unknown }).federationPeer === true;
			const drawsWizards = !isFederationPeer && !isCliBridgeInvokeEvent(event);
			const visible = isFederationPeer
				? stored.filter((s) => !readLiftedTo(s.liftedTo))
				: isCliBridgeInvokeEvent(event)
					? stored.filter((s) => !isStationPointer(s.liftedTo))
					: stored;
			if (options && typeof options === 'object' && options.includeLiveTranscripts === false) {
				return visible.map((session) => ({ id: session.id }));
			}
			const sessions = visible.map(projectWebSession);
			if (!isBridgeInvokeEvent(event)) return sessions;
			syncTranscriptSubscribers();
			if (sessions.length === 0) return [];
			const liveWindows = BrowserWindow.getAllWindows().filter((win) =>
				isWebContentsAvailable(win)
			);
			const liveBySessionId = new Map<string, SessionTranscriptPatch>();
			if (liveWindows.length > 0) {
				const byOwner = new Map<number, { window: BrowserWindow; sessionIds: string[] }>();
				const unownedIds: string[] = [];
				for (const session of sessions) {
					const owner = deps.getWindowForSession?.(session.id);
					if (owner && isWebContentsAvailable(owner)) {
						const key = owner.webContents.id;
						const group = byOwner.get(key);
						if (group) group.sessionIds.push(session.id);
						else byOwner.set(key, { window: owner, sessionIds: [session.id] });
					} else {
						unownedIds.push(session.id);
					}
				}
				const readGroup = async (sessionIds: string[], targets: BrowserWindow[]): Promise<void> => {
					if (sessionIds.length === 1) {
						const live = await readOwningTranscript(
							sessionIds[0],
							'',
							true,
							TRANSCRIPT_REQUEST_TIMEOUT_MS,
							targets
						).catch(() => undefined);
						if (live) liveBySessionId.set(sessionIds[0], live);
						return;
					}
					const batch = await readOwningTranscriptBatch(sessionIds, targets, true);
					for (const [id, patch] of batch) {
						liveBySessionId.set(id, patch);
					}
				};
				const tasks: Array<Promise<void>> = [];
				for (const group of byOwner.values()) {
					tasks.push(readGroup(group.sessionIds, [group.window]));
				}
				if (unownedIds.length > 0) {
					tasks.push(readGroup(unownedIds, liveWindows));
				}
				await Promise.all(tasks);
			}
			return sessions.map((session) => {
				const live = liveBySessionId.get(session.id);
				if (!live) {
					logger.warn('Owning transcript unavailable for bootstrap', 'Sessions', {
						sessionId: session.id,
						error: 'Owning host renderer did not provide the current transcript',
					});
					return {
						...session,
						deferredContent: { ...session.deferredContent, ownerUnavailable: true },
					};
				}
				const storedTabs = new Map<string, Record<string, unknown>>();
				for (const tab of session.aiTabs ?? []) storedTabs.set(tab.id, tab);
				const inventory: Array<
					Record<string, unknown> & { id: string; clearRuntimeFields?: string[] }
				> = (live.tabInventory ?? session.aiTabs ?? []).filter(
					// Only the web interface draws an unfinished wizard; a peer or the CLI cannot act on one.
					(tab: { wizardState?: unknown }) => drawsWizards || !tab.wizardState
				);
				const aiTabs = inventory.map(({ clearRuntimeFields, ...tab }) => {
					const current: Record<string, unknown> = {
						...storedTabs.get(tab.id),
						...tab,
						logs: [],
						inputValue: '',
						stagedImages: [],
					};
					for (const field of clearRuntimeFields ?? []) delete current[field];
					return current;
				});
				const current = { ...session, ...live.runtime };
				for (const field of live.clearRuntimeFields ?? []) delete current[field];
				return {
					...current,
					aiTabs,
					browserTabs: live.runtime?.browserTabs,
					terminalTabs: live.runtime?.terminalTabs,
					deferredContent: { ...session.deferredContent, tabIds: aiTabs.map((tab) => tab.id) },
					// Keep requested runtime private and separate from persisted metadata.
					// The browser applies it after restoration resets restart-only state.
					transcriptSnapshots: [
						{
							sessionId: live.sessionId,
							runtime: live.runtime,
							clearRuntimeFields: live.clearRuntimeFields,
						},
					],
				};
			});
		}
	);
	ipcMain.handle(
		'sessions:getDeferredContent',
		async (event, sessionId: string, tabId: string | null, includeCommands: boolean) => {
			const stored = sessionsStore.get('sessions', []).find((item) => item.id === sessionId);
			if (isBridgeInvokeEvent(event)) {
				syncTranscriptSubscribers();
				// A newly acknowledged tab can exist in the owner before its disk write.
				const content = readDeferredContent(stored, sessionId, null, includeCommands);
				const [tab, shell] = await Promise.all([
					tabId ? readOwningTranscript(sessionId, tabId) : undefined,
					includeCommands ? readOwningTranscript(sessionId, '') : undefined,
				]);
				return {
					...content,
					...(tab && { logs: tab.upserts }),
					...(shell && { shellLogs: shell.upserts }),
					transcriptSnapshots: [tab, shell]
						.filter((patch) => patch !== undefined)
						.map(({ sessionId, tabId, runtime, clearRuntimeFields }) => ({
							sessionId,
							tabId,
							runtime,
							clearRuntimeFields,
						})),
				};
			}
			const whole = await withStoredTabTranscript(stored, tabId, (tab) =>
				parkedTranscripts.unpark(tab as ParkableTab & typeof tab)
			);
			return readDeferredContent(whole, sessionId, tabId, includeCommands);
		}
	);
	// Both parked-transcript channels are for the app's own windows. A bridge client has no marker
	// to send, and one that could write or name these files could change a transcript behind its owner.
	ipcMain.handle(
		'sessions:parkTranscript',
		async (
			event,
			sessionId: string,
			tabId: string,
			rows: ParkableRow[]
		): Promise<ParkTranscriptResult> => {
			if (isBridgeInvokeEvent(event)) {
				throw new Error('Only the owning host renderer can park a transcript');
			}
			if (!sessionId || !tabId || !Array.isArray(rows) || rows.length === 0) {
				throw new Error('Refusing to park a transcript with no tab or no rows');
			}
			// Asked before and after the write: a turn or a callback can start while it runs.
			const held = (): string | null => {
				if (isAiTabProcessActive(deps.getProcessManager?.(), sessionId, tabId, false)) {
					return 'a turn is running';
				}
				if (isAiTabRetryPending(sessionId, tabId)) return 'a retry is pending';
				const callbacks = getDispatchCallbackRegistry()?.list() ?? [];
				const processSessionId = `${sessionId}-ai-${tabId}`;
				return callbacks.some(
					(entry) => entry.processSessionId === processSessionId || entry.callerTabId === tabId
				)
					? 'a dispatch callback is pending'
					: null;
			};
			const before = held();
			if (before) return { ok: false, held: before };
			const marker = await parkTabTranscript(sessionId, tabId, rows);
			const after = held();
			return after ? { ok: false, held: after } : { ok: true, marker };
		}
	);
	ipcMain.handle(
		'sessions:readParkedTranscript',
		async (event, parkedTranscript: unknown): Promise<ParkedTranscriptReadResult> => {
			if (isBridgeInvokeEvent(event)) {
				throw new Error('Only a host renderer can read a parked transcript file');
			}
			return readParkedRows({ parkedTranscript });
		}
	);
	ipcMain.handle('sessions:getFileTabContent', async (_event, sessionId: string, tabId: string) => {
		if (typeof sessionId !== 'string' || typeof tabId !== 'string' || !sessionId || !tabId) {
			return null;
		}
		const stored = sessionsStore.get('sessions', []).find((item) => item.id === sessionId);
		return readDeferredFileTabContent(stored, tabId);
	});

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

	ipcMain.handle('sessions:setActiveSessionId', async (event, id: string) => {
		// Browser navigation is client-local, never the host's persisted focus.
		if (isBridgeInvokeEvent(event)) return;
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
	 * The stored agent whose env vars a client lists or edits. Refused when it runs
	 * on another provider than the client shows: another client switched it, or this
	 * client's own switch is not saved yet. The rows would be the wrong provider's.
	 */
	const requireEnvVarOwner = (sessionId: string, toolType: string): StoredSession => {
		const session = sessionsStore.get('sessions', []).find((s) => s.id === sessionId);
		if (!session) throw new Error('Agent not found');
		if (session.toolType !== toolType)
			throw new Error(
				`The host has this agent on ${getAgentDisplayName(session.toolType)}, not ${getAgentDisplayName(toolType)}. Close this window and open it again`
			);
		return session;
	};

	/** Names (and account directories) of an agent's env vars, for a client that may not read values. */
	ipcMain.handle(
		'sessions:getEnvVars',
		async (_event, sessionId: string, toolType: string): Promise<AgentEnvVarEntry[]> =>
			listAgentEnvVars(requireEnvVarOwner(sessionId, toolType) as AgentEnvVarRecords)
	);

	/**
	 * Change an agent's env vars one by one. A browser cannot save them through
	 * `sessions:setMany`: it never sees the record, so its edit always reads as a
	 * conflict there and the stored value wins (#2432).
	 */
	ipcMain.handle(
		'sessions:editEnvVars',
		queueWrite(
			async (
				event,
				sessionId: string,
				toolType: string,
				rawChanges: unknown
			): Promise<AgentEnvVarEntry[]> => {
				const changes = parseAgentEnvVarChanges(rawChanges);
				const previousSessions = sessionsStore.get('sessions', []);
				const previous = requireEnvVarOwner(sessionId, toolType);
				const { enabled, disabled } = applyAgentEnvVarChanges(
					previous as AgentEnvVarRecords,
					changes
				);
				const next: StoredSession = { ...previous };
				// Grok keeps an explicit empty record: it replaces the provider-level set,
				// where no record inherits it. Edit Agent on the desktop does the same.
				const keepsEmpty = previous.toolType === 'grok' && previous.customEnvVars !== undefined;
				if (Object.keys(enabled).length > 0 || keepsEmpty) next.customEnvVars = enabled;
				else delete next.customEnvVars;
				if (Object.keys(disabled).length > 0) next.customEnvVarsDisabled = disabled;
				else delete next.customEnvVarsDisabled;
				if (samePersistedValue(previous, next))
					return listAgentEnvVars(previous as AgentEnvVarRecords);

				const nextSessions = previousSessions.map((s) => (s === previous ? next : s));
				writeSessionsToStore(nextSessions);
				try {
					await flushSessionWrites();
				} catch (err) {
					writeSessionsToStore(
						undoRefusedSessionsSave(
							sessionsStore.get('sessions', []),
							previousSessions,
							nextSessions,
							new Set([sessionId])
						)
					);
					throw err;
				}
				await onSessionsPersisted?.([], nextSessions, []);
				// The desktop renderer spawns from its own copy, so it has to hear of this.
				broadcastSessionLifecycle(senderWebContentsIdOf(event), {
					added: [],
					removedIds: [],
					updated: [next],
					baselines: [previous],
				});
				return listAgentEnvVars(next as AgentEnvVarRecords);
			}
		)
	);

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
		queueWrite(
			async (
				event,
				input: StoredSession[] = [],
				removeIds: string[] = [],
				baselines: StoredSession[] = []
			) => {
				const baselineMap = await observedBaselineMap(baselines);
				const remote = isBridgeInvokeEvent(event);
				// Relocate any freshly-pasted inline images (data URLs) in the dirty
				// sessions to the image store before they hit disk, so the sessions
				// JSON only ever grows by lightweight refs.
				const { sessions: relocatedUpdates } = await relocateSessionImages(input);
				const previousSessions = sessionsStore.get('sessions', []);
				const previousMap = new Map(previousSessions.map((s) => [s.id, s]));
				// Drop any agent this write would resurrect: another client closed it
				// moments ago and this flush was already in flight with a stale copy.
				const updates = dropResurrections(
					relocatedUpdates,
					new Set(previousMap.keys()),
					remote ? new Set(baselineMap.keys()) : undefined
				);
				const removeSet = new Set(removeIds);
				const updateMap = new Map(updates.map((s) => [s.id, s]));
				const touchedIds = new Set(updateMap.keys());

				// Build merged array preserving the existing order. Apply updates and
				// skip removals in a single pass, then append any new sessions whose
				// ids weren't seen in the existing array.
				const merged: StoredSession[] = [];
				for (const prev of previousSessions) {
					if (removeSet.has(prev.id)) continue;
					const update = updateMap.get(prev.id);
					if (update) {
						if (remote && !baselineMap.has(prev.id))
							throw new Error(
								'Session save rejected: missing observed baseline. Reload the host view before saving.'
							);
						const baseUpdate = remote ? (hydrateRemoteSessionLogs(update, prev) ?? update) : update;
						const hydratedUpdate = keepHostFileTabContent(baseUpdate, prev);
						const baseBaseline = remote
							? hydrateRemoteSessionLogs(baselineMap.get(prev.id), prev)
							: baselineMap.get(prev.id);
						const hydratedBaseline = baseBaseline
							? keepHostFileTabBaseline(baseBaseline, prev, baseUpdate)
							: baseBaseline;
						const mergedSession = mergeSessionPersistenceChanges(
							mergeDeferredSessionContent(
								remote
									? keepHostTabLogsForDelta(hydratedUpdate, prev, hydratedBaseline)
									: hydratedUpdate,
								prev
							),
							prev,
							hydratedBaseline,
							remote,
							false,
							remote
						);
						merged.push(
							remote
								? carryEnvVarsAcrossProviderSwitch(
										mergedSession,
										prev,
										update,
										baselineMap.get(prev.id)
									)
								: mergedSession
						);
						updateMap.delete(prev.id);
					} else {
						merged.push(prev);
					}
				}
				for (const newSession of updateMap.values()) {
					if (removeSet.has(newSession.id)) continue;
					const sanitizedNew = keepHostFileTabContent(
						remote ? (hydrateRemoteSessionLogs(newSession, undefined) ?? newSession) : newSession,
						undefined
					);
					merged.push(
						mergeSessionPersistenceChanges(
							mergeDeferredSessionContent(sanitizedNew, undefined),
							undefined,
							undefined,
							remote,
							false,
							remote
						)
					);
				}
				// Normalize after the merge, never before: a peer baseline can hold a
				// stack in a form the stored side would not, and normalizing only one
				// side would turn that into a conflict. The turn state of a tab or its
				// agent never rests on disk: a save that skipped the renderer's persistence
				// reset (a raw write of the live agent mid-turn) left it busy forever, and
				// the tracked saves after it read that field as unchanged.
				const sessionsToPersist = merged.map((session) =>
					touchedIds.has(session.id)
						? withRestingAgent(
								withoutFileTreeCache(
									compactSessionToolOutputs(normalizeStoredClosedTabs(session)).session
								)
							)
						: session
				);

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
				if (hasNonBridgeWebClients(webServer)) {
					// What rests on disk is not what runs now: a client hears the live state.
					const liveStates = new Map(merged.map((session) => [session.id, session.state]));
					for (const session of sessionsToPersist) {
						if (!touchedIds.has(session.id)) continue;
						const state = liveStates.get(session.id) ?? session.state;
						const prev = previousMap.get(session.id);
						if (prev) {
							if (
								prev.state !== state ||
								prev.inputMode !== session.inputMode ||
								prev.name !== session.name ||
								prev.cwd !== session.cwd ||
								cliActivityChanged(prev.cliActivity, session.cliActivity)
							) {
								webServer!.broadcastSessionStateChange(session.id, state, {
									name: session.name,
									toolType: session.toolType,
									inputMode: session.inputMode,
									cwd: session.cwd,
									cliActivity: session.cliActivity,
								});
							}
						} else {
							webServer!.broadcastSessionAdded({
								id: session.id,
								name: session.name,
								toolType: session.toolType,
								state,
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
							webServer!.broadcastSessionRemoved(id);
						}
					}
				}

				let storeChanged = false;
				let cancelledRows = new Set<string>();
				try {
					await backupSessionsBeforeWipe(previousSessions, sessionsToPersist, sessionsStore.path);
					// Warm lazy Pianola cancellation helper BEFORE reading `persistedBefore`
					// so `sessionsStore.get -> noteQueueRemovals -> sessionsStore.set` stays
					// strictly synchronous with no await gap.
					await ensureCancelPianolaQueueItem(sessionsStore.get('sessions', []));
					const persistedBefore = sessionsStore.get('sessions', []);
					cancelledRows = noteQueueRemovals(persistedBefore, sessionsToPersist);
					writeSessionsToStore(sessionsToPersist);
					storeChanged = true;
					broadcastDesktopQueueChanges(getWebServer(), persistedBefore, sessionsToPersist);
					broadcastStoredTabChanges(getWebServer(), persistedBefore, sessionsToPersist);
					// Preserve the renderer acknowledgement contract: true means this
					// revision reached disk, not merely the in-memory cache.
					await flushSessionWrites();
				} catch (err) {
					// A refused save leaves the store as it was: false (or a throw) tells the
					// caller this revision is not written, so a later save must not write it
					// either. A Move Back whose restore was refused releases the host's held
					// messages; the record must not reach disk home afterwards (#2199).
					if (storeChanged) {
						const refused = sessionsStore.get('sessions', []);
						// A row whose admission this save cancelled stays removed: its hold can no
						// longer be released, so restoring it would leave it stuck (#2203).
						const restored = undoRefusedSessionsSave(
							refused,
							previousSessions,
							sessionsToPersist,
							touchedIds
						).map((session) =>
							session.executionQueue?.some((row: { id: string }) =>
								cancelledRows.has(`${session.id}/${row.id}`)
							)
								? {
										...session,
										executionQueue: session.executionQueue.filter(
											(row: { id: string }) => !cancelledRows.has(`${session.id}/${row.id}`)
										),
									}
								: session
						);
						writeSessionsToStore(restored);
						// The queue and tab frames this save sent are taken back too.
						broadcastDesktopQueueChanges(getWebServer(), refused, restored);
						broadcastStoredTabChanges(getWebServer(), refused, restored);
					}
					const code = (err as NodeJS.ErrnoException).code;
					// Recoverable filesystem errors - the renderer still holds its
					// changes and saves them again. Log warn and return false so
					// the renderer's flush path can mark the write as unconfirmed.
					// ESTALLED: the disk did not finish a write (already logged and reported there).
					if (code === 'ENOSPC' || code === 'ENFILE' || code === 'EMFILE' || code === 'ESTALLED') {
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
				await onSessionsPersisted?.(
					sessionsToPersist.filter((s) => !previousMap.has(s.id)),
					sessionsToPersist,
					removedIds
				);
				rememberRemovedSessions(removedIds);
				// A closed agent can never produce another turn, so drop whatever the
				// spawn path noted about who was driving its tabs, along with its
				// timeline captures and any OMP Workbench runtime entries.
				for (const id of removedIds) {
					forgetAgentActors(id);
					// Nor can it run a queued Auto Run.
					getAutoRunLaunchQueue()?.forget(id);
					removeSessionCaptures(id);
				}
				if (removedIds.length > 0) {
					void import('../../omp-workbench/OmpWorkbenchRuntime')
						.then(({ ompWorkbenchRuntime }) => {
							for (const id of removedIds) ompWorkbenchRuntime.clearAgent(id);
						})
						.catch(() => {});
				}
				// The User Journey log belongs to the agent; it goes with it.
				// Fire-and-forget: deleteJourney reports its own failures.
				for (const id of removedIds) void deleteJourney(id);
				const updatedSessions = sessionsToPersist.filter((session) => {
					if (!touchedIds.has(session.id)) return false;
					const prev = previousMap.get(session.id);
					return prev !== undefined && session !== prev && !samePersistedValue(session, prev);
				});
				// An `acp` chat tab keeps its process between turns. Close it when its agent is
				// gone, or when the agent's settings now start a different one.
				const removedAcpIds = removedIds.filter((id) => previousMap.get(id)?.toolType === 'acp');
				const relaunchedAcpIds = updatedSessions
					.filter((session) => acpLaunchChanged(previousMap.get(session.id)!, session))
					.map((session) => session.id);
				if (removedAcpIds.length > 0 || relaunchedAcpIds.length > 0) {
					void import('../../process-manager/spawners/WarmAcpSessionManager')
						.then(({ warmAcpSessionManager }) =>
							Promise.all([
								...removedAcpIds.map((id) => warmAcpSessionManager.closeAgent(id)),
								...relaunchedAcpIds.map((id) => warmAcpSessionManager.closeIdleOfAgent(id)),
							])
						)
						.catch((error) => void captureException(error, { operation: 'acp:closeProcesses' }));
				}
				broadcastSessionLifecycle(senderWebContentsIdOf(event), {
					added: sessionsToPersist.filter((s) => !previousMap.has(s.id) && !removeSet.has(s.id)),
					removedIds,
					...(updatedSessions.length > 0 && {
						updated: updatedSessions,
						baselines: updatedSessions
							.map((update) => previousMap.get(update.id))
							.filter((session): session is StoredSession => session !== undefined),
					}),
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
			}
		)
	);

	ipcMain.handle(
		'sessions:setAll',
		queueWrite(async (event, input: StoredSession[], baselines: StoredSession[] = []) => {
			const baselineMap = await observedBaselineMap(baselines);
			const remote = isBridgeInvokeEvent(event);
			// Relocate inline images (data URLs) out of the sessions before they hit
			// disk. setAll is the bootstrap/first-flush path, so this also migrates a
			// legacy in-memory sessions tree the first time it is persisted.
			const { sessions: relocatedSessions } = await relocateSessionImages(input);
			// Get previous sessions to detect changes
			const previousSessions = sessionsStore.get('sessions', []);
			const previousSessionMap = new Map(previousSessions.map((s) => [s.id, s]));
			// Same resurrection guard as setMany: a client that loaded before another
			// closed an agent still carries it, and this path would write it back.
			const sessions = dropResurrections(relocatedSessions, new Set(previousSessionMap.keys()));
			if (
				remote &&
				sessions.some(
					(session) => previousSessionMap.has(session.id) && !baselineMap.has(session.id)
				)
			) {
				throw new Error(
					'Session save rejected: missing observed baseline. Reload the host view before saving.'
				);
			}
			const incomingIds = new Set(sessions.map((s) => s.id));
			// setAll is a client's opening snapshot, so an omitted id means the client
			// never saw that agent. Only setMany's explicit removeIds may delete one.
			for (const previousSession of previousSessions) {
				if (!incomingIds.has(previousSession.id)) {
					sessions.push(previousSession);
				}
			}
			const sessionsToPersist = sessions.map((session) => {
				if (!incomingIds.has(session.id)) return session;
				const prev = previousSessionMap.get(session.id);
				const baseSession = remote ? (hydrateRemoteSessionLogs(session, prev) ?? session) : session;
				const hydratedSession = keepHostFileTabContent(baseSession, prev);
				const baseBaseline = remote
					? hydrateRemoteSessionLogs(baselineMap.get(session.id), prev)
					: baselineMap.get(session.id);
				const hydratedBaseline = baseBaseline
					? keepHostFileTabBaseline(baseBaseline, prev, baseSession)
					: baseBaseline;
				const mergedSession = mergeSessionPersistenceChanges(
					mergeDeferredSessionContent(
						remote ? keepHostTabLogs(hydratedSession, prev, hydratedBaseline) : hydratedSession,
						prev
					),
					prev,
					hydratedBaseline,
					remote,
					false,
					remote
				);
				return withoutFileTreeCache(
					compactSessionToolOutputs(
						normalizeStoredClosedTabs(
							remote
								? carryEnvVarsAcrossProviderSwitch(
										mergedSession,
										prev,
										session,
										baselineMap.get(session.id)
									)
								: mergedSession
						)
					).session
				);
			});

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
			// Detect and broadcast changes to non-bridge web clients
			if (hasNonBridgeWebClients(webServer)) {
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
							webServer!.broadcastSessionStateChange(session.id, session.state, {
								name: session.name,
								toolType: session.toolType,
								inputMode: session.inputMode,
								cwd: session.cwd,
								cliActivity: session.cliActivity,
							});
						}
					} else {
						// New session added
						webServer!.broadcastSessionAdded({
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
				await ensureCancelPianolaQueueItem(sessionsStore.get('sessions', []));
				const persistedBefore = sessionsStore.get('sessions', []);
				noteQueueRemovals(persistedBefore, sessionsToPersist);
				writeSessionsToStore(sessionsToPersist);
				broadcastDesktopQueueChanges(getWebServer(), persistedBefore, sessionsToPersist);
				broadcastStoredTabChanges(getWebServer(), persistedBefore, sessionsToPersist);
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

			// Opening snapshots may add/update observed agents but never infer a
			// deletion from an omitted id. Explicit removes arrive through setMany.
			const updatedSessions = sessionsToPersist.filter((session) => {
				if (!incomingIds.has(session.id)) return false;
				const prev = previousSessionMap.get(session.id);
				return prev !== undefined && session !== prev && !samePersistedValue(session, prev);
			});
			// Tell the other clients about agents this bootstrap flush introduced.
			await onSessionsPersisted?.(
				sessionsToPersist.filter((s) => !previousSessionMap.has(s.id)),
				sessionsToPersist,
				[]
			);
			broadcastSessionLifecycle(senderWebContentsIdOf(event), {
				added: sessionsToPersist.filter((s) => !previousSessionMap.has(s.id)),
				removedIds: [],
				...(updatedSessions.length > 0 && {
					updated: updatedSessions,
					baselines: updatedSessions
						.map((update) => previousSessionMap.get(update.id))
						.filter((session): session is StoredSession => session !== undefined),
				}),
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
	ipcMain.handle('groups:getAll', () =>
		sessionWriteQueue.enqueue('groups', async () => groupsStore.get('groups', []))
	);

	ipcMain.handle('groups:setAll', (_event, groups: Group[], baseline: Group[]) =>
		sessionWriteQueue.enqueue('groups', async () => {
			try {
				if (!Array.isArray(groups) || !Array.isArray(baseline)) {
					throw new Error('Group persistence requires an observed baseline');
				}
				const merged = mergeGroupPersistenceChanges(
					groupsStore.get('groups', []),
					groups,
					baseline
				);
				await backupGroupsBeforeWipe(groupsStore, merged);
				groupsStore.set('groups', merged);
				return true;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				logger.warn(`Failed to persist groups: ${code || (err as Error).message}`, 'Groups');
				return false;
			}
		})
	);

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

	return { noteSessionActivated, confirmQueueItem, releaseQueueItem };
}
