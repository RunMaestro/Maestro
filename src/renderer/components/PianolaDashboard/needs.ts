/**
 * Questions that need the human now. PURE.
 *
 * Built from the decision log, never from a status counter, so the badge, the
 * page and the log cannot disagree. A question leaves the list when the log
 * settles it or when the chat shows that somebody already replied.
 */

import {
	detectAwaitingInput,
	enrichWithAwaitingInput,
	lastQuestion,
	offeredAnswers,
} from '../../../shared/pianola/pianola-awaiting-detector';
import { classifyMessages } from '../../../shared/pianola/pianola-classifier';
import { isAwaitingHuman, isParkedAsk } from '../../../shared/pianola/pianola-decision-lifecycle';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { AITab, LogEntry, Session } from '../../types';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { stripMarkdown } from '../../../shared/markdown';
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
	/** The question itself, when the message says more than that. */
	ask?: string;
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
	/** Agents that cannot go on by themselves, a signed-out CLI above all. */
	stopped: StoppedChat[];
	/** Watched chats that were already asking when watching began. */
	earlier: WaitingChat[];
	/** Browser only: chats whose text must be fetched before they can be judged. */
	unread: UnreadChat[];
}

/** A watched agent, or the one that judges for Pianola, whose last turn ended in an error. */
export interface StoppedChat {
	agentId: string;
	tabId: string;
	agentName: string;
	/** Display name of the CLI behind it. */
	provider: string;
	signedOut: boolean;
	text: string;
	/** It judges questions, so the user gets those instead until it works again. */
	judges: boolean;
	since: number;
}

export interface UnreadChat {
	agentId: string;
	tabId: string;
}

/**
 * A single-chat watch keeps no deadline on record. Once its own answer or handoff
 * has been quiet for this long, the question is the user's again.
 */
const UNTRACKED_GRACE_MS = 120_000;

/** Provider replies are stored as `ai` or, for batch CLIs, `stdout` rows. */
const isReply = (log: LogEntry): boolean => log.source === 'ai' || log.source === 'stdout';

/** Whether the user wrote in the chat after `since`. */
function repliedSince(tab: AITab, since: number): boolean {
	return tab.logs.some((log) => log.source === 'user' && log.timestamp >= since);
}

/** Whether anybody wrote in the chat after the question recorded at `since`. */
function movedOn(tab: AITab, since: number): boolean {
	return tab.logs.some((log) => (log.source === 'user' || isReply(log)) && log.timestamp > since);
}

