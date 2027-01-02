/**
 * @file models-assign.test.ts
 * @description Tests for `maestro-cli models assign`, `models tasks` and `models map`:
 * assign validates and stores through the same shared helpers as the Settings
 * picker (wrong kind refused, endpoint named by id prefix or name stored by
 * full id, the default removes the entry), and tasks lists every assignment
 * with readiness when the desktop answers and without it when it does not.
 * map shows and sets the Model Map slots with the same checks as the card
 * in Settings.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/storage', () => ({ readSettingValue: vi.fn() }));
vi.mock('../../../cli/services/local-model-settings', () => ({
	writeModelMap: vi.fn(),
	readStoredModelMap: vi.fn(),
	writeLocalModelAssignments: vi.fn(),
	readLocalModelAssignments: vi.fn(() => ({})),
	readLocalModelEndpoints: vi.fn(() => []),
}));

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));

import {
	modelsAssign,
	modelsMap,
	modelsRefusalAdd,
	modelsRefusalList,
	modelsRefusalMove,
	modelsRefusalRemove,
	modelsTasks,
} from '../../../cli/commands/models-assign';
import {
	readLocalModelAssignments,
	readLocalModelEndpoints,
	readStoredModelMap,
	writeLocalModelAssignments,
	writeModelMap,
} from '../../../cli/services/local-model-settings';
import { readSettingValue } from '../../../cli/services/storage';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { ExitCode } from '../../../cli/exit-codes';
import {
	BGE_SMALL_EN_ID,
	DEBERTA_INJECTION_V2_ID,
	PROMPT_GUARD_2_22M_ID,
	QWEN3_1_7B_ID,
} from '../../../shared/local-models/model-catalog';
import { LOCAL_MODEL_TASK_IDS } from '../../../shared/local-models/tasks';
import type { LocalModelEndpoint } from '../../../shared/local-models/endpoints';
import { DEFAULT_MODEL_MAP, type ModelMapSlot } from '../../../shared/local-models/model-map';
import type { LocalModelTaskReadiness } from '../../../shared/local-models/task-readiness';

const CODEX = { type: 'provider', agentId: 'codex' } as const;
const SONNET = { type: 'provider', agentId: 'claude-code', modelId: 'sonnet' } as const;

const ollama: LocalModelEndpoint = {
	id: 'aaaa-1111-2222',
	name: 'Ollama',
	kind: 'ollama',
	baseUrl: 'http://127.0.0.1:11434',
	enabled: true,
};

const UNAVAILABLE: LocalModelTaskReadiness = {
	taskId: 'semantic-search',
	label: 'Semantic search',
	needs: 'embedding',
	assignment: { type: 'local', modelId: BGE_SMALL_EN_ID },
	state: 'unavailable',
	reason: 'model-not-installed',
	detail: 'BGE Small (English) is not downloaded.',
	suggestedAction: 'Download it in Settings.',
};

describe('models assign / tasks commands', () => {
	let logSpy: MockInstance;
	let errorSpy: MockInstance;
	let exitSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(readStoredModelMap).mockReturnValue(DEFAULT_MODEL_MAP);
		vi.mocked(readSettingValue).mockImplementation((key) =>
			key === 'encoreFeatures' ? { aCappella: true } : undefined
		);
		vi.mocked(readLocalModelAssignments).mockReturnValue({});
		vi.mocked(readLocalModelEndpoints).mockReturnValue([ollama]);
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
	});

	describe('assign', () => {
		it('stores a local model of the right kind', () => {
			modelsAssign('semantic-search', `local:${BGE_SMALL_EN_ID}`, {});

			expect(writeLocalModelAssignments).toHaveBeenCalledWith({
				'semantic-search': { type: 'local', modelId: BGE_SMALL_EN_ID },
			});
			expect(logSpy.mock.calls[0][0]).toMatch(/Semantic search -> local:bge-small-en-v1\.5/);
			expect(exitSpy).not.toHaveBeenCalled();
		});

		it('stores a model the task does not recommend, and says why', () => {
			modelsAssign('voice-routing', `local:${QWEN3_1_7B_ID}`, {});

			// A caution, not a refusal: the picker would not have offered it, so the
			// reason it would not is printed beside the result.
			expect(writeLocalModelAssignments).toHaveBeenCalledWith({
				'voice-routing': { type: 'local', modelId: QWEN3_1_7B_ID },
			});
			const printed = logSpy.mock.calls.map(([line]) => String(line)).join('\n');
			expect(printed).toMatch(/Not recommended for this task/);
			expect(printed).toMatch(/Conductor/);
			expect(exitSpy).not.toHaveBeenCalled();

			logSpy.mockClear();
			modelsAssign('voice-routing', `local:${QWEN3_1_7B_ID}`, { json: true });
			expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
				success: true,
				caution: expect.stringMatching(/Conductor/),
			});

			logSpy.mockClear();
			modelsAssign('tab-naming', `local:${QWEN3_1_7B_ID}`, { json: true });
			expect(JSON.parse(String(logSpy.mock.calls[0][0]))).not.toHaveProperty('caution');
		});

		it('stores every installed classifier on a screen, naming the members, and refuses it elsewhere', () => {
			modelsAssign('injection-screen', 'local-ensemble', {});

			expect(writeLocalModelAssignments).toHaveBeenCalledWith({
				'injection-screen': { type: 'local-ensemble' },
			});
			const printed = logSpy.mock.calls.map(([line]) => String(line)).join('\n');
			expect(printed).toMatch(/Prompt-injection screen -> local-ensemble/);
			expect(printed).toContain(`${PROMPT_GUARD_2_22M_ID}, ${DEBERTA_INJECTION_V2_ID}`);

			vi.mocked(writeLocalModelAssignments).mockClear();
			expect(() => modelsAssign('tab-naming', 'local-ensemble', {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[0][0]).toMatch(/only a classifier task combines scores/);
			expect(writeLocalModelAssignments).not.toHaveBeenCalled();
		});

		it('refuses a model of the wrong kind without writing', () => {
			expect(() => modelsAssign('tab-naming', `local:${BGE_SMALL_EN_ID}`, {})).toThrow('__exit__');

			expect(exitSpy).toHaveBeenCalledWith(ExitCode.InvalidUsage);
			expect(errorSpy.mock.calls[0][0]).toMatch(/needs a text-gen model/);
			expect(writeLocalModelAssignments).not.toHaveBeenCalled();
		});

		it('resolves an endpoint named by name and stores its full id, keeping a tagged model intact', () => {
			modelsAssign('tab-naming', 'endpoint:ollama:qwen3:latest', { json: true });

			expect(writeLocalModelAssignments).toHaveBeenCalledWith({
				'tab-naming': { type: 'endpoint', endpointId: ollama.id, model: 'qwen3:latest' },
			});
			expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toMatchObject({
				success: true,
				taskId: 'tab-naming',
				spec: `endpoint:${ollama.id}:qwen3:latest`,
			});
		});

		it('refuses an endpoint that is not configured', () => {
			expect(() => modelsAssign('tab-naming', 'endpoint:lmstudio:qwen3', {})).toThrow('__exit__');

			expect(errorSpy.mock.calls[0][0]).toMatch(/No endpoint matches "lmstudio"/);
			expect(writeLocalModelAssignments).not.toHaveBeenCalled();
		});

		it('refuses an endpoint for a need no server serves', () => {
			expect(() => modelsAssign('injection-screen', `endpoint:${ollama.id}:guard`, {})).toThrow(
				'__exit__'
			);

			expect(errorSpy.mock.calls[0][0]).toMatch(/which an endpoint cannot serve/);
			expect(writeLocalModelAssignments).not.toHaveBeenCalled();
		});

		it('removes the entry when a task is set back to its default', () => {
			vi.mocked(readLocalModelAssignments).mockReturnValue({
				'tab-naming': { type: 'off' },
			});

			modelsAssign('tab-naming', 'housekeeping-model', {});

			expect(writeLocalModelAssignments).toHaveBeenCalledWith({});
			expect(logSpy.mock.calls.map((call) => String(call[0])).join('\n')).toMatch(
				/follows the Housekeeping model: maestro-cli models map housekeeping/
			);
		});

		it('points a task at the Agent model, and still takes the old utility-agent spelling', () => {
			modelsAssign('tab-naming', 'agent-model', {});
			expect(writeLocalModelAssignments).toHaveBeenLastCalledWith({
				'tab-naming': { type: 'agent-model' },
			});

			// Git drafts is on the Agent model by default, so naming it removes the entry.
			vi.mocked(readLocalModelAssignments).mockReturnValue({ 'git-drafts': { type: 'off' } });
			modelsAssign('git-drafts', 'agent-model', {});
			expect(writeLocalModelAssignments).toHaveBeenLastCalledWith({});

			vi.mocked(readLocalModelAssignments).mockReturnValue({ 'tab-naming': { type: 'off' } });
			modelsAssign('tab-naming', 'utility-agent', {});
			expect(writeLocalModelAssignments).toHaveBeenLastCalledWith({});
			expect(exitSpy).not.toHaveBeenCalled();
		});

		it('refuses a Model Map slot for a task that cannot use one', () => {
			expect(() => modelsAssign('cue-gate', 'agent-model', {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[0][0]).toMatch(/Cue gate cannot use the Model Map/);
			expect(writeLocalModelAssignments).not.toHaveBeenCalled();
		});

		it('assigns a task with typed questions to System One, and says where its engine is chosen', () => {
			modelsAssign('cue-gate', 'system-one', {});

			expect(writeLocalModelAssignments).toHaveBeenCalledWith({
				'cue-gate': { type: 'system-one' },
			});
			const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
			expect(printed).toMatch(/Cue gate -> system-one/);
			expect(printed).toMatch(/maestro-cli s1 status/);
			expect(printed).toMatch(/maestro-cli models status cue-gate/);
			expect(exitSpy).not.toHaveBeenCalled();
		});

		it('refuses System One for a task with no typed questions, without writing', () => {
			expect(() => modelsAssign('tab-naming', 'system-one', {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[0][0]).toMatch(/Tab naming cannot run on System One/);
			expect(() => modelsAssign('local-judge', 'system-one', { json: true })).toThrow('__exit__');
			expect(JSON.parse(logSpy.mock.calls[0][0])).toMatchObject({
				success: false,
				error: expect.stringContaining('Local judge cannot run on System One'),
			});
			expect(exitSpy).toHaveBeenCalledWith(ExitCode.InvalidUsage);
			expect(writeLocalModelAssignments).not.toHaveBeenCalled();
		});

		it('refuses a malformed spec and an unknown task as usage errors', () => {
			expect(() => modelsAssign('tab-naming', 'ollama/qwen3', {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[0][0]).toMatch(
				/Assignment must be off, agent-model, housekeeping-model, system-one, local-ensemble, local:<model-id>, or endpoint/
			);

			expect(() => modelsAssign('tab-nameing', 'off', {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[1][0]).toMatch(/Unknown task "tab-nameing"/);
			expect(exitSpy).toHaveBeenCalledWith(ExitCode.InvalidUsage);
			expect(writeLocalModelAssignments).not.toHaveBeenCalled();
		});
	});

	describe('tasks', () => {
		it('lists tasks resolved through the Model Map even when the desktop cannot be asked', async () => {
			vi.mocked(readStoredModelMap).mockReturnValue({
				...DEFAULT_MODEL_MAP,
				housekeeping: { type: 'local', modelId: QWEN3_1_7B_ID },
			});
			vi.mocked(readLocalModelAssignments).mockReturnValue({ 'tab-summary': { type: 'off' } });
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('Maestro is not running'));
			await modelsTasks({ json: true });
			const result = JSON.parse(String(logSpy.mock.calls[0][0]));
			expect(
				result.tasks.find((task: { taskId: string }) => task.taskId === 'tab-naming')
			).toMatchObject({
				spec: `local:${QWEN3_1_7B_ID}`,
			});
			expect(
				result.tasks.find((task: { taskId: string }) => task.taskId === 'tab-summary')
			).toMatchObject({ spec: 'off' });
			// Git drafts follows the Agent model, still the session provider, and has no agent path.
			expect(
				result.tasks.find((task: { taskId: string }) => task.taskId === 'git-drafts')
			).toMatchObject({ spec: 'off' });
		});

		it('lists every task with its assignment and readiness from the desktop', async () => {
			vi.mocked(readLocalModelAssignments).mockReturnValue({
				'semantic-search': { type: 'local', modelId: BGE_SMALL_EN_ID },
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({
					sendCommand: vi.fn().mockResolvedValue({ success: true, readiness: [UNAVAILABLE] }),
				} as never)
			);

			await modelsTasks({});

			const output = logSpy.mock.calls[0][0] as string;
			expect(output).toMatch(/LOCAL MODEL TASKS/);
			expect(output).toMatch(/semantic-search\s+local:bge-small-en-v1\.5\s+unavailable/);
			expect(output).toMatch(/\[model-not-installed\]/);
			expect(output).toMatch(/-> Download it in Settings\./);
			expect(output).toMatch(/tab-naming\s+housekeeping-model/);
			expect(exitSpy).not.toHaveBeenCalled();
		});

		it('still lists assignments as JSON when the desktop is not running', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('Maestro is not running'));

			await modelsTasks({ json: true });

			const parsed = JSON.parse(logSpy.mock.calls[0][0] as string);
			expect(parsed.success).toBe(true);
			expect(parsed.readinessError).toBe('Maestro is not running');
			expect(parsed.tasks).toHaveLength(LOCAL_MODEL_TASK_IDS.length);

			// Voice routing belongs to A Cappella, so it goes when that does.
			vi.mocked(readSettingValue).mockReturnValue(undefined);
			logSpy.mockClear();
			await modelsTasks({ json: true });
			const off = JSON.parse(logSpy.mock.calls[0][0] as string);
			expect(off.tasks.map((task: { id: string }) => task.id)).not.toContain('voice-routing');

			expect(parsed.tasks[0]).toMatchObject({
				taskId: 'tab-naming',
				spec: 'housekeeping-model',
				allowsModelMap: true,
			});
			expect(parsed.tasks[0].readiness).toBeUndefined();
			expect(exitSpy).not.toHaveBeenCalled();
		});
	});

	describe('map', () => {
		it('shows every slot with what it runs on and the tasks that follow them', () => {
			vi.mocked(readLocalModelAssignments).mockReturnValue({
				'git-drafts': { type: 'housekeeping-model' },
			});

			modelsMap(undefined, undefined, { json: true });

			const parsed = JSON.parse(String(logSpy.mock.calls[0][0]));
			expect(parsed.success).toBe(true);
			expect(parsed.modelMap.agent).toMatchObject({
				spec: 'provider',
				source: 'Session provider',
				tasks: ['Summaries', "Director's Notes"],
			});
			expect(parsed.modelMap.housekeeping.tasks).toContain('Tab naming');
			expect(parsed.modelMap.housekeeping.tasks).toContain('Git drafts');
			expect(parsed.modelMap.housekeeping.tasks).not.toContain('Summaries');
			expect(writeModelMap).not.toHaveBeenCalled();

			logSpy.mockClear();
			modelsMap(undefined, undefined, {});
			const output = String(logSpy.mock.calls[0][0]);
			expect(output).toMatch(/MODEL MAP/);
			expect(output).toMatch(/agent\s+provider/);
			expect(output).toMatch(/used by: Summaries/);
			const refusals = String(logSpy.mock.calls[1][0]);
			expect(refusals).toMatch(/REFUSAL MODELS[\s\S]*side-stepping is off[\s\S]*None/);
		});

		it('sets one slot and keeps the others', () => {
			modelsMap('housekeeping', `local:${QWEN3_1_7B_ID}`, {});

			expect(writeModelMap).toHaveBeenCalledWith({
				...DEFAULT_MODEL_MAP,
				housekeeping: { type: 'local', modelId: QWEN3_1_7B_ID },
			});
			expect(String(logSpy.mock.calls[0][0])).toContain(
				`Housekeeping model -> local:${QWEN3_1_7B_ID}`
			);
			expect(exitSpy).not.toHaveBeenCalled();
		});

		it('sets a provider with a model override that contains a colon', () => {
			modelsMap('agent', 'provider:opencode:ollama:qwen3:latest', { json: true });

			expect(writeModelMap).toHaveBeenCalledWith({
				...DEFAULT_MODEL_MAP,
				agent: { type: 'provider', agentId: 'opencode', modelId: 'ollama:qwen3:latest' },
			});
			expect(JSON.parse(String(logSpy.mock.calls[0][0])).modelMap.agent.spec).toBe(
				'provider:opencode:ollama:qwen3:latest'
			);
		});

		it('resolves an endpoint by name and stores its full id', () => {
			modelsMap('agent', 'endpoint:ollama:qwen3:latest', {});

			expect(writeModelMap).toHaveBeenCalledWith({
				...DEFAULT_MODEL_MAP,
				agent: { type: 'endpoint', endpointId: ollama.id, model: 'qwen3:latest' },
			});
		});

		it('shows the Refusal models and leaves changing them to their own verbs', () => {
			vi.mocked(readStoredModelMap).mockReturnValue({ ...DEFAULT_MODEL_MAP, refusal: [CODEX] });
			modelsMap('refusal', undefined, { json: true });
			expect(JSON.parse(String(logSpy.mock.calls[0][0])).refusalModels).toMatchObject([
				{ position: 1, spec: 'provider:codex' },
			]);

			expect(() => modelsMap('refusal', 'provider:codex', {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[0][0]).toContain('models refusal add provider:codex');
			expect(writeModelMap).not.toHaveBeenCalled();
		});

		it('refuses an unknown slot, a malformed source, an unknown agent and a non-text model', () => {
			expect(() => modelsMap('utility', 'provider', {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[0][0]).toMatch(/Unknown slot "utility"/);

			expect(() => modelsMap('agent', 'off', {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[1][0]).toMatch(/A slot must be provider/);

			expect(() => modelsMap('agent', 'provider:nope-agent', {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[2][0]).toMatch(/"nope-agent" is not a known agent/);

			expect(() => modelsMap('housekeeping', `local:${BGE_SMALL_EN_ID}`, {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[3][0]).toMatch(/needs a text-gen model/);

			expect(() => modelsMap('agent', 'endpoint:lmstudio:qwen3', {})).toThrow('__exit__');
			expect(errorSpy.mock.calls[4][0]).toMatch(/No endpoint matches "lmstudio"/);

			expect(exitSpy).toHaveBeenCalledWith(ExitCode.InvalidUsage);
			expect(writeModelMap).not.toHaveBeenCalled();
		});
	});

	describe('models refusal', () => {
		const stored = (...refusal: ModelMapSlot[]) =>
			vi.mocked(readStoredModelMap).mockReturnValue({ ...DEFAULT_MODEL_MAP, refusal });
		const saved = () => vi.mocked(writeModelMap).mock.calls.at(-1)?.[0].refusal;
		const printed = () => logSpy.mock.calls.map(([line]) => String(line)).join('\n');
		const failed = () => String(errorSpy.mock.calls.at(-1)?.[0]);

		it('adds a model last, or where it is told', () => {
			stored(SONNET);
			modelsRefusalAdd('provider:codex', {});
			expect(saved()).toEqual([SONNET, CODEX]);
			modelsRefusalAdd('provider:codex', { at: '1' });
			expect(saved()).toEqual([CODEX, SONNET]);
		});

		it('points at the switch only while it is off', () => {
			stored();
			modelsRefusalAdd('provider:codex', {});
			expect(printed()).toContain('settings set refusalSideStepEnabled true');
			logSpy.mockClear();
			vi.mocked(readSettingValue).mockReturnValue(true);
			modelsRefusalAdd('provider:codex', {});
			expect(printed()).not.toContain('refusalSideStepEnabled');
		});

		it('removes and moves by position or by model', () => {
			stored(SONNET, CODEX);
			modelsRefusalMove('provider:codex', '1', {});
			expect(saved()).toEqual([CODEX, SONNET]);
			modelsRefusalMove('1', '2', {});
			expect(saved()).toEqual([CODEX, SONNET]);
			modelsRefusalRemove('1', {});
			expect(saved()).toEqual([CODEX]);
			modelsRefusalRemove('provider:codex', { json: true });
			expect(JSON.parse(String(logSpy.mock.calls.at(-1)![0]))).toMatchObject({
				success: true,
				refusalModels: [{ position: 1, spec: 'provider:claude-code:sonnet' }],
			});
		});

		it('removes a model whose endpoint is gone', () => {
			stored(CODEX, { type: 'endpoint', endpointId: 'gone', model: 'm' });
			modelsRefusalRemove('endpoint:gone:m', {});
			expect(saved()).toEqual([CODEX]);
		});

		it('refuses a duplicate, the session provider, an unknown model and a bad position', () => {
			stored(CODEX);
			expect(() => modelsRefusalAdd('provider:codex', {})).toThrow('__exit__');
			expect(failed()).toMatch(/already in the list/);
			expect(() => modelsRefusalAdd('provider', {})).toThrow('__exit__');
			expect(failed()).toMatch(/must name a model/);
			expect(() => modelsRefusalRemove('provider:opencode', {})).toThrow('__exit__');
			expect(failed()).toMatch(/No Refusal model "provider:opencode"/);
			expect(() => modelsRefusalMove('1', '3', {})).toThrow('__exit__');
			expect(failed()).toMatch(/from 1 to 1/);
			expect(writeModelMap).not.toHaveBeenCalled();
		});

		it('lists none with how to add one', () => {
			stored();
			modelsRefusalList({});
			expect(printed()).toContain('models refusal add');
		});
	});
});
