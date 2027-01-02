import { describe, it, expect } from 'vitest';
import {
	buildRecallCorpus,
	cycleFacetFilter,
	hasFacetFilters,
	nextFacetState,
	rankedRecall,
	recentRecallTabs,
	resolveRecallWireFilters,
	searchRecall,
	searchableAiTabs,
	speakerOf,
	RECALL_LOCAL_HOST,
	RECALL_MAX_RAW_MATCHES,
} from '../../../renderer/utils/recallSearch';
import { createMockAITab, createMockSession } from '../../helpers';
import type { ClosedTabEntry, LogEntry, Session } from '../../../renderer/types';
import type { Group } from '../../../shared/types';
import type { HistoryTabSummary } from '../../../shared/history';

const NOW = new Date(2026, 11, 7, 15, 0, 0).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function log(id: string, text: string, overrides: Partial<LogEntry> = {}): LogEntry {
	return { id, text, timestamp: NOW - HOUR, source: 'ai', ...overrides } as LogEntry;
}

function closedAi(tab: ReturnType<typeof createMockAITab>): ClosedTabEntry {
	return { type: 'ai', tab, unifiedIndex: 0, closedAt: NOW - DAY };
}

const groups: Group[] = [{ id: 'g-web', name: 'Web', emoji: '', collapsed: false } as Group];

function fixture(): Session[] {
	return [
		createMockSession({
			id: 'a1',
			name: 'Frontend',
			toolType: 'claude-code',
			groupId: 'g-web',
			aiTabs: [
				createMockAITab({
					id: 't1',
					name: 'Deploy',
					logs: [
						log('l1', 'deploy the widget to staging', { source: 'user', timestamp: NOW - HOUR }),
						log('l2', 'The widget is deployed', { timestamp: NOW - 2 * HOUR }),
					],
				}),
				createMockAITab({
					id: 'consult',
					name: 'Hidden consult',
					hidden: true,
					logs: [log('h1', 'widget chatter between agents')],
				}),
			],
			unifiedClosedTabHistory: [
				closedAi(
					createMockAITab({
						id: 'closed-1',
						name: 'Old work',
						logs: [log('c1', 'widget refactor notes', { timestamp: NOW - 40 * DAY })],
					})
				),
				closedAi(createMockAITab({ id: 'closed-empty', name: 'No logs', logs: [] })),
			],
		}),
		createMockSession({
			id: 'a2',
			name: 'Backend',
			toolType: 'codex',
			aiTabs: [
				createMockAITab({
					id: 't2',
					name: 'API',
					logs: [
						log('l3', 'widget endpoint returns 500', { source: 'error', timestamp: NOW - 3 * DAY }),
						log('l4', 'nothing relevant here'),
					],
				}),
			],
			unifiedClosedTabHistory: [],
		}),
	];
}

const hostFor = (s: Session) =>
	s.id === 'a2' ? { key: 'ssh:box', label: 'box' } : RECALL_LOCAL_HOST;

describe('speakerOf', () => {
	it('maps log sources to speakers', () => {
		expect(speakerOf('user')).toBe('user');
		expect(speakerOf('ai')).toBe('agent');
		expect(speakerOf('stdout')).toBe('agent');
		expect(speakerOf('thinking')).toBe('thinking');
		expect(speakerOf('tool')).toBe('tool');
		expect(speakerOf('stderr')).toBe('error');
		expect(speakerOf('system')).toBe('other');
	});
});

describe('buildRecallCorpus', () => {
	it('keeps visible tabs and every closed AI tab, drops hidden consult tabs', () => {
		const corpus = buildRecallCorpus(fixture(), groups, hostFor);
		const a1 = corpus.find((a) => a.agentId === 'a1')!;
		// A closed tab with no messages still has a name to find.
		expect(a1.tabs.map((t) => [t.tab.id, t.state])).toEqual([
			['t1', 'open'],
			['closed-1', 'closed'],
			['closed-empty', 'closed'],
		]);
		expect(a1.groupLabel).toBe('Web');
		const a2 = corpus.find((a) => a.agentId === 'a2')!;
		expect(a2.groupLabel).toBe('Ungrouped');
		expect(a2.hostKey).toBe('ssh:box');
	});
});

