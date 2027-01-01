/**
 * A Cappella duplex audio pipeline.
 *
 * The join between the hidden audio host (microphone in, TTS out) and the voice
 * session (STT in, speech runs out). Frames arrive here at 50/s and this module
 * decides, per frame, one of three things: feed it to the speech recogniser, hold
 * it in the pre-roll, or drop it and say so.
 *
 * **Full duplex, not half.** The microphone stays open while the assistant
 * speaks. That is only safe because capture and playback share one `AudioContext`
 * in the audio host, so Chromium's echo canceller has our own output as a
 * reference and subtracts it: what reaches the VAD during playback is the user,
 * not the assistant. Barge-in is therefore just the VAD firing `speech-start`
 * while the session is in `speaking`, and the response is immediate - flush the
 * queued audio in the host, cancel the TTS run, take the floor back - rather than
 * waiting for a sentence boundary.
 *
 * **Nothing here is buffered without a bound.** The only queue is the pre-roll
 * ring, whose capacity is fixed in frames at construction. Audio that arrives
 * with nowhere to go is counted and periodically logged, never accumulated: a
 * pipeline that quietly grows a queue while the session is busy trades a moment
 * of silence for an unbounded memory leak and a transcript minutes out of date.
 *
 * **The pre-roll is what makes a wake word usable.** Capture runs before the
 * floor opens, so the ~500 ms preceding a wake word or a hotkey is already in
 * hand and is fed to STT ahead of the live frames. Without it "Maestro, what's
 * the status" reaches the recogniser as "...what's the status". The same buffer
 * covers barge-in: the syllables spoken over the assistant are in the ring before
 * the interrupt lands, so they survive the transition into `listening`.
 *
 * **The early look ends a finished command at its first pause.** The detector
 * raises `speech-pause` after a short silence inside an utterance. When the
 * recogniser can `peek`, the session is asked whether the words so far are a
 * finished command, and a yes ends the utterance there through the same endpoint
 * a natural silence takes. The answer arrives frames later, so it counts only if
 * nothing moved on meanwhile: speech that resumed, an endpoint, a new session
 * state or capture run, another recogniser. Otherwise the utterance ends on the
 * detector's own silence, as it always did.
 *
 * **Sound with no words in it does not hold an utterance open.** The detector
 * hears level, not language, so a running tap or a clattering keyboard as loud as
 * the speaker looks like more speech. While an utterance stays open the pipeline
 * asks a recogniser that can `peek` what it has every {@link WORD_CHECK_MS}. Two
 * reads in a row with the same words (or a first read with none) mean the rest is
 * noise: the utterance ends there, and the detector is told to hold out for
 * something louder.
 *
 * Deliberately free of Electron and of the concrete session service: frames,
 * commands, and the session come in as injected seams. That keeps the whole thing
 * unit-testable with generated PCM, and lets Phase 10's phone drive the identical
 * pipeline with frames that arrived over WebRTC instead of over IPC.
 */

import {
	ACAPPELLA_AUDIO_FRAME_MS,
	type AudioFrame,
	type AudioHostCommand,
	type AudioHostStatus,
} from '../../../shared/acappella/audio-host';
import type { InterruptSource } from '../../../shared/acappella/protocol';
import type { SttProvider } from '../../../shared/acappella/providers';
import type { VoiceSessionState } from '../../../shared/acappella/session-state';
import { EARLY_LOOK_MAX_UTTERANCE_MS } from '../../../shared/acappella/voice-controls';
import type { SpeechEnding } from '../../../shared/acappella/voice-controls';
import { errorText } from '../../../shared/serializeError';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { DEFAULT_VAD_CONFIG, VoiceActivityDetector } from './vad';
import type { VadConfig, VadFrameResult } from './vad';

const LOG_CONTEXT = 'ACappella';

/**
 * How much audio preceding the floor opening is kept. 500 ms is about one spoken
 * word: enough to cover the gap between a wake word firing and the session
 * reaching `listening`, short enough that the ring is 25 frames of 320 samples.
 */
export const DEFAULT_PRE_ROLL_MS = 500;

/**
 * Hard ceiling on the pre-roll, and with it on every byte this module holds. A
 * setting is a number a user can get wrong; the cap is what makes "bounded" a
 * property of the code rather than of the configuration.
 */
export const MAX_PRE_ROLL_MS = 5000;

/** Output gain while a possible barge-in is being confirmed. Audible, but the user wins. */
const DEFAULT_DUCK_GAIN = 0.2;

/** Ramp for the duck and for its restore. Fast enough to feel instant, slow enough not to click. */
const DEFAULT_DUCK_RAMP_MS = 60;

/**
 * How long after the microphone opens a voice cannot cut a reply off.
 *
 * A device opened while Maestro is already talking hears Maestro first: the echo
 * canceller has had no time to learn the speaker, and the detector has just
 * measured its noise floor against that echo. In the field every such opening was
 * read as the user interrupting, 0.34 to 0.45 s in. After this the detector
 * starts again, on the canceller's settled output.
 */
const MIC_SETTLE_MS = 1_000;

