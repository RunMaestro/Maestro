import { agentCommandScope } from '../utils/agentCommands';
import {
	projectTabProvider,
	resolveTabProvider,
	resolveTurnProvider,
} from '../utils/providerTabSessions';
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
 * A third recovery has no schedule at all: a turn refused because the
 * conversation no longer fits the model's context window is not waited out, it
 * is fixed. The provider session is compacted and the prompt resent, with a
 * small pill in the transcript as the only trace (see `scheduleContextCompaction`).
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

import { create } from 'zustand';

import {
	classifyRetryableError,
	availabilityDelayMs,
	tokenExhaustionDelayMs,
	tokenExhaustionResetAt,
	isLocalStartupFailure,
	type RetryStrategy,
	type ClassifiableError,
} from '../../shared/retryClassification';
import { resilienceEnabled } from '../../shared/agentConstants';
import { parseQuotaLimitDetail, type QuotaLimitDetail } from '../../shared/quotaLimitDetail';
import { generateId } from '../utils/ids';
import { captureQueuedTurnSettings } from '../utils/providerTabSessions';
import {
	agentRetryWallTabId,
	type QueueRetryHolds,
	type RetryHoldScope,
} from '../utils/queueHolds';
import {
	applyReplayDispatch,
	recoverQueuedItem,
	type ReplayBlockedReason,
} from '../utils/executionQueue';
import { settleTabThinkingState } from '../utils/tabHelpers';
import { getContextCompactCommand } from '../../shared/contextCompaction';
import {
	canCompactTabContext,
	compactTabContext,
	getTabContextCompactionBlocker,
	recordContextCompaction,
	settleContextCompaction,
	type ContextCompactionRef,
} from '../services/contextCompaction';
import { dropRecoveredOutageNotices } from '../utils/logEntries';
import { logger } from '../utils/logger';
import { useSessionStore, selectSessionById, updateAiTab, updateSessionWith } from './sessionStore';
import { notifyToast } from './notificationStore';
import { useAgentStore, type ProcessQueuedItemDeps } from './agentStore';
import type { AgentError, LogEntry, QueuedItem, ToolType } from '../types';
import { runningTurnMessageIndex, userTurnSpan } from '../../shared/maestro-lib/agents/rules';
import { registerBatchResumer, getBatchResumer } from '../services/batchResumer';
import { isSshTransportError } from './sshOutageStore';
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

/**
 * What drives an entry: one of the backoff strategies, or `context-compaction`,
 * which waits for nothing but the failed turn's own process to exit.
 */
export type RetryEntryStrategy = RetryStrategy | 'context-compaction';

/** The state a `context-compaction` entry carries. */
export interface ContextCompactionRecovery {
	/** The transcript pill, or null when the tab had nowhere to put one. */
	pill: ContextCompactionRef | null;
	/**
	 * The context-limit error being masked. It is shown nowhere while the
	 * recovery runs, and surfaced unchanged if the compaction cannot land.
	 */
	error: AgentError;
	/** True once the session is compacted, so a re-fired resend does not compact twice. */
	compacted: boolean;
}

export interface RetryEntry {
	provider?: ToolType;
	sessionId: string;
	tabId: string;
	/** `${sessionId}:${tabId}` */
	key: string;
	/**
	 * Links this active retry to its persistent `OutageRecord` (transcript card).
	 * A `context-compaction` entry has an id but writes no record under it: an
	 * outage card describes a wait, and that recovery has none.
	 */
	outageId: string;
	strategy: RetryEntryStrategy;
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
	/** Present on a `context-compaction` entry. */
	compaction?: ContextCompactionRecovery;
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
	provider?: ToolType;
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
	/**
	 * What failed, when it was not the provider: `connection` when the turn never reached the
	 * agent because its link was down (ssh could not reach the remote, or the hosted agent's
	 * Maestro host could not be reached). Same backoff as `availability`; the card names the link
	 * instead of "Service overloaded". `startup` when Claude Code never started the turn on the
	 * machine that ran it (`isLocalStartupFailure`): nothing reached the provider, so the card says
	 * so, and the retry holds only its own tab's queue (`queueRetryHolds`). Undefined for a
	 * provider outage.
	 */
	cause?: OutageCause;
	/**
	 * With `cause: 'connection'`: the link dropped after the turn had streamed part of its reply.
	 * The text above the card is that cut run, and the resend runs the message again from the
	 * start, so the card says so (`CUT_REPLY_TEXT`) instead of letting the two read as one reply.
	 */
	cutReply?: boolean;
	/**
	 * The kept message was not sent again because the hosted agent's host already had it: the turn
	 * a lost link cut was still running there, or had finished (`settleRetryOnHost()`). The card
	 * says so instead of "Sent after n retries".
	 */
	settledByHost?: boolean;
	/**
	 * Set with `settledByHost` when the kept message was not sent because the host no longer has
	 * what it named: its tab was closed there (`tab`), or the message is gone from that tab (a
	 * clear, `message`). Nothing was sent, and the message stays held in the queue to send again.
	 */
	notOnHost?: NotOnHost;
	/**
	 * Set with `settledByHost` when the kept message was not sent because its own turn ended on an
	 * error on the host that no retry takes (an auth failure, or Agent Resilience off): that error's
	 * text. Nothing was sent, and the message stays held in the queue to send again.
	 */
	hostError?: string;
	/**
	 * Set with `settledByHost` when the kept message was not sent because of a retry: the host's
	 * own Agent Resilience holds it and sends it itself (`host`), or its turn ended on a provider
	 * error there and this machine's retry of that error takes it from here (`here`, a new card,
	 * `scheduleRetryForError()`'s `freshOutage`).
	 */
	hostRetry?: 'host' | 'here';
}

/** See `OutageRecord.cause`. */
export type OutageCause = 'connection' | 'startup';

/** See `OutageRecord.notOnHost`. */
export type NotOnHost = 'tab' | 'message';

