/**
 * Quick Chat's follow-ups: what happens to a message sent while the chat is still answering.
 *
 * It starts right away, beside the chat's tab, unless it follows up on an answer still being
 * written. Then it waits for that answer, in the tab the answer is written in. The words alone settle
 * most messages (`mayFollowUp`); a small model says which question the others are about.
 *
 * The host owns the tabs, the queue and the model. Nothing here sends the message.
 *
 * No Node here: the desktop runs it in a renderer.
 */

import {
	collectRouteText,
	mayFollowUp,
	ROUTE_SHORTLIST_SIZE,
	type RouteCandidate,
} from '../../quickChatRouting';

/**
 * How long the model gets to say which question a message follows up on. Shorter than routing gets:
 * the message only waits to learn whether it may start now, and no answer means it may.
 */
export const QUICK_CHAT_FOLLOW_UP_TIMEOUT_MS = 8_000;

/** A question of the chat, asked in its tab or beside it. */
export interface QuickChatQuestion {
	id: string;
	text: string;
	askedAt: number;
	/** What the agent has said to it so far, oldest first. */
	answers: readonly { text: string; timestamp: number }[];
	/** The tab it is answered in. */
	tabId: string;
	/** Its answer is not finished: it is being written, or the question is still queued. */
	pending: boolean;
}

export type FollowUpPlacement =
	/** Start now, in a tab beside the chat's. */
	| { kind: 'beside' }
	/** Send it to the chat's tab. */
	| { kind: 'home' }
	/** Queue it behind the answer it is about, in a tab beside the chat's. */
	| { kind: 'wait'; tabId: string };

export interface FollowUpHost {
	/** The chat's tab. */
	homeTabId: string;
	/** The chat's questions before this message, oldest first. */
	questions: readonly QuickChatQuestion[];
	/** Where one of them stands now, wherever it has moved. Undefined when it is gone. */
	current(id: string): Pick<QuickChatQuestion, 'tabId' | 'pending'> | undefined;
	/** Whether this message would run beside the chat's tab now ({@link runsBesideChat}). */
	runsBeside(): boolean;
	/** The router's `pick`, for this message. Null when it gave no usable answer in time. */
	pick(shortlist: readonly RouteCandidate[], timeoutMs: number): Promise<number | 'new' | null>;
}

/** A slash command acts on the conversation it is typed into, exactly as typed. */
export function isQuickChatCommand(message: string): boolean {
	return message.trimStart().startsWith('/');
}

/**
 * Whether a message for the chat's tab may run beside it instead of waiting for it.
 *
 * Only a tab Quick Chat put on the agent is stepped around: it holds quick questions. In a tab of
 * the user's own work, a message sent mid-reply is about that work, so it queues there and can be
 * steered in. So does a slash command.
 */
export function runsBesideChat(
	message: string,
	tab: {
		quickChat: boolean;
		/** It has work ahead of a message sent to it now. */
		taken: boolean;
	}
): boolean {
	return tab.quickChat && tab.taken && !isQuickChatCommand(message);
}

const latest = (questions: readonly QuickChatQuestion[]) => questions.slice(-ROUTE_SHORTLIST_SIZE);

/**
 * Whether a message that would run beside the chat has to be placed by {@link placeFollowUp} first.
 * False means it can start now.
 *
 * `checking`: an earlier message is still being placed, and this one may be about it. Place them one
 * after another, so a follow-up to a follow-up finds the first one where it went.
 */
export function needsFollowUpCheck(
	message: string,
	questions: readonly QuickChatQuestion[],
	checking: boolean
): boolean {
	// Images alone say nothing a reader could place.
	if (!message.trim()) return false;
	const pending = latest(questions).filter((question) => question.pending);
	// A tab busy with something else has no question of the chat's to follow up on.
	if (!checking && pending.length === 0) return false;
	return mayFollowUp(
		message,
		pending.map((question) => question.text)
	);
}

function shortlistOf(questions: readonly QuickChatQuestion[]): RouteCandidate[] {
	return questions.map(({ id, text, askedAt, answers }, index) => ({
		key: id,
		kind: 'open',
		title: '',
		text: collectRouteText([
			{ source: 'user', text },
			...answers.map((answer) => ({ source: 'ai', text: answer.text })),
		]),
		lastActiveAt: answers.at(-1)?.timestamp ?? askedAt,
		current: index === questions.length - 1,
	}));
}

/**
 * Where a message that may follow up on an unfinished answer goes. The model says which question it
 * is about. When that one is unanswered, the message waits for it. In every other case (another
 * subject, an answer already given, no word from the model) it starts now.
 *
 * Answers finish while the model is asked, so `current` and `runsBeside` are read after it.
 */
export async function placeFollowUp(host: FollowUpHost): Promise<FollowUpPlacement> {
	const asked = latest(host.questions);
	const answer = asked.some((question) => question.pending)
		? await host.pick(shortlistOf(asked), QUICK_CHAT_FOLLOW_UP_TIMEOUT_MS)
		: null;

	// The chat's tab came free: nothing to wait for, and nothing to step around.
	if (!host.runsBeside()) return { kind: 'home' };
	const question = typeof answer === 'number' ? asked[answer] : undefined;
	const now = question && host.current(question.id);
	if (!now?.pending) return { kind: 'beside' };
	return now.tabId === host.homeTabId ? { kind: 'home' } : { kind: 'wait', tabId: now.tabId };
}
