/** Persisted scope decisions. Audit records are the authority across worker and desktop writers. */
import type { PianolaDecisionRecord, PianolaDecisionLifecycle } from './storage';
import type { PianolaMessage } from './types';
import type { PianolaOwnerPrincipal } from './owner-identity';
import type { PianolaScopeDeliveryGuard, PianolaScopeSnapshotTab } from './pianola-scope-cycle';
import { canonicalJson } from '../canonicalJson';

/** Said when a driven turn ended and no model could read how. */
export const PIANOLA_UNREAD_REASON = 'Pianola could not read how this turn ended.';

export type PianolaDecisionActor =
	| { kind: 'manager'; agentId: string; tabId: string }
	| { kind: 'human'; actorId: string; principal?: PianolaOwnerPrincipal };

export interface PianolaDecisionResolution {
	decisionId: string;
	answer?: string;
	/** A concrete recommendation/question for the human, rather than a second send. */
	escalation?: string;
	/** The human closes the ask without replying. Mutually exclusive with the above. */
	dismiss?: true;
}

/** `nextAction` of an ask the human closed without replying. */
export const PIANOLA_DISMISSED_ACTION = 'Dismissed by the human without a reply';

/** A delivery or a handoff is only worth raising once nothing has settled it for this long. */
const SETTLE_GRACE_MS = 15_000;
/** How long a manager gets when the handoff never recorded its own deadline. */
const HANDOFF_DEADLINE_MS = 60_000;
/** Long enough for a queue of slow models. The claim of a turn that waits to be read lapses then. */
export const DRIVEN_DEADLINE_MS = 10 * 60_000;

/**
 * Whether a tracked decision needs the human now: an open question, or one whose
 * answer or handoff stalled. The status is authoritative; the recorded reason
 * keeps saying "handed off" after a manager let the deadline pass. A lapsed
 * handoff counts even before the worker notices, because the worker may be gone.
 */
export function isAwaitingHuman(record: PianolaDecisionRecord, now: number): boolean {
	const life = record.lifecycle;
	if (!life || record.dryRun) return false;
	const updatedAt = Date.parse(life.updatedAt);
	switch (life.status) {
		case 'waiting_human':
			return true;
		case 'mira_processing':
			return now > (life.deadlineAt ?? updatedAt + HANDOFF_DEADLINE_MS) + SETTLE_GRACE_MS;
		case 'blocked':
			// An accepted answer waits on the agent, not on the human.
			return (
				!(life.phase === 'answer' && life.delivery === 'accepted') &&
				now > updatedAt + SETTLE_GRACE_MS
			);
		default:
			return false;
	}
}

/** A question parked by pausing the watch or its chat. Nobody has answered it. */
export function isParkedAsk({ lifecycle: life, dryRun }: PianolaDecisionRecord): boolean {
	return !dryRun && life?.status === 'paused' && !life.acknowledgedAt;
}

/** The chat went on, and neither an answer nor its author was ever recorded. */
export function closedWithoutAnswer({ lifecycle: life, decision }: PianolaDecisionRecord): boolean {
	return (
		(life?.status === 'done' || life?.status === 'paused') &&
		life.source.kind === 'unknown' &&
		!life.answerMessageId &&
		decision?.action === 'escalate'
	);
}

/**
 * Whether the human may close it: open with no answer possibly on its way, or
 * closed without one, which the human can still settle by looking into it.
 */
export function isDismissible(record: PianolaDecisionRecord): boolean {
	const { lifecycle: life, dryRun, dispatched, decision } = record;
	if (!dryRun && closedWithoutAnswer(record)) return true;
	// A single-chat watch keeps no lifecycle: open means nothing was sent for it.
	if (!life) return !dryRun && !dispatched && decision.action !== 'ignore';
	return (
		!!life &&
		!dryRun &&
		life.status !== 'done' &&
		!life.acknowledgedAt &&
		(life.phase !== 'answer' || life.delivery === 'rejected')
	);
}

