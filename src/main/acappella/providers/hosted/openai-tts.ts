/**
 * OpenAI text-to-speech.
 *
 * The second hosted voice, and the reason it exists is the key count: OpenAI
 * already fills the hosted Speech-to-Text and Conductor Brain slots, so with
 * this one an OpenAI key alone runs a complete hosted trio. Before it, a user
 * with one key still needed a second account for the voice.
 *
 * OpenAI shuts its speech endpoint and every model behind it on 2027-01-06 and
 * names a Realtime model in their place. So each sentence is read out by
 * `RealtimeVoiceAdapter.read()`, which also checks that the model read the words
 * instead of answering them. One response per sentence, so the first words are
 * audible while the rest are still being made, and a barge-in cancels at most one.
 *
 * The connection opens with the first sentence and closes when nothing has been
 * said for a while. An open connection that says nothing costs nothing.
 */

import { OPENAI_TTS_PROVIDER_ID } from '../../../../shared/acappella/provider-catalog';
import type {
	TtsChunk,
	TtsProvider,
	TtsSpeakOptions,
} from '../../../../shared/acappella/providers';
import {
	REALTIME_SAMPLE_RATE,
	REALTIME_VOICES,
	RealtimeVoiceAdapter,
	type RealtimeSessionOptions,
} from '../realtime/realtime-session';
import { SpeechRuns } from '../speech-runs';

/** The replacement OpenAI names for `gpt-4o-mini-tts`. */
const DEFAULT_MODEL = 'gpt-realtime-2.1-mini';

const DEFAULT_VOICE = 'alloy';

const DEFAULT_TIMEOUT_MS = 15_000;

/** Longer than a pause in a conversation, so the next reply finds the line open. */
const IDLE_CLOSE_MS = 5 * 60_000;

/** The voices the model has. The API has no voice listing. */
export const OPENAI_TTS_VOICES: ReadonlyArray<{ id: string; name: string }> = Object.freeze(
	[...REALTIME_VOICES].map((id) =>
		Object.freeze({ id, name: id.charAt(0).toUpperCase() + id.slice(1) })
	)
);

export interface OpenAiTtsOptions extends Pick<
	RealtimeSessionOptions,
	'model' | 'readCredential' | 'socketFactory'
> {
	voiceId?: string;
	timeoutMs?: number;
}

export class OpenAiTtsProvider implements TtsProvider {
	readonly id = OPENAI_TTS_PROVIDER_ID;
	readonly label = 'OpenAI (hosted)';
	readonly tier = 'cloud' as const;

	private readonly defaultVoiceId: string;
	private readonly reader: RealtimeVoiceAdapter;
	private readonly runs = new SpeechRuns();
	private idleTimer: ReturnType<typeof setTimeout> | null = null;

	constructor({ voiceId, timeoutMs, model, ...session }: OpenAiTtsOptions = {}) {
		this.defaultVoiceId = voiceId ?? DEFAULT_VOICE;
		this.reader = new RealtimeVoiceAdapter({
			...session,
			id: this.id,
			model: model ?? DEFAULT_MODEL,
			hears: false,
			responseTimeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS,
		});
	}

	speak(text: string, options: TtsSpeakOptions): AsyncIterable<TtsChunk> {
		// A voice chosen for another provider (an ElevenLabs id, a system voice
		// name) is not one of these, and sending it would fail every sentence.
		const voice =
			options.voiceId && REALTIME_VOICES.has(options.voiceId)
				? options.voiceId
				: this.defaultVoiceId;

		return this.runs.speak(text, options, async (sentence, { signal }) => {
			this.closeWhenIdle();
			return {
				audio: await this.reader.read(sentence, { voice, rate: options.rate, signal }),
				sampleRate: REALTIME_SAMPLE_RATE,
			};
		});
	}

	cancel(): void {
		this.runs.cancel();
	}

	/** The documented voices, for the picker. No request is made. */
	listVoices(): Array<{ id: string; name: string }> {
		return OPENAI_TTS_VOICES.map((voice) => ({ ...voice }));
	}

	private closeWhenIdle(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => void this.reader.stop(), IDLE_CLOSE_MS);
		this.idleTimer.unref?.();
	}
}
