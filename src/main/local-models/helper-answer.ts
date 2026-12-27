/**
 * One JSON answer for a helper task: from the local model or endpoint the task
 * runs on, else from the provider its Model Map slot names.
 *
 * Shared by Auto Drive's decision and delegation summaries.
 * Nothing falls back: a model that cannot answer is `unavailable`, with a reason
 * a person can act on.
 */

import { extractJsonObject } from '../../shared/jsonUtils';
import type {
	HelperAnswer,
	HelperAnswerRequest,
	HelperModels,
} from '../../shared/maestro-lib/helpers/models';
import { getPrompt } from '../prompt-manager';
import { answerOnProvider, type ProviderAnswerDependencies } from './provider-answer';
import { runLocalTask } from './task-router';

export type { HelperAnswer, HelperAnswerRequest };

/**
 * The local half: an answer from the model or endpoint the task runs on, or
 * `use-provider` when its slot names a provider. Throws only for an unclassified
 * failure inside the model engine (see `runLocalTask`).
 */
export async function answerLocally(
	request: Omit<HelperAnswerRequest, 'launch' | 'launchFeature'>
): Promise<HelperAnswer | { status: 'use-provider' }> {
	const { taskId, timeoutMs, assignment, background } = request;
	const verdict = await runLocalTask(taskId, {
		system: request.system,
		prompt: request.prompt,
		maxTokens: request.maxTokens,
		contextTokens: request.contextTokens,
		jsonSchema: request.jsonSchema,
		signal: AbortSignal.timeout(timeoutMs),
		agentId: request.agentId,
		...(assignment ? { assignment } : {}),
		...(background ? { background } : {}),
	});
	switch (verdict.status) {
		case 'off':
		case 'use-provider':
			return { status: verdict.status };
		case 'cancelled':
			return { status: 'timed-out' };
		case 'unavailable':
			return { status: 'unavailable', reason: verdict.reason, code: verdict.code };
		case 'ok':
			return {
				status: 'ok',
				json: verdict.json ?? extractJsonObject(verdict.text),
				text: verdict.text,
			};
	}
}

/** Throws as {@link answerLocally} does. */
export async function answerHelperTask(
	request: HelperAnswerRequest,
	deps: ProviderAnswerDependencies
): Promise<HelperAnswer> {
	const local = await answerLocally(request);
	if (local.status !== 'use-provider') return local;
	const answer = await answerOnProvider(
		{
			taskId: request.taskId,
			prompt: `${request.system}\n\n${request.prompt}`,
			agentId: request.agentId,
			launch: request.launch,
			launchFeature: request.launchFeature,
			timeoutMs: request.timeoutMs,
			assignment: request.assignment,
		},
		deps
	);
	return answer.ok
		? { status: 'ok', json: extractJsonObject(answer.response), text: answer.response }
		: { status: 'unavailable', reason: answer.reason };
}

/** This process's models, as the library's features ask for them. */
export function helperModels(deps: ProviderAnswerDependencies): HelperModels {
	return {
		answer: (request) => answerHelperTask(request, deps),
		askProvider: (request) => answerOnProvider(request, deps),
		prompt: getPrompt,
	};
}