describe('searchableAiTabs', () => {
	it("keeps Quick Chat's hidden daily tabs, and no other hidden tab", () => {
		const tabs = [
			createMockAITab({ id: 'shown' }),
			createMockAITab({ id: 'consult', hidden: true }),
			createMockAITab({ id: 'ephemeral', name: 'A question', hidden: true, quickChat: true }),
			createMockAITab({
				id: 'daily',
				name: 'Quick Chat 2026-12-07',
				hidden: true,
				quickChat: true,
			}),
		];
		expect(searchableAiTabs(tabs).map((t) => t.id)).toEqual(['shown', 'daily']);
		expect(searchableAiTabs(undefined)).toEqual([]);
	});
});

describe('searchRecall', () => {
	const corpus = buildRecallCorpus(fixture(), groups, hostFor);

	it('returns nothing for a blank query but reports the agent count', () => {
		const result = searchRecall(corpus, '  ', {});
		expect(result.hits).toEqual([]);
		expect(result.agentCount).toBe(2);
	});

	it('finds hits across agents, newest first, including closed tabs', () => {
		const result = searchRecall(corpus, 'widget', {});
		expect(result.hits.map((h) => h.logId)).toEqual(['l1', 'l2', 'l3', 'c1']);
		expect(result.totalMatches).toBe(4);
		const closed = result.hits.find((h) => h.logId === 'c1')!;
		expect(closed.closed).toBe(true);
		expect(closed.tabState).toBe('closed');
		expect(result.hits.some((h) => h.logId === 'h1')).toBe(false);
	});

	it('carries the full message text and facet keys on each hit', () => {
		const hit = searchRecall(corpus, 'endpoint', {}).hits[0];
		expect(hit).toMatchObject({
			agentId: 'a2',
			agentName: 'Backend',
			tabId: 't2',
			text: 'widget endpoint returns 500',
			provider: 'codex',
			hostKey: 'ssh:box',
			speaker: 'error',
			kind: 'message',
			tabState: 'open',
		});
	});

	it('include filters OR within a dimension and AND across dimensions', () => {
		const onlyBackend = searchRecall(corpus, 'widget', {
			filters: { agent: { a2: 'include' } },
		});
		expect(onlyBackend.hits.map((h) => h.logId)).toEqual(['l3']);

		const both = searchRecall(corpus, 'widget', {
			filters: { agent: { a1: 'include', a2: 'include' }, speaker: { user: 'include' } },
		});
		expect(both.hits.map((h) => h.logId)).toEqual(['l1']);
	});

	it('exclude filters remove matching hits', () => {
		const result = searchRecall(corpus, 'widget', {
			filters: { tab: { closed: 'exclude' } },
		});
		expect(result.hits.map((h) => h.logId)).not.toContain('c1');
	});

	it("computes a dimension's counts without its own filter", () => {
		const result = searchRecall(corpus, 'widget', {
			filters: { agent: { a2: 'include' } },
		});
		const agentFacet = result.facets.agent;
		expect(agentFacet.find((v) => v.value === 'a1')?.count).toBe(3);
		expect(agentFacet.find((v) => v.value === 'a2')).toMatchObject({ count: 1, state: 'include' });
		// Other dimensions are counted after the agent filter. A value the filter
		// empties stays listed at 0 so the rail does not reshuffle under the cursor.
		expect(result.facets.provider).toEqual([
			expect.objectContaining({ value: 'codex', count: 1 }),
			expect.objectContaining({ value: 'claude-code', count: 0 }),
		]);
	});

	it('honors agentIds, limit and case sensitivity', () => {
		expect(searchRecall(corpus, 'widget', { agentIds: ['a2'] }).hits.map((h) => h.logId)).toEqual([
			'l3',
		]);
		const limited = searchRecall(corpus, 'widget', { limit: 2 });
		expect(limited.hits).toHaveLength(2);
		expect(limited.totalMatches).toBe(4);
		expect(searchRecall(corpus, 'WIDGET', { caseSensitive: true }).hits).toHaveLength(0);
	});

	it('supports regex and reports an invalid one instead of throwing', () => {
		expect(
			searchRecall(corpus, 'wid.et (end|ref)', { regex: true }).hits.map((h) => h.logId)
		).toEqual(['l3', 'c1']);
		const bad = searchRecall(corpus, '(', { regex: true });
		expect(bad.error).toBeTruthy();
		expect(bad.hits).toEqual([]);
	});
});

