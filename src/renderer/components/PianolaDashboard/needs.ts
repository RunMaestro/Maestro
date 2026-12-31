/**
 * Questions that need the human now. PURE.
 *
 * Built from the decision log, never from a status counter, so the badge, the
 * page and the log cannot disagree. A question leaves the list when the log
 * settles it or when the chat shows that somebody already replied.
 */

import {
	enrichWithAwaitingInput,
	lastQuestion,
	offeredAnswers,
} from '../../../shared/pianola/pianola-awaiting-detector';
import { classifyMessages } from '../../../shared/pianola/pianola-classifier';
import {
	closedWithoutAnswer,
	isAwaitingHuman,
	isParkedAsk,
} from '../../../shared/pianola/pianola-decision-lifecycle';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaClassification } from '../../../shared/pianola/types';
import type { AITab, LogEntry, Session } from '../../types';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { stripMarkdown } from '../../../shared/markdown';
import { mergeDeferredLogs } from '../../../shared/deferredSessionContent';
import { visibleAiTabs } from '../../utils/unifiedTabOrderUtils';
import { isTranscriptElsewhere } from '../../utils/transcriptParking';
import { parseSessionId } from '../../utils/sessionIdParser';
import { providerKeyForSession } from '../../stores/authOutageStore';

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
	/** Replies worth a button: what the agent offered, or yes and no to a plain question. */
	choices: Choice[];
	highRisk: boolean;
	/** A reply on record that did not simply arrive. */
	earlierReply?: EarlierReply;
	/**
	 * How a reply travels. `tracked` goes through Pianola, which proves it lands on
	 * this exact question. `message` is the user's own message to the chat, for when
	 * that proof is gone (watching paused, app restarted, single-chat watch).
	 * `chat` means only the chat's own controls can answer.
	 */
	reply: 'tracked' | 'message' | 'chat';
	/** Epoch ms the question was recorded. */
	since: number;
	/**
	 * Whether the chat still ends on this question. A question whose chat went on is
	 * not listed at all, so false only means its text could not be read here.
	 */
	stillAsks: boolean;
	/** The agent is busy in another chat, so a reply goes out when that turn ends. */
	busyElsewhere: boolean;
	/** Read from the chat itself. The log has no record of it, so nothing there can close it. */
	unrecorded?: true;
}

export interface Choice {
	/** Sent word for word. */
	text: string;
	/** It lets a high-risk step go ahead. */
	risky?: true;
}

export interface EarlierReply {
	text: string;
	from: 'rule' | 'judge' | 'you';
	/** Refused never reached the agent, so it may go again. Uncertain may have. */
	fate: 'refused' | 'uncertain';
	/** Why it did not arrive, when that was recorded. */
	cause?: string;
}

/** A chat that waits on the user without Pianola having recorded its question. */
export interface WaitingChat {
	/** Stable identity for this wait (agent, tab, turn start, and latest tool/log id). */
	key: string;
	agentId: string;
	tabId?: string;
	agentName: string;
	text: string;
}

