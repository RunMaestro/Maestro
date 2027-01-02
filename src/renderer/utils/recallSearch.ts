/**
 * Search (internally Recall) - the pure core behind the all-agents search
 * (Opt+Cmd+F).
 *
 * It widens cross-tab message search (`crossTabSearch.ts`, one agent) to every
 * live agent. It does not match message text itself: each agent's tabs go
 * through `searchTabsMessages()`, and this module adds what a multi-agent search
 * needs on top - the corpus (open tabs, closed tabs that kept their messages,
 * and every tab name History remembers), tab-name hits, the facet rail (group,
 * agent, provider, host, who said it, tab state), the time window, the scope
 * (messages, tabs or both), and newest-first hit lists. Design record:
 * `docs/recall-spec.md`.
 *
 * Kept free of React and store imports so it stays cheap to unit-test; the
 * store reads live in `services/recall.ts`.
 */
import type { AITab, LogEntry, Session } from '../types';
import type { Group } from '../../shared/types';
import type { HistoryTabSummary } from '../../shared/history';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { isQuickChatDailyTab } from '../../shared/quickChatDaily';
import { compileSearchRegex } from '../components/FilePreview/search/queryMatch';
import { searchTabsMessages, type CrossTabSearchMatch } from './crossTabSearch';
import { isAiTabHidden } from './unifiedTabOrderUtils';
import { getTabDisplayName } from './tabHelpers';
import {
	RECALL_SCOPES,
	RECALL_WIRE_FILTER_DIMENSIONS,
	type RecallScope,
	type RecallWireFilterDimension,
	type RecallWireFilters,
} from '../../shared/recallCommands';

/** Most hits gathered before facets are counted. A cap, not a page size. */
export const RECALL_MAX_RAW_MATCHES = 5000;
/** Default number of hits handed back after filtering. */
export const RECALL_DEFAULT_LIMIT = 500;
/** Default number of tab hits handed back after filtering. */
export const RECALL_DEFAULT_TAB_LIMIT = 500;
/** Tabs offered before anything is typed (Jump back in). */
export const RECALL_RECENT_TABS = 8;
/** Opening and closing turns a tab hit carries for its preview, each. */
export const RECALL_TAB_EDGE_TURNS = 2;

const UNGROUPED_KEY = '__ungrouped__';

export const RECALL_FACET_DIMENSIONS = [
	'group',
	'agent',
	'provider',
	'host',
	'speaker',
	'tab',
] as const;
export type RecallFacetDimension = (typeof RECALL_FACET_DIMENSIONS)[number];

/** Rail headings, in rail order. */
export const RECALL_FACET_LABELS: Record<RecallFacetDimension, string> = {
	group: 'Groups',
	agent: 'Agents',
	provider: 'Provider',
	host: 'Host',
	speaker: 'Who said it',
	tab: 'Tab',
};

export type RecallFacetState = 'include' | 'exclude';
/** Per dimension, the facet values the user set. A value absent from the map is clear. */
export type RecallFacetFilters = Partial<
	Record<RecallFacetDimension, Record<string, RecallFacetState>>
>;

export type RecallSpeaker = 'user' | 'agent' | 'thinking' | 'tool' | 'error' | 'other';
/** What each speaker is called on a row, in the rail, and on the wire (`maestro-cli recall`). */
export const RECALL_SPEAKER_LABELS: Record<RecallSpeaker, string> = {
	user: 'You',
	agent: 'Agent',
	thinking: 'Thinking',
	tool: 'Tool',
	error: 'Error',
	other: 'Other',
};
const SPEAKER_ORDER: RecallSpeaker[] = ['user', 'agent', 'thinking', 'tool', 'error', 'other'];

/**
 * Where a tab stands: open, in the closed-tab stack (reopens in place), or known
 * only from History (reopens from its provider session).
 */
export type RecallTabState = 'open' | 'closed' | 'history';
export const RECALL_TAB_STATE_LABELS: Record<RecallTabState, string> = {
	open: 'Open',
	closed: 'Closed',
	history: 'History',
};
const TAB_STATE_ORDER: RecallTabState[] = ['open', 'closed', 'history'];

export { RECALL_SCOPES, type RecallScope };
export const RECALL_SCOPE_LABELS: Record<RecallScope, string> = {
	all: 'All',
	messages: 'Messages',
	tabs: 'Tabs',
};

/** One tab of the corpus. Closed tabs come from the agent's closed-tab stack. */
export interface RecallCorpusTab {
	tab: AITab;
	state: 'open' | 'closed';
}

