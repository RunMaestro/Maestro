/**
 * retryStore - Agent Resilience on the desktop.
 *
 * The engine is the library's (`maestro-lib/resilience/retry-engine`): which error
 * is retried, when, what a repair does first, and how an outage ends. This module
 * is its host. It keeps the records in a reactive store for the cards, the pills
 * and the lights, and lends the engine the sessions store, the queue and the send
 * path every other message takes (`agentStore.processQueuedItem`), so images and
 * slash commands survive a resend unchanged on every provider.
 *
 * It also owns the replays a person asks for, after signing in again or installing
 * a provider's CLI (`replayAfterAuth`).
 *
 * Retries do NOT survive an app quit - intentional: a closed app should not
 * silently burn quota/hours in the background.
 */

import { create } from 'zustand';

import { getContextCompactCommand } from '../../shared/contextCompaction';
import {
	queueRetryHolds as holdsOf,
	type OutageCause,
	type OutageRecord,
	type RetryEntry as LibRetryEntry,
	type RetryRecords,
	type RetryStatus,
} from '../../shared/maestro-lib/resilience/outage';
import {
	createRetryEngine,
	excerptForNotice,
} from '../../shared/maestro-lib/resilience/retry-engine';
import type { QueueRetryHolds } from '../utils/queueHolds';
import { agentCommandScope } from '../utils/agentCommands';
import {
	captureQueuedTurnSettings,
	projectTabProvider,
	resolveTabProvider,
	resolveTurnProvider,
} from '../utils/providerTabSessions';
import { generateId } from '../utils/ids';
import {
	applyReplayDispatch,
	recoverQueuedItem,
	type ReplayBlockedReason,
} from '../utils/executionQueue';
import { findChatTab, settleTabThinkingState } from '../utils/tabHelpers';
import {
	canCompactTabContext,
	compactTabContext,
	getTabContextCompactionBlocker,
	recordContextCompaction,
	settleContextCompaction,
} from '../services/contextCompaction';
import {
	decideRefusalSideStep,
	noteRefusalStands,
	refusalModelProblem,
	removeRefusedExchange,
	restoreRefusedMessage,
} from '../services/refusalSideStep';
import { REFUSAL_LOG_CONTEXT } from '../../shared/modelRefusal';
import { registerStuckTabReader } from '../utils/stuckTabs';
import { dropRecoveredOutageNotices } from '../utils/logEntries';
import { logger } from '../utils/logger';
import {
	useSessionStore,
	getSessionById,
	getSessionAiTab,
	mapSessionTab,
	updateAiTab,
	updateSessionWith,
} from './sessionStore';
import { noteBlockedTabDispatched, sharesProviderAccount } from './authOutageStore';
import { notifyToast } from './notificationStore';
import { useAgentStore, type ProcessQueuedItemDeps } from './agentStore';
import type {
	AgentError,
	AITab,
	LogEntry,
	QueuedItem,
	QueuedTurnSettings,
	Session,
	ToolType,
} from '../types';
import { failedHostedTurnItem } from '../services/hostedLinkLoss';
import { hostedTargetOf } from '../services/hostedTurns';
import { isArchivedConversation } from '../utils/studioThreads';
import { ACCOUNT_SWITCH_HOLD_MS, isAccountSwitchInFlight } from './accountSwitchInFlight';
import { isQueueHeldForQuit } from './quitWhenIdleStore';

export {
	CUT_REPLY_STOPPED_TEXT,
	CUT_REPLY_TEXT,
	HOST_HAD_MESSAGE_TEXT,
	HOST_RETRIES_TEXT,
	HOST_TURN_ERRORED_TEXT,
	heldOnHostOf,
	hostSettledText,
	notOnHostText,
	outageCauseOf,
} from '../../shared/maestro-lib/resilience/outage';
export type {
	ContextCompactionRecovery,
	HeldOnHost,
	HostSettle,
	NotOnHost,
	OutageRecord,
	OutageStatus,
	RefusalRecovery,
	RetryEntryStrategy,
	RetryStatus,
} from '../../shared/maestro-lib/resilience/outage';
export type { OutageCause };
export {
	SLEEP_CONTINUATION_NOTE,
	withSleepContinuation,
} from '../../shared/maestro-lib/resilience/retry-engine';

export type RetryEntry = LibRetryEntry<QueuedTurnSettings>;

interface DispatchSnapshot {
	item: QueuedItem;
	deps: ProcessQueuedItemDeps;
}

type RetryStoreState = RetryRecords<QueuedTurnSettings>;

// ============================================================================
// Store
// ============================================================================

interface RetryStoreActions {
	/** Internal setter - callers use the exported functions below. */
	setEntry: (key: string, entry: RetryEntry | null) => void;
	/** Internal upsert/patch for an outage record - callers use exported helpers. */
	patchOutage: (outageId: string, patch: Partial<OutageRecord> | null) => void;
}

