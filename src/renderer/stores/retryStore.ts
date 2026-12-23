/**
 * retryStore - Agent Resilience auto-retry engine (renderer).
 *
 * When an agent turn fails with a recoverable upstream error and the agent has
 * resilience enabled, this store schedules an automatic resend of the exact
 * prompt instead of making the user re-type it. Two strategies (see
 * `shared/retryClassification.ts`):
 *   - availability  → exponential backoff 30s→30m, then every 30m.
 *   - token-exhaustion → wait until the parsed reset time, else 1h, then hourly.
 *
 * Design notes:
 *   - Keyed per `${sessionId}:${tabId}` so parallel tabs retry independently.
 *   - The prompt to resend is the exact `QueuedItem` + `ProcessQueuedItemDeps`
 *     snapshotted at dispatch time (see `noteDispatch`) and replayed through
 *     `agentStore.processQueuedItem` - same spawn path, so images and slash
 *     commands survive unchanged, across every provider.
 *   - Entry status is its own state machine: `'scheduled'` (timer pending) →
 *     `'in-flight'` (resend dispatched, awaiting outcome). Because agent-error
 *     events arrive before the process-exit event, a failed resend flips the
 *     entry back to `'scheduled'` before exit fires; so the exit listener
 *     clears an entry only when it is still `'in-flight'` (== clean completion).
 *   - Timers live at module scope (not React state) so re-renders never disturb
 *     a pending retry. Retries do NOT survive an app quit - intentional: a
 *     closed app should not silently burn quota/hours in the background.
 */

import { useMemo } from 'react';
import { create } from 'zustand';

import {
	classifyRetryableError,
	availabilityDelayMs,
	tokenExhaustionDelayMs,
	tokenExhaustionResetAt,
	type RetryStrategy,
	type ClassifiableError,
} from '../../shared/retryClassification';
import { resilienceEnabled } from '../../shared/agentConstants';
import { parseQuotaLimitDetail, type QuotaLimitDetail } from '../../shared/quotaLimitDetail';
import { generateId } from '../utils/ids';
import { captureQueuedTurnSettings } from '../utils/providerTabSessions';
import {
	applyReplayDispatch,
	applyResendRunning,
	type ReplayBlockedReason,
} from '../utils/executionQueue';
import { settleTabThinkingState } from '../utils/tabHelpers';
import { registerStuckTabReader } from '../utils/stuckTabs';
import { dropRecoveredOutageNotices } from '../utils/logEntries';
import { logger } from '../utils/logger';
import { useSessionStore, selectSessionById, updateSessionWith } from './sessionStore';
import { noteBlockedTabDispatched } from './authOutageStore';
import { notifyToast } from './notificationStore';
import { useAgentStore, type ProcessQueuedItemDeps } from './agentStore';
import type { AgentError, QueuedItem } from '../types';
import { registerBatchResumer, getBatchResumer } from '../services/batchResumer';
import { ACCOUNT_SWITCH_HOLD_MS, isAccountSwitchInFlight } from './accountSwitchInFlight';

// ============================================================================
// Types
// ============================================================================

export type RetryStatus = 'scheduled' | 'in-flight';

/**
 * How the retry re-runs the failed work:
 *  - `resend` - interactive turn: replay the snapshotted QueuedItem through
 *    `processQueuedItem`.
 *  - `batch-resume` - an Auto Run batch owns the turn: the batch loop is parked
 *    at its error-resolution await, so we resume it (goal-based or spec-driven
 *    alike) via the registered resumer instead of resending a prompt.
 */
export type RetryMode = 'resend' | 'batch-resume';

export interface RetryEntry {
	sessionId: string;
	tabId: string;
	/** `${sessionId}:${tabId}` */
	key: string;
	/** Links this active retry to its persistent `OutageRecord` (transcript card). */
	outageId: string;
	strategy: RetryStrategy;
	mode: RetryMode;
	status: RetryStatus;
	/** 0-indexed count of the NEXT resend (0 = first retry). */
	attempt: number;
	/** Epoch ms of the FIRST failure in this outage (preserved across reschedules). */
	startedAt: number;
	/** Epoch ms when the resend fires (drives the live countdown). */
	nextRetryAt: number;
	/** The failing message, for the countdown UI. */
	lastMessage: string;
	/**
	 * Id of the failed turn parked at the head of its tab's queue for this
	 * outage (see `holdFailedItemInQueue`). The queue card reads it to label that
	 * item as the pending resend rather than a second copy of the message.
	 */
	heldItemId?: string;
	/**
	 * The turn was cut off by machine sleep (`AgentError.interruption`), so the
	 * provider session already holds part of its work. Every resend of this
	 * outage carries {@link SLEEP_CONTINUATION_NOTE} so the agent picks up where
	 * it stopped instead of redoing it.
	 */
	continueAfterSleep?: boolean;
}

/**
 * A turn the wake-stall guard ended has already waited out its grace period,
 * and the network is back by then, so the first resend goes almost at once
 * rather than after the availability strategy's 30s opening delay. A resend
 * that fails again falls back to the normal backoff.
 */
const SLEEP_INTERRUPTION_RETRY_DELAY_MS = 2 * 1000;

/**
 * Agent-only text sent ahead of a resent turn that machine sleep cut off. The
 * transcript never shows it (it rides `QueuedItem.agentContext`).
 */
export const SLEEP_CONTINUATION_NOTE =
	'[Maestro] Your previous attempt at this request was cut off when the computer went to sleep and the connection to the model dropped. Any work it already did (tool calls, file edits) still stands. Check where it stopped and continue from there; do not start over or repeat completed steps. The original request follows.';

/**
 * Lifecycle of an outage as shown on its transcript status card.
 * `failed` = the resend went out and came back with a DIFFERENT, non-retryable
 * error (e.g. session not found after the agent's account changed). Neither
 * "recovered" nor "stopped" is true of that.
 */
export type OutageStatus = 'active' | 'recovered' | 'stopped' | 'failed';

/**
 * Persistent record of a single Agent Resilience outage, powering the collapsed
 * status card in the transcript. Unlike `RetryEntry` (which exists only while a
 * retry is pending and is keyed per tab), an `OutageRecord` is keyed by a stable
 * `outageId` and survives resolution - so the card can show a final "recovered"
 * or "stopped" summary, and multiple historical outages on the same tab each
 * keep their own card. Kept in the reactive store so the card ticks live.
 */
export interface OutageRecord {
	outageId: string;
	sessionId: string;
	tabId: string;
	strategy: RetryStrategy;
	/** Epoch ms of the first failure. */
	startedAt: number;
	/** Number of auto-retries dispatched so far (0 while the first is pending). */
	attempts: number;
	/** Epoch ms the next resend fires (meaningful only while `status==='active'`). */
	nextRetryAt: number;
	status: OutageStatus;
	/** Epoch ms the outage resolved (set when status leaves 'active'). */
	resolvedAt?: number;
	/** Latest failing message, for the card subtitle. */
	lastMessage: string;
	/** The non-retryable error that ended a `failed` outage. */
	failureMessage?: string;
	/**
	 * Structured quota evidence when the provider sent any (Claude Code's
	 * `quotaLimits`). Lets the card name WHICH window was exhausted and whether
	 * anything can be done, rather than showing the provider's one collapsed
	 * sentence. Undefined for availability outages and for providers/transports
	 * that forward no quota object.
	 */
	quota?: QuotaLimitDetail;
}

