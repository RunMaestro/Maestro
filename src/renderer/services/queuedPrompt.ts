/**
 * queuedPrompt - put a prompt into an agent's execution queue from outside the
 * composer.
 *
 * Everything that sends a message to an agent without a user typing it (the
 * CLI's `dispatch --queue`, a snooze's wake prompt) has the same two problems:
 * the item has to be byte-identical to one the composer would have built, or it
 * renders wrong and drains wrong; and it must not race whatever the agent is
 * already doing.
 *
 * The queue solves the second one for free. An item appended here is dispatched
 * by `useQueueProcessing`, which drains an idle agent on its next render and an
 * busy one when its turn finishes - so a caller never has to ask "is the agent
 * free?" and never has to reimplement the spawn. It also means the target tab
 * is re-resolved at DRAIN time (`resolveQueuedItemTarget`), which is what makes
 * this safe to call in the same tick as a store write that created the tab:
 * nothing here depends on React having re-rendered yet.
 *
 * Module functions rather than a hook, because the callers (a 15s sweep timer,
 * an IPC listener) run outside React.
 */

import type { AITab, QueuedItem, QueuedItemEditPatch, Session } from '../types';
import { useSessionStore, updateSessionWith } from '../stores/sessionStore';
import { getDispatchDeps } from '../stores/retryStore';
import type { QueuedSlashCommand } from '../utils/executionQueue';
import { getActiveTab, getTabDisplayName } from '../utils/tabHelpers';
import { captureQueuedTurnSettings } from '../utils/providerTabSessions';
import { planCrossAgentMentions } from './crossAgentMentions';
import { withoutDesignPickPageText } from '../utils/designModePicker';
import { generateId } from '../utils/ids';

/** What to queue, and where. */
export interface QueuedPromptOptions {
	session: Session;
	/** Tab the prompt is addressed to. */
	tab: AITab;
	text: string;
	/** Base64 data URLs, forwarded to the spawn. */
	images?: string[];
	/**
	 * Whether to read `text` for `@mentions`. Default true. Pass false when the
	 * text is not the user's own words (a Design Mode pick holds the page's text
	 * and HTML): the drain fires a stamped mention as a real consult, so a page
	 * that said `@Backend` would otherwise pull that agent in.
	 */
	planMentions?: boolean;
	/**
	 * The page text of the Design Mode chips expanded into `text`
	 * (`expandDesignPicks().pageText`). Stamped on the item, and taken out of
	 * the text before `@mentions` are planned, exactly as the composer does, so
	 * a page that said `@Backend` cannot consult that agent.
	 */
	designPickPageText?: string[];
}

/**
 * Build the queue item a message becomes, exactly as the composer builds it.
 *
 * Three of these fields are easy to omit and each has a visible cost:
 * `tabName` is the label a closed tab's queued item falls back to,
 * `readOnlyMode` is what lets the item bypass the parallel-execution guard, and
 * `turnSettings` freezes the model and effort at queue time so a queue that
 * drains after the user switches models still runs - and is labeled - with what
 * was selected when it was queued.
 *
 * The `@mention` flags are stamped but NOT fired: a consult must reach the
 * other agent when this item becomes the agent's turn, not when it was queued.
 * `agentStore.processQueuedItem` fires it at drain time, and only for an item
 * that carries the flag, so `planMentions: false` leaves a message unable to
 * consult anyone.
 */
export function buildQueuedMessageItem({
	session,
	tab,
	text,
	images,
	planMentions = true,
	designPickPageText,
}: QueuedPromptOptions): QueuedItem {
	const pageText = designPickPageText?.length ? designPickPageText : undefined;
	const mentionPlan = planMentions
		? planCrossAgentMentions(withoutDesignPickPageText(text, pageText), session.id)
		: null;
	return {
		id: generateId(),
		timestamp: Date.now(),
		tabId: tab.id,
		type: 'message',
		text,
		...(images && images.length > 0 ? { images: [...images] } : {}),
		...(pageText ? { designPickPageText: [...pageText] } : {}),
		tabName: getTabDisplayName(tab, session.agentSessionId),
		readOnlyMode: tab.readOnlyMode === true || tab.permissionMode === 'readonly',
		turnSettings: captureQueuedTurnSettings(tab, session),
		...(mentionPlan && {
			crossAgentMention: true,
			crossAgentOnly: mentionPlan.suppressLocal,
		}),
		// Kept on the item so an edit cannot re-plan what this opted out of.
		...(!planMentions && { mentionsDisabled: true }),
	};
}

