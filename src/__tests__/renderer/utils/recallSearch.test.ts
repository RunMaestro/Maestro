import { describe, it, expect } from 'vitest';
import {
	buildRecallCorpus,
	cycleFacetFilter,
	hasFacetFilters,
	nextFacetState,
	resolveRecallWireFilters,
	searchRecall,
	speakerOf,
	whenOf,
	RECALL_LOCAL_HOST,
	RECALL_MAX_RAW_MATCHES,
} from '../../../renderer/utils/recallSearch';
import { createMockAITab, createMockSession } from '../../helpers';
import type { ClosedTabEntry, LogEntry, Session } from '../../../renderer/types';
import type { Group } from '../../../shared/types';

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

describe('speakerOf / whenOf', () => {
	it('maps log sources to speakers', () => {
		expect(speakerOf('user')).toBe('user');
		expect(speakerOf('ai')).toBe('agent');
		expect(speakerOf('stdout')).toBe('agent');
		expect(speakerOf('thinking')).toBe('thinking');
		expect(speakerOf('tool')).toBe('tool');
		expect(speakerOf('stderr')).toBe('error');
		expect(speakerOf('system')).toBe('other');
	});

	it('buckets timestamps by local day, week and month', () => {
		expect(whenOf(NOW - HOUR, NOW)).toBe('today');
		expect(whenOf(NOW - 3 * DAY, NOW)).toBe('week');
		expect(whenOf(NOW - 20 * DAY, NOW)).toBe('month');
		expect(whenOf(NOW - 40 * DAY, NOW)).toBe('older');
	});
});

describe('buildRecallCorpus', () => {
	it('keeps visible tabs and closed AI tabs with logs, drops hidden consult tabs', () => {
		const corpus = buildRecallCorpus(fixture(), groups, hostFor);
		const a1 = corpus.find((a) => a.agentId === 'a1')!;
		expect(a1.tabs.map((t) => [t.tab.id, t.closed])).toEqual([
			['t1', false],
			['closed-1', true],
		]);
		expect(a1.groupLabel).toBe('Web');
		const a2 = corpus.find((a) => a.agentId === 'a2')!;
		expect(a2.groupLabel).toBe('Ungrouped');
		expect(a2.hostKey).toBe('ssh:box');
	});
});

describe('searchRecall', () => {
	const corpus = buildRecallCorpus(fixture(), groups, hostFor);

	it('returns nothing for a blank query but reports the agent count', () => {
		const result = searchRecall(corpus, '  ', { now: NOW });
		expect(result.hits).toEqual([]);
		expect(result.agentCount).toBe(2);
	});

	it('finds hits across agents, newest first, including closed tabs', () => {
		const result = searchRecall(corpus, 'widget', { now: NOW });
		expect(result.hits.map((h) => h.logId)).toEqual(['l1', 'l2', 'l3', 'c1']);
		expect(result.totalMatches).toBe(4);
		const closed = result.hits.find((h) => h.logId === 'c1')!;
		expect(closed.closed).toBe(true);
		expect(closed.when).toBe('older');
		expect(result.hits.some((h) => h.logId === 'h1')).toBe(false);
	});

	it('carries the full message text and facet keys on each hit', () => {
		const hit = searchRecall(corpus, 'endpoint', { now: NOW }).hits[0];
		expect(hit).toMatchObject({
			agentId: 'a2',
			agentName: 'Backend',
			tabId: 't2',
			text: 'widget endpoint returns 500',
			provider: 'codex',
			hostKey: 'ssh:box',
			speaker: 'error',
			when: 'week',
		});
	});

	it('include filters OR within a dimension and AND across dimensions', () => {
		const onlyBackend = searchRecall(corpus, 'widget', {
			now: NOW,
			filters: { agent: { a2: 'include' } },
		});
		expect(onlyBackend.hits.map((h) => h.logId)).toEqual(['l3']);

		const both = searchRecall(corpus, 'widget', {
			now: NOW,
			filters: { agent: { a1: 'include', a2: 'include' }, speaker: { user: 'include' } },
		});
		expect(both.hits.map((h) => h.logId)).toEqual(['l1']);
	});

	it('exclude filters remove matching hits', () => {
		const result = searchRecall(corpus, 'widget', {
			now: NOW,
			filters: { when: { older: 'exclude' } },
		});
		expect(result.hits.map((h) => h.logId)).not.toContain('c1');
	});

	it("computes a dimension's counts without its own filter", () => {
		const result = searchRecall(corpus, 'widget', {
			now: NOW,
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
		expect(
			searchRecall(corpus, 'widget', { now: NOW, agentIds: ['a2'] }).hits.map((h) => h.logId)
		).toEqual(['l3']);
		const limited = searchRecall(corpus, 'widget', { now: NOW, limit: 2 });
		expect(limited.hits).toHaveLength(2);
		expect(limited.totalMatches).toBe(4);
		expect(searchRecall(corpus, 'WIDGET', { now: NOW, caseSensitive: true }).hits).toHaveLength(0);
	});

	it('supports regex and reports an invalid one instead of throwing', () => {
		expect(
			searchRecall(corpus, 'wid.et (end|ref)', { now: NOW, regex: true }).hits.map((h) => h.logId)
		).toEqual(['l3', 'c1']);
		const bad = searchRecall(corpus, '(', { now: NOW, regex: true });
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
		const result = searchRecall(corpus, 'needle', { now: NOW, limit: 10 });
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

describe('resolveRecallWireFilters', () => {
	const corpus = buildRecallCorpus(fixture(), groups, hostFor);

	it('matches a facet by id or label, ignoring case, on both sides', () => {
		const resolved = resolveRecallWireFilters(corpus, {
			group: { include: ['web'] },
			host: { exclude: ['BOX'] },
			speaker: { include: ['You', 'error'] },
			when: { include: ['week'] },
		});
		expect(resolved).toEqual({
			ok: true,
			filters: {
				group: { 'g-web': 'include' },
				host: { 'ssh:box': 'exclude' },
				speaker: { user: 'include', error: 'include' },
				when: { week: 'include' },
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
		const result = searchRecall(corpus, 'widget', { now: NOW, filters: resolved.filters });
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
