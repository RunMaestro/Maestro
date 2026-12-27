/**
 * What an automatic retry is and how it ended: the entry a pending resend is, the
 * outage record its card reads, the words that card says, and how far each retry
 * holds the queue. The engine that moves them is `retry-engine.ts`.
 *
 * `sessionId` is the agent's id here, as in the stored records.
 */

import type { AgentError, ToolType } from '../../types';
import {
	isLocalStartupFailure,
	isSessionCollision,
	type RetryHoldScope,
	type RetryStrategy,
} from '../../retryClassification';
import type { QuotaLimitDetail } from '../../quotaLimitDetail';
import { isSshTransportError } from '../../sshConnection';
import type { RefusalSideStep } from '../refusal/side-step';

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

/** The transcript entry a compaction shows as. */
export interface CompactionPillRef {
	sessionId: string;
	tabId: string;
	entryId: string;
}

/** The state a `context-compaction` entry carries. */
export interface ContextCompactionRecovery {
	/** The transcript pill, or null when the tab had nowhere to put one. */
	pill: CompactionPillRef | null;
	/**
	 * The context-limit error being masked. It is shown nowhere while the
	 * recovery runs, and surfaced unchanged if the compaction cannot land.
	 */
	error: AgentError;
	/** True once the session is compacted, so a re-fired resend does not compact twice. */
	compacted: boolean;
}

/** The state a `refusal-side-step` entry carries. */
export interface RefusalRecovery<Settings = unknown> {
	step: RefusalSideStep<Settings>;
	/** True once the refused exchange is out and the message is back in the tab. */
	removed: boolean;
	/** The error the refused turn also ended on, masked while the recovery runs. */
	error?: AgentError;
}

export interface RetryEntry<Settings = unknown> {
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
	refusal?: RefusalRecovery<Settings>;
	/**
	 * The turn was cut off by machine sleep (`AgentError.interruption`), so the
	 * provider session already holds part of its work. Every resend of this
	 * outage carries {@link SLEEP_CONTINUATION_NOTE} so the agent picks up where
	 * it stopped instead of redoing it.
	 */
	continueAfterSleep?: boolean;
}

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

/** The pending retries by `${sessionId}:${tabId}`, and every outage by its id. */
export interface RetryRecords<Settings = unknown> {
	retries: Record<string, RetryEntry<Settings>>;
	outages: Record<string, OutageRecord>;
}

/**
 * How far a pending retry holds the execution queue: provider walls and link outages
 * hold the whole agent; startup failures, session collisions, and turn repairs hold only
 * that tab.
 */
function retryHoldScope(entry: RetryEntry, state: RetryRecords): RetryHoldScope {
	if (entry.compaction || entry.refusal) return 'tab';
	const cause = state.outages[entry.outageId]?.cause;
	return cause === 'startup' || cause === 'collision' ? 'tab' : 'agent';
}

/** Every pending retry of one agent, by tab, with how far each holds the queue. */
export function queueRetryHolds(
	sessionId: string,
	state: RetryRecords
): ReadonlyMap<string, RetryHoldScope> {
	const holds = new Map<string, RetryHoldScope>();
	for (const entry of Object.values(state.retries)) {
		if (entry.sessionId === sessionId) holds.set(entry.tabId, retryHoldScope(entry, state));
	}
	return holds;
}
