/** Native admission and receipt handling shared by the CLI and explicit human answers. */
import { answerPendingQuestion } from '../permission-relay/registry';
import { getSettingsStore } from '../stores';
import { requireEncoreFeature } from '../../shared/encoreFeatureDefaults';
import {
	judgeAnswersAllowed,
	PIANOLA_JUDGE_ANSWERS_SETTING,
} from '../../shared/pianola/judge-answers';
import { nativeCurrentTurns } from './current-turn';
import { pianolaNewTabSpawns } from './pianola-new-tab-dispatch';
import {
	AUTO_DRIVE_ANSWERS_REASON,
	autoDriveOwnsAsk,
	decide,
} from '../../shared/pianola/pianola-policy';
import * as defaultStore from './pianola-store-main';
import type { MessageHandlerCallbacks } from '../web-server/handlers/messageHandlers/types';
import {
	admitPianolaScopeReply,
	validatePianolaScopeDelivery,
	pianolaScopeSnapshotFromDesktop,
	type PianolaScopeDeliveryResult,
	type PianolaScopeSnapshot,
} from '../../shared/pianola/pianola-scope-cycle';
import {
	DRIVEN_DEADLINE_MS,
	isDismissible,
	PIANOLA_DISMISSED_ACTION,
	updatePianolaDecision,
	type PianolaDecisionActor,
} from '../../shared/pianola/pianola-decision-lifecycle';
import { classifyMessages, classifyTurnEnd } from '../../shared/pianola/pianola-classifier';
import { enrichWithAwaitingInput } from '../../shared/pianola/pianola-awaiting-detector';
import { maxRisk, rateRisk } from '../../shared/pianola/pianola-risk';
import {
	PIANOLA_DECISION_RECORD_MAX_BYTES,
	type PianolaDecisionLifecycle,
	type PianolaDecisionRecord,
	type PianolaDriveRecord,
} from '../../shared/pianola/storage';
import { generateUUID } from '../../shared/uuid';
import {
	composeCurrentTurn,
	nativeQuestionMessage,
	currentTurnMessages,
	sameCurrentTurnCursor,
} from '../../shared/currentTurn';
import { canonicalJson } from '../../shared/canonicalJson';
import { stripMarkdown } from '../../shared/markdown';
import {
	LAST_MESSAGE_CHANGED_REASON,
	PERSON_WRITING_REASON,
} from '../../shared/sessionHistoryMessages';
import { ASK_TOAST_TITLE } from '../../shared/pianola/ask-toast';
import { resolvePianolaScopeOwnership } from '../../shared/pianola/pianola-scope';
import type { PianolaMessage } from '../../shared/pianola/types';
import { ONLY_WATCHES, onlyWatches } from '../../shared/pianola/pianola-standing';

type NativeCallbacks = Partial<
	Pick<
		MessageHandlerCallbacks,
		'listDesktopSessions' | 'getStoredSessionHistory' | 'executeCommand' | 'notifyToast'
	>
>;
type DecisionStore = Parameters<typeof validatePianolaScopeDelivery>[2] &
	Partial<Pick<typeof defaultStore, 'appendDecisionAsync' | 'withScopeCheckpointLockAsync'>>;

/**
 * Reclassify the exact pending ask against its current transcript and native request. Throw
 * if identity, cursor, evidence or risk changed so a stale decision cannot answer a
 * different question.
 */
