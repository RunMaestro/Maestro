/**
 * How a synopsis turn gets at the conversation it sums up.
 */

import { isNativeOnlyProvider } from '../../shared/maestro-lib/providers/native-control';
import type { Session } from '../types';
import { formatLogsForGrooming } from './contextExtractor';

/** The end of a long conversation is what a synopsis is about, and must fit any model. */
const MAX_TRANSCRIPT_CHARS = 200_000;

/**
 * The part of a synopsis launch that names the conversation: the provider session to resume, or
 * a prompt that carries the conversation.
 *
 * An ACP agent has no way to resume a session without writing into it. So when a tab still
 * holds the session, the turn starts a new one and reads the tab's transcript instead. A session
 * that no tab holds (a finished Auto Run task) is no conversation of the user, and is resumed.
 */
export function synopsisConversation(
	agents: readonly Session[],
	toolType: string,
	agentSessionId: string,
	prompt: string
): { prompt: string; agentSessionId?: string } {
	const tab = isNativeOnlyProvider(toolType)
		? agents
				.flatMap(({ aiTabs }) => aiTabs ?? [])
				.find((candidate) => candidate.agentSessionId === agentSessionId)
		: undefined;
	if (!tab) return { prompt, agentSessionId };

	const spoken = tab.logs.filter(({ source }) => source !== 'system' && source !== 'thinking');
	const transcript = formatLogsForGrooming(spoken).slice(-MAX_TRANSCRIPT_CHARS);
	return {
		prompt: [
			'This is the conversation so far, between the user and you:',
			`<conversation>\n${transcript}\n</conversation>`,
			'Do not continue it. Everything you need is above, so use no tools. Answer only this:',
			prompt,
		].join('\n\n'),
	};
}