export type RetryStore = RetryStoreState & RetryStoreActions;

// ============================================================================
// Store
// ============================================================================

export const useRetryStore = create<RetryStore>()((set, get) => ({
	retries: {},
	outages: {},
	setEntry: (key, entry) => {
		const target = entry ?? get().retries[key];
		set((state) => {
			const next = { ...state.retries };
			if (entry) next[key] = entry;
			else delete next[key];
			return { retries: next };
		});
		// Every write of the retry map passes here, so this is the one place main
		// hears whether a tab's failed turn is being held for a resend. A dispatch
		// callback armed on that tab then waits for the resend instead of reporting
		// the first refusal (see DispatchCallbackRegistry.noteRetryState).
		if (target) {
			window.maestro?.tabs?.notifyAiTabRetryState?.(target.sessionId, target.tabId, !!entry);
		}
	},
	patchOutage: (outageId, patch) =>
		set((state) => {
			const next = { ...state.outages };
			if (patch === null) delete next[outageId];
			else next[outageId] = { ...next[outageId], ...patch } as OutageRecord;
			return { outages: next };
		}),
}));

// ============================================================================
// The engine's host
// ============================================================================

function keyFor(sessionId: string, tabId: string): string {
	return `${sessionId}:${tabId}`;
}

function settleTab(sessionId: string, tabId: string): void {
	updateSessionWith(sessionId, (s) => settleTabThinkingState(s, tabId));
}

/** The provider `item` was sent on, else the one the tab's turn runs on. */
function providerOf(sessionId: string, tabId: string, item?: QueuedItem): ToolType | undefined {
	if (item?.turnSettings?.provider) return item.turnSettings.provider;
	const session = getSessionById(sessionId);
	return session ? resolveTurnProvider(getSessionAiTab(sessionId, tabId), session) : undefined;
}

/** Configuration signature deciding which provider/model/effort answers the next turn. */
function providerSignature(sessionId: string, tabId: string, item?: QueuedItem): string {
	const session = getSessionById(sessionId);
	if (!session) return '';
	const tab = session.aiTabs.find((candidate) => candidate.id === tabId);
	const provider = item?.turnSettings?.provider ?? resolveTurnProvider(tab, session);
	const projected = projectTabProvider(session, tab, provider);
	return [
		agentCommandScope(session, tab, provider),
		projected.tab?.customModel ?? projected.agent.customModel ?? '',
		projected.tab?.customEffort ?? projected.agent.customEffort ?? '',
		projected.agent.enableMaestroP ? '1' : '0',
		projected.agent.maestroPMode ?? '',
		projected.agent.customPath ?? '',
	].join('|');
}

/** Show the tab working while its session is repaired: no process holds it, and it is not idle. */
function markTabRepairing(sessionId: string, tabId: string): void {
	const startedAt = Date.now();
	updateSessionWith(sessionId, (s) => ({
		...s,
		state: 'busy' as const,
		busySource: 'ai' as const,
		thinkingStartTime: startedAt,
		aiTabs: mapSessionTab(s.aiTabs, tabId, {
			state: 'busy' as const,
			thinkingStartTime: startedAt,
		}),
	}));
}

/** Stamp `retryStopped` on the transcript entry that anchors the card of `outageId`, if any. */
function markRetryCardStopped(sessionId: string, tabId: string, outageId: string): void {
	updateAiTab(sessionId, tabId, (current) =>
		current.logs.some((entry) => entry.retryOutageId === outageId && !entry.retryStopped)
			? {
					...current,
					logs: current.logs.map((entry) =>
						entry.retryOutageId === outageId ? { ...entry, retryStopped: true } : entry
					),
				}
			: current
	);
}

/** Drop the tab's `agentError` after a retry succeeds, if it still matches `retriedMessage`. */
function clearTabAgentError(sessionId: string, tabId: string, retriedMessage: string): void {
	const session = getSessionById(sessionId);
	const tab = session && findChatTab(session, tabId);
	if (!tab?.agentError || tab.agentError.message !== retriedMessage) return;

	const withoutError = (t: AITab): AITab => (t.id === tabId ? { ...t, agentError: undefined } : t);
	updateSessionWith(sessionId, (s) => ({
		...s,
		// Only when this tab owns the agent-level error: a parked tab's recovery must
		// not clear another tab's error.
		...(s.state === 'error' && s.agentErrorTabId === tabId
			? { state: 'idle' as const, agentError: undefined }
			: {}),
		aiTabs: s.aiTabs.map(withoutError),
		...(s.orphanedThinkingTabs && {
			orphanedThinkingTabs: s.orphanedThinkingTabs.map(withoutError),
		}),
	}));
}

