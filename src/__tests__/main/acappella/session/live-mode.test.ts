/**
 * @file live-mode.test.ts
 *
 * Live mode, phase 1 (ADR-003): typed lines in Conductor mode are answered in
 * one ongoing conversation. A fake server stands in for OpenAI; the session, the
 * speech scheduler and the live driver are the real ones.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type { RealtimeSocket } from '../../../../main/acappella/providers/realtime/realtime-session';
import { LiveConversation } from '../../../../main/acappella/session/live-conversation';
import {
	VoiceSessionService,
	type VoiceSessionServiceOptions,
} from '../../../../main/acappella/voice-session-service';
import {
	liveLimitNotice,
	liveTextCostUsd,
	type LiveModeConfig,
} from '../../../../shared/acappella/live-mode';
import type { RosterAgent, VoiceEvent, VoiceScope } from '../../../../shared/acappella/protocol';
import type { SttCallbacks, VoiceProviderTrio } from '../../../../shared/acappella/providers';

type Sent = { type: string; [key: string]: unknown };

/** OpenAI's side of the wire, driven by the test. */
class FakeServer implements RealtimeSocket {
	readonly sent: Sent[] = [];
	closed = false;
	private handlers: Record<string, Array<(...args: never[]) => void>> = {};

	send(data: string): void {
		this.sent.push(JSON.parse(data) as Sent);
	}

