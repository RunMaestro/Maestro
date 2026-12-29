/**
 * Reopening a past conversation as a tab, for a Quick Chat message that belongs in it.
 *
 * It decides whether the agent may continue the conversation, and checks again once the transcript
 * was read, because the agent and its tabs can change during the read. The host reads the
 * transcript, builds the tab and writes the record. Nothing here sends the message.
 *
 * No Node here: the desktop runs it in a renderer.
 */

import type { ToolType } from '../../types';
import {
	matchesNativeSessionBinding,
	providerSlotOf,
	requiresNativeOwnership,
	updateProviderSlot,
	type NativeSessionBinding,
} from '../agents/providerSwap';
import {
	assertResumeOwnership,
	resumeSelectionKey,
	SessionResumeRefusedError,
	type ResumeSelectionAgent,
} from '../agents/session-resume';
import {
	resolveHistorySession,
	type TranslatableSession,
	type TranslationTab,
} from '../translation/session';
import type { ClosedConversation } from './conversations';

/** The fields of an agent that reopening reads. */
export interface ReopeningAgent extends TranslatableSession, ResumeSelectionAgent {
	/** Tabs closed while their turn was still running. */
	orphanedThinkingTabs?: TranslationTab[];
}

/** The conversation to reopen. */
export type ConversationToReopen = Pick<
	ClosedConversation,
	'agentSessionId' | 'name' | 'ownerAgentId' | 'nativeSessionBinding'
> & {
	/** Absent when the record names none: the agent's own mapping decides. */
	provider?: ToolType;
};

/** Where a provider keeps an agent's conversations. */
export interface ConversationLocation {
	projectRoot: string;
	/** The SSH remote they are on, when the agent runs there. */
	sshRemoteId?: string;
}

/** What the host reads, for the provider the conversation resumes on. */
export type ConversationToRead = Omit<ConversationToReopen, 'provider'> &
	ConversationLocation & { provider: ToolType };

/** The provider session a conversation resumes, and what the tab holds for other providers. */
export type ReopenedSession = ReturnType<typeof resolveHistorySession>;

export interface ConversationReopenHost<
	A extends ReopeningAgent,
	C extends { nativeSessionBinding?: NativeSessionBinding },
> {
	/** The agent's current record. Undefined when it is gone. */
	agent(agentId: string): A | undefined;
	/** Undefined when the agent has no project folder. */
	location(agent: A): ConversationLocation | undefined;
	/**
	 * Read the conversation back. Null when it has no message to show. The answer carries the owner
	 * the transcript was read under, when that is known.
	 */
	read(conversation: ConversationToRead): Promise<C | null>;
	/**
	 * Change the agent's current record in one step. When `change` throws, nothing is written and the
	 * error reaches the caller.
	 */
	update(agentId: string, change: (agent: A) => A): void;
	/** Add the conversation to the agent as a tab, without moving the view. Null when it cannot. */
	addTab(agent: A, conversation: C, session: ReopenedSession): { agent: A; tabId: string } | null;
	log: { warn(message: string, context?: string, data?: unknown): void };
}

export interface ReopenConversationOptions {
	/** Whether the tab is still wanted. Asked right before the write. */
	isCurrent?: () => boolean;
	/** Called for a tab this made, not for one that already held the conversation. */
	onCreated?: (tabId: string) => void;
}

/**
 * Reopen a past conversation in the background, and return its tab. A tab that already holds the
 * conversation is returned as it is: there are never two for one conversation.
 *
 * Null means the message goes to a new tab, or is no longer wanted. A conversation with a recorded
 * owner (`requiresNativeOwnership`) never falls back to a new tab: when it cannot be reopened as
 * recorded, this throws {@link SessionResumeRefusedError}. So does an agent that changed during
 * the read.
 */
export async function reopenConversation<
	A extends ReopeningAgent,
	C extends { nativeSessionBinding?: NativeSessionBinding },