describe('searchRecall cap', () => {
	it('keeps the newest matches when more than the cap match, whatever the store order', () => {
		// The early agent holds the oldest messages; a cap filled in store order would
		// keep all of them and drop the newer agent entirely.
		const total = RECALL_MAX_RAW_MATCHES + 50;
		// A tab's logs are in time order, oldest first.
		const oldLogs = Array.from({ length: total }, (_, i) =>
			log(`old-${i}`, 'needle', { timestamp: NOW - 10 * DAY - (total - i) * 1000 })
		);
		const sessions = [
			createMockSession({
				id: 'early',
				name: 'Early',
				aiTabs: [createMockAITab({ id: 'te', logs: oldLogs })],
				unifiedClosedTabHistory: [],
			}),
			createMockSession({
				id: 'late',
				name: 'Late',
				aiTabs: [
					createMockAITab({
						id: 'tl',
						logs: [log('new-1', 'needle', { timestamp: NOW - HOUR })],
					}),
				],
				unifiedClosedTabHistory: [],
			}),
		];
		const corpus = buildRecallCorpus(sessions, [], () => RECALL_LOCAL_HOST);
		const result = searchRecall(corpus, 'needle', { limit: 10 });
		expect(result.truncated).toBe(true);
		expect(result.hits[0].logId).toBe('new-1');
		// The oldest of the early agent's messages are the ones dropped.
		expect(result.hits.map((h) => h.logId).slice(1, 3)).toEqual([
			`old-${total - 1}`,
			`old-${total - 2}`,
		]);
		const agentFacet = result.facets.agent.find((f) => f.value === 'late');
		expect(agentFacet?.count).toBe(1);
	});
});

