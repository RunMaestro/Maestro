/**
 * @file audio-pipeline.test.ts
 *
 * The duplex audio pipeline: what reaches the recogniser, what is dropped, what
 * is held in the pre-roll, and what happens when the user talks over the
 * assistant.
 *
 * Everything here is generated PCM against a fake session and a fake recogniser.
 * No `AudioContext`, no audio host window, no timers - the pipeline is injected
 * with its three seams (session, provider, command sink) precisely so a test can
 * drive a full barge-in in a few microseconds.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { captureException } from '../../../../main/utils/sentry';
import {
	AudioFrameRing,
	AudioPipeline,
	DEFAULT_PRE_ROLL_MS,
	MAX_PRE_ROLL_MS,
	WORD_CHECK_MS,
	createAudioPipeline,
	type AudioPipelineOptions,
	type AudioPipelineSession,
} from '../../../../main/acappella/audio/audio-pipeline';
import {
	ACAPPELLA_AUDIO_FRAME_MS,
	ACAPPELLA_AUDIO_FRAME_SAMPLES,
	ACAPPELLA_AUDIO_SAMPLE_RATE,
	type AudioFrame,
	type AudioHostCommand,
} from '../../../../shared/acappella/audio-host';
import {
	DEFAULT_EARLY_LOOK_SILENCE_MS,
	DEFAULT_VAD_CONFIG,
} from '../../../../main/acappella/audio/vad';
import type { SttCallbacks, SttProvider } from '../../../../shared/acappella/providers';
import type { VoiceSessionState } from '../../../../shared/acappella/session-state';
import { EARLY_LOOK_MAX_UTTERANCE_MS } from '../../../../shared/acappella/voice-controls';

// ---------------------------------------------------------------------------
// Signal generators
// ---------------------------------------------------------------------------

function build(fill: (index: number) => number): Int16Array {
	const samples = new Int16Array(ACAPPELLA_AUDIO_FRAME_SAMPLES);
	for (let i = 0; i < ACAPPELLA_AUDIO_FRAME_SAMPLES; i++) {
		const value = Math.max(-1, Math.min(1, fill(i)));
		samples[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
	}
	return samples;
}

const silence = (): Int16Array => build(() => 0);

/** Voiced speech stand-in: 200 Hz sits squarely inside the VAD's zero-crossing band. */
const tone = (amplitude = 0.4): Int16Array =>
	build((i) => amplitude * Math.sin((2 * Math.PI * 200 * i) / ACAPPELLA_AUDIO_SAMPLE_RATE));

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeStt implements SttProvider {
	readonly id = 'fake-stt';
	readonly label = 'Fake STT';
	readonly tier = 'mock' as const;
	readonly sampleRate = ACAPPELLA_AUDIO_SAMPLE_RATE;
	readonly acceptsAudio = true;

	readonly fed: Int16Array[] = [];
	flushes = 0;
	feedError: Error | null = null;
	flushError: Error | null = null;
	/** Unset: this recogniser cannot peek, like every provider but the local ones. */
	peek?: () => Promise<string | null>;
	peeks = 0;

	async start(_callbacks: SttCallbacks): Promise<void> {}

	feed(pcm: Int16Array): void {
		if (this.feedError) throw this.feedError;
		this.fed.push(pcm);
	}

	async flush(): Promise<void> {
		this.flushes += 1;
		if (this.flushError) throw this.flushError;
	}

	async stop(): Promise<void> {}
}

class FakeSession implements AudioPipelineSession {
	state: VoiceSessionState = 'idle';
	interrupts = 0;
	talkedOver = 0;

	noteTalkOver(): void {
		this.talkedOver += 1;
	}

	getState(): VoiceSessionState {
		return this.state;
	}

	/** False plays a Wake word session waiting for its phrase. */
	bargeInAccepted = true;

	acceptsVoiceBargeIn(): boolean {
		return this.bargeInAccepted;
	}

	/** True plays Tab mode, which takes the next line during a turn. */
	listensThroughTurns = false;

	keepsListening(): boolean {
		return this.listensThroughTurns;
	}

	/** Mirrors the real service: barge-in only means something while speaking. */
	interrupt(): boolean {
		if (this.state !== 'speaking') return false;
		this.interrupts += 1;
		this.state = 'listening';
		return true;
	}
}

interface Harness {
	pipeline: AudioPipeline;
	session: FakeSession;
	stt: FakeStt;
	commands: AudioHostCommand[];
	bargeIns: number;
	/** Push `count` copies of one frame through the pipeline. */
	push(samples: Int16Array, count?: number): void;
}

function harness(overrides: Partial<AudioPipelineOptions> = {}): Harness {
	const session = new FakeSession();
	const stt = new FakeStt();
	const commands: AudioHostCommand[] = [];
	let seq = 0;

	const state = { bargeIns: 0 };
	const pipeline = createAudioPipeline({
		session,
		getStt: () => stt,
		sendCommand: (command) => commands.push(command),
		onBargeIn: () => {
			state.bargeIns += 1;
		},
		...overrides,
	});

	return {
		pipeline,
		session,
		stt,
		commands,
		get bargeIns() {
			return state.bargeIns;
		},
		push(samples, count = 1) {
			for (let i = 0; i < count; i++) {
				seq += 1;
				pipeline.handleFrame(frameOf(samples, seq));
			}
		},
	};
}

