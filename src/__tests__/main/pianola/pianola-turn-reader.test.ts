import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { testTurnReader } from '../../../main/pianola/pianola-turn-reader';

describe('testTurnReader', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('reports failure immediately when no reader is available', async () => {
		const res = await testTurnReader({
			choice: () => null,
			discover: async () => [],
			environment: () => ({}),
		});
		expect(res.ok).toBe(false);
		expect(res.readerName).toBeNull();
		expect(res.error).toMatch(/cannot read turns/i);
	});

	it('returns ok with latency when a local endpoint answers with valid turn-reading JSON', async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({
				choices: [
					{
						message: {
							content: JSON.stringify({
								question: '',
								open: '',
								limits: '',
								harm: '',
								repairable: false,
								parts: [],
								repeats: false,
								outcome: 'done',
								reason: 'Reader check passed.',
								kind: 'answer',
								needs: '',
								message: '',
								decided: '',
							}),
						},
					},
				],
			}),
		});
		vi.stubGlobal('fetch', fetchMock);

		const res = await testTurnReader({
			choice: () => ({
				mode: 'local',
				model: 'qwen3:8b',
				endpoint: 'http://127.0.0.1:1234/v1',
			}),
			discover: async () => [],
			environment: () => ({}),
		});
		expect(res.ok).toBe(true);
		expect(res.readerName).toBe('qwen3:8b on this device (127.0.0.1:1234)');
		expect(res.latencyMs).toBeGreaterThanOrEqual(0);
	});

	it('reports failure when the reader returns unparseable output', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({ choices: [{ message: { content: 'not json at all' } }] }),
			})
		);

		const res = await testTurnReader({
			choice: () => ({
				mode: 'local',
				model: 'qwen3:8b',
				endpoint: 'http://127.0.0.1:1234/v1',
			}),
			discover: async () => [],
			environment: () => ({}),
		});
		expect(res.ok).toBe(false);
		expect(res.error).toMatch(/valid turn-reading JSON/i);
	});
});