/**
 * The item codified again against the agent's current model and effort, so a change
 * made mid-outage takes effect on the resend. A captured provider stays; only a
 * legacy item without one follows the tab. Model and effort are refreshed inside
 * that provider's own slot.
 *
 * What the model router answered for the prompt is not one of those knobs. A turn
 * that went out on the Auto model and is resent on it keeps its answer: the words
 * are the same, so they are not routed twice. The capture drops it when the agent is
 * on a named model now.
 */
function onCurrentModel(sessionId: string, tabId: string, item: QueuedItem): QueuedItem {
	const session = getSessionById(sessionId);
	if (!session) return item;
	// A tab closed mid-turn is parked and keeps its own model and effort there.
	const tab = findChatTab(session, tabId);
	const projected = projectTabProvider(
		session,
		tab,
		item.turnSettings?.provider ?? resolveTabProvider(tab, session)
	);
	return {
		...item,
		turnSettings: captureQueuedTurnSettings(
			projected.tab,
			projected.agent,
			item.turnSettings?.route
		),
	};
}

/** A cancelled retry's masked error comes back through the normal recovery path. */
function surfaceTabError(sessionId: string, tabId: string, linkLost: boolean): void {
	const failedTabError = getSessionAiTab(sessionId, tabId)?.agentError;
	if (!failedTabError) return;
	if (linkLost) {
		updateAiTab(sessionId, tabId, { agentError: undefined });
		return;
	}
	updateSessionWith(sessionId, (s) => ({
		...s,
		agentError: failedTabError,
		agentErrorTabId: tabId,
		agentErrorPaused: true,
		state: 'error',
	}));
}

/** How long a retry held by a deferred quit waits before it looks again. */
const QUIT_HOLD_RECHECK_MS = 1000;

/**
 * Whether "Quit after active agents finish" holds an automatic retry of `session`. The prompt then
 * stays in the saved queue for the next launch, and a cancelled quit lets the retry go on. A hosted
 * agent's turn runs on its host, where it outlives the quit, so its retry still goes.
 */
function isRetryHeldForQuit(session: Session | undefined): boolean {
	return isQueueHeldForQuit() && !hostedTargetOf(session);
}

// Every import is read inside a call, never while this object is built: this module sits in import
// cycles, and a value read early is still uninitialized and throws at boot.
const engine = createRetryEngine<QueuedItem, ProcessQueuedItemDeps>({
	records: {
		read: () => useRetryStore.getState(),
		setEntry: (key, entry) => useRetryStore.getState().setEntry(key, entry),
		patchOutage: (outageId, patch) => useRetryStore.getState().patchOutage(outageId, patch),
	},
	agents: {
		switches: (sessionId) => getSessionById(sessionId),
		provider: providerOf,
		providerSignature,
		shareAccount: (sessionId, otherId) => {
			const [session, other] = [getSessionById(sessionId), getSessionById(otherId)];
			return !!session && !!other && sharesProviderAccount(session, other);
		},
		onChange: (listener) =>
			typeof useSessionStore.subscribe === 'function'
				? useSessionStore.subscribe(listener)
				: undefined,
		resendHold: (sessionId, byUser) => {
			const session = getSessionById(sessionId);
			if (isArchivedConversation(session)) return 'closed';
			// An in-flight account switch is still copying transcripts.
			if (isAccountSwitchInFlight(sessionId)) return { waitMs: ACCOUNT_SWITCH_HOLD_MS };
			return !byUser && isRetryHeldForQuit(session) ? { waitMs: QUIT_HOLD_RECHECK_MS } : null;
		},
	},
	queue: {
		read: (sessionId) => getSessionById(sessionId)?.executionQueue ?? [],
		update: (sessionId, change) =>
			updateSessionWith(sessionId, (s) => {
				const queue = s.executionQueue ?? [];
				const next = change(queue);
				return next === queue ? s : { ...s, executionQueue: [...next] };
			}),
		recovered: (item) => recoverQueuedItem(item),
	},
	tabs: {
		settle: settleTab,
		markRepairing: markTabRepairing,
		clearError: clearTabAgentError,
		surfaceError: (sessionId, tabId, { linkLost }) => surfaceTabError(sessionId, tabId, linkLost),
		markCardStopped: markRetryCardStopped,
		dropRecoveredNotices: (sessionId, tabId, outage) =>
			updateAiTab(sessionId, tabId, (t) => {
				const logs = dropRecoveredOutageNotices(t.logs, outage);
				return logs === t.logs ? t : { ...t, logs };
			}),
	},
	turns: {
		deps: () => getDispatchDeps() ?? EMPTY_DISPATCH_DEPS,
		onCurrentModel,
		begin: (sessionId, item, options) => {
			let blocked = undefined as ReplayBlockedReason | undefined;
			updateSessionWith(sessionId, (session) => {
				const result = applyReplayDispatch(session, item, undefined, options);
				blocked = result.blocked;
				return result.session;
			});
			return blocked;
		},
		send: (sessionId, item, deps, isCancelled) =>
			useAgentStore.getState().processQueuedItem(sessionId, item, { ...deps, isCancelled }),
		startedAt: (sessionId, tabId) => getSessionAiTab(sessionId, tabId)?.thinkingStartTime,
		isRunning: async (sessionId, tabId) =>
			(await window.maestro.process.getActiveProcesses()).some(
				(p) => p.sessionId === `${sessionId}-ai-${tabId}`
			),
	},
	compaction: {
		blocker: (...args) => getTabContextCompactionBlocker(...args),
		isPossible: (sessionId, tabId, provider) =>
			// A detached turn overflowed its own session. Compacting the tab's would not help it.
			!getSessionAiTab(sessionId, tabId)?.turnDetached &&
			canCompactTabContext(sessionId, tabId, provider ?? providerOf(sessionId, tabId)),
		command: (...args) => getContextCompactCommand(...args),
		record: (...args) => recordContextCompaction(...args),
		settle: (...args) => settleContextCompaction(...args),
		run: (...args) => compactTabContext(...args),
	},
	refusal: {
		decide: (...args) => decideRefusalSideStep(...args),
		modelProblem: (...args) => refusalModelProblem(...args),
		remove: (...args) => removeRefusedExchange(...args),
		restore: (sessionId, tabId, message, reask) =>
			restoreRefusedMessage(sessionId, tabId, message as LogEntry, reask),
		noteStands: (...args) => noteRefusalStands(...args),
		recordOutcome: (eventId, outcome) =>
			void window.maestro.stats
				.setRefusalOutcome(eventId, outcome)
				.catch((error) => logger.warn('Outcome not counted', REFUSAL_LOG_CONTEXT, error)),
	},
	raiseError: (sessionId, tabId, error) => agentErrorSurfacer?.(`${sessionId}-ai-${tabId}`, error),
	notify: (notice) => void notifyToast({ color: 'yellow', ...notice }),
	recordOutcome: (record, result) =>
		void window.maestro?.stats
			?.recordResilience({
				id: record.outageId,
				sessionId: record.sessionId,
				agentType: record.provider ?? providerOf(record.sessionId, record.tabId) ?? 'unknown',
				strategy: record.strategy,
				startedAt: record.startedAt,
				...result,
			})
			.catch(() => {}),
	now: () => Date.now(),
	newId: () => generateId(),
	log: {
		info: (...args) => logger.info(...args),
		warn: (...args) => logger.warn(...args),
		error: (...args) => logger.error(...args),
	},
});

