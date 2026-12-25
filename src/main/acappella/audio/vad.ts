/**
 * A Cappella voice activity detection.
 *
 * A pure, synchronous classifier over the 20 ms / 16 kHz mono frames the PCM
 * worklet produces. Feed it frames, get back a per-frame verdict plus the two
 * transitions the pipeline cares about: `speech-start` (the floor has real audio
 * on it) and `speech-end` (the utterance endpointed).
 *
 * **Nothing in here touches a clock, a timer, a device, or Electron.** Time is
 * counted in frames, because that is the only clock that stays honest when the
 * main thread stalls: 35 frames of silence is 700 ms of silence whether the
 * event loop was free or wedged. Callers that need wall time correlate against
 * `AudioFrame.capturedAt`, which the worklet derives from the audio clock. The
 * practical payoff is that the whole detector is testable from generated tone
 * and silence arrays with no audio device anywhere near it.
 *
 * The classifier is energy plus zero-crossing rate, the classic pairing, with
 * four things bolted on that the textbook version leaves out and that decide
 * whether it is usable in a real room:
 *
 *   1. **Hysteresis.** Opening takes `enterRms`, closing takes the lower
 *      `exitRms`. One threshold makes the detector chatter on every syllable
 *      whose level happens to sit on the line.
 *   2. **A zero-crossing band, applied only on the way in.** Voiced speech
 *      crosses zero at a moderate rate. A desk thump or a fan rumble is far
 *      below the band, hiss and broadband transients far above it. Once speech
 *      is open the band is dropped, because a trailing "sss" is legitimately
 *      high-ZCR and must not close the floor mid-word.
 *   3. **A tracked noise floor.** A fixed absolute threshold is tuned for
 *      exactly one room and one microphone. The floor follows the quiet parts
 *      down fast and drifts up slowly, so a laptop fan spinning up raises the
 *      bar rather than holding the mic open.
 *   4. **A foreground bar.** While an utterance is open, "silence" is judged
 *      against the speaker and the room as they are NOW, not only as they were
 *      before the first word. Sound well below the speaker's own level (a
 *      television, someone else in the room) is background, and so is a level
 *      that never once dipped in over a second, because speech always dips
 *      between syllables. Without it the first word froze the noise estimate, and
 *      any noise that arrived after it held the microphone open.
 *
 * The limitation worth stating rather than papering over: no energy/ZCR detector
 * can tell a cough from a word. The defences here are the ZCR band (a cough is a
 * broadband burst) and `enterFrames`, which demands sustained evidence before
 * opening. Sound that survives both and is as loud as the speaker is settled by
 * the one party that can tell: when the recogniser finds no new words in it, the
 * pipeline calls {@link VoiceActivityDetector.rejectAsNoise}.
 */

import { ACAPPELLA_AUDIO_FRAME_MS } from '../../../shared/acappella/audio-host';
import type { AudioFrame } from '../../../shared/acappella/audio-host';
import { DEFAULT_EARLY_LOOK_SILENCE_MS } from '../../../shared/acappella/voice-controls';