interface DispatchSnapshot {
	item: QueuedItem;
	deps: ProcessQueuedItemDeps;
}

interface RetryStoreState {
	/** Active retries keyed by `${sessionId}:${tabId}`. */
	retries: Record<string, RetryEntry>;
	/** Persistent per-outage records keyed by `outageId` (drives transcript cards). */
	outages: Record<string, OutageRecord>;
}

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

export const useRetryStore = create<RetryStore>()((set) => ({
	retries: {},
	outages: {},
	setEntry: (key, entry) =>
		set((state) => {
			const next = { ...state.retries };
			if (entry) next[key] = entry;
			else delete next[key];
			return { retries: next };
		}),
	patchOutage: (outageId, patch) =>
		set((state) => {
			const next = { ...state.outages };
			if (patch === null) delete next[outageId];
			else next[outageId] = { ...next[outageId], ...patch } as OutageRecord;
			return { outages: next };
		}),
}));

// ============================================================================
// Module-scoped, non-reactive state
// ============================================================================

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const snapshots = new Map<string, DispatchSnapshot>();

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

/**
 * How long a persisted snapshot stays replayable. Long enough to cover a login
 * that involves a browser, a password manager and a restart; short enough that
 * a prompt abandoned days ago is never silently resent.
 */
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
		// A settings read failure costs the restart-resume, not the app - and it is
		// deliberately NOT cached. Caching the empty result would turn one transient
		// read failure (settings not ready yet, IPC blip) into a permanently dead
		// restart-resume for the rest of the process, long after the read would
		// have succeeded.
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
	const snapshot = snapshots.get(key);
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

/**
 * Resuming a parked Auto Run is not this store's idea alone - the auto-resume
 * coordinator does it too - so the callback registry lives in
 * `services/batchResumer` and both ask it. Re-exported here because App and the
 * existing tests have always registered through this module.
 */
export { registerBatchResumer };

/**
 * Supplies the `ProcessQueuedItemDeps` a replay needs (conductor profile and the
 * slash-command lists), registered once by `useQueueProcessing`, which already
 * owns them. Null until registered (e.g. in tests).
 *
 * Exists so a spawn path that does not go through `processQueuedItem` can still
 * snapshot its prompt without assembling those deps itself - which is how the
 * remote handler ended up with a private copy of them, and how the desktop
 * composer ended up with no snapshot at all.
 */
let dispatchDepsProvider: (() => ProcessQueuedItemDeps) | null = null;

/** Wire the deps every replay resolves slash commands against. */
export function registerDispatchDepsProvider(fn: (() => ProcessQueuedItemDeps) | null): void {
	dispatchDepsProvider = fn;
}

/** The deps a queued command is resolved against, or null before App wires them. */
export function getDispatchDeps(): ProcessQueuedItemDeps | null {
	return dispatchDepsProvider ? dispatchDepsProvider() : null;
}

/**
 * Snapshot a prompt that is being spawned DIRECTLY rather than through
 * `agentStore.processQueuedItem` (which calls `noteDispatch` itself).
 *
 * Every path that starts a user turn must snapshot it, or Agent Resilience has
 * nothing to resend when that turn hits a limit: `scheduleRetryForError` logs
 * "No prompt snapshot to resend" and falls back to the modal, and the retry loop
 * never starts. The desktop composer's idle-send path skipped this entirely, so
 * every message typed into an idle tab was unprotected - including the first
 * message after an app restart, when no earlier queued dispatch had left a
 * snapshot behind to fall back on.
 *
 * `crossAgentMention` is stripped for the same reason `processQueuedItem` strips
 * it: the consult already fired with the original send, and a replay must not
 * fan it out a second time.
 */
export function noteDirectDispatch(sessionId: string, item: QueuedItem): void {
	if (!dispatchDepsProvider) {
		logger.warn('[retry] No dispatch deps provider registered; prompt not snapshotted', undefined, {
			sessionId,
			tabId: item.tabId,
		});
		return;
	}
	noteDispatch(sessionId, { ...item, crossAgentMention: undefined }, dispatchDepsProvider());
}

function keyFor(sessionId: string, tabId: string): string {
	return `${sessionId}:${tabId}`;
}

function clearTimer(key: string): void {
	const timer = timers.get(key);
	if (timer) {
		clearTimeout(timer);
		timers.delete(key);
	}
}

function removeEntry(key: string): void {
	clearTimer(key);
	stopProviderWatch(key);
	useRetryStore.getState().setEntry(key, null);
}

// ============================================================================
// "I changed the provider - just go"
// ============================================================================

/**
 * Active session subscriptions that fire a waiting retry the moment the user
 * re-points the agent at something that can actually answer. Keyed like the
 * retries themselves, and torn down with them.
 */
const providerWatchers = new Map<string, () => void>();

/**
 * The parts of an agent's configuration that decide WHO answers the next turn.
 *
 * Model and effort are in here as well as the provider: on Claude, moving
 * between a plan-billed model and an API-billed one is exactly how a user gets
 * out from behind a plan-quota wall, and it would be perverse to make them
 * keep waiting out a reset they have just routed around.
 */
function providerSignature(sessionId: string): string {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) return '';
	return [
		session.toolType,
		session.customModel ?? '',
		session.customEffort ?? '',
		session.enableMaestroP ? '1' : '0',
		session.maestroPMode ?? '',
		session.customPath ?? '',
	].join('|');
}

function stopProviderWatch(key: string): void {
	const unsubscribe = providerWatchers.get(key);
	if (unsubscribe) {
		unsubscribe();
		providerWatchers.delete(key);
	}
}

/**
 * Watch for the user re-pointing this agent while a retry is counting down, and
 * fire the retry immediately when they do.
 *
 * Changing the provider is the user answering the question the countdown is
 * asking. Before this, nothing connected the two: a manual switch left the
 * timer running to a reset time that no longer applied, and the queue frozen
 * behind it. The wait became "until the ORIGINAL provider recovers" even though
 * the agent was no longer pointed at it.
 *
 * Only `'scheduled'` entries fire: an in-flight resend is already on its way,
 * and a config change mid-flight is picked up by the turn after it.
 */
