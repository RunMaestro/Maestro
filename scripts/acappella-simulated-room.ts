/**
 * A room with no microphone and no speaker in it.
 *
 * The real audio bridge runs inside: the detector, the barge-in, the transcriber's
 * feed and the playback clock. Around it, audio is numbers. What the user says is
 * samples put in the microphone's place. What Maestro says is taken from the
 * bridge's play commands, "sounds" as time passes, and comes back into the
 * microphone as loud as `echo` says. 0 is headphones, 0.02 is what an echo
 * canceller leaves, 0.5 is a loud speaker and no canceller at all.
 *
 * Used by the tests and by `npm run acappella:live -- --voice`. It opens no device.
 */

import {
	createVoiceAudioBridge,
	type AudioBridgeSession,
	type VoiceAudioBridge,
} from '../src/main/acappella/audio/audio-bridge';
import {
	ACAPPELLA_AUDIO_FRAME_MS,
	ACAPPELLA_AUDIO_FRAME_SAMPLES,
	ACAPPELLA_AUDIO_SAMPLE_RATE,
	type AudioHostCommand,
} from '../src/shared/acappella/audio-host';

/** A quiet room is not silent, and the detector measures how quiet it is. */
const ROOM_NOISE = 20;

export class SimulatedRoom {
	readonly bridge: VoiceAudioBridge;
	/** How much of Maestro's voice reaches the microphone, 0 to 1. */
	echo = 0;
	/** Milliseconds of Maestro's voice that have sounded since {@link reset}. */
	soundedMs = 0;
	/** When the sound was last stopped, in frames since the start. */
	stoppedAtFrame: number | null = null;
	/** How often the sound was stopped before its end. */
	stops = 0;
	/** {@link soundedMs} at the last stop. */
	soundedAtStopMs = 0;
	/** Frames since the start. One is 20 ms. */
	frames = 0;

	private capturing = false;
	private speaker: Int16Array[] = [];
	private speakerAt = 0;
	private utteranceId: string | null = null;
	private voice: Int16Array[] = [];
	private voiceAt = 0;

	constructor(session: AudioBridgeSession) {
		this.bridge = createVoiceAudioBridge({
			session,
			sendCommand: (command) => this.obey(command),
			hostAlreadyReady: true,
		});
	}

	/** The user says this, from now on. 16 kHz samples. */
	say(samples: Int16Array): void {
		this.voice.push(samples);
	}

	get userIsTalking(): boolean {
		return this.voice.length > 0;
	}

	get isSounding(): boolean {
		return this.speaker.length > 0;
	}

	/** Twenty milliseconds pass. */
	tick(): void {
		this.frames += 1;
		const pcm = new Int16Array(ACAPPELLA_AUDIO_FRAME_SAMPLES);
		const wasSounding = this.isSounding;
		for (let at = 0; at < pcm.length; at++) {
			const noise = (Math.random() * 2 - 1) * ROOM_NOISE;
			const mixed = this.nextVoice() + this.nextSpeaker() * this.echo + noise;
			pcm[at] = Math.max(-32_768, Math.min(32_767, Math.round(mixed)));
		}
		if (wasSounding) {
			this.soundedMs += ACAPPELLA_AUDIO_FRAME_MS;
			this.report();
		}
		if (!this.capturing) return;
		this.bridge.handleFrame({
			seq: this.frames,
			capturedAt: Date.now(),
			pcm: pcm.buffer,
		} as Parameters<VoiceAudioBridge['handleFrame']>[0]);
	}

	private nextVoice(): number {
		const clip = this.voice[0];
		if (!clip) return 0;
		const sample = clip[this.voiceAt++] ?? 0;
		if (this.voiceAt >= clip.length) {
			this.voice.shift();
			this.voiceAt = 0;
		}
		return sample;
	}

	private nextSpeaker(): number {
		const clip = this.speaker[0];
		if (!clip) return 0;
		const sample = clip[this.speakerAt++] ?? 0;
		if (this.speakerAt >= clip.length) {
			this.speaker.shift();
			this.speakerAt = 0;
		}
		return sample;
	}

	private obey(command: AudioHostCommand): void {
		switch (command.kind) {
			case 'start-capture':
				this.capturing = true;
				return;
			case 'stop-capture':
				this.capturing = false;
				return;
			case 'play':
				this.utteranceId = command.utteranceId;
				this.speaker.push(at16k(new Int16Array(command.data), command.sampleRate));
				this.report();
				return;
			case 'flush':
				if (this.isSounding) {
					this.stoppedAtFrame = this.frames;
					this.stops += 1;
					this.soundedAtStopMs = this.soundedMs;
				}
				this.speaker = [];
				this.speakerAt = 0;
				this.utteranceId = null;
				this.report();
				return;
			default:
				return;
		}
	}

	private report(): void {
		const samples = this.speaker.reduce((sum, clip) => sum + clip.length, 0) - this.speakerAt;
		this.bridge.handleStatus({
			kind: 'playback-state',
			playing: this.isSounding,
			utteranceId: this.utteranceId,
			queuedMs: (samples / ACAPPELLA_AUDIO_SAMPLE_RATE) * 1000,
		});
	}
}

/** The nearest sample is good enough for a detector and a recogniser. */
function at16k(samples: Int16Array, rate = ACAPPELLA_AUDIO_SAMPLE_RATE): Int16Array {
	if (rate === ACAPPELLA_AUDIO_SAMPLE_RATE) return samples;
	const step = rate / ACAPPELLA_AUDIO_SAMPLE_RATE;
	return Int16Array.from(
		{ length: Math.floor(samples.length / step) },
		(_, at) => samples[Math.floor(at * step)]
	);
}
