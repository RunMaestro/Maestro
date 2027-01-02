/**
 * @file openai-tts.test.ts
 *
 * OpenAI as the hosted voice, over a Realtime session: its speech endpoint closes
 * on 2027-01-06. Same contract the ElevenLabs suite pins - one request per
 * sentence, a cancel that stops it, classified failures - plus the thing a
 * conversational model makes necessary: words it was not given are never played.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
	OpenAiTtsProvider,
	OPENAI_TTS_VOICES,
	type OpenAiTtsOptions,
} from '../../../../main/acappella/providers/hosted/openai-tts';
import type { RealtimeSocket } from '../../../../main/acappella/providers/realtime/realtime-session';
import type { TtsChunk } from '../../../../shared/acappella/providers';

type Payload = Record<string, any>;

/** The API end of the socket. `answer` decides what it says for each text. */
class ReadingSocket implements RealtimeSocket {
	readonly sent: Payload[] = [];
	closed = false;
	private readonly handlers: Record<string, Array<(...args: any[]) => void>> = {};

	constructor(private readonly answer: (text: string) => string | null) {
		queueMicrotask(() => this.emit('open'));
	}

	send(data: string): void {
		const payload = JSON.parse(data) as Payload;
		this.sent.push(payload);
		if (payload.type !== 'response.create') return;
		const metadata = payload.response.metadata;
		const id = `resp-${metadata.request}`;
		this.server({ type: 'response.created', response: { id, metadata } });
		const said = this.answer(textOf(payload));
		if (said === null) return;
		this.server({
			type: 'response.output_audio.delta',
			response_id: id,
			delta: Buffer.alloc(960).toString('base64'),
		});
		this.server({ type: 'response.output_audio_transcript.delta', response_id: id, delta: said });
		this.server({ type: 'response.done', response: { id, status: 'completed', metadata } });
	}

	close(): void {
		this.closed = true;
		this.emit('close');
	}

	on(event: string, handler: (...args: any[]) => void): void {
		(this.handlers[event] ??= []).push(handler);
	}

	emit(event: string, ...args: unknown[]): void {
		for (const handler of this.handlers[event] ?? []) handler(...args);
	}

	server(payload: Payload): void {
		// Over a network, so never inside the call that asked for it.
		queueMicrotask(() => this.emit('message', JSON.stringify(payload)));
	}

	ofType(type: string): Payload[] {
		return this.sent.filter((payload) => payload.type === type);
	}
}

/** The text a request asks to have read. */
function textOf(request: Payload): string {
	return request.response.input[0].content[0].text.replace(/<\/?read>/g, '');
}

function makeVoice(
	answer: (text: string) => string | null = (text) => text,
	options: OpenAiTtsOptions = {}
) {
	const sockets: ReadingSocket[] = [];
	const provider = new OpenAiTtsProvider({
		readCredential: () => 'sk-test',
		socketFactory: () => {
			sockets.push(new ReadingSocket(answer));
			return sockets[sockets.length - 1];
		},
		...options,
	});
	return { provider, sockets };
}

async function collect(iterable: AsyncIterable<TtsChunk>): Promise<TtsChunk[]> {
	const chunks: TtsChunk[] = [];
	for await (const chunk of iterable) chunks.push(chunk);
	return chunks;
}

