import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
	assertLoopbackInferenceEndpoint,
	createCrewSynthesizer,
	DEFAULT_CREW_LOCAL_INFERENCE_CONFIG,
	DEFAULT_CREW_SETTINGS,
	invokeLoopbackLocalInference,
	probeLoopbackLocalInference,
	stripThinkingBlocks,
	type LocalInferenceFetch,
} from '../../../main/crew';
import type { CrewSettings } from '../../../shared/crew/types';

function makeMockFetch(
	handler: (url: string, init?: RequestInit) => { ok: boolean; status?: number; body: unknown }
): LocalInferenceFetch {
	return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === 'string' ? input : input.toString();
		const res = handler(url, init);
		const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
		return {
			ok: res.ok,
			status: res.status ?? (res.ok ? 200 : 500),
			text: async () => text,
		} as unknown as Response;
	}) as unknown as LocalInferenceFetch;
}

describe('Crew loopback local inference & zero-tool synthesizer', () => {
	it('strictly enforces loopback-only URLs and rejects SSRF / non-loopback / credentialed endpoints', () => {
		expect(assertLoopbackInferenceEndpoint('http://127.0.0.1:11434/')).toBe(
			'http://127.0.0.1:11434'
		);
		expect(assertLoopbackInferenceEndpoint('http://localhost:1234')).toBe('http://localhost:1234');
		expect(assertLoopbackInferenceEndpoint('http://[::1]:8080/')).toBe('http://[::1]:8080');

		expect(() => assertLoopbackInferenceEndpoint('https://api.openai.com')).toThrow(/loopback/i);
		expect(() => assertLoopbackInferenceEndpoint('http://192.168.1.50:11434')).toThrow(/loopback/i);
		expect(() => assertLoopbackInferenceEndpoint('http://169.254.169.254/latest')).toThrow(
			/loopback/i
		);
		expect(() => assertLoopbackInferenceEndpoint('http://user:pass@127.0.0.1:11434')).toThrow(
			/credentials/i
		);
		expect(() => assertLoopbackInferenceEndpoint('file:///etc/passwd')).toThrow(/http/i);
		expect(() => assertLoopbackInferenceEndpoint('http://127.0.0.1:11434/?foo=bar')).toThrow(
			/query/i
		);
	});

	it('strips <think>...</think> blocks cleanly in linear time (including 17+ blocks)', () => {
		expect(stripThinkingBlocks('<think>internal chain of thought</think>\nConcise summary.')).toBe(
			'Concise summary.'
		);
		expect(stripThinkingBlocks('Summary before <think>unclosed reasoning')).toBe('Summary before');
		expect(stripThinkingBlocks(`${'<think>x</think>'.repeat(17)}Answer`)).toBe('Answer');
		expect(stripThinkingBlocks(`${'<think>x</think>'.repeat(25)}Keep<think>dangling`)).toBe('Keep');
		// Turkish dotted capital I ('İ') expands to 2 UTF-16 code units under .toLowerCase();
		// direct ASCII case-insensitive scanning must preserve exact offsets.
		expect(stripThinkingBlocks('İ<think>x</think>Answer')).toBe('İAnswer');
		expect(stripThinkingBlocks('İ<THINK>reasoning</ThInK>Answer')).toBe('İAnswer');
	});

	it('passes redirect: error and enforces streaming byte cap before buffering oversized responses', async () => {
		let capturedRedirect: RequestRedirect | undefined;
		let cancelled = false;
		let chunksEmitted = 0;

		const streamingFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			capturedRedirect = init?.redirect;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					chunksEmitted += 1;
					controller.enqueue(new Uint8Array(64 * 1024).fill(65));
				},
				cancel() {
					cancelled = true;
				},
			});
			return {
				ok: true,
				status: 200,
				body: stream,
				text: async () => {
					throw new Error('response.text() must not be called when response.body is available');
				},
			} as unknown as Response;
		}) as unknown as LocalInferenceFetch;

		await expect(
			invokeLoopbackLocalInference(
				{
					enabled: true,
					protocol: 'ollama',
					endpoint: 'http://127.0.0.1:11434',
					model: 'qwen3.8:latest',
				},
				'hello',
				5_000,
				streamingFetch
			)
		).rejects.toThrow(/exceeded maximum size/i);

		expect(capturedRedirect).toBe('error');
		expect(cancelled).toBe(true);
		expect(chunksEmitted).toBeLessThanOrEqual(4);
	});

	it('probes Ollama and OpenAI-compatible loopback servers and detects models', async () => {
		const ollamaFetch = makeMockFetch((url) => {
			if (url === 'http://127.0.0.1:11434/api/tags') {
				return {
					ok: true,
					body: { models: [{ name: 'qwen3.8:latest' }, { name: 'inkling-2-mini:latest' }] },
				};
			}
			return { ok: false, status: 404, body: {} };
		});

		const ollamaRes = await probeLoopbackLocalInference({
			endpoint: 'http://127.0.0.1:11434',
			protocol: 'ollama',
			model: 'qwen3.8:latest',
			fetchImpl: ollamaFetch,
		});
		expect(ollamaRes.reachable).toBe(true);
		expect(ollamaRes.protocol).toBe('ollama');
		expect(ollamaRes.models).toEqual(['qwen3.8:latest', 'inkling-2-mini:latest']);
		expect(ollamaRes.selectedModelAvailable).toBe(true);

		const openAiFetch = makeMockFetch((url) => {
			if (url === 'http://127.0.0.1:1234/v1/models') {
				return { ok: true, body: { data: [{ id: 'llama-3.2-3b-instruct' }] } };
			}
			return { ok: false, status: 404, body: {} };
		});

		const openAiRes = await probeLoopbackLocalInference({
			endpoint: 'http://127.0.0.1:1234',
			protocol: 'openai_compatible',
			fetchImpl: openAiFetch,
		});
		expect(openAiRes.reachable).toBe(true);
		expect(openAiRes.protocol).toBe('openai_compatible');
		expect(openAiRes.models).toEqual(['llama-3.2-3b-instruct']);
		expect(openAiRes.selectedModelAvailable).toBe(true);

		// Non-loopback endpoint rejected cleanly without network call
		const blocked = await probeLoopbackLocalInference({
			endpoint: 'https://evil.example.com',
			fetchImpl: ollamaFetch,
		});
		expect(blocked.reachable).toBe(false);
		expect(blocked.error).toMatch(/loopback/i);
	});

	it('invokes zero-tool Ollama and OpenAI-compatible completions without sending tool schemas', async () => {
		let capturedBody: Record<string, unknown> | null = null;
		const ollamaFetch = makeMockFetch((url, init) => {
			if (url.endsWith('/api/tags')) {
				return { ok: true, body: { models: [{ name: 'qwen3.8:latest' }] } };
			}
			if (url.endsWith('/api/chat')) {
				capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
				return {
					ok: true,
					body: { message: { content: '<think>reasoning</think>Shipped 4 verified slices.' } },
				};
			}
			return { ok: false, status: 404, body: {} };
		});

		const ollamaOut = await invokeLoopbackLocalInference(
			{ ...DEFAULT_CREW_LOCAL_INFERENCE_CONFIG, enabled: true, model: '' },
			'Polish summary',
			5_000,
			ollamaFetch
		);
		expect(ollamaOut).toEqual({
			text: 'Shipped 4 verified slices.',
			modelId: 'local:qwen3.8:latest',
		});
		expect(capturedBody).not.toBeNull();
		expect(capturedBody?.tools).toBeUndefined();
		expect(capturedBody?.stream).toBe(false);

		let openAiBody: Record<string, unknown> | null = null;
		const openAiFetch = makeMockFetch((url, init) => {
			if (url.endsWith('/v1/chat/completions')) {
				openAiBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
				return {
					ok: true,
					body: { choices: [{ message: { content: 'Zero-tool local polish complete.' } }] },
				};
			}
			return { ok: false, status: 404, body: {} };
		});

		const openAiOut = await invokeLoopbackLocalInference(
			{
				enabled: true,
				protocol: 'openai_compatible',
				endpoint: 'http://127.0.0.1:1234',
				model: 'llama-3.2',
			},
			'Polish summary',
			5_000,
			openAiFetch
		);
		expect(openAiOut).toEqual({
			text: 'Zero-tool local polish complete.',
			modelId: 'local:llama-3.2',
		});
		expect(openAiBody?.tools).toBeUndefined();
	});

	it('routes createCrewSynthesizer through loopback local inference when enabled and zero-tool CLI when disabled', async () => {
		const settings: CrewSettings = {
			...DEFAULT_CREW_SETTINGS,
			spotlightAiPolishEnabled: true,
			localInference: {
				enabled: true,
				protocol: 'ollama',
				endpoint: 'http://127.0.0.1:11434',
				model: 'qwen3.8:latest',
			},
		};
		const mockFetch = makeMockFetch(() => ({
			ok: true,
			body: { message: { content: 'Local polished copy.' } },
		}));

		const { synthesizer, standupAiPolishDeps } = createCrewSynthesizer({
			getSettings: () => settings,
			getProcessManager: () => null,
			getAgentDetector: () =>
				({
					getCachedAvailableAgentIds: () => ['grok', 'claude-code'],
				}) as never,
			fetchImpl: mockFetch,
		});

		// Enabled: resolves local zero-tool agent and calls loopback HTTP
		const localAgent = synthesizer.resolveAgent();
		expect(localAgent?.id).toBe('local:qwen3.8:latest');
		expect(localAgent?.noToolsArgs?.length).toBeGreaterThan(0);

		const text = await synthesizer.groom({
			projectRoot: '/tmp',
			agentType: localAgent!.id,
			prompt: 'hello',
			disableTools: true,
			requireDisabledTools: true,
			timeoutMs: 5_000,
		});
		expect(text).toBe('Local polished copy.');

		const standupRes = await standupAiPolishDeps.groomContextFn!(
			{
				projectRoot: '/tmp',
				agentType: 'auto',
				prompt: 'standup',
				disableTools: true,
				requireDisabledTools: true,
			},
			null as never,
			null as never
		);
		expect(standupRes.response).toBe('Local polished copy.');

		// Disabled: falls back to first CLI provider with verified noToolsArgs (skips grok, picks claude-code)
		settings.localInference.enabled = false;
		settings.spotlightProvider = 'auto';
		const cliAgent = synthesizer.resolveAgent();
		expect(cliAgent?.id).toBe('claude-code');
		expect(cliAgent?.noToolsArgs).toEqual(['--tools', '']);
	});

	it('is 100% Electron-free and dash-clean', () => {
		const src = fs.readFileSync(path.resolve('src/main/crew/local-inference.ts'), 'utf8');
		expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
		expect(src).not.toMatch(/[\u2013\u2014]/);
	});

	it('does not hang on oversized stream when reader.cancel() never resolves (CodeRabbit I25) and shares one deadline across probe + completion (CodeRabbit I26)', async () => {
		// CodeRabbit I25: hung reader.cancel() must not block rejection on oversized response
		let cancelRequested = false;
		const hungCancelFetch = vi.fn(async () => {
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(new Uint8Array(64 * 1024).fill(66));
				},
				cancel() {
					cancelRequested = true;
					return new Promise<void>(() => {
						// Intentionally never resolves
					});
				},
			});
			return { ok: true, status: 200, body: stream } as unknown as Response;
		}) as unknown as LocalInferenceFetch;

		const startedAt = Date.now();
		await expect(
			invokeLoopbackLocalInference(
				{
					enabled: true,
					protocol: 'ollama',
					endpoint: 'http://127.0.0.1:11434',
					model: 'qwen3.8:latest',
				},
				'hi',
				5_000,
				hungCancelFetch
			)
		).rejects.toThrow(/exceeded maximum size/i);
		expect(cancelRequested).toBe(true);
		expect(Date.now() - startedAt).toBeLessThan(1_000);

		// CodeRabbit I26: shared deadline across probe and completion
		const slowProbeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input.toString();
			if (url.endsWith('/api/tags')) {
				await new Promise((r) => setTimeout(r, 80));
				return {
					ok: true,
					status: 200,
					text: async () => JSON.stringify({ models: [{ name: 'qwen3.8:latest' }] }),
				} as unknown as Response;
			}
			// Completion waits for abort signal if remaining budget is tiny
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
			});
		}) as unknown as LocalInferenceFetch;

		const sharedStart = Date.now();
		await expect(
			invokeLoopbackLocalInference(
				{
					enabled: true,
					protocol: 'ollama',
					endpoint: 'http://127.0.0.1:11434',
					model: '',
				},
				'hi',
				120,
				slowProbeFetch
			)
		).rejects.toThrow(/timed out/i);
		// Must fail near the shared 120ms budget, NOT 120ms probe + another 120ms completion
		expect(Date.now() - sharedStart).toBeLessThan(210);
	});
});