/**
 * In live mode the start of every reply is measured, to learn how much of it comes
 * back into the microphone. This is for how long, and how far above the loudest moment
 * of that a voice has to be to cut the reply off. Speech measured over six voices never
 * rose this far above its own first second for {@link ECHO_CUT_FRAMES} frames.
 */
const ECHO_MEASURE_MS = 1_000;
const ECHO_CUT_FACTOR = 1.5;
const ECHO_CUT_FRAMES = 4;
/** A voice that is silent for less than this is between two sentences of one reply. */
const REPLY_GAP_MS = 2_000;

interface SpeakerLevel {
	/** It was taken for the user once. From then on nothing but loudness cuts a reply off. */
	known: boolean;
	framesMeasured: number;
	/** The loudest frame of what was measured. */
	peak: number;
	/** The loudest frame so far. For the log. */
	loudest: number;
	/** Frames in a row above the level that cuts a reply off. */
	loudFrames: number;
}

const unmeasuredSpeaker = (): SpeakerLevel => ({
	known: false,
	framesMeasured: 0,
	peak: 0,
	loudest: 0,
	loudFrames: 0,
});

/** States in which a reply is cut off through the session, which decides if it may be. */
const CUTTABLE_STATES: ReadonlySet<VoiceSessionState> = new Set(['speaking', 'dispatching']);

/** Dropped frames between warnings: 500 frames is 10 s of audio going nowhere. */
const DROP_LOG_INTERVAL = 500;

/**
 * How long an utterance may stay open without a new word. Longer than a drawn-out
 * "hmm" and than the recogniser's own partial cadence, so the read it asks for is
 * normally one that was due anyway.
 */
export const WORD_CHECK_MS = 2500;

// ---------------------------------------------------------------------------
// Seams
// ---------------------------------------------------------------------------

// How an utterance ended. Shared, because the turn telemetry carries it to the
// CLI and the latency card; re-exported for the pipeline's own callers.
export type { SpeechEnding };

/**
 * The slice of `VoiceSessionService` the pipeline needs. Narrow on purpose: the
 * pipeline reads the state machine and performs exactly one action on it, and
 * anything wider would invite it to start driving turns.
 */
export interface AudioPipelineSession {
	getState(): VoiceSessionState;
	/** Barge-in: cancels the speech run and keeps the floor. False when nothing was speaking. */
	interrupt(source?: InterruptSource): boolean;
	/**
	 * Whether speech may cut a reply off. False while a Wake word session is
	 * waiting for its phrase: the room is not talking to it. Absent means yes.
	 */
	acceptsVoiceBargeIn?(): boolean;
	/** The user talks over the end of a reply that is still sounding after its turn ended. */
	noteTalkOver?(): void;
	/** Whether frames go to the recogniser during a turn too: Tab mode takes the next line at once. */
	keepsListening?(): boolean;
	/** Whether live mode answers, and so whether its voice is measured against the user's. */
	isLiveNow?(): boolean;
}

export interface AudioPipelineOptions {
	session: AudioPipelineSession;
	/**
	 * The recogniser for the current session, or null when none is running. Read
	 * per frame rather than captured, so a provider swap between sessions cannot
	 * leave the pipeline feeding a stopped recogniser.
	 */
	getStt: () => SttProvider | null;
	/** Sends a command to the audio host window. */
	sendCommand: (command: AudioHostCommand) => void;
	/**
	 * The microphone the user picked, read at each start rather than captured.
	 *
	 * A function because the setting can change between sessions, and a value
	 * frozen at construction would keep opening the device the user has since
	 * stopped choosing.
	 */
	getInputDeviceId?: () => string | undefined;
	vad?: Partial<VadConfig>;
	/** Audio retained ahead of the floor opening. Clamped to {@link MAX_PRE_ROLL_MS}. */
	preRollMs?: number;
	/** Gain TTS output is ducked to while a barge-in is being confirmed. */
	duckGain?: number;
	/** Ramp length for ducking and restoring. */
	duckRampMs?: number;
	/** Per frame, after the frame has been classified and routed. The level-meter seam. */
	onFrame?: (info: AudioPipelineFrameInfo) => void;
	/** A barge-in was performed: TTS was flushed and cancelled, the floor is back. */
	onBargeIn?: () => void;
	/**
	 * The detector decided the user stopped talking, at the moment it decided.
	 *
	 * This is the only place that instant is known: the recogniser learns about it
	 * as a `flush()` and the session learns about it as a transcript, so a turn
	 * timed from either would silently exclude the decode. It is the zero point of
	 * every span in `telemetry/turn-metrics.ts`.
	 *
	 * `ending` says which endpoint it was: the detector's own silence, one the
	 * early look forced at a pause ({@link onSpeechPause}), or one forced because
	 * the sound that went on had no words in it.
	 */
	onSpeechEnd?: (ending: SpeechEnding) => void;
	/**
	 * The recogniser is done with an ended utterance, whether or not it found
	 * words. Fires once for every {@link onSpeechEnd}.
	 */
	onUtteranceSettled?: () => void;
	/**
	 * The detector confirmed sound the recogniser is being fed: the start of an
	 * utterance, which may turn out to have no words in it (a "hmm"). Paired with
	 * {@link onSpeechEnd}, which fires for every start that was fed.
	 */
	onSpeechStart?: () => void;
	/**
	 * The early look at a pause inside an utterance.
	 *
	 * Called on `speech-pause`, only when the recogniser can `peek`, with that peek
	 * bound to it. Resolving `true` ends the utterance now rather than after the
	 * endpoint silence. The answer only moves the endpoint: what runs still comes
	 * from the final decode. An answer that arrives after the utterance moved on
	 * (speech resumed, it ended, the session or recogniser changed), and a
	 * rejection, do nothing.
	 */
	onSpeechPause?: (peek: () => Promise<string | null>) => Promise<boolean>;
}