function startProviderWatch(key: string, sessionId: string): void {
	stopProviderWatch(key);
	if (typeof useSessionStore.subscribe !== 'function') return;

	let baseline = providerSignature(sessionId);
	const unsubscribe = useSessionStore.subscribe(() => {
		const entry = useRetryStore.getState().retries[key];
		// Self-terminate rather than trusting every path that ends an outage to
		// have torn us down. A watcher that outlives its entry is not merely
		// wasteful: `key` is `${sessionId}:${tabId}`, which a later outage on the
		// same tab reuses, and the stale baseline would then fire that new retry
		// the instant anything about the agent looked different.
		if (!entry) {
			stopProviderWatch(key);
			return;
		}
		if (entry.status !== 'scheduled') return;
		const current = providerSignature(sessionId);
		if (current === baseline) return;
		baseline = current;
		logger.info('[retry] Provider changed during outage; retrying now', undefined, { key });
		clearTimer(key);
		void fireRetry(key);
	});
	providerWatchers.set(key, unsubscribe);
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Snapshot the prompt being dispatched so it can be replayed later. Called from
 * `agentStore.processQueuedItem` for every dispatch. If a NEW item (different
 * id) is dispatched for a key that has an active retry, that supersedes the
 * retry (the user moved on) and it is cancelled.
 */
export function noteDispatch(
	sessionId: string,
	item: QueuedItem,
	deps: ProcessQueuedItemDeps
): void {
	const key = keyFor(sessionId, item.tabId);
	snapshots.set(key, { item, deps });
	noteBlockedTabDispatched(sessionId, item.tabId);

	// A scheduled retry means the timer is still pending; a fresh dispatch for
	// this tab is the user moving on, so cancel it (we don't fight the user).
	// Our own resend flips the entry to 'in-flight' first, so it's left alone.
	const active = useRetryStore.getState().retries[key];
	if (active && active.status === 'scheduled') {
		logger.info('[retry] New dispatch supersedes pending retry', undefined, { key });
		// Resolve the outage BEFORE dropping the entry. `removeEntry` alone only
		// clears the timer, leaving the outage record `active` with a nextRetryAt
		// in the past - the transcript card then ticks "Failing for" upward
		// forever, reads "Next attempt: now…", and its Stop button is inert
		// (cancelRetry early-returns on the missing entry). Superseding is a real
		// end to the outage, so it freezes the card like a user cancel does.
		resolveOutage(active.outageId, 'stopped');
		removeEntry(key);
	}
}

/**
 * Whether this tab is held by an unfinished outage - a retry timer counting
 * down, OR a resend already dispatched and awaiting its outcome.
 *
 * Callers use this to keep the execution queue frozen behind the turn that
 * failed, so the rest of a deep queue is not drained into the provider that
 * just refused it, and so the failed turn keeps its place at the head.
 *
 * `'in-flight'` deliberately counts. It used to be excluded on the reasoning
 * that a live resend leaves the tab busy, and a busy tab blocks the queue on
 * its own - true only while the resend actually spawned. When the dispatch
 * throws instead (most often because the failed turn's process still owns the
 * tab), `processQueuedItem`'s catch idles the tab and the session, and the
 * queue read the agent as free with the outage still unresolved: every
 * remaining message went out into the same wall, in the wrong order, one per
 * render. `fireRetry` guarantees an entry is never stranded in-flight (it
 * reschedules on any dispatch failure), so holding on it cannot deadlock.
 */
export function hasPendingRetry(sessionId: string, tabId: string): boolean {
	return !!useRetryStore.getState().retries[keyFor(sessionId, tabId)];
}

/**
 * The live status of this tab's retry, or `undefined` when nothing is pending.
 *
 * For UI that must not offer an action the machinery forbids. The persistent
 * outage RECORD a transcript card renders carries `nextRetryAt` and nothing
 * about what is happening right now, so a card deriving its state from that
 * countdown alone cannot see a retry that fired EARLY - and every early fire
 * (the user re-pointing the provider, a Try Now) leaves `nextRetryAt` where it
 * was. The result was a live countdown, and an enabled Try Now, sitting over a
 * resend already on the wire.
 */
export function useRetryStatus(sessionId: string, tabId: string): RetryStatus | undefined {
	return useRetryStore((s) => s.retries[keyFor(sessionId, tabId)]?.status);
}

/**
 * Whether this queued item is the failed turn an outage parked at the head of
 * its tab's queue. Item ids are unique across agents, so no session is needed.
 */
export function useIsHeldRetryItem(itemId: string): boolean {
	return useRetryStore((s) => Object.values(s.retries).some((e) => e.heldItemId === itemId));
}

/**
 * A reactive form of hasPendingRetry: a predicate over tab ids that changes
 * identity whenever a retry is scheduled or settles, so a queue view re-renders.
 * It answers for ANY tab, because a retry on another tab can hold an item too
 * (the queue head's retry freezes the whole queue). Tab ids are unique across
 * agents, so no session is needed.
 */
export function useRetryPendingTabPredicate(): (tabId: string) => boolean {
	const retries = useRetryStore((s) => s.retries);
	return useMemo(() => {
		const tabIds = new Set(Object.values(retries).map((entry) => entry.tabId));
		return (tabId: string) => tabIds.has(tabId);
	}, [retries]);
}

/**
 * Whether the given agent+error should be auto-retried, honoring the per-agent
 * resilience toggles. Returns the strategy, or null to fall back to the modal.
 */
function resolveStrategy(sessionId: string, error: ClassifiableError): RetryStrategy | null {
	const strategy = classifyRetryableError(error);
	if (!strategy) return null;

	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) return null;

	if (strategy === 'availability' && !resilienceEnabled(session.retryOnAvailabilityErrors)) {
		return null;
	}
	if (strategy === 'token-exhaustion' && !resilienceEnabled(session.retryOnTokenExhaustion)) {
		return null;
	}
	return strategy;
}

/**
 * Try to take over an agent error with an automatic retry. Returns `true` if a
 * retry was scheduled (the caller should then suppress the error modal), or
 * `false` if the error is not auto-retryable / resilience is off / we have no
 * prompt snapshot to resend (the caller falls back to normal recovery).
 */
