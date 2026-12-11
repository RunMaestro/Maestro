/**
 * Recall - the pure core behind the all-agents message search (Opt+Cmd+Shift+A).
 *
 * Recall widens cross-tab search (`crossTabSearch.ts`, one agent) to every live
 * agent. It does not match text itself: each agent's tabs go through
 * `searchTabsMessages()`, and this module adds what a multi-agent search needs on
 * top - the corpus (open tabs plus closed tabs that kept their messages), the
 * facet rail (group, agent, provider, host, who said it, when), and one flat
 * newest-first hit list. Design record: `docs/recall-spec.md`.
 *
 * Kept free of React and store imports so it stays cheap to unit-test; the
 * store reads live in `services/recall.ts`.
 */
import type { AITab, LogEntry, Session } from '../types';
import type { Group } from '../../shared/types';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { startOfLocalDay } from '../../shared/localDay';
import { compileSearchRegex } from '../components/FilePreview/search/queryMatch';
import { searchTabsMessages, type CrossTabSearchMatch } from './crossTabSearch';
import { visibleAiTabs } from './unifiedTabOrderUtils';
import {
	RECALL_WIRE_FILTER_DIMENSIONS,
	type RecallWireFilterDimension,
	type RecallWireFilters,
} from '../../shared/recallCommands';

/** Most hits gathered before facets are counted. A cap, not a page size. */
export const RECALL_MAX_RAW_MATCHES = 5000;
/** Default number of hits handed back after filtering. */
export const RECALL_DEFAULT_LIMIT = 500;

const DAY_MS = 24 * 60 * 60 * 1000;
const UNGROUPED_KEY = '__ungrouped__';

export const RECALL_FACET_DIMENSIONS = [
	'group',
	'agent',
	'provider',
	'host',
	'speaker',
	'when',
] as const;
export type RecallFacetDimension = (typeof RECALL_FACET_DIMENSIONS)[number];

/** Rail headings, in rail order. */
export const RECALL_FACET_LABELS: Record<RecallFacetDimension, string> = {
	group: 'Groups',
	agent: 'Agents',
	provider: 'Provider',
	host: 'Host',
	speaker: 'Who said it',
	when: 'When',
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

export type RecallWhen = 'today' | 'week' | 'month' | 'older';
const WHEN_LABELS: Record<RecallWhen, string> = {
	today: 'Today',
	week: 'Past 7 days',
	month: 'Past 30 days',
	older: 'Older',
};
const WHEN_ORDER: RecallWhen[] = ['today', 'week', 'month', 'older'];

/** One tab of the corpus. `closed` tabs come from the agent's closed-tab stack. */
export interface RecallCorpusTab {
	tab: AITab;
	closed: boolean;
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
}

/** Where an agent's conversation runs, for the Host facet. */
export interface RecallHostInfo {
	key: string;
	label: string;
}

export const RECALL_LOCAL_HOST: RecallHostInfo = { key: 'local', label: 'Local' };

/** One matching message, with everything the row, the preview and a jump need. */
export interface RecallHit extends CrossTabSearchMatch {
	/** `agentId:tabId:logId`, unique across the result. */
	key: string;
	agentId: string;
	agentName: string;
	tabId: string;
	tabName: string;
	starred: boolean;
	/** The tab is in the closed-tab stack; a jump reopens it first. */
	closed: boolean;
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
	when: RecallWhen;
}

export interface RecallFacetValue {
	value: string;
	label: string;
	/** Matches with this value once the OTHER dimensions' filters apply. */
	count: number;
	state?: RecallFacetState;
}

export interface RecallSearchResult {
	/** Hits that pass every filter, newest first, capped at `limit`. */
	hits: RecallHit[];
	/** Hits that pass every filter, before `limit`. */
	totalMatches: number;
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
	limit?: number;
	/** Clock for the When facet; tests pin it. */
	now?: number;
}

function emptyFacets(): Record<RecallFacetDimension, RecallFacetValue[]> {
	return { group: [], agent: [], provider: [], host: [], speaker: [], when: [] };
}

function emptyResult(error: string | null, agentCount: number): RecallSearchResult {
	return { hits: [], totalMatches: 0, truncated: false, error, facets: emptyFacets(), agentCount };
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

export function whenOf(timestamp: number, now: number): RecallWhen {
	if (timestamp >= startOfLocalDay(now)) return 'today';
	if (timestamp >= now - 7 * DAY_MS) return 'week';
	if (timestamp >= now - 30 * DAY_MS) return 'month';
	return 'older';
}

/**
 * Build the corpus from the session store. Searches what the user can see:
 * visible AI tabs (hidden consult tabs hold agent-to-agent chatter), plus AI
 * tabs in the closed-tab stack that still hold messages. A closed tab that kept
 * only its provider session id has no text here (spec D2).
 *
 * Callers pass live agents only (`filterLiveAgents()`), so a dormant Pianola
 * never reaches the corpus.
 */
export function buildRecallCorpus(
	sessions: Session[],
	groups: Group[],
	hostInfoFor: (session: Session) => RecallHostInfo = () => RECALL_LOCAL_HOST
): RecallCorpusAgent[] {
	const groupNames = new Map(groups.map((g) => [g.id, g.name]));
	return sessions.map((session) => {
		const open = visibleAiTabs(session.aiTabs);
		const openIds = new Set((session.aiTabs ?? []).map((t) => t.id));
		const tabs: RecallCorpusTab[] = open.map((tab) => ({ tab, closed: false }));
		for (const entry of session.unifiedClosedTabHistory ?? []) {
			if (entry.type !== 'ai') continue;
			if (openIds.has(entry.tab.id)) continue;
			if (!entry.tab.logs?.length) continue;
			tabs.push({ tab: entry.tab, closed: true });
			openIds.add(entry.tab.id);
		}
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
		};
	});
}

function facetValueOf(hit: RecallHit, dimension: RecallFacetDimension): string {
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
			return hit.speaker;
		case 'when':
			return hit.when;
	}
}

