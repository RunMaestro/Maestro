import { canonicalJson } from '../../shared/canonicalJson';
import type { AgentConfig } from '../../shared/types';

/** One line of a wizard's history, with the text the provider is given for it. */
export interface WizardHistoryEntry {
	role: string;
	content: string;
}

/** The provider session a wizard turn ran in, and the messages that session holds. */
export interface WizardContinuation {
	agentSessionId: string;
	launch: string;
	seen: string[];
}

/**
 * The messages both sides know. What comes before the user's first message is
 * the wizard's own greeting, which the provider was never sent.
 */
function exchanged(history: WizardHistoryEntry[]): WizardHistoryEntry[] {
	const messages = history.filter(({ role }) => role === 'user' || role === 'assistant');
	const first = messages.findIndex(({ role }) => role === 'user');
	return first < 0 ? [] : messages.slice(first);
}

const fingerprint = ({ role, content }: WizardHistoryEntry) => `${role}\n${content}`;

/** Record the session a turn ran in. Null when the provider named none. */
export function recordWizardTurn(
	agentSessionId: string | undefined,
	launch: unknown,
	history: WizardHistoryEntry[],
	sent: string
): WizardContinuation | null {
	if (!agentSessionId) return null;
	return {
		agentSessionId,
		launch: canonicalJson(launch),
		seen: [...exchanged(history), { role: 'user', content: sent }].map(fingerprint),
	};
}

/**
 * The provider session the next message can continue, or undefined when it has
 * to be sent with the whole conversation.
 *
 * Resuming is only right while the session holds exactly what the wizard shows:
 * the same launch (agent, folder, host, instructions, settings) and the same
 * messages, followed by the reply it gave. Anything else, such as edited settings
 * or a restarted interview, would continue a different conversation. The launch
 * includes the provider's own saved settings: the main process falls back to them
 * for the model, effort or arguments the wizard does not set.
 *
 * Grok never resumes here: its launch refuses a session no agent tab owns.
 */
export function wizardSessionToResume(
	agent: Pick<AgentConfig, 'id' | 'capabilities'> | null | undefined,
	continuation: WizardContinuation | null | undefined,
	launch: unknown,
	history: WizardHistoryEntry[]
): string | undefined {
	if (!continuation || !agent?.capabilities?.supportsResume || agent.id === 'grok')
		return undefined;
	if (continuation.launch !== canonicalJson(launch)) return undefined;
	const now = exchanged(history);
	const { seen } = continuation;
	const isNext =
		now.length === seen.length + 1 &&
		now[seen.length].role === 'assistant' &&
		seen.every((entry, index) => entry === fingerprint(now[index]));
	return isNext ? continuation.agentSessionId : undefined;
}