function currentAsk(callbacks: NativeCallbacks, record: PianolaDecisionRecord) {
	const cursor = record.lifecycle!.guard.cursor;
	const history = callbacks.getStoredSessionHistory?.(
		record.tabId,
		cursor.native
			? { currentTurn: true, currentTurnInterest: 'pianola', expectedCursor: cursor.native }
			: undefined
	);
	if (cursor.native) {
		if (!history?.currentTurn || !sameCurrentTurnCursor(history.currentTurn.cursor, cursor.native))
			throw new Error('Requesting native turn changed');
		history.messages = currentTurnMessages(composeCurrentTurn(history.currentTurn));
	}
	if (
		!history ||
		history.agentId !== record.agentId ||
		history.tabId !== record.tabId ||
		history.messages.length !== cursor.count ||
		history.messages.at(-1)?.id !== cursor.id ||
		(!cursor.native && history.messages.at(-1)?.content.length !== cursor.textLength)
	)
		throw new Error('Requesting transcript no longer matches the pending ask');
	const request = record.lifecycle!.guard.nativeQuestion;
	const observedRisk = cursor.native
		? maxRisk(history.currentTurn?.observedRisk ?? 'high', request?.observedRisk ?? 'low')
		: undefined;
	const turn = enrichWithAwaitingInput(
		request ? [...history.messages, nativeQuestionMessage(request)] : history.messages
	);
	// A driven turn need not ask anything. It only has to be the very turn that ended.
	const classification = record.drive
		? classifyTurnEnd(turn, observedRisk)
		: classifyMessages(turn, observedRisk);
	if (
		!classification ||
		(classification.kind === 'none' && !record.drive) ||
		classification.kind !== record.classification.kind ||
		classification.evidence.messageId !== record.classification.evidence.messageId ||
		classification.risk !== record.classification.risk ||
		(request && classification.questionText !== record.classification.questionText)
	)
		throw new Error('The requesting agent is no longer awaiting this answer');
	return { classification, messages: history.messages };
}

/**
 * Every message of Pianola's passes here, whoever wrote it, and once more right before it
 * starts a turn. The person's own answer is theirs to give in any standing.
 */
function requireSending(record: PianolaDecisionRecord, store: DecisionStore): void {
	if (record.lifecycle?.source.kind === 'human') return;
	const scope = store
		.readSupervisorTargets()
		.find(({ id }) => id === record.lifecycle?.guard.scopeId);
	if (!scope?.enabled || !scope.selection) throw new Error('Pianola is paused here');
	if (onlyWatches({ ...scope, selection: scope.selection })) throw new Error(ONLY_WATCHES);
}

/**
 * Deliver an already claimed decision after rechecking native authority and risk. Journal
 * accepted, rejected or unknown outcomes; transport uncertainty retains the hold and
 * requires reconciliation rather than resend.
 */
