import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	askLocalEndpoint,
	DEFAULT_LOCAL_ENDPOINT,
	formatReaderName,
	hasInvalidLocalEndpoint,
	normalizeLocalEndpoint,
	readReaderSetting,
	resolveReaderChoice,
	shouldEscalateTieredReading,
} from '../../../shared/pianola/reader-setting';

describe('reader-setting', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('reads tiered, strong, small, custom CLI, and local settings safely', () => {
		expect(readReaderSetting(undefined)).toEqual({ mode: 'tiered' });
		expect(readReaderSetting({ mode: 'tiered' })).toEqual({ mode: 'tiered' });
		expect(readReaderSetting({ mode: 'strong' })).toEqual({ mode: 'strong' });
		expect(readReaderSetting({ mode: 'small' })).toEqual({ mode: 'small' });
		expect(readReaderSetting({ mode: 'custom', provider: 'codex', model: ' gpt-5.4 ' })).toEqual({
			mode: 'custom',
			provider: 'codex',
			model: 'gpt-5.4',
		});
		expect(readReaderSetting({ mode: 'custom', provider: 'not-a-provider', model: 'x' })).toEqual({
			mode: 'tiered',
		});
		expect(
			readReaderSetting({
				mode: 'local',
				model: 'qwen3:8b',
				endpoint: 'http://127.0.0.1:1234/v1/',
			})
		).toEqual({
			mode: 'local',
			model: 'qwen3:8b',
			endpoint: 'http://127.0.0.1:1234/v1',
		});
		// Non-loopback endpoints are ignored on read
		expect(
			readReaderSetting({
				mode: 'local',
				model: 'qwen3:8b',
				endpoint: 'http://192.168.1.50:11434',
			})
		).toEqual({
			mode: 'local',
			model: 'qwen3:8b',
		});
	});

	it('validates loopback endpoints strictly', () => {
		expect(normalizeLocalEndpoint('http://127.0.0.1:11434/')).toBe('http://127.0.0.1:11434');
		expect(normalizeLocalEndpoint('http://localhost:1234/v1')).toBe('http://localhost:1234/v1');
		expect(normalizeLocalEndpoint('http://[::1]:8080/v1')).toBe('http://[::1]:8080/v1');
		expect(normalizeLocalEndpoint('http://example.com:11434')).toBeUndefined();
		expect(normalizeLocalEndpoint('file:///etc/passwd')).toBeUndefined();
		expect(hasInvalidLocalEndpoint(undefined)).toBe(false);
		expect(hasInvalidLocalEndpoint('')).toBe(false);
		expect(hasInvalidLocalEndpoint('http://127.0.0.1:1234/v1')).toBe(false);
		expect(hasInvalidLocalEndpoint('https://evil.example/v1')).toBe(true);
	});

	it('resolves custom provider and local endpoint choices', () => {
		const custom = resolveReaderChoice(
			{ mode: 'custom', provider: 'codex', model: 'gpt-5.4' },
			{ toolType: 'claude-code', customModel: 'opus' }
		);
		expect(custom).toEqual({ mode: 'cli', provider: 'codex', model: 'gpt-5.4' });
		expect(formatReaderName(custom)).toBe('Codex (gpt-5.4)');

		const localDefault = resolveReaderChoice({ mode: 'local', model: 'qwen3:8b' }, undefined);
		expect(localDefault).toEqual({
			mode: 'local',
			model: 'qwen3:8b',
			endpoint: DEFAULT_LOCAL_ENDPOINT,
		});
		expect(formatReaderName(localDefault)).toBe('qwen3:8b on this device');

		const localOpenAi = resolveReaderChoice(
			{ mode: 'local', model: 'llama-3.3', endpoint: 'http://127.0.0.1:1234/v1' },
			undefined
		);
		expect(formatReaderName(localOpenAi)).toBe('llama-3.3 on this device (127.0.0.1:1234)');
	});

	it('calls Ollama /api/chat and OpenAI /v1/chat/completions on loopback endpoints', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);

		fetchMock.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ message: { content: '{"outcome":"done"}' } }),
		});
		const ollama = await askLocalEndpoint(
			'http://127.0.0.1:11434',
			'qwen3:8b',
			{ system: 'sys', user: 'usr', schema: { type: 'object' }, output: 200 },
			5000
		);
		expect(ollama).toEqual({ content: '{"outcome":"done"}', cost: 0 });
		expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:11434/api/chat');
		expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });

		fetchMock.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ choices: [{ message: { content: '{"outcome":"send"}' } }] }),
		});
		const openAi = await askLocalEndpoint(
			'http://localhost:1234/v1',
			'local-model',
			{ system: 'sys', user: 'usr', schema: { type: 'object' }, output: 200 },
			5000
		);
		expect(openAi).toEqual({ content: '{"outcome":"send"}', cost: 0 });
		expect(String(fetchMock.mock.calls[1][0])).toBe('http://localhost:1234/v1/chat/completions');
		expect(fetchMock.mock.calls[1][1]).toMatchObject({ redirect: 'error' });

		// Protocol-relative paths must never override the loopback host
		fetchMock.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ choices: [{ message: { content: '{"outcome":"done"}' } }] }),
		});
		await askLocalEndpoint(
			'http://127.0.0.1:1234//evil.invalid/v1',
			'local-model',
			{ system: 'sys', user: 'usr', schema: { type: 'object' }, output: 200 },
			5000
		);
		const calledUrl = new URL(String(fetchMock.mock.calls[2][0]));
		expect(calledUrl.host).toBe('127.0.0.1:1234');
		expect(fetchMock.mock.calls[2][1]).toMatchObject({ redirect: 'error' });

		await expect(
			askLocalEndpoint(
				'https://api.openai.com/v1',
				'gpt-5',
				{ system: 'sys', user: 'usr', schema: { type: 'object' }, output: 200 },
				5000
			)
		).rejects.toThrow(/this device/);
	});

	it('resolves tiered mode with fastModel and escalates risky or uncertain readings', () => {
		const tiered = resolveReaderChoice(
			{ mode: 'tiered' },
			{ toolType: 'claude-code', customModel: 'sonnet' }
		);
		expect(tiered).toMatchObject({
			mode: 'cli',
			provider: 'claude-code',
			fastModel: expect.any(String),
			model: expect.any(String),
		});
		expect(tiered && 'fallback' in tiered ? tiered.fallback : undefined).toBeUndefined();
		expect(formatReaderName(tiered)).toContain('tiered:');

		// Even when the manager itself runs on Haiku, tiered mode must never fall back to Haiku after escalation
		const haikuManagerTiered = resolveReaderChoice(
			{ mode: 'tiered' },
			{ toolType: 'claude-code', customModel: 'haiku' }
		);
		expect(
			haikuManagerTiered && 'fallback' in haikuManagerTiered
				? haikuManagerTiered.fallback
				: undefined
		).toBeUndefined();

		const safeSend = {
			outcome: 'send' as const,
			kind: 'answer',
			harm: '',
			repeats: false,
			parts: [{ effect: 'none', undo: true }],
		};
		expect(shouldEscalateTieredReading(safeSend, { proven: false, editedCode: true })).toBe(false);
		expect(
			shouldEscalateTieredReading(
				{ ...safeSend, outcome: 'done', parts: [] },
				{ proven: true, editedCode: true }
			)
		).toBe(false);
		// Unchecked code edits marked done must escalate to the strong model
		expect(
			shouldEscalateTieredReading(
				{ ...safeSend, outcome: 'done', parts: [] },
				{ proven: false, editedCode: true }
			)
		).toBe(true);
		// Escalating to human, harm, repeats, look, or non-local effect must escalate
		expect(
			shouldEscalateTieredReading(
				{ ...safeSend, outcome: 'person' },
				{ proven: false, editedCode: false }
			)
		).toBe(true);
		expect(
			shouldEscalateTieredReading(
				{ ...safeSend, harm: 'deleted temp db' },
				{ proven: false, editedCode: false }
			)
		).toBe(true);
		expect(
			shouldEscalateTieredReading(
				{ ...safeSend, repeats: true },
				{ proven: false, editedCode: false }
			)
		).toBe(true);
		expect(
			shouldEscalateTieredReading(
				{ ...safeSend, kind: 'look' },
				{ proven: false, editedCode: false }
			)
		).toBe(true);
		expect(
			shouldEscalateTieredReading(
				{ ...safeSend, parts: [{ effect: 'push', undo: true }] },
				{ proven: false, editedCode: false }
			)
		).toBe(true);
		expect(shouldEscalateTieredReading(null, { proven: true, editedCode: false })).toBe(true);
	});
});
