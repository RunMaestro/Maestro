/**
 * Every agent and tab with the state it is in, as the window has it now.
 *
 * The read behind "how many unread tabs do I have": `maestro-cli nav overview`
 * prints it, the voice Operator answers a spoken question from it
 * (`acappella/workspace-questions.ts`), and a voice Brain is shown it. One
 * report for all three, so a number said and a number printed cannot differ.
 *
 * The renderer builds it (`readWorkspaceOverview()`) because unread, drafts and
 * the queue live there; the sessions store on disk lags behind them. Shared
 * because main narrows it on the way through and the CLI prints it.
 */

import { formatCount, formatCountNoun, formatNameList } from './formatters';
import type { StripTabType } from './tabStripMembership';

/** One tab the strip draws a chip for. A state that is absent is off. */
export interface OverviewTab {
	id: string;
	kind: StripTabType;
	/** Null for a chat nobody has named: its id is not something to say. */
	name: string | null;
	unread?: boolean;
	starred?: boolean;
	working?: boolean;
	/** Text or an image waits unsent in its composer. */
	draft?: boolean;
}

export const OVERVIEW_AGENT_STATES = ['idle', 'working', 'connecting', 'error'] as const;
export type OverviewAgentState = (typeof OVERVIEW_AGENT_STATES)[number];

export interface OverviewAgent {
	id: string;
	name: string;
	state: OverviewAgentState;
	bookmarked?: boolean;
	/** An Auto Run is running on it. */
	autoRun?: boolean;
	/** How many worktree agents it is the parent of. Absent: none. */
	worktrees?: number;
	/** The name of the Left Bar group it is in. Absent: ungrouped. */
	group?: string;
	/** Its group is hidden from the Left Bar, so "every agent" does not mean it. */
	parked?: boolean;
	/** Messages waiting in its execution queue. */
	queued: number;
	tabs: OverviewTab[];
	/** Tabs put away until later. They have no chip, so they are not in `tabs`. */
	snoozed: Array<{ id: string; name: string | null }>;
}

export interface WorkspaceOverview {
	activeAgentId: string | null;
	agents: OverviewAgent[];
	groups: string[];
	groupChats: string[];
}

const TAB_KINDS: readonly StripTabType[] = ['ai', 'file', 'browser', 'terminal'];

function records(raw: unknown): Array<Record<string, unknown>> {
	if (!Array.isArray(raw)) return [];
	return raw.filter(
		(entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object'
	);
}

function strings(raw: unknown): string[] {
	return Array.isArray(raw)
		? raw.filter((entry): entry is string => typeof entry === 'string')
		: [];
}

function nameOf(raw: unknown): string | null {
	return typeof raw === 'string' && raw.trim() ? raw : null;
}

/** Narrow what the renderer sent, or undefined when it sent no overview. */
export function normalizeWorkspaceOverview(raw: unknown): WorkspaceOverview | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const r = raw as Record<string, unknown>;
	if (!Array.isArray(r.agents)) return undefined;
	return {
		activeAgentId: typeof r.activeAgentId === 'string' ? r.activeAgentId : null,
		agents: records(r.agents)
			.filter((agent) => typeof agent.id === 'string')
			.map((agent) => ({
				id: agent.id as string,
				name: nameOf(agent.name) ?? 'an unnamed agent',
				state: OVERVIEW_AGENT_STATES.find((state) => state === agent.state) ?? 'idle',
				...(agent.bookmarked === true ? { bookmarked: true } : {}),
				...(agent.autoRun === true ? { autoRun: true } : {}),
				...(typeof agent.worktrees === 'number' && agent.worktrees > 0
					? { worktrees: agent.worktrees }
					: {}),
				...(nameOf(agent.group) ? { group: agent.group as string } : {}),
				...(agent.parked === true ? { parked: true } : {}),
				queued: typeof agent.queued === 'number' && agent.queued > 0 ? agent.queued : 0,
				tabs: records(agent.tabs)
					.filter((tab) => typeof tab.id === 'string')
					.map((tab) => ({
						id: tab.id as string,
						kind: TAB_KINDS.find((kind) => kind === tab.kind) ?? 'ai',
						name: nameOf(tab.name),
						...(tab.unread === true ? { unread: true } : {}),
						...(tab.starred === true ? { starred: true } : {}),
						...(tab.working === true ? { working: true } : {}),
						...(tab.draft === true ? { draft: true } : {}),
					})),
				snoozed: records(agent.snoozed)
					.filter((tab) => typeof tab.id === 'string')
					.map((tab) => ({ id: tab.id as string, name: nameOf(tab.name) })),
			})),
		groups: strings(r.groups),
		groupChats: strings(r.groupChats),
	};
}

/** Names as a prose list, cut at `limit`: "A, B and 3 more". */
export function cappedNameList(names: readonly string[], limit: number): string {
	if (names.length <= limit) return formatNameList(names);
	return formatNameList([...names.slice(0, limit), `${formatCount(names.length - limit)} more`]);
}

/** "Auth bug on Backend": a tab by its name and its agent's. */
export function overviewTabLabel(tab: { name: string | null }, agentName: string): string {
	return `${tab.name ?? 'an unnamed tab'} on ${agentName}`;
}

/** How many names one line of the overview carries before it counts the rest. */
const MAX_LINE_NAMES = 20;

/**
 * The overview as lines: the totals, then who is working, who has an error, and
 * which tabs are unread. `nav overview` prints them and a voice Brain reads them.
 */
export function describeWorkspaceOverview(overview: WorkspaceOverview): string[] {
	const { agents, groups, groupChats } = overview;
	const tabs = agents.flatMap((agent) => agent.tabs.map((tab) => ({ agent, tab })));
	const inState = (state: OverviewAgentState) =>
		agents.filter((agent) => agent.state === state).map((agent) => agent.name);
	const working = inState('working');
	const errors = inState('error');
	const unread = tabs.filter(({ tab }) => tab.unread);
	const withWorktrees = agents.filter((agent) => agent.worktrees).map((agent) => agent.name);
	const count = (list: readonly unknown[]) => formatCount(list.length);
	const queued = agents.reduce((total, agent) => total + agent.queued, 0);
	const named = (title: string, names: readonly string[]) =>
		names.length > 0 ? [`${title}: ${cappedNameList(names, MAX_LINE_NAMES)}`] : [];
	return [
		[
			formatCountNoun(agents.length, 'agent'),
			`${count(working)} working`,
			`${count(errors)} with an error`,
			`${count(agents.filter((agent) => agent.autoRun))} on Auto Run`,
			`${count(agents.filter((agent) => agent.bookmarked))} bookmarked`,
			`${count(withWorktrees)} with worktrees`,
			formatCountNoun(groups.length, 'group'),
			formatCountNoun(groupChats.length, 'group chat'),
		].join(', '),
		[
			formatCountNoun(tabs.length, 'open tab'),
			`${count(unread)} unread`,
			`${count(tabs.filter(({ tab }) => tab.starred))} starred`,
			`${count(agents.flatMap((agent) => agent.snoozed))} snoozed`,
			formatCountNoun(tabs.filter(({ tab }) => tab.draft).length, 'draft'),
			formatCountNoun(queued, 'queued message'),
		].join(', '),
		...named('Working', working),
		...named('With an error', errors),
		...named('With worktrees', withWorktrees),
		...named(
			'Unread',
			unread.map(({ agent, tab }) => overviewTabLabel(tab, agent.name))
		),
	];
}