/**
 * Snapshot the prompt being dispatched so it can be replayed later. A fresh dispatch
 * while a retry is `'scheduled'` supersedes it; our own `'in-flight'` resend is left alone.
 */
export function noteDispatch(
	sessionId: string,
	item: QueuedItem,
	deps: ProcessQueuedItemDeps
): void {
	noteBlockedTabDispatched(sessionId, item.tabId);
	engine.noteDispatch(sessionId, item, deps);
}

/** What the engine does, documented on its functions. */
export const {
	hasPendingRetry,
	wouldAutoRetry,
	wouldRecoverError,
	scheduleRetryForError,
	scheduleHarnessRulesRetry,
	noteFailedTurnExited,
	cancelTurnRepair,
	scheduleRefusalSideStep,
	noteRefusedTurnError,
	noteOutageCutReply,
	isAwaitingContextCompaction,
	retryNow,
	retryEarly,
	retryConnectionOutagesNow,
	retryStartupOutagesNow,
	cancelRecoveryForTab,
	cancelRetry,
	stopRetriesForAgent,
	clearRetryIfSettled,
	noteRetryProgress,
	settleRetryOnHost,
	failInFlightRetry,
	getRetryEntry,
} = engine;

/**
 * End this tab's outage because the host had the kept message all along (its turn still runs there,
 * or its answer is in the transcript), and take the outage's card out of the transcript. Nothing was
 * lost or sent, so the card has nothing to tell, and a link that drops often (a sleeping laptop's
 * dark wakes) would otherwise leave one behind per drop (#2498).
 */
export function settleAnsweredRetryOnHost(sessionId: string, tabId: string): void {
	const outageId = getRetryEntry(sessionId, tabId)?.outageId;
	if (!outageId || !settleRetryOnHost(sessionId, tabId)) return;
	updateAiTab(sessionId, tabId, (tab) =>
		tab.logs.some((entry) => entry.retryOutageId === outageId)
			? { ...tab, logs: tab.logs.filter((entry) => entry.retryOutageId !== outageId) }
			: tab
	);
}

// ============================================================================
// Reading the retries
// ============================================================================

/** Every pending retry of one agent, by tab, with how far each holds the queue. */
export function queueRetryHolds(
	sessionId: string,
	state: RetryStoreState = useRetryStore.getState()
): QueueRetryHolds {
	return holdsOf(sessionId, state);
}

