/**
 * Whether a reply this CLI got declined a step, judged by the running app
 * (`main/refusal-check/evaluate.ts`): the CLI has no local models of its own.
 */

import {
	REFUSAL_CHECK_TIMEOUT_MS,
	type RefusalCheckRequest,
} from '../../shared/maestro-lib/refusal/check-reply';
import { flagRefusal, type RefusalCheckVerdict } from '../../shared/proseRefusal';
import { withMaestroClient } from './maestro-client';

/** Above the app's own budget, so a slow model comes back as the app's verdict. */
const REPLY_TIMEOUT_MS = REFUSAL_CHECK_TIMEOUT_MS + 15_000;

/** Never throws: without the app the reply stands as it is. */
export async function checkReplyInApp({
	agentId,
	turn,
}: RefusalCheckRequest): Promise<RefusalCheckVerdict> {
	// The app runs the same patterns first. Most replies need no trip there.
	if (flagRefusal(turn.reply).length === 0) return { status: 'clear', reason: 'no-pattern' };
	try {
		const answer = await withMaestroClient((client) =>
			client.sendCommand<{ success: boolean; result?: RefusalCheckVerdict; error?: string }>(
				{ type: 'local_models_refusal_check', agentId, ...turn },
				'local_models_refusal_check_result',
				REPLY_TIMEOUT_MS
			)
		);
		if (answer.success && answer.result) return answer.result;
		return { status: 'unavailable', reason: answer.error ?? 'The app gave no answer.' };
	} catch (error) {
		return {
			status: 'unavailable',
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}
