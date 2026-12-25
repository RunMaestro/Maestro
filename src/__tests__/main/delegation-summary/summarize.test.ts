/**
 * Tests for src/main/delegation-summary/summarize.ts: which model writes, and
 * that one that cannot is reported, never replaced.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const runLocalTask = vi.hoisted(() => vi.fn());
const answerOnProvider = vi.hoisted(() => vi.fn());

vi.mock('../../../main/local-models/task-router', () => ({ runLocalTask }));
vi.mock('../../../main/local-models/provider-answer', () => ({ answerOnProvider }));
vi.mock('../../../main/prompt-manager', () => ({ getPrompt: (id: string) => `PROMPT:${id}` }));

import { summarizeDelegations } from '../../../main/delegation-summary/summarize';
import type { ProviderAnswerDependencies } from '../../../main/local-models/provider-answer';

const REQUEST = {
	agentId: 'agent-1',
	input: {
		requests: ['Fix it'],
		agents: [{ name: 'Backend', handoffs: [{ task: 'Fix', report: 'Fixed.' }] }],
	},
	launch: { agentType: 'claude-code', cwd: '/work' },
};
const REPLY = { agents: { A1: 'Fixed it.' }, summary: 'It works.', open: [] };
const PROSE = { status: 'ok', summary: 'It works.', outcomes: ['Fixed it.'], open: [] };
const run = () => summarizeDelegations(REQUEST, {} as ProviderAnswerDependencies);

beforeEach(() => {
	runLocalTask.mockReset();
	answerOnProvider.mockReset();
});

describe('summarizeDelegations', () => {
	it('writes with the delegation-summary task', async () => {
		runLocalTask.mockResolvedValue({ status: 'ok', json: REPLY });
		await expect(run()).resolves.toEqual(PROSE);
		expect(runLocalTask.mock.calls[0][0]).toBe('delegation-summary');
		expect(answerOnProvider).not.toHaveBeenCalled();
	});

	it('asks the provider when the slot is one, and passes on why it cannot', async () => {
		runLocalTask.mockResolvedValue({ status: 'use-provider' });
		answerOnProvider.mockResolvedValueOnce({
			ok: true,
			response: `\`\`\`json\n${JSON.stringify(REPLY)}\n\`\`\``,
		});
		await expect(run()).resolves.toEqual(PROSE);
		answerOnProvider.mockResolvedValueOnce({ ok: false, reason: 'Out of quota' });
		await expect(run()).resolves.toEqual({ status: 'unavailable', reason: 'Out of quota' });
	});

	it.each([
		['prose instead of JSON', { status: 'ok', text: 'All good!' }],
		['a model that is down', { status: 'unavailable', code: 'network', reason: 'Not running.' }],
		['a model that took too long', { status: 'cancelled' }],
	])('reports %s and falls back to nothing', async (_name, verdict) => {
		runLocalTask.mockResolvedValue(verdict);
		await expect(run()).resolves.toMatchObject({ status: 'unavailable' });
		expect(answerOnProvider).not.toHaveBeenCalled();
	});

	it('is off when the task is Off', async () => {
		runLocalTask.mockResolvedValue({ status: 'off' });
		await expect(run()).resolves.toEqual({ status: 'off' });
	});
});
