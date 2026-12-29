/**
 * Quick Chat's router: which conversation of an agent a message belongs in.
 *
 * It decides which tabs and past conversations are candidates, asks a small model when the words
 * alone cannot settle it (`quickChatRouting.ts`), and says where the message goes when that model
 * has no answer. The host owns the reads and the model. Nothing here reopens a conversation or
 * sends the message.
 *
 * No Node here: the desktop runs it in a renderer.
 */

import { canonicalJson } from '../../canonicalJson';
import { tabLastLogAt } from '../../parkedTranscript';
import {
	buildRoutePrompt,
	collectRouteText,
	decideRoute,
	parseRouteAnswer,
	type RouteCandidate,
	type RouteLogLike,
} from '../../quickChatRouting';
import type { ToolType } from '../../types';
import type { ProviderAgentOverrides } from '../agents/providerOverrides';
import {
	liveTabBinding,
	matchesNativeSessionBinding,
	projectTabProvider,
	providerSlotOf,
	requiresNativeOwnership,
	type ProviderSwitchAgent,
	type ProviderSwitchTab,
} from '../agents/providerSwap';
import type { ClosedConversation } from './conversations';

export { mayFollowUp, type RouteCandidate } from '../../quickChatRouting';

/** How long the routing model gets. Past this the message is routed without it. */
export const QUICK_CHAT_MODEL_TIMEOUT_MS = 20_000;
/**
 * How long it gets to say which question a message follows up on. Shorter: the message only waits
 * to learn whether it may start now, and no answer means it may.
 */
export const QUICK_CHAT_FOLLOW_UP_TIMEOUT_MS = 8_000;

/** The fields of an AI tab the router reads. */
export interface RoutableTab extends ProviderSwitchTab {
	id: string;
	name?: string | null;
	/** The tab strip does not show it. */
	hidden?: boolean;
	createdAt?: number;
	logs?: RouteLogLike[];
	parkedTranscript?: unknown;
	wizardState?: { isActive?: boolean };
}

/** The fields of an agent the router reads. */
export interface RoutableAgent
	extends ProviderAgentOverrides, Pick<ProviderSwitchAgent, 'providerOverrides'> {
	id: string;
	toolType: ToolType;
	aiTabs: RoutableTab[];
	/** Tabs closed while their turn was still running. */
	orphanedThinkingTabs?: RoutableTab[];
}

export interface QuickChatRouteContext {
	/** The tab this chat's previous message went to, when it still exists. */
	currentTabId: string | null;
	/** Tabs this chat created. Hidden ones are candidates though no chip shows them. */
	ownedTabIds: ReadonlySet<string>;
}

/** Where a message should go. */
export type QuickChatRouteTarget =
	| { kind: 'open'; tabId: string }
	| ({ kind: 'closed'; provider?: ToolType } & Omit<
			ClosedConversation,
			'provider' | 'text' | 'lastActiveAt'
	  >)
	| { kind: 'new' };

export interface QuickChatRouterHost<A extends RoutableAgent> {
	/** All of a tab's messages, wherever they are kept. Undefined when they cannot be read. */
	transcript(agent: A, tabId: string): Promise<readonly RouteLogLike[] | undefined>;
	/** The agent's past conversations. A failure may throw: its open tabs are still candidates. */
	closedConversations(agent: A): Promise<readonly ClosedConversation[]>;
	/** The routing prompt (`quick-chat-route`), or null when it cannot be loaded. */
	promptTemplate(): Promise<string | null>;
	/**
	 * Ask a small model with no tools, as `agent`: it is on the provider of the chat's own tab. A
	 * failure, or no answer within `timeoutMs`, throws.
	 */
	ask(agent: A, prompt: string, timeoutMs: number): Promise<string>;
	/** The past conversations could not be read. */
	reportUnreadable(error: unknown): void;
	log: { warn(message: string, context?: string, data?: unknown): void };
}

export interface QuickChatRouter<A extends RoutableAgent> {
	route(agent: A, message: string, context: QuickChatRouteContext): Promise<QuickChatRouteTarget>;
	/**
	 * Ask the model alone which of `shortlist` a message belongs with: its index, `'new'` for none of
	 * them, or null when it gave no usable answer in time.
	 *
	 * For a message sent while the chat is mid-reply, list the chat's latest questions and pass
	 * {@link QUICK_CHAT_FOLLOW_UP_TIMEOUT_MS}. `mayFollowUp` says whether that is worth asking.
	 */
	pick(
		agent: A,
		message: string,
		shortlist: readonly RouteCandidate[],
		timeoutMs?: number
	): Promise<number | 'new' | null>;
}