export { DEFAULT_EARLY_LOOK_SILENCE_MS } from '../../../shared/acappella/voice-controls';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface VadConfig {
	/** Duration of one frame. Must match the capture frame size, or every ms figure below lies. */
	frameMs: number;
	/** RMS (0 to 1) a frame must reach to count toward speech onset. */
	enterRms: number;
	/** RMS a frame must fall under to count as silence. Below `enterRms`: this is the hysteresis. */
	exitRms: number;
	/** Consecutive qualifying frames required before `speech-start`. The transient defence. */
	enterFrames: number;
	/**
	 * Silent frames tolerated before a frame stops being marked `active`. Stop
	 * consonants and inter-word gaps are silent; cutting the audio feed at the
	 * first quiet frame clips the end of every utterance.
	 */
	hangoverFrames: number;
	/**
	 * Continuous silence that ends an utterance. The endpointing decision, and
	 * the one knob a user has any business turning: too short truncates anyone
	 * who thinks mid-sentence, too long makes the assistant feel deaf.
	 */
	endpointSilenceMs: number;
	/**
	 * Silence inside an open utterance that raises `speech-pause`, the cue for the
	 * session's early look at the transcript so far. The utterance stays open.
	 * Zero switches the event off. The resolver holds a non-zero value longer than
	 * the hangover (so every frame the recogniser will get is already fed) and at
	 * least two frames shorter than {@link endpointSilenceMs} (so the look has time
	 * to matter); a config with no room between those bounds reads as off.
	 */
	earlyLookSilenceMs: number;
	/** Crossings per sample below which a frame is rumble, not voice. */
	minZeroCrossingRate: number;
	/** Crossings per sample above which a frame is hiss or a transient, not voice. */
	maxZeroCrossingRate: number;
	/** Track the room's noise floor and lift both thresholds above it. */
	adaptiveNoiseFloor: boolean;
	/** Multiple of the noise floor the enter threshold is held above. */
	noiseFloorEnterMargin: number;
	/** Multiple of the noise floor the exit threshold is held above. Below the enter margin. */
	noiseFloorExitMargin: number;
	/**
	 * Hard ceiling on the tracked floor. Chosen so the adapted exit threshold
	 * stays under the level of ordinary conversational speech: a floor that could
	 * climb past the speaker would endpoint people mid-sentence, which is a far
	 * worse failure than failing to reject a loud room.
	 */
	maxNoiseFloor: number;
	/**
	 * Frames at the head of a run during which the floor adapts fast.
	 *
	 * Without this the estimator is useless exactly when it matters: a room whose
	 * noise already clears the absolute enter threshold opens the floor within
	 * `enterFrames` and then never sees a quiet frame to learn from, so it stays
	 * latched open. A short fast pass at the start measures the room before that
	 * can happen. It does NOT suppress onset - a user who talks the instant the
	 * mic opens is still heard immediately - which is safe only because
	 * {@link maxNoiseFloor} bounds how wrong a calibration on speech can be.
	 */
	calibrationFrames: number;
	/**
	 * Share of the speaker's own level under which sound inside an open utterance
	 * is background. Low on purpose: measured on mixed speech, it drops a voice
	 * 16 dB under the speaker and keeps a sentence that trails off by 10 dB.
	 * Cutting that tail is worse than hearing a loud television.
	 */
	foregroundExitRatio: number;
	/** The same share for opening the next utterance. Never below the exit ratio. */
	foregroundEnterRatio: number;
}

/**
 * Tuned for a headset or a laptop mic at arm's length in a normal room.
 *
 * `endpointSilenceMs: 700` is the number to argue about. It is long enough to
 * survive the pause people leave before the second half of a sentence and short
 * enough that a finished request does not feel ignored.
 */
export const DEFAULT_VAD_CONFIG: VadConfig = {
	frameMs: ACAPPELLA_AUDIO_FRAME_MS,
	enterRms: 0.02,
	exitRms: 0.01,
	enterFrames: 4,
	hangoverFrames: 10,
	endpointSilenceMs: 700,
	earlyLookSilenceMs: DEFAULT_EARLY_LOOK_SILENCE_MS,
	minZeroCrossingRate: 0.01,
	maxZeroCrossingRate: 0.3,
	adaptiveNoiseFloor: true,
	noiseFloorEnterMargin: 3,
	noiseFloorExitMargin: 1.8,
	maxNoiseFloor: 0.03,
	calibrationFrames: 10,
	foregroundExitRatio: 0.2,
	foregroundEnterRatio: 0.2,
};

/** How fast the tracked floor follows a quieter room. Fast: quiet is trustworthy. */
const NOISE_FLOOR_FALL = 0.5;
/**
 * How fast it follows a louder one. Deliberately ~4 s: speech is loud too, and a
 * floor that chased it would raise the bar above the speaker mid-sentence.
 */
