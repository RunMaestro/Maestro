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
 *   - availability  → exponential backoff 30s→30m, then every 30m. A turn that
 *     collided with another turn in its session starts at 2s instead.
 *   - token-exhaustion → wait until the parsed reset time, else 1h, then hourly.
 *
 * A third recovery has no schedule at all: a turn refused because the
 * conversation no longer fits the model's context window is not waited out, it
 * is fixed. The provider session is compacted and the prompt resent, with a
 * small pill in the transcript as the only trace (see `scheduleContextCompaction`).
 *
 * A fourth works the same way: a message the model refused, with automatic refusal
 * side-stepping on, is taken out of the conversation with its refusal and sent
 * again on the Refusal model (see `scheduleRefusalSideStep`).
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
	isLocalStartupFailure,
	isSessionCollision,
	nextRetryAt as computeNextRetryAt,
	retryStrategyFor,
	type RetryHoldScope,
	type RetryStrategy,
	type ClassifiableError,
} from '../../shared/retryClassification';
import { parseQuotaLimitDetail, type QuotaLimitDetail } from '../../shared/quotaLimitDetail';
import { generateId } from '../utils/ids';
import { captureQueuedTurnSettings } from '../utils/providerTabSessions';
import { agentRetryWallTabId, type QueueRetryHolds } from '../utils/queueHolds';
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
import {
	decideRefusalSideStep,
	noteRefusalStands,
	removeRefusedExchange,
	restoreRefusedMessage,
	type RefusalSideStep,
} from '../services/refusalSideStep';
import { redactForModel } from '../../shared/relevantContext';
import { REFUSAL_LOG_CONTEXT, type ModelRefusal } from '../../shared/modelRefusal';
import type { RefusalOutcome } from '../../shared/stats-types';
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
import { noteBlockedTabDispatched } from './authOutageStore';
import { notifyToast } from './notificationStore';
import { useAgentStore, type ProcessQueuedItemDeps } from './agentStore';
import type { AgentError, LogEntry, QueuedItem, Session, ToolType } from '../types';
import { failedHostedTurnItem } from '../services/hostedLinkLoss';
import { hostedTargetOf } from '../services/hostedTurns';
import { runningTurnMessageIndex, userTurnSpan } from '../../shared/maestro-lib/agents/rules';
import { registerBatchResumer, getBatchResumer } from '../services/batchResumer';
import { isSshTransportError } from './sshOutageStore';
import { isArchivedConversation } from '../utils/studioThreads';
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
 * What drives an entry: one of the backoff strategies, or a repair
 * (`context-compaction`, `refusal-side-step`), which waits for nothing but the
 * failed turn's own process to exit.
 */
export type RetryEntryStrategy = RetryStrategy | 'context-compaction' | 'refusal-side-step';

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

/** The state a `refusal-side-step` entry carries. */
export interface RefusalRecovery {
	step: RefusalSideStep;
	/** True once the refused exchange is out and the message is back in the tab. */
	removed: boolean;
	/** The error the refused turn also ended on, masked while the recovery runs. */
	error?: AgentError;
}

export interface RetryEntry {
	provider?: ToolType;
	sessionId: string;
	tabId: string;
	/** `${sessionId}:${tabId}` */
	key: string;
	/**
	 * Links this active retry to its persistent `OutageRecord` (transcript card).
	 * A repair entry (`compaction`, `refusal`) has an id but writes no record
	 * under it: an outage card describes a wait, and a repair has none.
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
	/** Present on a `refusal-side-step` entry. */
	refusal?: RefusalRecovery;
	/**
	 * The turn was cut off by machine sleep (`AgentError.interruption`), so the
	 * provider session already holds part of its work. Every resend of this
	 * outage carries {@link SLEEP_CONTINUATION_NOTE} so the agent picks up where
	 * it stopped instead of redoing it.
	 */
	continueAfterSleep?: boolean;
}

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
	/**
	 * Epoch ms the wait for {@link nextRetryAt} began, so the card's countdown
	 * bar shows the share of THIS wait left, even when the card mounts partway
	 * through it. Absent on records written before it existed.
	 */
	retryArmedAt?: number;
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
	 * so, and the retry holds only its own tab's queue (`queueRetryHolds`). `collision` when another
	 * turn was writing the same provider session (`isSessionCollision`): it holds only its own tab
	 * too, and the first resend goes within seconds. Undefined for a provider outage.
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
export type OutageCause = 'connection' | 'startup' | 'collision';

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
 * starting on the machine that ran the turn, another turn in the same session, or (undefined) the
 * provider.
 */
