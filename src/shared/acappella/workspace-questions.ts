/**
 * Questions about Maestro itself: "how many unread tabs do I have", "which
 * agents are idle", "do I have any drafts on Backend".
 *
 * A question is read the way the Operator reads a command: with no model, and
 * only when EVERY word is spoken for. The sentence must open by asking (how
 * many, which, who, any), and what is left must be a thing Maestro has (an
 * agent, a tab, a draft), a state it can be in, a place, or a word that carries
 * nothing. "How many tabs does the settings page have" leaves "settings" and
 * "page" over, so it stays a request for an agent.
 *
 * The answer comes from `WorkspaceOverview`, read from the window as the
 * question is asked, which is the read `maestro-cli nav overview` prints.
 */

import { formatCountNoun } from '../formatters';
import {
	cappedNameList,
	overviewTabLabel,
	type OverviewAgent,
	type OverviewTab,
	type WorkspaceOverview,
} from '../workspaceOverview';
import type { RosterAgent } from './protocol';
import { normalizeSpokenPhrase } from './speech-text';

/** What is being counted or named. `chat` is an AI tab; `tab` is any kind. */
export type QuestionSubject =
	| 'agent'
	| 'tab'
	| 'chat'
	| 'terminal'
	| 'browser'
	| 'file'
	| 'message'
	| 'group'
	| 'group-chat';

/** The state it must be in to count. */
export type QuestionState =
	| 'unread'
	| 'working'
	| 'idle'
	| 'error'
	| 'starred'
	| 'bookmarked'
	| 'snoozed'
	| 'draft'
	| 'queued'
	| 'auto-run'
	/** The parent of at least one worktree agent. */
	| 'worktrees';

export interface WorkspaceQuestion {
	/** "How many" wants the number first; "which" wants the names. */
	ask: 'count' | 'list';
	subject: QuestionSubject;
	state?: QuestionState;
	/** One agent only: the one in front, or a roster agent by id. Absent: all of them. */
	on?: 'front' | { sessionId: string };
}

/** A question as a short stable key: `count:tab:unread`, `list:agent:idle`, `count:chat@front`. */
export function workspaceQuestionKey(question: WorkspaceQuestion): string {
	const { ask, subject, state, on } = question;
	const place = on ? `@${on === 'front' ? 'front' : on.sessionId}` : '';
	return `${ask}:${subject}${state ? `:${state}` : ''}${place}`;
}

// ---------------------------------------------------------------------------
// Reading the question
// ---------------------------------------------------------------------------

const LEAD = /^(?:(?:do you know|tell me|show me|give me|let me know)\s+)+/;
const ASK_COUNT =
	/^(?:how many|(?:(?:whats|what is)\s+)?(?:the\s+|a\s+)?(?:number|count) of|count)\s+/;
const ASK_LIST = /^(?:whats|whos|what|which|who|list)\s+/;
/** "Do I have any drafts", "is anyone stuck", "are there any unread tabs". */
const ASK_ANY =
	/^(?:(?:do i have|have i got|are there|is there|are|is|does)\s+)(?:any|anything|anyone|anybody)\s+/;

/** The app itself, which narrows nothing. "The Maestro agent" is an agent, and is left alone. */
const IN_THE_APP = /\s+(?:in|inside|across)\s+(?:all\s+of\s+)?maestro$/;
const ON_FRONT =
	/\s+(?:(?:on|in|for|does|from)\s+)?(?:this|the current|the active)\s+agent(?=\s|$)|\s+here$/;

const SUBJECTS: Record<string, QuestionSubject> = {
	agent: 'agent',
	agents: 'agent',
	tab: 'tab',
	tabs: 'tab',
	chat: 'chat',
	chats: 'chat',
	conversation: 'chat',
	conversations: 'chat',
	terminal: 'terminal',
	terminals: 'terminal',
	browser: 'browser',
	browsers: 'browser',
	file: 'file',
	files: 'file',
	message: 'message',
	messages: 'message',
	group: 'group',
	groups: 'group',
};

/** The kinds "tab" follows: "browser tabs" is browsers, "chat tabs" is chats. */
const TAB_KIND_SUBJECTS: ReadonlySet<QuestionSubject> = new Set([
	'chat',
	'terminal',
	'browser',
	'file',
]);

