/**
 * How a synopsis turn gets at the conversation it sums up.
 */

import { isNativeOnlyProvider } from '../../shared/maestro-lib/providers/native-control';
import { synopsisPromptWithTranscript } from '../../shared/synopsis';
import type { Session } from '../types';
import { formatLogsForGrooming } from './contextExtractor';

/**
 * The part of a synopsis launch that names the conversation: the provider session to resume, or
 * a prompt that carries the conversation.
 *
 * An ACP agent has no way to resume a session without writing into it. So when a tab still
 * holds the session, the turn starts a new one and reads the tab's transcript instead. A session
 * that no tab holds (a finished Auto Run task) is no conversation of the user, and is resumed.
 *
 * Only the tabs of the agent that owns the session count: two ACP agents can both name a
 * session `session-1`.
 */
export function synopsisConversation(
	agents: readonly Session[],
	ownerId: string,
	toolType: string,
	agentSessionId: string,
	prompt: string
): { prompt: string; agentSessionId?: string } {
	const tab = isNativeOnlyProvider(toolType)
		? agents
				.find(({ id }) => id === ownerId)
				?.aiTabs?.find((candidate) => candidate.agentSessionId === agentSessionId)
		: undefined;
	if (!tab) return { prompt, agentSessionId };

	const spoken = tab.logs.filter(({ source }) => source !== 'system' && source !== 'thinking');
	return { prompt: synopsisPromptWithTranscript(prompt, formatLogsForGrooming(spoken)) };
}