describe('searchRecall tab names', () => {
	function historyTab(overrides: Partial<HistoryTabSummary>): HistoryTabSummary {
		return {
			agentSessionId: 'sess-x',
			name: 'Widget launch plan',
			firstTimestamp: NOW - 50 * DAY,
			lastTimestamp: NOW - 45 * DAY,
			entryCount: 6,
			first: [{ timestamp: NOW - 50 * DAY, type: 'USER', summary: 'Plan the launch' }],
			last: [{ timestamp: NOW - 45 * DAY, type: 'AUTO', summary: 'Launched' }],
			...overrides,
		};
	}

	function corpusWithHistory() {
		const sessions = fixture();
		sessions[0].aiTabs[0].agentSessionId = 'sess-t1';
		return buildRecallCorpus(sessions, groups, hostFor, (agentId) =>
			agentId === 'a1'
				? [
						historyTab({}),
						// The open Deploy tab holds this conversation: it is that tab, not a History tab.
						historyTab({ agentSessionId: 'sess-t1', name: 'Deploy widget (old name)' }),
					]
				: []
		);
	}

	it('finds open, closed and History tabs by name, with their first and last turns', () => {
		const corpus = corpusWithHistory();
		const deploy = searchRecall(corpus, 'deploy');
		expect(deploy.tabHits).toHaveLength(1);
		expect(deploy.tabHits[0]).toMatchObject({
			kind: 'tab',
			tabId: 't1',
			tabName: 'Deploy',
			tabState: 'open',
			range: [0, 6],
			turnCount: 2,
			firstTimestamp: NOW - 2 * HOUR,
			timestamp: NOW - HOUR,
		});
		// Two turns fill the opening edge; the closing edge never repeats them.
		expect(deploy.tabHits[0].first.map((t) => t.id)).toEqual(['l2', 'l1']);
		expect(deploy.tabHits[0].last).toEqual([]);

		expect(searchRecall(corpus, 'no logs').tabHits[0]).toMatchObject({
			tabId: 'closed-empty',
			tabState: 'closed',
			turnCount: 0,
		});

		const fromHistory = searchRecall(corpus, 'launch plan').tabHits;
		expect(fromHistory).toHaveLength(1);
		expect(fromHistory[0]).toMatchObject({
			tabId: null,
			agentSessionId: 'sess-x',
			tabState: 'history',
			turnCount: 6,
			turns: null,
		});
		expect(fromHistory[0].first[0]).toMatchObject({ label: 'Synopsis', text: 'Plan the launch' });
		expect(searchRecall(corpus, 'old name').tabHits).toEqual([]);
	});

	it('scopes the lists but counts every scope', () => {
		const corpus = corpusWithHistory();
		const all = searchRecall(corpus, 'deploy');
		expect(all.scopeCounts).toEqual({ all: 3, messages: 2, tabs: 1 });
		const messages = searchRecall(corpus, 'deploy', { scope: 'messages' });
		expect(messages.tabHits).toEqual([]);
		expect(messages.hits).toHaveLength(2);
		expect(messages.scopeCounts).toEqual(all.scopeCounts);
		const tabs = searchRecall(corpus, 'deploy', { scope: 'tabs' });
		expect(tabs.hits).toEqual([]);
		expect(tabs.tabHits).toHaveLength(1);
	});

	it('keeps tab hits under a speaker filter: a tab name has no speaker', () => {
		const result = searchRecall(corpusWithHistory(), 'deploy', {
			filters: { speaker: { user: 'include' } },
		});
		expect(result.hits.map((h) => h.logId)).toEqual(['l1']);
		expect(result.tabHits.map((t) => t.tabId)).toEqual(['t1']);
	});

	it('filters by tab state', () => {
		const result = searchRecall(corpusWithHistory(), 'widget|work|launch', {
			regex: true,
			filters: { tab: { history: 'exclude', open: 'exclude' } },
		});
		expect(result.tabHits.map((t) => t.tabName)).toEqual(['Old work']);
		expect(result.hits.map((h) => h.logId)).toEqual(['c1']);
		expect(result.facets.tab.map((v) => v.value)).toEqual(['open', 'closed', 'history']);
	});

	it('narrows to a time window; a tab passes when its activity overlaps it', () => {
		const corpus = corpusWithHistory();
		const recent = searchRecall(corpus, 'deploy', { since: NOW - 90 * 60_000 });
		expect(recent.hits.map((h) => h.logId)).toEqual(['l1']);
		expect(recent.tabHits.map((t) => t.tabId)).toEqual(['t1']);
		// The strip's bars ignore the window, so what lies outside it stays visible.
		expect(recent.timeline.map((p) => p.kind).sort()).toEqual(['agent', 'tab', 'user']);

		const old = searchRecall(corpus, 'widget|launch', {
			regex: true,
			until: NOW - 30 * DAY,
		});
		expect(old.hits.map((h) => h.logId)).toEqual(['c1']);
		expect(old.tabHits.map((t) => t.tabState)).toEqual(['history']);
	});
});

describe('resolveRecallWireFilters', () => {
	const corpus = buildRecallCorpus(fixture(), groups, hostFor);

	it('matches a facet by id or label, ignoring case, on both sides', () => {
		const resolved = resolveRecallWireFilters(corpus, {
			group: { include: ['web'] },
			host: { exclude: ['BOX'] },
			speaker: { include: ['You', 'error'] },
			tab: { include: ['Closed'] },
		});
		expect(resolved).toEqual({
			ok: true,
			filters: {
				group: { 'g-web': 'include' },
				host: { 'ssh:box': 'exclude' },
				speaker: { user: 'include', error: 'include' },
				tab: { closed: 'include' },
			},
		});
	});

	it('names the known values when a filter matches nothing', () => {
		const resolved = resolveRecallWireFilters(corpus, { group: { include: ['Mobile'] } });
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) {
			expect(resolved.error).toContain('No group matches "Mobile"');
			expect(resolved.error).toContain('Web');
		}
	});

	it('narrows a search the same way the rail does', () => {
		const resolved = resolveRecallWireFilters(corpus, { speaker: { include: ['you'] } });
		if (!resolved.ok) throw new Error(resolved.error);
		const result = searchRecall(corpus, 'widget', { filters: resolved.filters });
		expect(result.hits.map((h) => h.logId)).toEqual(['l1']);
	});
});

