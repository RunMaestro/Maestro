import type { ManagedQueueRoutingProgress } from '../../shared/crossAgentTypes';
import {
	formatConsultedAgentNames,
	buildConsultPendingNote,
	buildHandoffPendingNote,
	buildConsultReplyContext,
	buildConsultFirstContext,
} from '../../shared/crossAgentContext';
export {
	formatConsultReplies,
	formatConsultedAgentNames,
	buildConsultPendingNote,
	buildHandoffPendingNote,
	buildConsultReplyContext,
	buildConsultFirstContext,
} from '../../shared/crossAgentContext';
/**
 * crossAgentConsultHold - a turn that consults another agent does not finish
 * until the consult has answered.
 *
 * A message that `@mentions` another agent mid-sentence ("work with @Backend on
 * this") is answered by BOTH agents: the mentioned one through a consult, and
 * this one through its own turn. The two used to run blind to each other - the
 * local turn never learned a consult was running, wrote its final answer alone
 * (once concluding the mentioned agent did not exist and redoing its work by
 * hand), and the reply streamed into the transcript after the fact where the
 * local agent never saw it.
 *
 * The contract now has two halves, both enforced by Maestro rather than left to
 * the agent's good behaviour:
 *
 * 1. The local turn starts at once, in parallel with the consult, carrying an
 *    agent-only note (`cross-agent-consult-pending`): the consult is already
 *    running, do your share of the work, do NOT write the final answer yet.
 * 2. A HOLD item goes to the head of the execution queue, marked
 *    `awaitingConsult`. It is a barrier for its tab: not runnable itself, and no
 *    later item for that tab may overtake it, so nothing the user queues there
 *    can slip in between the turn and its conclusion. As each consult settles
 *    its reply is recorded on the hold; when the last one lands the hold becomes
 *    an ordinary message carrying every reply verbatim (`agentContext`, wrapped
 *    in `cross-agent-consult-reply`), and the queue drain delivers it as the
 *    continuation in which the agent writes its final answer.
 *
 * A consult the user asked to run FIRST ("check with @Backend first") rides the
 * same hold with `deferred` set: no local turn starts at all, the hold carries
 * the unanswered message, and its release IS the turn that answers it (prompt
 * `cross-agent-consult-first`). The hand-off note for the opposite order lives
 * here too (`withHandoffPendingNote`); the hand-off itself is
 * `crossAgentHandoff`.
 *
 * Settlement is keyed on (source agent, source tab, target agent) - fields every
 * response chunk carries - rather than a request id, so a hold still settles
 * after a web-desktop reload drops the renderer's request bookkeeping. A
 * consult the user STOPPED removes the hold: Stop means stop, and a
 * continuation that resumed the conversation anyway would ignore it.
 */

import type {
	AITab,
	ConsultHold,
	ConsultHoldReply,
	ConsultHoldTarget,
	QueuedItem,
	Session,
} from '../types';
import type { ConsultChain } from '../../shared/consultBudget';
import { useSessionStore, updateSessionWith } from '../stores/sessionStore';
import { useAgentStore } from '../stores/agentStore';
import { getManagedQueueHandoffReleaser } from './managedQueueHandoffRegistry';
import { getTabDisplayName } from '../utils/tabHelpers';
import {
	captureQueuedTurnSettings,
	queuedSettingsFromOtherProvider,
} from '../utils/providerTabSessions';
import {
	queuedItemRunsReadOnly,
	type QueuedTurnOverrideFields,
} from '../../shared/queuedTurnSettings';
import { generateId } from '../utils/ids';
import { getPrompt, loadPromptIds } from './promptCache';

// ============================================================================
// Prompts
// ============================================================================

const CROSS_AGENT_CONSULT_PROMPT_IDS = [
	'cross-agent-consult-pending',
	'cross-agent-consult-reply',
	'cross-agent-consult-first',
	'cross-agent-handoff-pending',
] as const;

/**
 * Load every cross-agent turn prompt (editable in Settings -> Maestro Prompts):
 * the parallel consult's pending note and reply, the consult-first turn, and
 * the hand-off note.
 */
export async function loadCrossAgentConsultPrompts(force = false): Promise<void> {
	await loadPromptIds(CROSS_AGENT_CONSULT_PROMPT_IDS, force);
}

// ============================================================================
// Pure helpers
// ============================================================================

/**
 * Append the pending note to a prompt about to be spawned. A no-op when the
 * prompt has not loaded (a test harness, a bridge-less window) rather than
 * sending a note with its placeholders still in it.
 */
export function withConsultPendingNote(prompt: string, targets: ConsultHoldTarget[]): string {
	const note = consultPendingNoteText(targets);
	return note ? `${prompt}\n\n---\n\n${note}` : prompt;
}

