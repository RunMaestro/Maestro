/**
 * The past conversations a Quick Chat message may continue: what each was about, when it last
 * moved, and what reopens it.
 *
 * The host does the reading. An agent that runs where the host does is described by its History.
 * An agent of another machine is described by that machine's closed tabs, which are what it can
 * reopen, with the text of its History.
 *
 * No Node here: the desktop runs it in a renderer.
 */

import { canonicalJson } from '../../canonicalJson';
import type { ClosedTabSummary } from '../../closedTabCommands';
import { QUICK_CHAT_ROUTE_LOOKBACK_DAYS } from '../../quickChatRouting';
import type { HistoryEntry, HistoryEntryType, ToolType } from '../../types';
import type { NativeSessionBinding } from '../agents/providerSwap';
import { isSessionIdLabel } from '../store/tab-display';
import { resolveHistorySession, type TranslatableSession } from '../translation/session';

const LOOKBACK_HOURS = QUICK_CHAT_ROUTE_LOOKBACK_DAYS * 24;
/** Turn summaries kept per conversation. */
const SUMMARIES_PER_CONVERSATION = 6;

/**
 * The page of History that describes an agent's past conversations, newest first. Only USER turns
 * count: Auto Run and Cue runs are not conversations the user was having, and on a busy agent they
 * outnumber the rest many times over.
 */
export const QUICK_CHAT_HISTORY_QUERY: {
	lookbackHours: number;
	types: HistoryEntryType[];
	pagination: { limit: number; offset: number };
} = {
	lookbackHours: LOOKBACK_HOURS,
	types: ['USER'],
	pagination: { limit: 400, offset: 0 },
};

/** A past conversation of an agent. */
export interface ClosedConversation {
	provider: ToolType;
	agentSessionId: string;
	/** The agent whose History recorded it. */
	ownerAgentId?: string;
	nativeSessionBinding?: NativeSessionBinding;
	/** Null when it was never named. */
	name: string | null;
	text: string;
	lastActiveAt: number;
	/** On another machine: the tab id it was closed as, which that machine reopens. */
	hostTabId?: string;
}

/** A recorded name, unless it is only the label an unnamed tab shows for its session id. */
function recordedName(name: string | undefined, agentSessionId: string): string | null {
	return name && !isSessionIdLabel(name, agentSessionId) ? name : null;
}

function keepSummary(summaries: string[], summary: string | undefined): void {
	if (summary?.trim() && summaries.length < SUMMARIES_PER_CONVERSATION) summaries.push(summary);
}

/** The conversations in an agent's History ({@link QUICK_CHAT_HISTORY_QUERY}), one per provider session. */
export function conversationsFromHistory(
	agent: TranslatableSession,
	entries: readonly HistoryEntry[]
): ClosedConversation[] {
	const found = new Map<string, { conversation: ClosedConversation; summaries: string[] }>();
	for (const entry of entries) {
		const recordedId = entry.agentSessionId;
		if (!recordedId) continue;
		let native: ReturnType<typeof resolveHistorySession>;
		try {
			native = resolveHistorySession(agent, recordedId);
		} catch {
			// Not translated to the agent's provider, so there is nothing to continue it with.
			continue;
		}
		const identity = {
			provider: native.provider,
			agentSessionId: native.agentSessionId,
			ownerAgentId: entry.sessionId,
			nativeSessionBinding:
				entry.nativeSessionBinding && structuredClone(entry.nativeSessionBinding),
		};
		const key = canonicalJson(identity);
		const seen = found.get(key) ?? {
			conversation: { ...identity, name: null, text: '', lastActiveAt: 0 },
			summaries: [],
		};
		found.set(key, seen);
		const { conversation, summaries } = seen;
		conversation.lastActiveAt = Math.max(conversation.lastActiveAt, entry.timestamp);
		conversation.name ||= recordedName(entry.sessionName, recordedId);
		keepSummary(summaries, entry.summary);
	}
	return [...found.values()].map(({ conversation, summaries }) => ({
		...conversation,
		text: summaries.join('\n'),
	}));
}

/** A closed tab that names the conversation it held. */
export type ReopenableTab = ClosedTabSummary & { agentSessionId: string };

/** The AI tabs of a closed-tab stack that name a provider session and closed in the window. */
export function reopenableTabs(
	closedTabs: readonly ClosedTabSummary[],
	now: number = Date.now()
): ReopenableTab[] {
	const since = now - LOOKBACK_HOURS * 60 * 60 * 1000;
	return closedTabs.filter(
		(entry): entry is ReopenableTab =>
			entry.type === 'ai' && !!entry.agentSessionId && entry.closedAt >= since
	);
}

/**
 * The conversations another machine's closed tabs held, described by its History. The tabs name no
 * provider, so each conversation is taken as the agent's own (`provider`).
 */
export function conversationsFromClosedTabs(
	provider: ToolType,
	closedTabs: readonly ReopenableTab[],
	entries: readonly Pick<HistoryEntry, 'agentSessionId' | 'timestamp' | 'summary'>[]
): ClosedConversation[] {
	const described = new Map<string, { summaries: string[]; at: number }>();
	for (const { agentSessionId, timestamp, summary } of entries) {
		if (!agentSessionId) continue;
		const seen = described.get(agentSessionId) ?? { summaries: [], at: 0 };
		described.set(agentSessionId, seen);
		seen.at = Math.max(seen.at, timestamp);
		keepSummary(seen.summaries, summary);
	}
	return closedTabs.map(({ agentSessionId, label, closedAt, tabId }) => {
		const history = described.get(agentSessionId);
		return {
			provider,
			agentSessionId,
			name: recordedName(label, agentSessionId),
			text: history?.summaries.join('\n') ?? '',
			lastActiveAt: Math.max(closedAt, history?.at ?? 0),
			hostTabId: tabId,
		};
	});
}
