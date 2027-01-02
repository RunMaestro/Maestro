/**
 * @file live-voice.test.ts
 *
 * Live mode with a voice: the real audio bridge, session and live driver, in a
 * simulated room. What the user says goes in where the microphone would be, and
 * what Maestro says can come back from the speaker.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { CUT_IN_NOTE } from '../../../../main/acappella/session/live-conversation';
import {
	VoiceSessionService,
	type VoiceSessionServiceOptions,
} from '../../../../main/acappella/voice-session-service';
import { ACAPPELLA_AUDIO_SAMPLE_RATE } from '../../../../shared/acappella/audio-host';
import type {
	RosterAgent,
	VoiceEvent,
	VoiceOrigin,
	VoiceScope,
} from '../../../../shared/acappella/protocol';
import type { SttCallbacks, VoiceProviderTrio } from '../../../../shared/acappella/providers';
import { logger } from '../../../../main/utils/logger';
import { SimulatedRoom } from '../../../../../scripts/acappella-simulated-room';
import { makeConversation } from '../helpers/fake-realtime-server';

const ROSTER: RosterAgent[] = [
	{
		sessionId: 'agent-1',
		name: 'Backend',
		agentType: 'claude-code',
		cwd: '/repo',
		tabs: [{ id: 'tab-1', name: 'Auth', lastActiveAt: 1 }],
	},
];
const QUESTION = 'Which steps does a release have again?';
const ANSWER = 'First you build the app and run every test. Then you sign it and upload it.';
/** How loud he talks when the detector should not wait for a louder voice than an echo. */
const CALM = 0.1;
/** Milliseconds a letter takes to say. */
const LETTER_MS = 50;

/** Something a detector takes for speech. */
function speech(ms: number, loudness = 0.3): Int16Array {
	const length = Math.round((ms / 1000) * ACAPPELLA_AUDIO_SAMPLE_RATE);
	return Int16Array.from(
		{ length },
		(_, at) => loudness * 32_767 * Math.sin((2 * Math.PI * 200 * at) / ACAPPELLA_AUDIO_SAMPLE_RATE)
	);
}

/** Speech that rises and falls. A steady tone is soon a part of the room to a detector. */
function syllables(ms: number): Int16Array {
	return speech(ms, 0.45).map(
		(sample, at) => sample * Math.sin((Math.PI * 4 * at) / ACAPPELLA_AUDIO_SAMPLE_RATE) ** 2
	);
}

/** Slow speech that gets louder after its first second, like a voice that stresses a word. */
function rising(ms: number): Int16Array {
	return speech(ms, 0.45).map((sample, at) => {
		const seconds = at / ACAPPELLA_AUDIO_SAMPLE_RATE;
		return sample * Math.sin(Math.PI * 2 * seconds) ** 2 * (seconds > 1.1 ? 1.4 : 1);
	});
}

