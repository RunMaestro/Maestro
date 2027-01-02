/**
 * Agent Resilience: what happens after a turn fails on something that passes.
 *
 * The failed message is held at the head of its tab's queue and sent again, word
 * for word, on one of two schedules (`retryClassification.ts`): backoff for a
 * provider that is down, and the reset time for a quota that is spent. Two
 * repairs use the same machinery without a schedule. A turn that no longer fits
 * the model's context has its session compacted first. A message the model
 * refused, when the user asked for it, is taken out with its refusal and sent on
 * the Refusal model.
 *
 * This owns every rule: which error is taken over, how long each wait is, which
 * retry a new error continues, and what ends one. The host supplies the rest
 * ({@link RetryHost}): where the records live, the queue, the tabs, and the send.
 *
 *   - Keyed per `${sessionId}:${tabId}`, so parallel tabs retry independently.
 *   - An entry is `'scheduled'` (timer pending), then `'in-flight'` (sent again,
 *     outcome unknown). The host reports a turn's error before its exit, so a
 *     failed resend is `'scheduled'` again when the exit arrives, and only a clean
 *     one is still `'in-flight'` to be cleared.
 *   - Retries do not survive a restart of the host. The held message does, in the
 *     queue.
 *
 * A host with no desktop keeps its retries in `runtime/turn-retries.ts`, on the
 * same classification and schedule.
 */

import { parseQuotaLimitDetail } from '../../quotaLimitDetail';
import { redactForModel } from '../../relevantContext';
import {
	nextRetryAt as computeNextRetryAt,
	retryStrategyFor,
	type ClassifiableError,
	type ResilienceSwitches,
	type RetryStrategy,
} from '../../retryClassification';
import { REFUSAL_LOG_CONTEXT, type ModelRefusal } from '../../modelRefusal';
import type { RefusalOutcome } from '../../stats-types';
import type { AgentError, ToolType } from '../../types';
import type { RefusalChain } from '../../refusalSideStep';
import { runningTurnMessageIndex, userTurnSpan } from '../agents/rules';
import {
	withSteeredText,
	type RefusalSideStep,
	type RefusalSideStepDecision,
	type RefusalSteps,
	type RefusedExchangeRemoval,
} from '../refusal/side-step';
import {
	outageCauseOf,
	type CompactionPillRef,
	type HostSettle,
	type OutageCause,
	type OutageRecord,
	type OutageStatus,
	type RetryEntry,
	type RetryRecords,
} from './outage';

/** What the engine reads of a queued message. A host's own item carries more. */
export interface RetryItem {
	id: string;
	tabId: string;
	type: 'message' | 'command';
	text?: string;
	command?: string;
	/** Agent-only text sent ahead of the message. The transcript never shows it. */
	agentContext?: string;
	/** Asked again on the Refusal model already. */
	refusalReask?: boolean;
	/** The Refusal models it was asked on, this one included. */
	refusalChain?: RefusalChain;
	/** Sent in a provider session of its own. */
	detachedSession?: boolean;
	paused?: boolean;
	originHost?: string;
	/** The provider, model and effort the message was sent on. */
	turnSettings?: unknown;
}

/** Why a resend did not start. */
export type ResendBlockedReason = 'no-target-tab' | 'target-tab-busy' | 'already-queued';

export interface RetryNotice {
	title: string;
	message: string;
	sessionId?: string;
	tabId?: string;
	dismissible?: boolean;
}

/** How a compaction ended, for its pill. */
export type CompactionOutcome =
	| { status: 'done' }
	| { status: 'canceled' }
	| { status: 'error'; error?: string };

