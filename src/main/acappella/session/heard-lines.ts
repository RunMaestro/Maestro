/**
 * Which conversation each line belongs to, from the first sound to the turn.
 *
 * A line belongs to the scope in force when the user STARTED to say it. Between
 * that moment and its turn come the end of the sentence, the recogniser and the
 * settle wait, and in Tab mode the user is on another tab by then. So the scope is
 * noted as the sound starts and travels with the words.
 *
 * Bookkeeping only: no timers, no providers, no session state.
 */

import type { VoiceScope } from '../../../shared/acappella/protocol';
import type { SpeechEnding } from '../audio/audio-pipeline';

/** One transcript, and the conversation it was said to. */
export interface HeardLine {
	text: string;
	confidence: number;
	durationMs?: number;
	scope: VoiceScope;
	/** How its utterance ended. Null for text nobody spoke. */
	ending: SpeechEnding | null;
	/** The wake phrase opened it, and has been taken off. */
	woke: boolean;
	/** The command said at the end of the line before it, whole: nothing is added to it. */
	move?: true;
}

interface EndedUtterance {
	scope: VoiceScope;
	ending: SpeechEnding;
}

export class HeardLines {
	/** The scope of the utterance being said now. */
	private speaking: VoiceScope | null = null;
	/** Ended and not transcribed yet, oldest first: the recogniser answers in order. */
	private ended: EndedUtterance[] = [];
	private lines: HeardLine[] = [];

	speechStarted(scope: VoiceScope): void {
		this.speaking ??= scope;
	}

	/** @param scope Used when the start was not reported: the floor was shut for it. */
	speechEnded(ending: SpeechEnding, scope: VoiceScope): void {
		this.ended.push({ scope: this.speaking ?? scope, ending });
		this.speaking = null;
	}

	/** The recogniser is done with the oldest ended utterance, words or none. */
	utteranceSettled(): void {
		this.ended.shift();
	}

	/** Whose words arrive next. Null when nothing spoken is outstanding. */
	get source(): { scope: VoiceScope; ending: SpeechEnding | null } | null {
		if (this.ended.length > 0) return this.ended[0];
		return this.speaking ? { scope: this.speaking, ending: null } : null;
	}

	/** Keep a transcript until the session can take it. */
	hold(line: HeardLine): void {
		this.lines.push(line);
	}

	/** Put a line in front of the ones that wait. */
	holdFirst(line: HeardLine): void {
		this.lines.unshift(line);
	}

	get next(): HeardLine | null {
		return this.lines[0] ?? null;
	}

	takeNext(): HeardLine | null {
		return this.lines.shift() ?? null;
	}

	/** Something is being said, transcribed, or waiting for its turn. */
	get pending(): boolean {
		return this.speaking !== null || this.ended.length > 0 || this.lines.length > 0;
	}

	/** The open sound is over and its words are not wanted. Lines already heard stay. */
	dropOpen(): void {
		this.speaking = null;
	}

	clear(): void {
		this.speaking = null;
		this.ended = [];
		this.lines = [];
	}
}
