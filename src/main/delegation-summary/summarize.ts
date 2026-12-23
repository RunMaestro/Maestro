/**
 * Write the prose of a delegation summary (`shared/delegationSummary.ts`) with
 * the `delegation-summary` Local Models task: the Housekeeping model until the
 * user picks another.
 *
 * Nothing here falls back: a model that cannot answer is `unavailable`, with a
 * reason a person can act on, and the card shows that beside the facts.
 */

import {
	DELEGATION_SUMMARY_CONTEXT_TOKENS,
	DELEGATION_SUMMARY_MAX_TOKENS,
	DELEGATION_SUMMARY_TASK_ID,
	delegationSummaryReplySchema,
	formatDelegationSummaryInput,
	parseDelegationSummaryReply,
	type DelegationSummaryInput,
	type DelegationSummaryResult,
} from '../../shared/delegationSummary';
import type { HelperTurnLaunch } from '../../shared/helperTurnLaunch';
import { extractJsonObject } from '../../shared/jsonUtils';
import { answerOnProvider, type ProviderAnswerDependencies } from '../local-models/provider-answer';
import { runLocalTask } from '../local-models/task-router';
import { getPrompt } from '../prompt-manager';

/** Long enough for a cold local model to load and read every report. */
export const DELEGATION_SUMMARY_TIMEOUT_MS = 3 * 60 * 1000;

export interface DelegationSummaryRequest {
	/** The agent that delegated. */
	agentId: string;
	/** Already bounded (`boundDelegationSummaryInput`). */
	input: DelegationSummaryInput;
	launch: HelperTurnLaunch;
}

/** Throws only for an unclassified failure inside the model engine (see `runLocalTask`). */
export async function summarizeDelegations(
	{ agentId, input, launch }: DelegationSummaryRequest,
	deps: ProviderAnswerDependencies
): Promise<DelegationSummaryResult> {
	const agentCount = input.agents.length;
	const system = getPrompt('delegation-summary');
	const prompt = formatDelegationSummaryInput(input);
	const readReply = (json: unknown): DelegationSummaryResult => {
		const prose = parseDelegationSummaryReply(json, agentCount);
		return prose
			? { status: 'ok', ...prose }
			: { status: 'unavailable', reason: 'The model did not give a summary Maestro could read.' };
	};

	const verdict = await runLocalTask(DELEGATION_SUMMARY_TASK_ID, {
		system,
		prompt,
		maxTokens: DELEGATION_SUMMARY_MAX_TOKENS,
		contextTokens: DELEGATION_SUMMARY_CONTEXT_TOKENS,
		jsonSchema: delegationSummaryReplySchema(agentCount),
		signal: AbortSignal.timeout(DELEGATION_SUMMARY_TIMEOUT_MS),
		agentId,
	});

	switch (verdict.status) {
		case 'off':
			return { status: 'off' };
		case 'use-provider': {
			const answer = await answerOnProvider(
				{
					taskId: DELEGATION_SUMMARY_TASK_ID,
					prompt: `${system}\n\n${prompt}`,
					agentId,
					launch,
					launchFeature: DELEGATION_SUMMARY_TASK_ID,
					timeoutMs: DELEGATION_SUMMARY_TIMEOUT_MS,
				},
				deps
			);
			return answer.ok
				? readReply(extractJsonObject(answer.response))
				: { status: 'unavailable', reason: answer.reason };
		}
		case 'cancelled':
			return { status: 'unavailable', reason: 'The model took too long to answer.' };
		case 'unavailable':
			return { status: 'unavailable', reason: verdict.reason };
		case 'ok':
			return readReply(verdict.json ?? extractJsonObject(verdict.text));
	}
}