const NOISE_FLOOR_RISE = 0.005;
/** Rise rate during calibration. ~5 frames to the room's level, not four seconds. */
const NOISE_FLOOR_CALIBRATION_RISE = 0.3;

/**
 * How much sound the in-utterance floor is the quietest frame of. Longer than
 * any stretch of speech without a dip, short enough that a fan starting
 * mid-sentence costs the speaker one extra second.
 */
const OPEN_FLOOR_WINDOW_MS = 1500;
/** How fast the speaker's level follows a louder frame: a few frames, so one click cannot set it. */
const SPEECH_LEVEL_ATTACK = 0.2;
/**
 * Half-life of the speaker's level while they talk. Long: a level that fades
 * within one sentence lets the television back in at the end of it.
 */
const SPEECH_LEVEL_HALF_LIFE_MS = 20_000;
/** Half-life of the reopening bar after speech, so someone who leans back is heard again. */
const REOPEN_HALF_LIFE_MS = 10_000;
/**
 * Half-life of the bar after rejected noise. Short, because that bar has no
 * ceiling: the noise may stop, and the next words may be quieter than it was.
 */
const REJECTED_NOISE_HALF_LIFE_MS = 3000;
/**
 * Ceiling on both speaker-relative thresholds. The same bound `maxNoiseFloor`
 * puts on the exit threshold, for the same reason: it stays under ordinary
 * conversational speech, however loud the last sentence was.
 */
const MAX_FOREGROUND_RMS = 0.05;
/** How far above rejected noise a sound must be to open the floor again. */
const REJECTED_NOISE_MARGIN = 1.25;
/** The latest stretch of an utterance, checked for someone who has just started to talk. */
const RECENT_LEVEL_MS = 300;

/**
 * Fill in and sanitise a partial config.
 *
 * Every out-of-range value is clamped rather than rejected. These numbers reach
 * us from user settings, and a typo in a preference must not be able to throw
 * inside the audio path - a slightly wrong threshold is recoverable, a dead
 * pipeline is not.
 */
export function resolveVadConfig(overrides: Partial<VadConfig> = {}): VadConfig {
	const merged = { ...DEFAULT_VAD_CONFIG, ...overrides };
	const frameMs = Math.max(1, finite(merged.frameMs, DEFAULT_VAD_CONFIG.frameMs));
	const enterRms = clamp(finite(merged.enterRms, DEFAULT_VAD_CONFIG.enterRms), 0, 1);
	const maxNoiseFloor = clamp(finite(merged.maxNoiseFloor, DEFAULT_VAD_CONFIG.maxNoiseFloor), 0, 1);
	const hangoverFrames = Math.max(
		0,
		Math.round(finite(merged.hangoverFrames, DEFAULT_VAD_CONFIG.hangoverFrames))
	);
	const foregroundExitRatio = clamp(
		finite(merged.foregroundExitRatio, DEFAULT_VAD_CONFIG.foregroundExitRatio),
		0,
		1
	);
	// One frame of silence is the shortest endpoint that can exist; anything
	// less would fire `speech-end` on the same frame as `speech-start`.
	const endpointSilenceMs = Math.max(
		frameMs,
		finite(merged.endpointSilenceMs, DEFAULT_VAD_CONFIG.endpointSilenceMs)
	);
	return {
		frameMs,
		enterRms,
		// An exit threshold at or above the enter threshold would make the detector
		// open and close on the same frame, so it is pinned below it.
		exitRms: Math.min(clamp(finite(merged.exitRms, DEFAULT_VAD_CONFIG.exitRms), 0, 1), enterRms),
		enterFrames: Math.max(
			1,
			Math.round(finite(merged.enterFrames, DEFAULT_VAD_CONFIG.enterFrames))
		),
		hangoverFrames,
		endpointSilenceMs,
		earlyLookSilenceMs: resolveEarlyLookSilenceMs(
			finite(merged.earlyLookSilenceMs, DEFAULT_VAD_CONFIG.earlyLookSilenceMs),
			frameMs,
			hangoverFrames,
			endpointSilenceMs
		),
		minZeroCrossingRate: clamp(
			finite(merged.minZeroCrossingRate, DEFAULT_VAD_CONFIG.minZeroCrossingRate),
			0,
			1
		),
		maxZeroCrossingRate: clamp(
			finite(merged.maxZeroCrossingRate, DEFAULT_VAD_CONFIG.maxZeroCrossingRate),
			0,
			1
		),
		adaptiveNoiseFloor: merged.adaptiveNoiseFloor !== false,
		noiseFloorEnterMargin: Math.max(
			1,
			finite(merged.noiseFloorEnterMargin, DEFAULT_VAD_CONFIG.noiseFloorEnterMargin)
		),
		noiseFloorExitMargin: Math.max(
			1,
			finite(merged.noiseFloorExitMargin, DEFAULT_VAD_CONFIG.noiseFloorExitMargin)
		),
		maxNoiseFloor,
		calibrationFrames: Math.max(
			0,
			Math.round(finite(merged.calibrationFrames, DEFAULT_VAD_CONFIG.calibrationFrames))
		),
		foregroundExitRatio,
		// Below the exit ratio, a sound could open an utterance it could not sustain.
		foregroundEnterRatio: Math.max(
			foregroundExitRatio,
			clamp(finite(merged.foregroundEnterRatio, DEFAULT_VAD_CONFIG.foregroundEnterRatio), 0, 1)
		),
	};
}