export interface AudioPipelineFrameInfo {
	frame: AudioFrame;
	result: VadFrameResult;
	/** Whether this frame reached the recogniser. False means it went to the pre-roll. */
	delivered: boolean;
}

/**
 * Counters, all monotonic within a capture run.
 *
 * These exist because every interesting audio failure is silent: a recogniser
 * that never hears anything, an IPC channel shedding frames under load, and a
 * healthy pipeline all look identical from the outside.
 */
export interface AudioPipelineStats {
	framesReceived: number;
	/** Frames handed to `SttProvider.feed()`, including replayed pre-roll. */
	framesDelivered: number;
	/** Frames that arrived with no recogniser to take them. The pre-roll holds the last few. */
	framesDropped: number;
	/** Frames replayed out of the pre-roll when the floor opened. */
	preRollFramesDelivered: number;
	/** Frames missing between two `seq` values: the IPC channel shed them, not us. */
	sequenceGaps: number;
	bargeIns: number;
	/** Throws out of `feed()`. Counted rather than propagated: see {@link AudioPipeline.handleFrame}. */
	feedErrors: number;
	/** VAD onsets seen while feeding. Zero over a spoken run means the room never cleared the gate. */
	speechStarts: number;
	/**
	 * VAD endpoints forwarded as a recogniser flush. A final transcript needs
	 * one, so starts without ends means the room never went quiet enough.
	 */
	speechEnds: number;
	/**
	 * Endpoints an early look forced before the endpoint silence ran out. Also
	 * counted in `speechEnds`: each is the same endpoint, only sooner.
	 */
	earlyEndpoints: number;
	/** Endpoints forced because sound went on with no new words. Also in `speechEnds`. */
	noiseEndpoints: number;
	/** Loudest frame this run, RMS 0 to 1. */
	peakRms: number;
}

// ---------------------------------------------------------------------------
// Pre-roll ring
// ---------------------------------------------------------------------------

/**
 * Fixed-capacity ring of PCM frames, oldest evicted first.
 *
 * Eviction is the normal case, not an error: this is a sliding window over the
 * last N frames, so a frame ageing out has done its job. That is why it keeps no
 * drop counter - the pipeline's `framesDropped` counts audio that had nowhere to
 * go, which is a different and much more interesting fact.
 */
export class AudioFrameRing {
	private readonly frames: Int16Array[] = [];

	constructor(readonly capacity: number) {}

	get size(): number {
		return this.frames.length;
	}

	push(samples: Int16Array): void {
		if (this.capacity <= 0) return;
		if (this.frames.length >= this.capacity) this.frames.shift();
		this.frames.push(samples);
	}

	/** Take everything, oldest first, and empty the ring. */
	drain(): Int16Array[] {
		return this.frames.splice(0, this.frames.length);
	}

	clear(): void {
		this.frames.length = 0;
	}
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

export class AudioPipeline {
	private readonly options: AudioPipelineOptions;
	private readonly vad: VoiceActivityDetector;
	private readonly preRoll: AudioFrameRing;
	private readonly frameMs: number;
	private readonly duckGain: number;
	private readonly duckRampMs: number;

	private running = false;
	/** Whether the previous frame was delivered, so the pre-roll drains on the edge. */
	private feeding = false;
	private ducked = false;
	private lastState: VoiceSessionState = 'idle';
	private lastSeq = 0;
	private dropsSinceLog = 0;
	/** One Sentry report per run: a broken `feed()` breaks on every one of 50 frames a second. */
	private reportedFeedError = false;
	/**
	 * Moves on at anything that makes an early look's answer stale: a voiced
	 * frame, any detector event, a session state change, a new capture run. A look
	 * keeps the value it was taken at and is honoured only while that still holds.
	 * A counter, not object identity: the session and the recogniser are the same
	 * objects across every utterance of a run, and across runs.
	 */
	private lookGeneration = 0;
	/** The open utterance's word check, or null when no utterance is being fed. */
	private wordCheck: WordCheck | null = null;
	/** Utterances the recogniser is still finishing. It cannot read a new one meanwhile. */
	private settling = 0;
	/** Frames since the microphone opened, up to {@link MIC_SETTLE_MS} worth. */
	private framesSinceOpen = 0;
	/** The host is playing something, whatever the session is doing. */
	private playbackActive = false;
	/** How loud a reply is in the microphone. Live mode only. */
	private speaker = unmeasuredSpeaker();
	/** Live mode answers, so this reply is measured. Asked once a reply, not 50 times a second. */
	private measuresReply = false;
	/** Frames since something last played. */
	private quietFrames = 0;
	/** The user has cut off what is playing; the host has not said it is quiet yet. */
	private playbackCut = false;
	/** The audio the host had queued at its last report, and when that was. */
	private playbackQueue: { ms: number; at: number } | null = null;
	private stats = emptyStats();