describe('OpenAiTtsProvider', () => {
	it('refuses without a key, before any connection is made', async () => {
		const { provider, sockets } = makeVoice(undefined, { readCredential: () => null });

		await expect(collect(provider.speak('Hello.', { utteranceId: 'u1' }))).rejects.toMatchObject({
			kind: 'unavailable',
			providerId: 'openai-tts',
		});
		expect(sockets).toHaveLength(0);
	});

	it('reads one sentence per response, over one connection with no microphone side', async () => {
		const { provider, sockets } = makeVoice();
		const chunks = await collect(
			provider.speak('First one. Second one.', { utteranceId: 'u1', voiceId: 'marin', rate: 1.2 })
		);

		expect(chunks.map((chunk) => chunk.text)).toEqual(['First one.', 'Second one.']);
		expect(chunks[0]).toMatchObject({ format: 'pcm16', sampleRate: 24_000 });
		expect(chunks[0].audio?.byteLength).toBe(960);
		expect(sockets).toHaveLength(1);

		const [session] = sockets[0].ofType('session.update');
		expect(session.session.audio).not.toHaveProperty('input');
		expect(session.session.audio.output.speed).toBe(1.2);
		const requests = sockets[0].ofType('response.create');
		expect(requests.map(textOf)).toEqual(['First one.', 'Second one.']);
		expect(requests[0].response.audio.output.voice).toBe('marin');
	});

	it('falls back to its own voice for an id from another provider', async () => {
		const { provider, sockets } = makeVoice();
		await collect(provider.speak('Hello.', { utteranceId: 'u1', voiceId: 'Samantha' }));
		expect(sockets[0].ofType('response.create')[0].response.audio.output.voice).toBe('alloy');
	});

	it('never plays an answer to the text in place of the text', async () => {
		const { provider, sockets } = makeVoice(() => 'Yes, all of them passed.');
		await expect(
			collect(provider.speak('Did the migration tests finish?', { utteranceId: 'u1' }))
		).rejects.toMatchObject({ kind: 'server', providerId: 'openai-tts' });
		// Asked twice: a model that strays once usually reads it the second time.
		expect(sockets[0].ofType('response.create')).toHaveLength(2);
	});

	it('plays the second reading when only the first strayed', async () => {
		let asked = 0;
		const { provider } = makeVoice((text) => (++asked === 1 ? 'Sure, I can do that.' : text));
		const [chunk] = await collect(
			provider.speak('Please merge the pull request.', { utteranceId: 'u1' })
		);
		expect(chunk.audio?.byteLength).toBe(960);
	});

	it('cancels the response on the server and ends the run quietly', async () => {
		const { provider, sockets } = makeVoice(() => null);
		const first = provider
			.speak('Hello there.', { utteranceId: 'u1' })
			[Symbol.asyncIterator]()
			.next();
		await vi.waitFor(() => expect(sockets[0]?.ofType('response.create')).toHaveLength(1), {
			interval: 5,
		});
		await Promise.resolve();
		provider.cancel();

		expect((await first).done).toBe(true);
		expect(sockets[0].ofType('response.cancel')).toHaveLength(1);
		expect(sockets[0].ofType('response.create')).toHaveLength(1);
	});

	it('says why the API refused instead of waiting out the deadline', async () => {
		const { provider, sockets } = makeVoice(() => null);
		const reply = collect(provider.speak('Hello.', { utteranceId: 'u1' }));
		await vi.waitFor(() => expect(sockets[0]?.ofType('response.create')).toHaveLength(1), {
			interval: 5,
		});
		sockets[0].server({ type: 'error', error: { code: 'x', message: 'You exceeded your quota.' } });
		await expect(reply).rejects.toThrow('You exceeded your quota.');
	});

	it('keeps the speed inside what the API takes', async () => {
		const { provider, sockets } = makeVoice();
		await collect(provider.speak('Hello.', { utteranceId: 'u1', rate: 9 }));
		expect(sockets[0].ofType('session.update')[0].session.audio.output.speed).toBe(1.5);
	});

	it('lists the documented voices without a connection', () => {
		const { provider, sockets } = makeVoice();
		expect(provider.listVoices()).toEqual(OPENAI_TTS_VOICES.map((voice) => ({ ...voice })));
		expect(sockets).toHaveLength(0);
	});

	describe('the connection', () => {
		beforeEach(() => vi.useFakeTimers());
		afterEach(() => vi.useRealTimers());

		it('closes after a quiet spell and opens again for the next reply', async () => {
			const { provider, sockets } = makeVoice();
			await collect(provider.speak('One.', { utteranceId: 'u1' }));
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(sockets[0].closed).toBe(true);

			await collect(provider.speak('Two.', { utteranceId: 'u2' }));
			expect(sockets).toHaveLength(2);
		});
	});
});
