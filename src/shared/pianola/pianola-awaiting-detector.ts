/**
 * Pianola awaiting-input detector - PURE functions.
 *
 * Derives a structured AwaitingInputSignal from an assistant message's text:
 * the unambiguous, high-confidence cases where an agent is clearly waiting on
 * the user (permission requests, plan-mode review, explicit choices, direct
 * questions), plus the extracted options.
 *
 * Why a detector module rather than the parser hot path: the watcher consumes
 * `maestro-cli session show --json` (the SessionHistoryMessage shape, which has
 * no awaiting-input field), so deriving the signal here keeps Pianola cohesive,
 * avoids touching the parser/IPC/WebSocket contracts, and stays pure and
 * testable. The classifier treats a returned signal as authoritative; weaker
 * cues fall through to its heuristics.
 *
 * Hardening: option extraction is deliberately strict (short, word-like tokens;
 * no file paths, markdown links, version numbers, or sentences), and a "choice"
 * is only emitted when the text actually reads like a question/choice. This
 * stops ordinary prose - including an adversarial transcript - from being shaped
 * into a structured choice that could trip an auto-answer rule.
 *
 * Precedence: plan_review > permission > choice > question.
 */

import type { AwaitingInputSignal, PianolaMessage } from './types';

/** Plan-mode review: agent is presenting a plan and asking to proceed. */
const PLAN_REVIEW_RE =
	/\b(here'?s\s+(the|my)\s+plan|ready\s+to\s+(code|implement|build)|exit\s+plan\s+mode|proceed\s+with\s+(this|the)\s+plan|approve\s+(the|this)\s+plan|does\s+this\s+plan\s+look|shall\s+i\s+implement\s+(this|the)\s+plan)\b/i;

/** Permission request: agent is asking to be allowed to do something. */
const PERMISSION_RE =
	/\b(do you want me to|would you like me to|may i\b|can i\b|allow me to|permission to|do you approve|is it ok(?:ay)?\s+to|shall i (?:go ahead|proceed)|want me to proceed|ok to proceed|confirm before i)\b/i;

/** Direct decision question intent (only counts when the text is a question). */
const QUESTION_INTENT_RE =
	/\b(should i|shall i|which (?:one|option|approach|do you)|would you prefer|do you want|how (?:should|would) (?:i|we)|what (?:should|would) (?:i|we))\b/i;

/** Explicit request to pick. Counts anywhere in the text. */
const CHOICE_REQUEST_RE =
	/\b(please\s+(?:choose|pick|select)|(?:choose|pick|select)\s+(?:one|between|from|either|an?\s+option|an?\s+number)|(?:reply|respond|answer)(?:\s+with\s+|[ \t]+)\d|let\s+me\s+know\s+which|your\s+(?:choice|call|preference)|do\s+you\s+prefer|prefer\s+me\s+to)\b/i;

/**
 * Words that signal a choice, but only in a question or in the sentence that
 * introduces the options. "or", "option" and "proceed" are ordinary prose
 * anywhere else in a completion report, where a numbered list of finished work
 * used to read as a list of choices and escalate to the user.
 */
const CHOICE_CONTEXT_RE = /\b(choose|choice|which|option|options|prefer|proceed|select|pick|or)\b/i;

const LIST_LINE_RE = /^\s*(?:\d+[.)]|[-*•])\s+\S/;

/** Wording of a decision. "What changed?" above a list of changes is not one. */
const DECISION_RE = /\b(should|shall|would|want|prefer|which|do you|can you|could you)\b/i;

/** The question a message closes on when only its possible answers follow, as a list; else ''. */
function questionOverList(content: string): string {
	const lines = content.trimEnd().split('\n');
	let end = lines.length;
	while (end > 0 && (!lines[end - 1].trim() || LIST_LINE_RE.test(lines[end - 1]))) end -= 1;
	const question = end > 0 && end < lines.length ? lines[end - 1] : '';
	return endsWithQuestionMark(question) && DECISION_RE.test(question) ? question : '';
}

/** Whether the message closes on a question, the list of answers under it aside. */
export function closesOnQuestion(content: string): boolean {
	return endsWithQuestionMark(content) || questionOverList(content) !== '';
}