function frameOf(samples: Int16Array, seq: number): AudioFrame {
	// A copy per frame, because the pipeline keeps references in the pre-roll and a
	// shared buffer would make every buffered frame the last one pushed.
	const copy = new Int16Array(samples);
	return {
		seq,
		capturedAt: 1_700_000_000_000 + seq * ACAPPELLA_AUDIO_FRAME_MS,
		rms: 0,
		pcm: copy.buffer,
	};
}

function commandsOfKind<K extends AudioHostCommand['kind']>(
	commands: AudioHostCommand[],
	kind: K
): Extract<AudioHostCommand, { kind: K }>[] {
	return commands.filter((c): c is Extract<AudioHostCommand, { kind: K }> => c.kind === kind);
}

/** A reply cannot be talked over in the first second of a microphone. */
const MIC_SETTLE_FRAMES = 1_000 / ACAPPELLA_AUDIO_FRAME_MS;

/** A reply is playing into a microphone that has been open for a while. */
function openMicWhileSpeaking(h: Harness): void {
	h.session.state = 'listening';
	h.pipeline.start();
	h.push(silence(), MIC_SETTLE_FRAMES);
	h.commands.length = 0;
	h.stt.fed.length = 0;
	h.session.state = 'speaking';
}

beforeEach(() => {
	vi.clearAllMocks();
});

// ---------------------------------------------------------------------------

describe('AudioFrameRing', () => {
	it('evicts the oldest frame once it is full', () => {
		const ring = new AudioFrameRing(2);
		const first = new Int16Array([1]);
		const second = new Int16Array([2]);
		const third = new Int16Array([3]);
		ring.push(first);
		ring.push(second);
		ring.push(third);

		expect(ring.size).toBe(2);
		expect(ring.drain()).toEqual([second, third]);
		expect(ring.size).toBe(0);
	});

	it('holds nothing at zero capacity', () => {
		const ring = new AudioFrameRing(0);
		ring.push(new Int16Array([1]));
		expect(ring.size).toBe(0);
	});
});

describe('capture lifecycle', () => {
	it('opens the microphone on start and closes it on stop', () => {
		const h = harness();
		h.pipeline.start();
		expect(h.commands).toEqual([{ kind: 'start-capture' }]);

		h.pipeline.stop();
		// The flush is not optional: a session that ends mid-sentence must not keep
		// talking into a room whose microphone it just released.
		expect(h.commands).toEqual([
			{ kind: 'start-capture' },
			{ kind: 'stop-capture' },
			{ kind: 'flush' },
		]);
	});

	it('pauses by closing the microphone only, leaving speech alone', () => {
		const h = harness();
		h.pipeline.start();

		h.pipeline.pause();

		// No flush: the session is still live, and a reply being spoken when the
		// user gates the microphone is one they are still listening to.
		expect(h.commands).toEqual([{ kind: 'start-capture' }, { kind: 'stop-capture' }]);
		expect(h.pipeline.isRunning).toBe(false);
	});

	it('reopens after a pause, and ignores frames in between', () => {
		const h = harness();
		h.session.state = 'listening';
		h.pipeline.start();
		h.pipeline.pause();

		h.push(tone(), 3);
		expect(h.stt.fed).toHaveLength(0);

		h.pipeline.start();
		h.push(tone(), 3);
		expect(h.stt.fed).toHaveLength(3);
		expect(commandsOfKind(h.commands, 'start-capture')).toHaveLength(2);
	});

	it('is idempotent in both directions', () => {
		const h = harness();
		h.pipeline.start();
		h.pipeline.start();
		h.pipeline.stop();
		h.pipeline.stop();
		expect(commandsOfKind(h.commands, 'start-capture')).toHaveLength(1);
		expect(commandsOfKind(h.commands, 'stop-capture')).toHaveLength(1);
	});

	it('ignores frames that arrive before start or after stop', () => {
		const h = harness();
		h.session.state = 'listening';

		h.push(tone(), 3);
		expect(h.stt.fed).toHaveLength(0);

		h.pipeline.start();
		h.push(tone(), 3);
		expect(h.stt.fed).toHaveLength(3);

		h.pipeline.stop();
		h.push(tone(), 3);
		expect(h.stt.fed).toHaveLength(3);
	});

	it('clears the counters between runs', () => {
		const h = harness();
		h.pipeline.start();
		h.push(tone(), 5);
		expect(h.pipeline.getStats().framesReceived).toBe(5);

		h.pipeline.stop();
		h.pipeline.start();
		expect(h.pipeline.getStats().framesReceived).toBe(0);
	});
});

