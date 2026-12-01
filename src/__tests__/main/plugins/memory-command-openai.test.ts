// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
	memoryDraftGenerator,
	memoryDraftGeneratorIdentity,
	memoryDraftRouteBinding,
	runMemoryDraftOpenAI,
} from '../../../main/plugins/memory-command-openai';
import { createPluginHeadlessAgentRunner } from '../../../main/plugins/plugin-headless-agent-runner';
import type { SessionInfo } from '../../../shared/types';
import { MEMORY_COMMAND_MAX_BYTES } from '../../../shared/memoryCommandDraft';

const endpoint = 'https://api.openai.com/v1/responses';
const route = { endpoint, apiKey: 'sk-fixture', model: 'fixture-model' };
const agent = { id: 'fixture', toolType: 'codex', cwd: '/workspace' } as SessionInfo;
const input = 'Compare fixture reports.';
const draft = '{"draft":{"command":"compare","description":"Compare","prompt":"Compare reports."}}';
const output = {
	status: 'completed',
	output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: draft }] }],
};
const signal = () => new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

describe('explicit memory draft provider matrix', () => {
	it.each([
		['ordinary login', {}, undefined, 'MemoryCommandSeparateApiRequired'],
		[
			'other account',
			{ CODEX_HOME: '/fixture/other' },
			undefined,
			'MemoryCommandSeparateApiRequired',
		],
		[
			'custom endpoint',
			{ OPENAI_BASE_URL: 'https://example.invalid', OPENAI_API_KEY: 'sk-routed' },
			undefined,
			'MemoryCommandSeparateApiRequired',
		],
		['routing key', { CODEX_API_KEY: 'sk-fixture' }, route, 'MemoryCommandSeparateApiKeyRequired'],
		[
			'third-party endpoint',
			{},
			{ ...route, endpoint: 'https://example.invalid' },
			'MemoryCommandEndpointRequired',
		],
		['missing key', {}, { ...route, apiKey: '' }, 'MemoryCommandApiKeyRequired'],
		['missing model', {}, { ...route, model: '' }, 'MemoryCommandModelRequired'],
		[
			'unexpected routing field',
			{},
			{ ...route, proxy: 'example.invalid' },
			'MemoryCommandCredentialFormat',
		],
		['keyring unavailable', {}, null, 'MemoryCommandCredentialStore'],
		['keyring array', {}, [], 'MemoryCommandCredentialFormat'],
		['keyring string', {}, 'synthetic', 'MemoryCommandCredentialFormat'],
	] as const)('diagnoses %s without implicit routing', async (_label, env, entry, diagnostic) => {
		expect(await memoryDraftGenerator({ ...agent, customEnvVars: env }, {}, () => entry)).toEqual({
			diagnostic,
		});
	});
	it('binds the explicit route to the selected agent and keeps native launch routing separate', async () => {
		const read = vi.fn(() => route);
		expect(
			await memoryDraftGenerator(
				{
					...agent,
					customEnvVars: {
						CODEX_HOME: '/fixture/other',
						OPENAI_BASE_URL: 'https://example.invalid',
						OPENAI_API_KEY: 'sk-routed',
					},
				},
				{ model: 'other-model' },
				read
			)
		).toEqual(route);
		expect(read).toHaveBeenCalledExactlyOnceWith(agent.id, undefined);
	});
	it.each([
		{ sessionSshRemoteConfig: { enabled: true, remoteId: 'there' } },
		{ liftedTo: { peer: 'peer', at: 1, agentId: 'there' } },
		{ sshRemoteId: 'there' },
	])('refuses remote targets before accessing the credential entry: %j', async (fields) => {
		const read = vi.fn(() => route);
		expect(await memoryDraftGenerator({ ...agent, ...fields }, {}, read)).toEqual({
			diagnostic: 'MemoryCommandLocalOnly',
		});
		expect(read).not.toHaveBeenCalled();
	});
});

