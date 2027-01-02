/**
 * @file realtime-session.test.ts
 *
 * The two properties that make the realtime tier safe to swap in:
 *
 *   1. **Routing stays Maestro's.** The model asks for an agent and a tab through
 *      a tool call; Maestro validates it against the live roster and performs it.
 *      A model that names an agent nobody is running does NOT get to dispatch
 *      there, exactly as in the cascade.
 *   2. **Interruption propagates.** Barge-in has to reach the SERVER, cancelling
 *      generation and dropping audio already queued there. A cancel that only
 *      stopped the local iterator would leave the assistant talking over the
 *      person who interrupted it.
 *
 * The socket is injected, so the whole protocol is exercised with no network and
 * no API key.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
	RealtimePipeline,
	RealtimeVoiceAdapter,
	ROUTE_TOOL_NAME,
	createRealtimePipeline,
	type RealtimeSessionOptions,
	type RealtimeSocket,
} from '../../../../main/acappella/providers/realtime/realtime-session';
import type { RosterAgent } from '../../../../shared/acappella/protocol';
import type { SttCallbacks, TtsChunk, TtsProvider } from '../../../../shared/acappella/providers';

const ROSTER: RosterAgent[] = [
	{
		sessionId: 'agent-backend',
		name: 'Backend',
		agentType: 'claude-code',
		cwd: '/repo/api',
		tabs: [{ id: 'tab-auth', name: 'Auth', lastActiveAt: 1 }],
	},
];

/** An in-memory socket that records what was sent and can push events back. */
class FakeSocket implements RealtimeSocket {
	readonly sent: Array<Record<string, unknown>> = [];
	closed = false;
	private handlers: Record<string, Array<(...args: never[]) => void>> = {};

	send(data: string): void {
		this.sent.push(JSON.parse(data) as Record<string, unknown>);
	}

	close(): void {
		this.closed = true;
		this.emit('close');
	}

	on(event: string, handler: (...args: never[]) => void): void {
		(this.handlers[event] ??= []).push(handler);
	}

	emit(event: string, ...args: unknown[]): void {
		for (const handler of this.handlers[event] ?? []) {
			(handler as (...inner: unknown[]) => void)(...args);
		}
	}

	/** Push one server event, as the API would. */
	server(payload: Record<string, unknown>): void {
		this.emit('message', JSON.stringify(payload));
	}

	/** One utterance committed and transcribed, as the API reports it. */
	hear(itemId: string, transcript: string): void {
		this.server({ type: 'input_audio_buffer.committed', item_id: itemId });
		this.server({
			type: 'conversation.item.input_audio_transcription.completed',
			item_id: itemId,
			transcript,
		});
	}

	/** Start the newest requested response, as the API does, and return its id. */
	begin(): string {
		const request = this.sentOfType('response.create').at(-1)!.response as {
			metadata: { request: string };
		};
		const id = `resp-${request.metadata.request}`;
		this.server({ type: 'response.created', response: { id, metadata: request.metadata } });
		return id;
	}

	/** Finish a response begun with {@link begin}. */
	finish(id: string, extra: Record<string, unknown> = {}): void {
		const metadata = { request: id.replace('resp-', '') };
		this.server({
			type: 'response.done',
			response: { id, status: 'completed', metadata, ...extra },
		});
	}

	/** Everything sent of a given type. */
	sentOfType(type: string): Array<Record<string, unknown>> {
		return this.sent.filter((message) => message.type === type);
	}
}

function noopCallbacks(): SttCallbacks {
	return { onPartial: () => {}, onFinal: () => {}, onError: () => {} };
}

let socket: FakeSocket;

/** Build an adapter over a socket that opens on the next tick. */
async function startAdapter(
	callbacks: SttCallbacks = noopCallbacks(),
	options: RealtimeSessionOptions = {}
) {
	socket = new FakeSocket();
	const adapter = new RealtimeVoiceAdapter({
		readCredential: () => 'sk-test-abcdefghijklmnop',
		socketFactory: () => socket,
		routeTimeoutMs: 50,
		responseTimeoutMs: 50,
		...options,
	});

	const started = adapter.start(callbacks);
	socket.emit('open');
	await started;
	return adapter;
}

beforeEach(() => {
	socket = new FakeSocket();
});