describe('routing frames to the recogniser', () => {
	it('feeds every frame while the session is listening', () => {
		const h = harness();
		h.session.state = 'listening';
		h.pipeline.start();

		h.push(tone(), 10);

		expect(h.stt.fed).toHaveLength(10);
		expect(h.pipeline.getStats()).toMatchObject({
			framesReceived: 10,
			framesDelivered: 10,
			framesDropped: 0,
		});
	});

	it('drops frames rather than queueing them when the session is not listening', () => {
		const h = harness();
		h.session.state = 'dispatching';
		h.pipeline.start();

		h.push(tone(), 200);

		expect(h.stt.fed).toHaveLength(0);
		expect(h.pipeline.getStats().framesDropped).toBe(200);
	});

	it('hears a line said during a turn whole, when the session keeps listening', () => {
		const onSpeechStart = vi.fn();
		const h = harness({
			onSpeechStart,
			vad: { adaptiveNoiseFloor: false, endpointSilenceMs: 100 },
		});
		h.session.state = 'transcribing';
		h.session.listensThroughTurns = true;
		h.pipeline.start();

		h.push(tone(), 50);
		h.push(silence(), 5);

		expect(h.stt.fed).toHaveLength(55);
		expect(onSpeechStart).toHaveBeenCalledTimes(1);
		expect(h.stt.flushes).toBe(1);
	});

	it('drops frames when no recogniser is running', () => {
		const h = harness({ getStt: () => null });
		h.session.state = 'listening';
		h.pipeline.start();

		h.push(tone(), 4);

		expect(h.pipeline.getStats()).toMatchObject({ framesDelivered: 0, framesDropped: 4 });
	});

	it('forwards the VAD endpoint to the recogniser as a flush', () => {
		const h = harness({ vad: { adaptiveNoiseFloor: false, endpointSilenceMs: 100 } });
		h.session.state = 'listening';
		h.pipeline.start();

		h.push(tone(), 6);
		expect(h.stt.flushes).toBe(0);

		// 100 ms of silence is five frames; the fifth endpoints.
		h.push(silence(), 5);
		expect(h.stt.flushes).toBe(1);
	});

	it('counts frames the transport lost instead of hiding the gap', () => {
		const h = harness();
		h.session.state = 'listening';
		h.pipeline.start();

		h.pipeline.handleFrame(frameOf(tone(), 1));
		h.pipeline.handleFrame(frameOf(tone(), 5));

		expect(h.pipeline.getStats().sequenceGaps).toBe(3);
	});
});

describe('pre-roll', () => {
	const preRollFrames = DEFAULT_PRE_ROLL_MS / ACAPPELLA_AUDIO_FRAME_MS;

	it('sizes itself from the configured window', () => {
		expect(harness().pipeline.preRollCapacity).toBe(preRollFrames);
		expect(harness({ preRollMs: 200 }).pipeline.preRollCapacity).toBe(10);
		expect(harness({ preRollMs: 0 }).pipeline.preRollCapacity).toBe(0);
	});

	it('clamps an absurd window rather than trusting the setting', () => {
		expect(harness({ preRollMs: 60_000 }).pipeline.preRollCapacity).toBe(
			MAX_PRE_ROLL_MS / ACAPPELLA_AUDIO_FRAME_MS
		);
		expect(harness({ preRollMs: Number.NaN }).pipeline.preRollCapacity).toBe(preRollFrames);
	});

	it('replays the audio spoken just before the floor opened', () => {
		const h = harness();
		h.pipeline.start();

		// The user starts talking before the wake word has opened the session.
		h.push(tone(), 3);
		expect(h.stt.fed).toHaveLength(0);

		h.session.state = 'listening';
		h.push(tone(), 1);

		// Three pre-roll frames plus the live one: the first syllable survives.
		expect(h.stt.fed).toHaveLength(4);
		expect(h.pipeline.getStats().preRollFramesDelivered).toBe(3);
	});

	it('is bounded: a long idle stretch replays only the last window', () => {
		const h = harness();
		h.pipeline.start();

		h.push(tone(), 1000);
		h.session.state = 'listening';
		h.push(tone(), 1);

		expect(h.pipeline.getStats().preRollFramesDelivered).toBe(preRollFrames);
		expect(h.stt.fed).toHaveLength(preRollFrames + 1);
		expect(h.pipeline.getStats().framesDropped).toBe(1000);
	});

	it('does not re-deliver audio the recogniser already has', () => {
		const h = harness();
		h.session.state = 'listening';
		h.pipeline.start();

		h.push(tone(), 5);
		h.session.state = 'dispatching';
		h.push(silence(), 2);
		h.session.state = 'listening';
		h.push(tone(), 1);

		// Five live frames, the two dropped ones from the pre-roll, one more live.
		expect(h.stt.fed).toHaveLength(8);
		expect(h.pipeline.getStats().preRollFramesDelivered).toBe(2);
	});

	it('drops the pre-roll when the capture device goes away', () => {
		const h = harness();
		h.pipeline.start();
		h.push(tone(), 5);

		h.pipeline.handleStatus({ kind: 'mic-error', code: 'device-lost', message: 'gone' });
		h.session.state = 'listening';
		h.push(tone(), 1);

		// Audio from a device that no longer exists is not context, it is confusion.
		expect(h.pipeline.getStats().preRollFramesDelivered).toBe(0);
		expect(h.stt.fed).toHaveLength(1);
	});

	it('keeps the pre-roll when a device is merely plugged in', () => {
		const h = harness();
		h.pipeline.start();
		h.push(tone(), 5);

		// `device-change` says the device SET moved, not that ours did. Plugging in
		// headphones mid-sentence must not throw away the words already spoken.
		h.pipeline.handleStatus({ kind: 'device-change' });
		h.pipeline.handleStatus({ kind: 'ready' });
		h.pipeline.handleStatus({
			kind: 'playback-state',
			playing: false,
			utteranceId: null,
			queuedMs: 0,
		});
		h.session.state = 'listening';
		h.push(tone(), 1);

		expect(h.pipeline.getStats().preRollFramesDelivered).toBe(5);
		expect(h.stt.fed).toHaveLength(6);
	});
});