export function startPianolaDecision(
	record: PianolaDecisionRecord,
	guard: PianolaScopeDeliveryGuard,
	managerAgentId: string,
	groupId: string | null
): PianolaDecisionRecord {
	const rule = record.decision.action === 'auto_answer';
	const judgment = /handed off to Pianola/.test(record.decision.reason);
	const ignored = record.decision.action === 'ignore' || record.dryRun;
	return {
		...record,
		lifecycle: {
			version: 1,
			guard,
			managerAgentId,
			groupId,
			status: ignored ? 'done' : judgment ? 'mira_processing' : rule ? 'blocked' : 'waiting_human',
			nextActor: ignored ? 'none' : judgment ? 'manager' : rule ? 'operator' : 'human',
			nextAction: ignored
				? 'No reply requested'
				: judgment
					? 'The manager judges the pending ask'
					: rule
						? 'Deliver the authorized rule answer'
						: record.decision.reason,
			phase: ignored ? 'none' : judgment ? 'judgment' : rule ? 'answer' : 'none',
			delivery: ignored || (!rule && !judgment) ? 'not_sent' : 'intent',
			updatedAt: record.timestamp,
			source: { kind: rule ? 'rule' : 'unknown', timestamp: record.timestamp },
		},
	};
}

export function updatePianolaDecision(
	record: PianolaDecisionRecord,
	change: Partial<PianolaDecisionLifecycle>,
	now: string
): PianolaDecisionRecord {
	if (!record.lifecycle) throw new Error('Missing Pianola decision lifecycle');
	if (canonicalJson({ ...record.lifecycle, ...change }) === canonicalJson(record.lifecycle))
		return record;
	return { ...record, lifecycle: { ...record.lifecycle, ...change, updatedAt: now } };
}

/** The supervisor uses the same durable pause transition as a standalone worker. */
export function pausePianolaScopeDecisions(
	scopeId: string,
	store: {
		readDecisions: () => PianolaDecisionRecord[];
		appendDecision: (record: PianolaDecisionRecord) => void;
	},
	now: string
): void {
	for (const record of store.readDecisions()) {
		if (
			record.lifecycle?.guard.scopeId === scopeId &&
			record.lifecycle.status !== 'done' &&
			record.lifecycle.status !== 'paused'
		)
			store.appendDecision(
				updatePianolaDecision(
					record,
					{
						status: 'paused',
						nextActor: 'none',
						nextAction: 'Enable the scope, then revalidate the original pending ask',
					},
					now
				)
			);
	}
}

/**
 * Give up a turn that was handed over to be read, because nobody drives this agent any
 * more. What it asks is the person's. A turn that asked nothing just ended, and nobody
 * calls it finished.
 */
export function releaseHandedTurn(
	record: PianolaDecisionRecord,
	reason: string,
	now: string
): PianolaDecisionRecord {
	const { drive, ...rest } = record;
	if (record.classification.kind === 'none')
		return updatePianolaDecision(
			{ ...rest, decision: { action: 'ignore', matchedRuleId: null, reason } },
			{ status: 'done', nextActor: 'none', nextAction: reason },
			now
		);
	return updatePianolaDecision(
		{
			...record,
			decision: { action: 'escalate', matchedRuleId: null, reason },
			drive: { ...drive!, outcome: 'person', reason },
		},
		{ status: 'waiting_human', nextActor: 'human', nextAction: reason },
		now
	);
}