/**
 * Why a kept message is held for the user instead of sent: the host no longer has what it named
 * (`NotOnHost`), or its own turn ended there on an error no retry takes (`{ error }`).
 */
export type HeldOnHost = NotOnHost | { error: string };

/**
 * Why a kept message's retry ends on the host's word (`settleRetryOnHost()`): held for the user
 * (`HeldOnHost`), or the host's own retry sends it (`host-retries`).
 */
export type HostSettle = HeldOnHost | 'host-retries';

/** What the card and the toast say when a kept message was not sent: the host retries it itself. */
export const HOST_RETRIES_TEXT =
	'Its turn on the host ended on an error the host retries itself, so it was not sent again from here.';

/** What the card says when a kept message's turn ended on a provider error retried from here. */
export const HOST_TURN_ERRORED_TEXT =
	"Its turn on the host ended on an error; that error's own retry takes the message from here.";

/** What a settled-by-host outage card says (`OutageRecord.settledByHost`). */
export function hostSettledText(outage: OutageRecord): string {
	if (outage.hostRetry === 'host') return HOST_RETRIES_TEXT;
	if (outage.hostRetry === 'here') return HOST_TURN_ERRORED_TEXT;
	const held = heldOnHostOf(outage);
	return held ? notOnHostText(held) : HOST_HAD_MESSAGE_TEXT;
}

/** The reason an outage record holds its kept message for the user, if it does. */
export function heldOnHostOf(outage: OutageRecord): HeldOnHost | undefined {
	return outage.hostError !== undefined ? { error: outage.hostError } : outage.notOnHost;
}

/** What the card and the toast say when a kept message was not sent: the host had it. */
export const HOST_HAD_MESSAGE_TEXT = 'The host already had this message, so it was not sent again.';

/** What the card and the toast say when a kept message was not sent: the host lost what it named. */
export function notOnHostText(notOnHost: HeldOnHost): string {
	if (typeof notOnHost === 'object') {
		const error = notOnHost.error.trim();
		return `Its turn on the host ended on an error${error ? ` (${error})` : ''} that is not retried, so the message was not sent again. It is held in the queue for you to send again.`;
	}
	return notOnHost === 'tab'
		? 'Its tab is no longer on the host, so the message was not sent. It is held in the queue for you to send again.'
		: 'The message is no longer on the host (its tab was cleared), so it was not sent. It is held in the queue for you to send again.';
}

/** What a connection outage card says when the link cut a reply mid-stream (`OutageRecord.cutReply`). */
export const CUT_REPLY_TEXT =
	'The link dropped mid-reply: the text above is the cut run, and the message runs again from the start.';

/** `CUT_REPLY_TEXT` for a stopped outage: nothing runs again, so it promises no resend. */
export const CUT_REPLY_STOPPED_TEXT = 'The link dropped mid-reply: the text above is the cut run.';

/**
 * The cause an outage card names for `error`: the link (SSH or hosted host), Claude Code not
 * starting on the machine that ran the turn, or (undefined) the provider.
 */