/**
 * The words that name a state, for every sentence that picks agents or tabs by
 * one: a question here, and a request to many agents (`fleet-request.ts`).
 */
export const QUESTION_STATE_WORDS: Readonly<Record<string, QuestionState>> = {
	unread: 'unread',
	working: 'working',
	busy: 'working',
	running: 'working',
	thinking: 'working',
	active: 'working',
	idle: 'idle',
	free: 'idle',
	error: 'error',
	errors: 'error',
	errored: 'error',
	failed: 'error',
	starred: 'starred',
	bookmarked: 'bookmarked',
	snoozed: 'snoozed',
	draft: 'draft',
	drafts: 'draft',
	unsent: 'draft',
	queued: 'queued',
	autorun: 'auto-run',
	autoruns: 'auto-run',
	worktree: 'worktrees',
	worktrees: 'worktrees',
};

/** Words that carry nothing in a question: its grammar. */
const FILLER = new Set(
	(
		'the a an my i me of do does have has got is are there that with in on ' +
		'any all total altogether overall right now currently still open opened'
	).split(' ')
);

/** The subject a state is about when the sentence names none: "how many are unread". */
function impliedSubject(state: QuestionState): QuestionSubject {
	switch (state) {
		case 'unread':
		case 'starred':
		case 'snoozed':
			return 'tab';
		case 'draft':
		case 'queued':
			return 'message';
		default:
			return 'agent';
	}
}

/** Which states each subject can be in. A pair not listed is not a question this can answer. */
const STATES_OF: Record<QuestionSubject, ReadonlySet<QuestionState>> = {
	agent: new Set<QuestionState>([
		'unread',
		'working',
		'idle',
		'error',
		'starred',
		'bookmarked',
		'snoozed',
		'draft',
		'queued',
		'auto-run',
		'worktrees',
	]),
	tab: new Set<QuestionState>(['unread', 'working', 'idle', 'starred', 'snoozed', 'draft']),
	chat: new Set<QuestionState>(['unread', 'working', 'idle', 'starred', 'snoozed', 'draft']),
	message: new Set<QuestionState>(['unread', 'draft', 'queued']),
	terminal: new Set(),
	browser: new Set(),
	file: new Set(),
	group: new Set(),
	'group-chat': new Set(),
};

/** The place a question names, and the question without it. */
function takePlace(
	text: string,
	roster: readonly RosterAgent[]
): { rest: string; on?: WorkspaceQuestion['on'] } {
	const front = ON_FRONT.exec(text);
	if (front) return { rest: text.replace(ON_FRONT, ''), on: 'front' };

	// The longest name wins, so "on Backend API" is not "on Backend" with a word over.
	const named = roster
		.map((agent) => ({ agent, name: normalizeSpokenPhrase(agent.name) }))
		.filter(({ name }) => name)
		.sort((a, b) => b.name.length - a.name.length);
	for (const { agent, name } of named) {
		// Normalized names are letters, digits and spaces: nothing to escape.
		const place = new RegExp(
			`\\s+(?:on|in|for|does|from)\\s+(?:the\\s+)?${name}(?:\\s+agent)?(?=\\s|$)`
		);
		if (!place.test(text)) continue;
		// Two agents with one name: which one was meant is not this module's guess.
		if (named.filter((other) => other.name === name).length > 1) return { rest: text };
		return { rest: text.replace(place, ''), on: { sessionId: agent.sessionId } };
	}
	return { rest: text };
}

/**
 * The question about Maestro a whole sentence is, or null when it is anything
 * else. `text` is already normalized (`normalizeCommandText()`).
 */