/** Live status of this tab's retry, or `undefined` when nothing is pending. */
export function useRetryStatus(sessionId: string, tabId: string): RetryStatus | undefined {
	return useRetryStore((s) => s.retries[keyFor(sessionId, tabId)]?.status);
}

/** Whether this queued item is the failed turn an outage parked at the head of its tab's queue. */
export function useIsHeldRetryItem(itemId: string): boolean {
	return useRetryStore((s) => Object.values(s.retries).some((e) => e.heldItemId === itemId));
}

/** Non-reactive counterpart to `useIsHeldRetryItem`. */
export function isHeldByRecovery(itemId: string | null | undefined): boolean {
	if (!itemId) return false;
	return Object.values(useRetryStore.getState().retries).some((e) => e.heldItemId === itemId);
}

/** Reactive: whether a compaction pill is driven by a live recovery. */
export function useIsContextCompactionLive(entryId: string): boolean {
	return useRetryStore((s) =>
		Object.values(s.retries).some((e) => e.compaction?.pill?.entryId === entryId)
	);
}

/**
 * Dispatch snapshots that must survive an app restart, keyed the same way.
 *
 * Re-authenticating means leaving Maestro - often to a terminal, often quitting
 * on the way back - and the in-memory `snapshots` map dies with the process. So
 * "Resume Agent" found nothing to replay in exactly the flow it exists for.
 *
 * Only auth outages are persisted, and only at the moment one is reported. A
 * write per dispatch would put every prompt in the app on disk to serve a case
 * that almost never fires; a write per auth failure is rare and is precisely
 * when the data is about to be needed.
 *
 * The whole `QueuedItem` is stored, not a reconstruction of it: it carries the
 * text, images, and settings codified at send time, so the replay puts the
 * EXACT message back on the wire. Rebuilding it from the transcript instead
 * would drop attachments and slash-command expansion and resend something the
 * user never typed, against a provider they just signed back into.
 *
 * The `ProcessQueuedItemDeps` are NOT stored whole. `processQueuedItem` reads
 * them only to expand a slash command (the matching definition, and the
 * conductor profile its template variables substitute), so a plain message
 * persists none and replays against the live `getDispatchDeps()`, and a command
 * persists just its own definition. Storing the whole set wrote every custom
 * command and the conductor profile into the settings file on each auth outage:
 * one field file carried 1.7 MB of snapshots, paid for by every settings write.
 */
const PERSISTED_SNAPSHOTS_KEY = 'authReplaySnapshots';
const PERSISTED_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

interface PersistedSnapshot {
	item: QueuedItem;
	/**
	 * The send-time deps a command replay needs (see `persistableDeps`), merged
	 * over the live ones at replay. Absent for a plain message. Entries written
	 * before this narrowing carry the whole set, which merges the same way.
	 */
	deps?: Partial<ProcessQueuedItemDeps>;
	savedAt: number;
}

const EMPTY_DISPATCH_DEPS: ProcessQueuedItemDeps = {
	conductorProfile: '',
	customAICommands: [],
	speckitCommands: [],
	openspecCommands: [],
	bmadCommands: [],
};

/**
 * The part of `deps` a replay of `item` cannot re-resolve later: for a slash
 * command, its own definition (the user may edit or delete it while signing
 * back in) and the conductor profile its template substitutes. Undefined for
 * anything else, which replays against the live deps.
 */
function persistableDeps(
	item: QueuedItem,
	deps: ProcessQueuedItemDeps
): Partial<ProcessQueuedItemDeps> | undefined {
	if (item.type !== 'command' || !item.command) return undefined;
	const sameCommand = <T extends { command: string }>(list: T[] | undefined): T[] =>
		(list ?? []).filter((cmd) => cmd.command === item.command);
	return {
		conductorProfile: deps.conductorProfile,
		customAICommands: sameCommand(deps.customAICommands),
		speckitCommands: sameCommand(deps.speckitCommands),
		openspecCommands: sameCommand(deps.openspecCommands),
		bmadCommands: sameCommand(deps.bmadCommands),
	};
}

/** The deps a persisted snapshot replays against: the live set, with its own over the top. */
function replayDepsFor(persisted: PersistedSnapshot): ProcessQueuedItemDeps {
	const live = getDispatchDeps() ?? EMPTY_DISPATCH_DEPS;
	return persisted.deps ? { ...live, ...persisted.deps } : live;
}

/** Mirror of what is on disk, hydrated once on first use. */
let persistedSnapshots: Record<string, PersistedSnapshot> | null = null;

/** Clear the hydrated snapshot cache between unit tests. */
export function resetPersistedSnapshotsForTests(): void {
	persistedSnapshots = null;
}

/** Forget every prompt snapshot held in memory, as a reload does, between unit tests. */
export function resetDispatchSnapshotsForTests(): void {
	engine.forgetAllSent();
}