function facetLabelOf(hit: RecallHit, dimension: RecallFacetDimension): string {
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
			return RECALL_SPEAKER_LABELS[hit.speaker];
		case 'when':
			return WHEN_LABELS[hit.when];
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
	hit: RecallHit,
	filters: RecallFacetFilters,
	skip?: RecallFacetDimension
): boolean {
	for (const dimension of RECALL_FACET_DIMENSIONS) {
		if (dimension === skip) continue;
		if (!passesDimension(filters, dimension, facetValueOf(hit, dimension))) return false;
	}
	return true;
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
	if (dimension === 'when') {
		values.sort(
			(a, b) =>
				WHEN_ORDER.indexOf(a.value as RecallWhen) - WHEN_ORDER.indexOf(b.value as RecallWhen)
		);
		return;
	}
	values.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * Search every agent of the corpus. One hit per matching message (its first
 * match), like cross-tab search: the jump lands on the message and the tab's
 * Find bar steps through repeats.
 */
export function searchRecall(
	corpus: RecallCorpusAgent[],
	query: string,
	options: RecallSearchOptions = {}
): RecallSearchResult {
	const agents = options.agentIds?.length
		? corpus.filter((a) => options.agentIds?.includes(a.agentId))
		: corpus;
	const trimmed = query.trim();
	if (!trimmed) return emptyResult(null, agents.length);

	// Validate once so an invalid pattern reports even when the corpus is empty.
	const compiled = compileSearchRegex(trimmed, {
		regex: options.regex,
		caseSensitive: options.caseSensitive,
	});
	if (!compiled.regex) return emptyResult(compiled.error, agents.length);

	const now = options.now ?? Date.now();
	const filters = options.filters ?? {};
	const limit = options.limit ?? RECALL_DEFAULT_LIMIT;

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
	for (const agent of agents) {
		for (const corpusTab of agent.tabs) {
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
					key: `${agent.agentId}:${tabResult.tabId}:${match.logId}`,
					agentId: agent.agentId,
					agentName: agent.agentName,
					tabId: tabResult.tabId,
					tabName: tabResult.tabName,
					starred: tabResult.starred,
					closed: corpusTab.closed,
					agentSessionId: corpusTab.tab.agentSessionId ?? null,
					text: logs.get(match.logId)?.text ?? match.snippet,
					groupKey: agent.groupKey,
					groupLabel: agent.groupLabel,
					provider: agent.provider,
					providerLabel: agent.providerLabel,
					hostKey: agent.hostKey,
					hostLabel: agent.hostLabel,
					speaker: speakerOf(match.source),
					when: whenOf(match.timestamp, now),
				});
			}
			if (raw.length >= RECALL_MAX_RAW_MATCHES * 2) trimToCap();
		}
	}
	trimToCap();

	const facets = emptyFacets();
	for (const dimension of RECALL_FACET_DIMENSIONS) {
		const states = filters[dimension] ?? {};
		const values = new Map<string, RecallFacetValue>();
		for (const hit of raw) {
			const value = facetValueOf(hit, dimension);
			let entry = values.get(value);
			if (!entry) {
				entry = { value, label: facetLabelOf(hit, dimension), count: 0 };
				if (states[value]) entry.state = states[value];
				values.set(value, entry);
			}
			if (passesAll(hit, filters, dimension)) entry.count++;
		}
		const list = [...values.values()];
		sortFacetValues(dimension, list);
		facets[dimension] = list;
	}

	const filtered = raw.filter((hit) => passesAll(hit, filters));
	filtered.sort((a, b) => b.timestamp - a.timestamp);
	if (filtered.length > limit) truncated = true;

	return {
		hits: filtered.slice(0, limit),
		totalMatches: filtered.length,
		truncated,
		error: null,
		facets,
		agentCount: agents.length,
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
		case 'when':
			for (const when of WHEN_ORDER) choices.set(when, WHEN_LABELS[when]);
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