export function scheduleRetryForError(
	sessionId: string,
	tabId: string,
	error: AgentError,
	opts?: { batch?: boolean }
): boolean {
	const strategy = resolveStrategy(sessionId, error);
	if (!strategy) return false;

	const mode: RetryMode = opts?.batch ? 'batch-resume' : 'resend';
	const key = keyFor(sessionId, tabId);

	if (mode === 'resend' && !snapshots.has(key)) {
		// No captured prompt - we can't reliably resend, so let the modal handle it.
		logger.warn('[retry] No prompt snapshot to resend; falling back to modal', undefined, { key });
		return false;
	}
	if (mode === 'batch-resume' && !getBatchResumer()) {
		// No resume hook wired - fall back to the batch's manual error controls.
		logger.warn('[retry] No batch resumer registered; falling back', undefined, { key });
		return false;
	}

	const existing = useRetryStore.getState().retries[key];
	// Continue the existing backoff when a resend failed again; otherwise start
	// at attempt 0. `existing.attempt` was the attempt we just tried, so +1.
	const attempt = existing ? existing.attempt + 1 : 0;

	const now = Date.now();
	// Preserve the outage identity + first-failure time across reschedules so the
	// transcript card counts one continuous outage instead of restarting.
	const outageId = existing?.outageId ?? generateId();
	const startedAt = existing?.startedAt ?? now;

	// Token exhaustion POLLS rather than sleeping to the parsed reset: the wait
	// can end for reasons the provider's notice cannot know about (the user
	// re-points the agent at another account, the plan rolls over early, the
	// message named the wrong window). The parsed time still matters - it is what
	// keeps us from arriving a poll interval late - it just is not the only
	// moment we look. See tokenExhaustionDelayMs.
	const interruptedBySleep = error.interruption === 'system-sleep';
	const continueAfterSleep = existing?.continueAfterSleep || interruptedBySleep;
	const nextRetryAt = interruptedBySleep
		? now + SLEEP_INTERRUPTION_RETRY_DELAY_MS
		: strategy === 'availability'
			? now + availabilityDelayMs(attempt)
			: now + tokenExhaustionDelayMs(attempt, tokenExhaustionResetAt(error, now), now);

	clearTimer(key);
	const heldSnapshot = mode === 'resend' ? snapshots.get(key) : undefined;
	const entry: RetryEntry = {
		sessionId,
		tabId,
		key,
		outageId,
		strategy,
		mode,
		status: 'scheduled',
		attempt,
		startedAt,
		nextRetryAt,
		lastMessage: error.message,
		heldItemId: heldSnapshot?.item.id,
		...(continueAfterSleep && { continueAfterSleep: true }),
	};
	useRetryStore.getState().setEntry(key, entry);

	// Give the failed turn its place back at the head of the queue. Every path
	// that could run something else on this tab reads the queue, so this is what
	// makes "finish the one that failed, then carry on in order" a property of
	// the data rather than of whichever hold happens to still be set.
	if (heldSnapshot) holdFailedItemInQueue(sessionId, tabId, heldSnapshot.item);

	// Re-point the agent and the wait is over: see startProviderWatch.
	startProviderWatch(key, sessionId);

	// Mirror the live state into the persistent outage record the card reads.
	useRetryStore.getState().patchOutage(outageId, {
		outageId,
		sessionId,
		tabId,
		strategy,
		startedAt,
		attempts: attempt,
		nextRetryAt,
		status: 'active',
		resolvedAt: undefined,
		lastMessage: error.message,
		// Re-read on every reschedule rather than only on the first failure: a
		// continued outage can cross from the 5-hour window into the weekly one,
		// and a card still naming the first window sends the user to wait out a
		// reset that already happened.
		quota: parseQuotaLimitDetail(error.parsedJson),
	});

	const delay = Math.max(0, nextRetryAt - now);
	logger.info('[retry] Scheduled auto-retry', undefined, {
		key,
		outageId,
		strategy,
		attempt,
		delayMs: delay,
	});
	timers.set(
		key,
		setTimeout(() => {
			timers.delete(key);
			void fireRetry(key);
		}, delay)
	);
	return true;
}

/**
 * The snapshotted item to resend, re-codified against the agent's CURRENT
 * model and effort.
 *
 * This is a deliberate exception to codify-at-send. Settings freeze on a
 * QueuedItem so a turn runs under what the user had selected when they hit
 * Enter, and so a change made mid-turn never disturbs work already in flight. A
 * retry is neither of those: the turn failed, and the most common reason a user
 * touches the model (or swaps the agent's provider) afterwards is to get out
 * from behind the exact wall that failed it. Replaying the frozen model would
 * send them straight back into it - and after a provider switch it would hand
 * the old provider's model name to a binary that has never heard of it.
 *
 * Text, images, and slash-command expansion are untouched: the prompt resent is
 * still the one the user typed. Only the knobs they can reach while the
 * countdown runs are re-read. The provider was always taken live (see
 * `codifyQueuedTurnSettings`), so model and effort are all that needed
 * unfreezing.
 *
 * A turn machine sleep cut off also gets {@link SLEEP_CONTINUATION_NOTE} as
 * agent-only context (see `withSleepContinuation`).
 */
function replayItem(entry: RetryEntry, item: QueuedItem): QueuedItem {
	const resumed = entry.continueAfterSleep ? withSleepContinuation(item) : item;
	const session = selectSessionById(entry.sessionId)(useSessionStore.getState());
	if (!session) return resumed;
	const tab = session.aiTabs?.find((t) => t.id === entry.tabId);
	return { ...resumed, turnSettings: captureQueuedTurnSettings(tab, session) };
}

/**
 * Prefix a resent message with the continuation note, ahead of any agent-only
 * context it already carries. Only messages: `agentContext` is read by the
 * message branch of `processQueuedItem`, and a slash command re-expands its own
 * prompt on resend.
 */
export function withSleepContinuation(item: QueuedItem): QueuedItem {
	if (item.type !== 'message') return item;
	if (item.agentContext?.startsWith(SLEEP_CONTINUATION_NOTE)) return item;
	return {
		...item,
		agentContext: item.agentContext
			? `${SLEEP_CONTINUATION_NOTE}\n\n${item.agentContext}`
			: SLEEP_CONTINUATION_NOTE,
	};
}

/**
 * Put the failed turn back at the head of its tab's execution queue, so the
 * outage is something the queue itself knows about.
 *
 * Before this, the prompt awaiting retry lived ONLY in the module-level
 * `snapshots` map. The queue therefore had no record that a turn was still
 * owed, and ordering was enforced entirely by the tab-level hold: the moment
 * anything released that hold, the failed message could not get back to the
 * front, because it had never been in the line. It also died with the app - a
 * token-exhaustion wait can outlast the session, and "send it and forget it"
 * has to survive a quit.
 *
 * Re-queued at its tab's head rather than the queue's, so an outage on one tab
 * does not reorder another tab's work. `fireRetry` takes it back out at
 * dispatch time, which is what keeps the two copies from both being sent.
 */
function holdFailedItemInQueue(sessionId: string, tabId: string, item: QueuedItem): void {
	updateSessionWith(sessionId, (s) => {
		const queue = s.executionQueue ?? [];
		if (queue.some((queued) => queued.id === item.id)) return s;
		const held: QueuedItem = { ...item, tabId };
		const firstForTab = queue.findIndex((queued) => queued.tabId === tabId);
		const insertAt = firstForTab === -1 ? 0 : firstForTab;
		return {
			...s,
			executionQueue: [...queue.slice(0, insertAt), held, ...queue.slice(insertAt)],
		};
	});
}

/**
 * Take the failed turn back out of the queue at the moment we resend it.
 * Returns nothing: the dispatch uses the snapshot (which also carries the
 * dispatch deps), and the queue copy exists to hold the slot, not to be a
 * second source of the prompt.
 */
function releaseHeldItemFromQueue(sessionId: string, itemId: string): void {
	updateSessionWith(sessionId, (s) => ({
		...s,
		executionQueue: (s.executionQueue ?? []).filter((queued) => queued.id !== itemId),
	}));
}

/**
 * Short wait before re-trying a resend that never reached the provider.
 *
 * A local dispatch failure (most often the failed turn's process still owning
 * the tab, which main refuses with "Agent process already running") says
 * nothing about the outage itself, so it must not be paid for with the
 * strategy's wait - that could be hours. It must also not be free: the usual
 * cause clears when the old process finally exits.
 */
