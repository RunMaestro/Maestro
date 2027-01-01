/**
 * @file device-speech.test.ts
 *
 * Speech for a paired app, with no voice session.
 *
 * Contracts defended:
 * - Audio sent before the recogniser is ready is heard, in order. A phone starts
 *   talking at the press, not when a model has loaded.
 * - A long utterance is transcribed in pieces, and the transcript holds all of
 *   them. A recogniser keeps only the tail of what it is fed.
 * - Every voice reaches the client in one format, whatever the engine made.
 * - A slow socket holds back the engine.
 * - Cancelling one client's sentence never cuts off another client's.
 * - A refusal is the engine's own, and a bug is reported without being quoted.
 * - A closed socket or a silent client gives the recogniser back.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const captureException = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../../main/utils/sentry', () => ({ captureException }));
vi.mock('../../../main/acappella/models/capability-gate', () => ({
	resolveVoiceReadiness: vi.fn(),
}));

import {
	DeviceSpeechService,
	LISTEN_IDLE_MS,
	VOICE_IDLE_RELEASE_MS,
	type DeviceSpeechClient,
	type DeviceSpeechDeps,
} from '../../../main/acappella/device-speech';
import {
	DEVICE_SPEECH_MAX_TEXT_CHARS,
	DEVICE_SPEECH_OUTPUT_RATE,
	type DeviceSpeechReply,
} from '../../../shared/acappella/device-speech';
import { VoiceProviderError } from '../../../shared/acappella/provider-errors';
import type {
	SttCallbacks,
	SttProvider,
	TtsChunk,
	TtsProvider,
} from '../../../shared/acappella/providers';
import type { VoiceReadiness } from '../../../shared/acappella/readiness';

const RATE = 16_000;

/** `ms` of audio at a steady level, as the wire carries it. */
function audio(ms: number, level = 1000, rate = RATE): string {
	const pcm = new Int16Array((rate * ms) / 1000).fill(level);
	return Buffer.from(pcm.buffer).toString('base64');
}

/** A recogniser that "hears" the length of each piece it is asked to transcribe. */
class FakeStt implements SttProvider {
	readonly id = 'fake-stt';
	readonly label = 'Fake ears';
	readonly tier = 'local' as const;
	readonly sampleRate = RATE;
	readonly acceptsAudio: boolean = true;
	callbacks: SttCallbacks | null = null;
	fed: Int16Array[] = [];
	vocabulary: readonly string[] = [];
	stop = vi.fn(async () => {
		this.callbacks = null;
	});
	open: () => Promise<void> = async () => {};

	setVocabulary(terms: readonly string[]): void {
		this.vocabulary = terms;
	}
	async start(callbacks: SttCallbacks): Promise<void> {
		await this.open();
		this.callbacks = callbacks;
	}
	feed(pcm: Int16Array): void {
		this.fed.push(pcm);
	}
	async flush(): Promise<void> {
		const samples = this.fed.reduce((sum, pcm) => sum + pcm.length, 0);
		this.fed = [];
		if (samples) this.callbacks?.onFinal(`${samples / RATE}s`, 1);
	}
}

class FakeTts implements TtsProvider {
	readonly id = 'fake-tts';
	readonly label = 'Fake voice';
	readonly tier = 'local' as const;
	cancel = vi.fn();
	dispose = vi.fn();
	spoken: Array<{ text: string; voiceId?: string; rate?: number }> = [];
	chunks: Array<Partial<TtsChunk>> = [];
	/** Awaited before each chunk, so a test can hold the engine. */
	gate: () => Promise<void> = async () => {};

	async *speak(
		text: string,
		options: { utteranceId: string; voiceId?: string; rate?: number }
	): AsyncGenerator<TtsChunk> {
		this.spoken.push({ text, voiceId: options.voiceId, rate: options.rate });
		for (const [index, chunk] of this.chunks.entries()) {
			await this.gate();
			yield {
				utteranceId: options.utteranceId,
				index,
				text: `sentence ${index}`,
				format: 'pcm16',
				audio: null,
				...chunk,
			};
		}
	}
}

