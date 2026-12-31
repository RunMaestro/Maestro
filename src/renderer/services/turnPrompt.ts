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
	/** Leave it out for a turn no person typed (a dispatch, a scheduled prompt, a snooze wake). */
	nudgeMessage?: string;
	newSessionMessage?: string;
	/** The tab's provider session. Without one this is a first turn. */
	agentSessionId?: string | null;
	readOnly: boolean;
	/** Leave the tab's merged context for the next message (a managed dispatch, as its queue does). */
	keepMergedContext?: boolean;
}

/** A provider's own slash command (`/compact`), read as one only at the start of the prompt. */
const SLASH_COMMAND = /^\/[\w:-]+(\s|$)/;

/**
 * The prompt of a message on this machine: sent at once, drained from the queue, or dispatched
 * (`useRemoteHandlers`). All go through here, so none can lose a layer the others have: a queued
 * message and a dispatch each lost the read-only instruction while every path had its own copy.
 *
 * Takes the tab's pending merged context and provider handoff. A slash command leaves the merged
 * context for the next message: text ahead of it would stop it from being a command. A caller
 * that does not start the turn gives `claimed` back with `restorePendingProviderHandoff()`, and
 * `mergedContext` with `restorePendingMergedContext()`.
 */
export function takeTurnPrompt(
	input: TurnPromptInput
): ReturnType<typeof takePendingProviderHandoff> & { mergedContext?: string } {
	const layered = buildMessagePrompt({
		text: appendNudgeMessage(input.text, input.nudgeMessage),
		hasImages: false,
		imageOnlyDefault: '',
		agentContext: input.agentContext,
		agentSessionId: input.agentSessionId,
		newSessionMessage: input.newSessionMessage,
		readOnly: input.readOnly,
	});
	const merged =
		input.keepMergedContext || SLASH_COMMAND.test(input.text.trimStart())
			? { prompt: layered, mergedContext: undefined }
			: takePendingMergedContext(input.sessionId, input.tabId, layered);
	return {
		...takePendingProviderHandoff(input.sessionId, input.tabId, input.toolType, merged.prompt),
		mergedContext: merged.mergedContext,
	};
}
