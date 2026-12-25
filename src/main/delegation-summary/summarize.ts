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
import { answerHelperTask } from '../local-models/helper-answer';
import type { ProviderAnswerDependencies } from '../local-models/provider-answer';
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
	const answer = await answerHelperTask(
		{
			taskId: DELEGATION_SUMMARY_TASK_ID,
			system: getPrompt('delegation-summary'),
			prompt: formatDelegationSummaryInput(input),
			maxTokens: DELEGATION_SUMMARY_MAX_TOKENS,
			contextTokens: DELEGATION_SUMMARY_CONTEXT_TOKENS,
			jsonSchema: delegationSummaryReplySchema(agentCount),
			timeoutMs: DELEGATION_SUMMARY_TIMEOUT_MS,
			agentId,
			launch,
			launchFeature: DELEGATION_SUMMARY_TASK_ID,
		},
		deps
	);
	switch (answer.status) {
		case 'off':
			return { status: 'off' };
		case 'timed-out':
			return { status: 'unavailable', reason: 'The model took too long to answer.' };
		case 'unavailable':
			return { status: 'unavailable', reason: answer.reason };
		case 'ok': {
			const prose = parseDelegationSummaryReply(answer.json, agentCount);
			return prose
				? { status: 'ok', ...prose }
				: { status: 'unavailable', reason: 'The model did not give a summary Maestro could read.' };
		}
	}
}
