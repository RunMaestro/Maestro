/**
 * The models a headless host lends the features that ask one short question (`HelperModels`).
 *
 * A host has no model engine of its own: the local models, the endpoints and their keys are the
 * desktop app's. So a task answers here only when its source is a provider, as one cheap turn of
 * that provider with no tools and no tab. A task set to a local model or an endpoint is
 * `unavailable` with that reason: another model is never put in its place.
 */

import { randomUUID } from 'crypto';

import { getAgentDisplayName } from '../../agentMetadata';
import { extractJsonObject } from '../../jsonUtils';
import {
	readModelMap,
	resolveSlotProvider,
	resolveTaskProvider,
	SESSION_PROVIDER_SLOT,
} from '../../local-models/model-map';
import { resolveLocalModelAssignment, type LocalModelAssignments } from '../../local-models/tasks';
import { cheapTurnSettings, helperTurnChatModel } from '../../modelTiers';
import type { ToolType } from '../../types';
import type { HelperModels, ProviderAnswer, ProviderAnswerRequest } from '../helpers/models';
import { createPromptLoaderFor } from '../prompts/load';
import { readSettingsStore } from '../store/read-stores';
import type { AgentRecord } from '../store/records';
import type { StatsRecordResult } from '../turns/stats';
import { createAutoRunTurnRunner } from './autorun-turns';
import type { RuntimeSideQuestionsOptions } from './side-questions';

/** The runner writes no usage row in this mode, so this is never called. */
const NO_USAGE_ROW: StatsRecordResult = {
	ok: false,
	reason: 'disabled',
	message: 'A helper turn records no usage.',
};

export type RuntimeHelperModelsOptions = Pick<
	RuntimeSideQuestionsOptions,
	'paths' | 'repository' | 'registry' | 'host' | 'deps'
>;

export function createRuntimeHelperModels(options: RuntimeHelperModelsOptions): HelperModels {
	const { paths, repository, host } = options;

	/** Read per question, so a change applies to the next one. */
	const readSetting = (): ((key: string) => unknown) => {
		const read = readSettingsStore(paths.settingsFile);
		const data: Record<string, unknown> = read.status === 'ok' ? { ...read.data } : {};
		return (key) => data[key];
	};

	async function askProvider(request: ProviderAnswerRequest): Promise<ProviderAnswer> {
		const { agentId, launch, taskId } = request;
		const provider = taskId
			? resolveTaskProvider(readSetting(), taskId, launch.agentType, request.assignment)
			: resolveSlotProvider(SESSION_PROVIDER_SLOT, launch.agentType);
		const record = repository.getAgent(agentId);
		if (!record) return { ok: false, reason: 'The agent is gone.' };

		// The agent's own path, arguments and environment are its provider's, not another one's.
		const own = provider.changesProvider ? undefined : launch;
		const asProvider: AgentRecord = {
			...record,
			toolType: provider.agentType,
			customPath: own?.customPath,
			customArgs: own?.customArgs,
			customEnvVars: own?.customEnvVars,
		};
		const cheap = cheapTurnSettings(provider.agentType as ToolType);
		const runner = createAutoRunTurnRunner({
			agentId,
			paths,
			repository: {
				getAgent: () => asProvider,
				writeRefusal: () => repository.writeRefusal(),
			},
			registry: options.registry,
			statsRecorder: {
				recordQuery: async () => NO_USAGE_ROW,
				recordRefusal: async () => NO_USAGE_ROW,
				settleRefusal: async () => NO_USAGE_ROW,
			},
			host,
			deps: options.deps,
			onStream: () => undefined,
			processTabId: `helper:${randomUUID()}`,
			helper: true,
		});
		const signal = AbortSignal.timeout(request.timeoutMs);
		const result = await runner.run({
			purpose: 'task',
			prompt: request.prompt,
			// A model the user mapped decides; else the provider's cheap tier; else the one this
			// agent's chat turns use.
			model:
				provider.modelId ||
				(cheap.model ??
					helperTurnChatModel({
						chatModel: launch.customModel,
						agentType: launch.agentType,
						effectiveAgentType: provider.agentType,
						utilityModelId: provider.modelId,
					})),
			effort: cheap.effort,
			signal,
		});
		if (result.success) return { ok: true, response: result.response ?? '' };
		const name = getAgentDisplayName(provider.agentType);
		return {
			ok: false,
			reason: signal.aborted
				? `${name} took too long to answer.`
				: (result.error ?? `${name} did not answer.`),
		};
	}

	const loader = createPromptLoaderFor({
		userDataDir: paths.userDataDir,
		...(host.bundledPromptsDir ? { bundledPromptsDir: host.bundledPromptsDir } : {}),
		...(host.moduleDirectory ? { moduleDirectory: host.moduleDirectory } : {}),
	});

	return {
		askProvider,
		async answer(request) {
			const read = readSetting();
			const assignment =
				request.assignment ??
				resolveLocalModelAssignment(
					read('localModelAssignments') as LocalModelAssignments | undefined,
					request.taskId
				);
			const map = readModelMap(read);
			const source = resolveLocalModelAssignment(
				{ [request.taskId]: assignment },
				request.taskId,
				map
			);
			if (source.type === 'off') return { status: 'off' };
			if (source.type === 'local' || source.type === 'endpoint') {
				return {
					status: 'unavailable',
					reason: `This task is set to ${source.type === 'local' ? 'a local model' : 'an endpoint'}, which only the Maestro desktop app can run. On a host with no desktop, set it to a provider.`,
				};
			}
			const answer = await askProvider({
				taskId: request.taskId,
				prompt: `${request.system}\n\n${request.prompt}`,
				agentId: request.agentId,
				launch: request.launch,
				launchFeature: request.launchFeature,
				timeoutMs: request.timeoutMs,
				...(request.assignment ? { assignment: request.assignment } : {}),
			});
			return answer.ok
				? { status: 'ok', json: extractJsonObject(answer.response), text: answer.response }
				: { status: 'unavailable', reason: answer.reason };
		},
		prompt(id) {
			const text = loader?.get(id);
			if (!text) throw new Error(`The ${id} prompt could not be loaded.`);
			return text;
		},
	};
}