/** `sessionId` is the agent's id throughout. `Deps` is whatever the host sends a message with. */
export interface RetryHost<Item extends RetryItem, Deps> {
	records: {
		read(): RetryRecords<NonNullable<Item['turnSettings']>>;
		setEntry(key: string, entry: RetryEntry<NonNullable<Item['turnSettings']>> | null): void;
		patchOutage(outageId: string, patch: Partial<OutageRecord> | null): void;
	};
	agents: {
		/** The agent's two resilience switches, or undefined when the agent is gone. */
		switches(sessionId: string): ResilienceSwitches | undefined;
		/** The provider `item` was sent on, else the one the tab's turn runs on. */
		provider(sessionId: string, tabId: string, item?: Item): ToolType | undefined;
		/** Changes when another provider, model or effort would answer. A waiting retry then goes now. */
		providerSignature(sessionId: string, tabId: string, item?: Item): string;
		/** Whether both agents sign in to their provider with the same account. */
		shareAccount(sessionId: string, otherId: string): boolean;
		/** Hear about every change to an agent. Undefined when the host cannot tell. */
		onChange(listener: () => void): (() => void) | undefined;
		/**
		 * Why nothing may be sent to the agent now: never again, or not for `waitMs`. `byUser` is
		 * the person's own Try Now, which a host may let through a hold on automatic retries.
		 */
		resendHold(sessionId: string, byUser: boolean): 'closed' | { waitMs: number } | null;
	};
	queue: {
		read(sessionId: string): readonly Item[];
		/** Returning the same array writes nothing. */
		update(sessionId: string, change: (queue: readonly Item[]) => readonly Item[]): void;
		/** A copy the queue may hold for a second dispatch. */
		recovered(item: Item): Item;
	};
	tabs: {
		/** Put the tab at rest. */
		settle(sessionId: string, tabId: string): void;
		/** Show the tab working while no process holds it. */
		markRepairing(sessionId: string, tabId: string): void;
		/** Drop the tab's error if it is still the one that was retried. */
		clearError(sessionId: string, tabId: string, retriedMessage: string): void;
		/** The user cancelled: show the error the retry masked, or drop it for a lost link. */
		surfaceError(sessionId: string, tabId: string, why: { linkLost: boolean }): void;
		markCardStopped(sessionId: string, tabId: string, outageId: string): void;
		/** Take the failure's own text out of the transcript once its outage recovered. */
		dropRecoveredNotices(
			sessionId: string,
			tabId: string,
			outage: { outageId: string; lastMessage: string; resolvedAt: number }
		): void;
	};
	turns: {
		/** What a message is sent with, for one this process did not send. */
		deps(): Deps;
		/** The message on the model and effort the agent has now, on the provider it was sent to. */
		onCurrentModel(sessionId: string, tabId: string, item: Item): Item;
		/** Mark the tab busy for this resend, or say why it cannot start. */
		begin(
			sessionId: string,
			item: Item,
			options: { targetBusyIsOurs: boolean }
		): ResendBlockedReason | undefined;
		/** Send it. False when nothing went out. */
		send(sessionId: string, item: Item, deps: Deps, isCancelled: () => boolean): Promise<boolean>;
		/** When the tab's running turn began, or undefined when none runs. */
		startedAt(sessionId: string, tabId: string): number | undefined;
		isRunning(sessionId: string, tabId: string): Promise<boolean>;
	};
	compaction: {
		/** A required feature is missing for this provider. */
		blocker(
			sessionId: string,
			tabId: string
		): { feature: string; parityRows: readonly string[] } | null;
		/** Whether the session of the turn that failed can be compacted. */
		isPossible(sessionId: string, tabId: string, provider?: ToolType): boolean;
		/** The provider's own compact command. */
		command(provider: ToolType | undefined): string | undefined | null;
		/** Show the pill. Null when the tab has nowhere to put one. */
		record(sessionId: string, tabId: string): CompactionPillRef | null;
		settle(pill: CompactionPillRef, outcome: CompactionOutcome): void;
		run(
			sessionId: string,
			tabId: string,
			provider?: ToolType
		): Promise<{ success: true } | { success: false; error?: string }>;
	};
	refusal: {
		decide(
			sessionId: string,
			tabId: string,
			sent: Item | undefined,
			refusal: ModelRefusal
		): RefusalSideStepDecision<Item>;
		/**
		 * Why a Refusal model cannot answer now, or undefined when it can. `last` when no
		 * other model follows, so it is worth a longer wait.
		 */
		modelProblem(
			sessionId: string,
			tabId: string,
			step: RefusalSideStep<NonNullable<Item['turnSettings']>>,
			last: boolean
		): Promise<string | undefined>;
		/** Take the refused message and the refusal out of the session and the tab. */
		remove(
			sessionId: string,
			tabId: string,
			step: RefusalSideStep<NonNullable<Item['turnSettings']>>
		): Promise<RefusedExchangeRemoval>;
		/**
		 * Put the person's message back, with the pill when it is asked again. `settings`
		 * is what it is asked on, for a host that keeps the tab there.
		 */
		restore(
			sessionId: string,
			tabId: string,
			message: Extract<RefusedExchangeRemoval, { ok: true }>['message'],
			reask?: {
				itemId: string;
				pill: RefusalSideStep['pill'];
				settings: NonNullable<Item['turnSettings']>;
			}
		): void;
		/** Say in the tab why the refusal stands. */
		noteStands(sessionId: string, tabId: string, reason: string, explanation?: string): void;
		/** Count what came of a recorded refusal. Best-effort. */
		recordOutcome(eventId: string, outcome: RefusalOutcome): void;
	};
	/** Show an error this engine had masked, as though the turn had just reported it. */
	raiseError(sessionId: string, tabId: string, error: AgentError): void;
	notify(notice: RetryNotice): void;
	/** Count a finished outage. Best-effort. */
	recordOutcome(
		record: OutageRecord,
		result: { outcome: 'recovered' | 'stopped'; resolvedAt: number; retries: number }
	): void;
	now(): number;
	newId(): string;
	log: Record<
		'info' | 'warn' | 'error',
		(message: string, context?: string, data?: unknown) => void
	>;
}

/**
 * Agent-only text sent ahead of a resent turn that machine sleep cut off. The
 * transcript never shows it (it rides `QueuedItem.agentContext`).
 */
export const SLEEP_CONTINUATION_NOTE =
	'[Maestro] Your previous attempt at this request was cut off when the computer went to sleep and the connection to the model dropped. Any work it already did (tool calls, file edits) still stands. Check where it stopped and continue from there; do not start over or repeat completed steps. The original request follows.';

/**
 * Prefix a resent message with the continuation note ahead of any existing `agentContext`.
 * Only applies to `'message'` items (slash commands re-expand on resend).
 */
export function withSleepContinuation<Item extends RetryItem>(item: Item): Item {
	if (item.type !== 'message') return item;
	if (item.agentContext?.startsWith(SLEEP_CONTINUATION_NOTE)) return item;
	return {
		...item,
		agentContext: item.agentContext
			? `${SLEEP_CONTINUATION_NOTE}\n\n${item.agentContext}`
			: SLEEP_CONTINUATION_NOTE,
	};
}

