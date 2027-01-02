/**
 * Report a delivered CLI dispatch to the calling agent's transcript, and count
 * it in the lifetime `dispatches` activity counter.
 *
 * Shared by the three dispatch paths (`send_command`, `new_ai_tab_with_prompt`,
 * `enqueue_command`) so they cannot disagree about when a hand-off is worth a
 * pill. Called only once the renderer has ACCEPTED the prompt: a rejected or
 * failed dispatch delegated nothing, and a pill for it would claim otherwise.
 *
 * `maestro-cli ask` is not routed here. The renderer owns that consult end to
 * end and records its own pill, because only it learns the answer's outcome.
 */

import { captureException } from '../../../utils/sentry';
import {
	isSelfDispatch,
	readCallerMessageFields,
	type CallerMessageFields,
} from '../../../../shared/agentDelegation';
import { recordActivityCounter } from '../../../stats/record-activity';
import type { MessageHandlerContext, WebClientMessage } from './types';

export interface DeliveredDispatch {
	targetSessionId: string;
	targetTabId?: string;
	prompt: string;
	newTab?: boolean;
	queued?: boolean;
}

/** Whether `--notify-on-complete` wakes the very tab that ran the dispatch. */
function reportsBackToCaller(message: WebClientMessage, caller: CallerMessageFields): boolean {
	return (
		!!caller.fromTabId &&
		message.notifyOnComplete === caller.fromSessionId &&
		message.callbackTab === caller.fromTabId
	);
}

export function noteDispatchDelegation(
	ctx: MessageHandlerContext,
	message: WebClientMessage,
	dispatch: DeliveredDispatch
): void {
	// No caller means a human or an external script sent it: nothing to attribute.
	const caller = readCallerMessageFields(message);
	if (!caller) return;
	if (isSelfDispatch(caller, dispatch.targetSessionId, dispatch.targetTabId)) return;

	// Lifetime agent-to-agent dispatch count (leaderboard delegation stats),
	// counted whether or not a window is there to draw the pill.
	recordActivityCounter('dispatches');
	if (!ctx.callbacks.noteAgentDelegation) return;

	try {
		ctx.callbacks.noteAgentDelegation({
			kind: 'dispatch',
			...caller,
			...dispatch,
			...(reportsBackToCaller(message, caller) ? { reportsBack: true } : {}),
		});
	} catch (error) {
		// The prompt is already delivered and its result already sent. A pill that
		// failed to draw must not turn that into a reported failure, but it is
		// still a bug worth seeing.
		void captureException(error, { area: 'web-server', handler: 'note_agent_delegation' });
	}
}