async function loadPersistedSnapshots(): Promise<Record<string, PersistedSnapshot>> {
	if (persistedSnapshots) return persistedSnapshots;
	try {
		const raw = (await window.maestro.settings.get(PERSISTED_SNAPSHOTS_KEY)) as
			| Record<string, PersistedSnapshot>
			| undefined;
		const cutoff = Date.now() - PERSISTED_SNAPSHOT_TTL_MS;
		const entries = Object.entries(raw ?? {});
		const live = entries.filter(([, v]) => (v?.savedAt ?? 0) > cutoff);
		persistedSnapshots = Object.fromEntries(live);
		// The TTL used to apply only in memory, so an expired snapshot stayed on
		// disk until another auth outage happened to rewrite the key, and every
		// settings write and read carried it meanwhile. Write the pruned set back.
		if (live.length < entries.length) writePersistedSnapshots(persistedSnapshots);
	} catch {
		// Do not cache transient read failures so restart-resume recovers once settings are ready.
		return {};
	}
	return persistedSnapshots;
}

function writePersistedSnapshots(next: Record<string, PersistedSnapshot>): void {
	persistedSnapshots = next;
	// The settings IPC has no delete, so an emptied set is written as `{}`.
	void window.maestro.settings.set(PERSISTED_SNAPSHOTS_KEY, next);
}

/**
 * Drop expired snapshots from disk. Called once at startup, because the cache
 * otherwise hydrates only when an auth outage or a replay needs it, and an
 * expired entry would sit in the settings file until then.
 */
export async function prunePersistedSnapshots(): Promise<void> {
	await loadPersistedSnapshots();
}

/**
 * Persist this tab's dispatch snapshot so it survives a restart during re-auth.
 * Called when an auth outage is reported - see `useAgentErrorListener`.
 */
export async function persistDispatchSnapshotForAuth(
	sessionId: string,
	tabId: string
): Promise<void> {
	const key = keyFor(sessionId, tabId);
	const snapshot = engine.sentOn(sessionId, tabId);
	if (!snapshot) return;
	const store = await loadPersistedSnapshots();
	const deps = persistableDeps(snapshot.item, snapshot.deps);
	writePersistedSnapshots({
		...store,
		[key]: { item: snapshot.item, ...(deps ? { deps } : {}), savedAt: Date.now() },
	});
}

/** Drop a persisted snapshot once it has been replayed or is no longer wanted. */
async function forgetPersistedSnapshot(key: string): Promise<void> {
	const store = await loadPersistedSnapshots();
	if (!(key in store)) return;
	const next = { ...store };
	delete next[key];
	writePersistedSnapshots(next);
}

/** Supplies `ProcessQueuedItemDeps` for replays, registered once by `useQueueProcessing`. */
let dispatchDepsProvider: (() => ProcessQueuedItemDeps) | null = null;

/** Wire the deps every replay resolves slash commands against. */
export function registerDispatchDepsProvider(fn: (() => ProcessQueuedItemDeps) | null): void {
	dispatchDepsProvider = fn;
}

/** Current dispatch deps, or null before `useQueueProcessing` registers them. */
export function getDispatchDeps(): ProcessQueuedItemDeps | null {
	return dispatchDepsProvider ? dispatchDepsProvider() : null;
}

/**
 * Snapshot a prompt being spawned directly (outside `agentStore.processQueuedItem`)
 * so Agent Resilience can resend it on failure. Strips `crossAgentMention` unless
 * `opts.keepMention` is set (hosted hand-offs whose mention has not fired yet).
 */
export function noteDirectDispatch(
	sessionId: string,
	item: QueuedItem,
	opts: { keepMention?: boolean } = {}
): void {
	if (!dispatchDepsProvider) {
		logger.warn('[retry] No dispatch deps provider registered; prompt not snapshotted', undefined, {
			sessionId,
			tabId: item.tabId,
		});
		return;
	}
	noteDispatch(
		sessionId,
		opts.keepMention ? item : { ...item, crossAgentMention: undefined },
		dispatchDepsProvider()
	);
}

/**
 * How the retry of a raised error goes on (`scheduleRetryForError()`'s options): `freshOutage`
 * when the error replaces the retry the tab holds now.
 */
export interface RaisedErrorRetry {
	freshOutage?: Partial<OutageRecord>;
}

/** The listener that owns error UI; the third argument only ever comes from `raiseAgentError()`. */
export type AgentErrorSurfacer = (
	processSessionId: string,
	error: AgentError,
	retry?: RaisedErrorRetry
) => void;

let agentErrorSurfacer: AgentErrorSurfacer | null = null;

/** Wire the handler a failed recovery hands its original error back to. */
export function registerAgentErrorSurfacer(fn: AgentErrorSurfacer | null): void {
	agentErrorSurfacer = fn;
}

/**
 * Raise an agent error through the listener that owns error UI, as though the turn's process had
 * reported it on `processSessionId`. False when no listener is registered.
 */