/** One agent of the corpus, with every label a facet or a row needs. */
export interface RecallCorpusAgent {
	agentId: string;
	agentName: string;
	groupKey: string;
	groupLabel: string;
	provider: string;
	providerLabel: string;
	hostKey: string;
	hostLabel: string;
	tabs: RecallCorpusTab[];
	/** Named conversations History remembers that no open or closed tab holds. */
	historyTabs: HistoryTabSummary[];
}

/** Where an agent's conversation runs, for the Host facet. */
export interface RecallHostInfo {
	key: string;
	label: string;
}

export const RECALL_LOCAL_HOST: RecallHostInfo = { key: 'local', label: 'Local' };

/** One matching message, with everything the row, the preview and a jump need. */
export interface RecallHit extends CrossTabSearchMatch {
	kind: 'message';
	/** `agentId:tabId:logId`, unique across the result. */
	key: string;
	agentId: string;
	agentName: string;
	tabId: string;
	tabName: string;
	starred: boolean;
	/** The tab is in the closed-tab stack; a jump reopens it first. */
	closed: boolean;
	tabState: RecallTabState;
	/** Provider session id of the tab, or null before its first turn. */
	agentSessionId: string | null;
	/** Full message text, for the preview pane and Copy message. */
	text: string;
	groupKey: string;
	groupLabel: string;
	provider: string;
	providerLabel: string;
	hostKey: string;
	hostLabel: string;
	speaker: RecallSpeaker;
	/** Closeness to the query, from a search by meaning. Absent on a text hit. */
	score?: number;
}

/**
 * One transcript turn a search by meaning found, best first in its list. The
 * matching is done elsewhere (the embedding index in the main process); this
 * module only places the turn in the corpus.
 */
export interface RecallRankedMatch {
	agentId: string;
	tabId: string;
	logId: string;
	score?: number;
	/** The passage that matched. */
	snippet: string;
}

/** One line of a tab hit's preview: a message, or a History synopsis. */
export interface RecallTabTurn {
	id: string;
	/** You, Agent, or Synopsis (a History entry's summary). */
	label: string;
	text: string;
	timestamp: number;
}

/** One tab whose name matches, with everything its row, preview and open need. */
export interface RecallTabHit {
	kind: 'tab';
	/** `agentId:tab:<tabId>` or `agentId:session:<agentSessionId>`, unique across the result. */
	key: string;
	agentId: string;
	agentName: string;
	/** The tab's id, or null for a tab known only from History. */
	tabId: string | null;
	agentSessionId: string | null;
	tabName: string;
	/** First match in `tabName`, [start, end). */
	range: [number, number];
	starred: boolean;
	tabState: RecallTabState;
	firstTimestamp: number;
	/** Last activity; what the list sorts by and the time window reads. */
	timestamp: number;
	/** Messages in the tab, or History entries for a History-only tab. */
	turnCount: number;
	/** The opening turns, oldest first. */
	first: RecallTabTurn[];
	/** The closing turns not already in `first`, oldest first. */
	last: RecallTabTurn[];
	/** Every turn, oldest first, to expand the gap; null when only History's ends are known. */
	turns: RecallTabTurn[] | null;
	groupKey: string;
	groupLabel: string;
	provider: string;
	providerLabel: string;
	hostKey: string;
	hostLabel: string;
}

/** A tab offered before anything is typed: enough to draw its row and open it. */
export type RecallRecentTab = Pick<
	RecallTabHit,
	| 'key'
	| 'agentId'
	| 'agentName'
	| 'tabId'
	| 'agentSessionId'
	| 'tabName'
	| 'tabState'
	| 'timestamp'
>;

/** A message hit or a tab hit: what the facets, the scope and the time window count. */
export type RecallItem = RecallHit | RecallTabHit;

/** One point of the time strip: when a hit happened and what kind it is. */
export interface RecallTimelinePoint {
	timestamp: number;
	kind: 'user' | 'agent' | 'tab';
}

export interface RecallFacetValue {
	value: string;
	label: string;
	/** Matches with this value once the OTHER dimensions' filters apply. */
	count: number;
	state?: RecallFacetState;
}

