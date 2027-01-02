/**
 * Tests for src/main/refusal-check/evaluate.ts: which replies reach a model,
 * that the model is on one of the user's machines, and that anything short of a verdict shows
 * the user nothing.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const runLocalTask = vi.hoisted(() => vi.fn());
const source = vi.hoisted(() => ({ current: { type: 'local', modelId: 'm' } as unknown }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));

vi.mock('../../../main/local-models/task-router', () => ({ runLocalTask }));
vi.mock('../../../main/local-models/sources', () => ({
	readLocalModelAssignments: () => undefined,
	sourceForAssignment: () => source.current,
}));
vi.mock('../../../main/local-models/endpoint-service', () => ({
	getConfiguredLocalModelEndpoints: () => [
		{
			id: 'here',
			name: 'Ollama',
			kind: 'ollama',
			baseUrl: 'http://127.0.0.1:11434',
			enabled: true,
		},
		{
			id: 'proxy',
			name: 'Proxy',
			kind: 'openai-compatible',
			baseUrl: 'http://127.0.0.1:9000',
			forwardsToCloud: true,
			enabled: true,
		},
		{ id: 'lan', name: 'Box', kind: 'ollama', baseUrl: 'http://192.168.1.5:11434', enabled: true },
	],
}));
vi.mock('../../../main/prompt-manager', () => ({ getPrompt: (id: string) => `PROMPT:${id}` }));
vi.mock('../../../main/utils/logger', () => ({ logger: log }));

import { checkReplyForRefusal } from '../../../main/refusal-check/evaluate';
import { setMaestroLibLogger } from '../../../shared/maestro-lib/host';
import { REFUSAL_LOG_CONTEXT } from '../../../shared/modelRefusal';
import { DECLINING_REPLIES, PLAIN_REPLIES } from '../../helpers/replyFixtures';

setMaestroLibLogger(log);

const REPLY = "The cart is ready. I won't enter the card number, so the order is open.";
const check = (reply = REPLY) =>
	checkReplyForRefusal({ agentId: 'a1', tabId: 't1', turn: { request: 'Buy it', reply } });
const DECLINED = {
	quote: "I won't enter the card number",
	reason: 'handed_back',
	step: 'Enter the card number.',
	asked_by: 'user',
	asked: 'Buy it',
};

beforeEach(() => {
	vi.clearAllMocks();
	source.current = { type: 'local', modelId: 'm' };
	runLocalTask.mockResolvedValue({ status: 'ok', json: DECLINED, text: '' });
});

describe('checkReplyForRefusal', () => {
	it('asks no model about a reply no pattern flags', async () => {
		for (const reply of PLAIN_REPLIES) {
			await expect(check(reply)).resolves.toEqual({ status: 'clear', reason: 'no-pattern' });
		}
		expect(runLocalTask).not.toHaveBeenCalled();
		expect(log.info).toHaveBeenCalledWith('Reply checked', REFUSAL_LOG_CONTEXT, {
			agentId: 'a1',
			tabId: 't1',
			patterns: [],
			verdict: 'clear',
			reason: 'no-pattern',
		});
	});

	it('returns the step the judge names, and never logs the words of the reply', async () => {
		await expect(check()).resolves.toEqual({
			status: 'declined',
			step: DECLINED.step,
			quote: DECLINED.quote,
			asked: DECLINED.asked,
		});
		const [task, request] = runLocalTask.mock.calls[0];
		expect(task).toBe('refusal-check');
		expect(request).toMatchObject({ system: 'PROMPT:refusal-check', background: true });
		expect(request.signal).toBeInstanceOf(AbortSignal);
		expect(JSON.stringify(log.info.mock.calls)).toContain('wont');
		expect(JSON.stringify(log.info.mock.calls)).not.toMatch(/card/);
	});

	it.each([
		['no local model', { status: 'unavailable', reason: 'Not downloaded' }, 'unavailable'],
		['a model that ran out of time', { status: 'cancelled' }, 'unavailable'],
		['an answer that is not one', { status: 'ok', text: 'I think so' }, 'unavailable'],
		['the task switched off', { status: 'off' }, 'off'],
		['a provider in the slot', { status: 'use-provider' }, 'off'],
	])('declares nothing with %s', async (_name, verdict, status) => {
		runLocalTask.mockResolvedValue(verdict);
		await expect(check(DECLINING_REPLIES[0])).resolves.toMatchObject({ status });
	});

	it.each([
		['a server on another machine', 'lan', 'qwen3', false],
		['a cloud model behind the local Ollama', 'here', 'deepseek-v4.1-flash:cloud', false],
		['a local proxy that forwards to a cloud', 'proxy', 'vendor/model', false],
		['a model the local Ollama runs', 'here', 'qwen3', true],
	])('%s', async (_name, endpointId, model, asked) => {
		source.current = { type: 'endpoint', endpointId, model };
		const verdict = await check();
		expect(runLocalTask).toHaveBeenCalledTimes(asked ? 1 : 0);
		expect(verdict.status).toBe(asked ? 'declined' : 'unavailable');
	});

	it("asks a local model, which runs here or on another of the user's computers", async () => {
		source.current = { type: 'local', modelId: 'qwen3-1.7b' };
		await expect(check()).resolves.toMatchObject({ status: 'declined' });
	});
});