async function sendClaimedDecision(
	callbacks: NativeCallbacks,
	record: PianolaDecisionRecord,
	command: string,
	destination: { agentId: string; tabId: string },
	store: DecisionStore,
	/** The turn is only known from the stored chat, and this proves its ending instead. */
	stored?: { lastMessageId: string; assertCovered: () => void }
): Promise<PianolaScopeDeliveryResult> {
	const phase = record.lifecycle!.phase;
	const driven = !!record.drive && record.lifecycle!.source.kind === 'manager';
	const judged = !driven && (phase === 'judgment' || record.lifecycle!.source.kind === 'manager');
	let result: PianolaScopeDeliveryResult;
	let sent = false;
	let held = false;
	try {
		requireSending(record, store);
		const guard = record.lifecycle!.guard;
		const native = guard.cursor.native;
		const question = guard.nativeQuestion;
		if (question && phase === 'answer') {
			requireEncoreFeature(getSettingsStore(), 'pianola', 'PianolaDisabled');
			if (judged) requireJudgeAnswers();
			const snapshot = pianolaScopeSnapshotFromDesktop({
				success: true,
				...callbacks.listDesktopSessions?.(),
			});
			const { record: current } = validatePianolaScopeDelivery(guard, snapshot, store, false);
			if (
				current.deliveryStatus !== 'admitted' ||
				current.lifecycle?.phase !== 'answer' ||
				current.lifecycle.delivery !== 'intent' ||
				current.lifecycle.status === 'done' ||
				current.lifecycle.status === 'paused' ||
				canonicalJson(current.lifecycle.source) !== canonicalJson(record.lifecycle!.source)
			)
				throw new Error('Native question authority changed');
			const { classification } = currentAsk(callbacks, current);
			// Driven turns already passed decideTurn's coverage, irreversibility, and limit gates.
			if (!driven && (classification.risk === 'high' || rateRisk(command) === 'high'))
				throw new Error('Sensitive native question requires the human relay');
			sent = true;
			result = answerPendingQuestion(question, command)
				? { status: 'accepted' }
				: { status: 'rejected', error: 'Native question already closed or transport unavailable' };
		} else {
			if (!callbacks.executeCommand) throw new Error('Native send callback unavailable');
			if (native) {
				if (pianolaNewTabSpawns.isHeld(destination.agentId, destination.tabId))
					throw new Error('Decision destination already held');
				pianolaNewTabSpawns.hold(destination.agentId, destination.tabId);
				held = true;
				pianolaNewTabSpawns.arm(
					destination.agentId,
					destination.tabId,
					(boundaryId) => {
						requireEncoreFeature(getSettingsStore(), 'pianola', 'PianolaDisabled');
						requireSending(record, store);
						if (judged) requireJudgeAnswers();
						if (!boundaryId) throw new Error('Native decision reply boundary required');
						const snapshot = pianolaScopeSnapshotFromDesktop({
							success: true,
							...callbacks.listDesktopSessions?.(),
						});
						const recipient = snapshot.tabs.find(
							(tab) => tab.agentId === destination.agentId && tab.tabId === destination.tabId
						);
						if (
							!recipient ||
							recipient.paused ||
							recipient.busy ||
							recipient.consult ||
							recipient.ephemeral
						)
							throw new Error('Decision destination unavailable');
						const current = store.readDecisions().find((row) => row.id === record.id);
						if (
							!current?.lifecycle ||
							current.lifecycle.status === 'done' ||
							current.lifecycle.status === 'paused' ||
							current.lifecycle.phase !== phase ||
							// The scope worker wakes on this very claim and may already have
							// marked it `unknown`. That is an observation of our send in flight,
							// not a revocation: the claim itself is checked by source and status.
							!['intent', 'accepted', 'unknown'].includes(current.lifecycle.delivery) ||
							current.deliveryStatus !== 'admitted' ||
							canonicalJson(current.lifecycle.source) !== canonicalJson(record.lifecycle!.source)
						)
							throw new Error('Decision authority changed during delivery');
						if (stored) return stored.assertCovered();
						const appended = nativeCurrentTurns.assertDelivery(
							native,
							guard.cursor.count,
							destination.agentId === record.agentId && destination.tabId === record.tabId
								? boundaryId
								: undefined,
							command,
							guard.cursor.questionSignatures,
							record.classification.risk
						);
						if (appended) {
							const tab = snapshot.tabs.find(
								(tab) => tab.agentId === record.agentId && tab.tabId === record.tabId
							);
							if (!tab) throw new Error('Decision tab closed');
							tab.cursor = guard.cursor;
							tab.cursorAvailable = true;
						}
						const { scope } = validatePianolaScopeDelivery(guard, snapshot, store, false);
						// Switched to "only watch" while this was on its way: the last look decides.
						if (driven && scope.drive !== true)
							throw new Error('Pianola does not drive this agent any more');
						if (phase === 'answer' && record.decision.matchedRuleId) {
							const owner = snapshot.owners.find((owner) => owner.id === record.agentId)!;
							const allowed = decide(record.classification, store.readRules(), {
								agentId: record.agentId,
								tabId: record.tabId,
								projectPath: owner.cwd,
								groupId: owner.groupId,
							});
							if (
								allowed.action !== 'auto_answer' ||
								allowed.answer !== command ||
								allowed.matchedRuleId !== record.decision.matchedRuleId
							)
								throw new Error('Answer rule revoked during delivery');
						}
					},
					() => {},
					record.id,
					driven ? { captured() {}, notStarted() {}, yields: true } : undefined
				);
			}
			sent = true;
			const { accepted, reason } = await callbacks.executeCommand(
				destination.agentId,
				command,
				'ai',
				destination.tabId,
				false,
				undefined,
				true,
				undefined,
				undefined,
				true,
				...(native ? [record.id] : []),
				...(stored ? [stored.lastMessageId] : [])
			);
			if (!accepted && native)
				pianolaNewTabSpawns.cancelHold(destination.agentId, destination.tabId);
			result = accepted
				? { status: 'accepted' }
				: {
						status: 'rejected',
						error:
							reason === PERSON_WRITING_REASON
								? 'The person is writing in this chat'
								: reason === LAST_MESSAGE_CHANGED_REASON
									? 'The chat moved on'
									: 'Renderer refused the decision message',
					};
		}
	} catch (error) {
		if (!sent && held) pianolaNewTabSpawns.cancelHold(destination.agentId, destination.tabId);
		result = sent
			? {
					status: 'unknown',
					error: 'Native delivery receipt unavailable; reconcile before retrying',
				}
			: {
					status: 'rejected',
					error: error instanceof Error ? error.message : 'Native delivery refused',
				};
	}
	// A manager may already have answered while its handoff receipt was in flight.
	const current = store.readDecisions().find((candidate) => candidate.id === record.id);
	if (
		current?.lifecycle?.phase === phase &&
		current.lifecycle.status !== 'done' &&
		current.lifecycle.status !== 'paused' &&
		(current.lifecycle.delivery === 'intent' || current.lifecycle.delivery === 'unknown') &&
		canonicalJson(current.lifecycle.source) === canonicalJson(record.lifecycle!.source)
	) {
		const judgment = phase === 'judgment';
		const humanRetry = phase === 'answer' && current.lifecycle.source.kind === 'human';
		const next = updatePianolaDecision(
			current,
			{
				delivery: result.status,
				status:
					result.status === 'accepted' && judgment
						? 'mira_processing'
						: result.status === 'rejected' && (judgment || humanRetry)
							? 'waiting_human'
							: 'blocked',
				nextActor:
					result.status === 'accepted'
						? judgment
							? 'manager'
							: 'recipient'
						: result.status === 'rejected' && (judgment || humanRetry)
							? 'human'
							: 'operator',
				nextAction:
					result.status === 'accepted'
						? judgment
							? 'The manager resolves this decision or escalates it to the human'
							: 'Wait for recipient activity; an accepted send is not execution evidence'
						: result.status === 'rejected' && judgment
							? 'The manager could not receive the ask; decide the original question'
							: result.status === 'rejected'
								? 'The renderer refused the answer; inspect the recipient before retrying'
								: 'Reconcile the native receipt or recipient transcript; do not resend',
				...(judgment && result.status === 'accepted' ? { deadlineAt: Date.now() + 60_000 } : {}),
				...(phase === 'answer' &&
				record.lifecycle!.guard.nativeQuestion &&
				result.status === 'accepted'
					? {
							status: 'done',
							nextActor: 'none',
							nextAction: 'Native question response committed; provider execution is not asserted',
							acknowledgedAt: new Date().toISOString(),
						}
					: {}),
			},
			new Date().toISOString()
		);
		await (store.appendDecisionAsync ?? store.appendDecision)({
			...next,
			dispatched: phase === 'answer' && result.status === 'accepted',
			...(result.status === 'accepted' ? {} : { error: result.error }),
		});
	}
	return result;
}