function sound(ms: number, sampleRate: number): Partial<TtsChunk> {
	return { audio: new Uint8Array(((sampleRate * ms) / 1000) * 2).fill(1), sampleRate };
}

function readiness(slots: VoiceReadiness['slots']): VoiceReadiness {
	return { canStartSession: true, canRunHandsFree: false, slots, blocking: [] };
}

let stt: FakeStt;
let tts: FakeTts;
let enabled: boolean;
let deps: DeviceSpeechDeps;
let service: DeviceSpeechService;

interface TestClient extends DeviceSpeechClient {
	replies: DeviceSpeechReply[];
	/** The first reply with this op. */
	reply<Op extends DeviceSpeechReply['op']>(
		op: Op
	): Extract<DeviceSpeechReply, { op: Op }> | undefined;
}

function connect(id = 'phone'): TestClient {
	const replies: DeviceSpeechReply[] = [];
	return {
		id,
		replies,
		send: (reply) => replies.push(reply),
		whenWritable: async () => true,
		reply: <Op extends DeviceSpeechReply['op']>(op: Op) =>
			replies.find((entry): entry is Extract<DeviceSpeechReply, { op: Op }> => entry.op === op),
	};
}

/** Let every settled promise run. No timer moves. */
async function settle(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
	vi.useFakeTimers();
	captureException.mockClear();
	stt = new FakeStt();
	tts = new FakeTts();
	enabled = true;
	deps = {
		isEnabled: () => enabled,
		readSettings: () => ({ voiceId: 'chosen', rate: 1.2, vocabulary: ['Kubernetes'] }),
		readRoster: async () => [],
		createStt: vi.fn(() => stt),
		createTts: vi.fn(() => tts),
		refineTranscript: async (text) => text,
	};
	service = new DeviceSpeechService(deps);
});

afterEach(async () => {
	await service.stop();
	vi.useRealTimers();
});