	constructor(options: AudioPipelineOptions) {
		this.options = options;
		this.vad = new VoiceActivityDetector(options.vad);
		this.frameMs = this.vad.config.frameMs || ACAPPELLA_AUDIO_FRAME_MS;
		this.preRoll = new AudioFrameRing(
			Math.max(0, Math.round(resolvePreRollMs(options.preRollMs) / this.frameMs))
		);
		this.duckGain = clamp01(options.duckGain ?? DEFAULT_DUCK_GAIN);
		this.duckRampMs = Math.max(0, options.duckRampMs ?? DEFAULT_DUCK_RAMP_MS);
	}

	get isRunning(): boolean {
		return this.running;
	}

	/** Frames of audio the pre-roll can hold. Zero disables it. */
	get preRollCapacity(): number {
		return this.preRoll.capacity;
	}

	/** Speech handed to the host is still being heard. */
	get isPlaybackActive(): boolean {
		return this.playbackActive;
	}

	/** Speech in the host that has not sounded yet, or null when it never reported. */
	get playbackQueuedMs(): number | null {
		if (!this.playbackQueue) return null;
		return Math.max(0, this.playbackQueue.ms - (Date.now() - this.playbackQueue.at));
	}

	getStats(): AudioPipelineStats {
		return { ...this.stats };
	}

	/** Open the microphone. Idempotent: a second start is not a second device. */
	start(): void {
		if (this.running) return;
		this.running = true;
		this.resetRun();
		this.options.sendCommand({
			kind: 'start-capture',
			deviceId: this.options.getInputDeviceId?.(),
		});
	}

	/**
	 * Close the microphone and stop any speech.
	 *
	 * Both halves, because a session that ends mid-sentence must not keep talking
	 * into a room whose microphone it just released.
	 */
	stop(): void {
		if (!this.running) return;
		this.closeCapture();
		this.options.sendCommand({ kind: 'flush' });
		this.ducked = false;
	}

	/**
	 * Close the microphone and leave speech alone.
	 *
	 * The session is still live: a reply being spoken when the user gates the
	 * microphone (`listen-gate`) is one they are still listening to, and flushing
	 * it would turn "stop hearing me" into "stop talking".
	 */
	pause(): void {
		if (!this.running) return;
		// A duck is lifted by the frame that follows the candidate, and no more
		// frames are coming. Left in place, the reply would play out at the ducked
		// gain with nothing ever restoring it.
		if (this.ducked) this.setDuck(false);
		this.closeCapture();
	}

	private closeCapture(): void {
		this.running = false;
		this.options.sendCommand({ kind: 'stop-capture' });
		this.logDropSummary();
		this.resetRun();
	}

	/**
	 * Classify one captured frame and route it.
	 *
	 * The order matters: the session state is read first so a detector reset lands
	 * before the frame is classified rather than after it, the VAD then sees every
	 * frame regardless of state (it is how barge-in is detected in the one state
	 * where audio is not being fed anywhere), barge-in is handled before delivery
	 * so the frame the user interrupted with is itself delivered, and only then is
	 * the frame either fed or shelved.
	 */
	handleFrame(frame: AudioFrame): void {
		if (!this.running) return;

		this.stats.framesReceived += 1;
		this.trackSequence(frame.seq);

		this.syncSessionState();
		const samples = new Int16Array(frame.pcm);
		const result = this.vad.process(samples);
		if (result.rms > this.stats.peakRms) this.stats.peakRms = result.rms;
		// Speech, or any turn of the detector, leaves a pending early look stale.
		if (result.candidate || result.event) this.lookGeneration += 1;

		if (!this.playbackActive) this.quietFrames += 1;
		this.handleDuplex(result);

		const delivered = this.deliver(samples, result);
		this.options.onFrame?.({ frame, result, delivered });
	}

	/**
	 * React to the audio host's control plane.
	 *
	 * Only the events that invalidate what the pipeline is holding: a capture that
	 * started or stopped resets the detector (carrying an open speech state across
	 * a device restart would endpoint audio nobody spoke), and a microphone error
	 * makes the pre-roll a record of a device that is gone.
	 */
	handleStatus(status: AudioHostStatus): void {
		switch (status.kind) {
			case 'capture-start':
				this.resetRun();
				break;
			case 'playback-state':
				this.notePlayback(status.playing);
				this.playbackQueue = { ms: status.queuedMs, at: Date.now() };
				break;
			case 'capture-stop':
			case 'mic-error':
				this.logDropSummary();
				this.resetRun();
				break;
			default:
				break;
		}
	}

	/**
	 * The speaker was just taken for the user. From here on, until capture starts
	 * again, only a voice clearly louder than the speaker cuts a reply off. How loud
	 * the speaker is gets measured over the first second of the next reply, and
	 * nothing cuts that second off.
	 */
	expectEcho(): void {
		this.speaker = { ...unmeasuredSpeaker(), known: true };
	}

	/** Stop and drop everything held. Safe to call more than once. */
	dispose(): void {
		this.stop();
		this.preRoll.clear();
	}

	// -- Internals -----------------------------------------------------------

