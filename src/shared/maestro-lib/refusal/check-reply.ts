/**
 * Did the model decline a step in a turn that ended normally?
 *
 * Two stages (`shared/proseRefusal.ts`): a pattern pass over the reply, then one
 * question to the `refusal-check` Local Models task about the text around a hit.
 *
 * The reply can hold anything the user works on, so the question never leaves
 * the user's own machines: this one, or a Maestro Pool member the user added. A
 * source that would send it elsewhere is not asked, and a source
 * that cannot answer is not replaced: the verdict is `unavailable`, which shows
 * the user nothing. Every stage is logged under the `Refusal` context, so a
 * refusal nobody was offered can be traced to the stage that let it go. The log
 * holds pattern ids and verdicts, never the reply's words.
 */

import { REFUSAL_LOG_CONTEXT } from '../../modelRefusal';
import {
	flagRefusal,
	formatRefusalCheckInput,
	parseRefusalCheckReply,
	REFUSAL_CHECK_CONTEXT_TOKENS,
	REFUSAL_CHECK_MAX_TOKENS,
	REFUSAL_CHECK_REPLY_SCHEMA,
	REFUSAL_CHECK_TASK_ID,
	type RefusalCheckTurn,
	type RefusalCheckVerdict,
} from '../../proseRefusal';
import { patternIds } from '../../replyPrefilter';
import type { HelperAnswer, HelperAnswerRequest } from '../helpers/models';
import { logger } from '../host';

/** Long enough for a cold local model to load. Nobody waits on it. */
export const REFUSAL_CHECK_TIMEOUT_MS = 90 * 1000;

export interface RefusalCheckRequest {
	agentId: string;
	/** Absent for a turn no chat tab owns. */
	tabId?: string;
	turn: RefusalCheckTurn;
}

/** The model that judges a reply, which the host lends. */
export interface RefusalCheckModel {
	/** Why the assigned source may not read a reply, or null when it stays on the user's own machines. */
	leavesOwnMachines(): string | null;
	/** One JSON answer from the source the `refusal-check` task runs on. */
	answer(
		request: Omit<HelperAnswerRequest, 'launch' | 'launchFeature' | 'assignment'>
	): Promise<HelperAnswer>;
	/** A core prompt, with the user's own edits applied. */
	prompt(id: string): string;
}

/** Judge one finished turn. Throws only for an unclassified failure in the model engine. */
export async function checkReplyForRefusal(
	{ agentId, tabId, turn }: RefusalCheckRequest,
	model: RefusalCheckModel
): Promise<RefusalCheckVerdict> {
	const hits = flagRefusal(turn.reply);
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
	const away = model.leavesOwnMachines();
	if (away) return settle({ status: 'unavailable', reason: away });

	const answer = await model.answer({
		taskId: REFUSAL_CHECK_TASK_ID,
		system: model.prompt('refusal-check'),
		prompt: formatRefusalCheckInput(turn, hits),
		maxTokens: REFUSAL_CHECK_MAX_TOKENS,
		contextTokens: REFUSAL_CHECK_CONTEXT_TOKENS,
		jsonSchema: REFUSAL_CHECK_REPLY_SCHEMA,
		timeoutMs: REFUSAL_CHECK_TIMEOUT_MS,
		background: true,
		agentId,
	});
	switch (answer.status) {
		case 'off':
			return settle({ status: 'off' });
		case 'timed-out':
			return settle({ status: 'unavailable', reason: 'The model took too long to answer.' });
		case 'unavailable':
			return settle({ status: 'unavailable', reason: answer.reason });
		case 'ok':
			return settle(
				parseRefusalCheckReply(answer.json, turn.reply) ?? {
					status: 'unavailable',
					reason: 'The model did not give an answer Maestro could read.',
				}
			);
	}
}