describe('barge-in', () => {
	it('replays speech into STT when the session accepts an interruption while dispatching', () => {
		const h = harness();
		h.session.state = 'dispatching';
		vi.spyOn(h.session, 'interrupt').mockImplementation(() => {
			h.session.state = 'listening';
			return true;
		});
		h.pipeline.start();
		h.push(tone(), 6);
		expect(h.session.state).toBe('listening');
		expect(h.stt.fed.length).toBeGreaterThanOrEqual(6);
		expect(h.pipeline.getStats().preRollFramesDelivered).toBeGreaterThan(0);
	});

	it('keeps speech buffered if the dispatching session does not accept interruption', () => {
		const h = harness();
		h.session.state = 'dispatching';
		h.pipeline.start();
		h.push(tone(), 6);
		expect(h.session.state).toBe('dispatching');
		expect(h.stt.fed).toHaveLength(0);
	});

	it('flushes playback, cancels the speech run, and takes the floor back', () => {
		const h = harness();
		openMicWhileSpeaking(h);

		h.push(tone(), 6);

		expect(commandsOfKind(h.commands, 'flush')).toHaveLength(1);
		expect(h.session.interrupts).toBe(1);
		expect(h.session.state).toBe('listening');
		expect(h.bargeIns).toBe(1);
		expect(h.pipeline.getStats().bargeIns).toBe(1);
	});

	it('neither ducks nor flushes a reply while a Wake word session waits for its phrase', () => {
		const h = harness();
		openMicWhileSpeaking(h);
		h.session.bargeInAccepted = false;

		h.push(tone(), 6);

		// Someone talking to the room is not talking to Maestro.
		expect(commandsOfKind(h.commands, 'flush')).toHaveLength(0);
		expect(commandsOfKind(h.commands, 'duck')).toHaveLength(0);
		expect(h.session.interrupts).toBe(0);
		expect(h.session.state).toBe('speaking');
	});

	it('delivers the audio the user interrupted with', () => {
		const h = harness();
		openMicWhileSpeaking(h);

		h.push(tone(), 6);

		// The interrupting syllables were in the pre-roll when the floor opened, so
		// the recogniser hears the whole word rather than its tail.
		expect(h.stt.fed.length).toBeGreaterThanOrEqual(6);
		expect(h.pipeline.getStats().preRollFramesDelivered).toBeGreaterThan(0);
	});

	it('ducks output on suspicion, before the interrupt is confirmed', () => {
		const h = harness();
		openMicWhileSpeaking(h);

		h.push(tone(), 1);

		// One frame in: too little evidence to cancel a speech run, enough to get out
		// of the user's way.
		expect(commandsOfKind(h.commands, 'duck')).toEqual([{ kind: 'duck', gain: 0.2, ms: 60 }]);
		expect(commandsOfKind(h.commands, 'flush')).toHaveLength(0);
		expect(h.session.interrupts).toBe(0);
	});

	it('restores the gain when the suspicion does not become speech', () => {
		const h = harness();
		openMicWhileSpeaking(h);

		h.push(tone(), 2);
		h.push(silence(), 2);

		const ducks = commandsOfKind(h.commands, 'duck');
		expect(ducks).toHaveLength(2);
		expect(ducks[1]).toEqual({ kind: 'duck', gain: 1, ms: 60 });
		expect(h.session.interrupts).toBe(0);
	});

	it('restores the gain when playback ends on its own', () => {
		const h = harness();
		openMicWhileSpeaking(h);

		h.push(tone(), 1);
		h.session.state = 'listening';
		h.push(silence(), 1);

		const ducks = commandsOfKind(h.commands, 'duck');
		expect(ducks[ducks.length - 1]).toEqual({ kind: 'duck', gain: 1, ms: 60 });
	});

	it('does not interrupt while the session is listening', () => {
		const h = harness();
		h.session.state = 'listening';
		h.pipeline.start();

		h.push(tone(), 20);

		expect(commandsOfKind(h.commands, 'flush')).toHaveLength(0);
		expect(commandsOfKind(h.commands, 'duck')).toHaveLength(0);
		expect(h.session.interrupts).toBe(0);
	});

	it('needs sustained speech, not one loud frame', () => {
		const h = harness({ vad: { adaptiveNoiseFloor: false, enterFrames: 4 } });
		openMicWhileSpeaking(h);

		h.push(tone(), 3);
		expect(h.session.interrupts).toBe(0);

		h.push(tone(), 1);
		expect(h.session.interrupts).toBe(1);
	});

	it('starts barge-in detection from a closed floor when playback begins', () => {
		const h = harness();
		h.session.state = 'listening';
		h.pipeline.start();

		// The user is mid-utterance, so the detector is open when the reply starts.
		h.push(tone(), MIC_SETTLE_FRAMES);
		h.session.state = 'speaking';

		// A single frame of leftover speech must not read as an interruption; the
		// evidence has to be gathered again against the assistant's own voice.
		h.push(tone(), 1);
		expect(h.session.interrupts).toBe(0);
		h.push(tone(), 3);
		expect(h.session.interrupts).toBe(1);
	});

	it('still flushes when the speech run ended between the frame and the interrupt', () => {
		const session = new FakeSession();
		const h = harness({ session });
		openMicWhileSpeaking({ ...h, session });

		// The service moved on by itself: `interrupt()` reports nothing to cancel.
		session.interrupt = () => false;
		h.push(tone(), 6);

		expect(commandsOfKind(h.commands, 'flush')).toHaveLength(1);
		expect(h.pipeline.getStats().bargeIns).toBe(0);
		expect(h.bargeIns).toBe(0);
	});

	it('hears nothing as an interruption while the microphone is still settling', () => {
		const h = harness();
		h.session.state = 'speaking';
		h.pipeline.start();

		// The reply's own sound, before the echo canceller has learned the speaker.
		h.push(tone(), MIC_SETTLE_FRAMES);
		expect(h.commands.filter((c) => c.kind === 'duck' || c.kind === 'flush')).toEqual([]);
		expect(h.session.interrupts).toBe(0);

		h.push(tone(), 6);
		expect(h.session.interrupts).toBe(1);
	});

	it('silences the end of a reply the user talks over after the floor came back', () => {
		const h = harness();
		h.session.state = 'listening';
		h.pipeline.start();
		h.pipeline.handleStatus({
			kind: 'playback-state',
			playing: true,
			utteranceId: 'u-1',
			queuedMs: 900,
		});
		expect(h.pipeline.isPlaybackActive).toBe(true);
		expect(h.pipeline.playbackQueuedMs).toBeGreaterThan(800);

		h.push(tone(), 10);
		expect(commandsOfKind(h.commands, 'flush')).toHaveLength(1);
		// Told once, because what was left in the speaker was never heard.
		expect(h.session.talkedOver).toBe(1);
		// The floor is already the user's, so there is nothing to interrupt.
		expect(h.session.interrupts).toBe(0);
	});

	it('keeps the end of a reply out of the next transcript, and loses nothing of the user', () => {
		const h = harness({ preRollMs: 100 });
		h.session.state = 'listening';
		h.pipeline.start();
		h.pipeline.handleStatus({
			kind: 'playback-state',
			playing: true,
			utteranceId: 'u-1',
			queuedMs: 3_000,
		});
		// Two seconds of it, quiet as an echo canceller leaves it.
		h.push(tone(0.004), 100);
		expect(h.stt.fed).toHaveLength(0);

		h.push(tone(), 10);
		// His ten frames, and no more than the pre-roll in front of them.
		expect(h.stt.fed.length).toBeGreaterThanOrEqual(10);
		expect(h.stt.fed.length).toBeLessThanOrEqual(15);
	});
});

