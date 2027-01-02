/**
 * "Tell it to run the tests, next unread": one line for the tab, then a move.
 *
 * Both mistakes cost something. A command read out of a message cuts the message
 * short and takes the user off the tab. A command missed is only sent as words. So
 * the phrases are a closed list, they must be the very end of the line, something
 * must part them from the message, and any doubt leaves the whole line a message.
 */

import { healMisheardCommands } from './operator';
import { normalizeSpokenPhrase } from './speech-text';
import { endsMidPhrase } from './thought-end';

/**
 * The commands that may end a line. Each is one Tab mode already takes on its own.
 *
 * Bare on purpose: "then next tab" and "go to the next tab" are how people describe
 * steps to an agent ("when I press enter, go to the next tab").
 */
export const MOVE_PHRASES = [
	'next unread',
	'next unread tab',
	'next unread agent',
	'previous unread',
	'previous unread tab',
	'previous unread agent',
	'next tab',
	'previous tab',
	'next agent',
	'previous agent',
] as const;

const MOVES: ReadonlySet<string> = new Set(MOVE_PHRASES);

/** The message, the mark that ends it, and what follows with no mark inside. */
const LAST_BREAK = /^([\s\S]*)([,.!?])\s+([^,.!?]+)[.!?]*\s*$/;

/** The message ends in a list of controls: "add previous tab, next tab". */
const ENDS_IN_A_LIST = new RegExp(`(?:^|\\s)(?:next|previous|${MOVE_PHRASES.join('|')})$`);

export interface SendThenMove {
	message: string;
	/** The command as said, for the planner that reads it on its own. */
	move: string;
}

function isMove(words: string): boolean {
	return MOVES.has(healMisheardCommands(normalizeSpokenPhrase(words)));
}

/**
 * Part a line from the move at its end, or null when the whole line is a message.
 *
 * @param parts The transcripts the line was built from, in order. The speaker
 *   paused between two of them.
 */
export function splitSendThenMove(parts: readonly string[]): SendThenMove | null {
	const before = parts.slice(0, -1).join(' ').trim();
	const last = parts.at(-1)?.trim() ?? '';

	if (before && isMove(last)) {
		// A recogniser ends every chunk with a full stop, so only the words can say
		// that the pause was inside the sentence: "what the button does for", "next unread".
		return endsMidPhrase(before) ? null : parted(before, last);
	}

	const hit = LAST_BREAK.exec(last);
	if (!hit || !isMove(hit[3])) return null;
	const [, words, mark, move] = hit;
	// "previous vs. next tab": a full stop parts two sentences only before a capital.
	if (mark !== ',' && !/^["'(]*\p{Lu}/u.test(move)) return null;
	return parted(`${before} ${words}${mark}`, move);
}

function parted(before: string, move: string): SendThenMove | null {
	const message = before.replace(/[\s,]+$/, '').trim();
	const words = normalizeSpokenPhrase(message);
	return words && !ENDS_IN_A_LIST.test(words) ? { message, move: move.trim() } : null;
}