export interface NeedsData {
	questions: OpenQuestion[];
	/** Agents stopped on a prompt only their chat can answer. */
	prompts: WaitingChat[];
	/** Agents that cannot go on by themselves, one entry per thing to fix. */
	stopped: Stoppage[];
	/** High-risk questions whose chat went on without any answer on record. */
	unaccounted: UnaccountedQuestion[];
	/** Agents whose reply is written and goes out when their current turn ends. */
	queuedAgentIds: ReadonlySet<string>;
	/** Agents still waiting for a reply although Pianola closed the question. */
	unansweredAgentIds: ReadonlySet<string>;
	/** Questions Pianola did not record, because it was not watching when they came. */
	earlier: OpenQuestion[];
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

export interface UnaccountedQuestion {
	/** The decision id, for dismissing it. */
	id: string;
	agentId: string;
	tabId: string;
	agentName: string;
	text: string;
	since: number;
}

/** One cause and everybody it stops. Agents behind one sign-in share an entry. */
export interface Stoppage {
	key: string;
	chats: StoppedChat[];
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

/** How far back an unaccounted question is still raised. History keeps showing older ones. */
export const UNACCOUNTED_DAYS = 7;

/**
 * Whether the log leaves open how a high-risk question ended. A prompt held by a
 * running process is left out: it only closes when somebody answers it, and that
 * answer is never written to the chat.
 */
export function logLeavesOpen(record: PianolaDecisionRecord): boolean {
	const { classification, decision, dryRun, lifecycle: life } = record;
	return (
		!dryRun &&
		classification.risk === 'high' &&
		classification.kind !== 'none' &&
		decision.action === 'escalate' &&
		(!life || (closedWithoutAnswer(record) && !life.guard.nativeQuestion))
	);
}

/** Asks to be allowed or told to do something. */
const PERMISSION_RE =
	/^(?:(?:so|ok|okay|now)[, ]+)?(?:(?:should|shall|can|may|could) (?:i|we)\b|(?:do|would) you (?:want|like) (?:me|us) to\b|(?:want me|is it (?:ok|okay|fine)|ok|okay) (?:to|if i|for me to)\b)/i;
/** Opens like a question that yes or no settles. "Can you ..." asks for something else. */
const YES_NO_RE =
	/^(?:is|are|was|were|does|did|has|have|do|should|shall|can|may|could|will|would)\b(?!\s+you\b)/i;
/** Words that make yes or no the wrong shape of answer. */
const OPEN_ENDED_RE = /\b(?:or|which|what|when|where|who|whom|whose|how|why|either|rather)\b/i;

/**
 * Replies to offer as buttons. Only what the agent listed, or yes and no when that
 * is the whole question. On a high-risk step the refusal comes first.
 */
export function choicesFor(text: string, offered: readonly string[], highRisk: boolean): Choice[] {
	if (offered.length > 0) return offered.map((option) => ({ text: option }));
	if (text.split('?').length !== 2) return [];
	const question = stripMarkdown(lastQuestion(text));
	const permission = PERMISSION_RE.test(question);
	if (OPEN_ENDED_RE.test(question) || !(permission || YES_NO_RE.test(question))) return [];
	const no: Choice = { text: permission ? 'No, do not do that' : 'No' };
	const yes: Choice = {
		text: permission ? 'Yes, go ahead' : 'Yes',
		...(highRisk ? { risky: true as const } : {}),
	};
	return highRisk ? [no, yes] : [yes, no];
}

/** The reply on record, when it was refused or nobody knows whether it arrived. */
function earlierReply({
	decision,
	dispatched,
	error,
	lifecycle: life,
}: PianolaDecisionRecord): Pick<OpenQuestion, 'earlierReply'> {
	if (decision.action !== 'auto_answer' || !decision.answer) return {};
	if (life ? life.phase !== 'answer' || life.delivery === 'accepted' : dispatched) return {};
	const from =
		life?.source.kind === 'human' ? 'you' : life?.source.kind === 'manager' ? 'judge' : 'rule';
	return {
		earlierReply: {
			text: decision.answer,
			from,
			fate: !life || life.delivery === 'rejected' ? 'refused' : 'uncertain',
			...(error ? { cause: error } : {}),
		},
	};
}

/** Provider replies are stored as `ai` or, for batch CLIs, `stdout` rows. */
export const isReply = (log: LogEntry): boolean => log.source === 'ai' || log.source === 'stdout';

/** Whether the user wrote in the chat after `since`. */
function repliedSince(tab: AITab, since: number): boolean {
	return tab.logs.some((log) => log.source === 'user' && log.timestamp >= since);
}

/** Whether anybody wrote in the chat after the question recorded at `since`. */
function movedOn(tab: AITab, since: number): boolean {
	return tab.logs.some((log) => (log.source === 'user' || isReply(log)) && log.timestamp > since);
}

/** Everything after the user's last message. */
export function lastTurn(logs: readonly LogEntry[]): readonly LogEntry[] {
	let from = logs.length;
	while (from > 0 && logs[from - 1].source !== 'user') from -= 1;
	return logs.slice(from);
}

/**
 * Reading a turn is the dear part, and a chat at rest keeps its log array. So each
 * chat is read once after it changes, however often everything is looked at.
 */
const turnAsks = new WeakMap<readonly LogEntry[], PianolaClassification>();

/** What the agent's last turn asks, judged the way the watcher judges it. */
export function turnAsk(logs: readonly LogEntry[]): PianolaClassification {
	const known = turnAsks.get(logs);
	if (known) return known;
	const ask = classifyMessages(
		enrichWithAwaitingInput(
			lastTurn(logs).map((log) => ({
				id: log.id,
				role: isReply(log) ? 'assistant' : 'system',
				source: log.source,
				content: log.text,
				timestamp: new Date(log.timestamp).toISOString(),
			}))
		)
	);
	turnAsks.set(logs, ask);
	return ask;
}

/** The agent's last word, unless the user has written since. */
export function lastReply(logs: readonly LogEntry[]): LogEntry | null {
	for (let i = logs.length - 1; i >= 0; i -= 1) {
		const log = logs[i];
		if (log.source === 'user') return null;
		if (isReply(log)) return log;
	}
	return null;
}

/** A question that came while Pianola was not watching is raised this long, or while unread. */
const EARLIER_DAYS = 3;

/** What the badge counts. Questions from before watching began are listed but not counted. */
export const countNeeds = ({ questions, prompts, stopped, unaccounted }: NeedsData): number =>
	questions.length + prompts.length + stopped.length + unaccounted.length;

export function deriveNeeds(
	sessions: readonly Session[],
	decisions: readonly PianolaDecisionRecord[],
	{
		watchedAgentIds = new Set(),
		judgeIds = new Set(),
		signedOutTabIds = new Set(),
		untrackedTabIds = new Set(),
		transcripts = new Map(),
		leftOutIds = new Set(),
		pendingRequests = [],
		unrecordedAfterMs = 0,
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
		/** Agents the user left out. Nothing about them is raised. */
		leftOutIds?: ReadonlySet<string>;
		/** Live permission/question requests waiting on the human, with exact request and tab identity. */
		pendingRequests?: readonly { requestId: string; sessionId: string; tabId?: string }[];
		/**
		 * How long a question may be missing from the log before it counts as unrecorded.
		 * While a watch runs, the next moment brings the record, or a rule's answer.
		 */
		unrecordedAfterMs?: number;
		now?: number;
	} = {}
): NeedsData {
	const inView = sessions.filter((session) => !leftOutIds.has(session.id));
	const byId = new Map(inView.map((session) => [session.id, session]));
	const open = new Map<string, OpenQuestion>();
	const recordedMessages = new Set<string>();
	const queuedAgentIds = new Set<string>();
	const unread = new Map<string, UnreadChat>();
	const withText = (session: Session, tab: AITab): AITab | null => {
		if (!isTranscriptElsewhere(session, tab)) return tab;
		const stored = transcripts.get(tab.id);
		if (stored) return { ...tab, logs: mergeDeferredLogs(stored, tab.logs) };
		unread.set(tab.id, { agentId: session.id, tabId: tab.id });
		return null;
	};

	for (const record of decisions) {
		// A rehearsal or a program tick says nothing about the chat's real question.
		// A turn that asks nothing is still the person's when Pianola left it to them.
		if (
			record.dryRun ||
			(record.classification.kind === 'none' &&
				record.drive?.outcome !== 'person' &&
				!notSent(record))
		)
			continue;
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
		// Answered, but the agent is busy in another chat. Offering it again would send it twice.
		if (session.executionQueue?.some((item) => item.tabId === tab.id)) {
			queuedAgentIds.add(session.parentSessionId ?? session.id);
			continue;
		}
		open.set(record.id, {
			...questionFrom(record, session, tab),
			...earlierReply(record),
			reply: replyRoute(record, untrackedTabIds.has(tab.id)),
			stillAsks: !!withText(session, tab),
		});
	}

	// What can do harm comes first, then whoever has waited longest.
	const questions = [...open.values()].sort(
		(a, b) => Number(b.highRisk) - Number(a.highRisk) || a.since - b.since
	);
	// By chat and wording, newest wins: the same question asked twice is one thing to check.
	const unaccounted = new Map<string, UnaccountedQuestion>();
	for (const record of decisions) {
		const since = Date.parse(record.timestamp);
		if (open.has(record.id) || now - since > UNACCOUNTED_DAYS * 86_400_000) continue;
		if (!logLeavesOpen(record)) continue;
		const session = byId.get(record.agentId);
		const tab = session?.aiTabs?.find((entry) => entry.id === record.tabId);
		if (!session || !tab || session.executionQueue?.some((item) => item.tabId === tab.id)) continue;
		// Unread text proves nothing yet; it is fetched and looked at on the next pass.
		const read = withText(session, tab);
		if (!read || repliedSince(read, since)) continue;
		const text = stripMarkdown(record.classification.questionText ?? record.classification.topic);
		unaccounted.set(`${tab.id}\n${text}`, {
			id: record.id,
			agentId: session.id,
			tabId: tab.id,
			agentName: session.name,
			text,
			since,
		});
	}
	const askingTabs = new Set(questions.map((question) => question.tabId));
	// A question held by a running process also puts its agent in `waiting_input`.
	const holding = new Set(
		questions
			.filter((question) => question.record.lifecycle?.guard.nativeQuestion)
			.map((question) => question.agentId)
	);
	const prompts: WaitingChat[] = [];
	const stopped = new Map<string, Stoppage>();
	const unansweredAgentIds = new Set<string>();
	const earlier: OpenQuestion[] = [];
	for (const session of inView) {
		const watched = watchedAgentIds.has(session.parentSessionId ?? session.id);
		const judges = judgeIds.has(session.id);
		if (watched || judges) {
			const chat =
				stoppedChat(session, judges, signedOutTabIds, withText) ??
				stoppedByPianola(session, decisions);
			if (chat) {
				const key = chat.signedOut ? providerKeyForSession(session) : session.id;
				const known = stopped.get(key);
				if (known) known.chats.push(chat);
				else stopped.set(key, { key, chats: [chat] });
			}
		}
		if (session.isPianola) continue;
		if (!watched) continue;
		if (session.state === 'waiting_input' && !holding.has(session.id)) {
			prompts.push(waitingChatFor(session, withText, pendingRequests));
		}
		for (const tab of visibleAiTabs(session.aiTabs ?? [])) {
			if (tab.state !== 'idle' || askingTabs.has(tab.id)) continue;
			const read = withText(session, tab);
			const last = read && lastReply(read.logs);
			if (!last) continue;
			const classification = turnAsk(read.logs);
			if (classification.kind === 'none') continue;
			if (recordedMessages.has(last.id)) {
				unansweredAgentIds.add(session.parentSessionId ?? session.id);
				continue;
			}
			// An old chat that once ended on a question is history, not a request.
			if (!tab.hasUnread && now - last.timestamp > EARLIER_DAYS * 86_400_000) continue;
			if (now - last.timestamp < unrecordedAfterMs) continue;
			if (session.executionQueue?.some((item) => item.tabId === tab.id)) continue;
			earlier.push({
				...questionFrom(
					{
						id: `chat:${tab.id}:${last.id}`,
						timestamp: new Date(last.timestamp).toISOString(),
						tabId: tab.id,
						agentId: session.id,
						projectPath: session.cwd,
						classification,
						decision: { action: 'escalate', matchedRuleId: null, reason: UNRECORDED_REASON },
						dispatched: false,
						dryRun: false,
					},
					session,
					tab
				),
				reply: 'message',
				stillAsks: true,
				unrecorded: true,
			});
		}
	}
	return {
		questions,
		prompts,
		stopped: [...stopped.values()],
		unaccounted: [...unaccounted.values()].sort((a, b) => a.since - b.since),
		queuedAgentIds,
		unansweredAgentIds,
		earlier,
		unread: [...unread.values()],
	};
}

const UNRECORDED_REASON = 'asked while Pianola was not watching';

function waitingChatFor(
	session: Session,
	withText: (session: Session, tab: AITab) => AITab | null,
	pendingRequests: readonly { requestId: string; sessionId: string; tabId?: string }[]
): WaitingChat {
	const tabs = visibleAiTabs(session.aiTabs ?? []);
	const pending = pendingRequests.find(
		(request) => parseSessionId(request.sessionId).baseSessionId === session.id
	);
	const rawPendingTabId = pending
		? (pending.tabId ?? parseSessionId(pending.sessionId).tabId ?? undefined)
		: undefined;
	const pendingTab = rawPendingTabId
		? tabs.find((entry) => entry.id === rawPendingTabId)
		: undefined;
	const busyTabs = tabs.filter((entry) => entry.state === 'busy');
	// Only attach tabId when the pending request names it or a single busy tab is unambiguous;
	// never guess the first of several busy tabs and switch the user away from the waiting tab.
	const targetTab = pendingTab ?? (busyTabs.length === 1 ? busyTabs[0] : undefined);
	const keyForTab = (tab: AITab): string => {
		const logs = withText(session, tab)?.logs ?? tab.logs;
		const runningTool = [...logs]
			.reverse()
			.find((log) => log.source === 'tool' && log.metadata?.toolState?.status === 'running');
		const latestLog = [...logs].reverse().find((log) => log.source !== 'system');
		const turnStart = tab.thinkingStartTime ?? session.thinkingStartTime ?? 0;
		return `${tab.id}:${turnStart}:${runningTool?.id ?? latestLog?.id ?? ''}`;
	};
	const identity = pending?.requestId
		? `${targetTab?.id ?? rawPendingTabId ?? ''}:${pending.requestId}`
		: targetTab
			? keyForTab(targetTab)
			: busyTabs.length > 0
				? busyTabs.map(keyForTab).join(',')
				: `${session.activeTabId ?? ''}:${session.thinkingStartTime ?? 0}:`;
	const key = `prompt:${session.id}:${identity}`.slice(0, 480);
	return {
		key,
		agentId: session.id,
		...(targetTab ? { tabId: targetTab.id } : {}),
		agentName: session.name,
		text: 'Waiting for a permission or an answer in its chat.',
	};
}

/** What a card says about a question, whichever way Pianola came to know it. */
function questionFrom(
	record: PianolaDecisionRecord,
	session: Session,
	tab: AITab
): Omit<OpenQuestion, 'reply' | 'stillAsks'> {
	const { classification, lifecycle } = record;
	const text = classification.questionText ?? classification.topic;
	const plain = stripMarkdown(text);
	const ask = stripMarkdown(lastQuestion(text));
	const highRisk = classification.risk === 'high';
	return {
		id: record.id,
		record,
		agentId: session.id,
		tabId: tab.id,
		agentName: session.name,
		...(visibleAiTabs(session.aiTabs).length > 1 && tab.name ? { chatName: tab.name } : {}),
		text: plain,
		...(ask && ask !== plain ? { ask } : {}),
		choices: choicesFor(
			text,
			(lifecycle?.guard.nativeQuestion?.options ?? offeredAnswers(text)).map((option) =>
				stripMarkdown(option)
			),
			highRisk
		),
		highRisk,
		since: Date.parse(record.timestamp),
		busyElsewhere: session.state === 'busy' && tab.state !== 'busy',
	};
}

const SAME_FAILURE_MS = 1000;

/**
 * What the agent's newest entry says stopped it, if nobody has moved past that. A CLI
 * may print its refusal just after the error, so what follows that closely is the same
 * failure. No reply comes that fast.
 */
/** The last turn of a chat, when Pianola stopped it itself and nobody wrote there since. */
function stoppedByPianola(
	session: Session,
	decisions: readonly PianolaDecisionRecord[]
): StoppedChat | null {
	for (const tab of session.aiTabs ?? []) {
		const log = [...tab.logs].reverse().find((entry) => entry.source === 'user');
		if (!log?.byPianola) continue;
		const command = decisions.find((record) => record.id === log.byPianola)?.drive?.stopped;
		if (!command) continue;
		return {
			agentId: session.id,
			tabId: tab.id,
			agentName: session.name,
			provider: getAgentDisplayName(session.toolType),
			signedOut: false,
			text: `Pianola stopped it, because it started "${command}". Look whether something already happened.`,
			judges: false,
			since: log.timestamp,
		};
	}
	return null;
}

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
	// A refused answer is the user's to send again, and Pianola proves it goes out once.
	const refused =
		life?.status === 'blocked' && life.phase === 'answer' && life.delivery === 'rejected';
	const tracked = (life?.status === 'waiting_human' || refused) && !untracked;
	// The asking process is still running, so an ordinary message would only queue.
	if (life?.guard.nativeQuestion)
		return tracked && record.classification.risk !== 'high' ? 'tracked' : 'chat';
	return tracked ? 'tracked' : 'message';
}

/** Pianola's own message to an agent that never provably arrived. */
const notSent = ({ drive, lifecycle }: PianolaDecisionRecord): boolean =>
	!!drive && !!lifecycle && ['unknown', 'rejected'].includes(lifecycle.delivery);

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
		if (isAwaitingHuman(record, now)) return !repliedSince(tab, since);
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