/** The pending note alone, or undefined when nothing is consulted or the prompt has not loaded. */
export function consultPendingNoteText(targets: ConsultHoldTarget[]): string | undefined {
	const pendingNoteTemplate = getPrompt('cross-agent-consult-pending');
	if (targets.length === 0 || !pendingNoteTemplate) return undefined;
	return buildConsultPendingNote(
		pendingNoteTemplate,
		targets.map((t) => t.targetAgentName)
	);
}

/**
 * Append the hand-off note to a prompt about to be spawned, so the agent knows
 * its final answer is forwarded and writes it to stand alone. A no-op when
 * nothing is handed off or the prompt has not loaded.
 */
export function withHandoffPendingNote(prompt: string, targets: ConsultHoldTarget[]): string {
	const note = handoffPendingNoteText(targets);
	return note ? `${prompt}\n\n---\n\n${note}` : prompt;
}

/** The hand-off note alone, or undefined when nothing is handed off or the prompt has not loaded. */
export function handoffPendingNoteText(targets: ConsultHoldTarget[]): string | undefined {
	const handoffNoteTemplate = getPrompt('cross-agent-handoff-pending');
	if (targets.length === 0 || !handoffNoteTemplate) return undefined;
	return buildHandoffPendingNote(
		handoffNoteTemplate,
		targets.map((t) => t.targetAgentName)
	);
}

/** What the hold reads as in the queue while it waits. */
export function consultHoldWaitingText(targets: ConsultHoldTarget[], deferred = false): string {
	const names = formatConsultedAgentNames(targets.map((t) => t.targetAgentName));
	return deferred
		? `Waiting for ${names} to reply before answering.`
		: `Waiting for ${names} to reply before finishing this answer.`;
}

/**
 * What the released hold reads as - in the queue, and as the user bubble once it
 * runs. The replies themselves are NOT repeated here: they already sit in the
 * transcript as the consult's own bubble, and ride to the agent in `agentContext`.
 */
export function consultHoldReleasedText(replies: ConsultHoldReply[], deferred = false): string {
	const answered = replies.filter((r) => !r.error).map((r) => r.targetAgentName);
	const failed = replies.filter((r) => r.error).map((r) => r.targetAgentName);
	const parts: string[] = [];
	if (answered.length > 0) {
		parts.push(`${formatConsultedAgentNames(answered)} replied.`);
	}
	if (failed.length > 0) {
		parts.push(`${formatConsultedAgentNames(failed)} could not respond.`);
	}
	parts.push(
		deferred ? 'Answer the message with what came back.' : 'Finish your answer with what came back.'
	);
	return parts.join(' ');
}

/**
 * The settings a queued message was codified with when the user sent it (model, effort,
 * read-only, save to History). The hold of its consult carries them, and so does the turn the
 * hold releases into, so a message queued read-only or on a model runs that way when the replies
 * are in, whatever the tab is set to by then.
 *
 * A message whose consult runs FIRST is that same message parked again, so its hold keeps `id`
 * too: its turn is still recognised as the queued message's when it starts.
 */
export type ConsultHoldSettings = Pick<
	QueuedTurnOverrideFields,
	'readOnlyMode' | 'turnReadOnly' | 'turnSettings' | 'turnSaveToHistory'
> &
	Partial<Pick<QueuedItem, 'id'>>;

/**
 * Build the hold item for one source tab. `settings` are the queued message's own (a drain);
 * with none (a message sent at once), the tab's current settings are the ones it was sent with.
 */
export function buildConsultHoldItem(opts: {
	session: Session;
	tab: AITab;
	targets: ConsultHoldTarget[];
	/** The unanswered message, for a consult that runs FIRST. */
	deferred?: ConsultHold['deferred'];
	/**
	 * The held turn's own place in a consult chain, when another agent's
	 * `maestro-cli dispatch` started it. The hold releases into a NEW spawn, and
	 * without this that spawn would root a fresh chain with a fresh budget.
	 */
	consultChain?: ConsultChain;
	settings?: ConsultHoldSettings;
}): QueuedItem {
	const { session, tab, targets, deferred, consultChain, settings } = opts;
	return {
		id: (deferred && settings?.id) || generateId(),
		timestamp: Date.now(),
		tabId: tab.id,
		type: 'message',
		text: consultHoldWaitingText(targets, !!deferred),
		tabName: getTabDisplayName(tab, session.agentSessionId),
		readOnlyMode: queuedItemRunsReadOnly(settings, tab),
		// The provider-translation rule is applied here, by the queued message's id: settings
		// frozen on a provider the agent left give way to the tab's.
		turnSettings:
			settings?.turnSettings && !queuedSettingsFromOtherProvider(settings, session)
				? settings.turnSettings
				: captureQueuedTurnSettings(tab, session),
		...(typeof settings?.turnReadOnly === 'boolean' && { turnReadOnly: settings.turnReadOnly }),
		...(typeof settings?.turnSaveToHistory === 'boolean' && {
			turnSaveToHistory: settings.turnSaveToHistory,
		}),
		awaitingConsult: { pending: [...targets], replies: [], ...(deferred && { deferred }) },
		...(consultChain && { consultChain }),
	};
}

