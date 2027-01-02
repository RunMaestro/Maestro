/**
 * What the user really heard of an answer.
 *
 * Speech is handed to the speaker faster than it plays, so "handed over" is not
 * "heard": an answer can be handed over whole while its first words sound. This
 * keeps the length of every piece and works out, at the moment of an
 * interruption, how far the sound had come.
 *
 * Two clocks can say how far: the time since each piece could start, and the
 * audio the speaker still has queued. The earlier one wins, and a word that was
 * cut in half was not heard. Claiming too little costs a repeated word. Claiming
 * too much makes the conversation believe something the user never heard.
 */

import type { TtsChunk } from '../../../shared/acappella/providers';
import { estimateSpokenDurationMs } from '../../../shared/acappella/sentences';

interface Piece {
	text: string;
	startsAt: number;
	ms: number;
}

export class HeardSpeech {
	private pieces: Piece[] = [];
	private endsAt = 0;
	private stopped: string | null = null;
	/** Another line is in the speaker behind this one, so its queue says nothing about it. */
	private followed = false;

	/** A new answer. What was heard of the last one is no longer asked. */
	begin(): void {
		this.pieces = [];
		this.endsAt = 0;
		this.stopped = null;
		this.followed = false;
	}

	/** A piece of the answer went to the speaker. */
	add(chunk: TtsChunk, now: number, rate = 1): void {
		if (this.stopped !== null) return;
		const ms = durationMs(chunk, rate);
		const startsAt = Math.max(now, this.endsAt);
		this.endsAt = startsAt + ms;
		const last = this.pieces.at(-1);
		const text = chunk.text.trim();
		// A long sentence can come in several chunks, each with its whole text. Not by
		// index: a voice counts from zero again for every sentence it is given.
		if (last && last.text === text) last.ms += ms;
		else this.pieces.push({ text, startsAt, ms });
	}

	/** Something else is said after this answer. */
	follow(): void {
		this.followed = true;
	}

	/** The sound stopped here. Later calls change nothing. */
	stop(now: number, queuedMs: number | null): void {
		this.stopped ??= this.heardAt(now, queuedMs);
	}

	/** The words that have sounded, up to now or to where the sound was stopped. */
	text(now: number, queuedMs: number | null): string {
		return this.stopped ?? this.heardAt(now, queuedMs);
	}

	/** How long the answer has sounded, up to now. */
	soundedMs(now: number, queuedMs: number | null): number {
		const total = this.pieces.reduce((sum, piece) => sum + piece.ms, 0);
		const byClock = this.pieces.reduce(
			(sum, piece) => sum + Math.min(piece.ms, Math.max(0, now - piece.startsAt)),
			0
		);
		const byQueue = queuedMs === null || this.followed ? total : Math.max(0, total - queuedMs);
		return Math.min(byClock, byQueue);
	}

	private heardAt(now: number, queuedMs: number | null): string {
		let left = this.soundedMs(now, queuedMs);

		const heard: string[] = [];
		for (const piece of this.pieces) {
			// Silent speech has no length: handed over is all there is to know.
			if (piece.ms <= left) heard.push(piece.text);
			else {
				const part = wholeWords(piece.text, left / piece.ms);
				if (part) heard.push(part);
				break;
			}
			left -= piece.ms;
		}
		return heard.join(' ');
	}
}

function durationMs(chunk: TtsChunk, rate: number): number {
	if (!chunk.audio) return 0;
	if (chunk.format === 'pcm16' && chunk.sampleRate) {
		return (chunk.audio.byteLength / 2 / chunk.sampleRate) * 1000;
	}
	// A compressed clip does not say how long it is without being decoded.
	return estimateSpokenDurationMs(chunk.text) / (rate > 0 ? rate : 1);
}

/** The words that fit whole in the first `share` of a piece, by their letters. */
function wholeWords(text: string, share: number): string {
	const end = Math.floor(text.length * share);
	if (end >= text.length || /\s/.test(text[end] ?? '')) return text.slice(0, end).trim();
	return text.slice(0, Math.max(0, text.lastIndexOf(' ', end))).trim();
}