export function outageCauseOf(error: AgentError): OutageCause | undefined {
	if (isSshTransportError(error)) return 'connection';
	if (isSessionCollision(error)) return 'collision';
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
	snapshots.clear();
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

/** Re-exported for App and tests that register batch resumers through this module. */
export { registerBatchResumer };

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

function keyFor(sessionId: string, tabId: string): string {
	return `${sessionId}:${tabId}`;
}

function getRetry(key: string): RetryEntry | undefined {
	return useRetryStore.getState().retries[key];
}

function setRetry(key: string, entry: RetryEntry | null): void {
	useRetryStore.getState().setEntry(key, entry);
}

function getOutageRecord(outageId: string): OutageRecord | undefined {
	return useRetryStore.getState().outages[outageId];
}

function patchOutageRecord(outageId: string, patch: Partial<OutageRecord> | null): void {
	useRetryStore.getState().patchOutage(outageId, patch);
}

function getItemPromptText(item: QueuedItem): string | undefined {
	return item.type === 'command' ? item.command : item.text;
}

function settleTab(sessionId: string, tabId: string): void {
	updateSessionWith(sessionId, (s) => settleTabThinkingState(s, tabId));
}

function clearTimer(key: string): void {
	const timer = timers.get(key);
	if (timer) {
		clearTimeout(timer);
		timers.delete(key);
	}
}

function scheduleTimer(
	key: string,
	delayMs: number,
	onFire: () => void = () => void fireRetry(key)
): void {
	clearTimer(key);
	timers.set(
		key,
		setTimeout(() => {
			timers.delete(key);
			onFire();
		}, delayMs)
	);
}

/**
 * Recorded refusals being asked again, by retry key, until it is known what came
 * of that. Apart from the entry: an outage during the re-ask replaces the entry,
 * and the refusal is still the same one.
 */
const refusalsAskedAgain = new Map<string, string>();

function recordRefusalOutcome(eventId: string | undefined, outcome: RefusalOutcome): void {
	if (!eventId) return;
	window.maestro.stats
		.setRefusalOutcome(eventId, outcome)
		.catch((error) => logger.warn('Outcome not counted', REFUSAL_LOG_CONTEXT, error));
}

function settleAskedAgain(key: string, outcome: RefusalOutcome): void {
	recordRefusalOutcome(refusalsAskedAgain.get(key), outcome);
	refusalsAskedAgain.delete(key);
}

function removeEntry(key: string): void {
	refusalsAskedAgain.delete(key);
	clearTimer(key);
	stopProviderWatch(key);
	setRetry(key, null);
}

function finishRetryEntry(
	entry: RetryEntry,
	status: Exclude<OutageStatus, 'active'>,
	failureMessage?: string
): void {
	resolveOutage(entry.outageId, status, failureMessage);
	// A stop settles nothing: the refusal stands as it was recorded.
	if (status === 'recovered') settleAskedAgain(entry.key, 'side-stepped');
	if (status === 'failed') settleAskedAgain(entry.key, 'side-step-failed');
	removeEntry(entry.key);
}

// ============================================================================
// "I changed the provider - just go"
// ============================================================================

const providerWatchers = new Map<string, () => void>();

/** Configuration signature deciding which provider/model/effort answers the next turn. */
function providerSignature(sessionId: string, tabId: string): string {
	const session = getSessionById(sessionId);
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
 * Watch for provider/model/effort changes while a retry is `'scheduled'` and fire
 * immediately when the user re-points the agent. Self-terminates once the entry ends.
 */
function startProviderWatch(key: string, sessionId: string, tabId: string): void {
	stopProviderWatch(key);
	if (typeof useSessionStore.subscribe !== 'function') return;

	let baseline = providerSignature(sessionId, tabId);
	const unsubscribe = useSessionStore.subscribe(() => {
		const entry = getRetry(key);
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
 * Snapshot the prompt being dispatched so it can be replayed later. A fresh dispatch
 * while a retry is `'scheduled'` supersedes it; our own `'in-flight'` resend is left alone.
 */
export function noteDispatch(
	sessionId: string,
	item: QueuedItem,
	deps: ProcessQueuedItemDeps
): void {
	const key = keyFor(sessionId, item.tabId);
	snapshots.set(key, { item, deps });
	noteBlockedTabDispatched(sessionId, item.tabId);

	const active = getRetry(key);
	if (active && active.status === 'scheduled') {
		logger.info('[retry] New dispatch supersedes pending retry', undefined, { key });
		// Resolve the outage before dropping the entry so the transcript card freezes cleanly.
		finishRetryEntry(active, 'stopped');
	}
}

/**
 * Whether this tab is held by an unfinished outage (either `'scheduled'` or `'in-flight'`).
 * `'in-flight'` counts so a throwing resend never lets the queue drain ahead of the retry.
 */
export function hasPendingRetry(sessionId: string, tabId: string): boolean {
	return !!getRetry(keyFor(sessionId, tabId));
}

/**
 * How far a pending retry holds the execution queue: provider walls and link outages
 * hold the whole agent; startup failures, session collisions, and turn repairs hold only
 * that tab.
 */
function retryHoldScope(entry: RetryEntry, state: RetryStoreState): RetryHoldScope {
	if (entry.compaction || entry.refusal) return 'tab';
	const cause = state.outages[entry.outageId]?.cause;
	return cause === 'startup' || cause === 'collision' ? 'tab' : 'agent';
}

/** Every pending retry of one agent, by tab, with how far each holds the queue. */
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

/** The tab whose pending provider-wall retry holds this agent's whole queue, if any. */
export function useAgentRetryWallTabId(sessionId: string): string | undefined {
	return useRetryStore((s) => agentRetryWallTabId(queueRetryHolds(sessionId, s)));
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

/**
 * Whether the given agent+error should be auto-retried, honoring the per-agent
 * resilience toggles. Returns the strategy, or null to fall back to the modal.
 */
function resolveStrategy(sessionId: string, error: ClassifiableError): RetryStrategy | null {
	const session = getSessionById(sessionId);
	return session ? retryStrategyFor(error, session) : null;
}

/** Whether `error` on this agent would be taken over by an automatic retry, without scheduling. */
export function wouldAutoRetry(sessionId: string, error: ClassifiableError): boolean {
	return resolveStrategy(sessionId, error) !== null;
}

/** Whether `scheduleRetryForError()` would take `error` on this tab (compaction or auto-retry). */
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
 * retry was scheduled (suppressing the error modal), or `false` to fall back.
 */
export function scheduleRetryForError(
	sessionId: string,
	tabId: string,
	error: AgentError,
	opts?: {
		batch?: boolean;
		/**
		 * Replaces the tab's existing retry: ends the prior outage as recovered with this patch
		 * and starts a fresh outage at attempt 0 in a single write of the retry map.
		 */
		freshOutage?: Partial<OutageRecord>;
	}
): boolean {
	if (!opts?.batch && scheduleContextCompaction(sessionId, tabId, error, opts?.freshOutage ?? null))
		return true;

	const strategy = resolveStrategy(sessionId, error);
	if (!strategy) return false;
	return armRetry(sessionId, tabId, error, strategy, opts);
}

/**
 * Hold the failed turn and arm its retry under `strategy`: shared by
 * `scheduleRetryForError()` and `scheduleHarnessRulesRetry()`.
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
		logger.warn('[retry] No prompt snapshot to resend; falling back to modal', undefined, { key });
		return false;
	}
	if (mode === 'batch-resume' && !getBatchResumer()) {
		logger.warn('[retry] No batch resumer registered; falling back', undefined, { key });
		return false;
	}

	// A repair entry has no outage record, so a subsequent error starts a new outage.
	const prior = getRetry(key);
	const priorRepair = !!(prior?.compaction || prior?.refusal);
	if (prior && !priorRepair && opts?.freshOutage) endReplacedOutage(prior, opts.freshOutage);
	const existing = priorRepair || opts?.freshOutage ? undefined : prior;
	const attempt = existing ? existing.attempt + 1 : 0;

	const now = Date.now();
	const outageId = existing?.outageId ?? generateId();
	const startedAt = existing?.startedAt ?? now;
	const continueAfterSleep = existing?.continueAfterSleep || error.interruption === 'system-sleep';
	const nextRetryAt =
		opts?.delayMs !== undefined
			? now + opts.delayMs
			: computeNextRetryAt(strategy, error, attempt, now);

	clearTimer(key);
	const heldSnapshot = mode === 'resend' ? snapshots.get(key) : undefined;
	const ownerSession = getSessionById(sessionId);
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
	setRetry(key, entry);

	if (heldSnapshot) holdFailedItemInQueue(sessionId, tabId, heldSnapshot.item);
	startProviderWatch(key, sessionId, tabId);

	patchOutageRecord(outageId, {
		provider,
		outageId,
		sessionId,
		tabId,
		strategy,
		startedAt,
		attempts: attempt,
		nextRetryAt,
		retryArmedAt: now,
		status: 'active',
		resolvedAt: undefined,
		lastMessage: error.message,
		// Re-read on every reschedule in case the outage crosses from 5h into weekly quota.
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
	scheduleTimer(key, delay);
	return true;
}

/**
 * Retry a Claude TUI startup-dialog failure immediately after a newer harness rules pack lands.
 * Fires an existing `'scheduled'` retry early; ignores an `'in-flight'` resend.
 */
export function scheduleHarnessRulesRetry(
	sessionId: string,
	tabId: string,
	error: AgentError,
	opts?: { batch?: boolean }
): boolean {
	const existing = getRetry(keyFor(sessionId, tabId));
	if (existing) {
		if (existing.status !== 'scheduled') return false;
		retryNow(sessionId, tabId);
		return true;
	}
	return armRetry(sessionId, tabId, error, 'availability', { batch: opts?.batch, delayMs: 0 });
}

/**
 * Re-codify the snapshotted item against the agent's current model and effort
 * (so mid-outage config changes take effect on resend), and attach the sleep
 * continuation note when the turn was cut off by machine sleep. A captured
 * provider remains authoritative; only legacy items without a provider capture
 * follow the effective tab. Model and effort are refreshed inside that
 * provider's own slot.
 *
 * What the model router answered for the prompt is not one of those knobs. A
 * turn that went out on the Auto model and is resent on it keeps its answer:
 * the words are the same, so they are not routed twice. It is dropped by the
 * capture when the agent is on a named model now.
 *
 * A message asked again after a refusal is the exception: it runs on the Refusal
 * model, and an outage on that model resends it there, not on the agent's own.
 */
function replayItem(entry: RetryEntry, item: QueuedItem): QueuedItem {
	if (entry.refusal) {
		const { settings, excerpt } = entry.refusal.step;
		return {
			...item,
			refusalReask: true,
			turnSettings: settings,
			...(excerpt !== undefined
				? {
						detachedSession: true,
						// The item may bring agent-only text of its own, which has not been cleaned.
						agentContext: [excerpt, item.agentContext && redactForModel(item.agentContext).text]
							.filter(Boolean)
							.join('\n\n'),
					}
				: {}),
		};
	}
	const resumed = entry.continueAfterSleep ? withSleepContinuation(item) : item;
	const session = getSessionById(entry.sessionId);
	if (!session || item.refusalReask) return resumed;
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
 * Prefix a resent message with the continuation note ahead of any existing `agentContext`.
 * Only applies to `'message'` items (slash commands re-expand on resend).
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

/** Park the failed turn at the head of its tab's queue so ordering survives holds and restarts. */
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

/** Whether the item waits in the agent's queue. */
function isItemQueued(sessionId: string, itemId: string): boolean {
	return !!getSessionById(sessionId)?.executionQueue?.some((queued) => queued.id === itemId);
}

/** Remove the held turn from the queue at dispatch time and return its recovery incarnation. */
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

/** Short wait before re-trying a local resend collision without burning backoff attempts. */
const DISPATCH_FAILURE_RETRY_DELAY_MS = 10 * 1000;

/** Put an undispatched resend back on a short timer without incrementing `attempt`. */
function rescheduleAfterFailedDispatch(key: string, reason: string): void {
	const entry = getRetry(key);
	if (!entry) return;

	const retryArmedAt = Date.now();
	const nextRetryAt = retryArmedAt + DISPATCH_FAILURE_RETRY_DELAY_MS;
	logger.warn('[retry] Resend could not be dispatched; rescheduling', undefined, {
		key,
		reason,
		delayMs: DISPATCH_FAILURE_RETRY_DELAY_MS,
	});

	setRetry(key, { ...entry, status: 'scheduled', nextRetryAt });
	patchOutageRecord(entry.outageId, { nextRetryAt, retryArmedAt });
	scheduleTimer(key, DISPATCH_FAILURE_RETRY_DELAY_MS);
}

/** End an outage whose target tab disappeared and toast the unsent prompt text. */
function reportUndeliverableRetry(entry: RetryEntry, item: QueuedItem): void {
	logger.warn('[retry] Resend dispatched nothing; ending outage', undefined, {
		key: entry.key,
		tabId: entry.tabId,
	});

	settleTab(entry.sessionId, entry.tabId);
	finishRetryEntry(entry, 'stopped');

	const text = getItemPromptText(item);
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

/** Handle a resend refused by `applyReplayDispatch` so the entry never stays `'in-flight'`. */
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
	finishRetryEntry(entry, 'stopped');
}

/** Fire a scheduled retry now: mark in-flight and re-run the failed work. */
async function fireRetry(key: string): Promise<void> {
	const entry = getRetry(key);
	if (!entry) {
		removeEntry(key);
		return;
	}
	const liveSession = getSessionById(entry.sessionId);
	if (isArchivedConversation(liveSession)) {
		finishRetryEntry(entry, 'stopped');
		return;
	}

	// Wait for an in-flight provider account switch to finish copying transcripts.
	if (isAccountSwitchInFlight(entry.sessionId)) {
		scheduleTimer(key, ACCOUNT_SWITCH_HOLD_MS);
		return;
	}

	// Flip to in-flight BEFORE dispatching so noteDispatch leaves our resend alone
	// and the exit listener can distinguish a settled resend from a rescheduled one.
	setRetry(key, { ...entry, status: 'in-flight' });

	logger.info('[retry] Re-running failed work', undefined, {
		key,
		mode: entry.mode,
		strategy: entry.strategy,
		attempt: entry.attempt,
	});

	try {
		if (entry.mode === 'batch-resume') {
			const resumer = getBatchResumer();
			if (resumer) resumer(entry.sessionId);
			else removeEntry(key);
			return;
		}
		if (needsRepair(entry)) {
			const repaired = entry.refusal
				? await removeRefusalBeforeReask(key, entry, entry.refusal.step)
				: await compactBeforeResend(key, entry);
			if (!repaired) return;
		}
		const snapshot = snapshots.get(key);
		if (!snapshot) {
			removeEntry(key);
			return;
		}
		const held = releaseHeldItemFromQueue(entry.sessionId, snapshot.item.id);
		if (held) snapshot.item = held;

		// Mark the tab busy before spawn so no queue drain overtakes the resend and no ghost turn occurs.
		const item = replayItem(entry, snapshot.item);
		let blocked = undefined as ReplayBlockedReason | undefined;
		const repaired = getRetry(key);
		const targetBusyIsOurs = !!(repaired?.compaction?.compacted || repaired?.refusal?.removed);
		updateSessionWith(entry.sessionId, (session) => {
			const result = applyReplayDispatch(session, item, undefined, { targetBusyIsOurs });
			blocked = result.blocked;
			return result.session;
		});
		if (blocked) {
			endBlockedResend(entry, snapshot.item, blocked);
			return;
		}

		const stopped = () => getRetry(key)?.outageId !== entry.outageId;
		const dispatched = await useAgentStore
			.getState()
			.processQueuedItem(entry.sessionId, item, { ...snapshot.deps, isCancelled: stopped });
		if (dispatched) return;
		if (!stopped()) {
			// Another provider's model can need the tab's context translated first. The message
			// then waits in the queue, where its card says so, and nothing was lost.
			if (entry.refusal && isItemQueued(entry.sessionId, item.id)) {
				logger.info('Refused message waits in the queue for translation', REFUSAL_LOG_CONTEXT, {
					key,
				});
				removeEntry(key);
			} else reportUndeliverableRetry(entry, snapshot.item);
		} else if (getOutageRecord(entry.outageId)?.status === 'stopped') {
			// Stop landed after we released the held copy: park it paused so the user can Force Send.
			holdFailedItemInQueue(entry.sessionId, entry.tabId, { ...snapshot.item, paused: true });
		}
	} catch (error) {
		logger.error('[retry] Retry dispatch threw', undefined, error);
		const snapshot = snapshots.get(key);
		if (snapshot) holdFailedItemInQueue(entry.sessionId, entry.tabId, snapshot.item);
		rescheduleAfterFailedDispatch(key, 'dispatch threw');
	}
}

// ============================================================================
// Turn repairs: fix what ended the turn, then send the prompt again
// ============================================================================

const REPAIR_EXIT_WAIT_MS = 30 * 1000;

/** Whether this entry has work to do on the provider session before its prompt is sent again. */
function needsRepair(entry: RetryEntry): boolean {
	return (
		(!!entry.compaction && !entry.compaction.compacted) ||
		(!!entry.refusal && !entry.refusal.removed)
	);
}

/** Whether this entry is a repair still waiting for the failed turn to exit. */
function isWaitingToRepair(entry: RetryEntry | undefined): entry is RetryEntry {
	return !!entry && needsRepair(entry) && entry.status === 'scheduled';
}

function armRepairExitTimer(key: string): void {
	scheduleTimer(key, REPAIR_EXIT_WAIT_MS, () => {
		void fireRepairAfterMissedExit(key);
	});
}

/** Start a waiting repair once the failed turn's process exits. */
export function noteFailedTurnExited(sessionId: string, tabId: string): void {
	const key = keyFor(sessionId, tabId);
	if (!isWaitingToRepair(getRetry(key))) return;
	clearTimer(key);
	void fireRetry(key);
}

/** Fallback check if the failed turn's exit event never arrived. */
async function fireRepairAfterMissedExit(key: string): Promise<void> {
	const entry = getRetry(key);
	if (!isWaitingToRepair(entry)) return;

	const processSessionId = `${entry.sessionId}-ai-${entry.tabId}`;
	let stillRunning = true;
	try {
		const active = await window.maestro.process.getActiveProcesses();
		stillRunning = active.some((p) => p.sessionId === processSessionId);
	} catch (error) {
		logger.warn('[retry] Could not check for the failed turn; still waiting', undefined, error);
	}

	if (!isWaitingToRepair(getRetry(key))) return;
	if (stillRunning) {
		armRepairExitTimer(key);
		return;
	}
	void fireRetry(key);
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

/**
 * End the unfinished repairs on `sessionId` (optionally one tab's), for a Stop:
 * the repair is part of the turn being stopped. Returns how many it ended.
 */
export function cancelTurnRepair(sessionId: string, tabId?: string): number {
	let ended = 0;
	for (const entry of Object.values(useRetryStore.getState().retries)) {
		if (entry.sessionId !== sessionId || !needsRepair(entry)) continue;
		if (tabId && entry.tabId !== tabId) continue;
		logger.info('[retry] Stop pressed; cancelling the turn repair', undefined, {
			key: entry.key,
			strategy: entry.strategy,
		});
		if (entry.compaction?.pill) {
			settleContextCompaction(entry.compaction.pill, { status: 'canceled' });
		}
		if (entry.heldItemId) releaseHeldItemFromQueue(sessionId, entry.heldItemId);
		removeEntry(entry.key);
		ended++;
	}
	return ended;
}

// ============================================================================
// Refusal side-step (a refused message is asked again on the Refusal model)
// ============================================================================

const REFUSAL_NOT_SIDE_STEPPED = 'Refusal not side-stepped';

function reportRefusalNotSideStepped(
	sessionId: string,
	tabId: string,
	message: string,
	explanation?: string
): void {
	logger.warn('Refusal could not be side-stepped', REFUSAL_LOG_CONTEXT, {
		key: keyFor(sessionId, tabId),
		reason: message,
	});
	noteRefusalStands(sessionId, tabId, message, explanation);
	notifyToast({
		color: 'yellow',
		title: REFUSAL_NOT_SIDE_STEPPED,
		message,
		sessionId,
		tabId,
	});
}

/**
 * Take over a turn the model refused: once it exits, its message and the refusal
 * leave the conversation and the message is sent again on the Refusal model.
 * Returns true when scheduled.
 */
export function scheduleRefusalSideStep(
	sessionId: string,
	tabId: string,
	refusal: ModelRefusal
): boolean {
	const key = keyFor(sessionId, tabId);
	const prior = getRetry(key);
	const leaveStanding = (reason: string) => {
		logger.info('Refusal left as written', REFUSAL_LOG_CONTEXT, { key, reason });
		return false;
	};
	if (prior?.status === 'scheduled') return leaveStanding('A retry is already scheduled');

	const decision = decideRefusalSideStep(sessionId, tabId, snapshots.get(key)?.item, refusal);
	// The re-ask was refused too. Its own refusal is on record; this settles the first.
	settleAskedAgain(key, 'side-step-failed');
	if (decision.kind === 'ignore') return leaveStanding(decision.reason);
	if (decision.kind === 'blocked') {
		recordRefusalOutcome(refusal.eventId, 'side-step-failed');
		reportRefusalNotSideStepped(sessionId, tabId, decision.message, refusal.explanation);
		return false;
	}
	const { item } = decision;
	if (decision.rebuilt) {
		logger.info('No record of the send here; message read from the tab', REFUSAL_LOG_CONTEXT, {
			key,
			itemId: item.id,
			sentFrom: item.originHost,
		});
		// The resend, and every retry of it, reads the item from here.
		snapshots.set(key, { item, deps: getDispatchDeps() ?? EMPTY_DISPATCH_DEPS });
	}

	// A resend that came back refused did reach the provider: that outage is over.
	if (prior) finishRetryEntry(prior, 'recovered');
	const session = getSessionById(sessionId);
	const now = Date.now();
	setRetry(key, {
		provider: session ? resolveTurnProvider(getSessionAiTab(sessionId, tabId), session) : undefined,
		sessionId,
		tabId,
		key,
		outageId: generateId(),
		strategy: 'refusal-side-step',
		mode: 'resend',
		status: 'scheduled',
		attempt: 0,
		startedAt: now,
		nextRetryAt: now,
		lastMessage: refusal.explanation ?? 'The model refused this message.',
		heldItemId: item.id,
		refusal: { step: decision.step, removed: false },
	});
	if (refusal.eventId) refusalsAskedAgain.set(key, refusal.eventId);
	holdFailedItemInQueue(sessionId, tabId, item);

	logger.info('Side-stepping a refusal once the turn ends', REFUSAL_LOG_CONTEXT, {
		key,
		category: refusal.category,
		from: decision.step.pill.fromModel,
		to: decision.step.pill.toModel,
	});
	armRepairExitTimer(key);
	return true;
}

/**
 * Keep the error a refused turn also ended on. True when it is masked: the
 * caller shows nothing, and the error comes back if the side-step cannot land.
 */
export function noteRefusedTurnError(sessionId: string, tabId: string, error: AgentError): boolean {
	const key = keyFor(sessionId, tabId);
	const entry = getRetry(key);
	if (!isWaitingToRepair(entry) || !entry.refusal) return false;
	setRetry(key, { ...entry, refusal: { ...entry.refusal, error } });
	return true;
}

/** Swap the refused exchange for the message alone. Returns true when it can be sent again. */
async function removeRefusalBeforeReask(
	key: string,
	entry: RetryEntry,
	step: RefusalSideStep
): Promise<boolean> {
	const { sessionId, tabId } = entry;
	markTabRepairing(sessionId, tabId);
	const removal = await removeRefusedExchange(sessionId, tabId, step);

	const current = getRetry(key);
	if (!current?.refusal || current.outageId !== entry.outageId) {
		// Stop landed during the delete. The message is the person's: it stays in the tab.
		if (removal.ok) restoreRefusedMessage(sessionId, tabId, removal.message);
		logger.info(
			'Stop pressed during the side-step; message kept, nothing sent',
			REFUSAL_LOG_CONTEXT,
			{
				key,
			}
		);
		return false;
	}
	if (!removal.ok) {
		abandonRefusalSideStep(current, removal.error);
		return false;
	}

	const itemId = current.heldItemId ?? snapshots.get(key)?.item.id;
	restoreRefusedMessage(
		sessionId,
		tabId,
		removal.message,
		itemId ? { itemId, pill: step.pill } : undefined
	);
	setRetry(key, { ...current, refusal: { ...current.refusal, removed: true } });
	logger.info('Refused exchange removed; asking the Refusal model', REFUSAL_LOG_CONTEXT, {
		key,
		to: step.pill.toModel,
	});
	return true;
}

/** Leave the refusal standing, with the error it masked and the reason it stands. */
function abandonRefusalSideStep(entry: RetryEntry, reason: string): void {
	const { sessionId, tabId } = entry;
	settleTab(sessionId, tabId);
	if (entry.heldItemId) releaseHeldItemFromQueue(sessionId, entry.heldItemId);
	settleAskedAgain(entry.key, 'side-step-failed');
	// Gone before the error is raised, or `noteRefusedTurnError` would mask it again.
	removeEntry(entry.key);
	if (entry.refusal?.error) raiseAgentError(`${sessionId}-ai-${tabId}`, entry.refusal.error);
	reportRefusalNotSideStepped(sessionId, tabId, reason, entry.refusal?.step.pill.explanation);
}

// ============================================================================
// Context compaction (a full context window is fixed, not waited out)
// ============================================================================

/**
 * Take over a context-limit failure: compact the provider session once the failed
 * turn exits (`noteFailedTurnExited`), then resend the prompt. Not gated on
 * resilience toggles. Returns true when scheduled (caller suppresses error UI).
 */
function scheduleContextCompaction(
	sessionId: string,
	tabId: string,
	error: AgentError,
	replacing: Partial<OutageRecord> | null
): boolean {
	if (error.type !== 'token_exhaustion') return false;

	const key = keyFor(sessionId, tabId);
	const prior = getRetry(key);
	const snapshot = snapshots.get(key);
	if (!snapshot) return false;
	const session = getSessionById(sessionId);
	const tab = session?.aiTabs.find((candidate) => candidate.id === tabId);
	const provider =
		snapshot.item.turnSettings?.provider ??
		(session ? resolveTurnProvider(tab, session) : undefined);
	if (!compactionWouldTake(sessionId, tabId, error, replacing, { logBlocker: true, provider }))
		return false;

	// Do not loop when the turn that failed WAS a user-requested compaction.
	const sent = getItemPromptText(snapshot.item);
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
	if (prior && replacing && !prior.compaction && !prior.refusal)
		endReplacedOutage(prior, replacing);
	setRetry(key, entry);
	holdFailedItemInQueue(sessionId, tabId, snapshot.item);

	logger.info('[retry] Context limit hit; compacting before resend', undefined, { key });
	armRepairExitTimer(key);
	return true;
}

/**
 * Whether context compaction would take `error` on this tab (one recovery per turn,
 * qualified provider, and compactable tab; allows replacing a finished prior outage).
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
	const prior = getRetry(key);
	if (prior && (prior.compaction || !replacing)) return false;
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
	const session = getSessionById(sessionId);
	const tab = session?.aiTabs.find((candidate) => candidate.id === tabId);
	// A detached turn overflowed its own session. Compacting the tab's would not help it.
	if (tab?.turnDetached) return false;
	const turnProvider = provider ?? (session ? resolveTurnProvider(tab, session) : undefined);
	return canCompactTabContext(sessionId, tabId, turnProvider);
}

/** End a prior retry's outage when replaced by a new error (`freshOutage`). */
function endReplacedOutage(prior: RetryEntry, patch: Partial<OutageRecord>): void {
	patchOutageRecord(prior.outageId, patch);
	resolveOutage(prior.outageId, 'recovered');
	stopProviderWatch(prior.key);
	clearTabAgentError(prior.sessionId, prior.tabId, prior.lastMessage);
}

/**
 * Mark a connection outage's card as cutting a reply (`OutageRecord.cutReply`) when the turn
 * running in `logs` had streamed reply text before the link dropped.
 */
export function noteOutageCutReply(outageId: string, logs: readonly LogEntry[] | undefined): void {
	const outage = getOutageRecord(outageId);
	if (!outage || outage.cause !== 'connection' || !logs) return;
	const at = runningTurnMessageIndex(logs);
	const span = at < 0 ? null : userTurnSpan(logs, at);
	if (!span) return;
	const streamed = logs
		.slice(span.from, span.to)
		.some((entry) => entry.source === 'stdout' || entry.source === 'ai');
	if (streamed) patchOutageRecord(outageId, { cutReply: true });
}

/** Whether output on this tab belongs to a failed context-limit turn awaiting compaction. */
export function isAwaitingContextCompaction(sessionId: string, tabId: string): boolean {
	const entry = getRetry(keyFor(sessionId, tabId));
	return isWaitingToRepair(entry) && !!entry.compaction;
}

/** Reactive: whether a compaction pill is driven by a live recovery. */
export function useIsContextCompactionLive(entryId: string): boolean {
	return useRetryStore((s) =>
		Object.values(s.retries).some((e) => e.compaction?.pill?.entryId === entryId)
	);
}

/** Compact the provider session ahead of a resend. Returns true when resend should proceed. */
async function compactBeforeResend(key: string, entry: RetryEntry): Promise<boolean> {
	markTabRepairing(entry.sessionId, entry.tabId);
	const result = await compactTabContext(entry.sessionId, entry.tabId, entry.provider);

	const current = getRetry(key);
	if (!current?.compaction || current.outageId !== entry.outageId) return false;

	if (!result.success) {
		abandonContextCompaction(key, result.error);
		return false;
	}

	if (current.compaction.pill) settleContextCompaction(current.compaction.pill, { status: 'done' });
	setRetry(key, { ...current, compaction: { ...current.compaction, compacted: true } });
	return true;
}

/** Surface the masked context-limit error when compaction fails. */
function abandonContextCompaction(key: string, reason?: string): void {
	const entry = getRetry(key);
	if (!entry?.compaction) return;
	const { pill, error } = entry.compaction;
	logger.warn('[retry] Context compaction failed; surfacing the original error', undefined, {
		key,
		reason,
	});

	if (pill) settleContextCompaction(pill, { status: 'error', error: reason });
	settleTab(entry.sessionId, entry.tabId);
	if (entry.heldItemId) releaseHeldItemFromQueue(entry.sessionId, entry.heldItemId);

	// Surface while entry still exists so scheduleContextCompaction declines to loop.
	agentErrorSurfacer?.(`${entry.sessionId}-ai-${entry.tabId}`, error);
	removeEntry(key);
}

/** Fire a `'scheduled'` retry immediately (ignores `'in-flight'` entries). */
export function retryNow(sessionId: string, tabId: string): void {
	const key = keyFor(sessionId, tabId);
	const entry = getRetry(key);
	if (!entry || entry.status !== 'scheduled') return;
	clearTimer(key);
	void fireRetry(key);
}

/**
 * Fire every `'scheduled'` connection-outage retry on `sessionIds` now that the link is back,
 * skipping any tab matched by `except`. Returns how many fired.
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

/** Keep a recalled prompt to one readable line inside a toast. */
function truncateForToast(text: string, max = 80): string {
	const collapsed = text.replace(/\s+/g, ' ').trim();
	return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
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
			? `Your last message is still in the transcript - press send to run it again: "${truncateForToast(lastPrompt)}"`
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
	snapshots.delete(key);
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
		removeEntry(key);
		if (hosted) {
			void replayOnHost(hosted, tabId, reason);
			continue;
		}

		const snapshot = snapshots.get(key);
		if (!snapshot) {
			void replayPersistedSnapshot(sessionId, tabId, key, reason);
			continue;
		}
		executeReplaySnapshot(sessionId, tabId, key, snapshot, reason, false);
	}
}

/** End whatever automatic recovery one tab has pending (turn repair or outage retry). */
export function cancelRecoveryForTab(sessionId: string, tabId: string): void {
	const entry = getRetry(keyFor(sessionId, tabId));
	if (!entry) return;
	if (needsRepair(entry)) {
		cancelTurnRepair(sessionId, tabId);
	} else {
		cancelRetry(sessionId, tabId);
	}
}

/**
 * User cancelled the auto-retry. Stops retrying and surfaces the original error
 * through the normal recovery path (except connection outages, which clear cleanly).
 */
export function cancelRetry(sessionId: string, tabId: string): void {
	const key = keyFor(sessionId, tabId);
	const entry = getRetry(key);
	if (!entry) return;
	logger.info('[retry] User cancelled auto-retry', undefined, { key });

	if (entry.status === 'scheduled') settleTab(sessionId, tabId);
	if (entry.heldItemId) releaseHeldItemFromQueue(sessionId, entry.heldItemId);

	const failedTabError = getSessionAiTab(sessionId, tabId)?.agentError;
	const linkLost = getOutageRecord(entry.outageId)?.cause === 'connection';
	if (failedTabError && linkLost) {
		updateAiTab(sessionId, tabId, { agentError: undefined });
	} else if (failedTabError) {
		updateSessionWith(sessionId, (s) => ({
			...s,
			agentError: failedTabError,
			agentErrorTabId: tabId,
			agentErrorPaused: true,
			state: 'error',
		}));
	}

	finishRetryEntry(entry, 'stopped');
}

/**
 * Agent Stop pressed: end open retries on `sessionId` (or a single `tabId`) without raising
 * an error state, pausing any held queue items so Stop's queue drain does not resend them.
 */
export function stopRetriesForAgent(sessionId: string, tabId?: string): number {
	// A stopped re-ask answered nothing: its refusal stands as it was recorded.
	for (const key of refusalsAskedAgain.keys()) {
		if (tabId ? key === keyFor(sessionId, tabId) : key.startsWith(keyFor(sessionId, ''))) {
			refusalsAskedAgain.delete(key);
		}
	}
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
		finishRetryEntry(entry, 'stopped');
	}
	return entries.length;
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

/** Freeze an active outage record into a final status and record resilience analytics. */
function resolveOutage(
	outageId: string,
	status: Exclude<OutageStatus, 'active'>,
	failureMessage?: string
): void {
	const record = getOutageRecord(outageId);
	if (!record || record.status !== 'active') return;
	const resolvedAt = Date.now();
	patchOutageRecord(outageId, { status, resolvedAt, failureMessage });
	if (status === 'stopped') markRetryCardStopped(record.sessionId, record.tabId, outageId);
	const resendFired = status !== 'stopped';

	const session = getSessionById(record.sessionId);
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
			retries: record.attempts + (resendFired ? 1 : 0),
		})
		.catch(() => {});
}

/** Clear an `'in-flight'` retry when the resent turn's process exits cleanly. */
export function clearRetryIfSettled(sessionId: string, tabId: string): void {
	recoverInFlightRetry(sessionId, tabId, 'Resend settled; clearing retry');
	// The re-ask that showed output earlier has now finished. With an entry still here,
	// this is the exit of the refused turn itself, and nothing has been asked again yet.
	const key = keyFor(sessionId, tabId);
	if (!getRetry(key)) settleAskedAgain(key, 'side-stepped');
}

/** Mark an `'in-flight'` retry recovered immediately when model output or tool calls arrive. */
export function noteRetryProgress(sessionId: string, tabId: string): void {
	const key = keyFor(sessionId, tabId);
	// Output ends the outage, but is no answer yet: a re-asked refusal waits for the turn's end.
	const askedAgain = refusalsAskedAgain.get(key);
	refusalsAskedAgain.delete(key);
	recoverInFlightRetry(sessionId, tabId, 'Resend is producing output; outage recovered');
	if (askedAgain) refusalsAskedAgain.set(key, askedAgain);
}

/**
 * End this tab's outage because the hosted agent's host already accounted for the kept message.
 * Releases the held queue copy unless `notOnHost` parks it for manual resend.
 */
export function settleRetryOnHost(
	sessionId: string,
	tabId: string,
	notOnHost?: HostSettle
): boolean {
	const entry = getRetry(keyFor(sessionId, tabId));
	if (!entry) return false;
	logger.info('[retry] The host already had the kept message; not sending it again', undefined, {
		key: entry.key,
		notOnHost,
	});
	if (entry.heldItemId && (!notOnHost || notOnHost === 'host-retries')) {
		releaseHeldItemFromQueue(sessionId, entry.heldItemId);
	}
	patchOutageRecord(entry.outageId, {
		settledByHost: true,
		...(typeof notOnHost === 'object'
			? { hostError: notOnHost.error }
			: notOnHost === 'host-retries'
				? { hostRetry: 'host' as const }
				: notOnHost
					? { notOnHost }
					: {}),
	});
	finishRetryEntry(entry, 'recovered');
	clearTabAgentError(sessionId, tabId, entry.lastMessage);
	return true;
}

/** End an `'in-flight'` retry as `'failed'` when the resend fails with a non-retryable error. */
export function failInFlightRetry(sessionId: string, tabId: string, message: string): void {
	const key = keyFor(sessionId, tabId);
	const entry = getRetry(key);
	if (!entry) settleAskedAgain(key, 'side-step-failed');
	if (entry?.status !== 'in-flight') return;
	logger.info('[retry] Resend failed with a non-retryable error; ending outage', undefined, {
		key: entry.key,
		message,
	});
	finishRetryEntry(entry, 'failed', message);
}

function recoverInFlightRetry(sessionId: string, tabId: string, reason: string): void {
	const entry = getRetry(keyFor(sessionId, tabId));
	if (entry?.status !== 'in-flight') return;
	logger.info(`[retry] ${reason}`, undefined, { key: entry.key });
	finishRetryEntry(entry, 'recovered');
	clearTabAgentError(sessionId, tabId, entry.lastMessage);
	dropRecoveredFailureText(sessionId, tabId, entry.outageId);
}

/** Remove the provider's quota-limit banner from the transcript once the outage recovers. */
function dropRecoveredFailureText(sessionId: string, tabId: string, outageId: string): void {
	const outage = getOutageRecord(outageId);
	if (outage?.status !== 'recovered' || outage.resolvedAt === undefined) return;
	const scope = {
		outageId,
		lastMessage: outage.lastMessage,
		resolvedAt: outage.resolvedAt,
	};
	updateAiTab(sessionId, tabId, (t) => {
		const logs = dropRecoveredOutageNotices(t.logs, scope);
		return logs === t.logs ? t : { ...t, logs };
	});
}

/** Drop the tab's `agentError` after a retry succeeds, if it still matches `retriedMessage`. */
function clearTabAgentError(sessionId: string, tabId: string, retriedMessage: string): void {
	const tab = getSessionAiTab(sessionId, tabId);
	if (!tab?.agentError || tab.agentError.message !== retriedMessage) return;

	updateSessionWith(sessionId, (s) => ({
		...s,
		...(s.state === 'error' ? { state: 'idle' as const, agentError: undefined } : {}),
		aiTabs: mapSessionTab(s.aiTabs, tabId, { agentError: undefined }),
	}));
}

/** Read the active retry for a session+tab (for the countdown UI). */
export function getRetryEntry(sessionId: string, tabId: string): RetryEntry | undefined {
	return getRetry(keyFor(sessionId, tabId));
}

/** Read an outage record by id (for the transcript status card). */
export function getOutage(outageId: string): OutageRecord | undefined {
	return getOutageRecord(outageId);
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