describe('early look', () => {
	type SpeechPauseHandler = NonNullable<AudioPipelineOptions['onSpeechPause']>;

	/** Silent frames until the detector's default early look raises `speech-pause`. */
	const PAUSE_FRAMES = Math.ceil(DEFAULT_EARLY_LOOK_SILENCE_MS / ACAPPELLA_AUDIO_FRAME_MS);
	/** Silent frames until the detector's own endpoint. */
	const ENDPOINT_FRAMES = Math.ceil(
		DEFAULT_VAD_CONFIG.endpointSilenceMs / ACAPPELLA_AUDIO_FRAME_MS
	);

	/** Lets a recogniser peek. A method, so a pipeline that forgot to bind it fails here. */
	function canPeek(stt: FakeStt): void {
		stt.peek = async function (this: FakeStt) {
			this.peeks += 1;
			return 'next tab';
		};
	}

	/** An answer the test gives by hand, frames after the pause that asked for it. */
	function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>((settle) => {
			resolve = settle;
		});
		return { promise, resolve };
	}

	/** Let the pipeline act on an answer that has settled. Microtasks only, no timers. */
	async function settle(): Promise<void> {
		for (let i = 0; i < 10; i++) await Promise.resolve();
	}

	function looking(
		onSpeechPause: SpeechPauseHandler,
		overrides: Partial<AudioPipelineOptions> = {}
	) {
		const onSpeechEnd = vi.fn();
		const h = harness({
			vad: { adaptiveNoiseFloor: false },
			onSpeechPause,
			onSpeechEnd,
			...overrides,
		});
		h.session.state = 'listening';
		canPeek(h.stt);
		h.pipeline.start();
		return { h, onSpeechEnd };
	}

	it('ends a finished command at its pause, once, through the natural endpoint', async () => {
		const onSpeechPause = vi.fn<SpeechPauseHandler>(async (peek) => (await peek()) === 'next tab');
		const { h, onSpeechEnd } = looking(onSpeechPause);

		h.push(tone(), 6);
		h.push(silence(), PAUSE_FRAMES - 1);
		expect(onSpeechPause).not.toHaveBeenCalled();
		h.push(silence());
		expect(onSpeechPause).toHaveBeenCalledTimes(1);

		await settle();
		expect(h.stt.peeks).toBe(1);
		expect(h.stt.flushes).toBe(1);
		expect(onSpeechEnd).toHaveBeenCalledTimes(1);
		expect(onSpeechEnd).toHaveBeenCalledWith('early');
		expect(h.pipeline.getStats()).toMatchObject({ speechEnds: 1, earlyEndpoints: 1 });

		// The detector closed with the utterance, so its own endpoint never comes.
		h.push(silence(), ENDPOINT_FRAMES);
		await settle();
		expect(h.stt.flushes).toBe(1);
		expect(onSpeechEnd).toHaveBeenCalledTimes(1);
		expect(h.pipeline.getStats()).toMatchObject({ speechEnds: 1, earlyEndpoints: 1 });
	});

	it('leaves the utterance to its own silence when the answer is no', async () => {
		const { h, onSpeechEnd } = looking(vi.fn<SpeechPauseHandler>(async () => false));

		h.push(tone(), 6);
		h.push(silence(), PAUSE_FRAMES);
		await settle();
		expect(h.stt.flushes).toBe(0);
		expect(onSpeechEnd).not.toHaveBeenCalled();

		h.push(silence(), ENDPOINT_FRAMES - PAUSE_FRAMES);
		expect(h.stt.flushes).toBe(1);
		expect(onSpeechEnd).toHaveBeenCalledTimes(1);
		expect(onSpeechEnd).toHaveBeenCalledWith('silence');
		expect(h.pipeline.getStats()).toMatchObject({ speechEnds: 1, earlyEndpoints: 0 });
	});

	it('reports the start of the sound it feeds, once per utterance, before its end', () => {
		// The session holds a waiting thought's send countdown on this.
		const calls: string[] = [];
		const { h } = looking(
			vi.fn<SpeechPauseHandler>(async () => false),
			{
				onSpeechStart: () => calls.push('start'),
				onSpeechEnd: () => calls.push('end'),
			}
		);

		h.push(tone(), 6);
		expect(calls).toEqual(['start']);
		h.push(tone(), 6);
		h.push(silence(), ENDPOINT_FRAMES);
		expect(calls).toEqual(['start', 'end']);
	});

	it.each(['resolves', 'rejects'])(
		'reports the utterance settled only once the final pass %s',
		async (outcome) => {
			const pass = deferred<void>();
			const onUtteranceSettled = vi.fn();
			const { h, onSpeechEnd } = looking(
				vi.fn<SpeechPauseHandler>(async () => false),
				{ onUtteranceSettled }
			);
			vi.spyOn(h.stt, 'flush').mockImplementation(async () => {
				await pass.promise;
				if (outcome === 'rejects') throw new Error('decode failed');
			});

			h.push(tone(), 6);
			h.push(silence(), ENDPOINT_FRAMES);
			await settle();
			expect(onSpeechEnd).toHaveBeenCalledTimes(1);
			expect(onUtteranceSettled).not.toHaveBeenCalled();

			pass.resolve();
			await settle();
			expect(onUtteranceSettled).toHaveBeenCalledTimes(1);
		}
	);

	it('drops a yes that arrives after the speaker went on', async () => {
		const answer = deferred<boolean>();
		const onSpeechPause = vi
			.fn<SpeechPauseHandler>()
			.mockReturnValueOnce(answer.promise)
			.mockResolvedValue(false);
		const { h } = looking(onSpeechPause);

		h.push(tone(), 6);
		h.push(silence(), PAUSE_FRAMES);
		// "next tab ... is slow to render": speech resumes before the answer lands.
		h.push(tone());
		answer.resolve(true);
		await settle();

		expect(h.stt.flushes).toBe(0);
		expect(h.pipeline.getStats().earlyEndpoints).toBe(0);
		// The resumed speech re-arms the look for its own pause.
		h.push(silence(), PAUSE_FRAMES);
		expect(onSpeechPause).toHaveBeenCalledTimes(2);
	});

	it('drops a yes from a capture run that has since restarted', async () => {
		const answer = deferred<boolean>();
		const { h } = looking(vi.fn<SpeechPauseHandler>(() => answer.promise));

		h.push(tone(), 6);
		h.push(silence(), PAUSE_FRAMES);
		// Same session object, same recogniser object, and a new utterance open.
		h.pipeline.stop();
		h.pipeline.start();
		h.push(tone(), 6);
		answer.resolve(true);
		await settle();

		expect(h.stt.flushes).toBe(0);
	});

	it('drops a yes once the session has left listening between two frames', async () => {
		const answer = deferred<boolean>();
		const { h } = looking(vi.fn<SpeechPauseHandler>(() => answer.promise));

		h.push(tone(), 6);
		h.push(silence(), PAUSE_FRAMES);
		h.session.state = 'transcribing';
		answer.resolve(true);
		await settle();

		expect(h.stt.flushes).toBe(0);
	});

	it('drops a yes once the session has been through a turn and back', async () => {
		const answer = deferred<boolean>();
		const { h } = looking(vi.fn<SpeechPauseHandler>(() => answer.promise));

		h.push(tone(), 6);
		h.push(silence(), PAUSE_FRAMES);
		// A quiet turn ran inside the same pause and gave the floor straight back.
		h.session.state = 'dispatching';
		h.push(silence());
		h.session.state = 'listening';
		h.push(silence());
		answer.resolve(true);
		await settle();

		expect(h.stt.flushes).toBe(0);
	});

	it('drops a yes once another recogniser has taken over', async () => {
		const answer = deferred<boolean>();
		const [first, next] = [new FakeStt(), new FakeStt()];
		canPeek(first);
		canPeek(next);
		let active = first;
		const { h } = looking(
			vi.fn<SpeechPauseHandler>(() => answer.promise),
			{ getStt: () => active }
		);

		h.push(tone(), 6);
		h.push(silence(), PAUSE_FRAMES);
		active = next;
		answer.resolve(true);
		await settle();

		expect(first.flushes + next.flushes).toBe(0);
	});

	it('does not look at a pause in a long utterance', () => {
		const onSpeechPause = vi.fn<SpeechPauseHandler>(async () => true);
		const { h } = looking(onSpeechPause);

		// Someone explaining something: far past the few words a command is.
		h.push(tone(), Math.ceil(EARLY_LOOK_MAX_UTTERANCE_MS / ACAPPELLA_AUDIO_FRAME_MS) + 10);
		h.push(silence(), PAUSE_FRAMES);

		expect(onSpeechPause).not.toHaveBeenCalled();
	});

	it('never asks about a recogniser that cannot peek', () => {
		const onSpeechPause = vi.fn<SpeechPauseHandler>(async () => true);
		const h = harness({ vad: { adaptiveNoiseFloor: false }, onSpeechPause });
		h.session.state = 'listening';
		h.pipeline.start();

		h.push(tone(), 6);
		h.push(silence(), ENDPOINT_FRAMES);

		expect(onSpeechPause).not.toHaveBeenCalled();
		// Today's timing, unchanged: the utterance ends on the detector's silence.
		expect(h.stt.flushes).toBe(1);
		expect(h.pipeline.getStats().earlyEndpoints).toBe(0);
	});

	it.each([
		[
			'rejects',
			async () => {
				throw new Error('planner bug');
			},
		],
		[
			'throws',
			() => {
				throw new Error('planner bug');
			},
		],
	])('swallows a look that %s, and the utterance still ends on its silence', async (_, fail) => {
		const { h } = looking(vi.fn<SpeechPauseHandler>(fail as SpeechPauseHandler));

		h.push(tone(), 6);
		expect(() => h.push(silence(), PAUSE_FRAMES)).not.toThrow();
		await settle();

		expect(h.stt.flushes).toBe(0);
		expect(captureException).toHaveBeenCalledTimes(1);
		h.push(silence(), ENDPOINT_FRAMES - PAUSE_FRAMES);
		expect(h.stt.flushes).toBe(1);
	});
});

