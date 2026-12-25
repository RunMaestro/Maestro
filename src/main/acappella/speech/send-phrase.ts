/**
 * Send phrases - the spoken "that's it, go".
 *
 * A voice request has no Enter key. Without one, the only way to know a person
 * has finished is to wait for silence, and the wait is always wrong: short
 * enough to feel responsive and it cuts them off mid-thought, long enough to let
 * them think and every finished request sits there. A phrase removes the guess -
 * you say when you are done, and the pause becomes a backstop rather than the
 * mechanism.
 *
 * **Matched on the transcript, not on audio frames.** The stop word is the
 * opposite (see `wake/stop-word.ts`): it has to be heard while text-to-speech is
 * mid-sentence, so it runs on a local classifier over raw microphone frames.
 * A send phrase is said at the end of ordinary dictation, when nothing is
 * playing and the recogniser is already producing text, and matching text buys
 * three things that audio cannot:
 *
 *   1. It works with EVERY recogniser. The audio detector needs openWakeWord,
 *      which is a separate model download; this needs nothing.
 *   2. It can be STRIPPED. "fix the auth bug, good to go" has to reach the agent
 *      as "fix the auth bug" - the send signal is not part of the request, and
 *      an audio-level match cannot remove words from a transcript it never saw.
 *   3. It matches what was actually transcribed, so a phrase the recogniser
 *      renders as "that's it" rather than "thats it" still fires.
 *
 * **Anchored to the end, always.** "That's it, the bug is in the auth module" is
 * someone agreeing with you and then talking; "fix the auth module, that's it"
 * is someone finishing. Only the second may send, and the difference is entirely
 * position. A contains-match here would send the moment anyone said "go ahead"
 * in the middle of a sentence.
 */

// Re-exported rather than declared here: the settings panel needs the same list
// to seed its input, and the renderer cannot import from the main process.
export { DEFAULT_SEND_PHRASES } from '../../../shared/acappella/voice-controls';
import {
	DEFAULT_SEND_PHRASES,
	DICTATION_NEW_LINE_PHRASES,
	DICTATION_NEW_PARAGRAPH_PHRASES,
	DICTATION_SCRATCH_PHRASES,
	DICTATION_SEND_PHRASES,
	DICTATION_START_PHRASES,
	DICTATION_STOP_PHRASES,
	PENDING_DROP_PHRASES,
	PENDING_SEND_PHRASES,
	PENDING_WAIT_PHRASES,
} from '../../../shared/acappella/voice-controls';
import { normalizeSpokenPhrase } from '../../../shared/acappella/speech-text';

/** Casing, punctuation and spacing removed. One normalizer for every spoken phrase. */
export const normalisePhrase = normalizeSpokenPhrase;

export interface SendPhraseMatch {
	/** What is left of the utterance once the send phrase is removed. */
	text: string;
	/** The phrase that fired, as configured. */
	phrase: string;
}

/**
 * Find a send phrase at the end of `text`.
 *
 * @returns the remaining request and the phrase, or null when nothing matched.
 */
export function matchSendPhrase(
	text: string,
	phrases: readonly string[] = DEFAULT_SEND_PHRASES
): SendPhraseMatch | null {
	const normalised = normalisePhrase(text);
	if (!normalised) return null;

	// Longest first, so "that's it then" cannot be beaten to the match by a
	// shorter phrase that happens to be a suffix of it.
	const candidates = [...phrases]
		.map((phrase) => ({ phrase, normalised: normalisePhrase(phrase) }))
		.filter((entry) => entry.normalised.length > 0)
		.sort((a, b) => b.normalised.length - a.normalised.length);

	for (const candidate of candidates) {
		if (normalised === candidate.normalised) {
			// The whole turn was the signal: everything already buffered is the
			// request, and this utterance adds nothing to it.
			return { text: '', phrase: candidate.phrase };
		}
		const suffix = ` ${candidate.normalised}`;
		if (!normalised.endsWith(suffix)) continue;

		// Trim the ORIGINAL text rather than returning the normalised head:
		// normalising destroys the user's capitals and punctuation, and this string
		// becomes the prompt an agent receives.
		const words = candidate.normalised.split(' ').length;
		return { text: dropTrailingWords(text, words), phrase: candidate.phrase };
	}

	return null;
}