/**
 * Hold the early-look silence between its two bounds, in whole frames.
 *
 * Longer than the hangover, because until the hangover runs out the frames are
 * still being fed to the recogniser and a look taken then would miss the tail of
 * the last word. At least two frames shorter than the endpoint, because a look
 * that lands on the endpoint frame decides nothing the endpoint was not about to
 * decide anyway. When no value fits between the two (a hangover as long as the
 * endpoint), the look is off rather than wrong.
 */
function resolveEarlyLookSilenceMs(
	value: number,
	frameMs: number,
	hangoverFrames: number,
	endpointSilenceMs: number
): number {
	if (value <= 0) return 0;
	const minMs = (hangoverFrames + 1) * frameMs;
	const maxMs = endpointSilenceMs - 2 * frameMs;
	if (minMs > maxMs) return 0;
	return clamp(value, minMs, maxMs);
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type VadState = 'silence' | 'speech';

export type VadEvent =
	| {
			type: 'speech-start';
			/** Detector time at the START of the first qualifying frame, not at the decision. */
			atMs: number;
	  }
	| {
			/**
			 * The silence inside an open utterance reached `earlyLookSilenceMs`. The
			 * utterance is still open: this is a cue to look, never an endpoint.
			 * Raised once per run of silence.
			 */
			type: 'speech-pause';
			/** Detector time at the END of the last frame that counted as speech. */
			atMs: number;
			/** The open utterance's `speech-start.atMs`. */
			startedAtMs: number;
			/** Silence measured so far, a whole number of frames. */
			silenceMs: number;
	  }
	| {
			type: 'speech-end';
			/** Detector time at the END of the last frame that counted as speech. */
			atMs: number;
			/** The matching `speech-start.atMs`. */
			startedAtMs: number;
			/** `atMs - startedAtMs`. Speech only: the endpoint silence is not in here. */
			durationMs: number;
			/** Silence measured before endpointing, rounded up to a whole frame. */
			trailingSilenceMs: number;
	  };

export interface VadFrameResult {
	/** State AFTER this frame. */
	state: VadState;
	/**
	 * Whether this frame belongs to the utterance and should be fed to STT. True
	 * through the hangover, which is the point of the hangover.
	 */
	active: boolean;
	/**
	 * Whether this frame on its own looks like voice: the full onset test while the
	 * floor is closed, energy above the exit threshold while it is open.
	 *
	 * Deliberately weaker evidence than {@link VadFrameResult.event} - one frame is
	 * not enough to open the floor - and that is exactly what makes it useful. The
	 * pipeline ducks TTS output on the first candidate frame, 80 ms before a
	 * `speech-start` could possibly be confirmed, and restores the gain if the
	 * candidate does not turn into speech.
	 */
	candidate: boolean;
	/** The transition this frame caused, if any. At most one per frame. */
	event: VadEvent | null;
	/** Root mean square of the frame, 0 to 1. */
	rms: number;
	/** Zero crossings per sample, 0 to 1. */
	zeroCrossingRate: number;
	/** The tracked noise floor after this frame. Always zero when adaptation is off. */
	noiseFloor: number;
	/** Detector time at the END of this frame. Frame count times `frameMs`. */
	elapsedMs: number;
	/** Continuous silence up to and including this frame. Zero while speech is live. */
	silenceMs: number;
}

// ---------------------------------------------------------------------------
// Detector
// ---------------------------------------------------------------------------

/**
 * Energy plus zero-crossing voice activity detection over fixed-size frames.
 *
 * Stateful across frames (that is what hysteresis and hangover mean) but with no
 * hidden inputs: the same frame sequence always produces the same event
 * sequence. Instances are cheap; the pipeline holds one per capture run and
 * calls {@link reset} rather than rebuilding.
 */
export class VoiceActivityDetector {
	readonly config: VadConfig;

	private currentState: VadState = 'silence';
	private frameIndex = 0;
	/** Consecutive onset candidates seen while in `silence`. */
	private candidateFrames = 0;
	/** Consecutive silent frames seen while in `speech`. */
	private silenceFrames = 0;
	/**
	 * Starts at zero, meaning "nothing measured yet". That is deliberately the
	 * conservative end: with no estimate the configured absolute thresholds
	 * govern, and the floor can only ever raise them from there. Seeding it at
	 * `exitRms` instead would mean the absolute settings were never the operative
	 * numbers in even a silent room, which makes them impossible to reason about.
	 */
	private noiseFloorValue = 0;
	private speechStartedAtMs = 0;
	/** Frame index just past the last frame that counted as speech. */
	private lastVoicedFrame = 0;
	/** The speaker's level in the open utterance: quick to rise, slow to fall. */
	private speechLevel = 0;
	/** The last frames of the open utterance, oldest first. Its minimum is the room under the speech. */
	private openLevels: number[] = [];
	/**
	 * What a sound must reach to open the floor, set by the utterance that just
	 * ended and fading from there: a share of the speaker's level, or just above a
	 * noise the recogniser found no words in.
	 */
	private reopenRms = 0;
	/** Per-frame decay of {@link reopenRms}, by what set it. */
	private reopenDecay = 1;
	private readonly openFloorFrames: number;
	/** Per-frame decay of {@link speechLevel}. */
	private readonly speechLevelDecay: number;
	private readonly endpointFrames: number;
	/** Silent frames that raise `speech-pause`. Zero when the early look is off. */
	private readonly pauseFrames: number;

	constructor(overrides: Partial<VadConfig> = {}) {
		this.config = resolveVadConfig(overrides);
		this.endpointFrames = Math.max(
			1,
			Math.ceil(this.config.endpointSilenceMs / this.config.frameMs)
		);
		this.pauseFrames = Math.ceil(this.config.earlyLookSilenceMs / this.config.frameMs);
		this.openFloorFrames = Math.max(1, Math.round(OPEN_FLOOR_WINDOW_MS / this.config.frameMs));
		this.speechLevelDecay = this.decayPerFrame(SPEECH_LEVEL_HALF_LIFE_MS);
	}

	get state(): VadState {
		return this.currentState;
	}

	/** The tracked noise floor. Exposed for the level meter and for tests. */
	get noiseFloor(): number {
		return this.config.adaptiveNoiseFloor ? this.noiseFloorValue : 0;
	}

	/** Detector time at the end of the last processed frame. */
	get elapsedMs(): number {
		return this.frameIndex * this.config.frameMs;
	}

	/**
	 * Back to the state a fresh detector is in, including the frame clock. Call
	 * between capture runs: carrying an open `speech` state across a stop would
	 * make the next run's first frame emit a `speech-end` for audio nobody heard.
	 */
	reset(): void {
		this.currentState = 'silence';
		this.frameIndex = 0;
		this.candidateFrames = 0;
		this.silenceFrames = 0;
		this.noiseFloorValue = 0;
		this.speechStartedAtMs = 0;
		this.lastVoicedFrame = 0;
		this.speechLevel = 0;
		this.openLevels = [];
		this.reopenRms = 0;
	}

	/**
	 * End the open utterance now, as if its endpoint silence had just run out.
	 *
	 * The session calls this when its early look is certain the utterance is a
	 * finished command. It returns the SAME `speech-end` a natural endpoint emits
	 * and leaves the detector in the same state, so everything downstream runs the
	 * one endpoint path it already has. With no utterance open there is nothing to
	 * end: it returns `null` and changes nothing.
	 */
	forceEndpoint(): Extract<VadEvent, { type: 'speech-end' }> | null {
		if (this.currentState !== 'speech') return null;
		return this.endpoint();
	}

	/**
	 * End the open utterance because the recogniser finds no new words in it.
	 *
	 * The same `speech-end` as {@link forceEndpoint}, and the sound that held the
	 * utterance open does not open the next one: the floor now takes something
	 * louder than it. That bar fades within seconds, so a noise that stops leaves
	 * nothing behind and one that goes on is judged again.
	 *
	 * Refused (`null`, nothing changed) while the last moments are louder than the
	 * noise: someone has just started to talk over it, and the recogniser's answer
	 * is older than their first word.
	 */
	rejectAsNoise(): Extract<VadEvent, { type: 'speech-end' }> | null {
		if (this.currentState !== 'speech') return null;
		const level = mean(this.openLevels);
		const recentFrames = Math.max(1, Math.round(RECENT_LEVEL_MS / this.config.frameMs));
		if (mean(this.openLevels.slice(-recentFrames)) > level * REJECTED_NOISE_MARGIN) return null;
		const event = this.endpoint();
		this.reopenRms = level * REJECTED_NOISE_MARGIN;
		this.reopenDecay = this.decayPerFrame(REJECTED_NOISE_HALF_LIFE_MS);
		return event;
	}

	/** Convenience over the wire type. Uses the samples, not `frame.rms`, so there is one measure. */
	processFrame(frame: AudioFrame): VadFrameResult {
		return this.process(new Int16Array(frame.pcm));
	}

	/** Classify one frame of signed 16-bit mono PCM. */
	process(samples: Int16Array): VadFrameResult {
		const { rms, zeroCrossingRate } = measure(samples);
		return this.processMeasurement(rms, zeroCrossingRate);
	}

	/**
	 * The classifier proper, over an already-measured frame.
	 *
	 * Split out so tests can drive threshold and hangover behaviour directly
	 * rather than by synthesising PCM that happens to land on a level, and so a
	 * future caller that already has the numbers is not forced to rescan.
	 */
	processMeasurement(rms: number, zeroCrossingRate: number): VadFrameResult {
		const enterThreshold = this.enterThreshold();
		const exitThreshold = this.exitThreshold();
		const quiet = rms < exitThreshold;

		// Measured only while the floor is closed: an open utterance is the one
		// stretch we know is not noise, and feeding it into the estimate is how an
		// adaptive detector talks itself into cutting the speaker off. Steady state
		// also skips a run of onset candidates for the same reason; calibration
		// cannot afford to, since a noisy room is nothing but candidates.
		const calibrating = this.frameIndex < this.config.calibrationFrames;
		if (this.currentState === 'silence' && (calibrating || this.candidateFrames === 0)) {
			this.trackNoiseFloor(rms, calibrating);
		}

		this.trackForeground(rms);

		this.frameIndex += 1;
		let event: VadEvent | null = null;
		let candidate: boolean;

		if (this.currentState === 'silence') {
			candidate =
				rms >= enterThreshold &&
				zeroCrossingRate >= this.config.minZeroCrossingRate &&
				zeroCrossingRate <= this.config.maxZeroCrossingRate;
			this.candidateFrames = candidate ? this.candidateFrames + 1 : 0;

			if (this.candidateFrames >= this.config.enterFrames) {
				// Dated to the start of the FIRST qualifying frame, not to the frame
				// that tipped the count. The onset is what the pre-roll aligns to, and
				// backdating it is the difference between the transcript keeping the
				// first syllable and losing it.
				this.speechStartedAtMs = (this.frameIndex - this.candidateFrames) * this.config.frameMs;
				this.currentState = 'speech';
				this.candidateFrames = 0;
				this.silenceFrames = 0;
				this.lastVoicedFrame = this.frameIndex;
				event = { type: 'speech-start', atMs: this.speechStartedAtMs };
			}
		} else {
			// Hysteresis: anything not under the exit threshold sustains speech, even
			// though it would not have been loud enough to open the floor.
			candidate = !quiet;
			if (quiet) {
				this.silenceFrames += 1;
			} else {
				this.silenceFrames = 0;
				this.lastVoicedFrame = this.frameIndex;
			}

			if (this.silenceFrames >= this.endpointFrames) {
				event = this.endpoint();
			} else if (this.pauseFrames > 0 && this.silenceFrames === this.pauseFrames) {
				// Equality, not `>=`: the count only climbs through the threshold once
				// per run of silence, and speech resets it to zero, which is what re-arms
				// the event for the next pause.
				event = {
					type: 'speech-pause',
					atMs: this.lastVoicedFrame * this.config.frameMs,
					startedAtMs: this.speechStartedAtMs,
					silenceMs: this.silenceFrames * this.config.frameMs,
				};
			}
		}

		return {
			state: this.currentState,
			active: this.currentState === 'speech' && this.silenceFrames <= this.config.hangoverFrames,
			candidate,
			event,
			rms,
			zeroCrossingRate,
			noiseFloor: this.noiseFloor,
			elapsedMs: this.elapsedMs,
			silenceMs: this.silenceFrames * this.config.frameMs,
		};
	}

	/** Close the open utterance: build its `speech-end` and reset to silence. */
	private endpoint(): Extract<VadEvent, { type: 'speech-end' }> {
		const atMs = this.lastVoicedFrame * this.config.frameMs;
		const event = {
			type: 'speech-end' as const,
			atMs,
			startedAtMs: this.speechStartedAtMs,
			durationMs: atMs - this.speechStartedAtMs,
			trailingSilenceMs: this.silenceFrames * this.config.frameMs,
		};
		// What the utterance taught about the room outlives it. Otherwise a noise
		// that started mid-sentence would open the next utterance by itself.
		const openFloor = this.openFloor();
		this.noiseFloorValue = Math.min(
			this.config.maxNoiseFloor,
			Math.max(this.noiseFloorValue, openFloor)
		);
		this.reopenRms = Math.max(
			openFloor * this.config.noiseFloorExitMargin,
			this.foregroundRms(this.config.foregroundEnterRatio)
		);
		this.reopenDecay = this.decayPerFrame(REOPEN_HALF_LIFE_MS);
		this.speechLevel = 0;
		this.openLevels = [];
		this.currentState = 'silence';
		this.candidateFrames = 0;
		this.silenceFrames = 0;
		return event;
	}

	private enterThreshold(): number {
		if (!this.config.adaptiveNoiseFloor) return this.config.enterRms;
		return Math.max(
			this.config.enterRms,
			this.noiseFloorValue * this.config.noiseFloorEnterMargin,
			this.reopenRms
		);
	}

	private exitThreshold(): number {
		if (!this.config.adaptiveNoiseFloor) return this.config.exitRms;
		const floor = Math.max(this.noiseFloorValue, this.openFloor());
		return Math.max(
			this.config.exitRms,
			floor * this.config.noiseFloorExitMargin,
			this.foregroundRms(this.config.foregroundExitRatio)
		);
	}

	private decayPerFrame(halfLifeMs: number): number {
		return Math.pow(0.5, this.config.frameMs / halfLifeMs);
	}

	/** A share of the speaker's level, bounded so a shout cannot deafen the detector. */
	private foregroundRms(ratio: number): number {
		return Math.min(MAX_FOREGROUND_RMS, this.speechLevel * ratio);
	}

	/**
	 * The room's level under the open utterance: its quietest recent frame.
	 *
	 * Zero until a whole window has been heard, since the quietest frame of a
	 * first syllable is speech. Not bounded by `maxNoiseFloor`, which guards an
	 * estimate that may have been taken on speech: a whole window without one dip
	 * is not speech, however loud it is.
	 */
	private openFloor(): number {
		if (!this.config.adaptiveNoiseFloor || this.openLevels.length < this.openFloorFrames) return 0;
		return Math.min(...this.openLevels);
	}

	/** Follow the speaker while the floor is open, and let the reopening bar fade while it is not. */
	private trackForeground(rms: number): void {
		if (this.currentState === 'silence') {
			this.reopenRms *= this.reopenDecay;
			return;
		}
		this.speechLevel =
			rms > this.speechLevel
				? this.speechLevel + SPEECH_LEVEL_ATTACK * (rms - this.speechLevel)
				: this.speechLevel * this.speechLevelDecay;
		this.openLevels.push(rms);
		if (this.openLevels.length > this.openFloorFrames) this.openLevels.shift();
	}

	private trackNoiseFloor(rms: number, calibrating: boolean): void {
		if (!this.config.adaptiveNoiseFloor) return;
		const rise = calibrating ? NOISE_FLOOR_CALIBRATION_RISE : NOISE_FLOOR_RISE;
		const alpha = rms < this.noiseFloorValue ? NOISE_FLOOR_FALL : rise;
		this.noiseFloorValue = Math.min(
			this.config.maxNoiseFloor,
			this.noiseFloorValue + alpha * (rms - this.noiseFloorValue)
		);
	}
}

/** Sugar for `new VoiceActivityDetector(...)`, matching the rest of A Cappella's factories. */
export function createVoiceActivityDetector(
	overrides: Partial<VadConfig> = {}
): VoiceActivityDetector {
	return new VoiceActivityDetector(overrides);
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

function mean(values: readonly number[]): number {
	if (values.length === 0) return 0;
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Full-scale magnitude of a signed 16-bit sample. */
const INT16_SCALE = 0x8000;

/**
 * RMS and zero-crossing rate in one pass over the frame.
 *
 * The worklet already reports an RMS, but it measures the float samples before
 * quantisation while this measures what actually arrived, and the zero-crossing
 * scan has to walk the array regardless. One measure of the same bytes beats two
 * measures that disagree in the third decimal place.
 */
export function measure(samples: Int16Array): { rms: number; zeroCrossingRate: number } {
	const length = samples.length;
	if (length === 0) return { rms: 0, zeroCrossingRate: 0 };

	let sumSquares = 0;
	let crossings = 0;
	let previousPositive = samples[0] >= 0;

	for (let i = 0; i < length; i++) {
		const value = samples[i] / INT16_SCALE;
		sumSquares += value * value;
		const positive = samples[i] >= 0;
		if (i > 0 && positive !== previousPositive) crossings += 1;
		previousPositive = positive;
	}

	return {
		rms: Math.sqrt(sumSquares / length),
		zeroCrossingRate: length > 1 ? crossings / (length - 1) : 0,
	};
}

function clamp(value: number, min: number, max: number): number {
	return value < min ? min : value > max ? max : value;
}

function finite(value: number, fallback: number): number {
	return Number.isFinite(value) ? value : fallback;
}
