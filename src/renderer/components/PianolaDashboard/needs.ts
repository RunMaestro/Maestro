/**
 * Questions that need the human now. PURE.
 *
 * Built from the decision log, never from a status counter, so the badge, the
 * page and the log cannot disagree. A question leaves the list when the log
 * settles it or when the chat shows that somebody already replied.
 */

import { detectAwaitingInput } from '../../../shared/pianola/pianola-awaiting-detector';
import { classifyMessages } from '../../../shared/pianola/pianola-classifier';
import { isAwaitingHuman } from '../../../shared/pianola/pianola-decision-lifecycle';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { AITab, LogEntry, Session } from '../../types';
import { mergeDeferredLogs } from '../../../shared/deferredSessionContent';
import { visibleAiTabs } from '../../utils/unifiedTabOrderUtils';

export interface OpenQuestion {
	/** The decision id: answering, dismissing and React keys all use it. */
	id: string;
	record: PianolaDecisionRecord;
	agentId: string;
	tabId: string;
	agentName: string;
	/** Shown only when the agent has more than one chat. */
	chatName?: string;
	/** Everything the agent said in the message that asks. */
	text: string;
	options: string[];
	highRisk: boolean;
	/**
	 * How a reply travels. `tracked` goes through Pianola, which proves it lands on
	 * this exact question. `message` is the user's own message to the chat, for when
	 * that proof is gone (watching paused, app restarted, single-chat watch).
	 * `chat` means only the chat's own controls can answer.
	 */
	reply: 'tracked' | 'message' | 'chat';
	/** Epoch ms the question was recorded. */
	since: number;
}

/** A chat that waits on the user without Pianola having recorded its question. */
export interface WaitingChat {
	agentId: string;
	tabId?: string;
	agentName: string;
	text: string;
}

export interface NeedsData {
	questions: OpenQuestion[];
	/** Agents stopped on a prompt only their chat can answer. */
	prompts: WaitingChat[];
	/** Watched chats that were already asking when watching began. */
	earlier: WaitingChat[];
	/** Browser only: chats whose text must be fetched before they can be judged. */
	unread: UnreadChat[];
}

export interface UnreadChat {
	agentId: string;
	tabId: string;
}

/** A delivery is only worth a warning once its receipt is overdue. */
const RECEIPT_GRACE_MS = 15_000;

/** Provider replies are stored as `ai` or, for batch CLIs, `stdout` rows. */
const isReply = (log: LogEntry): boolean => log.source === 'ai' || log.source === 'stdout';

/** Whether the user wrote in the chat after `since`. */
function repliedSince(tab: AITab, since: number): boolean {
	return tab.logs.some((log) => log.source === 'user' && log.timestamp >= since);
}

/**
 * Whether the chat still ends on the question recorded at `since`. A newer
 * reply, a user message, or a turn in flight all mean it moved on.
 */
export function isStillAsking(tab: AITab, since: number): boolean {
	if (tab.state !== 'idle' || repliedSince(tab, since)) return false;
	const last = lastReply(tab);
	if (!last || last.timestamp > since) return false;
	return (
		classifyMessages([
			{
				id: last.id,
				role: 'assistant',
				source: last.source,
				content: last.text,
				timestamp: new Date(since).toISOString(),
				awaitingInput: detectAwaitingInput(last.text) ?? undefined,
			},
		]).kind !== 'none'
	);
}

/** The agent's last word, unless the user has written since. */
function lastReply(tab: AITab): LogEntry | null {
	for (let i = tab.logs.length - 1; i >= 0; i -= 1) {
		const log = tab.logs[i];
		if (log.source === 'user') return null;
		if (isReply(log)) return log;
	}
	return null;
}