/**
 * Tabs a message may be routed to: what the tab strip shows, plus this chat's own.
 *
 * A tab mid-reply is left out unless it is this chat's: a message routed there would wait behind a
 * turn the user is not following. Its conversation is still live, so it is not offered as a closed
 * one either, and a close match starts a new tab. The chat's own busy tab stays in, because a
 * follow-up waits for its own thread rather than losing the context.
 */
function routableTabs(agent: RoutableAgent, context: QuickChatRouteContext): RoutableTab[] {
	return agent.aiTabs.filter((tab) => {
		const owned = context.ownedTabIds.has(tab.id);
		return (
			(!tab.hidden || owned) &&
			(tab.state !== 'busy' || owned || tab.id === context.currentTabId) &&
			// An inline wizard is its own guided exchange, not a conversation to join.
			!tab.wizardState?.isActive
		);
	});
}

/** Whether a tab (shown, hidden, or closed mid-reply) still holds the conversation. */
function hasLiveTab(agent: RoutableAgent, conversation: ClosedConversation): boolean {
	const { provider, agentSessionId, ownerAgentId, nativeSessionBinding } = conversation;
	const scoped = requiresNativeOwnership(provider, nativeSessionBinding);
	return [...agent.aiTabs, ...(agent.orphanedThinkingTabs ?? [])].some((tab) => {
		const slot = providerSlotOf(tab, agent, provider);
		if (slot?.agentSessionId !== agentSessionId) return false;
		return scoped
			? ownerAgentId === agent.id &&
					matchesNativeSessionBinding(slot.nativeSessionBinding, nativeSessionBinding)
			: !liveTabBinding({ toolType: provider }, slot) &&
					(!ownerAgentId || ownerAgentId === agent.id);
	});
}

export function createQuickChatRouter<A extends RoutableAgent>(
	host: QuickChatRouterHost<A>
): QuickChatRouter<A> {
	async function closedConversations(agent: A): Promise<readonly ClosedConversation[]> {
		try {
			return await host.closedConversations(agent);
		} catch (error) {
			host.reportUnreadable(error);
			return [];
		}
	}

	async function pick(
		agent: A,
		message: string,
		shortlist: readonly RouteCandidate[],
		timeoutMs: number = QUICK_CHAT_MODEL_TIMEOUT_MS
	): Promise<number | 'new' | null> {
		try {
			const template = await host.promptTemplate();
			if (!template) return null;
			const response = await host.ask(
				agent,
				buildRoutePrompt(template, message, shortlist),
				timeoutMs
			);
			return parseRouteAnswer(response, shortlist.length);
		} catch (error) {
			// A slow or unavailable model is an ordinary outcome, and the message has somewhere to go.
			host.log.warn('[QuickChat] Routing model gave no answer', undefined, error);
			return null;
		}
	}

	return {
		pick,
		/**
		 * When the model is needed and gives no answer, the message stays with the conversation in
		 * progress, or starts a new tab when there is none.
		 */
		async route(agent, message, context) {
			const targets = new Map<string, QuickChatRouteTarget>();
			const candidates: RouteCandidate[] = [];

			for (const tab of routableTabs(agent, context)) {
				const key = `tab:${tab.id}`;
				const logs = (await host.transcript(agent, tab.id)) ?? tab.logs ?? [];
				targets.set(key, { kind: 'open', tabId: tab.id });
				candidates.push({
					key,
					kind: 'open',
					title: tab.name ?? '',
					text: collectRouteText(logs),
					lastActiveAt: tabLastLogAt(tab) ?? tab.createdAt ?? 0,
					current: tab.id === context.currentTabId,
				});
			}

			for (const conversation of await closedConversations(agent)) {
				// It is reached through the tab it has, never reopened beside it.
				if (hasLiveTab(agent, conversation)) continue;
				const { text, lastActiveAt, ...reopen } = conversation;
				const { name, ...identity } = reopen;
				const key = `session:${canonicalJson(identity)}`;
				targets.set(key, structuredClone({ kind: 'closed', ...reopen }));
				candidates.push({
					key,
					kind: 'closed',
					title: name ?? '',
					text,
					lastActiveAt,
					current: false,
				});
			}

			const decision = decideRoute(message, candidates);
			if (decision.action === 'new') return { kind: 'new' };
			if (decision.action === 'route') {
				return targets.get(decision.candidate.key) ?? { kind: 'new' };
			}

			const { shortlist } = decision;
			const currentTab = agent.aiTabs.find((tab) => tab.id === context.currentTabId);
			const answer = await pick(projectTabProvider(agent, currentTab).agent, message, shortlist);
			if (answer === 'new') return { kind: 'new' };
			const chosen =
				answer === null ? shortlist.find((candidate) => candidate.current) : shortlist[answer];
			return (chosen && targets.get(chosen.key)) ?? { kind: 'new' };
		},
	};
}