const DISPATCH_FAILURE_RETRY_DELAY_MS = 10 * 1000;

/**
 * A resend could not be dispatched. Put the entry back on a short timer instead
 * of leaving it `'in-flight'` forever.
 *
 * An entry stranded in-flight is the worst of both worlds: nothing will ever
 * fire it (its timer was consumed), and - now that the queue holds on entry
 * existence - nothing behind it would ever run either. `attempt` is left alone
 * on purpose: this was our own collision, not the provider refusing again, and
 * counting it would inflate the outage's retry total and its backoff.
 */
function rescheduleAfterFailedDispatch(key: string, reason: string): void {
	const entry = useRetryStore.getState().retries[key];
	if (!entry) return;

	const nextRetryAt = Date.now() + DISPATCH_FAILURE_RETRY_DELAY_MS;
	logger.warn('[retry] Resend could not be dispatched; rescheduling', undefined, {
		key,
		reason,
		delayMs: DISPATCH_FAILURE_RETRY_DELAY_MS,
	});

	clearTimer(key);
	useRetryStore.getState().setEntry(key, { ...entry, status: 'scheduled', nextRetryAt });
	useRetryStore.getState().patchOutage(entry.outageId, { nextRetryAt });
	timers.set(
		key,
		setTimeout(() => {
			timers.delete(key);
			void fireRetry(key);
		}, DISPATCH_FAILURE_RETRY_DELAY_MS)
	);
}

/**
 * A resend resolved without ever reaching the provider.
 *
 * `processQueuedItem` aborts - and RESOLVES rather than throwing - when the tab
 * an item names is gone, which a wait now measured in tens of minutes makes
 * ordinary: the user closes the tab while the countdown runs. By then
 * `fireRetry` has already taken the prompt out of the queue, so there is no copy
 * of it left anywhere the user can see, no process whose exit would settle the
 * entry, and no throw for the catch below to reschedule. The turn is destroyed
 * silently and the entry holds that tab open in the store forever.
 *
 * So end the outage and SAY what was not sent. The prompt is deliberately not
 * re-queued: the queue re-resolves a dead `tabId` onto the agent's ACTIVE tab,
 * which would deliver the message into a conversation the user never addressed
 * it to. Surfacing the text and letting the human press send is the answer the
 * post-restart replay gives, for the same reason.
 */
function reportUndeliverableRetry(entry: RetryEntry, item: QueuedItem): void {
	logger.warn('[retry] Resend dispatched nothing; ending outage', undefined, {
		key: entry.key,
		tabId: entry.tabId,
	});

	// Nothing is running behind this entry, so its busy state is ours to clear -
	// the same call `cancelRetry` makes when it ends a retry with no live resend
	// behind it.
	updateSessionWith(entry.sessionId, (s) => settleTabThinkingState(s, entry.tabId));

	resolveOutage(entry.outageId, 'stopped');
	removeEntry(entry.key);

	const text = item.type === 'command' ? item.command : item.text;
	notifyToast({
		color: 'yellow',
		title: 'Message not re-sent',
		message: text
			? `The tab it was waiting for is gone, so it was never sent: "${truncateForToast(text)}"`
			: 'The tab this message was waiting for is gone, so it was never sent.',
		sessionId: entry.sessionId,
		dismissible: true,
	});
}

/** Fire a scheduled retry now: mark in-flight and re-run the failed work. */
async function fireRetry(key: string): Promise<void> {
	const entry = useRetryStore.getState().retries[key];
	if (!entry) {
		removeEntry(key);
		return;
	}

	// A provider account switch is copying this agent's transcripts. A resend
	// started now would write to the account being left, so wait for it to settle.
	if (isAccountSwitchInFlight(entry.sessionId)) {
		timers.set(
			key,
			setTimeout(() => {
				timers.delete(key);
				void fireRetry(key);
			}, ACCOUNT_SWITCH_HOLD_MS)
		);
		return;
	}

	// Flip to in-flight BEFORE dispatching so noteDispatch recognizes our own
	// resend (same item id) and doesn't cancel the entry, and so the exit
	// listener can tell a settled resend from a re-scheduled one.
	useRetryStore.getState().setEntry(key, { ...entry, status: 'in-flight' });

	logger.info('[retry] Re-running failed work', undefined, {
		key,
		mode: entry.mode,
		strategy: entry.strategy,
		attempt: entry.attempt,
	});

	try {
		if (entry.mode === 'batch-resume') {
			// The batch loop is parked at its error-resolution await; resuming it
			// re-reads the doc and re-dispatches the current task itself. Works for
			// goal-based and spec-driven runs alike.
			const resumer = getBatchResumer();
			if (resumer) resumer(entry.sessionId);
			else removeEntry(key);
			return;
		}
		const snapshot = snapshots.get(key);
		if (!snapshot) {
			// No prompt to replay. The queue copy is the only remaining record of
			// the turn, so leave it there: releasing the entry unblocks the queue
			// and the normal drain runs it in its original place.
			removeEntry(key);
			return;
		}
		// Take the held copy out of the queue in the same beat as the resend, so
		// the prompt exists in exactly one place at a time, and mark the tab
		// running. Both BEFORE the await: a queue drain that read the item while
		// it was in flight would send it twice, and `processQueuedItem` marks
		// nothing busy itself. Skipping the busy half left every resend a ghost
		// turn - the provider working, the tab reading idle, no Thinking pill, and
		// the failed attempt's last words on screen as if they were the answer.
		// Every way the dispatch can come back without a process (no tab, a
		// throw) settles this state again: `reportUndeliverableRetry` and
		// `processQueuedItem`'s own catch.
		releaseHeldItemFromQueue(entry.sessionId, snapshot.item.id);
		const resend = replayItem(entry, snapshot.item);
		updateSessionWith(entry.sessionId, (s) => applyResendRunning(s, resend) ?? s);
		const dispatched = await useAgentStore
			.getState()
			.processQueuedItem(entry.sessionId, resend, snapshot.deps);
		if (!dispatched) reportUndeliverableRetry(entry, snapshot.item);
	} catch (error) {
		// The resend never reached the provider (a spawn refusal, a bad config, a
		// thrown dep). That is not an outcome the agent-error path will ever
		// report, so nothing else would move this entry: put the prompt back in
		// the queue and the entry back on a timer. Leaving it in-flight strands
		// the turn AND - since the queue holds on entry existence - everything
		// behind it.
		logger.error('[retry] Retry dispatch threw', undefined, error);
		const snapshot = snapshots.get(key);
		if (snapshot) holdFailedItemInQueue(entry.sessionId, entry.tabId, snapshot.item);
		rescheduleAfterFailedDispatch(key, 'dispatch threw');
	}
}

/**
 * User asked to retry immediately: cancel the timer and fire now.
 *
 * Only a `'scheduled'` entry fires, the same rule `startProviderWatch` holds to:
 * an `'in-flight'` entry is a resend already on the wire, and firing it again
 * dispatches the SAME prompt a second time. The card is what made that
 * reachable - it derives "firing" from the countdown arithmetic, and an early
 * fire (re-pointing the provider mid-outage) never moves `nextRetryAt`, so Try
 * Now stayed enabled while the resend was already running. The card reads the
 * live status now; this is the half that cannot be bypassed by a stale render.
 */