function makeRoom(options: Partial<VoiceSessionServiceOptions> = {}, voice = syllables) {
	let callbacks: SttCallbacks | null = null;
	/** What the recogniser makes of the next utterances. */
	const transcripts: string[] = [];
	const route = vi.fn(async (prompt: string) => ({
		target: { sessionId: 'agent-1' },
		tabAction: 'current' as const,
		prompt,
		confidence: 1,
	}));
	let index = 0;
	const providers = {
		stt: {
			id: 'heard-stt',
			label: 'Heard',
			tier: 'mock',
			sampleRate: ACAPPELLA_AUDIO_SAMPLE_RATE,
			acceptsAudio: true,
			start: async (next: SttCallbacks) => {
				callbacks = next;
			},
			feed: () => {},
			flush: async () => {
				const text = transcripts.shift();
				if (text) callbacks?.onFinal(text, 1, 500);
			},
			stop: async () => {},
			discard: () => {},
		},
		tts: {
			id: 'spoken-tts',
			label: 'Spoken',
			tier: 'mock',
			sampleRate: ACAPPELLA_AUDIO_SAMPLE_RATE,
			async *speak(text: string, { utteranceId }: { utteranceId: string }) {
				const audio = new Uint8Array(voice(text.length * LETTER_MS).buffer);
				yield {
					utteranceId,
					index: index++,
					text,
					format: 'pcm16',
					audio,
					sampleRate: ACAPPELLA_AUDIO_SAMPLE_RATE,
				};
			},
			cancel: () => {},
		},
		brain: {
			id: 'router',
			label: 'Router',
			tier: 'mock',
			route,
			converse: async (text: string) => text,
		},
	} as unknown as VoiceProviderTrio;

	const talk = makeConversation();
	const spoken: string[] = [];
	const events: VoiceEvent[] = [];
	const flash = vi.fn();
	const room: { current: SimulatedRoom | null } = { current: null };
	const service = new VoiceSessionService({
		providers,
		getRoster: () => ROSTER,
		executeRoute: async () => ({
			agentSessionId: 'agent-1',
			agentName: 'Backend',
			tabId: 'tab-1',
			action: 'focused',
			promptSent: true,
		}),
		getLiveMode: () => ({ model: 'gpt-realtime-2.1', limitUsd: 20 }),
		createLiveConversation: (_model, facts) => talk.withFacts(facts),
		getUtteranceComposerConfig: () => ({ settleMs: 100 }),
		getProviderState: () => ({
			pipeline: 'cascade',
			slots: [],
			egressStatement: '',
			audioLeavesMachine: false,
		}),
		onSpeechChunk: (chunk) => room.current?.bridge.handleSpeechChunk(chunk),
		flushPlayback: () => room.current?.bridge.flushPlayback(),
		onOwnVoice: () => room.current?.bridge.expectEcho(),
		isPlaybackActive: () => room.current?.bridge.isPlaybackActive() ?? false,
		getPlaybackQueuedMs: () => room.current?.bridge.getPlaybackQueuedMs() ?? null,
		flash,
		...options,
	});
	service.subscribe((event) => {
		events.push(event);
		if (event.type === 'speak-sentence') spoken.push(event.text);
	});
	const simulated = new SimulatedRoom(service);
	room.current = simulated;

	/** Time passes, in the room and everywhere else. */
	const pass = async (ms: number): Promise<void> => {
		for (let left = ms; left > 0; left -= 20) {
			simulated.tick();
			await vi.advanceTimersByTimeAsync(20);
		}
	};
	const passUntil = async (done: () => boolean, what: string): Promise<void> => {
		for (let waited = 0; waited < 20_000; waited += 20) {
			if (done()) return;
			await pass(20);
		}
		throw new Error(`Never came: ${what}`);
	};
	const answers = (): number => talk.servers.at(-1)?.count('response.create') ?? 0;

	return {
		service,
		room: simulated,
		server: talk.server,
		servers: talk.servers,
		route,
		spoken,
		events,
		flash,
		pass,
		passUntil,
		answers,
		start: async (scope: VoiceScope = { kind: 'conductor' }, origin?: VoiceOrigin) => {
			await service.startSession({ scope, ...(origin ? { origin } : {}) });
			// The detector measures the room before it listens.
			await pass(400);
		},
		/** The user says something that the recogniser writes down as `text`. */
		say: async (text: string, ms = 800, loudness = 0.3) => {
			transcripts.push(text);
			simulated.say(speech(ms, loudness));
			await pass(ms);
		},
		/** What the recogniser will make of the next sound, whoever makes it. */
		willHear: (text: string) => transcripts.push(text),
		isLive: () =>
			events.filter((event) => event.type === 'provider-state').at(-1) as { liveMode?: boolean },
	};
}