export function matchWorkspaceQuestion(
	text: string,
	roster: readonly RosterAgent[]
): WorkspaceQuestion | null {
	const asked = text.replace(LEAD, '');
	const opening = [
		{ ask: 'count' as const, hit: ASK_COUNT.exec(asked) },
		{ ask: 'count' as const, hit: ASK_ANY.exec(asked) },
		{ ask: 'list' as const, hit: ASK_LIST.exec(asked) },
	].find(({ hit }) => hit);
	if (!opening?.hit) return null;

	// A leading space, so a place that opens what is left is still found whole.
	const body = ` ${asked.slice(opening.hit[0].length)}`.replace(IN_THE_APP, '');
	const { rest, on } = takePlace(body, roster);
	const words = rest
		.replace(/\bgroup chats?\b/g, 'groupchat')
		.replace(/\bauto runs?\b/g, 'autorun')
		.replace(/\bwork trees?\b/g, 'worktrees')
		.split(' ')
		.filter(Boolean);

	let subject: QuestionSubject | undefined;
	let state: QuestionState | undefined;
	for (const word of words) {
		const noun = word === 'groupchat' ? 'group-chat' : SUBJECTS[word];
		if (noun) {
			// "Agents with unread tabs" is about the agents, and "browser tabs" about
			// the browsers: the first noun is the subject and a tab after it adds
			// nothing. Any other second noun is a sentence this cannot explain.
			if (!subject) subject = noun;
			else if (noun !== subject) {
				const partOfAgent = subject === 'agent' && (noun === 'tab' || noun === 'message');
				const partOfKind = noun === 'tab' && TAB_KIND_SUBJECTS.has(subject);
				if (!partOfAgent && !partOfKind) return null;
			}
			continue;
		}
		const named = QUESTION_STATE_WORDS[word];
		if (named) {
			// "How many Auto Runs are running" says one state twice.
			if (state === 'auto-run' && named === 'working') continue;
			if (state && state !== named) return null;
			state = named;
			continue;
		}
		if (!FILLER.has(word)) return null;
	}

	if (!state && !subject) return null;
	// "How many files are there" is about the project. Only an open one is a tab.
	if (subject === 'file' && !/\b(?:tabs?|open)\b/.test(rest)) return null;
	// "How many worktrees are there" counts worktrees, which is no subject here.
	if (!subject && state === 'worktrees') return null;
	subject ??= impliedSubject(state!);
	if (state ? !STATES_OF[subject].has(state) : subject === 'message') return null;
	if (on && (subject === 'agent' || subject === 'group' || subject === 'group-chat')) return null;
	return {
		ask: opening.ask,
		subject,
		...(state ? { state } : {}),
		...(on ? { on } : {}),
	};
}

// ---------------------------------------------------------------------------
// Answering it
// ---------------------------------------------------------------------------

/** The most names said out loud. Past this a list is a thing to look at. */
const MAX_SPOKEN_NAMES = 5;
/** The most names a "how many" is followed by: the number is the answer. */
const MAX_COUNT_NAMES = 3;

/** Whether an agent is in a state. No state is every agent. */
export function agentIsIn(agent: OverviewAgent, state: QuestionState | undefined): boolean {
	switch (state) {
		case undefined:
			return true;
		case 'working':
		case 'idle':
		case 'error':
			return agent.state === state;
		case 'bookmarked':
			return agent.bookmarked === true;
		case 'auto-run':
			return agent.autoRun === true;
		case 'queued':
			return agent.queued > 0;
		case 'worktrees':
			return (agent.worktrees ?? 0) > 0;
		case 'snoozed':
			return agent.snoozed.length > 0;
		case 'unread':
		case 'starred':
		case 'draft':
			return agent.tabs.some((tab) => tabIsIn(tab, state));
	}
}

function tabIsIn(tab: OverviewTab, state: QuestionState | undefined): boolean {
	switch (state) {
		case undefined:
			return true;
		case 'unread':
			return tab.unread === true;
		case 'starred':
			return tab.starred === true;
		case 'draft':
			return tab.draft === true;
		case 'working':
			return tab.working === true;
		case 'idle':
			return tab.kind === 'ai' && tab.working !== true;
		default:
			return false;
	}
}

/** A noun and its plural. */
const plain = (one: string): [one: string, many: string] => [one, `${one}s`];

