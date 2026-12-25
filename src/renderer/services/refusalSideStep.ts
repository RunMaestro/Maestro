/**
 * refusalSideStep - what Maestro does to a tab when its model refuses a message
 * and the user has automatic refusal side-stepping on (Settings > Models >
 * System Two).
 *
 * `retryStore` drives the recovery: it waits for the refused turn to exit, takes
 * the exchange out, and sends the message again. This module owns the pieces it
 * needs: whether a tab's refusal can be side-stepped and on what, the removal of
 * the refused exchange from the provider session and the transcript, and the
 * pill that says it happened.
 *
 * The message is asked again with per-turn settings, so the tab never leaves its
 * own model and the next message needs nothing switched back.
 */

import { modelMapSlotLabel } from '../../shared/local-models/model-map';
import { REFUSAL_LOG_CONTEXT, type ModelRefusal } from '../../shared/modelRefusal';
import {
	planRefusalSideStep,
	refusalContextMisfit,
	refusalExcerptBudget,
	refusalTargetContextWindow,
} from '../../shared/refusalSideStep';
import {
	selectRelevantContext,
	type ContextMessage,
	type RelevantContext,
} from '../../shared/relevantContext';
import { runningTurnMessageIndex } from '../../shared/maestro-lib/agents/rules';
import { messageDeletionSpan } from '../../shared/messageDeletion';
import { useAgentStore } from '../stores/agentStore';
import { getSessionAiTab, getSessionById, updateAiTab } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import type { AITab, LogEntry, QueuedItem, QueuedTurnSettings, Session } from '../types';
import { readTabContextUsage } from '../utils/contextUsage';
import { generateId } from '../utils/ids';
import { isAnswerEntry } from '../utils/logEntries';
import { logger } from '../utils/logger';
import { formatModelDisplayName } from '../utils/modelFamily';
import { resolveTurnProvider } from '../utils/providerTabSessions';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';
import { hostedTargetOf } from './hostedTurns';
import { deleteTabMessage } from './messageDeletion';
import { refusalModelWindow } from './refusalModelWindow';
import { flushBatchedOutputNow } from './sessionPersistenceFlush';

/** One refused message, and how it is asked again. */
export interface RefusalSideStep {
	/** The refused message's entry in the tab. */
	messageId: string;
	/** Its id in the provider's session, when the provider named it. */
	providerMessageId?: string;
	/** What the message runs on this time. */
	settings: QueuedTurnSettings;
	/** The transcript pill's content. */
	pill: NonNullable<LogEntry['refusalSideStep']>;
	/**
	 * Only the relevant part of the conversation goes, ahead of the message, in a
	 * provider session of its own. Absent when the tab's whole session is resumed.
	 */
	excerpt?: string;
}

export type RefusalSideStepDecision =
	/**
	 * Not this feature's turn: it is off, or the turn is not one Maestro can ask
	 * again. `reason` is for the System Log; the user is told nothing.
	 */
	| { kind: 'ignore'; reason: string }
	/** The user turned it on and it cannot work here. `message` says why. */
	| { kind: 'blocked'; message: string }
	| { kind: 'go'; step: RefusalSideStep };

const ignore = (reason: string): RefusalSideStepDecision => ({ kind: 'ignore', reason });

/** The Refusal model, as one tab's next turn would run on it. */
export type RefusalReaskPlan =
	| {
			ok: true;
			settings: QueuedTurnSettings;
			/** What the pill and the dialog call it. */
			toModel: string;
			/** Its context window in tokens; zero when unknown. */
			window: number;
	  }
	| { ok: false; reason: 'not-set' | 'same-model' | 'unsupported'; message: string };

/** What the tab's latest turn is asked again on, with the window its endpoint reports. */
export function planTabReask(session: Session, tab: AITab): RefusalReaskPlan {
	const { modelMap, localModelEndpoints } = useSettingsStore.getState();
	const provider = resolveTurnProvider(tab, session);
	const plan = planRefusalSideStep(
		modelMap,
		{ provider, model: tab.turnModel, runOn: tab.turnRunOnTarget },
		refusalModelWindow(modelMap.refusal)
	);
	if (!plan.ok) return plan;
	const { target } = plan;
	// An effort level belongs to the provider it was picked for.
	const effort =
		target.provider === provider && target.runOn.type === 'provider' ? tab.turnEffort : undefined;
	return {
		ok: true,
		settings: { ...target, ...(effort ? { effort } : {}) },
		toModel: modelMapSlotLabel(modelMap.refusal, localModelEndpoints, 'refusal'),
		window: refusalTargetContextWindow(
			target,
			useAgentStore
				.getState()
				.getCapabilitySnapshot(target.provider, getSessionSshRemoteId(session))
		),
	};
}

/**
 * The part of a conversation the Refusal model needs for `focus`, without
 * secrets. Messages only: tool output and thinking stay behind.
 */
export function excerptForReask(
	logs: readonly LogEntry[],
	focus: string,
	window: number
): RelevantContext {
	const messages = logs.flatMap((entry): ContextMessage[] => {
		if (entry.source === 'user') return [{ role: 'user', text: entry.text }];
		return isAnswerEntry(entry) ? [{ role: 'agent', text: entry.text }] : [];
	});
	return selectRelevantContext(messages, { focus, budgetTokens: refusalExcerptBudget(window) });
}

/** Whether `entry` is the transcript's record of the dispatched `item`. */
function isEntryOfItem(entry: LogEntry, item: QueuedItem): boolean {
	if (entry.queuedItemId) return entry.queuedItemId === item.id;
	// A direct send's entry names no item. A command's entry holds its expanded prompt.
	return !!entry.aiCommand || entry.text.trim() === (item.text ?? '').trim();
}