describe('live mode with a voice', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** He asks, and the answer starts to sound. */
	async function askAndListen(house: ReturnType<typeof makeRoom>, loudness = 0.3): Promise<void> {
		await house.say(QUESTION, 800, loudness);
		await house.passUntil(() => house.answers() === 1, 'the question at the model');
		house.server().write(ANSWER);
		house.server().finish();
		await house.passUntil(() => house.room.isSounding, 'the answer in the speaker');
	}

	it('answers what was said, and the words reach the model as text', async () => {
		const house = makeRoom();
		await house.start();
		await askAndListen(house);
		expect(house.server().lines).toEqual([QUESTION]);
		expect(house.route).not.toHaveBeenCalled();
		await house.passUntil(() => !house.room.isSounding, 'the end of the answer');
		expect(house.spoken.join(' ')).toBe(ANSWER);
		expect(house.room.soundedMs).toBeGreaterThan(ANSWER.length * LETTER_MS * 0.9);
	});

	it('stops when he talks over it, and knows what he had heard', async () => {
		const house = makeRoom();
		await house.start();
		await askAndListen(house);
		await house.pass(1_500);
		const from = house.room.frames;
		await house.say('Wait, what comes after the tests?');
		expect(house.room.stoppedAtFrame).not.toBeNull();
		// A fifth of a second from his first sound to silence.
		expect((house.room.stoppedAtFrame! - from) * 20).toBeLessThanOrEqual(200);

		await house.passUntil(() => house.answers() === 2, 'his next line at the model');
		const [, heard, next] = house.server().conversation;
		const words = heard.replace('assistant: ', '').replace(` ${CUT_IN_NOTE}`, '');
		expect(heard).toContain(CUT_IN_NOTE);
		expect(ANSWER.startsWith(words)).toBe(true);
		// 1.5 s and the moment it took to stop are 30 to 36 letters.
		expect(words.length).toBeGreaterThan(20);
		expect(words.length).toBeLessThan(38);
		expect(next).toBe('user: Wait, what comes after the tests?');
	});

	it('does not take what an echo canceller leaves for speech', async () => {
		const house = makeRoom();
		house.room.echo = 0.02;
		await house.start();
		await askAndListen(house);
		await house.passUntil(() => !house.room.isSounding, 'the end of the answer');
		await house.pass(2_000);
		expect(house.room.stoppedAtFrame).toBeNull();
		expect(house.events.some((event) => event.type === 'barge-in')).toBe(false);
		expect(house.answers()).toBe(1);
	});

	it('does not answer its own voice, and says the rest of what that voice stopped', async () => {
		const house = makeRoom();
		house.room.echo = 0.5;
		await house.start();
		await house.say(QUESTION);
		await house.passUntil(() => house.answers() === 1, 'the question at the model');
		// What a recogniser makes of it, a word wrong.
		house.willHear('first you built the');
		house.server().write(ANSWER);
		house.server().finish();
		await house.passUntil(() => house.flash.mock.calls.length > 0, 'the echo to be known');
		// Quieter now, as with a hand on the volume.
		house.room.echo = 0;
		await house.passUntil(() => house.room.isSounding, 'the rest of the answer');
		await house.passUntil(() => !house.room.isSounding, 'the end of it');
		await house.pass(1_000);

		expect(house.server().lines).toEqual([QUESTION]);
		expect(house.answers()).toBe(1);
		expect(house.route).not.toHaveBeenCalled();
		expect(house.flash).toHaveBeenCalledWith(expect.stringContaining('its own voice'));
		expect(house.spoken.join(' ')).toMatch(/upload it\.$/);
		// Nobody cut in, and the model is not told that somebody did.
		await house.say('Thanks, that is all I need');
		await house.passUntil(() => house.answers() === 2, 'his next line');
		expect(house.server().conversation[1]).toBe(`assistant: ${ANSWER}`);
	});

	/** He asks, and the loud speaker cuts the answer off in its first words. */
	async function askAndEcho(
		house: ReturnType<typeof makeRoom>,
		heard: string | null,
		whole = true
	): Promise<void> {
		house.room.echo = 0.5;
		await house.start();
		await house.say(QUESTION);
		await house.passUntil(() => house.answers() === 1, 'the question at the model');
		if (heard !== null) house.willHear(heard);
		house.server().write(ANSWER);
		if (whole) house.server().finish();
		await house.passUntil(() => house.room.stops === 1, 'the cut');
		await house.passUntil(() => house.flash.mock.calls.length > 0, 'the echo to be known');
	}

	it.each([
		['a misheard word', 'Smart'],
		['two', 'So you'],
		['another script', '\u30b7\u30e7'],
		['the hints it was given', 'Maestro, Backend, Auth'],
		['no words at all', null],
	])('knows a cut in the first words for its own, heard as %s', async (_what, heard) => {
		const house = makeRoom();
		await askAndEcho(house, heard);
		await house.passUntil(() => house.room.isSounding, 'the rest of the answer');
		// What the recogniser would make of the end of it, if it were given that.
		house.willHear('it and upload it');
		await house.passUntil(() => !house.room.isSounding, 'the end of it');
		await house.pass(2_000);
		// As loud as before, and it did not stop itself again.
		expect(house.room.stops).toBe(1);
		expect(house.room.soundedMs).toBeGreaterThan(ANSWER.length * LETTER_MS * 0.9);
		expect(house.server().lines).toEqual([QUESTION]);
		expect(house.route).not.toHaveBeenCalled();
		expect(house.flash).toHaveBeenCalledTimes(1);
	});

	it.each(['Wait', 'No', 'Hold on', 'Thanks'])(
		'takes "%s" over the first words for his',
		async (line) => {
			const house = makeRoom();
			await house.start();
			await askAndListen(house);
			await house.say(line, 400);
			await house.passUntil(() => house.answers() === 2, 'his line');
			expect(house.server().lines).toEqual([QUESTION, line]);
			expect(house.flash).not.toHaveBeenCalled();
		}
	);

	it.each(['Stop.', 'Okay, stop talking please'])('is only silent after "%s"', async (line) => {
		const house = makeRoom();
		await house.start();
		await askAndListen(house);
		await house.pass(1_400);
		await house.say(line, 500);
		await house.pass(4_000);
		expect(house.room.stops).toBe(1);
		expect(house.room.isSounding).toBe(false);
		expect(house.answers()).toBe(1);
		expect(house.flash).not.toHaveBeenCalled();
		// The model knows where it was stopped, and the next line is a line again.
		await house.say('What comes after the tests?');
		await house.passUntil(() => house.answers() === 2, 'his next line');
		expect(house.server().lines).toEqual([QUESTION, 'What comes after the tests?']);
		expect(house.server().conversation[1]).not.toContain('upload it');
	});

	it('passes a "stop" on while a request waits to be sent', async () => {
		const house = makeRoom();
		await house.start();
		await askAndListen(house);
		await house.pass(1_400);
		vi.spyOn(house.service, 'getSendState').mockReturnValue({
			forceSend: false,
			pending: [{}],
		} as never);
		await house.say('Stop.', 500);
		await house.passUntil(() => house.answers() === 2, 'his line');
	});

	it('is not stopped by a weak echo that gets louder after the first second', async () => {
		const house = makeRoom({}, rising);
		house.room.echo = 0.06;
		await house.start();
		await askAndListen(house, CALM);
		house.willHear('So few');
		await house.passUntil(() => !house.room.isSounding, 'the end of the answer');
		await house.pass(2_000);
		expect(house.room.stops).toBe(0);
		expect(house.server().lines).toEqual([QUESTION]);
		expect(house.flash).not.toHaveBeenCalled();
	});

	it('is stopped by his voice over a weak echo', async () => {
		const house = makeRoom({}, rising);
		house.room.echo = 0.06;
		await house.start();
		await askAndListen(house, CALM);
		await house.pass(1_500);
		await house.say('Wait, what comes after the tests?');
		expect(house.room.stops).toBe(1);
		await house.passUntil(() => house.answers() === 2, 'his line');
	});

	/** He asks for more, and the next answer starts to sound. */
	async function askMore(house: ReturnType<typeof makeRoom>): Promise<void> {
		await house.passUntil(() => house.answers() === 2, 'his next line');
		house.server().write(ANSWER);
		house.server().finish();
		await house.passUntil(() => house.room.isSounding, 'the next answer');
		await house.pass(1_500);
	}

	it('measures each answer anew, so a quiet voice is enough with headphones', async () => {
		const house = makeRoom({}, rising);
		house.room.echo = 0.06;
		await house.start();
		await askAndListen(house, CALM);
		await house.passUntil(() => !house.room.isSounding, 'the end of the answer');
		house.room.echo = 0;
		await house.pass(2_500);
		await house.say('What comes after that?', 800, CALM);
		await askMore(house);
		await house.say('And after that one?', 800, 0.035);
		expect(house.room.stops).toBe(1);
	});

	it('does not measure his own voice, when it stopped an answer in the first second', async () => {
		const house = makeRoom();
		await house.start();
		await askAndListen(house);
		await house.pass(300);
		await house.say('What comes after the tests?', 300);
		await askMore(house);
		await house.say('And after that one?');
		expect(house.room.stops).toBe(2);
	});

	it('measures nothing while live mode is off', async () => {
		const info = vi.spyOn(logger, 'info').mockClear();
		const house = makeRoom({ getLiveMode: () => null });
		house.room.echo = 0.02;
		await house.start();
		house.room.bridge.handleSpeechChunk({
			utteranceId: 'reply',
			index: 0,
			text: ANSWER,
			format: 'pcm16',
			audio: new Uint8Array(syllables(2_000).buffer),
			sampleRate: ACAPPELLA_AUDIO_SAMPLE_RATE,
		});
		await house.passUntil(() => house.room.soundedMs > 1_500, 'the reply');
		const lines = info.mock.calls.map(([line]) => String(line));
		info.mockRestore();
		expect(lines.filter((line) => line.startsWith('Speaker in the microphone'))).toEqual([]);
	});

	it('logs the levels at a cut and who it was, and never a word', async () => {
		const info = vi.spyOn(logger, 'info').mockClear();
		const house = makeRoom({}, rising);
		house.room.echo = 0.06;
		await house.start();
		await askAndListen(house);
		await house.pass(1_500);
		await house.say('Wait, what comes after the tests?');
		await house.passUntil(() => house.answers() === 2, 'his line');
		const lines = info.mock.calls.map(([line]) => String(line));
		info.mockRestore();
		expect(lines).toContainEqual(
			expect.stringMatching(/^Speaker in the microphone: 0\.0\d+ in the first second/)
		);
		expect(lines).toContainEqual(
			expect.stringMatching(/over playback \(level 0\.\d+, .*speaker 0\.\d+, needed 0\.\d+\)/)
		);
		expect(lines).toContainEqual(
			expect.stringMatching(/^Line after a cut \d+ ms .*: 6 words, taken for the user$/)
		);
		expect(lines.join('\n')).not.toMatch(/after the tests|release have|build the app/i);
	});

	it('can still be talked over when the speaker is known to come back', async () => {
		const house = makeRoom();
		await askAndEcho(house, 'Smart');
		await house.passUntil(() => house.room.isSounding, 'the rest of the answer');
		await house.pass(1_500);
		await house.say('Wait, what comes after the tests?');
		expect(house.room.stops).toBe(2);
		await house.passUntil(() => house.answers() === 2, 'his line');
		expect(house.server().lines).toEqual([QUESTION, 'Wait, what comes after the tests?']);
	});

	it('answers again when a noise stopped an answer that was not finished', async () => {
		const house = makeRoom();
		await house.start();
		await house.say(QUESTION);
		await house.passUntil(() => house.answers() === 1, 'the question at the model');
		house.server().write(ANSWER);
		await house.passUntil(() => house.room.isSounding, 'the first sentence in the speaker');
		await house.pass(300);
		await house.say('Smart', 200);
		// The server ends what was cancelled, and the same question is asked once more.
		house.server().finish();
		await house.passUntil(() => house.answers() === 2, 'the second answer');
		house.server().write(ANSWER);
		house.server().finish();
		await house.passUntil(() => house.room.isSounding, 'its sound');
		await house.passUntil(() => !house.room.isSounding, 'the end of it');
		await house.pass(1_000);
		expect(house.room.stops).toBe(1);
		expect(house.server().conversation).toEqual([`user: ${QUESTION}`, `assistant: ${ANSWER}`]);
		expect(house.events.filter((event) => event.type === 'final-transcript')).toHaveLength(1);
		expect(house.flash).toHaveBeenCalledTimes(1);
	});

	it.each([
		['is said to its end while the send may not be cut off', false, 0],
		['is repeated when the echo cuts it off', true, 1],
	])('sends once, and "Backend is on it" %s', async (_what, forceSend, stops) => {
		const executeRoute = vi.fn(async () => ({
			agentSessionId: 'agent-1',
			agentName: 'Backend',
			tabId: 'tab-1',
			action: 'focused' as const,
			promptSent: true,
		}));
		const house = makeRoom({
			executeRoute,
			acknowledgesDispatches: true,
			agentReplyStream: { watch: () => {}, unwatch: () => {} },
			getForceSendAllowed: () => true,
		} as unknown as Partial<VoiceSessionServiceOptions>);
		house.room.echo = 0.5;
		await house.start();
		if (forceSend) expect(house.service.setForceSend(true)).toBe(true);
		await house.say('Ask Backend to run the whole test suite');
		await house.passUntil(() => house.answers() === 1, 'the line at the model');
		house.willHear('Back');
		house.server().call('send_to_agent', {
			agent_id: 'agent-1',
			tab: 'current',
			request: 'run the whole test suite',
		});
		house.server().finish();
		await house.passUntil(() => house.room.isSounding, 'the line');
		await house.pass(6_000);
		expect(executeRoute).toHaveBeenCalledTimes(1);
		expect(house.room.stops).toBe(stops);
		expect(house.spoken).toEqual(Array(stops + 1).fill('Backend is on it, in Auth.'));
		expect(house.answers()).toBe(1);
		expect(house.route).not.toHaveBeenCalled();
	});

	it('does not go on for ever when it keeps hearing itself', async () => {
		const house = makeRoom();
		house.room.echo = 0.5;
		await house.start();
		await house.say(QUESTION);
		await house.passUntil(() => house.answers() === 1, 'the question at the model');
		for (let n = 0; n < 6; n++) house.willHear('first you build the');
		house.server().write(ANSWER);
		house.server().finish();
		await house.pass(12_000);
		expect(house.flash.mock.calls.length).toBeLessThanOrEqual(2);
		expect(house.answers()).toBe(1);
		expect(house.service.getState()).toBe('listening');
	});

	it('takes an answer to its question for his, though the question has the words', async () => {
		const house = makeRoom();
		await house.start();
		await house.say(QUESTION);
		await house.passUntil(() => house.answers() === 1, 'the question at the model');
		house
			.server()
			.write(
				'Should I ask the Docs agent first, or run the whole suite on the release branch before we do anything else?'
			);
		house.server().finish();
		await house.passUntil(() => house.room.isSounding, 'the question in the speaker');
		expect(house.spoken[0]).toMatch(/^Should I ask the Docs agent/);
		await house.pass(4_200);
		await house.say('Ask the Docs agent first');
		await house.passUntil(() => house.answers() === 2, 'his line');
		expect(house.server().lines).toEqual([QUESTION, 'Ask the Docs agent first']);
		expect(house.flash).not.toHaveBeenCalled();
	});

	it('takes a short word over the answer for his, even when the answer has it', async () => {
		const house = makeRoom();
		await house.start();
		await askAndListen(house);
		await house.pass(1_400);
		await house.say('Run every', 400);
		await house.passUntil(() => house.answers() === 2, 'his line');
		expect(house.server().lines).toEqual([QUESTION, 'Run every']);
	});

	it('keeps talk in the room out of the conversation', async () => {
		const house = makeRoom({ judgeAddressed: async () => 0.02, getListenMode: () => 'hands-free' });
		await house.start();
		await house.say('Did you put the milk back in the fridge');
		await house.pass(3_000);
		expect(house.answers()).toBe(0);
		expect(house.server().lines).toEqual([]);
		expect(house.route).not.toHaveBeenCalled();
	});

	it('does not take the hints of the recogniser for a command, live mode or not', async () => {
		const house = makeRoom({ getLiveMode: () => null });
		await house.start();
		await house.say('Maestro, Backend, Auth');
		await house.pass(2_000);
		expect(house.route).not.toHaveBeenCalled();
		expect(house.service.getState()).toBe('listening');
		await house.say('Ask Backend to run the tests');
		await house.passUntil(() => house.route.mock.calls.length === 1, 'the router');
	});

	it('sends what is not English to the router', async () => {
		const house = makeRoom();
		await house.start();
		await house.say('Dile a Backend que ejecute las pruebas');
		await house.passUntil(() => house.route.mock.calls.length === 1, 'the router');
		expect(house.answers()).toBe(0);
	});

	it('leaves a paired phone with the router', async () => {
		const house = makeRoom();
		await house.start({ kind: 'conductor' }, {
			kind: 'remote',
			deviceId: 'phone',
			deviceName: 'Phone',
		} as unknown as VoiceOrigin);
		expect(house.isLive()?.liveMode ?? false).toBe(false);
	});

	it('tells the voice panel where live mode answers, and where it does not', async () => {
		const house = makeRoom();
		await house.start();
		expect(house.isLive().liveMode).toBe(true);
		house.service.setScope({ kind: 'agent', sessionId: 'agent-1', tabId: 'tab-1' });
		expect(house.isLive().liveMode).toBe(false);
		house.service.setScope({ kind: 'agent', sessionId: 'agent-1' });
		expect(house.isLive().liveMode).toBe(true);
		expect(house.service.getSnapshot().liveMode).toBe(true);
	});
});