/** Read at every use, so switching judge answers off applies to the very next one. */
export function requireJudgeAnswers(): void {
	if (!judgeAnswersAllowed(getSettingsStore().get(PIANOLA_JUDGE_ANSWERS_SETTING)))
		throw new Error('Judge answers are switched off; the question goes to the human');
}

/** An initial rule reply or manager handoff is admitted against its durable worker intent. */
export async function deliverPianolaScopeDecision(
	callbacks: NativeCallbacks,
	rawGuard: unknown,
	command: string,
	judgment: boolean,
	store: DecisionStore = defaultStore
): Promise<PianolaScopeDeliveryResult> {
	const snapshot = pianolaScopeSnapshotFromDesktop({
		success: true,
		...callbacks.listDesktopSessions?.(),
	});
	const checked = validatePianolaScopeDelivery(rawGuard, snapshot, store);
	let record = checked.record;
	if (!record.lifecycle || (!checked.guard.nativeQuestion && !callbacks.executeCommand))
		throw new Error('Native decision lifecycle unavailable');
	const { classification } = currentAsk(callbacks, record);
	if (judgment && record.drive) {
		if (checked.scope.drive !== true) throw new Error('Pianola does not drive this agent');
		const admit = (write: DecisionStore['writeScopeCheckpoint']): void =>
			void admitPianolaScopeReply(
				rawGuard,
				command,
				snapshot,
				{ ...store, writeScopeCheckpoint: write },
				true
			);
		if (store.withScopeCheckpointLockAsync)
			await store.withScopeCheckpointLockAsync(checked.scope.id, admit);
		else admit(store.writeScopeCheckpoint);
		// The claim is durable. Reading the turn takes a while, and nothing waits for it here.
		const claimed = store.readDecisions().find((candidate) => candidate.id === record.id)!;
		await (store.appendDecisionAsync ?? store.appendDecision)(
			updatePianolaDecision(
				claimed,
				{ delivery: 'accepted', deadlineAt: Date.now() + DRIVEN_DEADLINE_MS },
				new Date().toISOString()
			)
		);
		return { status: 'accepted' };
	}
	if (judgment) requireJudgeAnswers();
	if (classification.risk === 'high')
		throw new Error('High-risk decisions require an explicit human answer');
	let destination = { agentId: record.agentId, tabId: record.tabId };
	if (judgment) {
		const manager = snapshot.owners.find((owner) => owner.id === checked.scope.managerAgentId);
		const managerTab = snapshot.tabs.find(
			(tab) =>
				tab.agentId === manager?.id && !tab.paused && !tab.busy && !tab.consult && !tab.ephemeral
		);
		if (!manager || manager.remote || !managerTab || manager.id === record.agentId)
			throw new Error('Configured manager has no eligible native tab');
		destination = { agentId: manager.id, tabId: managerTab.tabId };
		record = updatePianolaDecision(
			record,
			{ managerTabId: managerTab.tabId },
			new Date().toISOString()
		);
		await (store.appendDecisionAsync ?? store.appendDecision)(record);
	}
	// Metadata persistence may yield under contention. Admission must re-read
	// native membership and the asking turn after that wait.
	const admissionSnapshot = pianolaScopeSnapshotFromDesktop({
		success: true,
		...callbacks.listDesktopSessions?.(),
	});
	currentAsk(callbacks, record);
	admitPianolaScopeReply(rawGuard, command, admissionSnapshot, store, judgment);
	return sendClaimedDecision(callbacks, record, command, destination, store);
}

