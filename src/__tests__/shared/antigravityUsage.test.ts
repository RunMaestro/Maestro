/**
 * Tests for src/shared/antigravityUsage.ts, against the shape `agy usage --json`
 * printed on agy 1.6.4.
 */

import { describe, it, expect } from 'vitest';
import { parseAntigravityUsage } from '../../shared/antigravityUsage';

function usageResult(groups: unknown): Record<string, unknown> {
	return { status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups } } };
}

describe('parseAntigravityUsage', () => {
	it('turns what is left into what is used, short window first', () => {
		const result = usageResult([
			{
				name: 'Gemini Models',
				buckets: [
					{
						id: 'gemini-weekly',
						window: 'weekly',
						remaining_fraction: 0.7390719652175903,
						reset_time: '2026-12-31T04:44:26Z',
					},
					{ id: 'gemini-5h', window: '5h', remaining_fraction: 1 },
				],
			},
			{
				name: 'Claude and GPT models',
				buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0 }],
			},
		]);

		expect(parseAntigravityUsage(result)).toEqual([
			{ id: 'gemini-5h', label: 'Gemini (5h)', percent: 0 },
			{
				id: 'gemini-weekly',
				label: 'Gemini (weekly)',
				percent: 26.1,
				resetsAt: '2026-12-31T04:44:26Z',
			},
			{ id: '3p-5h', label: 'Claude and GPT (5h)', percent: 100 },
		]);
	});

	it('skips a bucket with no fraction instead of calling it full or empty', () => {
		const result = usageResult([
			{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly' }] },
		]);
		expect(parseAntigravityUsage(result)).toEqual([]);
	});

	it('reads a plan with only informational groups as no windows', () => {
		expect(parseAntigravityUsage(usageResult([{ name: 'Shared pool' }]))).toEqual([]);
	});

	it('returns null for output that is not a usage answer', () => {
		expect(parseAntigravityUsage(null)).toBeNull();
		expect(parseAntigravityUsage({ status: 'ERROR' })).toBeNull();
		// An older agy takes `usage` for a prompt and answers with a model turn.
		expect(parseAntigravityUsage({ status: 'SUCCESS', response: 'Usage of what?' })).toBeNull();
	});
});