/** What a closer or take-back does to the pending thought. */
export type PendingControl = 'send' | 'drop' | 'wait';

export interface PendingControlMatch {
	control: PendingControl;
	/** The phrase that matched, as listed. */
	phrase: string;
}

const PENDING_CONTROLS: ReadonlyArray<readonly [PendingControl, readonly string[]]> = [
	['send', PENDING_SEND_PHRASES],
	['drop', PENDING_DROP_PHRASES],
	['wait', PENDING_WAIT_PHRASES],
];

/**
 * Read a fragment that is EXACTLY a closer or take-back ("send it", "scratch
 * that", "hold on"), and nothing else.
 *
 * The send-phrase matcher with one more rule: nothing may be left in front of
 * the phrase. "write the email and send it" ends in a closer and is content.
 * Whether a thought is pending is the caller's question: with nothing pending
 * these words are ordinary speech.
 */
export function matchPendingControl(text: string): PendingControlMatch | null {
	return matchWholePhrase(text, PENDING_CONTROLS);
}

/** What a phrase said while dictation is armed does instead of being typed. */
export type DictationCommand = 'new-line' | 'new-paragraph' | 'scratch' | 'send' | 'stop';

export interface DictationCommandMatch {
	command: DictationCommand;
	/** The phrase that matched, as listed. */
	phrase: string;
}

const DICTATION_COMMANDS: ReadonlyArray<readonly [DictationCommand, readonly string[]]> = [
	['new-line', DICTATION_NEW_LINE_PHRASES],
	['new-paragraph', DICTATION_NEW_PARAGRAPH_PHRASES],
	['scratch', DICTATION_SCRATCH_PHRASES],
	['send', DICTATION_SEND_PHRASES],
	['stop', DICTATION_STOP_PHRASES],
];

/**
 * Whether an utterance is EXACTLY a phrase that arms dictation ("start
 * dictating", "dictation mode", "dictate"). "dictate the order" is not: that is
 * one dictated line (`matchDictation()` in `shared/acappella/operator.ts`).
 */
export function matchDictationStart(text: string): boolean {
	return matchWholePhrase(text, [['start', DICTATION_START_PHRASES]]) !== null;
}

/**
 * Read an utterance said while dictation is armed that is EXACTLY one of its
 * commands ("new line", "scratch that", "send it", "stop dictating"), and
 * nothing else. "write it on a new line" is words, and is typed.
 */
export function matchDictationCommand(text: string): DictationCommandMatch | null {
	const match = matchWholePhrase(text, DICTATION_COMMANDS);
	return match ? { command: match.control, phrase: match.phrase } : null;
}

/** The first list one of whose phrases is the whole of `text`. */
function matchWholePhrase<T extends string>(
	text: string,
	lists: ReadonlyArray<readonly [T, readonly string[]]>
): { control: T; phrase: string } | null {
	for (const [control, phrases] of lists) {
		const match = matchSendPhrase(text, phrases);
		if (match && match.text === '') return { control, phrase: match.phrase };
	}
	return null;
}

/**
 * Remove `count` words from the end of the ORIGINAL text, then any punctuation
 * the send phrase was hanging off ("fix the bug, good to go" -> "fix the bug").
 */
function dropTrailingWords(text: string, count: number): string {
	const tokens = text.trim().split(/\s+/);
	const kept = tokens.slice(0, Math.max(0, tokens.length - count));
	return kept.join(' ').replace(/[\s,;:.!-]+$/, '');
}
