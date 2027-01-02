/**
 * @file director-notes-local-synopsis.test.ts
 * @description The Director's Notes synopsis written by a local model: what the
 * model is handed, how the budget follows the assigned source, and every task
 * router verdict. Nothing here may fall back to a provider agent.
 */

import { describe, expect, it, vi } from 'vitest';

const notices = vi.hoisted(() => ({
	reportLocalTaskUnavailable: vi.fn(),
	clearLocalTaskNotice: vi.fn(),
}));

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../main/prompt-manager', () => ({
	getPrompt: vi.fn((id: string) => `PROMPT:${id}`),
}));
vi.mock('../../../main/local-models/task-router', () => ({ runLocalTask: vi.fn() }));
vi.mock('../../../main/local-models/task-notices', () => notices);
vi.mock('../../../main/local-models/sources', () => ({
	readLocalModelAssignments: vi.fn(() => ({ 'directors-notes': { type: 'off' } })),
}));
vi.mock('../../../main/local-models/endpoint-service', () => ({
	getConfiguredLocalModelEndpoints: vi.fn(() => []),
}));
vi.mock('../../../main/utils/director-notes-shared-history', () => ({
	collectSharedHistoryEntries: vi.fn(async () => ({ entries: [], hosts: [], scopeCount: 0 })),
	sharedEntryAgentName: vi.fn(() => 'Remote'),
}));

import {
	LARGE_SYNOPSIS_BUDGET,
	SMALL_SYNOPSIS_BUDGET,
	localSynopsisBudgetFor,
	writeSynopsisWithLocalModel,
	type LocalSynopsisDeps,
} from '../../../main/utils/director-notes-local-synopsis';
import { DIRECTOR_NOTES_NARRATIVE_JSON_SCHEMA } from '../../../shared/directorNotesNarrative';
import type { LocalModelEndpoint } from '../../../shared/local-models/endpoints';
import { QWEN3_1_7B_ID, getLocalModel } from '../../../shared/local-models/model-catalog';
import { MODEL_SERVER_ENDPOINT_ID } from '../../../shared/local-models/model-server';
import type { LocalTaskInput, LocalTaskResult } from '../../../main/local-models/task-router';

const OLLAMA = { id: 'ep-ollama', name: 'Ollama', kind: 'ollama' } as LocalModelEndpoint;
const LM_STUDIO = { id: 'ep-lms', name: 'LM Studio', kind: 'lmstudio' } as LocalModelEndpoint;
const ON_OLLAMA = { type: 'endpoint', endpointId: OLLAMA.id, model: 'qwen3:latest' } as const;

const NOW = Date.now();
const HISTORY = {
	listSessionsWithHistory: async () => ['s1'],
	getEntries: async () => [
		{
			timestamp: NOW - 60_000,
			summary: 'Shipped the voice HUD',
			type: 'USER' as const,
			success: true,
		},
	],
};

function params(idealEndState = '') {
	return {
		lookbackDays: 7,
		historyManager: HISTORY,
		sessionNameMap: new Map([['s1', 'Maestro']]),
		excludeSessionIds: new Set<string>(),
		idealEndState,
	};
}

function deps(verdict: LocalTaskResult, overrides: Omit<LocalSynopsisDeps, 'runTask'> = {}) {
	const runTask = vi.fn(async (_input: LocalTaskInput) => verdict);
	return {
		runTask,
		readAssignments: () => ({ 'directors-notes': ON_OLLAMA }),
		readEndpoints: () => [OLLAMA, LM_STUDIO],
		readSharedEntries: async () => null,
		...overrides,
	} satisfies LocalSynopsisDeps;
}

describe('localSynopsisBudgetFor', () => {
	it('reads at the large context where Maestro sets or knows it', () => {
		expect(localSynopsisBudgetFor(ON_OLLAMA, [OLLAMA])).toBe(LARGE_SYNOPSIS_BUDGET);
		expect(
			localSynopsisBudgetFor(
				{ type: 'endpoint', endpointId: MODEL_SERVER_ENDPOINT_ID, model: QWEN3_1_7B_ID },
				[]
			)
		).toBe(LARGE_SYNOPSIS_BUDGET);
		const trained = getLocalModel(QWEN3_1_7B_ID)?.contextLength ?? 0;
		expect(localSynopsisBudgetFor({ type: 'local', modelId: QWEN3_1_7B_ID }, [])).toBe(
			trained >= LARGE_SYNOPSIS_BUDGET.contextTokens ? LARGE_SYNOPSIS_BUDGET : SMALL_SYNOPSIS_BUDGET
		);
	});

	it('sizes for a small context where the server decides it', () => {
		expect(
			localSynopsisBudgetFor({ type: 'endpoint', endpointId: LM_STUDIO.id, model: 'm' }, [
				LM_STUDIO,
			])
		).toBe(SMALL_SYNOPSIS_BUDGET);
	});
});