	/**
	 * A gap in `seq` means frames were shed between the worklet and here, which is
	 * the one drop this module cannot prevent and therefore must not hide.
	 */
	private trackSequence(seq: number): void {
		if (this.lastSeq > 0 && seq > this.lastSeq + 1) {
			this.stats.sequenceGaps += seq - this.lastSeq - 1;
		}
		this.lastSeq = seq;
	}

	/**
	 * Reset the detector when the session starts speaking.
	 *
	 * Barge-in needs a closed floor to fire `speech-start` from, and the VAD can
	 * still be open (hangover, or a recogniser that endpointed before the VAD did)
	 * when playback begins. Leaving it open would swallow the first interruption
	 * for as long as the hangover lasts. The reset also re-runs the noise-floor
	 * calibration against whatever the echo canceller leaves behind, which is the
	 * right floor to measure while our own voice is in the room.
	 */
	private syncSessionState(): void {
		const state = this.options.session.getState();
		if (state === this.lastState) return;
		if (state === 'speaking') this.vad.reset();
		this.lastState = state;
		this.lookGeneration += 1;
	}

	/**
	 * Duck on suspicion, interrupt on confirmation.
	 *
	 * The duck fires on the first candidate frame, which is up to `enterFrames`
	 * ahead of a confirmed `speech-start` - 80 ms of the user hearing themselves
	 * win the room rather than talking into a wall. If the candidate turns out to
	 * be a cough or a door, the gain goes straight back up and nothing was
	 * cancelled.
	 */
	private handleDuplex(result: VadFrameResult): void {
		// Asleep in Wake word mode: not even a duck. The phrase, once the recogniser
		// has it, is what interrupts (the session does that itself).
		if (this.options.session.acceptsVoiceBargeIn?.() === false) {
			if (this.ducked) this.setDuck(false);
			return;
		}
		if (this.isMicSettling()) return;
		if (this.playbackActive) this.measureSpeaker(result);
		if (this.speakerIsLoud()) {
			if (this.ducked) this.setDuck(false);
			this.cutOverEcho(result);
			return;
		}
		// The session accepts this only when Force Send is on and delivery was
		// acknowledged. The same pre-roll replay preserves the first word.
		if (this.lastState === 'dispatching' && result.event?.type === 'speech-start') {
			this.noteCut(result);
			this.bargeIn();
			return;
		}
		// Speech is handed to the host faster than it is heard, so the session is
		// often listening again with the end of the reply still playing. Talking
		// over that end silences it; the floor is already the user's.
		if (this.lastState === 'listening' && this.playbackActive) {
			if (result.event?.type === 'speech-start') {
				this.noteCut(result);
				this.cutTail();
			} else if (this.ducked) this.setDuck(false);
			return;
		}
		if (this.lastState !== 'speaking') {
			// Playback ended on its own while a duck was in place. Nothing will
			// restore the gain if this does not: `flush()` only runs on barge-in.
			if (this.ducked) this.setDuck(false);
			return;
		}

		if (result.event?.type === 'speech-start') {
			this.noteCut(result);
			this.bargeIn();
			return;
		}

		if (result.candidate !== this.ducked) this.setDuck(result.candidate);
	}

	/** Learn how loud the reply is in the microphone, from its first second. */
	private measureSpeaker(result: VadFrameResult): void {
		const { speaker } = this;
		if (!speaker.known && !this.measuresReply) return;
		if (this.playbackCut || !this.isCuttable()) return;
		speaker.loudest = Math.max(speaker.loudest, result.rms);
		if (speaker.framesMeasured >= this.framesToMeasure()) return;
		speaker.framesMeasured += 1;
		speaker.peak = Math.max(speaker.peak, result.rms);
		if (speaker.framesMeasured < this.framesToMeasure()) return;
		logger.info(
			`Speaker in the microphone: ${speaker.peak.toFixed(3)} in the first second of a reply; a voice above ${this.cutLevel().toFixed(3)} cuts it off`,
			LOG_CONTEXT
		);
	}

	private framesToMeasure(): number {
		return Math.round(ECHO_MEASURE_MS / this.frameMs);
	}

	private isCuttable(): boolean {
		return this.lastState === 'listening' || CUTTABLE_STATES.has(this.lastState);
	}

	private cutLevel(): number {
		return Math.max(this.speaker.peak * ECHO_CUT_FACTOR, DEFAULT_VAD_CONFIG.enterRms);
	}

	/** The detector would hear what is playing as speech, so loudness decides instead. */
	private speakerIsLoud(): boolean {
		if (!this.playbackActive) return false;
		if (this.speaker.known) return true;
		return (
			this.speaker.framesMeasured >= this.framesToMeasure() &&
			this.cutLevel() > DEFAULT_VAD_CONFIG.enterRms
		);
	}

	private cutOverEcho(result: VadFrameResult): void {
		const { speaker } = this;
		if (this.playbackCut || !this.isCuttable()) return;
		if (speaker.framesMeasured < this.framesToMeasure()) return;
		speaker.loudFrames = result.rms > this.cutLevel() ? speaker.loudFrames + 1 : 0;
		if (speaker.loudFrames < ECHO_CUT_FRAMES) return;
		speaker.loudFrames = 0;
		this.noteCut(result);
		this.playbackCut = true;
		if (this.lastState === 'listening') this.cutTail();
		else this.bargeIn();
	}

