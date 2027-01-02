/**
 * Tests for src/main/auto-drive/evaluate.ts: which model decides, and that
 * anything short of a clear decision never sends.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const runLocalTask = vi.hoisted(() => vi.fn());
const groomContext = vi.hoisted(() => vi.fn());
const filters = vi.hoisted(() => ({ compiled: vi.fn(), write: vi.fn() }));

vi.mock('../../../main/local-models/task-router', () => ({ runLocalTask }));
vi.mock('../../../main/utils/context-groomer', () => ({ groomContext }));
vi.mock('../../../main/auto-drive/filter-store', () => ({ getAutoDriveFilters: () => filters }));
vi.mock('../../../main/prompt-manager', () => ({ getPrompt: (id: string) => `PROMPT:${id}` }));
vi.mock('../../../main/stores/getters', () => ({
	getSettingsStore: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
}));
vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { evaluateAutoDrive, type AutoDriveRequest } from '../../../main/auto-drive/evaluate';
import type { ProviderAnswerDependencies } from '../../../main/local-models/provider-answer';

const REQUEST: AutoDriveRequest = {
	agentId: 'agent-1',
	settings: { enabled: true, instructions: 'Say yes' },
	turn: { request: 'Fix it', reply: 'Shall I proceed?' },
	launch: { agentType: 'claude-code', cwd: '/work' },
};

function deps(available = true): ProviderAnswerDependencies {
	const store = { get: (_key: string, fallback?: unknown) => fallback };
	return {
		getProcessManager: () => ({}),
		getAgentDetector: () => ({ getAgent: async () => ({ available }) }),
		agentConfigsStore: store,
		settingsStore: store,
	} as unknown as ProviderAnswerDependencies;
}

beforeEach(() => {
	runLocalTask.mockReset();
	groomContext.mockReset();
	filters.compiled.mockReset().mockResolvedValue(null);
	filters.write.mockReset().mockResolvedValue(undefined);
});

describe('evaluateAutoDrive', () => {
	it('follows the task until the agent names a model of its own', async () => {
		runLocalTask.mockResolvedValue({
			status: 'ok',
			json: { reason: 'Cheap', send: true, message: 'Go ahead.' },
		});
		await expect(evaluateAutoDrive(REQUEST, deps())).resolves.toEqual({
			action: 'send',
			message: 'Go ahead.',
			reason: 'Cheap',
		});
		expect(runLocalTask.mock.calls[0][0]).toBe('auto-drive');
		expect(runLocalTask.mock.calls[0][1]).not.toHaveProperty('assignment');

		await evaluateAutoDrive(
			{
				...REQUEST,
				settings: { enabled: true, instructions: 'Say yes', model: 'endpoint:ep-1:llama3.2' },
			},
			deps()
		);
		expect(runLocalTask.mock.calls[1][1].assignment).toEqual({
			type: 'endpoint',
			endpointId: 'ep-1',
			model: 'llama3.2',
		});
		expect(groomContext).not.toHaveBeenCalled();
	});

	it("sorts by the filter written for the agent's instructions, and asks for a missing one", async () => {
		runLocalTask.mockResolvedValue({ status: 'ok', json: { reason: 'No', send: false } });
		const settings = { enabled: true, instructions: 'When you open a pull request, say so.' };
		const finished = { ...REQUEST, settings, turn: { reply: 'Done. The button is blue.' } };

		// None yet: the instructions may act on finished work, so the model reads it.
		await evaluateAutoDrive(finished, deps());
		expect(runLocalTask).toHaveBeenCalledTimes(1);
		expect(filters.write.mock.calls[0][0]).toMatchObject({
			agentId: 'agent-1',
			instructions: settings.instructions,
		});

		filters.compiled.mockResolvedValue({
			patterns: [{ id: 'pr', when: 'always', pattern: /\bPR\b/i }],
		});
		await expect(evaluateAutoDrive(finished, deps())).resolves.toMatchObject({ action: 'stop' });
		expect(runLocalTask).toHaveBeenCalledTimes(1);
		await evaluateAutoDrive({ ...finished, turn: { reply: 'Done. Opened PR #4.' } }, deps());
		expect(runLocalTask).toHaveBeenCalledTimes(2);
		expect(filters.write).toHaveBeenCalledTimes(1);
	});

	it('asks no model about a reply that asks for nothing', async () => {
		const turn = { request: 'Fix it', reply: 'Fixed, and the tests pass.' };
		await expect(evaluateAutoDrive({ ...REQUEST, turn }, deps())).resolves.toEqual({
			action: 'stop',
			reason: expect.stringMatching(/asks for nothing/),
			filtered: true,
		});
		expect(runLocalTask).not.toHaveBeenCalled();

		// Unless the agent is told what to do with finished work.
		runLocalTask.mockResolvedValue({ status: 'off' });
		const settings = { enabled: true, instructions: 'When the work is done, commit it.' };
		await evaluateAutoDrive({ ...REQUEST, settings, turn }, deps());
		expect(runLocalTask).toHaveBeenCalledTimes(1);
	});

	it('asks the provider for one cheap answer with no tools when the slot is a provider', async () => {
		runLocalTask.mockResolvedValue({ status: 'use-provider' });
		groomContext.mockResolvedValue({
			response: '```json\n{"reason":"Asks about scope","send":false,"message":""}\n```',
		});
		await expect(evaluateAutoDrive(REQUEST, deps())).resolves.toEqual({
			action: 'stop',
			reason: 'Asks about scope',
		});
		expect(groomContext.mock.calls[0][0]).toMatchObject({
			agentType: 'claude-code',
			projectRoot: '/work',
			readOnlyMode: true,
			disableTools: true,
		});
	});

	it.each([
		['an answer that is not a decision', { status: 'ok', text: 'Sure, go ahead!' }],
		['a model that is down', { status: 'unavailable', code: 'network', reason: 'Not running.' }],
		['a model that took too long', { status: 'cancelled' }],
	])('leaves the turn to the user on %s', async (_name, verdict) => {
		runLocalTask.mockResolvedValue(verdict);
		await expect(evaluateAutoDrive(REQUEST, deps())).resolves.toMatchObject({
			action: 'unavailable',
		});
		// Nothing falls back to a provider the user did not choose.
		expect(groomContext).not.toHaveBeenCalled();
	});

	it('reports a provider that fails or is not installed', async () => {
		runLocalTask.mockResolvedValue({ status: 'use-provider' });
		groomContext.mockRejectedValue(new Error('Out of quota'));
		await expect(evaluateAutoDrive(REQUEST, deps())).resolves.toEqual({
			action: 'unavailable',
			reason: 'Out of quota',
		});
		await expect(evaluateAutoDrive(REQUEST, deps(false))).resolves.toMatchObject({
			action: 'unavailable',
			reason: expect.stringContaining('not available'),
		});
	});

	it('is off when the chosen model is Off', async () => {
		runLocalTask.mockResolvedValue({ status: 'off' });
		await expect(evaluateAutoDrive(REQUEST, deps())).resolves.toEqual({ action: 'off' });
	});
});
