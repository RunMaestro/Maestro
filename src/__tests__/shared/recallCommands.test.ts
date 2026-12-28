import { describe, it, expect } from 'vitest';
import {
	RECALL_MAX_CLI_LIMIT,
	normalizeRecallCommandResult,
	parseRecallCommandRequest,
	parseRecallFilterArgs,
} from '../../shared/recallCommands';

describe('parseRecallCommandRequest', () => {
	it('refuses an unknown action', () => {
		expect(parseRecallCommandRequest({ action: 'delete' })).toEqual({
			ok: false,
			error: 'Unknown recall action: delete',
		});
	});

	it('keeps only the search fields it understands', () => {
		expect(
			parseRecallCommandRequest({
				action: 'search',
				query: 'deploy',
				regex: true,
				caseSensitive: 'yes',
				agentIds: ['a', '', 7, 'b'],
				limit: 25,
				sessionId: 'ignored',
			})
		).toEqual({
			ok: true,
			request: { action: 'search', query: 'deploy', regex: true, agentIds: ['a', 'b'], limit: 25 },
		});
	});

	it('requires a non-blank query', () => {
		expect(parseRecallCommandRequest({ action: 'search', query: '  ' })).toMatchObject({
			ok: false,
		});
	});

	it('refuses a limit outside 1..max', () => {
		for (const limit of [0, -1, 1.5, RECALL_MAX_CLI_LIMIT + 1, 'many']) {
			expect(parseRecallCommandRequest({ action: 'search', query: 'x', limit })).toMatchObject({
				ok: false,
			});
		}
		expect(
			parseRecallCommandRequest({ action: 'search', query: 'x', limit: RECALL_MAX_CLI_LIMIT })
		).toMatchObject({ ok: true });
	});

	it('drops an empty agent list', () => {
		const parsed = parseRecallCommandRequest({ action: 'search', query: 'x', agentIds: [''] });
		expect(parsed).toEqual({ ok: true, request: { action: 'search', query: 'x' } });
	});

	it('requires all three ids for an open', () => {
		expect(parseRecallCommandRequest({ action: 'open', agentId: 'a', tabId: 't' })).toMatchObject({
			ok: false,
		});
		expect(
			parseRecallCommandRequest({
				action: 'open',
				agentId: 'a',
				tabId: 't',
				logId: 'l',
				query: 'q',
				regex: true,
			})
		).toEqual({
			ok: true,
			request: { action: 'open', agentId: 'a', tabId: 't', logId: 'l', query: 'q', regex: true },
		});
	});
});

describe('recall search scope and time window', () => {
	it('keeps a known scope and a since/until pair in order', () => {
		expect(
			parseRecallCommandRequest({
				action: 'search',
				query: 'x',
				scope: 'tabs',
				since: 100,
				until: '200',
			})
		).toEqual({
			ok: true,
			request: { action: 'search', query: 'x', scope: 'tabs', since: 100, until: 200 },
		});
	});

	it('refuses an unknown scope, a non-time, or a window that ends before it starts', () => {
		expect(
			parseRecallCommandRequest({ action: 'search', query: 'x', scope: 'files' })
		).toMatchObject({ ok: false, error: expect.stringContaining('scope must be one of') });
		expect(
			parseRecallCommandRequest({ action: 'search', query: 'x', since: 'soon' })
		).toMatchObject({ ok: false });
		expect(
			parseRecallCommandRequest({ action: 'search', query: 'x', since: 300, until: 200 })
		).toMatchObject({ ok: false, error: 'since is later than until' });
	});

	it('takes an openTab with an agent and a tab or session id', () => {
		expect(parseRecallCommandRequest({ action: 'openTab', agentId: 'a', tab: 'sess' })).toEqual({
			ok: true,
			request: { action: 'openTab', agentId: 'a', tab: 'sess' },
		});
		expect(parseRecallCommandRequest({ action: 'openTab', agentId: 'a' })).toMatchObject({
			ok: false,
		});
	});
});