/** Whether the agent's last turn ends on an ask, judged the way the watcher judges it. */
function endsOnAsk(tab: AITab): boolean {
	const turn = tab.logs.slice(tab.logs.map((log) => log.source).lastIndexOf('user') + 1);
	return (
		classifyMessages(
			enrichWithAwaitingInput(
				turn.map((log) => ({
					id: log.id,
					role: isReply(log) ? 'assistant' : 'system',
					source: log.source,
					content: log.text,
					timestamp: new Date(log.timestamp).toISOString(),
				}))
			)
		).kind !== 'none'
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

/** What the badge counts. Questions from before watching began are listed but not counted. */
export const countNeeds = ({ questions, prompts, stopped }: NeedsData): number =>
	questions.length + prompts.length + stopped.length;

export function deriveNeeds(
	sessions: readonly Session[],
	decisions: readonly PianolaDecisionRecord[],
	{
		watchedAgentIds = new Set(),
		judgeIds = new Set(),
		signedOutTabIds = new Set(),
		untrackedTabIds = new Set(),
		transcripts = new Map(),
		now = Date.now(),
	}: {
		/** Agents whose unrecorded questions are worth listing. */
		watchedAgentIds?: ReadonlySet<string>;
		/** Agents that judge questions no rule covers. */
		judgeIds?: ReadonlySet<string>;
		/** Chats whose last turn died on an expired sign-in and was not sent again. */
		signedOutTabIds?: ReadonlySet<string>;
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
	const withText = (session: Session, tab: AITab): AITab | null => {
		if (!session.deferredContent?.tabIds.includes(tab.id)) return tab;
		const stored = transcripts.get(tab.id);
		if (stored) return { ...tab, logs: mergeDeferredLogs(stored, tab.logs) };
		unread.set(tab.id, { agentId: session.id, tabId: tab.id });
		return null;
	};

	for (const record of decisions) {
		// A rehearsal or a program tick says nothing about the chat's real question.
		if (record.dryRun || record.classification.kind === 'none') continue;
		const { messageId } = record.classification.evidence ?? {};
		if (messageId) recordedMessages.add(messageId);
		const session = byId.get(record.agentId);
		const tab = session?.aiTabs?.find((entry) => entry.id === record.tabId);
		if (!session || !tab) continue;
		// One chat asks one thing at a time, so a later record replaces an earlier one,
		// except where the log itself still holds the earlier one open.
		for (const [id, earlier] of open)
			if (
				earlier.tabId === tab.id &&
				earlier.agentId === session.id &&
				!isAwaitingHuman(earlier.record, now)
			)
				open.delete(id);
		if (!needsHuman(record, tab, now, () => withText(session, tab))) continue;
		const { classification, lifecycle } = record;
		const text = classification.questionText ?? classification.topic;
		const plain = stripMarkdown(text);
		const ask = stripMarkdown(lastQuestion(text));
		open.set(record.id, {
			id: record.id,
			record,
			agentId: session.id,
			tabId: tab.id,
			agentName: session.name,
			...(visibleAiTabs(session.aiTabs).length > 1 && tab.name ? { chatName: tab.name } : {}),
			text: plain,
			...(ask && ask !== plain ? { ask } : {}),
			options: (lifecycle?.guard.nativeQuestion?.options ?? offeredAnswers(text)).map((option) =>
				stripMarkdown(option)
			),
			highRisk: classification.risk === 'high',
			reply: replyRoute(record, untrackedTabIds.has(tab.id)),
			since: Date.parse(record.timestamp),
		});
	}

	const questions = [...open.values()].sort((a, b) => a.since - b.since);
	const askingTabs = new Set(questions.map((question) => question.tabId));
	// A question held by a running process also puts its agent in `waiting_input`.
	const holding = new Set(
		questions
			.filter((question) => question.record.lifecycle?.guard.nativeQuestion)
			.map((question) => question.agentId)
	);
	const prompts: WaitingChat[] = [];
	const stopped: StoppedChat[] = [];
	const earlier: WaitingChat[] = [];
	for (const session of sessions) {
		const watched = watchedAgentIds.has(session.parentSessionId ?? session.id);
		const judges = judgeIds.has(session.id);
		if (watched || judges) {
			const chat = stoppedChat(session, judges, signedOutTabIds, withText);
			if (chat) stopped.push(chat);
		}
		if (session.isPianola) continue;
		if (session.state === 'waiting_input' && !holding.has(session.id)) {
			prompts.push({
				agentId: session.id,
				agentName: session.name,
				text: 'Waiting for a permission or an answer in its chat.',
			});
		}
		if (!watched) continue;
		for (const tab of visibleAiTabs(session.aiTabs ?? [])) {
			if (tab.state !== 'idle' || askingTabs.has(tab.id)) continue;
			const read = withText(session, tab);
			const last = read && lastReply(read);
			if (!last || recordedMessages.has(last.id) || !endsOnAsk(read)) continue;
			earlier.push({
				agentId: session.id,
				tabId: tab.id,
				agentName: session.name,
				text: detectAwaitingInput(last.text)?.prompt ?? last.text,
			});
		}
	}
	return { questions, prompts, stopped, earlier, unread: [...unread.values()] };
}

const SAME_FAILURE_MS = 1000;

/**
 * What the agent's newest entry says stopped it, if nobody has moved past that. A CLI
 * may print its refusal just after the error, so what follows that closely is the same
 * failure. No reply comes that fast.
 */
function stoppedChat(
	session: Session,
	judges: boolean,
	signedOutTabIds: ReadonlySet<string>,
	withText: (session: Session, tab: AITab) => AITab | null
): StoppedChat | null {
	if (session.state === 'busy') return null;
	let newest: { tabId: string; log: LogEntry; logs: LogEntry[] } | null = null;
	for (const tab of visibleAiTabs(session.aiTabs ?? [])) {
		const logs = withText(session, tab)?.logs.filter((entry) => entry.source !== 'system') ?? [];
		const log = logs.at(-1);
		if (log && (!newest || log.timestamp > newest.log.timestamp))
			newest = { tabId: tab.id, log, logs };
	}
	if (!newest) return null;
	const { tabId, log, logs } = newest;
	const refusedSignIn = logs.some(
		(entry) =>
			entry.agentError?.type === 'auth_expired' && log.timestamp - entry.timestamp < SAME_FAILURE_MS
	);
	const signedOut = refusedSignIn || signedOutTabIds.has(tabId);
	if (log.source !== 'error' && !signedOut) return null;
	return {
		agentId: session.id,
		tabId,
		agentName: session.name,
		provider: getAgentDisplayName(session.toolType),
		signedOut,
		text: log.agentError?.message ?? log.text,
		judges,
		since: log.timestamp,
	};
}

function replyRoute(record: PianolaDecisionRecord, untracked: boolean): OpenQuestion['reply'] {
	const life = record.lifecycle;
	// An answer may already be on its way; a second one must be a deliberate act.
	if (life?.phase === 'answer' && (life.delivery === 'unknown' || life.delivery === 'intent'))
		return 'chat';
	const tracked = life?.status === 'waiting_human' && !untracked;
	// The asking process is still running, so an ordinary message would only queue.
	if (life?.guard.nativeQuestion)
		return tracked && record.classification.risk !== 'high' ? 'tracked' : 'chat';
	return tracked ? 'tracked' : 'message';
}

/**
 * Whether this record is still the user's to settle. When the chat cannot be read
 * yet the answer is yes: an extra card costs a glance, a missing one leaves an
 * agent stuck.
 */
function needsHuman(
	record: PianolaDecisionRecord,
	tab: AITab,
	now: number,
	withText: () => AITab | null
): boolean {
	const since = Date.parse(record.timestamp);
	const life = record.lifecycle;
	if (life) {
		if (isAwaitingHuman(record, now))
			return ['unknown', 'rejected'].includes(life.delivery) || !repliedSince(tab, since);
		// Pausing a watch parks its open questions; the agents are still stuck. A
		// running turn means somebody answered, unless that turn is the one asking.
		if (!isParkedAsk(record) || (tab.state === 'busy' && !life.guard.nativeQuestion)) return false;
	} else {
		if (tab.state === 'busy') return false;
		const { action, reason } = record.decision;
		const pending =
			action === 'auto_answer'
				? !record.dispatched
				: action === 'escalate' && /handed off/i.test(reason);
		if (action !== 'escalate' && !pending) return false;
		if (pending && now < since + UNTRACKED_GRACE_MS) return false;
	}
	const read = withText();
	if (!read) return true;
	// Only a tracked question outlives a chat the user has cleared.
	return (!!life || read.logs.length > 0) && !movedOn(read, since);
}