describe('hearing', () => {
	it('hears audio that arrived while the recogniser was still opening', async () => {
		let opened = () => {};
		stt.open = () => new Promise((resolve) => (opened = resolve));
		const phone = connect();

		service.handle(phone, { op: 'listen', id: 'a', sampleRate: RATE });
		service.handle(phone, { op: 'hear', id: 'a', audio: audio(500, 1) });
		service.handle(phone, { op: 'hear', id: 'a', audio: audio(500, 2) });
		service.handle(phone, { op: 'finish', id: 'a' });
		await settle();
		expect(phone.replies).toEqual([]);

		opened();
		await settle();
		expect(phone.replies).toEqual([
			{ op: 'listening', id: 'a', providerId: 'fake-stt' },
			{ op: 'heard', id: 'a', text: '1s' },
		]);
		expect(stt.vocabulary).toContain('Kubernetes');
		expect(stt.stop).toHaveBeenCalled();
	});

	it("converts the device's rate to the recogniser's", async () => {
		const phone = connect();
		service.handle(phone, { op: 'listen', id: 'a', sampleRate: 48_000 });
		service.handle(phone, { op: 'hear', id: 'a', audio: audio(2000, 1000, 48_000) });
		service.handle(phone, { op: 'finish', id: 'a' });
		await settle();
		expect(phone.reply('heard')?.text).toBe('2s');
	});

	it('cuts a long utterance at a quiet moment and keeps every piece', async () => {
		const phone = connect();
		service.handle(phone, { op: 'listen', id: 'a', sampleRate: RATE });
		await settle();
		for (let second = 0; second < 16; second++) {
			service.handle(phone, { op: 'hear', id: 'a', audio: audio(1000) });
		}
		// Past the soft mark, but loud: the word is not cut in half.
		expect(stt.fed).toHaveLength(16);
		service.handle(phone, { op: 'hear', id: 'a', audio: audio(1000, 10) });
		expect(stt.fed).toHaveLength(0);
		service.handle(phone, { op: 'hear', id: 'a', audio: audio(3000) });
		service.handle(phone, { op: 'finish', id: 'a' });
		await settle();
		expect(phone.reply('heard')?.text).toBe('17s 3s');
	});

	it('ends a piece that never goes quiet before the recogniser drops its start', async () => {
		const phone = connect();
		service.handle(phone, { op: 'listen', id: 'a', sampleRate: RATE });
		await settle();
		for (let second = 0; second < 30; second++) {
			service.handle(phone, { op: 'hear', id: 'a', audio: audio(1000) });
		}
		service.handle(phone, { op: 'finish', id: 'a' });
		await settle();
		expect(phone.reply('heard')?.text).toBe('25s 5s');
	});

	it('puts what was already transcribed in front of a partial', async () => {
		const phone = connect();
		service.handle(phone, { op: 'listen', id: 'a', sampleRate: RATE });
		await settle();
		stt.callbacks?.onFinal('fix the build', 1);
		stt.callbacks?.onPartial('then push', 0.5);
		expect(phone.reply('partial')?.text).toBe('fix the build then push');
	});

	it('leaves out the hints when the recogniser hands them back', async () => {
		deps.readRoster = async () =>
			['Backend', 'Docs', 'Jobs'].map((name) => ({ sessionId: name, name, tabs: [] })) as never;
		const phone = connect();
		service.handle(phone, { op: 'listen', id: 'a', sampleRate: RATE });
		await settle();
		stt.callbacks?.onFinal('Maestro, Backend, Docs, Jobs', 1);
		stt.callbacks?.onFinal('fix the build', 1);
		service.handle(phone, { op: 'finish', id: 'a' });
		await settle();
		expect(phone.reply('heard')?.text).toBe('fix the build');
	});

	it("answers with the engine's own refusal", async () => {
		stt.open = async () => {
			throw new VoiceProviderError('Parakeet is not downloaded.', {
				kind: 'unavailable',
				providerId: 'parakeet-local',
			});
		};
		const phone = connect();
		service.handle(phone, { op: 'listen', id: 'a', sampleRate: RATE });
		service.handle(phone, { op: 'finish', id: 'a' });
		await settle();
		expect(phone.replies).toEqual([
			{
				op: 'error',
				id: 'a',
				code: 'unavailable',
				message: 'Parakeet is not downloaded.',
				recoverable: false,
			},
		]);
		expect(captureException).not.toHaveBeenCalled();
	});

	it('refuses a recogniser that turns no speech into text', async () => {
		stt = Object.assign(new FakeStt(), { acceptsAudio: false });
		const phone = connect();
		service.handle(phone, { op: 'listen', id: 'a', sampleRate: RATE });
		await settle();
		expect(phone.reply('error')).toMatchObject({ code: 'unavailable' });
		expect(phone.reply('listening')).toBeUndefined();
	});

	it('takes one utterance at a time from a client', async () => {
		const phone = connect();
		service.handle(phone, { op: 'listen', id: 'a', sampleRate: RATE });
		service.handle(phone, { op: 'listen', id: 'b', sampleRate: RATE });
		expect(phone.reply('error')).toMatchObject({ id: 'b', code: 'busy' });
		service.handle(phone, { op: 'cancel', id: 'a' });
		service.handle(phone, { op: 'listen', id: 'c', sampleRate: RATE });
		await settle();
		expect(phone.reply('listening')).toMatchObject({ id: 'c' });
	});

	it('ends the utterance a malformed frame belongs to', async () => {
		const phone = connect();
		service.handle(phone, { op: 'listen', id: 'a', sampleRate: RATE });
		await settle();
		service.handle(phone, { op: 'hear', id: 'a', audio: 42 });
		expect(phone.replies.filter((reply) => reply.op === 'error')).toMatchObject([
			{ id: 'a', code: 'bad-request' },
		]);
		expect(stt.stop).toHaveBeenCalled();
	});

	it('gives the recogniser back when the client goes silent or away', async () => {
		const phone = connect();
		service.handle(phone, { op: 'listen', id: 'a', sampleRate: RATE });
		await vi.advanceTimersByTimeAsync(LISTEN_IDLE_MS);
		expect(phone.reply('error')).toMatchObject({ id: 'a', code: 'idle' });
		expect(stt.stop).toHaveBeenCalled();

		stt = new FakeStt();
		service.handle(phone, { op: 'listen', id: 'b', sampleRate: RATE });
		await settle();
		service.disconnect('phone');
		expect(stt.stop).toHaveBeenCalled();
	});
});