export function raiseAgentError(
	processSessionId: string,
	error: AgentError,
	retry?: RaisedErrorRetry
): boolean {
	if (!agentErrorSurfacer) return false;
	agentErrorSurfacer(processSessionId, error, retry);
	return true;
}

// ============================================================================
// Replays a person asks for (signed in again, installed the CLI)
// ============================================================================

/** Tab's most recent user message text, used only to tell the user what could not be replayed. */
function lastUserPromptFor(sessionId: string, tabId: string): string | undefined {
	const tab = getSessionAiTab(sessionId, tabId);
	if (!tab) return undefined;
	return (
		[...tab.logs]
			.reverse()
			.find((l) => l.source === 'user')
			?.text?.trim() || undefined
	);
}

/** Why a human-triggered replay is happening. */
export type ReplayReason = 'auth' | 'install';

const REPLAY_NOTES: Record<ReplayReason, string> = {
	auth: 'Re-sent after re-authentication.',
	install: 'Re-sent after installing provider CLI.',
};

const REPLAY_REASON_LABELS: Record<ReplayReason, string> = {
	auth: 'after re-auth',
	install: 'after provider CLI install',
};

/** Mark the agent busy via `applyReplayDispatch` and dispatch a replayed turn. */
function dispatchReplay(
	sessionId: string,
	item: QueuedItem,
	deps: ProcessQueuedItemDeps,
	key: string,
	reason: ReplayReason = 'auth'
): boolean {
	type ReplayOutcome = ReplayBlockedReason | 'dispatched';
	let outcome: ReplayOutcome = 'no-target-tab' as ReplayOutcome;
	updateSessionWith(sessionId, (session) => {
		const result = applyReplayDispatch(session, item, REPLAY_NOTES[reason]);
		outcome = result.blocked ?? 'dispatched';
		return result.session;
	});

	if (outcome !== 'dispatched') {
		logger.info(`[retry] Skipped replaying a turn ${REPLAY_REASON_LABELS[reason]}`, undefined, {
			key,
			reason: outcome,
		});
		return false;
	}

	const tabId = item.tabId;
	void useAgentStore
		.getState()
		.processQueuedItem(sessionId, item, deps)
		.catch((error: unknown) => {
			if (tabId) settleTab(sessionId, tabId);
			logger.error(`[retry] Replay ${REPLAY_REASON_LABELS[reason]} threw`, undefined, error);
		});
	return true;
}

/** Ensure an install-replay's target agent and tab are still open; otherwise toast and bail. */
function ensureInstallTargetOpen(sessionId: string, tabId: string): boolean {
	const liveSession = getSessionById(sessionId);
	const closedTarget = !liveSession
		? 'agent'
		: !liveSession.aiTabs?.some((t) => t.id === tabId)
			? 'tab'
			: null;
	if (!closedTarget) return true;
	notifyToast({
		color: 'yellow',
		title: 'Nothing to resend',
		message: `The ${closedTarget} where the message failed was closed. Send it again in an open tab to continue.`,
	});
	return false;
}

function executeReplaySnapshot(
	sessionId: string,
	tabId: string,
	key: string,
	snapshot: DispatchSnapshot,
	reason: ReplayReason,
	fromPersisted: boolean
): void {
	void forgetPersistedSnapshot(key);
	if (reason === 'install' && !ensureInstallTargetOpen(sessionId, tabId)) return;
	if (fromPersisted) {
		logger.info('[retry] Replaying a turn from the persisted snapshot', undefined, { key, reason });
	} else {
		logger.info(`[retry] Replaying a turn ${REPLAY_REASON_LABELS[reason]}`, undefined, { key });
	}
	dispatchReplay(sessionId, { ...snapshot.item, tabId }, snapshot.deps, key, reason);
}

/** Restart path: load a persisted auth snapshot from settings when memory has none. */
async function replayPersistedSnapshot(
	sessionId: string,
	tabId: string,
	key: string,
	reason: ReplayReason = 'auth'
): Promise<void> {
	const persisted = (await loadPersistedSnapshots())[key];
	if (persisted) {
		executeReplaySnapshot(
			sessionId,
			tabId,
			key,
			{ item: persisted.item, deps: replayDepsFor(persisted) },
			reason,
			true
		);
		return;
	}

	logger.info(`[retry] No dispatch snapshot to replay ${REPLAY_REASON_LABELS[reason]}`, undefined, {
		key,
	});
	notifyNothingToResend(sessionId, tabId);
}

/** Say that a turn could not be sent again, naming the message when the tab still shows it. */
function notifyNothingToResend(sessionId: string, tabId: string): void {
	const lastPrompt = lastUserPromptFor(sessionId, tabId);
	notifyToast({
		color: 'yellow',
		title: 'Nothing to resend',
		message: lastPrompt
			? `Your last message is still in the transcript - press send to run it again: "${excerptForNotice(lastPrompt)}"`
			: 'The prompt that failed was lost when the app restarted. Send it again to continue.',
		...(lastPrompt ? { sessionId, tabId } : {}),
	});
}