	close(): void {
		if (this.closed) return;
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

	push(payload: Record<string, unknown>): void {
		this.emit('message', JSON.stringify(payload));
	}

	write(delta: string): void {
		this.push({ type: 'response.output_text.delta', delta });
	}

	finish(usage: { input?: number; cached?: number; output?: number } = {}, status = 'completed') {
		this.push({
			type: 'response.done',
			response: {
				status,
				usage: {
					input_tokens: usage.input ?? 0,
					output_tokens: usage.output ?? 0,
					input_token_details: { cached_tokens: usage.cached ?? 0 },
				},
			},
		});
	}

	count(type: string): number {
		return this.sent.filter((event) => event.type === type).length;
	}

	/** The user lines the server was given, in order. */
	get lines(): string[] {
		return this.sent
			.filter((event) => event.type === 'conversation.item.create')
			.map((event) => (event.item as { content: Array<{ text: string }> }).content[0].text);
	}
}

/** A conversation whose connections the test opens, answers and drops. */
function makeConversation(
	options: Partial<ConstructorParameters<typeof LiveConversation>[0]> = {}
) {
	const servers: FakeServer[] = [];
	const urls: string[] = [];
	const live = new LiveConversation({
		model: 'gpt-realtime-2.1',
		readCredential: () => 'key',
		socketFactory: (url) => {
			const server = new FakeServer();
			servers.push(server);
			urls.push(url);
			queueMicrotask(() => server.emit('open'));
			return server;
		},
		...options,
	});
	return { live, servers, urls, server: () => servers.at(-1)! };
}

/** Wait until the newest connection has been asked for its `count`th answer. */
async function asked(server: () => FakeServer | undefined, count = 1): Promise<void> {
	await vi.waitFor(() => expect(server()?.count('response.create')).toBe(count), { interval: 5 });
}

async function collect(answer: AsyncIterable<string>): Promise<string> {
	let text = '';
	for await (const delta of answer) text += delta;
	return text;
}

describe('LiveConversation', () => {
	it('connects with the first question, and keeps that one connection for the next', async () => {
		const { live, servers, urls, server } = makeConversation();
		expect(servers).toHaveLength(0);

		const first = collect(live.ask('My branch is cobalt.'));
		await asked(server);
		server().write('Got ');
		server().write('it.');
		server().finish();
		expect(await first).toBe('Got it.');

		const second = collect(live.ask('Which branch?'));
		await asked(server, 2);
		server().write('Cobalt.');
		server().finish();
		expect(await second).toBe('Cobalt.');

		expect(servers).toHaveLength(1);
		expect(urls[0]).toContain('model=gpt-realtime-2.1');
		expect(server().lines).toEqual(['My branch is cobalt.', 'Which branch?']);
		expect(server().count('session.update')).toBe(1);
	});

	it('offers the model no tools, and takes text only', async () => {
		const { live, server } = makeConversation();
		const answer = collect(live.ask('Hi'));
		await asked(server);
		const session = server().sent.find((event) => event.type === 'session.update')!.session;
		expect(session).toMatchObject({ output_modalities: ['text'] });
		expect(session).not.toHaveProperty('tools');
		server().finish();
		await answer;
	});

	it('bills every answer at the cached and uncached rate, cancelled ones too', async () => {
		const { live, server } = makeConversation();
		const first = collect(live.ask('One'));
		await asked(server);
		server().finish({ input: 1_000, cached: 400, output: 50 });
		await first;

		const abort = new AbortController();
		const second = collect(live.ask('Two', abort.signal));
		await asked(server, 2);
		abort.abort();
		await second;
		expect(server().count('response.cancel')).toBe(1);
		server().finish({ input: 2_000, cached: 2_000, output: 10 }, 'cancelled');

		expect(live.spentUsd).toBeCloseTo(
			liveTextCostUsd('gpt-realtime-2.1', { input: 1_000, cached: 400, output: 50 }) +
				liveTextCostUsd('gpt-realtime-2.1', { input: 2_000, cached: 2_000, output: 10 }),
			10
		);
		expect(live.usage(20)).toMatchObject({ answers: 2, limitUsd: 20 });
	});

	it('asks again only once a cancelled answer has ended', async () => {
		const { live, server } = makeConversation();
		const abort = new AbortController();
		const first = collect(live.ask('One', abort.signal));
		await asked(server);
		abort.abort();
		await first;

		const second = collect(live.ask('Two'));
		await Promise.resolve();
		expect(server().count('response.create')).toBe(1);
		server().write('late words of the first answer');
		server().finish({}, 'cancelled');
		await asked(server, 2);
		server().write('Second.');
		server().finish();
		expect(await second).toBe('Second.');
	});

	it('gives up a connection whose cancelled answer never ends', async () => {
		const { live, servers, server } = makeConversation({ cancelTimeoutMs: 10 });
		const abort = new AbortController();
		const first = collect(live.ask('One', abort.signal));
		await asked(server);
		abort.abort();
		await first;

		const second = collect(live.ask('Two'));
		await vi.waitFor(() => expect(servers).toHaveLength(2), { interval: 5 });
		expect(servers[0].closed).toBe(true);
		await asked(server);
		server().finish();
		await second;
	});

	it('names a lost connection, and starts a new conversation on the next line', async () => {
		const { live, servers, server } = makeConversation();
		const first = collect(live.ask('One'));
		await asked(server);
		server().close();
		await expect(first).rejects.toThrow('lost its connection');

		const second = collect(live.ask('Two'));
		await vi.waitFor(() => expect(servers).toHaveLength(2), { interval: 5 });
		await asked(server);
		server().finish();
		await second;
	});

	it('fails by name on silence, on a server error, and without a key', async () => {
		const silent = makeConversation({ answerTimeoutMs: 10 });
		await expect(collect(silent.live.ask('Hi'))).rejects.toThrow('did not answer in time');
		expect(silent.server().closed).toBe(true);

		const refused = makeConversation();
		const answer = collect(refused.live.ask('Hi'));
		const failure = expect(answer).rejects.toThrow('No such model');
		await asked(refused.server);
		refused.server().push({ type: 'error', error: { message: 'No such model' } });
		await failure;

		const keyless = makeConversation({ readCredential: () => null });
		await expect(collect(keyless.live.ask('Hi'))).rejects.toThrow('needs an OpenAI API key');
		expect(keyless.servers).toHaveLength(0);
	});
});

const ROSTER: RosterAgent[] = [
	{
		sessionId: 'agent-1',
		name: 'Backend',
		agentType: 'claude-code',
		cwd: '/repo',
		tabs: [{ id: 'tab-1', name: 'Auth', lastActiveAt: 1 }],
	},
];

const LIVE: LiveModeConfig = { model: 'gpt-realtime-2.1', limitUsd: 20 };

function makeSession(
	config: LiveModeConfig | null,
	options: Partial<VoiceSessionServiceOptions> = {}
) {
	let callbacks: SttCallbacks | null = null;
	const spoken: string[] = [];
	const providers = {
		stt: {
			id: 'typed-stt',
			label: 'Typed',
			tier: 'mock',
			sampleRate: 16_000,
			acceptsAudio: false,
			start: async (next: SttCallbacks) => {
				callbacks = next;
			},
			feed: () => {},
			flush: async () => {},
			stop: async () => {},
			injectUtterance: (text: string) => callbacks?.onFinal(text, 1, 0),
		},
		tts: {
			id: 'fake-tts',
			label: 'Fake',
			tier: 'mock',
			sampleRate: 16_000,
			async *speak(text: string, opts: { utteranceId: string }) {
				spoken.push(text);
				yield {
					utteranceId: opts.utteranceId,
					index: 0,
					text,
					format: 'none',
					audio: new ArrayBuffer(0),
					sampleRate: 16_000,
				};
			},
			cancel: () => {},
		},
		brain: {
			id: 'fake-brain',
			label: 'Fake',
			tier: 'mock',
			route: vi.fn(async (utterance: string) => ({
				target: { kind: 'agent', sessionId: 'agent-1' },
				tab: { mode: 'reuse', tabId: 'tab-1' },
				intent: 'send',
				prompt: utterance,
				confidence: 1,
			})),
			converse: vi.fn(async (text: string) => text),
		},
	} as unknown as VoiceProviderTrio;

	const conversation = makeConversation();
	const executeRoute = vi.fn(async () => ({
		agentSessionId: 'agent-1',
		agentName: 'Backend',
		tabId: 'tab-1',
		action: 'focused' as const,
		promptSent: true,
	}));
	const setting = { live: config };
	const service = new VoiceSessionService({
		providers,
		getRoster: () => ROSTER,
		executeRoute,
		bargeInGuardMs: 0,
		getLiveMode: () => setting.live,
		createLiveConversation: () => conversation.live,
		...options,
	});
	const events: VoiceEvent[] = [];
	service.subscribe((event) => events.push(event));

	return {
		service,
		setting,
		spoken,
		events,
		executeRoute,
		route: providers.brain.route as ReturnType<typeof vi.fn>,
		servers: conversation.servers,
		server: conversation.server,
		start: (scope: VoiceScope = { kind: 'conductor' }) => service.startSession({ scope }),
		listening: () =>
			vi.waitFor(() => expect(service.getState()).toBe('listening'), { interval: 5 }),
	};
}

describe('live mode in a session', () => {
	beforeEach(() => vi.clearAllMocks());

	it('answers a typed Conductor line aloud and sends nothing to an agent', async () => {
		const session = makeSession(LIVE);
		await session.start();
		session.service.submitUtterance('What should I work on first today?');
		await asked(session.server);
		session.server().write('Start with the login fix. ');
		session.server().write('It blocks the release.');
		session.server().finish({ input: 100, output: 20 });
		await session.listening();

		expect(session.spoken.join(' ')).toBe('Start with the login fix. It blocks the release.');
		expect(session.route).not.toHaveBeenCalled();
		expect(session.executeRoute).not.toHaveBeenCalled();
		expect(session.service.getSnapshot().live).toMatchObject({ limitUsd: 20, answers: 1 });
	});

	it('starts speaking before the answer is finished', async () => {
		const session = makeSession(LIVE);
		await session.start();
		session.service.submitUtterance('Tell me about release day.');
		await asked(session.server);
		session.server().write('First comes the build. Then');
		await vi.waitFor(() => expect(session.spoken).toContain('First comes the build.'), {
			interval: 5,
		});
		expect(session.service.getState()).toBe('speaking');
		session.server().write(' the tests.');
		session.server().finish();
		await session.listening();
		expect(session.spoken.at(-1)).toBe('Then the tests.');
	});

	it.each<[string, VoiceScope]>([
		['Tab', { kind: 'agent', sessionId: 'agent-1', tabId: 'tab-1' }],
		['Agent', { kind: 'agent', sessionId: 'agent-1' }],
	])('never answers in %s mode: the words go to the agent', async (_mode, scope) => {
		const session = makeSession(LIVE);
		await session.start(scope);
		session.service.submitUtterance('What should I work on first today?');
		await vi.waitFor(() => expect(session.executeRoute).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(session.servers).toHaveLength(0);
	});

	it('opens nothing while the setting is off', async () => {
		const session = makeSession(null);
		await session.start();
		session.service.submitUtterance('What should I work on first today?');
		await vi.waitFor(() => expect(session.route).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(session.servers).toHaveLength(0);
		expect(session.service.getSnapshot().live).toBeNull();
	});

	it('leaves escaped words to the router: they were meant for an agent', async () => {
		const session = makeSession(LIVE);
		await session.start();
		session.service.submitUtterance('Literally what should I work on first');
		await vi.waitFor(() => expect(session.route).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(session.servers).toHaveLength(0);
	});

	it('ends itself aloud at the limit, then goes back to commands', async () => {
		const session = makeSession({ ...LIVE, limitUsd: 1 });
		await session.start();
		session.service.submitUtterance('What should I work on first today?');
		await asked(session.server);
		session.server().write('The login fix.');
		session.server().finish({ output: 50_000 });
		await session.listening();
		expect(session.spoken.join(' ')).toContain(liveLimitNotice(1));

		session.service.submitUtterance('And what comes after that one?');
		await vi.waitFor(() => expect(session.route).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(session.server().count('response.create')).toBe(1);
	});

	it('says the limit on screen when the answer that reached it was cut off', async () => {
		const flash = vi.fn();
		const session = makeSession({ ...LIVE, limitUsd: 1 }, { flash });
		await session.start();
		session.service.submitUtterance('What should I work on first today?');
		await asked(session.server);
		session.server().write('First comes the build. Then');
		await vi.waitFor(() => expect(session.service.getState()).toBe('speaking'), { interval: 5 });
		session.service.interrupt('client-button');
		await vi.waitFor(() => expect(session.server().count('response.cancel')).toBe(1), {
			interval: 5,
		});
		session.server().finish({ output: 50_000 }, 'cancelled');
		await session.listening();

		session.service.submitUtterance('And what comes after that one?');
		await vi.waitFor(() => expect(session.route).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(flash).toHaveBeenCalledWith(liveLimitNotice(1));
	});

	it('closes the conversation with the session, and starts the next one at zero', async () => {
		const session = makeSession(LIVE);
		await session.start();
		session.service.submitUtterance('What should I work on first today?');
		await asked(session.server);
		session.server().write('The login fix.');
		session.server().finish({ output: 100 });
		await session.listening();
		await session.service.stopSession('user');
		expect(session.server().closed).toBe(true);
		expect(session.service.getSnapshot().live).toBeNull();
	});

	it('fails by name and never falls back to another provider', async () => {
		const session = makeSession(LIVE);
		await session.start();
		session.service.submitUtterance('What should I work on first today?');
		await asked(session.server);
		session.server().close();
		await vi.waitFor(
			() =>
				expect(session.events.find((event) => event.type === 'session-error')).toMatchObject({
					message: expect.stringContaining('live conversation'),
				}),
			{ interval: 5 }
		);
		expect(session.route).not.toHaveBeenCalled();
	});
});
