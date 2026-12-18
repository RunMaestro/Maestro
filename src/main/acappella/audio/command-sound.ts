/**
 * The tick that says a quiet interface command landed.
 *
 * "Next tab" moves the window and says nothing: speaking it would hold the floor
 * for a second the next command wanted. The tick tells a user who is not looking
 * at the screen that the command ran, in less time than a syllable.
 *
 * Pure: it returns 16-bit PCM and plays nothing. The audio bridge sends it to the
 * same host, at the same volume, that the session's spoken replies use
 * (`VoiceAudioBridge.playCommandSound`).
 *
 * Its length is bounded by the voice detector, not by taste: it stays shorter
 * than the detector's speech-entry window (`enterFrames` frames in a row above
 * the floor), so a microphone that hears it through the speakers cannot open an
 * utterance on it.
 */

/** Samples per second of the tick. One of the rates the audio host plays as-is. */
export const COMMAND_SOUND_SAMPLE_RATE = 24_000;

/** Length of the whole tick, fades included. */
export const COMMAND_SOUND_DURATION_MS = 40;

/** Length of each fade, in and out, so the tone starts and stops without a click. */
export const COMMAND_SOUND_FADE_MS = 5;

/** The single tone. High enough to read as a tick, low enough to stay soft. */
export const COMMAND_SOUND_FREQUENCY_HZ = 880;

/** Peak amplitude, as a fraction of full scale, before the session's volume. */
export const COMMAND_SOUND_PEAK = 0.15;

/** The tick as the audio host's `play` command wants it. */
export interface CommandSoundPcm {
	/** 16-bit signed little-endian mono samples. */
	data: ArrayBuffer;
	sampleRate: number;
}

/**
 * The tick as 16-bit little-endian PCM: one sine tone at
 * {@link COMMAND_SOUND_FREQUENCY_HZ}, {@link COMMAND_SOUND_DURATION_MS} long, with
 * a raised-cosine fade of {@link COMMAND_SOUND_FADE_MS} at each end, peaking at
 * {@link COMMAND_SOUND_PEAK}. A new buffer each call: the caller hands it across
 * an IPC boundary.
 */
export function commandSoundPcm(): CommandSoundPcm {
	const rate = COMMAND_SOUND_SAMPLE_RATE;
	const length = Math.round((rate * COMMAND_SOUND_DURATION_MS) / 1000);
	const fade = Math.round((rate * COMMAND_SOUND_FADE_MS) / 1000);
	const view = new DataView(new ArrayBuffer(length * 2));
	for (let i = 0; i < length; i++) {
		const edge = Math.min(i, length - 1 - i);
		const envelope = edge >= fade ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * edge) / fade);
		const sample =
			COMMAND_SOUND_PEAK *
			envelope *
			Math.sin((2 * Math.PI * COMMAND_SOUND_FREQUENCY_HZ * i) / rate);
		// Explicitly little-endian: the host reads pcm16 as LE whatever the CPU is.
		view.setInt16(i * 2, Math.round(sample * 0x7fff), true);
	}
	return { data: view.buffer, sampleRate: rate };
}