/**
 * The human closes an ask without replying. Nothing is sent, so no census or
 * cursor check applies; an answer whose delivery is uncertain cannot be closed
 * this way, because the recipient may still act on it.
 */
async function dismissPianolaDecision(
	request: Record<string, unknown>,
	actor: PianolaDecisionActor,
	store: DecisionStore
): Promise<PianolaScopeDeliveryResult> {
	if (actor.kind !== 'human') throw new Error('Only the human may dismiss an ask');
	if (request.answer !== undefined || request.escalation !== undefined)
		throw new Error('A dismissed ask carries no answer');
	const record = store.readDecisions().find((candidate) => candidate.id === request.decisionId);
	const life = record?.lifecycle;
	if (!record || !isDismissible(record))
		throw new Error(
			!record || record.dryRun || life?.status === 'done' || life?.acknowledgedAt
				? 'Decision is no longer pending'
				: 'An answer to this ask is already on its way'
		);
	const now = new Date().toISOString();
	if (!life) {
		await (store.appendDecisionAsync ?? store.appendDecision)({
			...record,
			decision: { action: 'ignore', matchedRuleId: null, reason: PIANOLA_DISMISSED_ACTION },
		});
		return { status: 'accepted' };
	}
	await (store.appendDecisionAsync ?? store.appendDecision)(
		updatePianolaDecision(
			record,
			{
				status: 'done',
				nextActor: 'none',
				nextAction: PIANOLA_DISMISSED_ACTION,
				source: { kind: 'human', actorId: actor.actorId, timestamp: now },
			},
			now
		)
	);
	return { status: 'accepted' };
}

/** What the driver needs to read a handed-over turn. Throws once the turn has moved on. */
export function readDrivenTurn(
	callbacks: NativeCallbacks,
	record: PianolaDecisionRecord,
	store: DecisionStore = defaultStore
) {
	const snapshot = pianolaScopeSnapshotFromDesktop({
		success: true,
		...callbacks.listDesktopSessions?.(),
	});
	const { scope } = validatePianolaScopeDelivery(record.lifecycle!.guard, snapshot, store, false);
	if (scope.drive !== true) throw new Error('Pianola does not drive this agent any more');
	const { classification, messages } = currentAsk(callbacks, record);
	return {
		messages,
		observedHigh: classification.risk === 'high',
		owners: new Map(snapshot.owners.map((owner) => [owner.id, owner])),
	};
}