describe('writeSynopsisWithLocalModel', () => {
	it('hands the model the inline history under the local prompt, held to the narrative schema', async () => {
		const d = deps({ status: 'ok', text: ' {"version":1} ', source: ON_OLLAMA, durationMs: 12 });
		const outcome = await writeSynopsisWithLocalModel(params(), d);

		const input = d.runTask.mock.calls[0][0] as LocalTaskInput;
		expect(input.system).toBe('PROMPT:director-notes-local');
		expect(input.prompt).toContain('### Session "Maestro"');
		expect(input.prompt).toContain('Shipped the voice HUD');
		expect(input.jsonSchema).toBe(DIRECTOR_NOTES_NARRATIVE_JSON_SCHEMA);
		expect(input.contextTokens).toBe(LARGE_SYNOPSIS_BUDGET.contextTokens);
		expect(input.maxTokens).toBe(LARGE_SYNOPSIS_BUDGET.replyMaxTokens);
		expect(input.background).toBeUndefined();
		expect(outcome).toEqual({
			status: 'written',
			text: '{"version":1}',
			durationMs: 12,
			writtenBy: 'qwen3:latest on Ollama',
			agentCount: 1,
			entryCount: 1,
			omittedCount: 0,
		});
		expect(notices.clearLocalTaskNotice).toHaveBeenCalledWith('directors-notes');
	});

	it('refuses by name when no local model is assigned, and runs nothing', async () => {
		const d = deps(
			{ status: 'off' },
			{ readAssignments: () => ({ 'directors-notes': { type: 'off' } }) }
		);
		const outcome = await writeSynopsisWithLocalModel(params(), d);
		expect(outcome.status).toBe('failed');
		if (outcome.status === 'failed') {
			expect(outcome.error).toMatch(/has no local model/);
			expect(outcome.error).toMatch(/switch the synopsis back to an agent/);
		}
		expect(d.runTask).not.toHaveBeenCalled();
	});

	it('reports empty history without calling the model', async () => {
		const d = deps({ status: 'off' });
		const outcome = await writeSynopsisWithLocalModel(
			{
				...params(),
				historyManager: { listSessionsWithHistory: async () => [], getEntries: async () => [] },
			},
			d
		);
		expect(outcome).toEqual({ status: 'empty-history' });
		expect(d.runTask).not.toHaveBeenCalled();
	});

	it('returns the router reason for an unavailable source and logs it without a toast', async () => {
		const d = deps({
			status: 'unavailable',
			source: ON_OLLAMA,
			reason: 'Ollama is not running.',
			code: 'network',
		});
		const outcome = await writeSynopsisWithLocalModel(params(), d);
		expect(outcome).toEqual({ status: 'failed', error: 'Ollama is not running.' });
		expect(notices.reportLocalTaskUnavailable).toHaveBeenCalledWith(
			expect.objectContaining({ safeSend: undefined, taskId: 'directors-notes' })
		);
	});

	it('names a timeout as one', async () => {
		const outcome = await writeSynopsisWithLocalModel(
			params(),
			deps({ status: 'cancelled', source: ON_OLLAMA })
		);
		expect(outcome.status).toBe('failed');
		if (outcome.status === 'failed') expect(outcome.error).toMatch(/took too long/);
	});

	it('gives the Ideal End State its room out of the history budget', async () => {
		const endState = 'x'.repeat(500);
		const d = deps(
			{ status: 'ok', text: '{}', source: ON_OLLAMA, durationMs: 1 },
			{ readAssignments: () => ({ 'directors-notes': { ...ON_OLLAMA, endpointId: LM_STUDIO.id } }) }
		);
		await writeSynopsisWithLocalModel(params(endState), d);
		const input = d.runTask.mock.calls[0][0] as LocalTaskInput;
		expect(input.contextTokens).toBe(SMALL_SYNOPSIS_BUDGET.contextTokens);
		expect(input.prompt).toContain(endState);
	});
});