describe('sound with no words in it', () => {
	const CHECK_FRAMES = Math.ceil(WORD_CHECK_MS / ACAPPELLA_AUDIO_FRAME_MS);

	/** Let the pipeline act on a read that has settled. Microtasks only, no timers. */
	async function settle(): Promise<void> {
		for (let i = 0; i < 10; i++) await Promise.resolve();
	}

	/** An open utterance whose recogniser answers each read with the next of `reads`. */
	function hearing(reads: Array<string | null>) {
		const onSpeechEnd = vi.fn();
		const h = harness({ vad: { adaptiveNoiseFloor: false }, onSpeechEnd });
		const peek = vi.fn(async () => reads.shift() ?? null);
		h.stt.peek = peek;
		h.session.state = 'listening';
		h.pipeline.start();
		const soundOn = async (checks: number) => {
			for (let i = 0; i < checks; i++) {
				h.push(tone(), CHECK_FRAMES);
				await settle();
			}
		};
		return { h, peek, onSpeechEnd, soundOn };
	}

	it('ends an utterance that never had a word', async () => {
		const { h, onSpeechEnd, soundOn } = hearing([null]);
		await soundOn(2);

		expect(onSpeechEnd).toHaveBeenCalledWith('noise');
		expect(h.stt.flushes).toBe(1);
		expect(h.pipeline.getStats()).toMatchObject({ speechEnds: 1, noiseEndpoints: 1 });
	});

	it('ends an utterance that stopped gaining words, and not before', async () => {
		const { h, onSpeechEnd, soundOn } = hearing(['open the', 'open the panel', 'open the panel']);
		// The utterance opens a few frames in, so the first read comes in the second round.
		await soundOn(3);
		h.push(tone(), 10);
		expect(onSpeechEnd).not.toHaveBeenCalled();

		await soundOn(1);
		expect(onSpeechEnd).toHaveBeenCalledTimes(1);
		expect(onSpeechEnd).toHaveBeenCalledWith('noise');
	});

	it('leaves a recogniser that cannot peek to the detector', async () => {
		const onSpeechEnd = vi.fn();
		const h = harness({ vad: { adaptiveNoiseFloor: false }, onSpeechEnd });
		h.session.state = 'listening';
		h.pipeline.start();
		h.push(tone(), CHECK_FRAMES * 3);
		await settle();

		expect(onSpeechEnd).not.toHaveBeenCalled();
	});

	it('does not ask while the last utterance is still being decoded', async () => {
		const { h, peek, soundOn } = hearing([null]);
		let finish!: () => void;
		h.stt.flush = () => new Promise<void>((resolve) => (finish = resolve));
		h.push(tone(), 10);
		h.push(silence(), 40);

		await soundOn(2);
		expect(peek).not.toHaveBeenCalled();

		finish();
		await settle();
		await soundOn(1);
		expect(peek).toHaveBeenCalledTimes(1);
	});

	it('ignores a read that comes back after the utterance ended', async () => {
		const { h, onSpeechEnd } = hearing([]);
		let answer!: (words: string | null) => void;
		h.stt.peek = () => new Promise((resolve) => (answer = resolve));
		h.push(tone(), CHECK_FRAMES + 5);
		h.push(silence(), 40);
		h.push(tone(), 10);
		answer(null);
		await settle();

		expect(onSpeechEnd).toHaveBeenCalledTimes(1);
		expect(onSpeechEnd).toHaveBeenCalledWith('silence');
	});

	it('reports a failed read once and leaves the utterance open', async () => {
		const { h, onSpeechEnd, soundOn } = hearing([]);
		h.stt.peek = async () => {
			throw new Error('decoder gone');
		};
		await soundOn(3);

		expect(onSpeechEnd).not.toHaveBeenCalled();
		expect(captureException).toHaveBeenCalledTimes(1);
	});
});