/** Throws unless Pianola drives this chat now and nothing runs in it. */
function assertStoredTurnCovered(
	callbacks: NativeCallbacks,
	record: PianolaDecisionRecord,
	store: DecisionStore
): PianolaScopeSnapshot {
	const snapshot = pianolaScopeSnapshotFromDesktop({
		success: true,
		...callbacks.listDesktopSessions?.(),
	});
	const { guard } = record.lifecycle!;
	const targets = store.readSupervisorTargets();
	const list = targets.find(({ id }) => id === guard.scopeId);
	const tab = snapshot.tabs.find(
		(entry) => entry.agentId === record.agentId && entry.tabId === record.tabId
	);
	if (!list?.enabled || list.drive !== true || !tab || tab.busy || tab.paused)
		throw new Error('Pianola does not drive this agent now');
	const owned = resolvePianolaScopeOwnership(
		tab,
		snapshot.owners,
		targets.flatMap((target) =>
			target.selection && target.managerAgentId
				? [{ ...target, selection: target.selection, managerAgentId: target.managerAgentId }]
				: []
		),
		targets.filter((target) => target.kind === 'watch')
	);
	if (owned.kind !== 'scope' || owned.scopeId !== guard.scopeId)
		throw new Error('Pianola does not cover this agent any more');
	return snapshot;
}

/**
 * The same after a restart or a pause, when the live record of the turn is gone. It comes
 * from the stored chat, and only while that still ends with the very row it was handed over
 * with.
 */
export function readStoredTurn(
	callbacks: NativeCallbacks,
	record: PianolaDecisionRecord,
	store: DecisionStore = defaultStore
): ReturnType<typeof readDrivenTurn> {
	const snapshot = assertStoredTurnCovered(callbacks, record, store);
	const rows = callbacks.getStoredSessionHistory?.(record.tabId)?.messages ?? [];
	if (rows.at(-1)?.id !== record.lifecycle!.guard.cursor.id) throw new Error('The chat moved on');
	return {
		messages: rows.slice(rows.map(({ role }) => role).lastIndexOf('user')) as PianolaMessage[],
		observedHigh: record.classification.risk === 'high',
		owners: new Map(snapshot.owners.map((owner) => [owner.id, owner])),
	};
}

/** Whether another decision answered, or may have answered, the message this one is about. */
const answeredElsewhere = (record: PianolaDecisionRecord, store: DecisionStore): boolean =>
	store
		.readDecisions()
		.some(
			(candidate) =>
				candidate.id !== record.id &&
				candidate.agentId === record.agentId &&
				candidate.tabId === record.tabId &&
				candidate.classification.evidence.messageId === record.lifecycle!.guard.messageId &&
				!candidate.dryRun &&
				candidate.lifecycle?.delivery !== 'rejected' &&
				(candidate.dispatched || candidate.deliveryStatus === 'admitted')
		);

/** The durable claim of an answer. It is written before anything is sent, and never twice. */
const claimOf = (
	record: PianolaDecisionRecord,
	answer: string,
	reason: string,
	life: Partial<PianolaDecisionLifecycle>,
	now: string
): PianolaDecisionRecord =>
	updatePianolaDecision(
		{
			...record,
			decision: { action: 'auto_answer', answer, matchedRuleId: null, reason },
			dispatched: false,
			deliveryStatus: 'admitted',
		},
		{
			phase: 'answer',
			delivery: 'intent',
			status: 'blocked',
			nextActor: 'operator',
			nextAction: 'Await the native answer receipt',
			...life,
		},
		now
	);

/**
 * Answer a turn that was handed over before a restart or a pause. The claim is durable
 * before anything is sent, so a message whose fate is unknown is never sent again. That
 * nobody wrote meanwhile is proved where the message is written: the chat takes it only
 * while its last row is still the one that this answers.
 */
export async function answerStoredTurn(
	callbacks: NativeCallbacks,
	decisionId: string,
	message: string,
	drive: PianolaDriveRecord,
	store: DecisionStore = defaultStore
): Promise<PianolaScopeDeliveryResult> {
	const record = store.readDecisions().find(({ id }) => id === decisionId);
	const life = record?.lifecycle;
	if (
		!record ||
		!life ||
		record.drive?.outcome !== 'reading' ||
		life.status !== 'mira_processing' ||
		life.phase !== 'judgment'
	)
		throw new Error('Decision is no longer pending');
	if (answeredElsewhere(record, store))
		throw new Error('Another decision already claimed this ask');
	readStoredTurn(callbacks, record, store);
	const now = new Date().toISOString();
	const intent = claimOf(
		{ ...record, drive },
		message,
		drive.reason,
		{ source: { kind: 'manager', actorId: life.managerAgentId, timestamp: now } },
		now
	);
	// No await between the last look and the claim.
	store.appendDecision(intent);
	return sendClaimedDecision(
		callbacks,
		intent,
		message,
		{ agentId: record.agentId, tabId: record.tabId },
		store,
		{
			lastMessageId: life.guard.cursor.id,
			assertCovered: () => void assertStoredTurnCovered(callbacks, record, store),
		}
	);
}