/** Agents in a state, in words, for one and for many: "agent with worktrees". */
export function agentNoun(state: QuestionState | undefined): [one: string, many: string] {
	switch (state) {
		case undefined:
			return plain('agent');
		case 'error':
			return ['agent with an error', 'agents with an error'];
		case 'auto-run':
			return ['agent on Auto Run', 'agents on Auto Run'];
		case 'worktrees':
			return ['agent with worktrees', 'agents with worktrees'];
		case 'unread':
		case 'starred':
		case 'snoozed':
			return [`agent with ${state} tabs`, `agents with ${state} tabs`];
		case 'draft':
			return ['agent with drafts', 'agents with drafts'];
		case 'queued':
			return ['agent with queued messages', 'agents with queued messages'];
		default:
			return plain(`${state} agent`);
	}
}

/** What is counted, in words, for one and for many. */
function nounFor({ subject, state }: WorkspaceQuestion): [one: string, many: string] {
	if (subject === 'agent') return agentNoun(state);
	if (state === 'draft') return plain('draft');
	if (state === 'queued') return plain('queued message');
	const noun =
		subject === 'group'
			? 'group'
			: subject === 'group-chat'
				? 'group chat'
				: subject === 'chat'
					? 'chat'
					: subject === 'tab' || subject === 'message'
						? 'tab'
						: `${subject} tab`;
	return plain(state ? `${state} ${noun}` : noun);
}

/** The answer to a question, as one line to say. */
export function answerWorkspaceQuestion(
	question: WorkspaceQuestion,
	overview: WorkspaceOverview
): string {
	const { ask, subject, state, on } = question;
	const [one, many] = nounFor(question);
	const said = (count: number, place = ''): string =>
		count === 0 ? `No ${many}${place}` : `${formatCountNoun(count, one, many)}${place}`;
	const nameLimit = ask === 'list' ? MAX_SPOKEN_NAMES : MAX_COUNT_NAMES;
	/** The number, then the names when there are few enough or they were asked for. */
	const withNames = (names: readonly string[], place = ''): string => {
		const list =
			names.length > 0 && (ask === 'list' || names.length <= nameLimit)
				? `: ${cappedNameList(names, nameLimit)}`
				: '';
		return `${said(names.length, place)}${list}.`;
	};

	if (subject === 'group') return withNames(overview.groups);
	if (subject === 'group-chat') return withNames(overview.groupChats);
	if (subject === 'agent') {
		return withNames(
			overview.agents.filter((agent) => agentIsIn(agent, state)).map((agent) => agent.name)
		);
	}

	const onId = on === 'front' ? overview.activeAgentId : on?.sessionId;
	const only = on ? overview.agents.find((agent) => agent.id === onId) : undefined;
	if (on && !only) return on === 'front' ? 'No agent is open.' : 'That agent is gone.';
	const agents = only ? [only] : overview.agents;
	const place = only ? ` on ${only.name}` : '';

	if (state === 'queued') {
		const waiting = agents.filter((agent) => agent.queued > 0);
		const total = waiting.reduce((sum, agent) => sum + agent.queued, 0);
		return `${said(total, place)}${only ? '' : spread(waiting)}.`;
	}

	const found = agents.flatMap((agent) =>
		(state === 'snoozed'
			? agent.snoozed
			: agent.tabs.filter(
					(tab) =>
						(subject === 'tab' ||
							tab.kind === (subject === 'chat' || subject === 'message' ? 'ai' : subject)) &&
						tabIsIn(tab, state)
				)
		).map((tab) => ({ agent, tab }))
	);
	if (ask === 'list') {
		return withNames(
			found.map(({ agent, tab }) =>
				only ? (tab.name ?? 'an unnamed tab') : overviewTabLabel(tab, agent.name)
			),
			place
		);
	}
	const holders = agents.filter((agent) => found.some((entry) => entry.agent === agent));
	return `${said(found.length, place)}${only ? '' : spread(holders)}.`;
}

/** Where a total is: ", on Backend and Docs", or ", on 9 agents" when that is too many to say. */
function spread(agents: readonly OverviewAgent[]): string {
	if (agents.length === 0) return '';
	if (agents.length > MAX_COUNT_NAMES) return `, on ${formatCountNoun(agents.length, 'agent')}`;
	return `, on ${cappedNameList(
		agents.map((agent) => agent.name),
		MAX_COUNT_NAMES
	)}`;
}