describe('bounded tool-free Responses transport', () => {
	async function configured() {
		const value = await memoryDraftGenerator(agent, undefined, () => route);
		if ('diagnostic' in value) throw new Error(value.diagnostic);
		return value;
	}
	it('changes the host route identity on model changes and on credential-only rotations', async () => {
		const original = await configured();
		const binding = memoryDraftRouteBinding(original);
		expect(memoryDraftRouteBinding({ ...original })).toBe(binding);
		expect(memoryDraftRouteBinding({ ...original, model: 'next-model' })).not.toBe(binding);
		expect(memoryDraftRouteBinding({ ...original, apiKey: 'sk-next-fixture' })).not.toBe(binding);
	});
	it('delivers one tool-free request with the dedicated credential through real HTTP to a loopback fixture', async () => {
		let captured: unknown;
		const server = createServer(async (req, res) => {
			let body = '';
			for await (const part of req) body += part;
			captured = { authorization: req.headers.authorization, body: JSON.parse(body) };
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify(output));
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const { port } = server.address() as { port: number };
		const nativeFetch = globalThis.fetch;
		const fetch = vi.fn((url: string, init: RequestInit) => {
			expect(url).toBe(endpoint);
			expect(init.redirect).toBe('error');
			return nativeFetch(`http://127.0.0.1:${port}/v1/responses`, init);
		});
		vi.stubGlobal('fetch', fetch);
		try {
			expect(await runMemoryDraftOpenAI(await configured(), input, signal())).toEqual({
				success: true,
				response: draft,
				sessionId: null,
			});
			expect(fetch).toHaveBeenCalledOnce();
			expect(captured).toEqual({
				authorization: 'Bearer sk-fixture',
				body: {
					input,
					model: 'fixture-model',
					store: false,
					tools: [],
					tool_choice: 'none',
					max_output_tokens: 4096,
				},
			});
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve()))
			);
		}
	});
	it('aborts a stalled loopback body using the caller signal after headers arrive', async () => {
		const server = createServer((_req, res) => {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.write('{');
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const { port } = server.address() as { port: number };
		const nativeFetch = globalThis.fetch;
		let headers!: () => void;
		const receivedHeaders = new Promise<void>((resolve) => {
			headers = resolve;
		});
		vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
			expect(url).toBe(endpoint);
			const response = await nativeFetch(`http://127.0.0.1:${port}/v1/responses`, init);
			headers();
			return response;
		});
		const controller = new AbortController();
		try {
			const pending = runMemoryDraftOpenAI(await configured(), input, controller.signal);
			await receivedHeaders;
			controller.abort();
			expect(await pending).toMatchObject({ error: 'MemoryCommandDeadline' });
		} finally {
			controller.abort();
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve()))
			);
		}
	});
	it('refuses oversized input before any transport', async () => {
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		expect(
			await runMemoryDraftOpenAI(
				await configured(),
				'x'.repeat(MEMORY_COMMAND_MAX_BYTES * 2 + 1),
				signal()
			)
		).toMatchObject({ error: 'MemoryCommandInputTooLarge' });
		expect(fetch).not.toHaveBeenCalled();
	});
	it('cancels while reading the body when the cumulative byte limit is reached', async () => {
		const cancel = vi.fn();
		const part = new Uint8Array(400 * 1024);
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(part);
								controller.enqueue(part);
							},
							cancel,
						})
					)
			)
		);
		expect(await runMemoryDraftOpenAI(await configured(), input, signal())).toMatchObject({
			error: 'MemoryCommandOutputTooLarge',
			response: null,
		});
		expect(cancel).toHaveBeenCalledOnce();
	});
	it.each([
		[401, 'MemoryCommandApiAuthorization'],
		[429, 'MemoryCommandApiLimit'],
		[400, 'MemoryCommandApiRejected'],
	] as const)('reports a redacted fixed diagnostic for HTTP %s', async (status, error) => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('synthetic unrelated text', { status }))
		);
		expect(await runMemoryDraftOpenAI(await configured(), input, signal())).toEqual({
			success: false,
			response: null,
			sessionId: null,
			error,
		});
	});
	it('rejects an unexpected tool output without releasing text', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json({ ...output, output: [...output.output, { type: 'function_call' }] })
			)
		);
		expect(await runMemoryDraftOpenAI(await configured(), input, signal())).toMatchObject({
			error: 'MemoryCommandApiOutput',
			response: null,
		});
	});

	it('reports a response-body read failure as a transport diagnostic', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.error(new Error('Synthetic stream failure'));
							},
						})
					)
			)
		);
		expect(await runMemoryDraftOpenAI(await configured(), input, signal())).toMatchObject({
			error: 'MemoryCommandApiTransport',
			response: null,
		});
	});
});