describe('facet filter cycling', () => {
	it('cycles clear -> include -> exclude -> clear', () => {
		expect(nextFacetState(undefined)).toBe('include');
		expect(nextFacetState('include')).toBe('exclude');
		expect(nextFacetState('exclude')).toBeUndefined();

		let filters = cycleFacetFilter({}, 'agent', 'a1');
		expect(filters).toEqual({ agent: { a1: 'include' } });
		expect(hasFacetFilters(filters)).toBe(true);
		filters = cycleFacetFilter(filters, 'agent', 'a1');
		expect(filters.agent?.a1).toBe('exclude');
		filters = cycleFacetFilter(filters, 'agent', 'a1');
		expect(hasFacetFilters(filters)).toBe(false);
	});
});

describe('rankedRecall', () => {
	const corpus = () => buildRecallCorpus(fixture(), groups, hostFor);
	const matches = [
		{ agentId: 'a1', tabId: 'closed-1', logId: 'c1', score: 0.9, snippet: 'refactor notes' },
		{ agentId: 'a1', tabId: 't1', logId: 'gone', score: 0.8, snippet: 'trimmed away' },
		{ agentId: 'a1', tabId: 'consult', logId: 'h1', score: 0.7, snippet: 'hidden' },
		{ agentId: 'a2', tabId: 't2', logId: 'l4', score: 0.6, snippet: 'nothing relevant' },
	];

	it('keeps the ranking and drops turns the corpus does not hold', () => {
		const result = rankedRecall(corpus(), matches);
		expect(result.hits.map((h) => [h.logId, h.score])).toEqual([
			['c1', 0.9],
			['l4', 0.6],
		]);
		expect(result.hits[0]).toMatchObject({
			agentName: 'Frontend',
			tabName: 'Old work',
			closed: true,
			text: 'widget refactor notes',
			snippet: 'refactor notes',
		});
		expect(result.tabHits).toEqual([]);
	});

	it('narrows by facet and time window like a text search', () => {
		expect(
			rankedRecall(corpus(), matches, { filters: { agent: { a2: 'include' } } }).hits.map(
				(h) => h.logId
			)
		).toEqual(['l4']);
		const recent = rankedRecall(corpus(), matches, { since: NOW - DAY });
		expect(recent.hits.map((h) => h.logId)).toEqual(['l4']);
		expect(recent.timeline).toHaveLength(2);
	});
});

describe('recentRecallTabs', () => {
	it('lists open, closed and History tabs by newest activity, without blank or excluded ones', () => {
		const history: HistoryTabSummary = {
			agentSessionId: 'sess-old',
			name: 'Long gone',
			firstTimestamp: NOW - 3 * DAY,
			lastTimestamp: NOW - 2 * DAY,
			entryCount: 1,
			first: [],
			last: [],
		};
		const sessions = [
			createMockSession({
				id: 'a1',
				name: 'Frontend',
				aiTabs: [
					createMockAITab({ id: 'here', name: 'Here', logs: [log('l0', 'x', { timestamp: NOW })] }),
					createMockAITab({ id: 'open', name: 'Open', logs: [log('l1', 'x')] }),
					createMockAITab({ id: 'blank', name: null, agentSessionId: null, logs: [] }),
				],
				unifiedClosedTabHistory: [
					closedAi(
						createMockAITab({
							id: 'closed',
							name: 'Closed',
							logs: [log('l2', 'x', { timestamp: NOW - DAY })],
						})
					),
				],
			}),
		];
		const corpus = buildRecallCorpus(
			sessions,
			groups,
			() => RECALL_LOCAL_HOST,
			() => [history]
		);
		const except = { agentId: 'a1', tabId: 'here' };
		expect(
			recentRecallTabs(corpus, { except }).map((t) => [t.tabName, t.tabState, t.tabId])
		).toEqual([
			['Open', 'open', 'open'],
			['Closed', 'closed', 'closed'],
			['Long gone', 'history', null],
		]);
		expect(recentRecallTabs(corpus, { except, limit: 1 })).toHaveLength(1);
	});
});
