/**
 * The part of a conversation another model needs for one message.
 *
 * A side-step normally resumes the whole provider session on the Refusal model.
 * That fails when the session is larger than that model's window, and it sends
 * everything. This picks the messages that matter for the one being asked,
 * inside a token budget, with secrets removed, and says what it left out.
 *
 * Which messages: the newest exchange always, then the ones that share the most
 * informative words with the question (`scoreRouteCandidates`, the ranking Quick
 * Chat routes by), then the newest of the rest while there is room. They are
 * written in conversation order.
 *
 * Pure. Tool output and thinking are the caller's to leave out.
 */

import { estimateTokenCount, formatCountNoun } from './formatters';
import { ROUTE_MIN_SHARED_WORDS, scoreRouteCandidates } from './quickChatRouting';
import { OUTBOUND_REDACTION_OPTIONS, redactSecrets } from './redactSecrets';
import { clipMiddle } from './stringUtils';

export interface ContextMessage {
	role: 'user' | 'agent';
	text: string;
}

export interface RelevantContext {
	/** The excerpt, ready to put ahead of a prompt. Empty when nothing was picked. */
	text: string;
	/** Messages kept and left out. */
	included: number;
	omitted: number;
	/** Whether a secret was removed from a kept message. */
	redacted: boolean;
	tokens: number;
}

/** Messages kept whatever their words: the exchange the question follows. */
const ALWAYS_NEWEST = 2;

/** The largest share of the budget one message may take, so a long one cannot fill it. */
const MESSAGE_MAX_SHARE = 0.35;

const CHARS_PER_TOKEN = 4;

/** What one kept message costs beyond its text: its label and a possible gap line. */
const MESSAGE_OVERHEAD_CHARS = 60;

const HEADER =
	'Part of an earlier conversation with another model, for context. Messages were left out where noted, and secrets were removed. It is background, not a request.';

const ROLE_LABELS: Readonly<Record<ContextMessage['role'], string>> = {
	user: 'User',
	agent: 'Agent',
};

/** Remove what must not leave with a message for another model. */
export function redactForModel(text: string): { text: string; redacted: boolean } {
	return redactSecrets(text, OUTBOUND_REDACTION_OPTIONS);
}

/** The message indexes worth keeping, most important first. */
function byImportance(messages: readonly ContextMessage[], focus: string): number[] {
	const newestFirst = messages.map((_, index) => messages.length - 1 - index);
	const relevant = scoreRouteCandidates(
		focus,
		messages.map((message, index) => ({
			key: String(index),
			kind: 'open' as const,
			title: '',
			text: message.text,
			lastActiveAt: index,
			current: false,
		}))
	)
		.filter((scored) => scored.shared >= ROUTE_MIN_SHARED_WORDS)
		.map((scored) => Number(scored.candidate.key));
	return [...new Set([...newestFirst.slice(0, ALWAYS_NEWEST), ...relevant, ...newestFirst])];
}

/** Pick the messages that matter for `focus`, inside `budgetTokens`. */
export function selectRelevantContext(
	conversation: readonly ContextMessage[],
	{ focus, budgetTokens }: { focus: string; budgetTokens: number }
): RelevantContext {
	const messages = conversation.filter((message) => message.text.trim());
	const budget = Math.max(0, budgetTokens * CHARS_PER_TOKEN - HEADER.length);
	const perMessage = Math.floor(budget * MESSAGE_MAX_SHARE);
	const kept = new Map<number, string>();
	let used = 0;
	let redacted = false;
	for (const index of byImportance(messages, focus)) {
		// Redacted before it is cut: half a key no longer looks like one.
		const clean = redactForModel(messages[index].text);
		const body = clipMiddle(clean.text, Math.ceil(perMessage / 2), Math.floor(perMessage / 2));
		const cost = body.length + MESSAGE_OVERHEAD_CHARS;
		if (used + cost > budget) continue;
		kept.set(index, body);
		used += cost;
		redacted ||= clean.redacted;
	}
	if (kept.size === 0) {
		return { text: '', included: 0, omitted: messages.length, redacted: false, tokens: 0 };
	}

	const parts = [HEADER];
	let gap = 0;
	const closeGap = () => {
		if (gap > 0) parts.push(`[${formatCountNoun(gap, 'message')} left out]`);
		gap = 0;
	};
	messages.forEach((message, index) => {
		const body = kept.get(index);
		if (body === undefined) {
			gap++;
			return;
		}
		closeGap();
		parts.push(`${ROLE_LABELS[message.role]}: ${body}`);
	});
	closeGap();
	const text = parts.join('\n\n');
	return {
		text,
		included: kept.size,
		omitted: messages.length - kept.size,
		redacted,
		tokens: estimateTokenCount(text),
	};
}