/** One consult reaching its end, as reported by a terminal response chunk. */
export interface ConsultSettlement {
	sourceSessionId: string;
	sourceTabId: string;
	targetSessionId: string;
	targetAgentName?: string;
	text: string;
	error?: string;
	canceled?: boolean;
}

/**
 * Record one settled consult on the matching hold in `queue`. Returns the queue
 * unchanged (same reference) when no hold is waiting on this target, which makes
 * settling idempotent - a consult that settles twice, or one that was never
 * held (a `maestro-cli ask`, a leading mention), changes nothing.
 *
 * - canceled: the hold is removed. The user pressed Stop.
 * - otherwise: the reply moves from `pending` to `replies`; once nothing is
 *   pending the hold is released into a runnable continuation. A consult-first
 *   hold releases into the turn that answers the deferred message instead.
 */
export function settleConsultInQueue(
	queue: QueuedItem[],
	settlement: ConsultSettlement,
	template: string,
	firstTemplate: string = getPrompt('cross-agent-consult-first')
): QueuedItem[] {
	const index = queue.findIndex(
		(item) =>
			item.tabId === settlement.sourceTabId &&
			!!item.awaitingConsult?.pending.some((p) => p.targetSessionId === settlement.targetSessionId)
	);
	if (index < 0) return queue;

	if (settlement.canceled) {
		return [...queue.slice(0, index), ...queue.slice(index + 1)];
	}

	const item = queue[index];
	const hold = item.awaitingConsult as ConsultHold;
	const target = hold.pending.find((p) => p.targetSessionId === settlement.targetSessionId)!;
	const reply: ConsultHoldReply = {
		targetSessionId: target.targetSessionId,
		targetAgentName: target.targetAgentName || settlement.targetAgentName || 'another agent',
		text: settlement.text,
		...(settlement.error ? { error: settlement.error } : {}),
	};
	const pending = hold.pending.filter((p) => p.targetSessionId !== settlement.targetSessionId);
	const replies = [...hold.replies, reply];

	let next: QueuedItem;
	if (pending.length > 0) {
		next = { ...item, awaitingConsult: { ...hold, pending, replies } };
	} else if (hold.deferred) {
		const { awaitingConsult: _released, ...rest } = item;
		const images = hold.deferred.images ?? [];
		next = {
			...rest,
			text: consultHoldReleasedText(replies, true),
			agentContext: buildConsultFirstContext(firstTemplate, replies, hold.deferred.message),
			...(images.length > 0 && { images }),
		};
	} else {
		const { awaitingConsult: _released, ...rest } = item;
		next = {
			...rest,
			text: consultHoldReleasedText(replies),
			agentContext: buildConsultReplyContext(template, replies),
		};
	}
	return queue.map((q, i) => (i === index ? next : q));
}

/** Why a consult that was still running at shutdown never answered. */
export const CONSULT_INTERRUPTED_BY_RESTART =
	'The consult was interrupted: Maestro restarted before this agent replied.';

/**
 * Settle every still-pending consult in `queue` as interrupted. For a cold
 * start of the desktop app, where no consult process survived: a hold left
 * waiting would block its tab forever. Releasing it instead hands the agent
 * whatever DID come back plus an honest note about what did not, so it can
 * still finish its answer. Returns the queue unchanged (same reference) when
 * nothing is held.
 */
export function interruptConsultHolds(
	queue: QueuedItem[],
	template: string = getPrompt('cross-agent-consult-reply')
): QueuedItem[] {
	let next = queue;
	for (const item of queue) {
		for (const target of item.awaitingConsult?.pending ?? []) {
			next = settleConsultInQueue(
				next,
				{
					sourceSessionId: '',
					sourceTabId: item.tabId,
					targetSessionId: target.targetSessionId,
					text: '',
					error: CONSULT_INTERRUPTED_BY_RESTART,
				},
				template
			);
		}
	}
	return next;
}

// ============================================================================
// Store-bound
// ============================================================================

/**
 * Resolve the consulted agents' display names from the live store. A target
 * that no longer exists keeps its id with a placeholder name: its consult will
 * still settle (as an error), and the hold must be waiting on it to release.
 */
export function resolveConsultTargets(targetSessionIds: string[]): ConsultHoldTarget[] {
	const sessions = useSessionStore.getState().sessions;
	return targetSessionIds.map((targetSessionId) => ({
		targetSessionId,
		targetAgentName: sessions.find((s) => s.id === targetSessionId)?.name ?? 'another agent',
	}));
}