export interface RecallSearchResult {
	/** Message hits that pass every filter and the scope, newest first, capped at `limit`. */
	hits: RecallHit[];
	/** Message hits that pass every filter and the scope, before `limit`. */
	totalMatches: number;
	/** Tab hits that pass every filter and the scope, newest first, capped at `tabLimit`. */
	tabHits: RecallTabHit[];
	/** Tab hits that pass every filter and the scope, before `tabLimit`. */
	totalTabMatches: number;
	/** Hits per scope chip once every filter and the time window apply. */
	scopeCounts: Record<RecallScope, number>;
	/** Hits that pass every filter and the scope, ignoring the time window: the strip's bars. */
	timeline: RecallTimelinePoint[];
	/** True when a cap dropped matches (the raw cap or `limit`). */
	truncated: boolean;
	/** Friendly message when regex mode got an invalid pattern. */
	error: string | null;
	facets: Record<RecallFacetDimension, RecallFacetValue[]>;
	/** Agents in the corpus, so the empty state can say what was searched. */
	agentCount: number;
}

export interface RecallSearchOptions {
	regex?: boolean;
	caseSensitive?: boolean;
	filters?: RecallFacetFilters;
	/** Only these agents (the CLI's `--agent`). */
	agentIds?: string[];
	/** Messages, tabs, or both (default). */
	scope?: RecallScope;
	/** Only hits at or after this time (epoch ms). A tab passes when its activity overlaps the window. */
	since?: number;
	/** Only hits at or before this time (epoch ms). */
	until?: number;
	limit?: number;
	tabLimit?: number;
}

function emptyFacets(): Record<RecallFacetDimension, RecallFacetValue[]> {
	return { group: [], agent: [], provider: [], host: [], speaker: [], tab: [] };
}

function emptyResult(error: string | null, agentCount: number): RecallSearchResult {
	return {
		hits: [],
		totalMatches: 0,
		tabHits: [],
		totalTabMatches: 0,
		scopeCounts: { all: 0, messages: 0, tabs: 0 },
		timeline: [],
		truncated: false,
		error,
		facets: emptyFacets(),
		agentCount,
	};
}

export function speakerOf(source: LogEntry['source']): RecallSpeaker {
	switch (source) {
		case 'user':
			return 'user';
		// An agent's streamed answer lands in its AI tab as `stdout`; `ai` is the
		// single-entry form (cross-agent replies, the wizard). Both are the agent.
		case 'ai':
		case 'stdout':
			return 'agent';
		case 'thinking':
			return 'thinking';
		case 'tool':
			return 'tool';
		case 'error':
		case 'stderr':
			return 'error';
		default:
			return 'other';
	}
}

/**
 * An agent's open tabs that hold the user's own conversations: every visible one,
 * and Quick Chat's daily tabs, which stay hidden until the user opens them.
 */
export function searchableAiTabs(tabs: AITab[] | undefined): AITab[] {
	return (tabs ?? []).filter((tab) => !isAiTabHidden(tab) || isQuickChatDailyTab(tab));
}

/**
 * Build the corpus from the session store. Searches the user's conversations:
 * open AI tabs (not hidden consult tabs, which hold agent-to-agent chatter), plus AI
 * tabs in the closed-tab stack (their names always, their messages while they
 * keep them), plus the named conversations History remembers that neither of
 * those holds (`historyTabsFor`, names and synopses only).
 *
 * Callers pass live agents only (`filterLiveAgents()`), so a dormant Pianola
 * never reaches the corpus.
 */
export function buildRecallCorpus(
	sessions: Session[],
	groups: Group[],
	hostInfoFor: (session: Session) => RecallHostInfo = () => RECALL_LOCAL_HOST,
	historyTabsFor: (agentId: string) => readonly HistoryTabSummary[] = () => []
): RecallCorpusAgent[] {
	const groupNames = new Map(groups.map((g) => [g.id, g.name]));
	return sessions.map((session) => {
		const open = searchableAiTabs(session.aiTabs);
		const openIds = new Set((session.aiTabs ?? []).map((t) => t.id));
		const tabs: RecallCorpusTab[] = open.map((tab) => ({ tab, state: 'open' }));
		for (const entry of session.unifiedClosedTabHistory ?? []) {
			if (entry.type !== 'ai') continue;
			if (openIds.has(entry.tab.id)) continue;
			tabs.push({ tab: entry.tab, state: 'closed' });
			openIds.add(entry.tab.id);
		}
		// A conversation an open or closed tab holds is that tab, not a History tab.
		const heldSessions = new Set(
			[...(session.aiTabs ?? []), ...tabs.map((t) => t.tab)]
				.map((tab) => tab.agentSessionId)
				.filter((id): id is string => !!id)
		);
		const historyTabs = historyTabsFor(session.id).filter(
			(summary) => !heldSessions.has(summary.agentSessionId)
		);
		const groupName = session.groupId ? groupNames.get(session.groupId) : undefined;
		const host = hostInfoFor(session);
		return {
			agentId: session.id,
			agentName: session.name,
			groupKey: groupName ? (session.groupId as string) : UNGROUPED_KEY,
			groupLabel: groupName ?? 'Ungrouped',
			provider: session.toolType,
			providerLabel: getAgentDisplayName(session.toolType),
			hostKey: host.key,
			hostLabel: host.label,
			tabs,
			historyTabs,
		};
	});
}