describe('host draft runner admission', () => {
	function compose(
		authorizeDraftStart: (binding?: string) => Promise<void | (() => void)>,
		readDraftRoute: (agentId: string, signal?: AbortSignal) => unknown = () => route
	) {
		const detectAgent = vi.fn(() => new Promise<never>(() => {}));
		const spawn = vi.fn();
		const runner = createPluginHeadlessAgentRunner({
			getAgent: () => agent,
			detectAgent,
			readDraftRoute,
			spawn,
			hasPluginTools: () => true,
			prepareSystemPrompt: vi.fn(),
			issueRunToken: vi.fn(),
			revokeRunToken: vi.fn(),
			cliScriptPath: () => '/fixture',
			audit: vi.fn(),
		});
		return {
			detectAgent,
			spawn,
			run: (signal?: AbortSignal) =>
				runner(agent.id, input, undefined, signal, 'auto', undefined, undefined, false, undefined, {
					mode: 'draft',
					authorizeDraftStart: async (binding) =>
						(await authorizeDraftStart(binding)) ?? (() => {}),
				}),
		};
	}
	it('bypasses even a permanently pending native detector and spawns no child', async () => {
		const fetch = vi.fn(async () => Response.json(output));
		vi.stubGlobal('fetch', fetch);
		const runner = compose(async () => {});
		expect(await runner.run()).toMatchObject({ success: true });
		expect(runner.detectAgent).not.toHaveBeenCalled();
		expect(runner.spawn).not.toHaveBeenCalled();
	});
	it('runs the synchronous host guard after awaiting route authorization and before transport', async () => {
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		const verify = vi.fn(() => {
			throw new Error('MemoryCommandPreflightDenied');
		});
		const runner = compose(async () => verify);
		expect(await runner.run()).toMatchObject({ error: 'MemoryCommandPreflightDenied' });
		expect(verify).toHaveBeenCalledOnce();
		expect(fetch).not.toHaveBeenCalled();
	});

	it('tracks ordinary key admission changes and rejects a remotely moved generator synchronously', () => {
		const initial = memoryDraftGeneratorIdentity(agent);
		expect(memoryDraftGeneratorIdentity({ ...agent })).toBe(initial);
		expect(
			memoryDraftGeneratorIdentity(agent, { customEnvVars: { CODEX_API_KEY: 'sk-fixture' } })
		).not.toBe(initial);
		expect(() =>
			memoryDraftGeneratorIdentity({
				...agent,
				sessionSshRemoteConfig: { enabled: true, remoteId: 'elsewhere' },
			})
		).toThrow('MemoryCommandLocalOnly');
	});
	it('releases a hanging source preflight on cancellation and never sends late', async () => {
		let finish!: () => void;
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		const runner = compose(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				})
		);
		const controller = new AbortController();
		const result = runner.run(controller.signal);
		await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
		controller.abort();
		expect(await result).toMatchObject({ success: false });
		finish();
		await Promise.resolve();
		expect(fetch).not.toHaveBeenCalled();
	});
	it('releases a hanging credential lookup and prevents late authorization or transport', async () => {
		let finish!: (value: typeof route) => void;
		const authorize = vi.fn();
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		const runner = compose(
			authorize,
			() =>
				new Promise<typeof route>((resolve) => {
					finish = resolve;
				})
		);
		const controller = new AbortController();
		const result = runner.run(controller.signal);
		await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
		controller.abort();
		expect(await result).toMatchObject({ error: 'MemoryCommandDeadline' });
		finish(route);
		await Promise.resolve();
		expect(authorize).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});
	it('asks the host to authorize the exact route that will receive the input', async () => {
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		const authorize = vi.fn(async () => {
			throw new Error('changed');
		});
		expect(await compose(authorize).run()).toMatchObject({ error: 'MemoryCommandPreflightDenied' });
		expect(authorize).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{64}$/));
		expect(fetch).not.toHaveBeenCalled();
	});
});
