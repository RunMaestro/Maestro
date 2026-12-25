/**
 * One JSON answer for a helper task: from the local model or endpoint the task
 * runs on, else from the provider its Model Map slot names.
 *
 * Shared by Auto Drive's decision, its filter writer, and delegation summaries.
 * Nothing falls back: a model that cannot answer is `unavailable`, with a reason
 * a person can act on.
 */

import type { HelperTurnLaunch } from '../../shared/helperTurnLaunch';
import { extractJsonObject } from '../../shared/jsonUtils';
import type { LocalModelAssignment, LocalModelTaskId } from '../../shared/local-models/tasks';
import type { HostedStatelessHelper } from '../../shared/maestro-lib/agents/hosted-launch';
import { answerOnProvider, type ProviderAnswerDependencies } from './provider-answer';
import { runLocalTask } from './task-router';

export interface HelperAnswerRequest {
	taskId: LocalModelTaskId;
	system: string;
	prompt: string;
	maxTokens: number;
	contextTokens: number;
	jsonSchema: Record<string, unknown>;
	timeoutMs: number;
	/** The agent the answer is about. */
	agentId: string;
	launch: HelperTurnLaunch;
	launchFeature: HostedStatelessHelper;
	/** Run on this instead of the task's assignment. */
	assignment?: LocalModelAssignment;
	/** Nobody is waiting on the answer. */
	background?: boolean;
}

export type HelperAnswer =
	/** `json` is null when the text held no JSON object. */
	| { status: 'ok'; json: unknown; text: string }
	| { status: 'off' }
	| { status: 'timed-out' }
	| { status: 'unavailable'; reason: string; code?: string };

/** Throws only for an unclassified failure inside the model engine (see `runLocalTask`). */
export async function answerHelperTask(
	request: HelperAnswerRequest,
	deps: ProviderAnswerDependencies
): Promise<HelperAnswer> {
	const { taskId, system, prompt, timeoutMs, agentId, assignment, background } = request;
	const verdict = await runLocalTask(taskId, {
		system,
		prompt,
		maxTokens: request.maxTokens,
		contextTokens: request.contextTokens,
		jsonSchema: request.jsonSchema,
		signal: AbortSignal.timeout(timeoutMs),
		agentId,
		...(assignment ? { assignment } : {}),
		...(background ? { background } : {}),
	});
	switch (verdict.status) {
		case 'off':
			return { status: 'off' };
		case 'use-provider': {
			const answer = await answerOnProvider(
				{
					taskId,
					prompt: `${system}\n\n${prompt}`,
					agentId,
					launch: request.launch,
					launchFeature: request.launchFeature,
					timeoutMs,
					assignment,
				},
				deps
			);
			return answer.ok
				? { status: 'ok', json: extractJsonObject(answer.response), text: answer.response }
				: { status: 'unavailable', reason: answer.reason };
		}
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