export function retryNow(sessionId: string, tabId: string): void {
	const key = keyFor(sessionId, tabId);
	const entry = useRetryStore.getState().retries[key];
	if (!entry || entry.status !== 'scheduled') return;
	clearTimer(key);
	void fireRetry(key);
}

/**
 * Replay the turns an agent lost to expired credentials, after the user has
 * re-authenticated the provider.
 *
 * This is deliberately NOT part of the auto-retry machinery above.
 * `auth_expired` is in `NON_RETRYABLE_TYPES` because a timer can never fix it -
 * only a human logging in can, and retrying on a schedule would loop forever.
 * But once that human HAS logged in, the exact prompts are still sitting in the
 * dispatch snapshots, and making the user find and retype them is the thing
 * this whole feature exists to avoid. So the replay reuses the snapshots on a
 * human-driven trigger instead of a timed one.
 *
 * Each replay goes through `processQueuedItem`, the same path a normal send
 * takes, so images and slash commands survive intact. Anything the user queued
 * behind the failed turn is untouched here: it drains on its own when the
 * replayed turn exits.
 *
 * @param tabIds - Only the tabs that actually failed. A tab whose last turn
 *   succeeded also has a snapshot, and resending it would put a message the
 *   user never asked for back on the wire.
 */
/**
 * The tab's most recent user message, read from the transcript. Used only to
 * TELL the user what is waiting when the in-memory snapshot is gone - never to
 * rebuild a dispatch, which would drop attachments and codified settings.
 */
function lastUserPromptFor(sessionId: string, tabId: string): string | undefined {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const tab = session?.aiTabs?.find((t) => t.id === tabId);
	if (!tab) return undefined;
	return (
		[...tab.logs]
			.reverse()
			.find((l) => l.source === 'user')
			?.text?.trim() || undefined
	);
}

/** Keep a recalled prompt to one readable line inside a toast. */
function truncateForToast(text: string, max = 80): string {
	const collapsed = text.replace(/\s+/g, ' ').trim();
	return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/** Why a human-triggered replay is happening. */
export type ReplayReason = 'auth' | 'install';

/** What the transcript says where a replayed turn resumes. */
const REPLAY_NOTES: Record<ReplayReason, string> = {
	auth: 'Re-sent after re-authentication.',
	install: 'Re-sent after installing provider CLI.',
};

const REPLAY_REASON_LABELS: Record<ReplayReason, string> = {
	auth: 'after re-auth',
	install: 'after provider CLI install',
};

/**
 * Put the agent into the running state for a replayed turn, then dispatch it.
 *
 * The state transition is the whole point and it happens BEFORE the spawn.
 * `processQueuedItem` deliberately does not mark anything busy - its callers do
 * (see the NOTE in `agentStore.processQueuedItem`), and this caller used to skip
 * it. The result was a GHOST TURN: after "Resume Agent" a real process ran while
 * the tab still read idle from the exit listener's error branch, so there was no
 * pulsing dot, no Thinking pill, and no bubble. Users concluded the resume had
 * done nothing, re-sent by hand, and that copy queued behind the invisible turn -
 * then ran a second time when it exited. One ask, two full turns, and the
 * transcript's queued card looked like it was running while it was not.
 *
 * `applyReplayDispatch` also refuses the three cases where replaying is wrong
 * outright (tab gone, tab mid-turn, user already re-sent it). A refusal is not a
 * failure: it means the work is accounted for somewhere else.
 *
 * @returns true when a turn was dispatched.
 */
function dispatchReplay(
	sessionId: string,
	item: QueuedItem,
	deps: ProcessQueuedItemDeps,
	key: string,
	reason: ReplayReason = 'auth'
): boolean {
	type ReplayOutcome = ReplayBlockedReason | 'dispatched';
	let outcome: ReplayOutcome = 'no-target-tab' as ReplayOutcome;
	// The updater runs synchronously inside the store's `set`, so reading the
	// outcome back after this call is deterministic - and it is the only honest
	// answer, because the decision depends on live state this caller cannot see.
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
			// A dispatch-time throw means no process ever started, so the busy state
			// set above belongs to nothing. Settle it or the tab blinks forever and
			// the Thinking pill counts elapsed time for work nobody is doing.
			if (tabId) updateSessionWith(sessionId, (s) => settleTabThinkingState(s, tabId));
			logger.error(`[retry] Replay ${REPLAY_REASON_LABELS[reason]} threw`, undefined, error);
		});
	return true;
}

/**
 * Install replays must stay on the tab where the message failed. If the agent
 * or tab is gone, notify the user instead of falling back to the active tab.
 */
function ensureInstallTargetOpen(sessionId: string, tabId: string): boolean {
	const liveSession = selectSessionById(sessionId)(useSessionStore.getState());
	if (!liveSession) {
		notifyToast({
			color: 'yellow',
			title: 'Nothing to resend',
			message:
				'The agent where the message failed was closed. Send it again in an open tab to continue.',
		});
		return false;
	}
	if (!liveSession.aiTabs?.some((t) => t.id === tabId)) {
		notifyToast({
			color: 'yellow',
			title: 'Nothing to resend',
			message:
				'The tab where the message failed was closed. Send it again in an open tab to continue.',
		});
		return false;
	}
	return true;
}

/**
 * Restart path: the in-memory snapshot is gone, so look for the copy written to
 * disk when the outage was reported. Async because it reads settings; the
 * common in-memory case above stays synchronous.
 */
async function replayPersistedSnapshot(
	sessionId: string,
	tabId: string,
	key: string,
	reason: ReplayReason = 'auth'
): Promise<void> {
	const persisted = (await loadPersistedSnapshots())[key];
	if (persisted) {
		// Consume it: a replayed prompt must never be resent twice, and a stale
		// entry outliving its outage is how the wrong message reaches the wire later.
		void forgetPersistedSnapshot(key);
		if (reason === 'install' && !ensureInstallTargetOpen(sessionId, tabId)) {
			return;
		}
		logger.info('[retry] Replaying a turn from the persisted snapshot', undefined, { key, reason });
		dispatchReplay(sessionId, { ...persisted.item, tabId }, replayDepsFor(persisted), key, reason);
		return;
	}

	// Neither memory nor disk has it: the outage predates snapshot persistence,
	// the TTL expired, or the turn never went through noteDispatch. Say so rather
	// than logging a line and returning - a silent no-op looks exactly like a
	// resume that worked, and the user walks away believing their prompt is
	// running again.
	//
	// Still NOT reconstructed from the transcript. A log entry has lost the
	// attachments, the slash-command expansion and the settings codified at send
	// time, so rebuilding from it resends something the user never typed. The
	// session_not_found path next door has the same constraint and resolves it
	// the same way: surface the prompt and let the human press send.
	logger.info(`[retry] No dispatch snapshot to replay ${REPLAY_REASON_LABELS[reason]}`, undefined, {
		key,
	});
	const lastPrompt = lastUserPromptFor(sessionId, tabId);
	notifyToast({
		color: 'yellow',
		title: 'Nothing to resend',
		message: lastPrompt
			? `Your last message is still in the transcript - press send to run it again: "${truncateForToast(lastPrompt)}"`
			: 'The prompt that failed was lost when the app restarted. Send it again to continue.',
		...(lastPrompt ? { sessionId, tabId } : {}),
	});
}