/**
 * Whether the turn that ran `item` on this tab, and was just refused, is asked
 * again. Only the tab's newest message qualifies, and only when nothing but the
 * model answered it: a message steered into the turn, or a consulted agent's
 * reply, would be deleted with the refusal.
 *
 * The re-ask resumes the whole conversation when it fits the Refusal model's
 * window, and carries only the relevant part when it does not, or when the user
 * chose that for every side-step.
 */
export function decideRefusalSideStep(
	sessionId: string,
	tabId: string,
	item: QueuedItem,
	refusal: ModelRefusal
): RefusalSideStepDecision {
	const settings = useSettingsStore.getState();
	if (!settings.refusalSideStepEnabled) return ignore('Side-step refusals is off');
	if (item.refusalReask) return ignore('The Refusal model refused the message too');
	const session = getSessionById(sessionId);
	const tab = getSessionAiTab(sessionId, tabId);
	if (!session || !tab) return ignore('The tab is gone');
	// A hosted agent's turn and its recovery belong to its host.
	if (hostedTargetOf(session)) return ignore('The agent is hosted; its host handles the refusal');

	const index = runningTurnMessageIndex(tab.logs);
	const message = index === -1 ? undefined : tab.logs[index];
	if (!message || !isEntryOfItem(message, item)) {
		return ignore("The refused turn is not the tab's newest message");
	}
	const reply = tab.logs.slice(index + 1);
	if (
		messageDeletionSpan(tab.logs, index).to !== tab.logs.length ||
		reply.some((entry) => entry.metadata?.crossAgent)
	) {
		return {
			kind: 'blocked',
			message: 'Other messages arrived during the turn, and they would be deleted with it.',
		};
	}

	const plan = planTabReask(session, tab);
	if (!plan.ok) return { kind: 'blocked', message: plan.message };

	// A resumed session too large for the window compacts on every request and never answers.
	const misfit = refusalContextMisfit(
		readTabContextUsage(tab.usageStats, resolveTurnProvider(tab, session)),
		plan.window
	);
	const excerpt =
		misfit || settings.refusalSideStepContext === 'relevant'
			? excerptForReask(tab.logs.slice(0, index), message.text, plan.window)
			: undefined;
	logger.info(
		excerpt ? 'Asking with the relevant part' : 'Asking with the whole conversation',
		REFUSAL_LOG_CONTEXT,
		{
			sessionId,
			tabId,
			window: plan.window,
			...(excerpt
				? {
						why: misfit ?? 'Chosen in Settings',
						included: excerpt.included,
						omitted: excerpt.omitted,
						redacted: excerpt.redacted,
						tokens: excerpt.tokens,
					}
				: {}),
		}
	);

	const fromModel = refusal.model ?? tab.turnModel;
	return {
		kind: 'go',
		step: {
			messageId: message.id,
			providerMessageId: refusal.userMessageId,
			settings: plan.settings,
			...(excerpt ? { excerpt: excerpt.text } : {}),
			pill: {
				...(fromModel ? { fromModel: formatModelDisplayName(fromModel) } : {}),
				toModel: plan.toModel,
				...(refusal.category ? { category: refusal.category } : {}),
				...(refusal.explanation ? { explanation: refusal.explanation } : {}),
				...(excerpt
					? {
							excerpt: {
								included: excerpt.included,
								omitted: excerpt.omitted,
								redacted: excerpt.redacted,
							},
						}
					: {}),
			},
		},
	};
}

/** The refused message, taken out of the tab. Write it back with {@link restoreRefusedMessage}. */
export type RefusedExchangeRemoval = { ok: true; message: LogEntry } | { ok: false; error: string };

/**
 * Take the refused message and the refusal out of the provider's session and the
 * tab. The turn's process must have exited: it writes the same session.
 */
export async function removeRefusedExchange(
	sessionId: string,
	tabId: string,
	step: RefusalSideStep
): Promise<RefusedExchangeRemoval> {
	// Output still in the batch would land after the delete, as a reply to nothing.
	flushBatchedOutputNow();
	const message = getSessionAiTab(sessionId, tabId)?.logs.find(
		(entry) => entry.id === step.messageId
	);
	if (!message) return { ok: false, error: 'The refused message is no longer in the tab.' };
	const outcome = await deleteTabMessage(sessionId, tabId, step.messageId, {
		providerMessageId: step.providerMessageId,
		newest: true,
		keepRecall: true,
	});
	return outcome.ok ? { ok: true, message } : { ok: false, error: outcome.message };
}

/**
 * Put the person's message back, under a new id: the old one is on the tab's list
 * of deleted entries, which every client of the tab hides.
 *
 * With `reask`, the message is the entry of that queue item and the pill follows
 * it. Both carry the item's id, so a send that never starts takes both back out.
 */
export function restoreRefusedMessage(
	sessionId: string,
	tabId: string,
	message: LogEntry,
	reask?: { itemId: string; pill: RefusalSideStep['pill'] }
): void {
	const { turnEnded: _ended, turnEndedAt: _endedAt, queuedItemId: _item, ...entry } = message;
	const restored: LogEntry = {
		...entry,
		id: generateId(),
		...(reask ? { queuedItemId: reask.itemId } : {}),
	};
	const pill: LogEntry[] = reask
		? [
				{
					id: generateId(),
					timestamp: Date.now(),
					source: 'system',
					// Plain-text fallback, and what cross-tab search matches on.
					text: `Refused by ${reask.pill.fromModel ?? 'the model'}. Asked ${reask.pill.toModel} instead.`,
					queuedItemId: reask.itemId,
					refusalSideStep: reask.pill,
				},
			]
		: [];
	updateAiTab(sessionId, tabId, (tab) => ({ ...tab, logs: [...tab.logs, restored, ...pill] }));
}