/** The item's value in one facet dimension, or null when the dimension says nothing about it. */
function facetValueOf(hit: RecallItem, dimension: RecallFacetDimension): string | null {
	switch (dimension) {
		case 'group':
			return hit.groupKey;
		case 'agent':
			return hit.agentId;
		case 'provider':
			return hit.provider;
		case 'host':
			return hit.hostKey;
		case 'speaker':
			// A tab name has no speaker: Who said it neither counts nor drops tab hits.
			return hit.kind === 'message' ? hit.speaker : null;
		case 'tab':
			return hit.tabState;
	}
}

function facetLabelOf(hit: RecallItem, dimension: RecallFacetDimension): string {
	switch (dimension) {
		case 'group':
			return hit.groupLabel;
		case 'agent':
			return hit.agentName;
		case 'provider':
			return hit.providerLabel;
		case 'host':
			return hit.hostLabel;
		case 'speaker':
			return hit.kind === 'message' ? RECALL_SPEAKER_LABELS[hit.speaker] : '';
		case 'tab':
			return RECALL_TAB_STATE_LABELS[hit.tabState];
	}
}

/** Whether `value` passes one dimension: in its include set (when it has one) and not excluded. */
function passesDimension(
	filters: RecallFacetFilters,
	dimension: RecallFacetDimension,
	value: string
): boolean {
	const states = filters[dimension];
	if (!states) return true;
	let hasInclude = false;
	for (const state of Object.values(states)) {
		if (state === 'include') {
			hasInclude = true;
			break;
		}
	}
	const own = states[value];
	if (own === 'exclude') return false;
	return !hasInclude || own === 'include';
}

function passesAll(
	hit: RecallItem,
	filters: RecallFacetFilters,
	skip?: RecallFacetDimension
): boolean {
	for (const dimension of RECALL_FACET_DIMENSIONS) {
		if (dimension === skip) continue;
		const value = facetValueOf(hit, dimension);
		if (value !== null && !passesDimension(filters, dimension, value)) return false;
	}
	return true;
}

/** Whether an item falls in the time window. A tab passes when its activity overlaps it. */
function passesTime(hit: RecallItem, since?: number, until?: number): boolean {
	const start = hit.kind === 'tab' ? hit.firstTimestamp : hit.timestamp;
	const end = hit.timestamp;
	if (since !== undefined && end < since) return false;
	if (until !== undefined && start > until) return false;
	return true;
}

function passesScope(hit: RecallItem, scope: RecallScope): boolean {
	if (scope === 'all') return true;
	return scope === 'tabs' ? hit.kind === 'tab' : hit.kind === 'message';
}

/** A log entry as a preview turn, or null for what a preview skips (tools, thinking, empty). */
function logTurn(log: LogEntry): RecallTabTurn | null {
	const speaker = speakerOf(log.source);
	if (speaker !== 'user' && speaker !== 'agent') return null;
	const text = log.text?.trim();
	if (!text) return null;
	return { id: log.id, label: RECALL_SPEAKER_LABELS[speaker], text, timestamp: log.timestamp };
}

/** Split turns into the opening and closing `edge` of each, never repeating one. */
function edgeTurns(
	turns: RecallTabTurn[],
	edge: number
): { first: RecallTabTurn[]; last: RecallTabTurn[] } {
	const first = turns.slice(0, Math.min(edge, turns.length));
	const lastCount = Math.min(edge, turns.length - first.length);
	return { first, last: turns.slice(turns.length - lastCount) };
}

/** First match of `regex` in `text` as [start, end), or null. Zero-length matches do not count. */
function firstMatchRange(regex: RegExp, text: string): [number, number] | null {
	regex.lastIndex = 0;
	let m = regex.exec(text);
	while (m && m[0].length === 0) {
		regex.lastIndex++;
		m = regex.exec(text);
	}
	regex.lastIndex = 0;
	return m ? [m.index, m.index + m[0].length] : null;
}