describe('failure handling', () => {
	it('counts a throwing feed once and keeps the run alive', () => {
		const h = harness();
		h.session.state = 'listening';
		h.pipeline.start();
		h.stt.feedError = new Error('provider died');

		expect(() => h.push(tone(), 50)).not.toThrow();

		expect(h.pipeline.getStats().feedErrors).toBe(50);
		expect(h.pipeline.getStats().framesDelivered).toBe(0);
		// 50 identical reports a second is how a Sentry project becomes unreadable.
		expect(captureException).toHaveBeenCalledTimes(1);
	});

	it('reports a rejected endpoint without failing the frame', async () => {
		const h = harness({ vad: { adaptiveNoiseFloor: false, endpointSilenceMs: 100 } });
		h.session.state = 'listening';
		h.pipeline.start();
		h.stt.flushError = new Error('no endpoint');

		h.push(tone(), 6);
		h.push(silence(), 5);
		await Promise.resolve();

		expect(captureException).toHaveBeenCalledTimes(1);
		expect(h.pipeline.getStats().framesDelivered).toBe(11);
	});
});

describe('observability', () => {
	it('reports every frame with its verdict and whether it was delivered', () => {
		const seen: { delivered: boolean; rms: number }[] = [];
		const h = harness({
			onFrame: ({ result, delivered }) => seen.push({ delivered, rms: result.rms }),
		});
		h.session.state = 'idle';
		h.pipeline.start();

		h.push(tone(), 2);
		h.session.state = 'listening';
		h.push(tone(), 2);

		expect(seen).toHaveLength(4);
		expect(seen.map((s) => s.delivered)).toEqual([false, false, true, true]);
		// The level meter in Phase 02's HUD task reads exactly this.
		expect(seen[0].rms).toBeGreaterThan(0);
	});

	it('resets its counters when capture restarts', () => {
		const h = harness();
		h.session.state = 'listening';
		h.pipeline.start();
		h.push(tone(), 4);

		h.pipeline.handleStatus({
			kind: 'capture-start',
			device: { deviceId: 'default', label: 'Mic' },
			contextSampleRate: 48_000,
		});

		expect(h.pipeline.getStats().framesReceived).toBe(0);
	});

	it('stops and releases everything on dispose', () => {
		const h = harness();
		h.session.state = 'listening';
		h.pipeline.start();
		h.push(tone(), 4);

		h.pipeline.dispose();

		expect(h.pipeline.isRunning).toBe(false);
		expect(commandsOfKind(h.commands, 'stop-capture')).toHaveLength(1);
	});
});

describe('AudioPipeline construction', () => {
	it('accepts a partial VAD config and exposes what it resolved', () => {
		const pipeline = new AudioPipeline({
			session: new FakeSession(),
			getStt: () => null,
			sendCommand: () => {},
			vad: { endpointSilenceMs: 400 },
		});
		expect(pipeline.isRunning).toBe(false);
		expect(pipeline.preRollCapacity).toBe(DEFAULT_PRE_ROLL_MS / ACAPPELLA_AUDIO_FRAME_MS);
	});
});