describe('speaking', () => {
	it('sends every engine as 24 kHz PCM, a second at a time', async () => {
		tts.chunks = [sound(1500, 22_050), sound(200, 24_000)];
		const phone = connect();
		service.handle(phone, { op: 'speak', id: 's', text: 'Hello.' });
		await settle();

		const frames = phone.replies.filter((reply) => reply.op === 'audio');
		expect(
			frames.map(({ seq, text, audio: data }) => [
				seq,
				text,
				Buffer.from(data, 'base64').length / 2 / DEVICE_SPEECH_OUTPUT_RATE,
			])
		).toEqual([
			[0, 'sentence 0', 1],
			[1, undefined, 0.5],
			[2, 'sentence 1', 0.2],
		]);
		expect(phone.replies.at(-1)).toEqual({ op: 'spoken', id: 's', audioMs: 1700 });
	});

	it("speaks with the desktop's voice unless the client names one", async () => {
		tts.chunks = [sound(100, 24_000)];
		const phone = connect();
		service.handle(phone, { op: 'speak', id: 's', text: 'One.' });
		service.handle(phone, { op: 'speak', id: 't', text: 'Two.', voiceId: 'other', rate: 1 });
		await settle();
		expect(tts.spoken).toEqual([
			{ text: 'One.', voiceId: 'chosen', rate: 1.2 },
			{ text: 'Two.', voiceId: 'other', rate: 1 },
		]);
		expect(deps.createTts).toHaveBeenCalledTimes(1);
	});

	it('turns markdown into prose, unless the client asks for the exact text', async () => {
		tts.chunks = [sound(100, 24_000)];
		const phone = connect();
		service.handle(phone, { op: 'speak', id: 's', text: 'Run **this**.' });
		service.handle(phone, { op: 'speak', id: 't', text: 'Run **this**.', literal: true });
		await settle();
		expect(tts.spoken.map((line) => line.text)).toEqual(['Run this.', 'Run **this**.']);
	});

	it('renders nothing more until the socket has room', async () => {
		tts.chunks = [sound(100, 24_000), sound(100, 24_000)];
		let room = (_open: boolean) => {};
		const phone = connect();
		phone.whenWritable = () => new Promise((resolve) => (room = resolve));
		service.handle(phone, { op: 'speak', id: 's', text: 'Hello.' });
		await settle();
		expect(phone.replies).toEqual([]);
		room(true);
		await settle();
		expect(phone.replies).toHaveLength(1);
		// The socket closed while the second sentence waited.
		room(false);
		await settle();
		expect(phone.replies.at(-1)).toMatchObject({ op: 'spoken', cancelled: true });
	});

	it("cuts the engine off only when no one else's sentence is in it", async () => {
		tts.chunks = [sound(100, 24_000), sound(100, 24_000)];
		const held: Array<() => void> = [];
		tts.gate = () => new Promise((resolve) => held.push(resolve));
		const [phone, tablet] = [connect('phone'), connect('tablet')];
		service.handle(phone, { op: 'speak', id: 's', text: 'Mine.' });
		service.handle(tablet, { op: 'speak', id: 's', text: 'Theirs.' });
		await settle();

		service.handle(phone, { op: 'cancel', id: 's' });
		expect(tts.cancel).not.toHaveBeenCalled();
		held.splice(0).forEach((release) => release());
		await settle();
		expect(phone.replies).toEqual([{ op: 'spoken', id: 's', audioMs: 0, cancelled: true }]);
		expect(tablet.reply('audio')).toBeDefined();

		service.handle(tablet, { op: 'cancel', id: 's' });
		expect(tts.cancel).toHaveBeenCalledTimes(1);
		held.splice(0).forEach((release) => release());
		await settle();
	});

	it('reports a silent engine, and hides the text of a bug', async () => {
		tts.chunks = [{ audio: null, format: 'none' }];
		const phone = connect();
		service.handle(phone, { op: 'speak', id: 's', text: 'Hello.' });
		await settle();
		expect(phone.reply('error')).toMatchObject({ code: 'unavailable' });

		tts.gate = async () => {
			throw new TypeError('secret internals');
		};
		const tablet = connect('tablet');
		service.handle(tablet, { op: 'speak', id: 's', text: 'Hello.' });
		await settle();
		expect(tablet.reply('error')).toMatchObject({ code: 'failed' });
		expect(tablet.reply('error')?.message).not.toContain('secret');
		expect(captureException).toHaveBeenCalledTimes(1);
	});

	it('unloads the voice when it has been idle, and when the settings change', async () => {
		tts.chunks = [sound(100, 24_000)];
		const phone = connect();
		service.handle(phone, { op: 'speak', id: 's', text: 'Hello.' });
		await settle();
		expect(tts.dispose).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(VOICE_IDLE_RELEASE_MS);
		expect(tts.dispose).toHaveBeenCalledTimes(1);

		service.handle(phone, { op: 'speak', id: 't', text: 'Hello.' });
		await settle();
		deps.readSettings = () => ({ tts: 'kokoro-local' });
		service.handle(phone, { op: 'speak', id: 'u', text: 'Hello.' });
		await settle();
		expect(tts.dispose).toHaveBeenCalledTimes(2);
		expect(deps.createTts).toHaveBeenCalledTimes(3);
	});
});