/**
 * Replay a hosted agent's failed turn on its host. The message comes from the host's transcript: a
 * snapshot found here is of an older turn (a message kept while the host was away, or one from
 * before the agent moved), so it is dropped, never sent.
 */
async function replayOnHost(session: Session, tabId: string, reason: ReplayReason): Promise<void> {
	const key = keyFor(session.id, tabId);
	engine.forgetSentOn(session.id, tabId);
	void forgetPersistedSnapshot(key);
	const item = await failedHostedTurnItem(session, tabId);
	if (!item) {
		logger.info(
			`[retry] No failed turn on the host to replay ${REPLAY_REASON_LABELS[reason]}`,
			undefined,
			{
				key,
			}
		);
		notifyNothingToResend(session.id, tabId);
		return;
	}
	dispatchReplay(session.id, item, getDispatchDeps() ?? EMPTY_DISPATCH_DEPS, key, reason);
}

/**
 * Replay the failed turns for `tabIds` after re-authentication or provider CLI install.
 * In-memory snapshots dispatch synchronously; missing ones fall back to persisted snapshots.
 * A hosted agent's turns run on its host, from the host's own record of them.
 */
export function replayAfterAuth(
	sessionId: string,
	tabIds: string[],
	reason: ReplayReason = 'auth'
): void {
	const session = getSessionById(sessionId);
	const hosted = session && hostedTargetOf(session) ? session : undefined;
	for (const tabId of tabIds) {
		const key = keyFor(sessionId, tabId);
		engine.dropRetry(sessionId, tabId);
		if (hosted) {
			void replayOnHost(hosted, tabId, reason);
			continue;
		}

		const snapshot = engine.sentOn(sessionId, tabId);
		if (!snapshot) {
			void replayPersistedSnapshot(sessionId, tabId, key, reason);
			continue;
		}
		executeReplaySnapshot(sessionId, tabId, key, snapshot, reason, false);
	}
}

/** Read an outage record by id (for the transcript status card). */
export function getOutage(outageId: string): OutageRecord | undefined {
	return useRetryStore.getState().outages[outageId];
}

function hasActiveOutage(
	outages: Record<string, OutageRecord>,
	sessionId: string,
	tabId?: string
): boolean {
	for (const id in outages) {
		const o = outages[id];
		if (o.status === 'active' && o.sessionId === sessionId && (!tabId || o.tabId === tabId)) {
			return true;
		}
	}
	return false;
}

/** Whether a session has any active outage across its tabs (for filters/lights). */
export function sessionHasActiveOutage(sessionId: string): boolean {
	return hasActiveOutage(useRetryStore.getState().outages, sessionId);
}

function collectActiveOutageSessionIds(outages: Record<string, OutageRecord>): Set<string> {
	const ids = new Set<string>();
	for (const id in outages) {
		const o = outages[id];
		if (o.status === 'active') ids.add(o.sessionId);
	}
	return ids;
}

/** Non-reactive: all agent ids with at least one active outage. */
export function getActiveOutageSessionIds(): Set<string> {
	return collectActiveOutageSessionIds(useRetryStore.getState().outages);
}

/** Reactive: whether a specific agent currently has an active outage (Left Bar light). */
export function useSessionHasActiveOutage(sessionId: string): boolean {
	return useRetryStore((s) => hasActiveOutage(s.outages, sessionId));
}

/** Reactive: whether a specific tab currently has an active outage (tab light). */
export function useTabHasActiveOutage(sessionId: string, tabId: string): boolean {
	return useRetryStore((s) => hasActiveOutage(s.outages, sessionId, tabId));
}

/** Reactive: stable comma-joined signature of all agent ids with an active outage. */
export function useActiveOutageSessionSignature(): string {
	return useRetryStore((s) =>
		Array.from(collectActiveOutageSessionIds(s.outages)).sort().join(',')
	);
}

/** Reactive: comma-joined signature of tab ids with an active outage within `sessionId`. */
export function useStuckTabSignature(sessionId: string): string {
	return useRetryStore((s) =>
		Array.from(collectStuckTabIds(s.outages, sessionId)).sort().join(',')
	);
}

/** Tab ids of one agent with an active outage, for the reactive and event-time reads alike. */
function collectStuckTabIds(outages: Record<string, OutageRecord>, sessionId: string): Set<string> {
	const ids = new Set<string>();
	for (const id in outages) {
		const o = outages[id];
		if (o.sessionId === sessionId && o.status === 'active') ids.add(o.tabId);
	}
	return ids;
}

registerStuckTabReader((sessionId) =>
	collectStuckTabIds(useRetryStore.getState().outages, sessionId)
);