export function replayAfterAuth(
	sessionId: string,
	tabIds: string[],
	reason: ReplayReason = 'auth'
): void {
	for (const tabId of tabIds) {
		const key = keyFor(sessionId, tabId);

		// A pending auto-retry for this tab (e.g. an availability blip that landed
		// on the same tab) is superseded: we are dispatching that work right now.
		removeEntry(key);

		// The in-memory snapshot is the common case (the app never restarted) and
		// stays SYNCHRONOUS on purpose: callers dispatch in order, and deferring
		// this to a microtask changes when the turn goes out. Only the restart
		// case - where memory is empty and the copy has to come off disk - is
		// async, and it ends in the same dispatch.
		const snapshot = snapshots.get(key);
		if (!snapshot) {
			void replayPersistedSnapshot(sessionId, tabId, key, reason);
			continue;
		}
		void forgetPersistedSnapshot(key);
		if (reason === 'install' && !ensureInstallTargetOpen(sessionId, tabId)) {
			continue;
		}

		logger.info(`[retry] Replaying a turn ${REPLAY_REASON_LABELS[reason]}`, undefined, { key });
		// A dispatch-time throw is handled inside dispatchReplay (it settles the
		// tab); it must not abort the replay of the remaining tabs.
		dispatchReplay(sessionId, { ...snapshot.item, tabId }, snapshot.deps, key, reason);
	}
}

/**
 * User cancelled the auto-retry. Stops retrying and surfaces the original error
 * through the normal recovery path so they can act on it manually.
 */
export function cancelRetry(sessionId: string, tabId: string): void {
	const key = keyFor(sessionId, tabId);
	const entry = useRetryStore.getState().retries[key];
	if (!entry) return;
	logger.info('[retry] User cancelled auto-retry', undefined, { key });

	// A 'scheduled' entry has nothing running behind it: the failed turn is over
	// (or its resend never spawned), and the tab is only still marked busy because
	// the countdown was standing in for the turn. Stopping the retry ends that, so
	// settle the tab - otherwise its dot keeps pulsing and the Thinking pill keeps
	// counting elapsed time for work nobody is doing. An 'in-flight' entry IS a
	// live resend; its busy state belongs to the exit listener, so leave it alone.
	if (entry.status === 'scheduled') {
		updateSessionWith(sessionId, (s) => settleTabThinkingState(s, tabId));
	}

	// Stop means "do not send that again". The failed prompt was parked at the
	// head of the queue only so the retry could resend it from there; with the
	// retry gone, a queued copy reads as a send still owed and would go out on
	// the next drain. It stays in the transcript, where the user can resend it
	// on purpose.
	if (entry.heldItemId) releaseHeldItemFromQueue(sessionId, entry.heldItemId);

	// Stopping the auto-retry hands the failure back to the user. Removing the
	// entry releases the hold, so without this the queue would immediately drain
	// everything still waiting behind the failed prompt straight into the wall
	// the user just stopped retrying against. Raising the blocking error state is
	// the existing "a human owns this now" signal, and every dispatch path
	// already refuses to run while a session is in it. The tab's `agentError` is
	// kept through an outage precisely so it is available here.
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const failedTabError = session?.aiTabs?.find((t) => t.id === tabId)?.agentError;
	if (failedTabError) {
		updateSessionWith(sessionId, (s) => ({
			...s,
			agentError: failedTabError,
			agentErrorTabId: tabId,
			agentErrorPaused: true,
			state: 'error',
		}));
	}

	resolveOutage(entry.outageId, 'stopped');
	removeEntry(key);
}

/**
 * Stamp an outage record as resolved so its transcript card freezes into a final
 * "recovered" / "stopped" summary. No-op if the record is already gone.
 */
function resolveOutage(
	outageId: string,
	status: Exclude<OutageStatus, 'active'>,
	failureMessage?: string
): void {
	const record = useRetryStore.getState().outages[outageId];
	if (!record || record.status !== 'active') return;
	const resolvedAt = Date.now();
	useRetryStore.getState().patchOutage(outageId, { status, resolvedAt, failureMessage });
	// A failed resend did fire, so it counts like a recovered one below; the
	// dashboard has no separate outcome for it and files it with the stopped.
	const resendFired = status !== 'stopped';

	// Usage Dashboard: persist the resolved outage (one row per outage, keyed on
	// outageId so a double-resolve upserts instead of double-counting). This is
	// the single funnel every resolution passes through - recovered, stopped,
	// and superseded-by-a-new-prompt alike - and it deliberately fires only when
	// the outage LEAVES 'active', so live countdowns are never recorded and a
	// quit mid-outage records nothing. Fire-and-forget: analytics must never
	// block or fail the resolution itself; optional-chained because unit tests
	// (and headless spawns) run this store without the preload bridge.
	const session = selectSessionById(record.sessionId)(useSessionStore.getState());
	void window.maestro?.stats
		?.recordResilience({
			id: record.outageId,
			sessionId: record.sessionId,
			agentType: session?.toolType ?? 'unknown',
			strategy: record.strategy,
			outcome: status === 'recovered' ? 'recovered' : 'stopped',
			startedAt: record.startedAt,
			resolvedAt,
			// `attempts` counts RESCHEDULES (0 while the first resend is pending), so
			// a fired resend (recovered or failed) is not in it - add it back. A
			// stopped outage's pending resend never fired, so it stays uncounted.
			retries: record.attempts + (resendFired ? 1 : 0),
		})
		.catch(() => {});
}

/**
 * Called from the process-exit listener. If the entry is still `'in-flight'` at
 * exit time, no retryable agent-error re-scheduled it, so the resent turn
 * completed (successfully, or with a non-retryable error the modal now owns) -
 * clear it. A rescheduled entry (status back to `'scheduled'`) is left alone.
 */
export function clearRetryIfSettled(sessionId: string, tabId: string): void {
	recoverInFlightRetry(sessionId, tabId, 'Resend settled; clearing retry');
}

/**
 * Called when an AI tab streams model output (a thinking/text chunk or a tool
 * call). If an auto-retry resend is `'in-flight'` on that tab, the provider has
 * accepted the turn, so the outage is over NOW - not when the process exits.
 *
 * Waiting for exit left a resend that was visibly working (thinking, running
 * tools) under a card still reading "Failing for 4m… / Next attempt: now…" for
 * the whole length of the turn. Only model output counts: error text can reach
 * the `data` stream, but never a thinking chunk or a tool call.
 *
 * A retryable failure later in the same turn starts a NEW outage (fresh card,
 * backoff from attempt 0): the service did recover, then failed again.
 */