type AgentLabels = Pick<
	RecallTabHit,
	| 'agentId'
	| 'agentName'
	| 'groupKey'
	| 'groupLabel'
	| 'provider'
	| 'providerLabel'
	| 'hostKey'
	| 'hostLabel'
>;

function agentLabels(agent: RecallCorpusAgent): AgentLabels {
	return {
		agentId: agent.agentId,
		agentName: agent.agentName,
		groupKey: agent.groupKey,
		groupLabel: agent.groupLabel,
		provider: agent.provider,
		providerLabel: agent.providerLabel,
		hostKey: agent.hostKey,
		hostLabel: agent.hostLabel,
	};
}

/** Every tab of one agent whose name matches: open and closed tabs, then History's. */
function matchAgentTabs(agent: RecallCorpusAgent, regex: RegExp): RecallTabHit[] {
	const labels = agentLabels(agent);
	const hits: RecallTabHit[] = [];
	for (const { tab, state } of agent.tabs) {
		// An unnamed tab shows its session id; that is not a name anyone searches for.
		if (!tab.name?.trim()) continue;
		const tabName = getTabDisplayName(tab);
		const range = firstMatchRange(regex, tabName);
		if (!range) continue;
		// Oldest first, whatever order the store kept them in (a stable sort keeps ties).
		const turns = (tab.logs ?? [])
			.map(logTurn)
			.filter((turn): turn is RecallTabTurn => turn !== null)
			.sort((a, b) => a.timestamp - b.timestamp);
		const timestamps = (tab.logs ?? []).map((log) => log.timestamp).filter((t) => t > 0);
		const created = tab.createdAt ?? 0;
		const firstTimestamp = timestamps.length ? Math.min(...timestamps) : created;
		const lastTimestamp = timestamps.length ? Math.max(...timestamps) : created;
		hits.push({
			kind: 'tab',
			key: `${agent.agentId}:tab:${tab.id}`,
			...labels,
			tabId: tab.id,
			agentSessionId: tab.agentSessionId ?? null,
			tabName,
			range,
			starred: tab.starred === true,
			tabState: state,
			firstTimestamp,
			timestamp: lastTimestamp,
			turnCount: turns.length,
			...edgeTurns(turns, RECALL_TAB_EDGE_TURNS),
			turns,
		});
	}
	for (const summary of agent.historyTabs) {
		const range = firstMatchRange(regex, summary.name);
		if (!range) continue;
		const synopsis = (t: HistoryTabSummary['first'][number], i: number): RecallTabTurn => ({
			id: `${summary.agentSessionId}:${t.timestamp}:${i}`,
			label: 'Synopsis',
			text: t.summary,
			timestamp: t.timestamp,
		});
		hits.push({
			kind: 'tab',
			key: `${agent.agentId}:session:${summary.agentSessionId}`,
			...labels,
			tabId: null,
			agentSessionId: summary.agentSessionId,
			tabName: summary.name,
			range,
			starred: false,
			tabState: 'history',
			firstTimestamp: summary.firstTimestamp,
			timestamp: summary.lastTimestamp,
			turnCount: summary.entryCount,
			first: summary.first.map(synopsis),
			last: summary.last.map((t, i) => synopsis(t, i + summary.first.length)),
			turns: null,
		});
	}
	return hits;
}

/**
 * The tabs with the newest activity across the corpus, newest first: open,
 * closed and History alike. A blank tab (never named, never used) is left out,
 * and so is `except`, the tab the user is already in.
 */
export function recentRecallTabs(
	corpus: RecallCorpusAgent[],
	options: { limit?: number; except?: { agentId: string; tabId: string } } = {}
): RecallRecentTab[] {
	const { limit = RECALL_RECENT_TABS, except } = options;
	const recent: RecallRecentTab[] = [];
	for (const agent of corpus) {
		const { agentId, agentName } = agent;
		for (const { tab, state } of agent.tabs) {
			if (except && except.agentId === agentId && except.tabId === tab.id) continue;
			if (!tab.name?.trim() && !tab.agentSessionId && !tab.logs?.length) continue;
			let timestamp = 0;
			for (const log of tab.logs ?? []) timestamp = Math.max(timestamp, log.timestamp);
			timestamp ||= tab.createdAt ?? 0;
			if (timestamp <= 0) continue;
			recent.push({
				key: `${agentId}:tab:${tab.id}`,
				agentId,
				agentName,
				tabId: tab.id,
				agentSessionId: tab.agentSessionId ?? null,
				tabName: getTabDisplayName(tab),
				tabState: state,
				timestamp,
			});
		}
		for (const summary of agent.historyTabs) {
			recent.push({
				key: `${agentId}:session:${summary.agentSessionId}`,
				agentId,
				agentName,
				tabId: null,
				agentSessionId: summary.agentSessionId,
				tabName: summary.name,
				tabState: 'history',
				timestamp: summary.lastTimestamp,
			});
		}
	}
	return recent.sort((a, b) => b.timestamp - a.timestamp).slice(0, limit);
}

