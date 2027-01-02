/**
 * The runs a text-to-speech provider has open, and the loop each one goes through.
 *
 * Every provider that renders sentence by sentence needs the same four things:
 * split the text, render one sentence at a time, end quietly when a barge-in cut
 * it off, and stop the engine behind it. They live here once.
 *
 * **Runs overlap, and a new one never ends an old one.** The speech scheduler
 * renders the next sentence while the current one is still being made, and each
 * is its own `speak()` call. Providers used to end the previous run on every
 * call, which threw away the audio of every sentence but the last while the
 * transcript showed them all as spoken. Only `cancel()` ends a run.
 */

import type {
	TtsAudioFormat,
	TtsChunk,
	TtsSpeakOptions,
} from '../../../shared/acappella/providers';
import { splitIntoSpokenSentences } from '../../../shared/acappella/sentences';

/** One rendered sentence. */
export interface RenderedSpeech {
	audio: Uint8Array | null;
	/** Defaults to `pcm16`. */
	format?: TtsAudioFormat;
	/** Required for `pcm16`. */
	sampleRate?: number;
}

export interface RenderContext {
	/** What was said just before this sentence, for a voice that follows on from it. */
	previousText: string;
	/** Aborted by a barge-in. Hand it to the engine so the work really stops. */
	signal: AbortSignal;
}

/** Render one sentence. Null when it holds nothing speakable. */
export type RenderSentence = (
	sentence: string,
	context: RenderContext
) => Promise<RenderedSpeech | null>;

export interface SpeechRunsOptions {
	/**
	 * Render one sentence at a time, in the order asked. For an engine on this
	 * machine: two renders at once are each half as fast, so the sentence the user
	 * is waiting for would pay for the one after it.
	 */
	oneAtATime?: boolean;
}

export class SpeechRuns {
	private readonly open = new Set<AbortController>();
	private lastRender: Promise<unknown> = Promise.resolve();

	constructor(private readonly options: SpeechRunsOptions = {}) {}

	/**
	 * Open a run over `text`. Opened by the call rather than by the first `next()`,
	 * so a `cancel()` between the two still ends it.
	 */
	speak(text: string, options: TtsSpeakOptions, render: RenderSentence): AsyncIterable<TtsChunk> {
		const run = new AbortController();
		this.open.add(run);
		return this.stream(splitIntoSpokenSentences(text), options, render, run);
	}

	/** Barge-in: end every open run and stop the engine behind each. */
	cancel(): void {
		for (const run of this.open) run.abort();
		this.open.clear();
	}

	private async *stream(
		sentences: string[],
		options: TtsSpeakOptions,
		render: RenderSentence,
		run: AbortController
	): AsyncGenerator<TtsChunk> {
		const { signal } = run;
		try {
			for (let index = 0; index < sentences.length; index++) {
				if (signal.aborted) return;
				const previousText = [options.previousText, ...sentences.slice(0, index)]
					.filter(Boolean)
					.join(' ');

				let speech: RenderedSpeech | null;
				try {
					speech = await this.inTurn(
						() => render(sentences[index], { previousText, signal }),
						signal
					);
				} catch (error) {
					// A barge-in stops the engine, and that is not a failure. Everything
					// else travels, classified or not.
					if (signal.aborted) return;
					throw error;
				}

				// Checked again after the render: a barge-in during it must not deliver
				// the sentence it interrupted.
				if (signal.aborted) return;
				if (!speech) continue;

				yield {
					utteranceId: options.utteranceId,
					index,
					text: sentences[index],
					format: speech.format ?? 'pcm16',
					audio: speech.audio,
					...(speech.sampleRate !== undefined ? { sampleRate: speech.sampleRate } : {}),
				};
			}
		} finally {
			this.open.delete(run);
		}
	}

	/** Run `work` now, or after the renders asked for before it. */
	private inTurn<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | null> {
		if (!this.options.oneAtATime) return work();
		const next = this.lastRender.then(() => (signal.aborted ? null : work()));
		this.lastRender = next.catch(() => undefined);
		return next;
	}
}