describe('asking', () => {
	it('reports each direction, and never calls a test setting ready', async () => {
		deps.readReadiness = async () =>
			readiness([
				{ slot: 'stt', providerId: 'mock-stt', satisfied: true },
				{
					slot: 'tts',
					providerId: 'elevenlabs-tts',
					satisfied: false,
					detail: 'Text-to-Speech: no ElevenLabs key.',
					suggestedAction: 'Add the key.',
				},
			]);
		const phone = connect();
		service.handle(phone, { op: 'status', id: 'q' });
		await settle();
		expect(phone.reply('status')).toMatchObject({
			enabled: true,
			hearing: { providerId: 'mock-stt', tier: 'mock', ready: false },
			speaking: {
				providerId: 'elevenlabs-tts',
				tier: 'cloud',
				ready: false,
				reason: 'Text-to-Speech: no ElevenLabs key.',
				action: 'Add the key.',
				voiceId: 'chosen',
			},
		});
	});

	it('refuses everything but status while voice is off, and builds no engine', async () => {
		enabled = false;
		const phone = connect();
		service.handle(phone, { op: 'status', id: 'q' });
		service.handle(phone, { op: 'speak', id: 's', text: 'Hello.' });
		service.handle(phone, { op: 'listen', id: 'l', sampleRate: RATE });
		await settle();
		expect(phone.reply('status')).toEqual({ op: 'status', id: 'q', enabled: false });
		expect(phone.replies.filter((reply) => reply.op === 'error')).toMatchObject([
			{ id: 's', code: 'disabled' },
			{ id: 'l', code: 'disabled' },
		]);
		expect(deps.createStt).not.toHaveBeenCalled();
		expect(deps.createTts).not.toHaveBeenCalled();
	});

	it.each([
		['no id', { op: 'status' }],
		['an unknown op', { op: 'dispatch', id: 'x' }],
		['too much text', { op: 'speak', id: 'x', text: 'a'.repeat(DEVICE_SPEECH_MAX_TEXT_CHARS + 1) }],
		['an impossible rate', { op: 'listen', id: 'x', sampleRate: 1 }],
		['a list', []],
	])('refuses %s', (_name, raw) => {
		const phone = connect();
		service.handle(phone, raw);
		expect(phone.replies).toMatchObject([{ op: 'error', code: 'bad-request' }]);
	});
});