function sortFacetValues(dimension: RecallFacetDimension, values: RecallFacetValue[]): void {
	if (dimension === 'speaker') {
		values.sort(
			(a, b) =>
				SPEAKER_ORDER.indexOf(a.value as RecallSpeaker) -
				SPEAKER_ORDER.indexOf(b.value as RecallSpeaker)
		);
		return;
	}
	if (dimension === 'tab') {
		values.sort(
			(a, b) =>
				TAB_STATE_ORDER.indexOf(a.value as RecallTabState) -
				TAB_STATE_ORDER.indexOf(b.value as RecallTabState)
		);
		return;
	}
	values.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/** What a message hit carries from its tab, whichever search found it. */
function tabLabels(
	agent: RecallCorpusAgent,
	{ tab, state }: RecallCorpusTab
): AgentLabels &
	Pick<RecallHit, 'tabId' | 'tabName' | 'starred' | 'closed' | 'tabState' | 'agentSessionId'> {
	return {
		...agentLabels(agent),
		tabId: tab.id,
		tabName: getTabDisplayName(tab),
		starred: tab.starred === true,
		closed: state === 'closed',
		tabState: state,
		agentSessionId: tab.agentSessionId ?? null,
	};
}

/** The agents a search covers: all of them, or only the ones named. */
function agentsInScope(corpus: RecallCorpusAgent[], agentIds?: string[]): RecallCorpusAgent[] {
	return agentIds?.length ? corpus.filter((a) => agentIds.includes(a.agentId)) : corpus;
}

/**
 * Search every agent of the corpus. One message hit per matching message (its
 * first match), like cross-tab search: the jump lands on the message and the
 * tab's Find bar steps through repeats. One tab hit per tab whose name matches.
 *
 * Counting order: facet counts and scope counts read every filter and the time
 * window; the time strip reads every filter and the scope but not the window
 * (so the bars outside a window stay visible to drag back to).
 */
export function searchRecall(
	corpus: RecallCorpusAgent[],
	query: string,
	options: RecallSearchOptions = {}
): RecallSearchResult {
	const agents = agentsInScope(corpus, options.agentIds);
	const trimmed = query.trim();
	if (!trimmed) return emptyResult(null, agents.length);

	// Validate once so an invalid pattern reports even when the corpus is empty.
	const compiled = compileSearchRegex(trimmed, {
		regex: options.regex,
		caseSensitive: options.caseSensitive,
	});
	if (!compiled.regex) return emptyResult(compiled.error, agents.length);

	// Keep the NEWEST matches under the cap. Each tab is scanned newest first with the
	// cap as its own limit, and the pool is cut back to the cap (newest first) whenever
	// it doubles, so neither store order nor a busy early agent decides what survives.
	const raw: RecallHit[] = [];
	let truncated = false;
	const trimToCap = () => {
		if (raw.length <= RECALL_MAX_RAW_MATCHES) return;
		raw.sort((a, b) => b.timestamp - a.timestamp);
		raw.length = RECALL_MAX_RAW_MATCHES;
		truncated = true;
	};
	const tabPool: RecallTabHit[] = [];
	for (const agent of agents) {
		tabPool.push(...matchAgentTabs(agent, compiled.regex));
		for (const corpusTab of agent.tabs) {
			if (!corpusTab.tab.logs?.length) continue;
			const labels = tabLabels(agent, corpusTab);
			const result = searchTabsMessages([corpusTab.tab], trimmed, {
				regex: options.regex,
				caseSensitive: options.caseSensitive,
				maxPerTab: RECALL_MAX_RAW_MATCHES,
				maxTotal: RECALL_MAX_RAW_MATCHES,
				newestFirst: true,
			});
			if (result.truncated) truncated = true;
			const tabResult = result.tabs[0];
			if (!tabResult) continue;
			const logs = new Map((corpusTab.tab.logs ?? []).map((log) => [log.id, log]));
			for (const match of tabResult.matches) {
				raw.push({
					...match,
					kind: 'message',
					key: `${agent.agentId}:${tabResult.tabId}:${match.logId}`,
					...labels,
					text: logs.get(match.logId)?.text ?? match.snippet,
					speaker: speakerOf(match.source),
				});
			}
			if (raw.length >= RECALL_MAX_RAW_MATCHES * 2) trimToCap();
		}
	}
	trimToCap();

	const newestFirst = (a: RecallItem, b: RecallItem) => b.timestamp - a.timestamp;
	raw.sort(newestFirst);
	tabPool.sort(newestFirst);
	return narrowRecall(raw, tabPool, options, { truncated, agentCount: agents.length });
}

/**
 * The turns a search by meaning found, as Search results: the same hits, facets,
 * scopes and time strip a text search gives, in the order of `matches` (best
 * first) instead of newest first. A turn whose message is no longer in the
 * corpus is dropped, because there is nothing to preview or jump to. Tab names
 * are not searched by meaning, so there are no tab hits.
 */
export function rankedRecall(
	corpus: RecallCorpusAgent[],
	matches: RecallRankedMatch[],
	options: Omit<RecallSearchOptions, 'regex' | 'caseSensitive'> = {}
): RecallSearchResult {
	const agents = agentsInScope(corpus, options.agentIds);
	const byAgent = new Map(agents.map((agent) => [agent.agentId, agent]));
	const hits: RecallHit[] = [];
	for (const match of matches) {
		const agent = byAgent.get(match.agentId);
		const corpusTab = agent?.tabs.find(({ tab }) => tab.id === match.tabId);
		const log = corpusTab?.tab.logs?.find(({ id }) => id === match.logId);
		if (!agent || !corpusTab || !log) continue;
		hits.push({
			kind: 'message',
			key: `${match.agentId}:${match.tabId}:${match.logId}`,
			...tabLabels(agent, corpusTab),
			logId: log.id,
			timestamp: log.timestamp,
			source: log.source,
			speaker: speakerOf(log.source),
			text: log.text,
			snippet: match.snippet,
			range: [0, 0],
			truncatedStart: false,
			truncatedEnd: false,
			matchCount: 0,
			score: match.score,
		});
	}
	return narrowRecall(hits, [], options, { truncated: false, agentCount: agents.length });
}

/**
 * Apply the facets, the time window, the scope and the limits to matches that
 * are already in display order, and count what the rail, the chips and the time
 * strip show. Shared by both searches, so they narrow the same way.
 */
function narrowRecall(
	messageHits: RecallHit[],
	tabHits: RecallTabHit[],
	options: RecallSearchOptions,
	found: { truncated: boolean; agentCount: number }
): RecallSearchResult {
	const filters = options.filters ?? {};
	const scope = options.scope ?? 'all';
	const { since, until } = options;
	const limit = options.limit ?? RECALL_DEFAULT_LIMIT;
	const tabLimit = options.tabLimit ?? RECALL_DEFAULT_TAB_LIMIT;

	const pool: RecallItem[] = [...messageHits, ...tabHits];
	const inWindow = pool.filter((item) => passesTime(item, since, until));

	// Facet counts follow the scope: the rail describes what the list can show.
	const facets = emptyFacets();
	const facetPool = inWindow.filter((item) => passesScope(item, scope));
	for (const dimension of RECALL_FACET_DIMENSIONS) {
		const states = filters[dimension] ?? {};
		const values = new Map<string, RecallFacetValue>();
		for (const item of facetPool) {
			const value = facetValueOf(item, dimension);
			if (value === null) continue;
			let entry = values.get(value);
			if (!entry) {
				entry = { value, label: facetLabelOf(item, dimension), count: 0 };
				if (states[value]) entry.state = states[value];
				values.set(value, entry);
			}
			if (passesAll(item, filters, dimension)) entry.count++;
		}
		const list = [...values.values()];
		sortFacetValues(dimension, list);
		facets[dimension] = list;
	}

	const filtered = inWindow.filter((item) => passesAll(item, filters));
	const scopeCounts: Record<RecallScope, number> = { all: filtered.length, messages: 0, tabs: 0 };
	for (const item of filtered) {
		if (item.kind === 'tab') scopeCounts.tabs++;
		else scopeCounts.messages++;
	}

	const timeline: RecallTimelinePoint[] = [];
	for (const item of pool) {
		if (!passesScope(item, scope) || !passesAll(item, filters)) continue;
		timeline.push({
			timestamp: item.timestamp,
			kind: item.kind === 'tab' ? 'tab' : item.speaker === 'user' ? 'user' : 'agent',
		});
	}

	const messages =
		scope === 'tabs' ? [] : filtered.filter((i): i is RecallHit => i.kind === 'message');
	const tabs =
		scope === 'messages' ? [] : filtered.filter((i): i is RecallTabHit => i.kind === 'tab');

	return {
		hits: messages.slice(0, limit),
		totalMatches: messages.length,
		tabHits: tabs.slice(0, tabLimit),
		totalTabMatches: tabs.length,
		scopeCounts,
		timeline,
		truncated: found.truncated || messages.length > limit || tabs.length > tabLimit,
		error: null,
		facets,
		agentCount: found.agentCount,
	};
}

/** Every value a wire filter dimension can take, with the names a caller may type for it. */
function wireFilterChoices(
	corpus: RecallCorpusAgent[],
	dimension: RecallWireFilterDimension
): Map<string, string> {
	// value -> label, in a stable order for the "Known:" list.
	const choices = new Map<string, string>();
	switch (dimension) {
		case 'group':
			for (const a of corpus) choices.set(a.groupKey, a.groupLabel);
			break;
		case 'provider':
			for (const a of corpus) choices.set(a.provider, a.providerLabel);
			break;
		case 'host':
			for (const a of corpus) choices.set(a.hostKey, a.hostLabel);
			break;
		case 'speaker':
			for (const speaker of SPEAKER_ORDER) choices.set(speaker, RECALL_SPEAKER_LABELS[speaker]);
			break;
		case 'tab':
			for (const state of TAB_STATE_ORDER) choices.set(state, RECALL_TAB_STATE_LABELS[state]);
			break;
	}
	return choices;
}

/**
 * Filters a caller typed (`maestro-cli recall search --filter group=Work`) ->
 * the facet filters the modal's rail sets. A value matches a facet's id or its
 * label, ignoring case. A name that matches nothing is an error naming the
 * known values, so a typo never silently searches everything.
 */
export function resolveRecallWireFilters(
	corpus: RecallCorpusAgent[],
	wire: RecallWireFilters | undefined
): { ok: true; filters: RecallFacetFilters } | { ok: false; error: string } {
	const filters: RecallFacetFilters = {};
	if (!wire) return { ok: true, filters };
	for (const dimension of RECALL_WIRE_FILTER_DIMENSIONS) {
		const entry = wire[dimension];
		if (!entry) continue;
		const choices = wireFilterChoices(corpus, dimension);
		const states: Record<string, RecallFacetState> = {};
		const sides: Array<[string[] | undefined, RecallFacetState]> = [
			[entry.include, 'include'],
			[entry.exclude, 'exclude'],
		];
		for (const [names, state] of sides) {
			for (const name of names ?? []) {
				const wanted = name.trim().toLowerCase();
				const value = [...choices].find(
					([key, label]) => key.toLowerCase() === wanted || label.toLowerCase() === wanted
				)?.[0];
				if (value === undefined) {
					const known = [...new Set(choices.values())].join(', ') || 'none';
					return { ok: false, error: `No ${dimension} matches "${name}". Known: ${known}.` };
				}
				states[value] = state;
			}
		}
		if (Object.keys(states).length) filters[dimension] = states;
	}
	return { ok: true, filters };
}

/** The next state when the user clicks a facet row: include, exclude, clear. */
export function nextFacetState(state: RecallFacetState | undefined): RecallFacetState | undefined {
	if (!state) return 'include';
	if (state === 'include') return 'exclude';
	return undefined;
}

/** Filters with one facet value moved to its next state. Returns a new object. */
export function cycleFacetFilter(
	filters: RecallFacetFilters,
	dimension: RecallFacetDimension,
	value: string
): RecallFacetFilters {
	const states = { ...(filters[dimension] ?? {}) };
	const next = nextFacetState(states[value]);
	if (next) states[value] = next;
	else delete states[value];
	const result: RecallFacetFilters = { ...filters };
	if (Object.keys(states).length) result[dimension] = states;
	else delete result[dimension];
	return result;
}

/** True when any facet is set, so the rail can offer Clear all. */
export function hasFacetFilters(filters: RecallFacetFilters): boolean {
	return RECALL_FACET_DIMENSIONS.some((d) => Object.keys(filters[d] ?? {}).length > 0);
}
