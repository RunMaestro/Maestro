/**
 * Did the model decline a step in a turn that ended normally?
 *
 * Two stages (`shared/proseRefusal.ts`): a wide pattern pass over the reply, then
 * one question to the `refusal-check` Local Models task about a reply it flags.
 *
 * The reply can hold anything the user works on, so the question never leaves
 * this machine. A source that would send it elsewhere is not asked, and a source
 * that cannot answer is not replaced: the verdict is `unavailable`, which shows
 * the user nothing. Every stage is logged under the `Refusal` context, so a
 * refusal nobody was offered can be traced to the stage that let it go. The log
 * holds pattern ids and verdicts, never the reply's words.
 */

import { endpointModelRunsHere, findLocalModelEndpoint } from '../../shared/local-models/endpoints';
import { MODEL_SERVER_ENDPOINT_ID } from '../../shared/local-models/model-server';
import { REFUSAL_LOG_CONTEXT } from '../../shared/modelRefusal';
import {
	formatRefusalCheckInput,
	parseRefusalCheckReply,
	REFUSAL_CHECK_CONTEXT_TOKENS,
	REFUSAL_CHECK_MAX_TOKENS,
	REFUSAL_CHECK_REPLY_SCHEMA,
	REFUSAL_CHECK_TASK_ID,
	REFUSAL_PATTERNS,
	type RefusalCheckTurn,
	type RefusalCheckVerdict,
} from '../../shared/proseRefusal';
import { patternIds, scanReply } from '../../shared/replyPrefilter';
import { extractJsonObject } from '../../shared/jsonUtils';
import { resolveLocalModelAssignment } from '../../shared/local-models/tasks';
import { getConfiguredLocalModelEndpoints } from '../local-models/endpoint-service';
import { readLocalModelAssignments, sourceForAssignment } from '../local-models/sources';
import { runLocalTask } from '../local-models/task-router';
import { getPrompt } from '../prompt-manager';
import { logger } from '../utils/logger';

/** Long enough for a cold local model to load. Nobody waits on it. */
export const REFUSAL_CHECK_TIMEOUT_MS = 90 * 1000;

export interface RefusalCheckRequest {
	agentId: string;
	tabId: string;
	turn: RefusalCheckTurn;
}

/** Why the assigned source may not read a reply, or null when it stays on this machine. */
function leavesThisMachine(): string | null {
	const source = sourceForAssignment(
		resolveLocalModelAssignment(readLocalModelAssignments(), REFUSAL_CHECK_TASK_ID)
	);
	if (source?.type !== 'endpoint' || source.endpointId === MODEL_SERVER_ENDPOINT_ID) return null;
	const found = findLocalModelEndpoint(getConfiguredLocalModelEndpoints(), source.endpointId);
	// A missing or disabled endpoint is the router's to report.
	if (!found.ok || endpointModelRunsHere(found.endpoint, source.model)) return null;
	return `${source.model} does not run on this machine, and a reply is only checked by a model that does.`;
}

/** Judge one finished turn. Throws only for an unclassified failure in the model engine. */
export async function checkReplyForRefusal({
	agentId,
	tabId,
	turn,
}: RefusalCheckRequest): Promise<RefusalCheckVerdict> {
	const hits = scanReply(turn.reply, REFUSAL_PATTERNS, { skipQuoted: true });
	const where = { agentId, tabId, patterns: patternIds(hits) };
	const settle = (verdict: RefusalCheckVerdict): RefusalCheckVerdict => {
		const line = {
			...where,
			verdict: verdict.status,
			...('reason' in verdict ? { reason: verdict.reason } : {}),
		};
		if (verdict.status === 'unavailable')
			logger.warn('Reply flagged, not judged', REFUSAL_LOG_CONTEXT, line);
		else logger.info('Reply checked', REFUSAL_LOG_CONTEXT, line);
		return verdict;
	};

	if (hits.length === 0) return settle({ status: 'clear', reason: 'no-pattern' });
	const away = leavesThisMachine();
	if (away) return settle({ status: 'unavailable', reason: away });

	const verdict = await runLocalTask(REFUSAL_CHECK_TASK_ID, {
		system: getPrompt('refusal-check'),
		prompt: formatRefusalCheckInput(turn, hits),
		maxTokens: REFUSAL_CHECK_MAX_TOKENS,
		contextTokens: REFUSAL_CHECK_CONTEXT_TOKENS,
		jsonSchema: REFUSAL_CHECK_REPLY_SCHEMA,
		signal: AbortSignal.timeout(REFUSAL_CHECK_TIMEOUT_MS),
		background: true,
		agentId,
	});
	switch (verdict.status) {
		// The task has no agent path, so a provider slot already resolved to `off`.
		case 'off':
		case 'use-provider':
			return settle({ status: 'off' });
		case 'cancelled':
			return settle({ status: 'unavailable', reason: 'The model took too long to answer.' });
		case 'unavailable':
			return settle({ status: 'unavailable', reason: verdict.reason });
		case 'ok':
			return settle(
				parseRefusalCheckReply(verdict.json ?? extractJsonObject(verdict.text), turn.reply) ?? {
					status: 'unavailable',
					reason: 'The model did not give an answer Maestro could read.',
				}
			);
	}
}