>(
	host: ConversationReopenHost<A, C>,
	agentId: string,
	conversation: ConversationToReopen,
	{ isCurrent = () => true, onCreated }: ReopenConversationOptions = {}
): Promise<string | null> {
	const agent = host.agent(agentId);
	if (!agent) return null;
	const { name, ownerAgentId } = conversation;
	const binding =
		conversation.nativeSessionBinding && structuredClone(conversation.nativeSessionBinding);
	const scoped =
		requiresNativeOwnership(agent.toolType, binding) || conversation.provider === 'grok';
	const unavailable = (reason: string): null => {
		if (scoped) throw new SessionResumeRefusedError(reason);
		return null;
	};

	// A record that names its provider does not move when the agent's default provider changes, so
	// the default is left out of the comparison. Grok on either side keeps it.
	const selectionKeyOf = (current: A) =>
		resumeSelectionKey(
			conversation.provider !== undefined && !scoped && current.toolType !== 'grok'
				? { ...current, toolType: conversation.provider }
				: current
		);
	const selectionKey = selectionKeyOf(agent);

	if (ownerAgentId ? ownerAgentId !== agentId : scoped) {
		throw new SessionResumeRefusedError(
			'The selected history does not have this agent as its recorded owner.'
		);
	}

	let session: ReopenedSession;
	try {
		session = resolveHistorySession(agent, conversation.agentSessionId, conversation.provider);
	} catch (error) {
		host.log.warn('[QuickChat] History native translation is unavailable', undefined, error);
		return unavailable('The selected native conversation cannot be translated.');
	}
	const { provider, agentSessionId } = session;

	const location = host.location(agent);
	if (!location) return unavailable('The selected conversation has no available project path.');

	const holdsConversation = (tab: TranslationTab, owner: A) => {
		const slot = providerSlotOf(tab, owner, provider);
		return (
			slot?.agentSessionId === agentSessionId &&
			(!scoped || matchesNativeSessionBinding(slot.nativeSessionBinding, binding))
		);
	};
	const openBefore = agent.aiTabs.find((tab) => holdsConversation(tab, agent));

	const recorded = { provider, agentSessionId, ownerAgentId, nativeSessionBinding: binding };
	assertResumeOwnership(recorded);
	let read: C | null;
	try {
		read = await host.read({ ...location, ...recorded, name });
	} catch (error) {
		if (error instanceof SessionResumeRefusedError) throw error;
		host.log.warn('[QuickChat] Could not read a closed conversation', undefined, error);
		return unavailable(
			'The selected native conversation could not be read. Retained history was kept.'
		);
	}
	if (!read) return unavailable('The selected native conversation has no displayable messages.');
	const found = read;
	if (scoped && !matchesNativeSessionBinding(binding, found.nativeSessionBinding)) {
		throw new SessionResumeRefusedError(
			'The selected conversation ownership could not be verified.'
		);
	}

	let tabId: string | null = null;
	let createdTabId: string | null = null;
	host.update(agentId, (current) => {
		if (!isCurrent()) return current;
		if (
			selectionKeyOf(current) !== selectionKey ||
			(openBefore &&
				!current.aiTabs.some((tab) => tab.id === openBefore.id && holdsConversation(tab, current)))
		) {
			throw new SessionResumeRefusedError(
				'The agent or conversation changed while reopening history.'
			);
		}
		const open = current.aiTabs.find((tab) => holdsConversation(tab, current));
		if (open) {
			tabId = open.id;
			return current;
		}
		// Reopened, used, and closed mid-reply during the read: it is still answering in the
		// background, and a second tab would send a second turn into the same conversation at once.
		if (current.orphanedThinkingTabs?.some((tab) => holdsConversation(tab, current))) {
			return current;
		}
		const added = host.addTab(current, found, session);
		if (!added) return current;
		tabId = createdTabId = added.tabId;
		const { nativeSessionBinding } = found;
		if (!nativeSessionBinding) return added.agent;
		return {
			...added.agent,
			aiTabs: added.agent.aiTabs.map((tab) =>
				tab.id === added.tabId
					? updateProviderSlot(tab, current, provider, { nativeSessionBinding })
					: tab
			),
		};
	});

	if (!tabId && isCurrent()) {
		const latest = host.agent(agentId);
		if (scoped || !latest || selectionKeyOf(latest) !== selectionKey) {
			throw new SessionResumeRefusedError(
				'The selected conversation could not be reopened. Retained history was kept.'
			);
		}
	}
	if (createdTabId) onCreated?.(createdTabId);
	return tabId;
}