export function outageCauseOf(error: AgentError): OutageCause | undefined {
	if (isSshTransportError(error)) return 'connection';
	return isLocalStartupFailure(error) ? 'startup' : undefined;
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
 * The whole `DispatchSnapshot` is stored, not a reconstruction of it.
 * `ProcessQueuedItemDeps` is plain data (command lists and a profile string) and
 * `QueuedItem` carries the text, images, and settings codified at send time - so
 * the replay puts the EXACT message back on the wire. Rebuilding it from the
 * transcript instead would drop attachments and slash-command expansion and
 * resend something the user never typed, against a provider they just signed
 * back into.
 */
const PERSISTED_SNAPSHOTS_KEY = 'authReplaySnapshots';

/**
 * How long a persisted snapshot stays replayable. Long enough to cover a login
 * that involves a browser, a password manager and a restart; short enough that
 * a prompt abandoned days ago is never silently resent.
 */
const PERSISTED_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

interface PersistedSnapshot extends DispatchSnapshot {
	savedAt: number;
}

/** Mirror of what is on disk, hydrated once on first use. */
let persistedSnapshots: Record<string, PersistedSnapshot> | null = null;

/** Clear the hydrated snapshot cache between unit tests. */
export function resetPersistedSnapshotsForTests(): void {
	persistedSnapshots = null;
}

/** Forget every prompt snapshot held in memory, as a reload does, between unit tests. */
export function resetDispatchSnapshotsForTests(): void {
	snapshots.clear();
}

async function loadPersistedSnapshots(): Promise<Record<string, PersistedSnapshot>> {
	if (persistedSnapshots) return persistedSnapshots;
	try {
		const raw = (await window.maestro.settings.get(PERSISTED_SNAPSHOTS_KEY)) as
			| Record<string, PersistedSnapshot>
			| undefined;
		const cutoff = Date.now() - PERSISTED_SNAPSHOT_TTL_MS;
		persistedSnapshots = Object.fromEntries(
			Object.entries(raw ?? {}).filter(([, v]) => (v?.savedAt ?? 0) > cutoff)
		);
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
	void window.maestro.settings.set(PERSISTED_SNAPSHOTS_KEY, next);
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
	writePersistedSnapshots({ ...store, [key]: { ...snapshot, savedAt: Date.now() } });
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

/**
 * The deps a dispatch needs right now, or null before `useQueueProcessing` has
 * registered them (app still mounting, or a test). For a service that runs a
 * queued item itself, outside the hook that normally owns the dispatch.
 */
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
 * fan it out a second time. `opts.keepMention` keeps it for a send whose mention has NOT run yet
 * (a hosted hand-off kept while its host was down: it is armed only once the host takes the turn).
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
 * Re-raises an agent error through the listener that owns error UI
 * (`useAgentErrorListener` registers its own handler). Null until registered.
 *
 * A context-limit error taken over by compaction is shown nowhere. When the
 * compaction cannot land, that error has to appear exactly as it would have -
 * same transcript entry, same blocking state, same modal - and the only code
 * that knows how is the listener that swallowed it. Handing the error back
 * avoids a second, drifting copy of that logic here.
 */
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
 * reported it on `processSessionId`. For a failure that happened before any process existed here:
 * a hosted agent's send its host could not take, or a hosted turn that ended on an error while
 * this machine was away. The same retry, transcript card and outage surfacing follow as for a
 * spawned turn; `retry` goes to the retry it schedules. False when no listener is registered.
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
function providerSignature(sessionId: string, tabId: string): string {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) return '';
	const tab = session.aiTabs.find((candidate) => candidate.id === tabId);
	const provider =
		snapshots.get(keyFor(sessionId, tabId))?.item.turnSettings?.provider ??
		resolveTurnProvider(tab, session);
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
function startProviderWatch(key: string, sessionId: string, tabId: string): void {
	stopProviderWatch(key);
	if (typeof useSessionStore.subscribe !== 'function') return;

	let baseline = providerSignature(sessionId, tabId);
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
		const current = providerSignature(sessionId, tabId);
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
 * How far a pending retry holds the execution queue (see `queueHolds.ts`). A
 * provider wall (overload, rate limit, spent quota) or a link that is down
 * holds the whole agent: every tab reaches the same provider, account and link.
 * A failure local to the tab (Claude Code did not start, a context compaction)
 * holds that tab alone.
 */
function retryHoldScope(entry: RetryEntry, state: RetryStoreState): RetryHoldScope {
	if (entry.strategy === 'context-compaction') return 'tab';
	return state.outages[entry.outageId]?.cause === 'startup' ? 'tab' : 'agent';
}

/**
 * Every pending retry of one agent, by tab, with how far each holds the queue.
 * What both queue drains hand `queueItemHold` (via `QueueHoldContext.retryHolds`).
 */
export function queueRetryHolds(
	sessionId: string,
	state: RetryStoreState = useRetryStore.getState()
): QueueRetryHolds {
	const holds = new Map<string, RetryHoldScope>();
	for (const entry of Object.values(state.retries)) {
		if (entry.sessionId === sessionId) holds.set(entry.tabId, retryHoldScope(entry, state));
	}
	return holds;
}

/**
 * The tab whose pending provider-wall retry holds this agent's whole queue, if
 * any. Subscribed, so a queued card naming why it waits follows the retry.
 */
export function useAgentRetryWallTabId(sessionId: string): string | undefined {
	return useRetryStore((s) => agentRetryWallTabId(queueRetryHolds(sessionId, s)));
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
 * The same question outside React. For a service deciding whether a queued item
 * is WAITING (it has not run) or HELD (it ran, failed, and a recovery parked it
 * at the head of its tab's queue until the resend). The two look alike in the
 * queue and are not alike: taking a held item out of the queue does not stop
 * its resend, which fires from the recovery's own snapshot.
 */
export function isHeldByRecovery(itemId: string | null | undefined): boolean {
	if (!itemId) return false;
	return Object.values(useRetryStore.getState().retries).some((e) => e.heldItemId === itemId);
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
 * Whether `error` on this agent would be taken over by an automatic retry (the error is retryable
 * and the agent's resilience toggle for it is on), without scheduling anything. A caller that keeps
 * a message only when the retry card will stand for it asks this first.
 */
export function wouldAutoRetry(sessionId: string, error: ClassifiableError): boolean {
	return resolveStrategy(sessionId, error) !== null;
}

/**
 * Whether `scheduleRetryForError()` would take `error` on this tab, given the prompt to resend:
 * a compaction of the tab's context, or an automatic retry. `opts.freshOutage` as it takes it.
 * Nothing is scheduled. A caller that raises an error only when a retry will stand for it (and
 * records the prompt only then) asks this first.
 */
export function wouldRecoverError(
	sessionId: string,
	tabId: string,
	error: AgentError,
	opts?: { freshOutage?: Partial<OutageRecord> }
): boolean {
	return (
		compactionWouldTake(sessionId, tabId, error, opts?.freshOutage ?? null) ||
		wouldAutoRetry(sessionId, error)
	);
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
	opts?: {
		batch?: boolean;
		/**
		 * The tab's retry still holds the message, but its outage is over and `error` is a new one:
		 * the old outage ends as recovered with this patch on its record (its card's words), and
		 * the new one starts at its first attempt, under its own card. One write of the retry map,
		 * so main never hears the tab's retry dropped in between (a dispatch callback parked on
		 * that retry keeps waiting for the resend).
		 */
		freshOutage?: Partial<OutageRecord>;
	}
): boolean {
	// An Auto Run task is not compacted: the batch owns that turn and its error. A retry this
	// error replaces (`freshOutage`: the lost link's, once the host is back) is no recovery of
	// this turn's context, so compaction is considered as if it were not there (R49).
	if (!opts?.batch && scheduleContextCompaction(sessionId, tabId, error, opts?.freshOutage ?? null))
		return true;

	const strategy = resolveStrategy(sessionId, error);
	if (!strategy) return false;
	return armRetry(sessionId, tabId, error, strategy, opts);
}

/**
 * Hold the failed turn and arm its retry under `strategy`: the shared body of
 * `scheduleRetryForError()` and `scheduleHarnessRulesRetry()`. `delayMs`
 * overrides the strategy's backoff (0 fires at once). Returns false when there
 * is nothing to resend (no prompt snapshot, no batch resumer).
 */
function armRetry(
	sessionId: string,
	tabId: string,
	error: AgentError,
	strategy: RetryStrategy,
	opts?: { batch?: boolean; freshOutage?: Partial<OutageRecord>; delayMs?: number }
): boolean {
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

	// A compaction entry still here means its resend came back with THIS error,
	// which is a new outage and not a continuation of one: it has no outage
	// record and no card, so counting from its attempt would schedule a retry
	// the transcript never shows.
	const prior = useRetryStore.getState().retries[key];
	if (prior && !prior.compaction && opts?.freshOutage) endReplacedOutage(prior, opts.freshOutage);
	const existing = prior?.compaction || opts?.freshOutage ? undefined : prior;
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
	const nextRetryAt =
		opts?.delayMs !== undefined
			? now + opts.delayMs
			: interruptedBySleep
				? now + SLEEP_INTERRUPTION_RETRY_DELAY_MS
				: strategy === 'availability'
					? now + availabilityDelayMs(attempt)
					: now + tokenExhaustionDelayMs(attempt, tokenExhaustionResetAt(error, now), now);

	clearTimer(key);
	const heldSnapshot = mode === 'resend' ? snapshots.get(key) : undefined;
	const ownerSession = selectSessionById(sessionId)(useSessionStore.getState());
	const ownerTab = ownerSession?.aiTabs.find((tab) => tab.id === tabId);
	const provider =
		heldSnapshot?.item.turnSettings?.provider ??
		(ownerSession ? resolveTurnProvider(ownerTab, ownerSession) : undefined);
	const entry: RetryEntry = {
		provider,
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
	startProviderWatch(key, sessionId, tabId);

	// Mirror the live state into the persistent outage record the card reads.
	useRetryStore.getState().patchOutage(outageId, {
		provider,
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
		cause: outageCauseOf(error),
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
 * A Claude TUI turn failed on a startup dialog and a newer harness rules pack
 * (src/shared/harness-rules/) has landed since it ran: retry it once, now,
 * through the same arming path as any Agent Resilience retry. A retry already
 * counting down (a `ready_timeout` on the availability backoff) fires early
 * instead; one already on the wire is left alone. The caller
 * (`services/harnessRulesRecovery.ts`) allows this once per pack serial per
 * tab, so a pack that does not fix the failure cannot loop.
 */
export function scheduleHarnessRulesRetry(
	sessionId: string,
	tabId: string,
	error: AgentError,
	opts?: { batch?: boolean }
): boolean {
	const existing = useRetryStore.getState().retries[keyFor(sessionId, tabId)];
	if (existing) {
		if (existing.status !== 'scheduled') return false;
		retryNow(sessionId, tabId);
		return true;
	}
	return armRetry(sessionId, tabId, error, 'availability', { batch: opts?.batch, delayMs: 0 });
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
 * countdown runs are re-read. A captured provider remains authoritative; only
 * legacy items without a provider capture follow the effective tab. Model and effort are refreshed
 * inside that provider's own slot.
 *
 * What the model router answered for the prompt is not one of those knobs. A
 * turn that went out on the Auto model and is resent on it keeps its answer:
 * the words are the same, so they are not routed twice. It is dropped by the
 * capture when the agent is on a named model now.
 *
 * A turn machine sleep cut off also gets {@link SLEEP_CONTINUATION_NOTE} as
 * agent-only context (see `withSleepContinuation`).
 */
function replayItem(entry: RetryEntry, item: QueuedItem): QueuedItem {
	const resumed = entry.continueAfterSleep ? withSleepContinuation(item) : item;
	const session = selectSessionById(entry.sessionId)(useSessionStore.getState());
	if (!session) return resumed;
	const tab = session.aiTabs?.find((t) => t.id === entry.tabId);
	const projected = projectTabProvider(
		session,
		tab,
		item.turnSettings?.provider ?? resolveTabProvider(tab, session)
	);
	return {
		...resumed,
		turnSettings: captureQueuedTurnSettings(
			projected.tab,
			projected.agent,
			item.turnSettings?.route
		),
	};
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
		const existing = queue.find((queued) => queued.id === item.id);
		const held = existing ?? recoverQueuedItem({ ...item, tabId });
		const snapshot = snapshots.get(keyFor(sessionId, tabId));
		if (snapshot?.item.id === item.id) snapshot.item = held;
		if (existing) return s;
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
 * Return its recovery incarnation so the replay snapshot cannot reset its
 * generation. The queue copy holds the slot until the snapshot is dispatched.
 */
function releaseHeldItemFromQueue(sessionId: string, itemId: string): QueuedItem | undefined {
	let held: QueuedItem | undefined;
	updateSessionWith(sessionId, (s) => {
		held = s.executionQueue?.find((queued) => queued.id === itemId);
		return {
			...s,
			executionQueue: (s.executionQueue ?? []).filter((queued) => queued.id !== itemId),
		};
	});
	return held;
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

/**
 * A resend `applyReplayDispatch` refused to start. Each refusal means the turn
 * is accounted for somewhere else, so the entry must not stay `'in-flight'`:
 *  - the tab is gone: say what was not sent, as when the dispatch finds no tab;
 *  - the tab is mid-turn: our own collision, so put the prompt back and try
 *    again shortly, without counting an attempt;
 *  - the user re-sent the same prompt: their queued copy replaces this one, and
 *    ending the outage releases the queue so it drains.
 */
function endBlockedResend(entry: RetryEntry, item: QueuedItem, reason: ReplayBlockedReason): void {
	if (reason === 'no-target-tab') {
		reportUndeliverableRetry(entry, item);
		return;
	}
	if (reason === 'target-tab-busy') {
		holdFailedItemInQueue(entry.sessionId, entry.tabId, item);
		rescheduleAfterFailedDispatch(entry.key, 'target tab is mid-turn');
		return;
	}
	logger.info('[retry] The same prompt is already queued; ending outage', undefined, {
		key: entry.key,
	});
	resolveOutage(entry.outageId, 'stopped');
	removeEntry(entry.key);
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
		if (entry.compaction && !entry.compaction.compacted) {
			const compacted = await compactBeforeResend(key, entry);
			if (!compacted) return;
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
		// the prompt exists in exactly one place at a time.
		const held = releaseHeldItemFromQueue(entry.sessionId, snapshot.item.id);
		if (held) snapshot.item = held;

		// Mark the tab running BEFORE the spawn, and before the await: a queue
		// drain that read this tab as free while the resend was in flight would
		// send behind it. `processQueuedItem` leaves the busy transition to its
		// callers, and the failed attempt's exit already idled the tab, so without
		// this the resend was a GHOST TURN - a live process under a green "Ready"
		// dot, no Thinking pill, and no Stop button reaching it, for as long as the
		// turn ran. Same transition the re-auth replay takes (`dispatchReplay`).
		const item = replayItem(entry, snapshot.item);
		// Cast so TS does not narrow to `undefined`: the updater runs synchronously
		// inside the store's `set`, which control-flow analysis cannot see.
		let blocked = undefined as ReplayBlockedReason | undefined;
		// A finished compaction left the tab busy on purpose (see
		// `compactBeforeResend`), and its process is gone: that busy is this turn's.
		const targetBusyIsOurs = !!useRetryStore.getState().retries[key]?.compaction?.compacted;
		updateSessionWith(entry.sessionId, (session) => {
			const result = applyReplayDispatch(session, item, undefined, { targetBusyIsOurs });
			blocked = result.blocked;
			return result.session;
		});
		if (blocked) {
			endBlockedResend(entry, snapshot.item, blocked);
			return;
		}

		// Stop (`stopRetriesForAgent`) removes this entry. It can land while the
		// resend loads the agent and system prompt, before any process exists to
		// interrupt, so the spawn checks for it last.
		const stopped = () => useRetryStore.getState().retries[key]?.outageId !== entry.outageId;
		const dispatched = await useAgentStore
			.getState()
			.processQueuedItem(entry.sessionId, item, { ...snapshot.deps, isCancelled: stopped });
		if (dispatched) return;
		if (!stopped()) {
			reportUndeliverableRetry(entry, snapshot.item);
		} else if (useRetryStore.getState().outages[entry.outageId]?.status === 'stopped') {
			// Stop found nothing to hold: the prompt left the queue when this resend
			// began. Park it the way Stop parks a queued one, paused and one click
			// from Force Send. Another resolution (a re-auth replay) is sending it.
			holdFailedItemInQueue(entry.sessionId, entry.tabId, { ...snapshot.item, paused: true });
		}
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

// ============================================================================
// Context compaction (a full context window is fixed, not waited out)
// ============================================================================

/**
 * How long a compaction waits for the failed turn's exit before checking for
 * itself. The exit normally arrives within moments of the error; this only
 * covers one that never does.
 */
const COMPACTION_EXIT_WAIT_MS = 30 * 1000;

/**
 * Take over a context-limit failure: compact the provider session, then resend
 * the prompt. Returns true when the recovery was scheduled, and the caller must
 * then show no error at all.
 *
 * Unlike the backoff strategies this is not gated on the per-agent resilience
 * toggles. Those decide whether Maestro waits out a provider; this waits for
 * nothing, and the alternative is an error whose only advice is to abandon the
 * conversation.
 *
 * The entry reuses the retry machinery for everything a recovery needs and an
 * outage already has: the failed turn parked at the head of its tab's queue, the
 * queue frozen behind it, no synopsis or completion toast for the turn that
 * died, and the resend tracked to its outcome.
 *
 * Nothing starts here. The compaction resumes the provider session, and the
 * process that just failed still has that session open until it exits, so the
 * work waits for `noteFailedTurnExited`.
 */
function scheduleContextCompaction(
	sessionId: string,
	tabId: string,
	error: AgentError,
	replacing: Partial<OutageRecord> | null
): boolean {
	if (error.type !== 'token_exhaustion') return false;

	const key = keyFor(sessionId, tabId);
	const prior = useRetryStore.getState().retries[key];
	const snapshot = snapshots.get(key);
	if (!snapshot) return false;
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const tab = session?.aiTabs.find((candidate) => candidate.id === tabId);
	const provider =
		snapshot.item.turnSettings?.provider ??
		(session ? resolveTurnProvider(tab, session) : undefined);
	if (!compactionWouldTake(sessionId, tabId, error, replacing, { logBlocker: true, provider }))
		return false;

	// The turn that failed WAS a compaction the user asked for.
	const sent = snapshot.item.type === 'command' ? snapshot.item.command : snapshot.item.text;
	if (sent?.trim() === getContextCompactCommand(provider)) return false;

	const now = Date.now();
	const entry: RetryEntry = {
		provider,
		sessionId,
		tabId,
		key,
		outageId: generateId(),
		strategy: 'context-compaction',
		mode: 'resend',
		status: 'scheduled',
		attempt: 0,
		startedAt: now,
		nextRetryAt: now,
		lastMessage: error.message,
		heldItemId: snapshot.item.id,
		compaction: { pill: recordContextCompaction(sessionId, tabId), error, compacted: false },
	};
	// The outage this replaces ends as recovered with its card's words, as a fresh outage's does.
	if (prior && replacing && !prior.compaction) endReplacedOutage(prior, replacing);
	useRetryStore.getState().setEntry(key, entry);
	holdFailedItemInQueue(sessionId, tabId, snapshot.item);

	logger.info('[retry] Context limit hit; compacting before resend', undefined, { key });
	armCompactionExitTimer(key);
	return true;
}

/**
 * Whether a compaction would take `error` on this tab (the prompt to resend aside): a context
 * limit, no other recovery of this turn under way, a provider with a qualified compaction, and a
 * tab that can compact. One recovery per failed turn: an entry already here is another outage's,
 * or this compaction's own resend refused again, and compacting a second time would loop on a
 * prompt that cannot fit. The exception is a retry this error replaces (`replacing`, the caller's
 * `freshOutage`): an outage that is over, never a compaction, so this turn has had no recovery of
 * its context yet (R49).
 */
function compactionWouldTake(
	sessionId: string,
	tabId: string,
	error: AgentError,
	replacing: Partial<OutageRecord> | null,
	{
		logBlocker = false,
		provider,
	}: {
		logBlocker?: boolean;
		/** The provider the failed turn ran on (its frozen settings); else the tab's own. */
		provider?: ToolType;
	} = {}
): boolean {
	if (error.type !== 'token_exhaustion') return false;
	const key = keyFor(sessionId, tabId);
	const prior = useRetryStore.getState().retries[key];
	if (prior && (prior.compaction || !replacing)) return false;
	// A provider whose recovery is an unqualified required feature (Grok) is
	// declined by name: no entry, no pill, no hidden turn, no resend. The original
	// error surfaces exactly as before, and nothing reads the decline as success.
	const blocker = getTabContextCompactionBlocker(sessionId, tabId);
	if (blocker) {
		if (logBlocker) {
			logger.warn(
				'[retry] Context limit hit; compaction is a required-feature blocker',
				undefined,
				{
					key,
					feature: blocker.feature,
					parityRows: blocker.parityRows,
				}
			);
		}
		return false;
	}
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const tab = session?.aiTabs.find((candidate) => candidate.id === tabId);
	const turnProvider = provider ?? (session ? resolveTurnProvider(tab, session) : undefined);
	return canCompactTabContext(sessionId, tabId, turnProvider);
}

/**
 * End the outage of a retry a new error replaces (`scheduleRetryForError()`'s `freshOutage`): its
 * record takes `patch` (its card's words) and is recovered, its provider watch stops, and its error
 * leaves the tab. The caller writes the new entry over it in one write of the retry map.
 */
function endReplacedOutage(prior: RetryEntry, patch: Partial<OutageRecord>): void {
	useRetryStore.getState().patchOutage(prior.outageId, patch);
	resolveOutage(prior.outageId, 'recovered');
	stopProviderWatch(prior.key);
	clearTabAgentError(prior.sessionId, prior.tabId, prior.lastMessage);
}

function armCompactionExitTimer(key: string): void {
	clearTimer(key);
	timers.set(
		key,
		setTimeout(() => {
			timers.delete(key);
			void fireCompactionAfterMissedExit(key);
		}, COMPACTION_EXIT_WAIT_MS)
	);
}

/** Whether this entry is a compaction still waiting for the failed turn to exit. */
function isWaitingToCompact(entry: RetryEntry | undefined): entry is RetryEntry {
	return !!entry?.compaction && !entry.compaction.compacted && entry.status === 'scheduled';
}

/**
 * Mark a connection outage's card as cutting a reply (`OutageRecord.cutReply`) when the turn
 * running in `logs` had streamed reply text before the link dropped. Called on every failure of
 * the outage, after that text is in the tab: a resend that streams and then fails cuts a reply too,
 * and the mark is only ever set (F-H6-3; CodeRabbit on #2204). The running turn's entries come from
 * `userTurnSpan()`, so a steer the agent will run after this turn never ends the scan early.
 */
export function noteOutageCutReply(outageId: string, logs: readonly LogEntry[] | undefined): void {
	const outage = useRetryStore.getState().outages[outageId];
	if (!outage || outage.cause !== 'connection' || !logs) return;
	const at = runningTurnMessageIndex(logs);
	const span = at < 0 ? null : userTurnSpan(logs, at);
	if (!span) return;
	const streamed = logs
		.slice(span.from, span.to)
		.some((entry) => entry.source === 'stdout' || entry.source === 'ai');
	if (streamed) useRetryStore.getState().patchOutage(outageId, { cutReply: true });
}

/**
 * Called from the process-exit listener once it has finished settling the tab.
 * If the turn that just exited is one a compaction is waiting on, start it.
 *
 * Tied to the exit rather than to a timer for two reasons. The compaction is a
 * second process on the same provider session, and the first must be gone. And
 * the exit listener reads an in-flight entry on exit as a resend that settled:
 * firing any earlier would have the failed turn's own exit clear the recovery.
 */
export function noteFailedTurnExited(sessionId: string, tabId: string): void {
	const key = keyFor(sessionId, tabId);
	if (!isWaitingToCompact(useRetryStore.getState().retries[key])) return;
	clearTimer(key);
	void fireRetry(key);
}

/**
 * The failed turn's exit never reached us. Start the compaction if its process
 * is in fact gone; keep waiting if it is still alive.
 */
async function fireCompactionAfterMissedExit(key: string): Promise<void> {
	const entry = useRetryStore.getState().retries[key];
	if (!isWaitingToCompact(entry)) return;

	const processSessionId = `${entry.sessionId}-ai-${entry.tabId}`;
	let stillRunning = true;
	try {
		const active = await window.maestro.process.getActiveProcesses();
		stillRunning = active.some((p) => p.sessionId === processSessionId);
	} catch (error) {
		logger.warn('[retry] Could not check for the failed turn; still waiting', undefined, error);
	}

	if (!isWaitingToCompact(useRetryStore.getState().retries[key])) return;
	if (stillRunning) {
		armCompactionExitTimer(key);
		return;
	}
	void fireRetry(key);
}

/**
 * Whether output arriving on this tab belongs to a turn that already failed on
 * the context limit and is about to be re-run.
 *
 * Claude prints its failure text ("Prompt is too long") on the result envelope
 * as ordinary output, after the error that started the recovery. Until that
 * turn's process exits it is the only writer on the tab, so anything it still
 * sends is that residue: rendered, it would put the masked failure straight
 * back into the transcript.
 */
export function isAwaitingContextCompaction(sessionId: string, tabId: string): boolean {
	return isWaitingToCompact(useRetryStore.getState().retries[keyFor(sessionId, tabId)]);
}

/** Reactive: whether a compaction pill is driven by a live recovery. */
export function useIsContextCompactionLive(entryId: string): boolean {
	return useRetryStore((s) =>
		Object.values(s.retries).some((e) => e.compaction?.pill?.entryId === entryId)
	);
}

/**
 * Compact the provider session ahead of a resend. Returns true when the resend
 * should go ahead.
 */
async function compactBeforeResend(key: string, entry: RetryEntry): Promise<boolean> {
	// The exit listener idled the tab when the failed turn's process went away.
	// From the user's side the turn is still running, so say so: without this the
	// tab reads idle for as long as the provider takes to summarize.
	const startedAt = Date.now();
	updateSessionWith(entry.sessionId, (s) => ({
		...s,
		state: 'busy' as const,
		busySource: 'ai' as const,
		thinkingStartTime: startedAt,
		aiTabs: s.aiTabs.map((tab) =>
			tab.id === entry.tabId
				? { ...tab, state: 'busy' as const, thinkingStartTime: startedAt }
				: tab
		),
	}));

	const result = await compactTabContext(entry.sessionId, entry.tabId, entry.provider);

	// Stop, or anything else that ended this recovery while the provider was
	// compacting, has already settled the pill and the tab.
	const current = useRetryStore.getState().retries[key];
	if (!current?.compaction || current.outageId !== entry.outageId) return false;

	if (!result.success) {
		abandonContextCompaction(key, result.error);
		return false;
	}

	if (current.compaction.pill) settleContextCompaction(current.compaction.pill, { status: 'done' });
	useRetryStore
		.getState()
		.setEntry(key, { ...current, compaction: { ...current.compaction, compacted: true } });
	return true;
}

/**
 * The compaction could not land, so the turn failed after all: show the error
 * this recovery was masking.
 */
function abandonContextCompaction(key: string, reason?: string): void {
	const entry = useRetryStore.getState().retries[key];
	if (!entry?.compaction) return;
	const { pill, error } = entry.compaction;
	logger.warn('[retry] Context compaction failed; surfacing the original error', undefined, {
		key,
		reason,
	});

	if (pill) settleContextCompaction(pill, { status: 'error', error: reason });
	// Nothing is running behind this entry, so its busy state is ours to clear.
	updateSessionWith(entry.sessionId, (s) => settleTabThinkingState(s, entry.tabId));
	// Not left parked for a later drain: the prompt does not fit, and resending
	// it into the same full context only fails the same way.
	if (entry.heldItemId) releaseHeldItemFromQueue(entry.sessionId, entry.heldItemId);

	// Surfaced while the entry still exists, on purpose: `scheduleContextCompaction`
	// declines while one does, so the error is shown rather than compacted again.
	agentErrorSurfacer?.(`${entry.sessionId}-ai-${entry.tabId}`, error);
	removeEntry(key);
}

/**
 * The user pressed Stop on this agent. End any compaction that has not finished,
 * quietly: Stop means stop, so the prompt is not resent and no error is raised.
 *
 * A recovery already past its compaction is an ordinary turn in flight, and the
 * interrupt that follows this call ends it like any other.
 *
 * `tabId` narrows it to one tab's recovery, for a caller that stopped a single
 * turn rather than the whole agent (see `cancelRecoveryForTab`).
 *
 * @returns How many compactions were ended, so a Stop can tell whether it had
 *   anything to stop.
 */
export function cancelContextCompaction(sessionId: string, tabId?: string): number {
	let ended = 0;
	for (const entry of Object.values(useRetryStore.getState().retries)) {
		if (entry.sessionId !== sessionId || !entry.compaction || entry.compaction.compacted) continue;
		// A caller that stopped ONE tab's turn leaves the agent's other tabs alone.
		if (tabId && entry.tabId !== tabId) continue;
		logger.info('[retry] Stop pressed; cancelling context compaction', undefined, {
			key: entry.key,
		});
		if (entry.compaction.pill) {
			settleContextCompaction(entry.compaction.pill, { status: 'canceled' });
		}
		if (entry.heldItemId) releaseHeldItemFromQueue(sessionId, entry.heldItemId);
		removeEntry(entry.key);
		ended++;
	}
	return ended;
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
 * The link came back (an SSH remote reachable again, a hosted agent's host connected again): every
 * retry waiting out a connection outage (`OutageRecord.cause`) on one of `sessionIds` fires now,
 * not at the end of its backoff, as Try Now would. A provider outage keeps its countdown, and only
 * a `'scheduled'` entry fires (`retryNow()`). `except` keeps a tab's retry on its countdown (a
 * hosted tab whose cut turn the host has yet to settle fires from that decision). Returns how many
 * fired.
 */
export function retryConnectionOutagesNow(
	sessionIds: ReadonlySet<string>,
	except?: (sessionId: string, tabId: string) => boolean
): number {
	if (sessionIds.size === 0) return 0;
	const { retries, outages } = useRetryStore.getState();
	let fired = 0;
	for (const entry of Object.values(retries)) {
		if (!sessionIds.has(entry.sessionId) || entry.status !== 'scheduled') continue;
		if (outages[entry.outageId]?.cause !== 'connection') continue;
		if (except?.(entry.sessionId, entry.tabId)) continue;
		retryNow(entry.sessionId, entry.tabId);
		fired += 1;
	}
	if (fired > 0) logger.info('[retry] Link is back; retrying now', undefined, { fired });
	return fired;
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
		dispatchReplay(sessionId, { ...persisted.item, tabId }, persisted.deps, key, reason);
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
 * End whatever automatic recovery ONE tab has pending, because the turn it would
 * resend was withdrawn by the user (Quick Chat's Stop). A context compaction
 * that has not finished is cancelled quietly, as Stop does for the whole agent;
 * anything else is an outage retry, cancelled the way its card's button does.
 *
 * Without this a withdrawn turn comes back: the recovery resends from its own
 * snapshot, whatever happened to the queue item it parked.
 */
export function cancelRecoveryForTab(sessionId: string, tabId: string): void {
	const entry = useRetryStore.getState().retries[keyFor(sessionId, tabId)];
	if (!entry) return;
	if (entry.compaction && !entry.compaction.compacted) {
		cancelContextCompaction(sessionId, tabId);
	} else {
		cancelRetry(sessionId, tabId);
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
	//
	// Except for a lost link (R62): nothing in the agent is the user's to fix, the outage dialog
	// says what is down, and a message sent next is kept under its own retry card, as one sent
	// during the outage is. The agent reads Ready, as a local one does and a hosted one does; the
	// tab's copy of the link error goes with the retry it stood for.
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const failedTabError = session?.aiTabs?.find((t) => t.id === tabId)?.agentError;
	const linkLost = useRetryStore.getState().outages[entry.outageId]?.cause === 'connection';
	if (failedTabError && linkLost) {
		updateSessionWith(sessionId, (s) => ({
			...s,
			aiTabs: s.aiTabs.map((t) => (t.id === tabId ? { ...t, agentError: undefined } : t)),
		}));
	} else if (failedTabError) {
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
 * The agent's Stop button was pressed: end every outage it has open.
 *
 * Stop is agent-level and meant to leave nothing running, but a pending retry
 * is work the agent WILL do - a countdown resent the stopped prompt half a
 * minute later, which read as Stop not working. Unlike `cancelRetry` (the
 * card's own Stop), this raises no error state: the user stopped the agent,
 * not the outage's recovery, and there is nothing left for them to act on.
 *
 * A failed prompt the outage parked at the head of the queue is HELD rather
 * than released, so Stop's own queue drain does not send it straight back out;
 * it stays visible and one click from Force Send. An in-flight resend is a
 * live process, which Stop is signalling separately.
 *
 * `tabId` narrows it to one tab's outage, for a Stop aimed at a single turn
 * (`maestro-cli interrupt --tab`): the agent's other tabs keep their retries.
 *
 * @returns How many outages were ended, so a Stop can tell whether it had
 *   anything to stop.
 */
export function stopRetriesForAgent(sessionId: string, tabId?: string): number {
	const entries = Object.values(useRetryStore.getState().retries).filter(
		(entry) => entry.sessionId === sessionId && (!tabId || entry.tabId === tabId)
	);
	if (entries.length === 0) return 0;

	const heldIds = new Set(entries.map((entry) => entry.heldItemId).filter(Boolean));
	updateSessionWith(sessionId, (s) =>
		s.executionQueue?.some((item) => heldIds.has(item.id))
			? {
					...s,
					executionQueue: s.executionQueue.map((item) =>
						heldIds.has(item.id) ? { ...item, paused: true } : item
					),
				}
			: s
	);

	for (const entry of entries) {
		logger.info('[retry] Stop ended the auto-retry', undefined, { key: entry.key });
		resolveOutage(entry.outageId, 'stopped');
		removeEntry(entry.key);
	}
	return entries.length;
}

/**
 * Stamp an outage record as resolved so its transcript card freezes into a final
 * "recovered" / "stopped" summary. No-op if the record is already gone.
 */
/** Stamp `retryStopped` on the transcript entry that anchors the card of `outageId`, if any. */
function markRetryCardStopped(sessionId: string, tabId: string, outageId: string): void {
	const tab = selectSessionById(sessionId)(useSessionStore.getState())?.aiTabs.find(
		(candidate) => candidate.id === tabId
	);
	if (!tab?.logs.some((entry) => entry.retryOutageId === outageId && !entry.retryStopped)) return;
	updateAiTab(sessionId, tabId, (current) => ({
		...current,
		logs: current.logs.map((entry) =>
			entry.retryOutageId === outageId ? { ...entry, retryStopped: true } : entry
		),
	}));
}

function resolveOutage(
	outageId: string,
	status: Exclude<OutageStatus, 'active'>,
	failureMessage?: string
): void {
	const record = useRetryStore.getState().outages[outageId];
	if (!record || record.status !== 'active') return;
	const resolvedAt = Date.now();
	useRetryStore.getState().patchOutage(outageId, { status, resolvedAt, failureMessage });
	// Stopped: the card's own entry says so, so a client reading this tab from another machine
	// knows the retry no longer holds the message (`hostRetriesTurn()`, R45).
	if (status === 'stopped') markRetryCardStopped(record.sessionId, record.tabId, outageId);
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
			agentType:
				record.provider ??
				(session
					? resolveTurnProvider(
							session.aiTabs.find((tab) => tab.id === record.tabId),
							session
						)
					: 'unknown'),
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
 * End this tab's outage because the message it keeps is not owed any more: a hosted agent's host
 * already had it (the turn a lost link cut was still running there, or had finished). Nothing is
 * sent again: the held copy leaves the queue, the retry ends as recovered with the card saying the
 * host had it (`OutageRecord.settledByHost`), and the tab's retryable error clears. Works whether
 * the retry is still counting down or its resend is waiting for this answer. Answers whether there
 * was an outage to end.
 *
 * With `notOnHost` the host no longer has the tab or the message the kept copy named, or the
 * copy's own turn ended there on an error no retry takes: nothing is sent either, but the copy is
 * NOT released. The caller parks it held, so the user can send it again, and the card says what
 * happened (`OutageRecord.notOnHost`, `OutageRecord.hostError`).
 */
export function settleRetryOnHost(
	sessionId: string,
	tabId: string,
	notOnHost?: HostSettle
): boolean {
	const key = keyFor(sessionId, tabId);
	const entry = useRetryStore.getState().retries[key];
	if (!entry) return false;
	logger.info('[retry] The host already had the kept message; not sending it again', undefined, {
		key,
		notOnHost,
	});
	// Released when the host holds it (it had it, or its own retry sends it); kept for the caller
	// to park when the user sends it again, or for the retry of its error here.
	if (entry.heldItemId && (!notOnHost || notOnHost === 'host-retries')) {
		releaseHeldItemFromQueue(sessionId, entry.heldItemId);
	}
	useRetryStore.getState().patchOutage(entry.outageId, {
		settledByHost: true,
		...(typeof notOnHost === 'object'
			? { hostError: notOnHost.error }
			: notOnHost === 'host-retries'
				? { hostRetry: 'host' as const }
				: notOnHost
					? { notOnHost }
					: {}),
	});
	resolveOutage(entry.outageId, 'recovered');
	removeEntry(key);
	clearTabAgentError(sessionId, tabId, entry.lastMessage);
	return true;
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
	return useRetryStore((s) => {
		const ids: string[] = [];
		for (const id in s.outages) {
			const o = s.outages[id];
			if (o.sessionId === sessionId && o.status === 'active') ids.push(o.tabId);
		}
		return ids.sort().join(',');
	});
}
