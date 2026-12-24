import type { ToolType } from '../types';
import { appendNudgeMessage, buildMessagePrompt } from '../../shared/maestro-lib/turns/prompt';
import { takePendingMergedContext, takePendingProviderHandoff } from '../stores/sessionStore';

export interface TurnPromptInput {
	sessionId: string;
	tabId: string;
	toolType: ToolType;
	/** The message, with an image-only one already resolved to its default prompt. */
	text: string;
	/** Agent-only text ahead of the message (a released consult's replies). */
	agentContext?: string;
	nudgeMessage?: string;
	newSessionMessage?: string;
	/** The tab's provider session. Without one this is a first turn. */
	agentSessionId?: string | null;
	readOnly: boolean;
}

/**
 * The prompt of a typed message on this machine, sent at once or drained from the queue. Both go
 * through here, so a queued message cannot lose a layer the direct one has: it lost the nudge and
 * then the read-only instruction while each path had its own copy.
 *
 * Takes the tab's pending merged context and provider handoff. A caller that does not start the
 * turn gives `claimed` back with `restorePendingProviderHandoff()`.
 */
export function takeTurnPrompt(
	input: TurnPromptInput
): ReturnType<typeof takePendingProviderHandoff> {
	const layered = buildMessagePrompt({
		text: appendNudgeMessage(input.text, input.nudgeMessage),
		hasImages: false,
		imageOnlyDefault: '',
		agentContext: input.agentContext,
		agentSessionId: input.agentSessionId,
		newSessionMessage: input.newSessionMessage,
		readOnly: input.readOnly,
	});
	return takePendingProviderHandoff(
		input.sessionId,
		input.tabId,
		input.toolType,
		takePendingMergedContext(input.sessionId, input.tabId, layered)
	);
}