/** Observation can reconcile delivery but can never invent the answer's author. */
export function reconcilePianolaDecision(
	record: PianolaDecisionRecord,
	tab: PianolaScopeSnapshotTab | undefined,
	messages: readonly PianolaMessage[],
	now: string
): PianolaDecisionRecord {
	const life = record.lifecycle;
	if (!life || life.status === 'done') return record;
	if (!tab)
		return updatePianolaDecision(
			record,
			{
				status: 'blocked',
				nextActor: 'operator',
				nextAction: 'Restore the requesting agent/tab; do not redirect its answer',
			},
			now
		);
	const askIndex = messages.findIndex((message) => message.id === life.guard.messageId);
	// A native read covers one turn, and a reply opens the next: once the tab is
	// past the turn that asked, everything in the read came after the question.
	const askedIn = life.guard.nativeQuestion ? undefined : life.guard.cursor?.native?.turnId;
	const readTurn = tab.cursor?.native?.turnId;
	const turnPassed = !!askedIn && !!readTurn && readTurn !== askedIn;
	if (askIndex < 0 && !turnPassed) return record;
	const after = messages.slice(askIndex + 1);
	const reply = after.find((message) => message.role === 'user');
	const advanced = after.some((message) => message.role === 'assistant');
	const sameTurnHighRiskFollowUp =
		!reply &&
		advanced &&
		!turnPassed &&
		record.classification.risk === 'high' &&
		record.decision.action === 'escalate';
	if (reply || (advanced && !sameTurnHighRiskFollowUp)) {
		const attributable =
			life.phase === 'answer' &&
			record.decision.action === 'auto_answer' &&
			reply?.content === record.decision.answer;
		const next = updatePianolaDecision(
			record,
			{
				status: advanced && !tab.busy ? 'done' : 'agent_running',
				nextActor: advanced && !tab.busy ? 'none' : 'recipient',
				nextAction:
					advanced && !tab.busy
						? 'Recipient produced its next response'
						: 'Wait for the recipient to finish its turn',
				delivery: life.phase === 'answer' && reply ? 'accepted' : life.delivery,
				acknowledgedAt: life.acknowledgedAt ?? now,
				answerMessageId: reply?.id,
				source: attributable ? life.source : { kind: 'unknown' },
			},
			now
		);
		const dispatched = attributable || record.dispatched;
		return next === record && dispatched === record.dispatched ? record : { ...next, dispatched };
	}
	if (tab.paused)
		return updatePianolaDecision(
			record,
			{
				status: 'paused',
				nextActor: 'none',
				nextAction: 'Resume the requesting agent and revalidate its pending ask',
			},
			now
		);
	if (life.delivery === 'intent')
		return updatePianolaDecision(
			record,
			{
				delivery: 'unknown',
				status: 'blocked',
				nextActor: 'operator',
				nextAction: 'Reconcile the interrupted native delivery before any retry',
			},
			now
		);
	if (life.phase === 'answer' && tab.busy && life.delivery === 'accepted')
		return updatePianolaDecision(
			record,
			{
				status: 'agent_running',
				nextActor: 'recipient',
				nextAction: 'Wait for the recipient to finish its turn',
				acknowledgedAt: life.acknowledgedAt ?? now,
			},
			now
		);
	if (
		life.status === 'mira_processing' &&
		life.phase === 'judgment' &&
		life.delivery === 'accepted' &&
		life.deadlineAt !== undefined &&
		Date.parse(now) >= life.deadlineAt
	)
		return updatePianolaDecision(
			record.drive?.outcome === 'reading'
				? {
						...record,
						// Nobody read it, so nobody may call it finished either.
						drive: { ...record.drive, outcome: 'person', reason: PIANOLA_UNREAD_REASON },
					}
				: record,
			{
				status: 'waiting_human',
				nextActor: 'human',
				nextAction: record.drive
					? PIANOLA_UNREAD_REASON
					: 'The manager did not settle the ask before the deadline; decide the original question',
			},
			now
		);
	if (life.status === 'paused') {
		const uncertain = life.delivery === 'unknown';
		const humanRetry =
			life.phase === 'answer' && life.delivery === 'rejected' && life.source.kind === 'human';
		const awaitingManager =
			life.phase === 'judgment' &&
			life.delivery === 'accepted' &&
			life.source.kind === 'unknown' &&
			(life.deadlineAt === undefined ||
				Date.parse(now) < life.deadlineAt ||
				// Nobody read it while Pianola was paused, however long that was. It is read now.
				record.drive?.outcome === 'reading');
		const awaitingRecipient = life.phase === 'answer' && life.delivery === 'accepted';
		return updatePianolaDecision(
			record,
			{
				status:
					uncertain || (life.phase === 'answer' && !humanRetry)
						? 'blocked'
						: awaitingManager
							? 'mira_processing'
							: 'waiting_human',
				nextActor: uncertain
					? 'operator'
					: awaitingRecipient
						? 'recipient'
						: life.phase === 'answer' && !humanRetry
							? 'operator'
							: awaitingManager
								? 'manager'
								: 'human',
				nextAction: awaitingRecipient
					? 'Wait for recipient activity; do not resend'
					: record.decision.reason,
				...(awaitingManager && record.drive
					? { deadlineAt: Date.parse(now) + DRIVEN_DEADLINE_MS }
					: {}),
			},
			now
		);
	}
	return record;
}