/**
 * Make a queued message's transcript card permanent. The parked message keeps its
 * queue id, and a dispatch that fails removes every card stamped with that id:
 * without this, a failed resume would take the user's question out of the
 * transcript along with its own card.
 */
function keepQueuedCard<T extends Pick<AITab, 'logs'>>(tab: T, queueItemId: string): T {
	if (!tab.logs.some((log) => log.queuedItemId === queueItemId)) return tab;
	return {
		...tab,
		logs: tab.logs.map((log) =>
			log.queuedItemId === queueItemId ? { ...log, queuedItemId: undefined } : log
		),
	};
}

/**
 * A hold that keeps its message's queue id but took the tab's settings (the message was queued on
 * a provider the agent has left) no longer belongs to that provider. Without this, the drain reads
 * the old mark, discards the hold's settings, and runs whatever the tab is on when it resumes.
 */
function withoutLeftProviderMark(
	session: Session,
	holdId: string,
	settings: ConsultHoldSettings | undefined
): Session {
	if (settings?.id !== holdId || !queuedSettingsFromOtherProvider(settings, session)) {
		return session;
	}
	const { [holdId]: _left, ...origins } = session.providerTranslationQueuedOrigins ?? {};
	return { ...session, providerTranslationQueuedOrigins: origins };
}

/**
 * Put a hold for `tabId` at the head of the agent's queue. Called as the turn
 * dispatches, so everything already in the queue was queued AFTER this turn and
 * belongs behind its conclusion.
 */
export function holdTurnForConsults(
	sessionId: string,
	tabId: string,
	targets: ConsultHoldTarget[],
	options: {
		deferred?: ConsultHold['deferred'];
		consultChain?: ConsultChain;
		settings?: ConsultHoldSettings;
	} = {}
): void {
	if (targets.length === 0) return;
	updateSessionWith(sessionId, (session) => {
		const tab = session.aiTabs.find((t) => t.id === tabId);
		if (!tab) return session;
		const hold = buildConsultHoldItem({ session, tab, targets, ...options });
		return {
			...withoutLeftProviderMark(session, hold.id, options.settings),
			aiTabs: session.aiTabs.map((t) => (t.id === tabId ? keepQueuedCard(t, hold.id) : t)),
			executionQueue: [hold, ...(session.executionQueue ?? [])],
		};
	});
}

/** Record a settled consult on the source agent's queue (no-op when not held). */
export function settleConsultHold(settlement: ConsultSettlement): void {
	const session = useSessionStore
		.getState()
		.sessions.find((s) => s.id === settlement.sourceSessionId);
	if (!session) return;
	const queue = session.executionQueue ?? [];
	const replyTemplate = getPrompt('cross-agent-consult-reply');
	if (settleConsultInQueue(queue, settlement, replyTemplate) === queue) return;
	// Re-run inside the updater against the live queue, so a concurrent write
	// between the probe above and this update cannot be overwritten.
	updateSessionWith(settlement.sourceSessionId, (s) => {
		const executionQueue = settleConsultInQueue(s.executionQueue ?? [], settlement, replyTemplate);
		return executionQueue === s.executionQueue ? s : { ...s, executionQueue };
	});
}

/** The host's native aggregate releases the original managed queue barrier.
 * Consult chunks never convert it to an unmanaged agentContext continuation. */
export async function settleManagedQueue(
	result: ManagedQueueRoutingProgress & {
		sourceSessionId: string;
		sourceTabId: string;
		dispatchId: string;
	}
): Promise<void> {
	if (result.handoff) {
		await getManagedQueueHandoffReleaser()?.(result.sourceSessionId, result.sourceTabId, {
			failed: result.failed,
			managedQueue: { dispatchId: result.dispatchId, ...result.handoff },
		});
		return;
	}
	if (result.continuationStepId) {
		const item = useSessionStore
			.getState()
			.sessions.find((s) => s.id === result.sourceSessionId)
			?.executionQueue.find(
				(row) =>
					row.id === result.dispatchId &&
					row.pendingAdmissionId === result.dispatchId &&
					row.tabId === result.sourceTabId
			);
		if (!item) return;
		await useAgentStore.getState().processQueuedItem(result.sourceSessionId, item, {
			conductorProfile: '',
			customAICommands: [],
			speckitCommands: [],
			openspecCommands: [],
			managedStepId: result.continuationStepId,
		});
		return;
	}
	updateSessionWith(result.sourceSessionId, (session) => {
		const item = session.executionQueue.find(
			(row) =>
				row.id === result.dispatchId &&
				row.pendingAdmissionId === result.dispatchId &&
				row.tabId === result.sourceTabId
		);
		if (!item) return session;
		return {
			...session,
			executionQueue: session.executionQueue.filter((row) => row.id !== item.id),
		};
	});
}