/**
 * Queue a prompt for one tab of one agent, reading both from the store.
 *
 * `tabId` names the tab the prompt belongs to. An id that no longer resolves
 * falls back to the agent's active tab rather than dropping the prompt: the
 * caller has already decided this agent should be asked something, and losing
 * that because a tab moved is worse than answering it in the tab next door.
 *
 * @returns The queued item, or null when the agent is gone or has no AI tab.
 */
export function enqueuePromptForTab(
	options: Pick<QueuedPromptOptions, 'text' | 'images' | 'planMentions'> & {
		sessionId: string;
		tabId: string;
	}
): QueuedItem | null {
	const { sessionId, tabId, ...content } = options;
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!session) return null;

	const tab = session.aiTabs?.find((t) => t.id === tabId) ?? getActiveTab(session);
	if (!tab) return null;

	const item = buildQueuedMessageItem({ session, tab, ...content });
	updateSessionWith(sessionId, (s) => ({
		...s,
		executionQueue: [...(s.executionQueue || []), item],
	}));
	return item;
}

/**
 * The slash command a message IS, when it starts with one of the user's commands
 * (`/commit`, or `/speckit.plan the auth flow` with its arguments). Parsed the
 * way the composer parses a typed command, and searched in the same sets and
 * order `agentStore.processQueuedItem` resolves a command item against, so an
 * item built from a match here always finds its definition at drain time.
 *
 * Null for ordinary text, for a slash word that is none of the user's commands
 * (a provider's own `/compact` stays a message, as typed), and before App has
 * wired the command lists.
 */
export function matchQueuedSlashCommand(session: Session, text: string): QueuedSlashCommand | null {
	const commandText = text.trim();
	if (!commandText.startsWith('/')) return null;
	const deps = getDispatchDeps();
	if (!deps) return null;
	const firstSpace = commandText.indexOf(' ');
	const command = firstSpace === -1 ? commandText : commandText.slice(0, firstSpace);
	const commandArgs = firstSpace === -1 ? '' : commandText.slice(firstSpace + 1).trim();
	const match =
		deps.customAICommands.find((cmd) => cmd.command === command) ??
		deps.speckitCommands.find((cmd) => cmd.command === command) ??
		deps.openspecCommands.find((cmd) => cmd.command === command) ??
		deps.bmadCommands?.find((cmd) => cmd.command === command) ??
		session.agentCommands?.find((cmd) => cmd.command === command && cmd.prompt);
	return match ? { command, commandArgs, description: match.description } : null;
}

/**
 * Everything an edit to a queued message re-derives from its EDITED text, for
 * `applyQueuedItemEdit`. Both edit surfaces (the inline chat list and the
 * Execution Queue browser) call this, so they cannot drift on what an edit does.
 *
 * Both `@mention` flags are re-derived, not just `crossAgentMention`: the edit
 * can add, remove, or move a mention, and where it sits decides whether this
 * agent answers at all. A message edited into one of the user's slash commands
 * becomes that command, with no mention to consult.
 *
 * The mentions are resolved without the page text of the Design Mode chips the
 * item's send expanded in (`QueuedItem.designPickPageText`), as the drain resolves
 * them, and an item queued with `planMentions: false` (`mentionsDisabled`)
 * gets none at all, so an edit cannot turn page content into a consult.
 */
export function resolveQueuedItemEdit(
	session: Session,
	itemId: string,
	patch: QueuedItemEditPatch
): {
	crossAgent: { crossAgentMention: boolean; crossAgentOnly: boolean };
	slashCommand?: QueuedSlashCommand;
} {
	const slashCommand = matchQueuedSlashCommand(session, patch.text);
	if (slashCommand) {
		return { crossAgent: { crossAgentMention: false, crossAgentOnly: false }, slashCommand };
	}
	const item = session.executionQueue.find((queued) => queued.id === itemId);
	if (item?.mentionsDisabled) {
		return { crossAgent: { crossAgentMention: false, crossAgentOnly: false } };
	}
	const mentionPlan = planCrossAgentMentions(
		withoutDesignPickPageText(patch.text, item?.designPickPageText),
		session.id
	);
	return {
		crossAgent: {
			crossAgentMention: !!mentionPlan,
			crossAgentOnly: mentionPlan?.suppressLocal ?? false,
		},
	};
}