export function deriveNeeds(
	sessions: readonly Session[],
	decisions: readonly PianolaDecisionRecord[],
	{
		watchedAgentIds = new Set(),
		untrackedTabIds = new Set(),
		transcripts = new Map(),
		now = Date.now(),
	}: {
		/** Agents whose unrecorded questions are worth listing. */
		watchedAgentIds?: ReadonlySet<string>;
		/** Chats whose current turn Pianola can no longer verify. */
		untrackedTabIds?: ReadonlySet<string>;
		/** Fetched chat text by tab id. A browser keeps background chats empty. */
		transcripts?: ReadonlyMap<string, LogEntry[]>;
		now?: number;
	} = {}
): NeedsData {
	const byId = new Map(sessions.map((session) => [session.id, session]));
	const open = new Map<string, OpenQuestion>();
	const recordedMessages = new Set<string>();
	const unread = new Map<string, UnreadChat>();
	const withText = (session: Session, tab: AITab): AITab => {
		if (!session.deferredContent?.tabIds.includes(tab.id)) return tab;
		const stored = transcripts.get(tab.id);
		if (stored) return { ...tab, logs: mergeDeferredLogs(stored, tab.logs) };
		unread.set(tab.id, { agentId: session.id, tabId: tab.id });
		return tab;
	};

	for (const record of decisions) {
		const { messageId } = record.classification.evidence ?? {};
		if (messageId) recordedMessages.add(messageId);
		const session = byId.get(record.agentId);
		const tab = session?.aiTabs?.find((entry) => entry.id === record.tabId);
		if (!session || !tab) continue;
		const chat = `${record.agentId}\n${record.tabId}`;
		// One chat asks one thing at a time; a later record replaces an earlier one.
		open.delete(chat);
		if (!needsHuman(record, tab, now, () => withText(session, tab))) continue;
		const { classification, lifecycle } = record;
		const text = classification.questionText ?? classification.topic;
		open.set(chat, {
			id: record.id,
			record,
			agentId: session.id,
			tabId: tab.id,
			agentName: session.name,
			...(visibleAiTabs(session.aiTabs).length > 1 && tab.name ? { chatName: tab.name } : {}),
			text,
			options: lifecycle?.guard.nativeQuestion?.options ?? detectAwaitingInput(text)?.options ?? [],
			highRisk: classification.risk === 'high',
			reply: replyRoute(record, untrackedTabIds.has(tab.id)),
			since: Date.parse(record.timestamp),
		});
	}

	const questions = [...open.values()].sort((a, b) => a.since - b.since);
	const asking = new Set(questions.map((question) => question.agentId));
	const prompts: WaitingChat[] = [];
	const earlier: WaitingChat[] = [];
	for (const session of sessions) {
		if (session.isPianola || asking.has(session.id)) continue;
		if (session.state === 'waiting_input') {
			prompts.push({
				agentId: session.id,
				agentName: session.name,
				text: 'Waiting for a permission or an answer in its chat.',
			});
			continue;
		}
		if (!watchedAgentIds.has(session.parentSessionId ?? session.id)) continue;
		for (const tab of visibleAiTabs(session.aiTabs ?? [])) {
			if (tab.state !== 'idle') continue;
			const last = lastReply(tab.hasUnread ? withText(session, tab) : tab);
			if (!last || recordedMessages.has(last.id)) continue;
			const signal = detectAwaitingInput(last.text);
			if (signal)
				earlier.push({
					agentId: session.id,
					tabId: tab.id,
					agentName: session.name,
					text: signal.prompt ?? last.text,
				});
		}
	}
	return { questions, prompts, earlier, unread: [...unread.values()] };
}

function replyRoute(record: PianolaDecisionRecord, untracked: boolean): OpenQuestion['reply'] {
	const life = record.lifecycle;
	// An answer may already be on its way; a second one must be a deliberate act.
	if (life?.delivery === 'unknown') return 'chat';
	const tracked = life?.status === 'waiting_human' && !untracked;
	// The asking process is still running, so an ordinary message would only queue.
	if (life?.guard.nativeQuestion)
		return tracked && record.classification.risk !== 'high' ? 'tracked' : 'chat';
	return tracked ? 'tracked' : 'message';
}

function needsHuman(
	record: PianolaDecisionRecord,
	tab: AITab,
	now: number,
	withText: () => AITab
): boolean {
	const since = Date.parse(record.timestamp);
	const life = record.lifecycle;
	if (record.dryRun) return false;
	if (!life)
		return (
			record.decision.action === 'escalate' &&
			!/handed off/i.test(record.decision.reason) &&
			isStillAsking(withText(), since)
		);
	if (isAwaitingHuman(record)) {
		if (life.delivery === 'unknown') return now - Date.parse(life.updatedAt) > RECEIPT_GRACE_MS;
		return !repliedSince(tab, since) || life.delivery === 'rejected';
	}
	// Pausing a watch parks its open questions; the agents are still stuck.
	return life.status === 'paused' && !life.acknowledgedAt && isStillAsking(withText(), since);
}