describe('RealtimeVoiceAdapter', () => {
	it('uses spoken-rewrite instructions and removes emoji before requesting audio', async () => {
		const adapter = await startAdapter();
		const pending = adapter.converse('🏢 **Pedro Sidián** finished ✅.', {
			agentSessionId: 'a',
			tabId: 't',
		});
		const sent = JSON.stringify(socket.sent);
		expect(sent).toContain('Omit emoji');
		expect(sent).toContain('Pedro Sidián finished.');
		expect(sent).not.toContain('🏢');
		const id = socket.begin();
		socket.server({
			type: 'response.output_audio_transcript.delta',
			response_id: id,
			delta: 'Finished.',
		});
		socket.finish(id);
		await pending;
	});
	it('configures the session in the shape the API accepts, with no server turn detection', async () => {
		const headers: Record<string, string>[] = [];
		const current = new FakeSocket();
		const adapter = new RealtimeVoiceAdapter({
			readCredential: () => 'sk-test-abcdefghijklmnop',
			voice: 'an-elevenlabs-voice-id',
			socketFactory: (_url, sent) => {
				headers.push(sent);
				return current;
			},
		});
		const started = adapter.start(noopCallbacks());
		current.emit('open');
		await started;

		// The beta protocol is refused by the API, and the header selects it.
		expect(headers[0]).not.toHaveProperty('OpenAI-Beta');
		// A second endpointer would commit the buffer behind flush()'s back, and a
		// voice from another provider would fail the whole update.
		expect(current.sentOfType('session.update')[0].session).toMatchObject({
			type: 'realtime',
			output_modalities: ['audio'],
			audio: { input: { turn_detection: null }, output: { voice: 'alloy' } },
		});
	});

	it('sends names to the transcriber, once per change', async () => {
		const adapter = await startAdapter();
		adapter.setVocabulary(['Backend', 'Pedsidian']);
		adapter.setVocabulary(['Backend', 'Pedsidian']);

		const updates = socket.sentOfType('session.update');
		expect(updates).toHaveLength(2);
		expect(updates[1].session).toMatchObject({
			audio: { input: { transcription: { prompt: 'Backend, Pedsidian' } } },
		});
	});

	it('refuses to connect without a key', async () => {
		const adapter = new RealtimeVoiceAdapter({
			readCredential: () => null,
			socketFactory: () => new FakeSocket(),
		});

		await expect(adapter.start(noopCallbacks())).rejects.toThrow(/API key/i);
	});

	it('turns the transcription events into partials and a final', async () => {
		const partials: string[] = [];
		const finals: string[] = [];
		await startAdapter({
			onPartial: (text) => partials.push(text),
			onFinal: (text) => finals.push(text),
			onError: () => {},
		});

		const partial = 'conversation.item.input_audio_transcription.delta';
		socket.server({ type: partial, item_id: 'i1', delta: 'open ' });
		socket.server({ type: partial, item_id: 'i1', delta: 'the auth' });
		socket.server({
			type: 'conversation.item.input_audio_transcription.completed',
			item_id: 'i1',
			transcript: 'open the auth tab',
		});

		// The whole hypothesis each time, which is what the callback takes.
		expect(partials).toEqual(['open ', 'open the auth']);
		expect(finals).toEqual(['open the auth tab']);
	});

	it('executes a tool-call route decision through the shared parser', async () => {
		const adapter = await startAdapter();

		const routing = adapter.route('ask backend about auth', {
			roster: ROSTER,
			scope: { kind: 'conductor' },
		});

		const id = socket.begin();
		socket.server({
			type: 'response.function_call_arguments.done',
			response_id: id,
			arguments: JSON.stringify({
				target: { sessionId: 'agent-backend' },
				tabAction: 'recall',
				tabId: 'tab-auth',
				prompt: 'what happened to auth',
				confidence: 0.8,
			}),
		});
		socket.finish(id);

		// The decision Maestro will EXECUTE, not something the model performed.
		expect(await routing).toEqual({
			target: { sessionId: 'agent-backend' },
			tabAction: 'recall',
			tabId: 'tab-auth',
			tabName: undefined,
			prompt: 'what happened to auth',
			confidence: 0.8,
		});
	});

	it('sends a tool call naming an agent that is not running to the conductor', async () => {
		const adapter = await startAdapter();

		const routing = adapter.route('ask ghost something', {
			roster: ROSTER,
			scope: { kind: 'conductor' },
		});

		const id = socket.begin();
		socket.server({
			type: 'response.function_call_arguments.done',
			response_id: id,
			arguments: JSON.stringify({
				target: { sessionId: 'ghost' },
				tabAction: 'current',
				prompt: 'something',
				confidence: 0.9,
			}),
		});
		socket.finish(id);

		expect((await routing).target).toBe('conductor');
	});

	it('reads a decision the model wrote as text, and points it at the audio it heard', async () => {
		const adapter = await startAdapter();
		socket.hear('item-1', 'ask backend about auth');

		const routing = adapter.route('ask backend about auth', {
			roster: ROSTER,
			scope: { kind: 'conductor' },
		});
		const id = socket.begin();
		socket.server({
			type: 'response.output_text.delta',
			response_id: id,
			delta: JSON.stringify({
				target: { sessionId: 'agent-backend' },
				tabAction: 'current',
				prompt: 'Check auth. Then report.',
				confidence: 0.8,
			}),
		});
		socket.finish(id);

		expect(await routing).toMatchObject({
			target: { sessionId: 'agent-backend' },
			prompt: 'Check auth. Then report.',
		});
		expect(socket.sentOfType('response.create')[0].response).toMatchObject({
			conversation: 'none',
			input: [{ type: 'item_reference', id: 'item-1' }, { type: 'message' }],
		});
	});

	it('does not give a late routing answer to the reply that follows it', async () => {
		const adapter = await startAdapter();
		const routing = adapter.route('do the thing', {
			roster: ROSTER,
			scope: { kind: 'conductor' },
		});
		const late = socket.begin();
		await routing;
		expect(socket.sentOfType('response.cancel')).toEqual([
			{ type: 'response.cancel', response_id: late },
		]);

		const conversing = adapter.converse('Done.', { agentSessionId: 'a', tabId: 't' });
		const current = socket.begin();
		const delta = 'response.output_audio_transcript.delta';
		socket.server({ type: delta, response_id: late, delta: 'Wrong.' });
		socket.finish(late);
		socket.server({ type: delta, response_id: current, delta: 'Right.' });
		socket.finish(current);

		expect(await conversing).toBe('Right.');
	});

	it('hands the turn to the conductor when no tool call arrives', async () => {
		const adapter = await startAdapter();

		// No tool call at all: the turn must still resolve, or the session hangs
		// with the user waiting on silence.
		const decision = await adapter.route('do the thing', {
			roster: ROSTER,
			scope: { kind: 'conductor' },
		});

		expect(decision.target).toBe('conductor');
		expect(decision.prompt).toBe('do the thing');
	});

	it('cuts the spoken reply into sentences with their own audio', async () => {
		const adapter = await startAdapter();

		const conversing = adapter.converse('The migration finished and the tests pass.', {
			agentSessionId: 'agent-backend',
			tabId: 'tab-auth',
		});

		const response_id = socket.begin();
		const words = 'response.output_audio_transcript.delta';
		const audio = 'response.output_audio.delta';
		const bytes = (...values: number[]) => Buffer.from(values).toString('base64');
		socket.server({ type: words, response_id, delta: 'Migration done. ' });
		socket.server({ type: audio, response_id, delta: bytes(1, 2) });
		socket.server({ type: words, response_id, delta: 'Tests pass.' });
		socket.server({ type: audio, response_id, delta: bytes(3, 4) });
		socket.finish(response_id);

		const spoken = await conversing;
		expect(spoken).toBe('Migration done. Tests pass.');

		const chunks: TtsChunk[] = [];
		for await (const chunk of adapter.speak(spoken, { utteranceId: 'u1' })) chunks.push(chunk);

		expect(chunks.map((chunk) => chunk.text)).toEqual(['Migration done.', 'Tests pass.']);
		// Audio, not a re-synthesis: the model already made it.
		expect(chunks[0].format).toBe('pcm16');
		expect(chunks[0].audio).toBeInstanceOf(Uint8Array);
	});

	it('plays every sentence when each is asked for on its own', async () => {
		const adapter = await startAdapter();
		const conversing = adapter.converse('...', { agentSessionId: 'a', tabId: 't' });
		const response_id = socket.begin();
		const said = (words: string, ...bytes: number[]) => {
			socket.server({
				type: 'response.output_audio_transcript.delta',
				response_id,
				delta: words,
			});
			socket.server({
				type: 'response.output_audio.delta',
				response_id,
				delta: Buffer.from(bytes).toString('base64'),
			});
		};
		said('Migration done. ', 1, 2);
		said('Tests pass.', 3, 4);
		socket.finish(response_id);
		await conversing;

		const hear = async (text: string) => {
			const chunks: TtsChunk[] = [];
			for await (const chunk of adapter.speak(text, { utteranceId: 'u1' })) chunks.push(chunk);
			return chunks.map((chunk) => chunk.audio !== null);
		};
		expect(await Promise.all([hear('Migration done.'), hear('Tests pass.')])).toEqual([
			[true],
			[true],
		]);
		// Words the model never said have no audio to give.
		expect(await hear('Want the details?')).toEqual([false]);
	});

	describe('a rewrite another voice will speak', () => {
		const CONTEXT = { agentSessionId: 'a', tabId: 't' };
		const words = (response_id: string, delta: string) =>
			socket.server({ type: 'response.output_text.delta', response_id, delta });

		it('is handed over as it is written, only when the model does not speak', async () => {
			expect((await startAdapter()).converseStream).toBeUndefined();

			const adapter = await startAdapter(noopCallbacks(), { speaks: false });
			const stream = adapter.converseStream!('...', CONTEXT)[Symbol.asyncIterator]();
			const first = stream.next();
			const id = socket.begin();
			words(id, 'I fixed it, ');
			expect(await first).toEqual({ done: false, value: 'I fixed it, ' });

			const second = stream.next();
			words(id, 'and it passes.');
			expect((await second).value).toBe('and it passes.');
			const last = stream.next();
			socket.finish(id);
			expect((await last).done).toBe(true);
		});

		it('stops paying for an answer the user cut off', async () => {
			const adapter = await startAdapter(noopCallbacks(), { speaks: false });
			const controller = new AbortController();
			const stream = adapter.converseStream!('...', { ...CONTEXT, signal: controller.signal });
			const waiting = stream[Symbol.asyncIterator]().next();
			const id = socket.begin();
			controller.abort();

			expect((await waiting).done).toBe(true);
			expect(socket.sentOfType('response.cancel')).toEqual([
				{ type: 'response.cancel', response_id: id },
			]);
		});
	});

	it('cancels a running response on the server, and nothing when none is running', async () => {
		const adapter = await startAdapter();

		// Cancelling with nothing running is an error the API answers with.
		adapter.cancel();
		expect(socket.sentOfType('response.cancel')).toHaveLength(0);

		const conversing = adapter.converse('Done.', { agentSessionId: 'a', tabId: 't' });
		const id = socket.begin();
		adapter.cancel();
		expect(socket.sentOfType('response.cancel')).toEqual([
			{ type: 'response.cancel', response_id: id },
		]);
		socket.finish(id, { status: 'cancelled' });
		await conversing;
	});

	it('stops delivering sentences once cancelled', async () => {
		const adapter = await startAdapter();

		const conversing = adapter.converse('Something happened.', {
			agentSessionId: 'agent-backend',
			tabId: 'tab-auth',
		});
		const id = socket.begin();
		socket.server({
			type: 'response.output_audio_transcript.delta',
			response_id: id,
			delta: 'One. Two. Three.',
		});
		socket.finish(id);
		const spoken = await conversing;

		const chunks: TtsChunk[] = [];
		for await (const chunk of adapter.speak(spoken, { utteranceId: 'u1' })) {
			chunks.push(chunk);
			adapter.cancel();
		}

		expect(chunks).toHaveLength(1);
	});

	it('reports a server error as a classified network failure', async () => {
		const errors: Error[] = [];
		await startAdapter({
			onPartial: () => {},
			onFinal: () => {},
			onError: (error) => errors.push(error),
		});

		socket.server({ type: 'error', error: { message: 'session expired' } });

		expect(errors[0].message).toContain('session expired');
	});

	it('does not end the session over a cancel that lost its race', async () => {
		const onError = vi.fn();
		await startAdapter({ ...noopCallbacks(), onError });
		socket.server({ type: 'error', error: { code: 'response_cancel_not_active', message: 'x' } });
		expect(onError).not.toHaveBeenCalled();
	});

	it('keeps a quiet room on this machine, and sends the lead-in with the speech', async () => {
		const adapter = await startAdapter();
		// Two seconds of quiet, in 20 ms frames.
		for (let i = 0; i < 100; i++) adapter.feed(new Int16Array(320), { speech: false });
		await adapter.flush();
		expect(socket.sentOfType('input_audio_buffer.append')).toHaveLength(0);
		expect(socket.sentOfType('input_audio_buffer.commit')).toHaveLength(0);

		adapter.feed(new Int16Array(1600), { speech: true });
		const sent = socket.sentOfType('input_audio_buffer.append');
		expect(sent).toHaveLength(1);
		// Half a second of lead-in plus 100 ms of speech, at 24 kHz, 16-bit.
		expect(Buffer.from(String(sent[0].audio), 'base64').byteLength).toBe(0.6 * 24_000 * 2);

		const flushed = adapter.flush();
		await vi.waitFor(() => expect(socket.sentOfType('input_audio_buffer.commit')).toHaveLength(1), {
			interval: 5,
		});
		socket.hear('item', 'open the auth tab');
		await flushed;
	});

	it('gives transcripts out in the order they were said, each before its flush ends', async () => {
		const log: string[] = [];
		const adapter = await startAdapter({
			...noopCallbacks(),
			onFinal: (text) => void log.push(text),
		});
		const transcribed = (item_id: string, transcript: string) =>
			socket.server({
				type: 'conversation.item.input_audio_transcription.completed',
				item_id,
				transcript,
			});
		const soon = () => new Promise((resolve) => setTimeout(resolve, 0));
		const flushes: Array<Promise<unknown>> = [];
		for (const item_id of ['first', 'second']) {
			adapter.feed(new Int16Array(3200), { speech: true });
			flushes.push(adapter.flush().then(() => log.push(`${item_id} settled`)));
			await soon();
			socket.server({ type: 'input_audio_buffer.committed', item_id });
		}

		// The API may finish the second one first.
		transcribed('second', 'fix the links');
		await soon();
		expect(log).toEqual([]);
		transcribed('first', 'run the tests');
		await Promise.all(flushes);
		expect(log.slice(0, 2)).toEqual(['run the tests', 'fix the links']);
	});

	it('keeps speech the session turned away or took back from the next decision', async () => {
		const adapter = await startAdapter({
			onPartial: () => {},
			onFinal: (text) => text !== 'a talk across the room',
			onError: () => {},
		});
		const routedItems = async () => {
			const routing = adapter.route('ask backend', {
				roster: ROSTER,
				scope: { kind: 'conductor' },
			});
			socket.finish(socket.begin());
			await routing;
			const request = socket.sentOfType('response.create').at(-1)?.response as {
				input: Array<{ type: string; id?: string }>;
			};
			return request.input.filter((item) => item.type === 'item_reference').map((item) => item.id);
		};

		socket.hear('room', 'a talk across the room');
		socket.hear('asked', 'ask backend');
		expect(await routedItems()).toEqual(['asked']);

		socket.hear('taken-back', 'ask frontend');
		adapter.discard('heard');
		socket.hear('asked-again', 'ask backend');
		expect(await routedItems()).toEqual(['asked-again']);
	});

	it('clears a half-said utterance here and on the server when the microphone shuts', async () => {
		const adapter = await startAdapter();
		adapter.feed(new Int16Array(3200), { speech: true });
		adapter.discard('all');
		expect(socket.sentOfType('input_audio_buffer.clear')).toHaveLength(1);

		// Nothing is left to commit, and the next utterance starts from its own audio.
		await adapter.flush();
		expect(socket.sentOfType('input_audio_buffer.commit')).toHaveLength(0);
		adapter.feed(new Int16Array(1600), { speech: true });
		const next = socket.sentOfType('input_audio_buffer.append').at(-1);
		expect(Buffer.from(String(next?.audio), 'base64').byteLength).toBe(0.1 * 24_000 * 2);
	});

	it('reconnects when an old connection ends, and keeps what was said meanwhile', async () => {
		vi.useFakeTimers();
		try {
			const sockets: FakeSocket[] = [];
			const onError = vi.fn();
			const adapter = new RealtimeVoiceAdapter({
				readCredential: () => 'sk-test-abcdefghijklmnop',
				socketFactory: () => {
					sockets.push(new FakeSocket());
					return sockets[sockets.length - 1];
				},
			});
			const started = adapter.start({ ...noopCallbacks(), onError });
			sockets[0].emit('open');
			await started;

			vi.advanceTimersByTime(60 * 60_000);
			sockets[0].close();
			expect(sockets).toHaveLength(2);
			adapter.feed(new Int16Array(3200), { speech: true });
			const flushed = adapter.flush();
			expect(sockets[1].sent).toHaveLength(0);

			sockets[1].emit('open');
			await vi.advanceTimersByTimeAsync(0);
			sockets[1].hear('item', 'open the auth tab');
			await flushed;
			expect(sockets[1].sent.map((message) => message.type)).toEqual([
				'session.update',
				'input_audio_buffer.append',
				'input_audio_buffer.commit',
			]);
			expect(onError).not.toHaveBeenCalled();

			// A connection that drops at once is a fault, and is not retried.
			sockets[1].close();
			expect(sockets).toHaveLength(2);
			expect(onError).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('closes the socket on stop', async () => {
		const adapter = await startAdapter();
		await adapter.stop();
		expect(socket.closed).toBe(true);
	});

	it('upsamples capture audio to the rate the API speaks', async () => {
		const adapter = await startAdapter();

		// 320 samples of 16 kHz is 20 ms; at 24 kHz that is 480 samples, so 960
		// bytes. Sending 16 kHz samples labelled as 24 kHz would make every voice
		// sound like a chipmunk and every transcript wrong.
		adapter.feed(new Int16Array(320));

		const appended = socket.sentOfType('input_audio_buffer.append')[0];
		expect(Buffer.from(String(appended.audio), 'base64').byteLength).toBe(960);
	});

	it('rejects start() when the socket closes before opening', async () => {
		const pendingSocket = new FakeSocket();
		const adapter = new RealtimeVoiceAdapter({
			readCredential: () => 'sk-test-abcdefghijklmnop',
			socketFactory: () => pendingSocket,
		});

		const starting = adapter.start(noopCallbacks());
		pendingSocket.close();

		await expect(starting).rejects.toThrow();
	});

	it('ignores open, message, and close events from a superseded or stopped socket', async () => {
		const sockets: FakeSocket[] = [];
		const finals: string[] = [];
		const errors: Error[] = [];
		const adapter = new RealtimeVoiceAdapter({
			readCredential: () => 'sk-test-abcdefghijklmnop',
			socketFactory: () => {
				const s = new FakeSocket();
				sockets.push(s);
				return s;
			},
		});

		const firstStart = adapter.start({
			onPartial: () => {},
			onFinal: (text) => finals.push(text),
			onError: (err) => errors.push(err),
		});
		const staleSocket = sockets[0];

		await adapter.stop();
		const secondStart = adapter.start({
			onPartial: () => {},
			onFinal: (text) => finals.push(text),
			onError: (err) => errors.push(err),
		});
		const currentSocket = sockets[1];
		currentSocket.emit('open');
		await secondStart;

		// Stale socket firing open rejects firstStart and does not configure or disturb currentSocket.
		staleSocket.emit('open');
		await expect(firstStart).rejects.toThrow();
		staleSocket.server({
			type: 'conversation.item.input_audio_transcription.completed',
			transcript: 'stale transcript',
		});
		staleSocket.close();

		expect(finals).toEqual([]);
		expect(errors).toEqual([]);
		expect(currentSocket.closed).toBe(false);
	});
});

describe('RealtimePipeline', () => {
	it('puts one adapter in all three slots', async () => {
		const adapter = await startAdapter();
		const pipeline = new RealtimePipeline(adapter);

		expect(pipeline.shape).toBe('realtime');
		expect(pipeline.providers.stt).toBe(adapter);
		expect(pipeline.providers.tts).toBe(adapter);
		expect(pipeline.providers.brain).toBe(adapter);
	});

	it('answers in text for another provider to speak', async () => {
		const tts = { id: 'elevenlabs-tts', cancel: vi.fn() } as unknown as TtsProvider;
		const current = new FakeSocket();
		const pipeline = createRealtimePipeline({
			tts,
			readCredential: () => 'sk-test-abcdefghijklmnop',
			socketFactory: () => current,
		});
		expect(pipeline.providers.tts).toBe(tts);
		expect(pipeline.providers.brain.id).toBe('openai-realtime-text');

		const started = pipeline.providers.stt.start(noopCallbacks());
		current.emit('open');
		await started;
		const conversing = pipeline.providers.brain.converse('It finished.', {
			agentSessionId: 'a',
			tabId: 't',
		});
		const id = current.begin();
		current.server({ type: 'response.output_text.delta', response_id: id, delta: 'It is done.' });
		current.finish(id);

		expect(await conversing).toBe('It is done.');
		expect(current.sentOfType('response.create')[0].response).toMatchObject({
			output_modalities: ['text'],
		});

		await pipeline.dispose();
		expect(tts.cancel).toHaveBeenCalled();
		expect(current.closed).toBe(true);
	});

	it('closes the session when disposed', async () => {
		const adapter = await startAdapter();
		await new RealtimePipeline(adapter).dispose();

		expect(socket.closed).toBe(true);
	});
});