export function noteRetryProgress(sessionId: string, tabId: string): void {
	recoverInFlightRetry(sessionId, tabId, 'Resend is producing output; outage recovered');
}

/**
 * Called from the agent-error listener when an error on this tab was NOT taken
 * over by auto-retry. If a resend was in flight, it just failed differently, so
 * end the outage as `failed`.
 *
 * Without this the exit listener that follows finds the entry still in-flight
 * and stamps the outage "recovered": a green "Connection recovered" card sat
 * directly above the error that proved it wasn't.
 */
export function failInFlightRetry(sessionId: string, tabId: string, message: string): void {
	const key = keyFor(sessionId, tabId);
	const entry = useRetryStore.getState().retries[key];
	if (entry?.status !== 'in-flight') return;
	logger.info('[retry] Resend failed with a non-retryable error; ending outage', undefined, {
		key,
		message,
	});
	resolveOutage(entry.outageId, 'failed', message);
	removeEntry(key);
}

function recoverInFlightRetry(sessionId: string, tabId: string, reason: string): void {
	const key = keyFor(sessionId, tabId);
	const entry = useRetryStore.getState().retries[key];
	if (entry?.status !== 'in-flight') return;
	logger.info(`[retry] ${reason}`, undefined, { key });
	resolveOutage(entry.outageId, 'recovered');
	removeEntry(key);
	clearTabAgentError(sessionId, tabId, entry.lastMessage);
	dropRecoveredFailureText(sessionId, tabId, entry.outageId);
}

/**
 * Take the provider's "you've hit your limit" bubble out of the transcript once
 * the outage it reported has recovered. The green card above it already says
 * the limit was hit and cleared; leaving the banner as the bottom-most message
 * reads as the quota still being gone.
 */
function dropRecoveredFailureText(sessionId: string, tabId: string, outageId: string): void {
	const outage = useRetryStore.getState().outages[outageId];
	if (outage?.status !== 'recovered' || outage.resolvedAt === undefined) return;
	const scope = {
		outageId,
		lastMessage: outage.lastMessage,
		resolvedAt: outage.resolvedAt,
	};
	updateSessionWith(sessionId, (s) => {
		let changed = false;
		const aiTabs = s.aiTabs.map((t) => {
			if (t.id !== tabId) return t;
			const logs = dropRecoveredOutageNotices(t.logs, scope);
			if (logs === t.logs) return t;
			changed = true;
			return { ...t, logs };
		});
		return changed ? { ...s, aiTabs } : s;
	});
}

/**
 * Drop the tab's `agentError` after a retry succeeds.
 *
 * The error listener deliberately KEEPS `tab.agentError` set while a retry is
 * counting down, so that pressing Stop still leaves the user with the original
 * failure to act on (see `cancelRetry`). Nothing cleared it on the way back out,
 * so a recovered outage left the red error banner and the tab's ERR badge on
 * screen indefinitely - directly contradicting the green "Connection recovered"
 * card sitting right below them.
 *
 * Only the retryable error is cleared: if the resend came back with a DIFFERENT
 * failure (a non-retryable one the modal now owns), that error is the current
 * truth and must survive.
 */
function clearTabAgentError(sessionId: string, tabId: string, retriedMessage: string): void {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const tab = session?.aiTabs?.find((t) => t.id === tabId);
	if (!tab?.agentError) return;

	// agent-error fires BEFORE process-exit, so if the resend failed with a
	// non-retryable error the tab already carries that NEW error by the time we
	// get here. Clearing it would swallow the failure the user still has to deal
	// with. A repeat of the same retryable error reschedules instead of settling,
	// so a mismatch here means a genuinely different failure - leave it alone.
	if (tab.agentError.message !== retriedMessage) return;

	updateSessionWith(sessionId, (s) => ({
		...s,
		// The blocking session-level error state belongs to the modal path; a
		// recovered outage never entered it, but clear it defensively so a stale
		// banner can't outlive the outage that raised it.
		...(s.state === 'error' ? { state: 'idle' as const, agentError: undefined } : {}),
		aiTabs: s.aiTabs.map((t) => (t.id === tabId ? { ...t, agentError: undefined } : t)),
	}));
}

/** Read the active retry for a session+tab (for the countdown UI). */
export function getRetryEntry(sessionId: string, tabId: string): RetryEntry | undefined {
	return useRetryStore.getState().retries[keyFor(sessionId, tabId)];
}

/** Read an outage record by id (for the transcript status card). */
export function getOutage(outageId: string): OutageRecord | undefined {
	return useRetryStore.getState().outages[outageId];
}

/** Whether a session has any active outage across its tabs (for filters/lights). */
export function sessionHasActiveOutage(sessionId: string): boolean {
	const { outages } = useRetryStore.getState();
	for (const id in outages) {
		const o = outages[id];
		if (o.sessionId === sessionId && o.status === 'active') return true;
	}
	return false;
}

/**
 * Collect the agent ids that currently have at least one active outage. Shared
 * by the reactive signature and the non-reactive event-time getter so the two
 * never diverge.
 */
function collectActiveOutageSessionIds(outages: Record<string, OutageRecord>): Set<string> {
	const ids = new Set<string>();
	for (const id in outages) {
		const o = outages[id];
		if (o.status === 'active') ids.add(o.sessionId);
	}
	return ids;
}

/**
 * Non-reactive: all agent ids with at least one active outage. For event-time
 * reads (e.g. keyboard cycling) that need the set outside React; the reactive
 * `useActiveOutageSessionSignature` covers render-time subscribers.
 */
export function getActiveOutageSessionIds(): Set<string> {
	return collectActiveOutageSessionIds(useRetryStore.getState().outages);
}

/** Reactive: whether a specific agent currently has an active outage (Left Bar light). */
export function useSessionHasActiveOutage(sessionId: string): boolean {
	return useRetryStore((s) => {
		for (const id in s.outages) {
			const o = s.outages[id];
			if (o.sessionId === sessionId && o.status === 'active') return true;
		}
		return false;
	});
}

/** Reactive: whether a specific tab currently has an active outage (tab light). */
export function useTabHasActiveOutage(sessionId: string, tabId: string): boolean {
	return useRetryStore((s) => {
		for (const id in s.outages) {
			const o = s.outages[id];
			if (o.sessionId === sessionId && o.tabId === tabId && o.status === 'active') return true;
		}
		return false;
	});
}

/**
 * Reactive: a stable, comma-joined signature of all agent ids that currently
 * have an active outage. Primitive return → referential stability, so the Left
 * Bar filter memo only recomputes when the set of stuck agents actually changes.
 */
export function useActiveOutageSessionSignature(): string {
	return useRetryStore((s) =>
		Array.from(collectActiveOutageSessionIds(s.outages)).sort().join(',')
	);
}

/**
 * Reactive: comma-joined signature of the TAB ids that currently have an active
 * outage within a given agent. Drives the tab-level unread filter (stuck tabs
 * surface alongside unread ones). Primitive return for referential stability.
 */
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