/** Keep a recalled prompt to one readable line inside a notice. */
export function excerptForNotice(text: string, max = 80): string {
	const collapsed = text.replace(/\s+/g, ' ').trim();
	return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/** Short wait before re-trying a local resend collision without burning backoff attempts. */
const DISPATCH_FAILURE_RETRY_DELAY_MS = 10 * 1000;

/** How long a repair waits for the failed turn's exit before it asks whether it still runs. */
const REPAIR_EXIT_WAIT_MS = 30 * 1000;

function keyFor(sessionId: string, tabId: string): string {
	return `${sessionId}:${tabId}`;
}

export type RetryEngine<Item extends RetryItem, Deps> = ReturnType<
	typeof createRetryEngine<Item, Deps>
>;

export function createRetryEngine<Item extends RetryItem, Deps>(host: RetryHost<Item, Deps>) {
	type Entry = RetryEntry<NonNullable<Item['turnSettings']>>;

	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	/** The last message sent on each tab, exactly as it was sent. */
	const snapshots = new Map<string, { item: Item; deps: Deps }>();
	const providerWatchers = new Map<string, () => void>();
	/**
	 * Recorded refusals being asked again, by retry key, until it is known what came
	 * of that. Apart from the entry: an outage during the re-ask replaces the entry,
	 * and the refusal is still the same one.
	 */
	const refusalsAskedAgain = new Map<string, string>();

	function getRetry(key: string): Entry | undefined {
		return host.records.read().retries[key];
	}

	function setRetry(key: string, entry: Entry | null): void {
		host.records.setEntry(key, entry);
	}

	function getOutageRecord(outageId: string): OutageRecord | undefined {
		return host.records.read().outages[outageId];
	}

	function patchOutageRecord(outageId: string, patch: Partial<OutageRecord> | null): void {
		host.records.patchOutage(outageId, patch);
	}

	function getItemPromptText(item: Item): string | undefined {
		return item.type === 'command' ? item.command : item.text;
	}

	function settleTab(sessionId: string, tabId: string): void {
		host.tabs.settle(sessionId, tabId);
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

	function settleAskedAgain(key: string, outcome: RefusalOutcome): void {
		const eventId = refusalsAskedAgain.get(key);
		if (eventId) host.refusal.recordOutcome(eventId, outcome);
		refusalsAskedAgain.delete(key);
	}

	function removeEntry(key: string): void {
		refusalsAskedAgain.delete(key);
		clearTimer(key);
		stopProviderWatch(key);
		setRetry(key, null);
	}

	function finishRetryEntry(
		entry: Entry,
		status: Exclude<OutageStatus, 'active'>,
		failureMessage?: string
	): void {
		resolveOutage(entry.outageId, status, failureMessage);
		// A stop settles nothing: the refusal stands as it was recorded.
		if (status === 'recovered') settleAskedAgain(entry.key, 'side-stepped');
		if (status === 'failed') settleAskedAgain(entry.key, 'side-step-failed');
		removeEntry(entry.key);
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
		const signature = () =>
			host.agents.providerSignature(sessionId, tabId, snapshots.get(key)?.item);
		let baseline = signature();
		const unsubscribe = host.agents.onChange(() => {
			const entry = getRetry(key);
			if (!entry) {
				stopProviderWatch(key);
				return;
			}
			if (entry.status !== 'scheduled') return;
			const current = signature();
			if (current === baseline) return;
			baseline = current;
			host.log.info('[retry] Provider changed during outage; retrying now', undefined, { key });
			clearTimer(key);
			void fireRetry(key);
		});
		if (unsubscribe) providerWatchers.set(key, unsubscribe);
	}

	/**
	 * Snapshot the prompt being dispatched so it can be replayed later. A fresh dispatch
	 * while a retry is `'scheduled'` supersedes it; our own `'in-flight'` resend is left alone.
	 */
	function noteDispatch(sessionId: string, item: Item, deps: Deps): void {
		const key = keyFor(sessionId, item.tabId);
		snapshots.set(key, { item, deps });

		const active = getRetry(key);
		if (active && active.status === 'scheduled') {
			host.log.info('[retry] New dispatch supersedes pending retry', undefined, { key });
			// Resolve the outage before dropping the entry so the transcript card freezes cleanly.
			finishRetryEntry(active, 'stopped');
		}
	}

	/**
	 * Whether this tab is held by an unfinished outage (either `'scheduled'` or `'in-flight'`).
	 * `'in-flight'` counts so a throwing resend never lets the queue drain ahead of the retry.
	 */
	function hasPendingRetry(sessionId: string, tabId: string): boolean {
		return !!getRetry(keyFor(sessionId, tabId));
	}

	/**
	 * Whether the given agent+error should be auto-retried, honoring the per-agent
	 * resilience toggles. Returns the strategy, or null to fall back to the modal.
	 */
	function resolveStrategy(sessionId: string, error: ClassifiableError): RetryStrategy | null {
		const switches = host.agents.switches(sessionId);
		return switches ? retryStrategyFor(error, switches) : null;
	}

	/** Whether `error` on this agent would be taken over by an automatic retry, without scheduling. */
	function wouldAutoRetry(sessionId: string, error: ClassifiableError): boolean {
		return resolveStrategy(sessionId, error) !== null;
	}

	/** Whether `scheduleRetryForError()` would take `error` on this tab (compaction or auto-retry). */
	function wouldRecoverError(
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
	function scheduleRetryForError(
		sessionId: string,
		tabId: string,
		error: AgentError,
		opts?: {
			/**
			 * Replaces the tab's existing retry: ends the prior outage as recovered with this patch
			 * and starts a fresh outage at attempt 0 in a single write of the retry map.
			 */
			freshOutage?: Partial<OutageRecord>;
		}
	): boolean {
		if (scheduleContextCompaction(sessionId, tabId, error, opts?.freshOutage ?? null)) return true;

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
		opts?: { freshOutage?: Partial<OutageRecord>; delayMs?: number }
	): boolean {
		const key = keyFor(sessionId, tabId);
		const heldSnapshot = snapshots.get(key);

		if (!heldSnapshot) {
			host.log.warn('[retry] No prompt snapshot to resend; falling back to modal', undefined, {
				key,
			});
			return false;
		}

		// A repair entry has no outage record, so a subsequent error starts a new outage.
		const prior = getRetry(key);
		const priorRepair = !!(prior?.compaction || prior?.refusal);
		if (prior && !priorRepair && opts?.freshOutage) endReplacedOutage(prior, opts.freshOutage);
		const existing = priorRepair || opts?.freshOutage ? undefined : prior;
		const attempt = existing ? existing.attempt + 1 : 0;

		const now = host.now();
		const outageId = existing?.outageId ?? host.newId();
		const startedAt = existing?.startedAt ?? now;
		const continueAfterSleep =
			existing?.continueAfterSleep || error.interruption === 'system-sleep';
		const nextRetryAt =
			opts?.delayMs !== undefined
				? now + opts.delayMs
				: computeNextRetryAt(strategy, error, attempt, now);

		clearTimer(key);
		const provider = host.agents.provider(sessionId, tabId, heldSnapshot.item);
		const entry: Entry = {
			provider,
			sessionId,
			tabId,
			key,
			outageId,
			strategy,
			status: 'scheduled',
			attempt,
			startedAt,
			nextRetryAt,
			lastMessage: error.message,
			heldItemId: heldSnapshot.item.id,
			...(continueAfterSleep && { continueAfterSleep: true }),
		};
		setRetry(key, entry);

		holdFailedItemInQueue(sessionId, tabId, heldSnapshot.item);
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
		host.log.info('[retry] Scheduled auto-retry', undefined, {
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
	function scheduleHarnessRulesRetry(sessionId: string, tabId: string, error: AgentError): boolean {
		const existing = getRetry(keyFor(sessionId, tabId));
		if (existing) {
			if (existing.status !== 'scheduled') return false;
			retryEarly(sessionId, tabId);
			return true;
		}
		return armRetry(sessionId, tabId, error, 'availability', { delayMs: 0 });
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
	function replayItem(entry: Entry, item: Item): Item {
		if (entry.refusal) {
			const { settings, excerpt, chain } = entry.refusal.steps[0];
			return {
				...item,
				refusalReask: true,
				refusalChain: chain,
				turnSettings: settings,
				// The last re-ask may have carried an excerpt in a session of its own.
				detachedSession: undefined,
				agentContext: chain.ownContext,
				...(excerpt !== undefined
					? {
							detachedSession: true,
							// The item may bring agent-only text of its own, which has not been cleaned.
							agentContext: [excerpt, chain.ownContext && redactForModel(chain.ownContext).text]
								.filter(Boolean)
								.join('\n\n'),
						}
					: {}),
			};
		}
		const resumed = entry.continueAfterSleep ? withSleepContinuation(item) : item;
		return item.refusalReask
			? resumed
			: host.turns.onCurrentModel(entry.sessionId, entry.tabId, resumed);
	}

	/** Park the failed turn at the head of its tab's queue so ordering survives holds and restarts. */
	function holdFailedItemInQueue(sessionId: string, tabId: string, item: Item): void {
		host.queue.update(sessionId, (queue) => {
			const existing = queue.find((queued) => queued.id === item.id);
			const held = existing ?? host.queue.recovered({ ...item, tabId });
			const snapshot = snapshots.get(keyFor(sessionId, tabId));
			if (snapshot?.item.id === item.id) snapshot.item = held;
			if (existing) return queue;
			const firstForTab = queue.findIndex((queued) => queued.tabId === tabId);
			const insertAt = firstForTab === -1 ? 0 : firstForTab;
			return [...queue.slice(0, insertAt), held, ...queue.slice(insertAt)];
		});
	}

	/** Whether the item waits in the agent's queue. */
	function isItemQueued(sessionId: string, itemId: string): boolean {
		return host.queue.read(sessionId).some((queued) => queued.id === itemId);
	}

	/** Add what was steered into the refused turn to the item that asks its message again. */
	function addSteeredTextToHeldItem(entry: Entry, itemId: string, steeredText: string): void {
		const fold = (item: Item): Item => ({
			...item,
			text: withSteeredText(item.text, steeredText),
		});
		host.queue.update(entry.sessionId, (queue) =>
			queue.map((queued) => (queued.id === itemId ? fold(queued) : queued))
		);
		const snapshot = snapshots.get(entry.key);
		if (snapshot?.item.id === itemId) snapshot.item = fold(snapshot.item);
	}

	/** Remove the held turn from the queue at dispatch time and return its recovery incarnation. */
	function releaseHeldItemFromQueue(sessionId: string, itemId: string): Item | undefined {
		let held: Item | undefined;
		host.queue.update(sessionId, (queue) => {
			held = queue.find((queued) => queued.id === itemId);
			return held ? queue.filter((queued) => queued.id !== itemId) : queue;
		});
		return held;
	}

	/** Put an undispatched resend back on a short timer without incrementing `attempt`. */
	function rescheduleAfterFailedDispatch(key: string, reason: string): void {
		const entry = getRetry(key);
		if (!entry) return;

		const retryArmedAt = host.now();
		const nextRetryAt = retryArmedAt + DISPATCH_FAILURE_RETRY_DELAY_MS;
		host.log.warn('[retry] Resend could not be dispatched; rescheduling', undefined, {
			key,
			reason,
			delayMs: DISPATCH_FAILURE_RETRY_DELAY_MS,
		});

		setRetry(key, { ...entry, status: 'scheduled', nextRetryAt });
		patchOutageRecord(entry.outageId, { nextRetryAt, retryArmedAt });
		scheduleTimer(key, DISPATCH_FAILURE_RETRY_DELAY_MS);
	}

	/** End an outage whose target tab disappeared and toast the unsent prompt text. */
	function reportUndeliverableRetry(entry: Entry, item: Item): void {
		host.log.warn('[retry] Resend dispatched nothing; ending outage', undefined, {
			key: entry.key,
			tabId: entry.tabId,
		});

		settleTab(entry.sessionId, entry.tabId);
		finishRetryEntry(entry, 'stopped');

		const text = getItemPromptText(item);
		host.notify({
			title: 'Message not re-sent',
			message: text
				? `The tab it was waiting for is gone, so it was never sent: "${excerptForNotice(text)}"`
				: 'The tab this message was waiting for is gone, so it was never sent.',
			sessionId: entry.sessionId,
			dismissible: true,
		});
	}

	/** Handle a resend refused by `applyReplayDispatch` so the entry never stays `'in-flight'`. */
	function endBlockedResend(entry: Entry, item: Item, reason: ResendBlockedReason): void {
		if (reason === 'no-target-tab') {
			reportUndeliverableRetry(entry, item);
			return;
		}
		if (reason === 'target-tab-busy') {
			holdFailedItemInQueue(entry.sessionId, entry.tabId, item);
			rescheduleAfterFailedDispatch(entry.key, 'target tab is mid-turn');
			return;
		}
		host.log.info('[retry] The same prompt is already queued; ending outage', undefined, {
			key: entry.key,
		});
		finishRetryEntry(entry, 'stopped');
	}

	/**
	 * Fire a scheduled retry now: mark in-flight and re-run the failed work. `byUser` is a click
	 * on Try Now, kept through a hold so the later attempt is still the person's own.
	 */
	async function fireRetry(key: string, { byUser = false } = {}): Promise<void> {
		const entry = getRetry(key);
		if (!entry) {
			removeEntry(key);
			return;
		}
		const fireAgain = () => void fireRetry(key, { byUser });
		const hold = host.agents.resendHold(entry.sessionId, byUser);
		if (hold === 'closed') {
			finishRetryEntry(entry, 'stopped');
			return;
		}
		if (hold) {
			scheduleTimer(key, hold.waitMs, fireAgain);
			return;
		}

		// Flip to in-flight BEFORE dispatching so noteDispatch leaves our resend alone
		// and the exit listener can distinguish a settled resend from a rescheduled one.
		setRetry(key, { ...entry, status: 'in-flight' });

		host.log.info('[retry] Re-running failed work', undefined, {
			key,
			strategy: entry.strategy,
			attempt: entry.attempt,
		});

		try {
			if (needsRepair(entry)) {
				const repaired = entry.refusal
					? await removeRefusalBeforeReask(key, entry, entry.refusal.steps)
					: await compactBeforeResend(key, entry);
				if (!repaired) return;
				// The host can start to hold sends while the repair runs.
				const current = getRetry(key);
				const holdNow = host.agents.resendHold(entry.sessionId, byUser);
				if (current && holdNow && holdNow !== 'closed') {
					settleTab(entry.sessionId, entry.tabId);
					setRetry(key, { ...current, status: 'scheduled' });
					scheduleTimer(key, holdNow.waitMs, fireAgain);
					return;
				}
			}
			const snapshot = snapshots.get(key);
			if (!snapshot) {
				removeEntry(key);
				return;
			}
			const held = releaseHeldItemFromQueue(entry.sessionId, snapshot.item.id);
			if (held) snapshot.item = held;

			// Mark the tab busy before spawn so no queue drain overtakes the resend and no ghost turn occurs.
			const repaired = getRetry(key);
			// The repair settled which Refusal model answers.
			const item = replayItem(repaired ?? entry, snapshot.item);
			const targetBusyIsOurs = !!(repaired?.compaction?.compacted || repaired?.refusal?.removed);
			const blocked = host.turns.begin(entry.sessionId, item, { targetBusyIsOurs });
			if (blocked) {
				endBlockedResend(entry, snapshot.item, blocked);
				return;
			}

			const stopped = () => getRetry(key)?.outageId !== entry.outageId;
			const dispatched = await host.turns.send(entry.sessionId, item, snapshot.deps, stopped);
			if (dispatched) return;
			if (!stopped()) {
				// Another provider's model can need the tab's context translated first. The message
				// then waits in the queue, where its card says so, and nothing was lost.
				if (entry.refusal && isItemQueued(entry.sessionId, item.id)) {
					host.log.info('Refused message waits in the queue for translation', REFUSAL_LOG_CONTEXT, {
						key,
					});
					removeEntry(key);
				} else reportUndeliverableRetry(entry, snapshot.item);
			} else if (getOutageRecord(entry.outageId)?.status === 'stopped') {
				// Stop landed after we released the held copy: park it paused so the user can Force Send.
				holdFailedItemInQueue(entry.sessionId, entry.tabId, { ...snapshot.item, paused: true });
			}
		} catch (error) {
			host.log.error('[retry] Retry dispatch threw', undefined, error);
			const snapshot = snapshots.get(key);
			if (snapshot) holdFailedItemInQueue(entry.sessionId, entry.tabId, snapshot.item);
			rescheduleAfterFailedDispatch(key, 'dispatch threw');
		}
	}

	/** Whether this entry has work to do on the provider session before its prompt is sent again. */
	function needsRepair(entry: Entry): boolean {
		return (
			(!!entry.compaction && !entry.compaction.compacted) ||
			(!!entry.refusal && !entry.refusal.removed)
		);
	}

	/** Whether this entry is a repair still waiting for the failed turn to exit. */
	function isWaitingToRepair(entry: Entry | undefined): entry is Entry {
		return !!entry && needsRepair(entry) && entry.status === 'scheduled';
	}

	function armRepairExitTimer(key: string): void {
		scheduleTimer(key, REPAIR_EXIT_WAIT_MS, () => {
			void fireRepairAfterMissedExit(key);
		});
	}

	/** Start a waiting repair once the failed turn's process exits. */
	function noteFailedTurnExited(sessionId: string, tabId: string): void {
		const key = keyFor(sessionId, tabId);
		if (!isWaitingToRepair(getRetry(key))) return;
		clearTimer(key);
		void fireRetry(key);
	}

	/** Fallback check if the failed turn's exit event never arrived. */
	async function fireRepairAfterMissedExit(key: string): Promise<void> {
		const entry = getRetry(key);
		if (!isWaitingToRepair(entry)) return;

		let stillRunning = true;
		try {
			stillRunning = await host.turns.isRunning(entry.sessionId, entry.tabId);
		} catch (error) {
			host.log.warn('[retry] Could not check for the failed turn; still waiting', undefined, error);
		}

		if (!isWaitingToRepair(getRetry(key))) return;
		if (stillRunning) {
			armRepairExitTimer(key);
			return;
		}
		void fireRetry(key);
	}

	/**
	 * End the unfinished repairs on `sessionId` (optionally one tab's), for a Stop:
	 * the repair is part of the turn being stopped. Returns how many it ended.
	 */
	function cancelTurnRepair(sessionId: string, tabId?: string): number {
		let ended = 0;
		for (const entry of Object.values(host.records.read().retries)) {
			if (entry.sessionId !== sessionId || !needsRepair(entry)) continue;
			if (tabId && entry.tabId !== tabId) continue;
			host.log.info('[retry] Stop pressed; cancelling the turn repair', undefined, {
				key: entry.key,
				strategy: entry.strategy,
			});
			if (entry.compaction?.pill) {
				host.compaction.settle(entry.compaction.pill, { status: 'canceled' });
			}
			if (entry.heldItemId) releaseHeldItemFromQueue(sessionId, entry.heldItemId);
			removeEntry(entry.key);
			ended++;
		}
		return ended;
	}

	const REFUSAL_NOT_SIDE_STEPPED = 'Refusal not side-stepped';

	function reportRefusalNotSideStepped(
		sessionId: string,
		tabId: string,
		message: string,
		explanation?: string
	): void {
		host.log.warn('Refusal could not be side-stepped', REFUSAL_LOG_CONTEXT, {
			key: keyFor(sessionId, tabId),
			reason: message,
		});
		host.refusal.noteStands(sessionId, tabId, message, explanation);
		host.notify({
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
	function scheduleRefusalSideStep(
		sessionId: string,
		tabId: string,
		refusal: ModelRefusal
	): boolean {
		const key = keyFor(sessionId, tabId);
		const prior = getRetry(key);
		const leaveStanding = (reason: string) => {
			host.log.info('Refusal left as written', REFUSAL_LOG_CONTEXT, { key, reason });
			return false;
		};
		if (prior?.status === 'scheduled') return leaveStanding('A retry is already scheduled');

		const decision = host.refusal.decide(sessionId, tabId, snapshots.get(key)?.item, refusal);
		// The re-ask was refused too. Its own refusal is on record; this settles the first.
		settleAskedAgain(key, 'side-step-failed');
		if (decision.kind === 'ignore') return leaveStanding(decision.reason);
		if (decision.kind === 'blocked') {
			if (refusal.eventId) host.refusal.recordOutcome(refusal.eventId, 'side-step-failed');
			reportRefusalNotSideStepped(sessionId, tabId, decision.message, refusal.explanation);
			return false;
		}
		const { item } = decision;
		if (decision.rebuilt) {
			host.log.info('No record of the send here; message read from the tab', REFUSAL_LOG_CONTEXT, {
				key,
				itemId: item.id,
				sentFrom: item.originHost,
			});
			// The resend, and every retry of it, reads the item from here.
			snapshots.set(key, { item, deps: host.turns.deps() });
		}

		// A resend that came back refused did reach the provider: that outage is over.
		if (prior) finishRetryEntry(prior, 'recovered');
		const now = host.now();
		setRetry(key, {
			provider: host.agents.provider(sessionId, tabId),
			sessionId,
			tabId,
			key,
			outageId: host.newId(),
			strategy: 'refusal-side-step',
			status: 'scheduled',
			attempt: 0,
			startedAt: now,
			nextRetryAt: now,
			lastMessage: refusal.explanation ?? 'The model refused this message.',
			heldItemId: item.id,
			refusal: { steps: decision.steps, removed: false },
		});
		if (refusal.eventId) refusalsAskedAgain.set(key, refusal.eventId);
		holdFailedItemInQueue(sessionId, tabId, item);

		host.log.info('Side-stepping a refusal once the turn ends', REFUSAL_LOG_CONTEXT, {
			key,
			category: refusal.category,
			from: decision.steps[0].pill.fromModel,
			to: decision.steps.map((step) => step.pill.toModel),
		});
		armRepairExitTimer(key);
		return true;
	}

	/**
	 * Keep the error a refused turn also ended on. True when it is masked: the
	 * caller shows nothing, and the error comes back if the side-step cannot land.
	 */
	function noteRefusedTurnError(sessionId: string, tabId: string, error: AgentError): boolean {
		const key = keyFor(sessionId, tabId);
		const entry = getRetry(key);
		if (!isWaitingToRepair(entry) || !entry.refusal) return false;
		setRetry(key, { ...entry, refusal: { ...entry.refusal, error } });
		return true;
	}

	/**
	 * Swap the refused exchange for the message alone, once a Refusal model is known to
	 * answer: the first of `steps` that does. Returns true when the message can be sent again.
	 */
	async function removeRefusalBeforeReask(
		key: string,
		entry: Entry,
		steps: RefusalSteps<NonNullable<Item['turnSettings']>>
	): Promise<boolean> {
		const { sessionId, tabId } = entry;
		host.tabs.markRepairing(sessionId, tabId);

		// Deleting first and asking second leaves the person with neither the refusal nor an answer.
		const problems: string[] = [];
		let step: (typeof steps)[number] | undefined;
		for (const [index, candidate] of steps.entries()) {
			const last = index === steps.length - 1;
			const problem = await host.refusal.modelProblem(sessionId, tabId, candidate, last);
			const checked = getRetry(key);
			if (!checked?.refusal || checked.outageId !== entry.outageId) {
				host.log.info(
					'Stop pressed during the readiness check; nothing removed',
					REFUSAL_LOG_CONTEXT,
					{
						key,
					}
				);
				return false;
			}
			if (!problem) {
				step = candidate;
				setRetry(key, { ...checked, refusal: { ...checked.refusal, steps: [candidate] } });
				break;
			}
			problems.push(`${candidate.pill.toModel} cannot answer now. ${problem}`);
			host.log.warn('A Refusal model cannot answer', REFUSAL_LOG_CONTEXT, {
				key,
				model: candidate.pill.toModel,
				problem,
				next: steps[index + 1]?.pill.toModel,
			});
			if (last) {
				abandonRefusalSideStep(
					checked,
					`Your message was not asked again and nothing was deleted. ${problems.join(' ')}`
				);
			}
		}
		if (!step) return false;
		host.log.info('The Refusal model answers; removing the refused exchange', REFUSAL_LOG_CONTEXT, {
			key,
		});

		const removal = await host.refusal.remove(sessionId, tabId, step);

		const current = getRetry(key);
		if (!current?.refusal || current.outageId !== entry.outageId) {
			// Stop landed during the delete. The message is the person's: it stays in the tab.
			if (removal.ok) host.refusal.restore(sessionId, tabId, removal.message);
			host.log.info(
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
		if (itemId && removal.steeredText) {
			addSteeredTextToHeldItem(current, itemId, removal.steeredText);
		}
		host.refusal.restore(
			sessionId,
			tabId,
			removal.message,
			itemId ? { itemId, pill: step.pill, settings: step.settings } : undefined
		);
		setRetry(key, { ...current, refusal: { ...current.refusal, removed: true } });
		host.log.info('Refused exchange removed; asking the Refusal model', REFUSAL_LOG_CONTEXT, {
			key,
			to: step.pill.toModel,
		});
		return true;
	}

	/** Leave the refusal standing, with the error it masked and the reason it stands. */
	function abandonRefusalSideStep(entry: Entry, reason: string): void {
		const { sessionId, tabId } = entry;
		settleTab(sessionId, tabId);
		if (entry.heldItemId) releaseHeldItemFromQueue(sessionId, entry.heldItemId);
		settleAskedAgain(entry.key, 'side-step-failed');
		// Gone before the error is raised, or `noteRefusedTurnError` would mask it again.
		removeEntry(entry.key);
		if (entry.refusal?.error) host.raiseError(sessionId, tabId, entry.refusal.error);
		reportRefusalNotSideStepped(sessionId, tabId, reason, entry.refusal?.steps[0].pill.explanation);
	}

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
		const provider = host.agents.provider(sessionId, tabId, snapshot.item);
		if (!compactionWouldTake(sessionId, tabId, error, replacing, { logBlocker: true, provider }))
			return false;

		// Do not loop when the turn that failed WAS a user-requested compaction.
		const sent = getItemPromptText(snapshot.item);
		if (sent?.trim() === host.compaction.command(provider)) return false;

		const now = host.now();
		const entry: Entry = {
			provider,
			sessionId,
			tabId,
			key,
			outageId: host.newId(),
			strategy: 'context-compaction',
			status: 'scheduled',
			attempt: 0,
			startedAt: now,
			nextRetryAt: now,
			lastMessage: error.message,
			heldItemId: snapshot.item.id,
			compaction: { pill: host.compaction.record(sessionId, tabId), error, compacted: false },
		};
		if (prior && replacing && !prior.compaction && !prior.refusal)
			endReplacedOutage(prior, replacing);
		setRetry(key, entry);
		holdFailedItemInQueue(sessionId, tabId, snapshot.item);

		host.log.info('[retry] Context limit hit; compacting before resend', undefined, { key });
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
		const blocker = host.compaction.blocker(sessionId, tabId);
		if (blocker) {
			if (logBlocker) {
				host.log.warn(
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
		return host.compaction.isPossible(sessionId, tabId, provider);
	}

	/** End a prior retry's outage when replaced by a new error (`freshOutage`). */
	function endReplacedOutage(prior: Entry, patch: Partial<OutageRecord>): void {
		patchOutageRecord(prior.outageId, patch);
		resolveOutage(prior.outageId, 'recovered');
		stopProviderWatch(prior.key);
		host.tabs.clearError(prior.sessionId, prior.tabId, prior.lastMessage);
	}

	/**
	 * Mark a connection outage's card as cutting a reply (`OutageRecord.cutReply`) when the turn
	 * running in `logs` had streamed reply text before the link dropped.
	 */
	function noteOutageCutReply(
		outageId: string,
		logs: readonly { source: string }[] | undefined
	): void {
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
	function isAwaitingContextCompaction(sessionId: string, tabId: string): boolean {
		const entry = getRetry(keyFor(sessionId, tabId));
		return isWaitingToRepair(entry) && !!entry.compaction;
	}

	/** Compact the provider session ahead of a resend. Returns true when resend should proceed. */
	async function compactBeforeResend(key: string, entry: Entry): Promise<boolean> {
		host.tabs.markRepairing(entry.sessionId, entry.tabId);
		const result = await host.compaction.run(entry.sessionId, entry.tabId, entry.provider);

		const current = getRetry(key);
		if (!current?.compaction || current.outageId !== entry.outageId) return false;

		if (!result.success) {
			abandonContextCompaction(key, result.error);
			return false;
		}

		if (current.compaction.pill)
			host.compaction.settle(current.compaction.pill, { status: 'done' });
		setRetry(key, { ...current, compaction: { ...current.compaction, compacted: true } });
		return true;
	}

	/** Surface the masked context-limit error when compaction fails. */
	function abandonContextCompaction(key: string, reason?: string): void {
		const entry = getRetry(key);
		if (!entry?.compaction) return;
		const { pill, error } = entry.compaction;
		host.log.warn('[retry] Context compaction failed; surfacing the original error', undefined, {
			key,
			reason,
		});

		if (pill) host.compaction.settle(pill, { status: 'error', error: reason });
		settleTab(entry.sessionId, entry.tabId);
		if (entry.heldItemId) releaseHeldItemFromQueue(entry.sessionId, entry.heldItemId);

		// Surface while entry still exists so scheduleContextCompaction declines to loop.
		host.raiseError(entry.sessionId, entry.tabId, error);
		removeEntry(key);
	}

	/** Fire a `'scheduled'` retry ahead of its countdown (ignores `'in-flight'` entries). */
	function fireScheduledRetry(sessionId: string, tabId: string, byUser: boolean): void {
		const key = keyFor(sessionId, tabId);
		const entry = getRetry(key);
		if (!entry || entry.status !== 'scheduled') return;
		clearTimer(key);
		void fireRetry(key, { byUser });
	}

	/** The person's Try Now: fires even while the host holds automatic retries. */
	function retryNow(sessionId: string, tabId: string): void {
		fireScheduledRetry(sessionId, tabId, true);
	}

	/** An early retry of the host's own, once what the turn waited for is back. A hold stops it. */
	function retryEarly(sessionId: string, tabId: string): void {
		fireScheduledRetry(sessionId, tabId, false);
	}

	/**
	 * Fire every `'scheduled'` connection-outage retry on `sessionIds` now that the link is back,
	 * skipping any tab matched by `except`. Returns how many fired.
	 */
	function retryConnectionOutagesNow(
		sessionIds: ReadonlySet<string>,
		except?: (sessionId: string, tabId: string) => boolean
	): number {
		const fired = fireScheduledRetries(
			'connection',
			(entry) => sessionIds.has(entry.sessionId) && !except?.(entry.sessionId, entry.tabId)
		);
		if (fired > 0) host.log.info('[retry] Link is back; retrying now', undefined, { fired });
		return fired;
	}

	/** Fire every `'scheduled'` retry whose outage has `cause` and that `matches`. Returns how many. */
	function fireScheduledRetries(cause: OutageCause, matches: (entry: Entry) => boolean): number {
		const { retries, outages } = host.records.read();
		let fired = 0;
		for (const entry of Object.values(retries)) {
			if (entry.status !== 'scheduled' || outages[entry.outageId]?.cause !== cause) continue;
			if (!matches(entry)) continue;
			retryEarly(entry.sessionId, entry.tabId);
			fired += 1;
		}
		return fired;
	}

	/**
	 * Fire every `'scheduled'` startup-failure retry on `sessionIds` now that their account signed in.
	 * An ended login that maestro-p cannot name fails as a startup timeout, so its message would
	 * otherwise wait out a backoff of up to 30 minutes after the login that fixed it.
	 */
	function retryStartupOutagesNow(sessionIds: ReadonlySet<string>): number {
		const fired = fireScheduledRetries('startup', (entry) => sessionIds.has(entry.sessionId));
		if (fired > 0) host.log.info('[retry] Signed in; retrying now', undefined, { fired });
		return fired;
	}

	/** Outages a working turn already fired early: one that fails again keeps to its backoff. */
	const firedByWorkingTurn = new Set<string>();

	/**
	 * A turn on `sessionId` is producing output, so its account can start turns again: fire the
	 * startup-failure retries that wait on the same account. This is how a sign-in made outside
	 * Maestro's dialog (a terminal, another computer) reaches them. The turn must have begun after the
	 * outage did, because one already running when the login ended proves nothing.
	 */
	function retryStartupOutagesProvenOver(sessionId: string, tabId: string): void {
		const { retries, outages } = host.records.read();
		const waiting = Object.values(retries).some(
			(entry) =>
				entry.status === 'scheduled' &&
				outages[entry.outageId]?.cause === 'startup' &&
				!firedByWorkingTurn.has(entry.outageId)
		);
		if (!waiting) return;
		const turnStartedAt = host.turns.startedAt(sessionId, tabId);
		if (!turnStartedAt) return;
		const fired = fireScheduledRetries('startup', (entry) => {
			if (firedByWorkingTurn.has(entry.outageId) || turnStartedAt <= entry.startedAt) return false;
			if (!host.agents.shareAccount(sessionId, entry.sessionId)) return false;
			firedByWorkingTurn.add(entry.outageId);
			return true;
		});
		if (fired > 0) {
			host.log.info('[retry] Another turn on the account works; retrying now', undefined, {
				fired,
			});
		}
	}

	/** End whatever automatic recovery one tab has pending (turn repair or outage retry). */
	function cancelRecoveryForTab(sessionId: string, tabId: string): void {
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
	function cancelRetry(sessionId: string, tabId: string): void {
		const key = keyFor(sessionId, tabId);
		const entry = getRetry(key);
		if (!entry) return;
		host.log.info('[retry] User cancelled auto-retry', undefined, { key });

		if (entry.status === 'scheduled') settleTab(sessionId, tabId);
		if (entry.heldItemId) releaseHeldItemFromQueue(sessionId, entry.heldItemId);

		const linkLost = getOutageRecord(entry.outageId)?.cause === 'connection';
		host.tabs.surfaceError(sessionId, tabId, { linkLost });

		finishRetryEntry(entry, 'stopped');
	}

	/**
	 * Agent Stop pressed: end open retries on `sessionId` (or a single `tabId`) without raising
	 * an error state, pausing any held queue items so Stop's queue drain does not resend them.
	 */
	function stopRetriesForAgent(sessionId: string, tabId?: string): number {
		// A stopped re-ask answered nothing: its refusal stands as it was recorded.
		for (const key of refusalsAskedAgain.keys()) {
			if (tabId ? key === keyFor(sessionId, tabId) : key.startsWith(keyFor(sessionId, ''))) {
				refusalsAskedAgain.delete(key);
			}
		}
		const entries = Object.values(host.records.read().retries).filter(
			(entry) => entry.sessionId === sessionId && (!tabId || entry.tabId === tabId)
		);
		if (entries.length === 0) return 0;

		const heldIds = new Set(entries.map((entry) => entry.heldItemId).filter(Boolean));
		host.queue.update(sessionId, (queue) =>
			queue.some((item) => heldIds.has(item.id))
				? queue.map((item) => (heldIds.has(item.id) ? { ...item, paused: true } : item))
				: queue
		);

		for (const entry of entries) {
			host.log.info('[retry] Stop ended the auto-retry', undefined, { key: entry.key });
			finishRetryEntry(entry, 'stopped');
		}
		return entries.length;
	}

	/** Freeze an active outage record into a final status and record resilience analytics. */
	function resolveOutage(
		outageId: string,
		status: Exclude<OutageStatus, 'active'>,
		failureMessage?: string
	): void {
		const record = getOutageRecord(outageId);
		if (!record || record.status !== 'active') return;
		const resolvedAt = host.now();
		patchOutageRecord(outageId, { status, resolvedAt, failureMessage });
		if (status === 'stopped') host.tabs.markCardStopped(record.sessionId, record.tabId, outageId);
		const resendFired = status !== 'stopped';

		host.recordOutcome(record, {
			outcome: status === 'recovered' ? 'recovered' : 'stopped',
			resolvedAt,
			retries: record.attempts + (resendFired ? 1 : 0),
		});
	}

	/** Clear an `'in-flight'` retry when the resent turn's process exits cleanly. */
	function clearRetryIfSettled(sessionId: string, tabId: string): void {
		recoverInFlightRetry(sessionId, tabId, 'Resend settled; clearing retry');
		// The re-ask that showed output earlier has now finished. With an entry still here,
		// this is the exit of the refused turn itself, and nothing has been asked again yet.
		const key = keyFor(sessionId, tabId);
		if (!getRetry(key)) settleAskedAgain(key, 'side-stepped');
	}

	/**
	 * Model output or a tool call arrived on this tab: mark its `'in-flight'` retry recovered, and let
	 * the retries that wait on the same account go.
	 */
	function noteRetryProgress(sessionId: string, tabId: string): void {
		const key = keyFor(sessionId, tabId);
		// Output ends the outage, but is no answer yet: a re-asked refusal waits for the turn's end.
		const askedAgain = refusalsAskedAgain.get(key);
		refusalsAskedAgain.delete(key);
		recoverInFlightRetry(sessionId, tabId, 'Resend is producing output; outage recovered');
		if (askedAgain) refusalsAskedAgain.set(key, askedAgain);
		retryStartupOutagesProvenOver(sessionId, tabId);
	}

	/**
	 * End this tab's outage because the hosted agent's host already accounted for the kept message.
	 * Releases the held queue copy unless `notOnHost` parks it for manual resend.
	 */
	function settleRetryOnHost(sessionId: string, tabId: string, notOnHost?: HostSettle): boolean {
		const entry = getRetry(keyFor(sessionId, tabId));
		if (!entry) return false;
		host.log.info(
			'[retry] The host already had the kept message; not sending it again',
			undefined,
			{
				key: entry.key,
				notOnHost,
			}
		);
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
		host.tabs.clearError(sessionId, tabId, entry.lastMessage);
		return true;
	}

	/** End an `'in-flight'` retry as `'failed'` when the resend fails with a non-retryable error. */
	function failInFlightRetry(sessionId: string, tabId: string, message: string): void {
		const key = keyFor(sessionId, tabId);
		const entry = getRetry(key);
		if (!entry) settleAskedAgain(key, 'side-step-failed');
		if (entry?.status !== 'in-flight') return;
		host.log.info('[retry] Resend failed with a non-retryable error; ending outage', undefined, {
			key: entry.key,
			message,
		});
		finishRetryEntry(entry, 'failed', message);
	}

	function recoverInFlightRetry(sessionId: string, tabId: string, reason: string): void {
		const entry = getRetry(keyFor(sessionId, tabId));
		if (entry?.status !== 'in-flight') return;
		host.log.info(`[retry] ${reason}`, undefined, { key: entry.key });
		finishRetryEntry(entry, 'recovered');
		host.tabs.clearError(sessionId, tabId, entry.lastMessage);
		dropRecoveredFailureText(sessionId, tabId, entry.outageId);
	}

	/** Remove the provider's quota-limit banner from the transcript once the outage recovers. */
	function dropRecoveredFailureText(sessionId: string, tabId: string, outageId: string): void {
		const outage = getOutageRecord(outageId);
		if (outage?.status !== 'recovered' || outage.resolvedAt === undefined) return;
		host.tabs.dropRecoveredNotices(sessionId, tabId, {
			outageId,
			lastMessage: outage.lastMessage,
			resolvedAt: outage.resolvedAt,
		});
	}

	return {
		/** The last message sent on a tab, for a replay the user asks for. */
		sentOn: (sessionId: string, tabId: string) => snapshots.get(keyFor(sessionId, tabId)),
		forgetSentOn: (sessionId: string, tabId: string) =>
			void snapshots.delete(keyFor(sessionId, tabId)),
		forgetAllSent: () => snapshots.clear(),
		/** Drop a tab's retry with no word about how it ended. */
		dropRetry: (sessionId: string, tabId: string) => removeEntry(keyFor(sessionId, tabId)),
		getRetryEntry: (sessionId: string, tabId: string) => getRetry(keyFor(sessionId, tabId)),
		noteDispatch,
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
	};
}
