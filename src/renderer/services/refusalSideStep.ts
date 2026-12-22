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
import type { ModelRefusal } from '../../shared/modelRefusal';
import {
	planRefusalSideStep,
	refusalContextMisfit,
	refusalTargetContextWindow,
} from '../../shared/refusalSideStep';
import { runningTurnMessageIndex } from '../../shared/maestro-lib/agents/rules';
import { messageDeletionSpan } from '../../shared/messageDeletion';
import { useAgentStore } from '../stores/agentStore';
import { getSessionAiTab, getSessionById, updateAiTab } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import type { LogEntry, QueuedItem, QueuedTurnSettings } from '../types';
import { readTabContextUsage } from '../utils/contextUsage';
import { generateId } from '../utils/ids';
import { formatModelDisplayName } from '../utils/modelFamily';
import { resolveTurnProvider } from '../utils/providerTabSessions';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';
import { hostedTargetOf } from './hostedTurns';
import { deleteTabMessage } from './messageDeletion';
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
 * reply, would be deleted with the refusal. The conversation must also fit the
 * Refusal model's window, since the re-ask resumes all of it.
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

	const provider = resolveTurnProvider(tab, session);
	const plan = planRefusalSideStep(settings.modelMap, {
		provider,
		model: tab.turnModel,
		runOn: tab.turnRunOnTarget,
	});
	if (!plan.ok) return { kind: 'blocked', message: plan.message };

	const { target } = plan;
	// The re-ask resumes the whole session: a window too small for it compacts on
	// every request and never answers.
	const misfit = refusalContextMisfit(
		readTabContextUsage(tab.usageStats, provider),
		refusalTargetContextWindow(
			target,
			useAgentStore
				.getState()
				.getCapabilitySnapshot(target.provider, getSessionSshRemoteId(session))
		)
	);
	if (misfit) return { kind: 'blocked', message: misfit };

	// An effort level belongs to the provider it was picked for.
	const effort =
		target.provider === provider && target.runOn.type === 'provider' ? tab.turnEffort : undefined;
	const fromModel = refusal.model ?? tab.turnModel;
	return {
		kind: 'go',
		step: {
			messageId: message.id,
			providerMessageId: refusal.userMessageId,
			settings: { ...target, ...(effort ? { effort } : {}) },
			pill: {
				...(fromModel ? { fromModel: formatModelDisplayName(fromModel) } : {}),
				toModel: modelMapSlotLabel(
					settings.modelMap.refusal,
					settings.localModelEndpoints,
					'refusal'
				),
				...(refusal.category ? { category: refusal.category } : {}),
				...(refusal.explanation ? { explanation: refusal.explanation } : {}),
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