/** A "?" that ends a question, not one inside a URL. Closing markup may follow it. */
const QUESTION_END_RE = /\?(?=[\s*_~`"')\]]|$)/;

/** Where a new sentence or list item starts. */
const SENTENCE_START_RE = /[.!?]\s|\n\s*(?:\d+[.)]|[-*])\s/;

/** The first item of a numbered list, on its own line or inline. */
const FIRST_ITEM_RE = /(?:^|\s)1[.)]\s/;

/** One line of a numbered list. */
const NUMBERED_LINE_RE = /^\s*\d+[.)]\s/;

/** A [keep/discard] pair that closes a line. */
const CLOSING_PAIR_RE = /[[(][^[\]()]{0,60}\/[^[\]()]{0,60}[\])]$/;

/** True if the last sentence of the text contains a choice word. */
function endsOnChoiceWord(text: string): boolean {
	return CHOICE_CONTEXT_RE.test(text.trimEnd().split(SENTENCE_START_RE).pop() ?? '');
}

/** True if some question, which may wrap over lines, contains a choice word. */
function asksWithChoiceWord(content: string): boolean {
	return content
		.split(/\n\s*\n/)
		.some((paragraph) => paragraph.split(QUESTION_END_RE).slice(0, -1).some(endsOnChoiceWord));
}

/** True if the sentence right before a list or a closing pair contains a choice word. */
function introducesOptions(content: string): boolean {
	let previousLine = '';
	for (const rawLine of content.split('\n')) {
		const line = rawLine.trim();
		if (!line) continue;
		const options =
			line.match(FIRST_ITEM_RE) ??
			(NUMBERED_LINE_RE.test(line) ? null : line.match(CLOSING_PAIR_RE));
		if (options && endsOnChoiceWord(line.slice(0, options.index).trim() || previousLine)) {
			return true;
		}
		previousLine = line;
	}
	return false;
}

/** True if the text reads like it is asking the user to decide. */
export function looksLikeAsking(content: string): boolean {
	return (
		closesOnQuestion(content) ||
		QUESTION_INTENT_RE.test(content) ||
		CHOICE_REQUEST_RE.test(content) ||
		asksWithChoiceWord(content) ||
		introducesOptions(content)
	);
}

/**
 * A clean option token: starts with a letter, short, word-like (letters,
 * digits, spaces, +/-). Rejects file paths (foo.ts), urls, version numbers, and
 * full sentences so prose is not mistaken for a discrete option.
 */
function isCleanOptionToken(token: string): boolean {
	return /^[a-zA-Z][\w +-]{0,23}$/.test(token);
}

/**
 * Extract a discrete option list, if the text presents one. Returns [] unless it
 * finds 2-5 clean tokens in a slash/bracket form ([keep/discard], (y/n)) or a
 * numbered list (1) a 2) b). Markdown links ([label](url)) are rejected.
 */
export function extractOptions(content: string): string[] {
	// Slash/bracket form: [keep/discard], (yes/no). Not a markdown link.
	const bracket = content.match(/[[(]\s*([^[\]()]*\/[^[\]()]*?)\s*[\])](?!\()/);
	if (bracket) {
		const parts = bracket[1]
			.split('/')
			.map((s) => s.trim())
			.filter(Boolean);
		if (parts.length >= 2 && parts.length <= 5 && parts.every(isCleanOptionToken)) {
			return parts;
		}
	}
	// Numbered form: "1) keep it 2) remove it" (inline or across lines).
	const numbered = [...content.matchAll(/(?:^|\n|\s)\d+[.)]\s+([^\n]+?)(?=(?:\s+\d+[.)]\s)|\n|$)/g)]
		.map((m) => m[1].trim())
		.filter(Boolean);
	if (numbered.length >= 2) return numbered;

	return [];
}

/** Whether the text ends on a question mark, bold or italic closing marks aside. */
export function endsWithQuestionMark(content: string): boolean {
	return /\?[*_~\s]*$/.test(content);
}

/** The last sentence that ends in a question mark, or ''. "README.md" does not end a sentence. */
export function lastQuestion(content: string): string {
	const text = content.trim();
	const end = text.lastIndexOf('?');
	if (end < 0) return '';
	return text
		.slice(0, end + 1 + (/^[*_~]+/.exec(text.slice(end + 1))?.[0].length ?? 0))
		.split(/\n|(?<=[.?!])\s+/)
		.at(-1)!
		.trim();
}

/** A short prompt string: the last question sentence, else the first line. */
function extractPrompt(content: string): string | undefined {
	const trimmed = content.trim();
	if (!trimmed) return undefined;
	const firstLine = trimmed
		.split('\n')
		.map((l) => l.trim())
		.find(Boolean);
	const prompt = lastQuestion(trimmed) || firstLine || trimmed;
	return prompt.length > 200 ? `${prompt.slice(0, 197)}...` : prompt;
}

/** Wording that asks to pick from a list, as opposed to approving what the list describes. */
const PICK_RE = /\b(which|prefer|choose|pick|select|either|options?|\d\s*(?:or|,|\/)\s*\d)\b/i;

/** An open question, whose answer cannot be yes or no. */
const OPEN_QUESTION_RE = /^[\s*_>#]*(?:how|what|where|when|who|which)\b/i;

/**
 * Replies worth offering as buttons. A numbered list counts only when the
 * question asks to pick from it: the steps of a plan are not answers to "Should I
 * go ahead?".
 */
export function offeredAnswers(content: string): string[] {
	const lists: string[][] = [];
	for (const line of content.split('\n')) {
		const item = /^\s*(\d+)[.)]\s+(.+)$/.exec(line);
		if (!item) continue;
		if (item[1] === '1') lists.push([]);
		lists.at(-1)?.push(item[2].trim());
	}
	if (lists.length === 0) return extractOptions(content);
	const list = lists.at(-1)!;
	const asksToPick =
		PICK_RE.test(lastQuestion(content)) || OPEN_QUESTION_RE.test(questionOverList(content));
	return list.length > 1 && list.length <= 6 && asksToPick ? list : [];
}

/** Bounded question cores for native enrollment, never a general text revision.
 * Reuse the detector's decision intent. Ambiguous or oversized asks cannot earn
 * same-row streaming authority. Formatting, progress prose and metadata are not
 * part of a question's identity; full unmodified text still determines risk.
 */
export function extractQuestionCores(content: string): string[] | null {
	const normalized = content
		.replace(/[`*_~>#]/g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.toLowerCase();
	const cores: string[] = [];
	let sentenceStart = 0;
	let questionCount = 0;
	for (const delimiter of normalized.matchAll(/[.!?]/g)) {
		const end = delimiter.index;
		if (delimiter[0] !== '?') {
			sentenceStart = end + 1;
			continue;
		}
		if (++questionCount > 32) return null;
		const question = normalized.slice(sentenceStart, end + 1);
		sentenceStart = end + 1;
		const start = question.search(QUESTION_INTENT_RE);
		if (start < 0) return null;
		const core = question.slice(start).trim();
		if (core.length > 2048) return null;
		cores.push(core);
	}
	if (!questionCount) return detectAwaitingInput(content) || looksLikeAsking(content) ? null : [];
	return [...new Set(cores)];
}

/** Build a signal, omitting an empty options array. */
function signal(
	kind: AwaitingInputSignal['kind'],
	prompt: string | undefined,
	options: string[]
): AwaitingInputSignal {
	return options.length > 0 ? { kind, prompt, options } : { kind, prompt };
}

/**
 * Detect a structured awaiting-input signal in assistant text, or null when
 * there is no high-confidence signal.
 */
export function detectAwaitingInput(content: string): AwaitingInputSignal | null {
	if (!content || !content.trim()) return null;

	const options = extractOptions(content);
	const prompt = extractPrompt(content);

	if (PLAN_REVIEW_RE.test(content)) {
		// Plan steps are not pickable options; report the kind only.
		return { kind: 'plan_review', prompt };
	}
	if (PERMISSION_RE.test(content)) {
		return signal('permission', prompt, options);
	}
	// A choice needs both a real option list AND a question/choice context, so
	// changelog-style numbered lists and incidental brackets are not choices.
	if (options.length >= 2 && looksLikeAsking(content)) {
		return signal('choice', prompt, options);
	}
	// A question intent only becomes a structured signal when the text is
	// actually a question; weaker phrasing is left to the classifier heuristics.
	if (QUESTION_INTENT_RE.test(content) && endsWithQuestionMark(content)) {
		return { kind: 'question', prompt };
	}

	return null;
}

/** True if the message is the assistant speaking. */
function isAssistant(message: PianolaMessage): boolean {
	return message.role === 'assistant' || message.source === 'ai';
}

/**
 * Return a copy of the transcript with structured awaiting-input signals filled
 * in for assistant messages that don't already carry one. Pure: inputs are not
 * mutated. The watcher runs this before handing messages to the classifier.
 */
export function enrichWithAwaitingInput(messages: readonly PianolaMessage[]): PianolaMessage[] {
	return messages.map((message) => {
		if (message.awaitingInput || !isAssistant(message)) return message;
		const detected = detectAwaitingInput(message.content);
		return detected ? { ...message, awaitingInput: detected } : message;
	});
}