	/** Levels only, never words: what a room does to a reply is known from these. */
	private noteCut(result: VadFrameResult): void {
		const { speaker } = this;
		const measured = speaker.framesMeasured >= this.framesToMeasure();
		logger.info(
			`Barge-in: speech detected over playback (level ${result.rms.toFixed(3)}, floor ${result.noiseFloor.toFixed(3)}, ` +
				`speaker ${speaker.peak.toFixed(3)}${measured ? '' : ' so far'}, needed ${this.cutLevel().toFixed(3)}${speaker.known ? ', echo known' : ''})`,
			LOG_CONTEXT
		);
		// What was measured up to here can hold the user's own voice.
		if (!speaker.known) this.speaker = unmeasuredSpeaker();
	}

	/** Silence the end of a reply whose turn is over. The floor is already the user's. */
	private cutTail(): void {
		this.options.session.noteTalkOver?.();
		this.options.sendCommand({ kind: 'flush' });
		this.ducked = false;
	}

	private notePlayback(playing: boolean): void {
		if (playing === this.playbackActive) return;
		const wasLoud = this.speakerIsLoud();
		this.playbackActive = playing;
		if (playing) this.measuresReply = this.options.session.isLiveNow?.() === true;
		if (playing && !this.speaker.known && this.quietFrames * this.frameMs >= REPLY_GAP_MS) {
			this.speaker = unmeasuredSpeaker();
		}
		// After a cut, the loudest thing in there was the user.
		if (!playing && !this.playbackCut) this.noteLoudest();
		this.quietFrames = 0;
		// The detector has been open on the speaker. Left open, it would hand the
		// recogniser the last of the reply as something the user said.
		if (!playing && wasLoud && !this.playbackCut) {
			this.vad.reset();
			this.preRoll.clear();
		}
		this.playbackCut = false;
	}

	/** How far a reply rose above its first second, which is what the factor is for. */
	private noteLoudest(): void {
		const { speaker } = this;
		if (speaker.framesMeasured < this.framesToMeasure()) return;
		logger.info(
			`Speaker in the microphone: ${speaker.loudest.toFixed(3)} at its loudest, ${speaker.peak.toFixed(3)} in its first second`,
			LOG_CONTEXT
		);
	}

	/** True while a reply is playing into a microphone that has only just opened. */
	private isMicSettling(): boolean {
		const needed = Math.round(MIC_SETTLE_MS / this.frameMs);
		if (this.framesSinceOpen >= needed) return false;
		this.framesSinceOpen += 1;
		if (this.lastState !== 'speaking') return false;
		if (this.framesSinceOpen === needed) this.vad.reset();
		return true;
	}

	/**
	 * Cut the assistant off.
	 *
	 * Flush first: it is the only step the user can hear, and it costs one IPC
	 * message. Cancelling the provider and moving the state machine is bookkeeping
	 * that can happen while the room is already quiet. Except while a request is on
	 * its way out: that may not be cut off, and then neither is the line that says so,
	 * because nobody would be listening to what comes instead.
	 */
	private bargeIn(): void {
		const asksFirst = this.lastState === 'dispatching';
		if (asksFirst && !this.options.session.interrupt('voice')) {
			this.playbackCut = false;
			return;
		}
		this.options.sendCommand({ kind: 'flush' });
		// The host restores gain to 1 as part of a flush, so the local flag has to
		// follow or the next duck would be a no-op.
		this.ducked = false;

		const interrupted = asksFirst || this.options.session.interrupt('voice');
		if (!interrupted) {
			// The session moved on between the frame and here (the speech run ended by
			// itself). The flush was still correct, and there is nothing to report.
			return;
		}

		this.stats.bargeIns += 1;
		this.lastState = this.options.session.getState();
		this.options.onBargeIn?.();
	}

	private setDuck(ducked: boolean): void {
		this.ducked = ducked;
		this.options.sendCommand({
			kind: 'duck',
			gain: ducked ? this.duckGain : 1,
			ms: this.duckRampMs,
		});
	}

