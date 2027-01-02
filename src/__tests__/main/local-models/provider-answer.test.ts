/**
 * Tests for src/main/local-models/provider-answer.ts: which provider answers.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const groomContext = vi.hoisted(() => vi.fn());
vi.mock('../../../main/utils/context-groomer', () => ({ groomContext }));

import {
	answerOnProvider,
	type ProviderAnswerDependencies,
	type ProviderAnswerRequest,
} from '../../../main/local-models/provider-answer';

const settings: Record<string, unknown> = {
	modelMap: {
		agent: { type: 'provider', agentId: 'codex', modelId: 'mapped-model' },
		housekeeping: { type: 'provider', agentId: 'codex', modelId: 'mapped-model' },
	},
};
const deps = {
	getProcessManager: () => ({}),
	getAgentDetector: () => ({ getAgent: async () => ({ available: true }) }),
	agentConfigsStore: { get: (_key: string, fallback: unknown) => fallback },
	settingsStore: { get: (key: string, fallback?: unknown) => settings[key] ?? fallback },
} as unknown as ProviderAnswerDependencies;
const request: ProviderAnswerRequest = {
	prompt: 'Write it.',
	agentId: 'agent-1',
	launch: { agentType: 'claude-code', cwd: '/work', customModel: 'opus' },
	launchFeature: 'auto-drive',
	timeoutMs: 1000,
};

beforeEach(() => groomContext.mockReset().mockResolvedValue({ response: 'Done.' }));

describe('answerOnProvider', () => {
	it('runs a task on the provider its Model Map slot names', async () => {
		await answerOnProvider({ ...request, taskId: 'auto-drive' }, deps);
		expect(groomContext.mock.calls[0][0]).toMatchObject({
			agentType: 'codex',
			sessionCustomModel: 'mapped-model',
		});
	});

	it("runs a job with no task on the agent's own provider, on its cheap model", async () => {
		expect(await answerOnProvider(request, deps)).toEqual({ ok: true, response: 'Done.' });
		expect(groomContext.mock.calls[0][0]).toMatchObject({
			agentType: 'claude-code',
			sessionCustomModel: 'haiku',
			disableTools: true,
			readOnlyMode: true,
		});
	});
});