/** The actor is supplied by the native transport, never by an answer's text. */
export async function resolvePianolaDecision(
	callbacks: NativeCallbacks,
	raw: unknown,
	actor: PianolaDecisionActor | { kind: 'driver'; drive: PianolaDriveRecord },
	store: DecisionStore = defaultStore
): Promise<PianolaScopeDeliveryResult> {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw))
		throw new Error('Invalid decision resolution');
	const request = raw as Record<string, unknown>;
	if (request.dismiss === true) {
		if (actor.kind === 'driver') throw new Error('Only the human may dismiss an ask');
		return dismissPianolaDecision(request, actor, store);
	}
	if (
		typeof request.decisionId !== 'string' ||
		(typeof request.answer === 'string') === (typeof request.escalation === 'string')
	)
		throw new Error('Specify exactly one answer or concrete human escalation');
	const text = (request.answer ?? request.escalation) as string;
	if (!text.trim() || text.length > 8000)
		throw new Error('Decision text must contain 1-8000 characters');
	const record = store.readDecisions().find((candidate) => candidate.id === request.decisionId);
	const life = record?.lifecycle;
	if (!record || !life || record.dryRun || life.status === 'done' || life.acknowledgedAt)
		throw new Error('Decision is no longer pending');
	if (answeredElsewhere(record, store))
		throw new Error('Another decision already claimed this ask');
	// An uncertain ANSWER can already be on the recipient. A judgment handoff
	// may be reconciled by a reply from the exact manager/tab it was sent to.
	if (
		life.phase === 'answer' &&
		life.delivery !== 'rejected' &&
		(record.deliveryStatus === 'admitted' || life.delivery !== 'not_sent')
	)
		throw new Error('Answer already claimed; reconcile delivery instead of resending');
	const { drive } = actor.kind === 'driver' ? actor : { drive: undefined };
	if (actor.kind === 'driver' && (!record.drive || life.phase !== 'judgment'))
		throw new Error('This turn is not being driven');
	if (
		actor.kind === 'manager' &&
		(actor.agentId !== life.managerAgentId ||
			actor.tabId !== life.managerTabId ||
			life.phase !== 'judgment' ||
			life.status === 'waiting_human')
	)
		throw new Error('Only the assigned manager tab may resolve its pending handoff');
	const snapshot = pianolaScopeSnapshotFromDesktop({
		success: true,
		...callbacks.listDesktopSessions?.(),
	});
	const { checkpoint, saved, scope } = validatePianolaScopeDelivery(
		life.guard,
		snapshot,
		store,
		false
	);
	if (scope.managerAgentId !== life.managerAgentId) throw new Error('Decision manager changed');
	if (drive && scope.drive !== true) throw new Error('Pianola does not drive this agent any more');
	// Refused before it is claimed, so that the question stays open for the person.
	if (actor.kind !== 'human' && request.answer !== undefined && onlyWatches(scope))
		throw new Error(ONLY_WATCHES);
	if (actor.kind === 'manager') {
		const managerTab = snapshot.tabs.find(
			(tab) => tab.agentId === actor.agentId && tab.tabId === actor.tabId
		);
		if (
			!managerTab ||
			managerTab.paused ||
			managerTab.consult ||
			managerTab.ephemeral ||
			snapshot.owners.find((owner) => owner.id === actor.agentId)?.remote !== false
		)
			throw new Error('Assigned manager tab is no longer eligible');
		if (
			request.answer !== undefined &&
			autoDriveOwnsAsk(
				snapshot.owners.find((owner) => owner.id === record.agentId),
				life.guard.nativeQuestion
			)
		)
			throw new Error(AUTO_DRIVE_ANSWERS_REASON);
	}
	const { classification, messages } = currentAsk(callbacks, record);
	if (
		actor.kind === 'manager' &&
		(classification.risk === 'high' || rateRisk(text) === 'high') &&
		request.answer !== undefined
	)
		throw new Error('Sensitive answers require the human');
	const now = new Date().toISOString();
	const source =
		actor.kind === 'manager'
			? { kind: 'manager' as const, actorId: actor.agentId, tabId: actor.tabId, timestamp: now }
			: actor.kind === 'driver'
				? { kind: 'manager' as const, actorId: life.managerAgentId, timestamp: now }
				: { kind: 'human' as const, actorId: actor.actorId, timestamp: now };
	const groupId = snapshot.owners.find((owner) => owner.id === record.agentId)?.groupId ?? null;
	if (request.escalation !== undefined) {
		await (store.appendDecisionAsync ?? store.appendDecision)(
			updatePianolaDecision(
				{ ...record, decision: { action: 'escalate', matchedRuleId: null, reason: text } },
				{
					status: 'waiting_human',
					nextActor: 'human',
					nextAction: text,
					source,
					groupId,
				},
				now
			)
		);
		await callbacks.notifyToast?.({
			title: ASK_TOAST_TITLE.waiting,
			message: stripMarkdown(classification.topic) || text,
			color: classification.risk === 'high' ? 'red' : 'orange',
			dismissible: classification.risk === 'high',
			sessionId: record.agentId,
			tabId: record.tabId,
			clickAction: { kind: 'jump-session', sessionId: record.agentId, tabId: record.tabId },
		});
		return { status: 'accepted' };
	}
	if (!life.guard.nativeQuestion && !callbacks.executeCommand)
		throw new Error('Native send callback unavailable');
	// The turn just verified, not the saved chat: saving trails a fast answer by seconds.
	const question = messages.find((message) => message.id === life.guard.messageId);
	const owner = snapshot.owners.find((candidate) => candidate.id === record.agentId);
	const humanEvidence =
		actor.kind === 'human' &&
		actor.principal === 'owner' &&
		question &&
		question.content.trim() &&
		question.content.length <= 8000 &&
		Number.isFinite(Date.parse(question.timestamp)) &&
		owner?.groupId !== undefined
			? {
					version: 1 as const,
					sourceKind: 'native-human-resolution' as const,
					principal: 'owner' as const,
					actorId: actor.actorId,
					agentId: record.agentId,
					groupId: owner.groupId,
					tabId: record.tabId,
					questionMessageId: question.id,
					answerMessageId: generateUUID(),
					askedAt: question.timestamp,
					answeredAt: now,
					question: question.content,
					answer: text,
					action: null,
					conditions: null,
				}
			: undefined;
	const intent = claimOf(
		{ ...record, classification, humanEvidence, ...(drive ? { drive } : {}) },
		text,
		drive
			? drive.reason
			: actor.kind === 'manager'
				? 'Controlled manager answer'
				: 'Explicit human answer',
		{ source, groupId },
		now
	);
	// Evidence must never make an otherwise valid answer exceed the audit budget.
	if (Buffer.byteLength(JSON.stringify(intent), 'utf-8') > PIANOLA_DECISION_RECORD_MAX_BYTES)
		delete intent.humanEvidence;
	const claimIn = (
		held: Pick<ReturnType<typeof validatePianolaScopeDelivery>, 'checkpoint' | 'saved'>,
		write: DecisionStore['writeScopeCheckpoint']
	): void => {
		store.appendDecision(intent);
		held.saved.unresolvedIntent = {
			decisionId: record.id,
			messageId: life.guard.messageId,
			admitted: true,
		};
		write(held.checkpoint);
	};
	// Many driven turns end at once, and the worker writes the same checkpoint. The claim
	// waits for its lock there, so that it is never left half made.
	if (drive && store.withScopeCheckpointLockAsync)
		await store.withScopeCheckpointLockAsync(scope.id, (write) =>
			claimIn(
				validatePianolaScopeDelivery(
					life.guard,
					pianolaScopeSnapshotFromDesktop({ success: true, ...callbacks.listDesktopSessions?.() }),
					store,
					false
				),
				write
			)
		);
	// No await between revalidation and the durable claim. Duplicate callbacks
	// see this claim before they can reach the renderer.
	else claimIn({ checkpoint, saved }, store.writeScopeCheckpoint);
	return sendClaimedDecision(
		callbacks,
		intent,
		text,
		{ agentId: record.agentId, tabId: record.tabId },
		store
	);
}