describe('recall search filters', () => {
	it('keeps well-formed filter dimensions and drops the rest', () => {
		const parsed = parseRecallCommandRequest({
			action: 'search',
			query: 'x',
			filters: {
				group: { include: ['Work', ''], exclude: [] },
				agent: { include: ['a1'] },
				speaker: { exclude: ['tool'] },
				tab: {},
			},
		});
		expect(parsed).toEqual({
			ok: true,
			request: {
				action: 'search',
				query: 'x',
				filters: { group: { include: ['Work'] }, speaker: { exclude: ['tool'] } },
			},
		});
	});

	it('parses --filter and --exclude arguments, comma lists included', () => {
		expect(
			parseRecallFilterArgs(['group=Work,Home', 'Speaker=you', 'group=Work'], ['tab=history'])
		).toEqual({
			ok: true,
			filters: {
				group: { include: ['Work', 'Home'] },
				speaker: { include: ['you'] },
				tab: { exclude: ['history'] },
			},
		});
		expect(parseRecallFilterArgs([], [])).toEqual({ ok: true, filters: undefined });
	});

	it('refuses an unknown dimension or a missing value', () => {
		expect(parseRecallFilterArgs(['agent=a1'])).toMatchObject({
			ok: false,
			error: expect.stringContaining('Unknown filter "agent=a1"'),
		});
		// The When facet became the time window (--since / --until).
		expect(parseRecallFilterArgs(['when=today'])).toMatchObject({ ok: false });
		expect(parseRecallFilterArgs(['group='])).toMatchObject({
			ok: false,
			error: expect.stringContaining('has no value'),
		});
	});
});

describe('normalizeRecallCommandResult', () => {
	it('turns no answer into a failure', () => {
		expect(normalizeRecallCommandResult(undefined)).toEqual({
			success: false,
			error: 'No answer from the Maestro window',
		});
	});

	it('keeps the error of a failure and nothing else', () => {
		expect(normalizeRecallCommandResult({ success: false, error: 'off', hits: [] })).toEqual({
			success: false,
			error: 'off',
		});
		expect(normalizeRecallCommandResult({ success: 'true' })).toEqual({
			success: false,
			error: 'Recall failed',
		});
	});

	it('drops hits without ids and fills missing fields', () => {
		const result = normalizeRecallCommandResult({
			success: true,
			hits: [
				{ agentId: 'a', tabId: 't', logId: 'l', closed: true, timestamp: 5 },
				{ agentId: 'a', tabId: 't' },
				null,
			],
			totalMatches: 2,
			truncated: true,
			agentCount: 1,
		});
		expect(result.hits).toHaveLength(1);
		expect(result.hits?.[0]).toMatchObject({
			agentId: 'a',
			tabId: 't',
			logId: 'l',
			closed: true,
			timestamp: 5,
			agentName: '',
			agentSessionId: null,
		});
		expect(result).toMatchObject({ totalMatches: 2, truncated: true, agentCount: 1 });
	});

	it('keeps a well-formed open outcome', () => {
		expect(
			normalizeRecallCommandResult({
				success: true,
				opened: { agentId: 'a', tabId: 't', logId: 'l', reopened: true },
			})
		).toEqual({ success: true, opened: { agentId: 'a', tabId: 't', logId: 'l', reopened: true } });
		expect(
			normalizeRecallCommandResult({ success: true, opened: { agentId: 'a' } }).opened
		).toBeUndefined();
	});

	it('keeps tab hits that name an agent and a tab, and a well-formed openTab outcome', () => {
		const result = normalizeRecallCommandResult({
			success: true,
			tabHits: [
				{ agentId: 'a', tabName: 'Deploy', tabId: null, agentSessionId: 's', state: 'history' },
				{ agentId: 'a' },
			],
			totalTabMatches: 1,
			openedTab: { agentId: 'a', tabId: 't', via: 'resumed' },
		});
		expect(result.tabHits).toEqual([
			expect.objectContaining({ tabName: 'Deploy', tabId: null, agentSessionId: 's' }),
		]);
		expect(result.totalTabMatches).toBe(1);
		expect(result.openedTab).toEqual({ agentId: 'a', tabId: 't', via: 'resumed' });
		expect(
			normalizeRecallCommandResult({ success: true, openedTab: { agentId: 'a', via: 'x' } })
				.openedTab
		).toBeUndefined();
	});

	it('reads a recent request and its answer, dropping rows it cannot open', () => {
		expect(parseRecallCommandRequest({ action: 'recent' })).toEqual({
			ok: true,
			request: { action: 'recent' },
		});
		expect(parseRecallCommandRequest({ action: 'recent', clear: true })).toEqual({
			ok: true,
			request: { action: 'recent', clear: true },
		});
		const result = normalizeRecallCommandResult({
			success: true,
			recentSearches: ['deploy', 7],
			recentTabs: [
				{ agentId: 'a', tabName: 'Deploy', tabId: 't', state: 'open' },
				{ tabName: 'x' },
			],
		});
		expect(result.recentSearches).toEqual(['deploy']);
		expect(result.recentTabs).toEqual([
			expect.objectContaining({ agentId: 'a', tabId: 't', state: 'open', lastActivity: 0 }),
		]);
	});
});