	/**
	 * Feed the frame, or shelve it in the pre-roll.
	 *
	 * The pre-roll is filled only while NOT feeding: once frames are reaching the
	 * recogniser there is nothing to pre-roll, and keeping a second copy would
	 * replay audio the recogniser already has the next time the floor closes and
	 * reopens.
	 */
	private deliver(samples: Int16Array, result: VadFrameResult): boolean {
		const stt = this.options.getStt();
		// The end of a reply still sounds after its turn is over. Until somebody talks
		// over it, all the microphone has is that sound, and it would stand in front of
		// the user's words in the transcript. It waits in the pre-roll, so the start of
		// what they say is there when they do.
		const talkedOver = this.speakerIsLoud()
			? this.playbackCut
			: result.active || result.event !== null;
		const onlyReply = this.playbackActive && !talkedOver;
		const canFeed =
			stt !== null &&
			!onlyReply &&
			(this.lastState === 'listening' || this.options.session.keepsListening?.() === true);

		if (!canFeed) {
			this.feeding = false;
			this.wordCheck = null;
			this.preRoll.push(samples);
			this.stats.framesDropped += 1;
			this.countDropForLogging();
			return false;
		}

		if (!this.feeding) {
			this.feeding = true;
			this.drainPreRoll(stt);
		}

		// The detector's verdict travels with the frame. A local recogniser uses
		// it to leave a quiet room undecoded; everything else ignores it.
		this.feed(stt, samples, result.active);

		// The recogniser decides what a final transcript is, but it cannot know the
		// room went quiet if it is being fed a continuous stream, so the VAD's
		// endpoint is forwarded as an explicit flush.
		if (result.event?.type === 'speech-start') {
			this.stats.speechStarts += 1;
			logger.debug('Speech started', LOG_CONTEXT);
			this.wordCheck = { words: '', frames: 0, asking: false };
			this.options.onSpeechStart?.();
		}
		if (
			result.event?.type === 'speech-pause' &&
			result.event.atMs - result.event.startedAtMs <= EARLY_LOOK_MAX_UTTERANCE_MS
		) {
			this.lookEarly(stt);
		}
		if (result.event?.type === 'speech-end') this.endpoint(stt, 'silence');
		else this.checkForWords(stt);
		return true;
	}

	private drainPreRoll(stt: SttProvider): void {
		const buffered = this.preRoll.drain();
		// Context ahead of the floor opening, not speech the detector confirmed.
		for (const samples of buffered) this.feed(stt, samples, false);
		this.stats.preRollFramesDelivered += buffered.length;
	}

	/**
	 * One buffer into the recogniser.
	 *
	 * A throwing `feed()` is caught rather than propagated: this runs from a frame
	 * handler 50 times a second, so an unhandled throw would be 50 identical Sentry
	 * reports a second and would take the whole capture run down with it. One
	 * report per run, then the frames are counted as errors and dropped.
	 */
	private feed(stt: SttProvider, samples: Int16Array, speech: boolean): void {
		try {
			stt.feed(samples, { speech });
			this.stats.framesDelivered += 1;
		} catch (error) {
			this.stats.feedErrors += 1;
			if (this.reportedFeedError) return;
			this.reportedFeedError = true;
			logger.error(
				`Speech provider '${stt.id}' rejected audio: ${(error as Error).message}`,
				LOG_CONTEXT
			);
			void captureException(error as Error, {
				context: 'acappella.audioPipeline.feed',
				providerId: stt.id,
			});
		}
	}

	/**
	 * The utterance is over. One path for the detector's own endpoint and for one
	 * an early look forced, so both are counted, timed and flushed alike.
	 */
	private endpoint(stt: SttProvider, ending: SpeechEnding): void {
		this.stats.speechEnds += 1;
		this.wordCheck = null;
		this.settling += 1;
		logger.debug('Speech ended; asking the recogniser for a final transcript', LOG_CONTEXT);
		// Before the flush, not after: the flush is what starts the decode being
		// measured, so stamping afterwards would exclude a synchronous recogniser's
		// entire first pass.
		this.options.onSpeechEnd?.(ending);
		void stt
			.flush()
			.catch((error: Error) => {
				// Endpointing is a hint. A provider that cannot take it still has the
				// audio, so this is reported and the run continues.
				void captureException(error, {
					context: 'acappella.audioPipeline.endpoint',
					providerId: stt.id,
				});
			})
			.finally(() => {
				this.settling -= 1;
				this.options.onUtteranceSettled?.();
			});
	}

	/**
	 * Ask, every {@link WORD_CHECK_MS} of an open utterance, whether it is still
	 * gaining words, and end it when it is not.
	 *
	 * Only about a recogniser that can `peek`: silence from any other says nothing.
	 * Counted in frames, like the detector, and not while an earlier utterance is
	 * still being decoded, because a busy recogniser also answers "nothing".
	 */
	private checkForWords(stt: SttProvider): void {
		const check = this.wordCheck;
		if (!check || check.asking || !stt.peek) return;
		if (this.settling > 0) {
			check.frames = 0;
			return;
		}
		check.frames += 1;
		if (check.frames * this.frameMs < WORD_CHECK_MS) return;

		check.asking = true;
		void stt
			.peek()
			.then((heard) => {
				check.asking = false;
				check.frames = 0;
				// The utterance moved on during the read: it ended, or capture did.
				if (this.wordCheck !== check) return;
				const words = heard?.trim() ?? '';
				if (words !== check.words) {
					check.words = words;
					return;
				}
				this.endAsNoise(stt);
			})
			// Left `asking`: a recogniser that cannot be read is not asked again
			// this utterance, which then ends on the detector's own silence.
			.catch((error: unknown) => this.reportLookFailure(stt, error));
	}

	/** End the utterance because what holds it open is not speech. */
	private endAsNoise(stt: SttProvider): void {
		if (this.options.getStt() !== stt) return;
		if (this.options.session.getState() !== 'listening') return;
		if (!this.vad.rejectAsNoise()) return;
		this.lookGeneration += 1;
		this.stats.noiseEndpoints += 1;
		logger.info('Sound went on with no new words; ending the utterance', LOG_CONTEXT);
		this.endpoint(stt, 'noise');
	}

	/**
	 * Ask, at a pause, whether the utterance is already a finished command.
	 *
	 * Only about a recogniser that can `peek`. The answer is not awaited here:
	 * this runs on the frame path, and the frames that arrive while it is pending
	 * are exactly what decides whether it still counts.
	 */
	private lookEarly(stt: SttProvider): void {
		const ask = this.options.onSpeechPause;
		if (!ask || !stt.peek) return;
		const generation = this.lookGeneration;
		let answer: Promise<boolean>;
		try {
			answer = ask(stt.peek.bind(stt));
		} catch (error) {
			this.reportLookFailure(stt, error);
			return;
		}
		void Promise.resolve(answer)
			.then((end) => {
				if (end === true) this.endEarly(stt, generation);
			})
			.catch((error: unknown) => this.reportLookFailure(stt, error));
	}

	/**
	 * End the utterance on the early look's word, if that word is still current.
	 *
	 * The state is read live rather than from the last frame: a turn can move the
	 * session on between two frames, and a final flushed outside `listening` is
	 * one the session no longer takes.
	 */
	private endEarly(stt: SttProvider, generation: number): void {
		if (generation !== this.lookGeneration) return;
		if (this.options.getStt() !== stt) return;
		if (this.options.session.getState() !== 'listening') return;
		if (!this.vad.forceEndpoint()) return;
		this.lookGeneration += 1;
		this.stats.earlyEndpoints += 1;
		this.endpoint(stt, 'early');
	}

	/**
	 * A look that failed is reported, never raised: it runs off the frame path,
	 * and without it the utterance still ends on the detector's own silence.
	 */
	private reportLookFailure(stt: SttProvider, error: unknown): void {
		logger.warn(`Early look failed: ${errorText(error)}`, LOG_CONTEXT);
		void captureException(error, {
			context: 'acappella.audioPipeline.speechPause',
			providerId: stt.id,
		});
	}

	/**
	 * Dropped frames are logged in batches. Per frame it would be 50 lines a second
	 * of the least useful log in the app; per batch it is one line every 10 s that
	 * says the microphone is running with nothing listening.
	 */
	private countDropForLogging(): void {
		this.dropsSinceLog += 1;
		if (this.dropsSinceLog < DROP_LOG_INTERVAL) return;
		logger.debug(
			`Dropped ${this.stats.framesDropped} captured frames (state '${this.lastState}')`,
			LOG_CONTEXT
		);
		this.dropsSinceLog = 0;
	}

	private logDropSummary(): void {
		const { framesReceived, framesDelivered, framesDropped, sequenceGaps, feedErrors } = this.stats;
		if (framesReceived === 0) return;
		// Info, not debug: one line per session, and it is the line that tells a
		// deaf recogniser (no starts), a room that never goes quiet (starts without
		// ends), and a healthy run apart.
		const message =
			`Audio run: ${framesReceived} frames, ${framesDelivered} delivered, ` +
			`${framesDropped} dropped, ${sequenceGaps} lost in transit, ${feedErrors} feed errors, ` +
			`${this.stats.speechStarts} speech starts, ${this.stats.speechEnds} endpoints ` +
			`(${this.stats.earlyEndpoints} early, ${this.stats.noiseEndpoints} on noise), ` +
			`peak level ${this.stats.peakRms.toFixed(3)}`;
		if (sequenceGaps > 0 || feedErrors > 0) logger.warn(message, LOG_CONTEXT);
		else logger.info(message, LOG_CONTEXT);
	}

	private resetRun(): void {
		this.vad.reset();
		this.preRoll.clear();
		this.feeding = false;
		this.lastSeq = 0;
		this.dropsSinceLog = 0;
		this.reportedFeedError = false;
		this.lastState = this.options.session.getState();
		this.lookGeneration += 1;
		this.wordCheck = null;
		this.framesSinceOpen = 0;
		this.speaker = unmeasuredSpeaker();
		this.quietFrames = 0;
		this.playbackCut = false;
		this.stats = emptyStats();
	}
}

export function createAudioPipeline(options: AudioPipelineOptions): AudioPipeline {
	return new AudioPipeline(options);
}

// ---------------------------------------------------------------------------

/** One open utterance's progress through {@link AudioPipeline.checkForWords}. */
interface WordCheck {
	/** The recogniser's words at the last read. Empty before the first. */
	words: string;
	/** Frames since that read. */
	frames: number;
	/** A read is running, or failed for good. */
	asking: boolean;
}

function emptyStats(): AudioPipelineStats {
	return {
		framesReceived: 0,
		framesDelivered: 0,
		framesDropped: 0,
		preRollFramesDelivered: 0,
		sequenceGaps: 0,
		bargeIns: 0,
		feedErrors: 0,
		speechStarts: 0,
		speechEnds: 0,
		earlyEndpoints: 0,
		noiseEndpoints: 0,
		peakRms: 0,
	};
}

/** Clamped, never rejected: this arrives from a user setting, like the VAD's numbers. */
function resolvePreRollMs(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_PRE_ROLL_MS;
	return Math.min(MAX_PRE_ROLL_MS, Math.max(0, value));
}

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return DEFAULT_DUCK_GAIN;
	return value < 0 ? 0 : value > 1 ? 1 : value;
}
