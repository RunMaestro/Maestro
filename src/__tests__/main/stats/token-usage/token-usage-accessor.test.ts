/**
 * Tests for the Cost & Tokens accessor's pure derivation + aggregation logic
 * (exposed via `_internal`): turning an `AgentSessionInfo` into a per-session
 * breakdown, rolling breakdowns up into the dashboard aggregate, and time
 * bucketing, plus Grok collection with isolated storage and cache ports.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';

// The accessor imports the cache, which imports electron.app at module load.
vi.mock('electron', () => ({
	app: {
		getPath: vi.fn(() => path.join(os.tmpdir(), 'maestro-token-usage-accessor-test')),
	},
}));

vi.mock('../../../../main/stats/singleton', () => ({ getStatsDB: vi.fn() }));
vi.mock('../../../../main/agents', () => ({ getSessionStorage: vi.fn() }));
vi.mock('../../../../main/agents/provider-account-dirs', () => ({
	getProviderAccountDirs: vi.fn(),
}));
// No first use recorded: ranges start where they ask to.
vi.mock('../../../../main/stats/lifetime-usage/first-used', () => ({
	loadFirstUsedMs: vi.fn().mockResolvedValue(undefined),
}));

import {
	_internal,
	getTokenUsageAggregate,
	invalidateTokenUsageMemo,
} from '../../../../main/stats/token-usage/token-usage-accessor';
import { getStatsDB } from '../../../../main/stats/singleton';
import { getSessionStorage } from '../../../../main/agents';
import { getProviderAccountDirs } from '../../../../main/agents/provider-account-dirs';
import {
	TokenUsageCache,
	setTokenUsageCacheForTest,
} from '../../../../main/stats/token-usage/token-usage-cache';
import { usageCostUsd } from '../../../../shared/maestro-lib/streaming/usage-totals';
import type { AgentSessionInfo } from '../../../../main/agents/session-storage';
import {
	DEFAULT_ACCOUNT_KEY,
	type ModelTokenUsage,
	type SessionTokenBreakdown,
} from '../../../../shared/tokenUsage';
import type { TokenSpeedBucket } from '../../../../shared/tokenSpeed';
import type { UsageCost } from '../../../../shared/types';

const { toBreakdown, aggregate, bucketStart, resolveWindow } = _internal;

function makeInfo(overrides: Partial<AgentSessionInfo> = {}): AgentSessionInfo {
	return {
		sessionId: 'sess-1',
		projectPath: '/proj/alpha',
		firstMessage: '',
		messageCount: 1,
		timestamp: '2026-01-15T12:00:00Z',
		modifiedAt: '2026-01-15T12:00:00Z',
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		sizeBytes: 10,
		durationSeconds: 0,
		...overrides,
	} as AgentSessionInfo;
}

function model(overrides: Partial<ModelTokenUsage> = {}): ModelTokenUsage {
	return {
		model: 'claude-opus-4-8',
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 0,
		costEstimated: false,
		...overrides,
	};
}

function breakdown(overrides: Partial<SessionTokenBreakdown> = {}): SessionTokenBreakdown {
	const byModel = overrides.byModel ?? [model({ inputTokens: 100, costUsd: 1 })];
	return {
		sessionId: 'sess-1',
		agentType: 'claude-code',
		projectPath: '/proj/alpha',
		accountKey: '/home/u/.claude',
		timestampMs: Date.parse('2026-01-15T12:00:00Z'),
		byModel,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 0,
		costEstimated: false,
		coverage: 'full',
		...overrides,
	};
}

describe('toBreakdown', () => {
	it('trusts a storage-supplied per-model split and sums it into the totals', () => {
		const info = makeInfo({
			byModel: [
				model({ model: 'claude-opus-4-8', inputTokens: 100, costUsd: 1 }),
				model({ model: 'claude-fable-5', outputTokens: 200, costUsd: 2 }),
			],
		});

		const bd = toBreakdown('claude-code', info);
		expect(bd.byModel).toHaveLength(2);
		expect(bd.inputTokens).toBe(100);
		expect(bd.outputTokens).toBe(200);
		expect(bd.costUsd).toBeCloseTo(3, 10);
		expect(bd.coverage).toBe('full');
	});

	it('falls back to a single unknown-model bucket from session totals when no split exists', () => {
		const info = makeInfo({ inputTokens: 50, outputTokens: 10, costUsd: 0.25 });

		const bd = toBreakdown('opencode', info);
		expect(bd.byModel).toHaveLength(1);
		expect(bd.byModel[0].model).toBe('');
		expect(bd.byModel[0].inputTokens).toBe(50);
		// Provider reported a cost -> trusted, not estimated.
		expect(bd.byModel[0].costUsd).toBeCloseTo(0.25, 10);
		expect(bd.byModel[0].costEstimated).toBe(false);
	});

	it('marks the fallback bucket estimated when the agent reports no cost', () => {
		const info = makeInfo({ inputTokens: 50, outputTokens: 10 }); // costUsd undefined

		const bd = toBreakdown('codex', info);
		expect(bd.byModel[0].costEstimated).toBe(true);
		expect(bd.coverage).toBe('partial');
	});

	it('produces an empty split for a session with no tokens at all', () => {
		const bd = toBreakdown('claude-code', makeInfo());
		expect(bd.byModel).toEqual([]);
	});

	it('reports unsupported coverage for an unknown agent type', () => {
		const bd = toBreakdown('made-up-agent', makeInfo({ inputTokens: 1 }));
		expect(bd.coverage).toBe('unsupported');
	});

	it('stores Codex input as fresh tokens only, so cached reads are not counted twice', () => {
		// Codex counts cached tokens INSIDE input_tokens: 1,000 input of which 800 cached.
		const info = makeInfo({
			byModel: [
				model({
					model: 'gpt-5',
					inputTokens: 1_000,
					cacheReadTokens: 800,
					outputTokens: 50,
					costUsd: 0.42,
					costEstimated: true,
				}),
			],
		});
		const bd = toBreakdown('codex', info);
		expect(bd.byModel[0].inputTokens).toBe(200);
		expect(bd.byModel[0].cacheReadTokens).toBe(800);
		expect(bd.inputTokens).toBe(200);
		expect(bd.inputTokens + bd.cacheReadTokens + bd.outputTokens).toBe(1_050);
		// The cost was priced from the raw Codex counts and is carried over as-is.
		expect(bd.costUsd).toBeCloseTo(0.42, 10);
	});

	it('normalizes the Codex fallback bucket too', () => {
		const bd = toBreakdown('codex', makeInfo({ inputTokens: 500, cacheReadTokens: 300 }));
		expect(bd.byModel[0].inputTokens).toBe(200);
		expect(bd.inputTokens).toBe(200);
	});

	it('leaves Claude input alone (its cache reads are already separate)', () => {
		const info = makeInfo({
			byModel: [model({ inputTokens: 100, cacheReadTokens: 5_000 })],
		});
		expect(toBreakdown('claude-code', info).inputTokens).toBe(100);
	});
});

describe('aggregate', () => {
	it('rolls sessions up into totals and by-agent / by-model / by-project groups', () => {
		const all: SessionTokenBreakdown[] = [
			breakdown({
				sessionId: 's1',
				agentType: 'claude-code',
				projectPath: '/proj/alpha',
				byModel: [model({ model: 'claude-opus-4-8', inputTokens: 100, costUsd: 1 })],
			}),
			breakdown({
				sessionId: 's2',
				agentType: 'opencode',
				projectPath: '/proj/beta',
				byModel: [model({ model: 'claude-fable-5', outputTokens: 200, costUsd: 4 })],
			}),
		];

		const agg = aggregate(all, {});
		expect(agg.totals.sessionCount).toBe(2);
		expect(agg.totals.inputTokens).toBe(100);
		expect(agg.totals.outputTokens).toBe(200);
		expect(agg.totals.costUsd).toBeCloseTo(5, 10);
		expect(agg.byAgent.map((g) => g.key).sort()).toEqual(['claude-code', 'opencode']);
		expect(agg.byModel.map((g) => g.key).sort()).toEqual(['claude-fable-5', 'claude-opus-4-8']);
		expect(agg.byProject.map((g) => g.label).sort()).toEqual(['alpha', 'beta']);
	});

	it('sorts groups by highest spend first', () => {
		const all: SessionTokenBreakdown[] = [
			breakdown({ sessionId: 'cheap', agentType: 'codex', byModel: [model({ costUsd: 1 })] }),
			breakdown({
				sessionId: 'pricey',
				agentType: 'claude-code',
				byModel: [model({ costUsd: 9 })],
			}),
		];
		const agg = aggregate(all, {});
		expect(agg.byAgent[0].key).toBe('claude-code');
		expect(agg.byAgent[0].costUsd).toBeCloseTo(9, 10);
	});

	it('counts a session once per agent group even when it spans multiple models', () => {
		const all: SessionTokenBreakdown[] = [
			breakdown({
				sessionId: 'multi',
				agentType: 'claude-code',
				byModel: [
					model({ model: 'claude-opus-4-8', inputTokens: 10, costUsd: 1 }),
					model({ model: 'claude-fable-5', outputTokens: 10, costUsd: 1 }),
				],
			}),
		];
		const agg = aggregate(all, {});
		expect(agg.totals.sessionCount).toBe(1);
		expect(agg.byAgent[0].sessionCount).toBe(1);
		// But both models still show up as distinct model groups.
		expect(agg.byModel).toHaveLength(2);
	});

	it('excludes sessions outside the query time window', () => {
		const inWindow = breakdown({
			sessionId: 'in',
			timestampMs: Date.parse('2026-06-15T00:00:00Z'),
		});
		const tooOld = breakdown({
			sessionId: 'old',
			timestampMs: Date.parse('2026-01-01T00:00:00Z'),
		});

		const agg = aggregate([inWindow, tooOld], {
			sinceMs: Date.parse('2026-06-01T00:00:00Z'),
			untilMs: Date.parse('2026-06-30T00:00:00Z'),
		});
		expect(agg.totals.sessionCount).toBe(1);
	});

	it('skips sessions with an empty model split', () => {
		const agg = aggregate([breakdown({ byModel: [] })], {});
		expect(agg.totals.sessionCount).toBe(0);
		// An open window with no activity has nothing to span.
		expect(agg.timeline).toEqual([]);
	});

	it('reports what the totals leave out', () => {
		const excluded = { unsupportedAgents: ['grok'], remoteProjects: 2, notCountedAgents: ['Box'] };
		expect(aggregate([breakdown()], {}, excluded).excluded).toEqual(excluded);
		expect(aggregate([breakdown()], {}).excluded).toEqual({
			unsupportedAgents: [],
			remoteProjects: 0,
			notCountedAgents: [],
			pendingAgents: [],
			remoteRefreshing: false,
			partialAgents: [],
		});
	});

	it('records per-agent coverage in the aggregate', () => {
		const agg = aggregate(
			[
				breakdown({ agentType: 'claude-code' }),
				breakdown({ sessionId: 's2', agentType: 'codex', coverage: 'partial' }),
			],
			{}
		);
		expect(agg.coverageByAgent['claude-code']).toBe('full');
		expect(agg.coverageByAgent['codex']).toBe('partial');
	});

	it('buckets the timeline densely over the window, idle slices included, in order', () => {
		const all: SessionTokenBreakdown[] = [
			breakdown({ sessionId: 'a', timestampMs: new Date(2026, 2, 10, 9).getTime() }),
			breakdown({ sessionId: 'b', timestampMs: new Date(2026, 2, 12, 9).getTime() }),
		];
		const agg = aggregate(all, {
			granularity: 'day',
			sinceMs: new Date(2026, 2, 9).getTime(),
			untilMs: new Date(2026, 2, 13, 12).getTime(),
		});
		expect(agg.timeline.map((b) => new Date(b.startMs).getDate())).toEqual([9, 10, 11, 12, 13]);
		expect(agg.timeline.map((b) => b.sessionCount)).toEqual([0, 1, 0, 1, 0]);
		expect(agg.granularity).toBe('day');
		expect(agg.windowStartMs).toBe(new Date(2026, 2, 9).getTime());
	});

	it('picks the granularity from the window span when the query omits it', () => {
		const now = new Date(2026, 9, 31, 12).getTime();
		const day = 24 * 3_600_000;
		const bd = [breakdown({ timestampMs: now - day })];
		expect(
			aggregate(bd, { sinceMs: new Date(2026, 9, 31).getTime() }, undefined, now).granularity
		).toBe('hour');
		expect(aggregate(bd, { sinceMs: now - 7 * day }, undefined, now).granularity).toBe('day');
		expect(aggregate(bd, { sinceMs: now - 365 * day }, undefined, now).granularity).toBe('week');
	});

	it('uses the same slices for the speed timeline as for the consumption timeline', () => {
		const now = new Date(2026, 9, 31, 12).getTime();
		const agg = aggregate(
			[breakdown({ timestampMs: now - 3_600_000 })],
			{ sinceMs: now - 30 * 24 * 3_600_000 },
			undefined,
			now
		);
		expect(agg.speed.granularity).toBe(agg.granularity);
		expect(agg.speed.timeline.map((p) => p.startMs)).toEqual(agg.timeline.map((b) => b.startMs));
	});
});

describe('resolveWindow', () => {
	it('starts an open (All Time) window at the earliest activity, speed included', () => {
		const now = new Date(2026, 9, 31).getTime();
		const sessionAt = new Date(2026, 5, 1).getTime();
		const callAt = new Date(2026, 4, 1).getTime();
		const win = resolveWindow(
			[
				breakdown({
					timestampMs: sessionAt,
					speed: [
						{
							startMs: callAt,
							model: 'm',
							calls: 1,
							inputTokens: 1,
							outputTokens: 1,
							durationMs: 1000,
						},
					],
				}),
			],
			{},
			now
		);
		expect(win.startMs).toBe(callAt);
		expect(win.endMs).toBe(now);
		expect(win.granularity).toBe('week');
	});
});

describe('Grok native lifetime accounting', () => {
	const project = path.resolve('src/__tests__/fixtures/grok-usage/project');
	const accounts = ['alpha', 'beta'].map((name) =>
		path.resolve('src/__tests__/fixtures/grok-usage', name)
	);
	// Disjoint first/resumed-turn buckets from the Grok storage fixtures.
	const turns: NonNullable<NonNullable<AgentSessionInfo['accounting']>['models']> = [
		{
			model: 'grok-fixture',
			inputTokens: 60,
			outputTokens: 20,
			cacheReadInputTokens: 30,
			cacheCreationInputTokens: 10,
			reasoningTokens: 5,
			completeness: 'complete',
			cost: { status: 'exact', costUsdTicks: '9007199254740993' },
		},
		{
			model: 'unknown-model-raw',
			inputTokens: 45,
			outputTokens: 30,
			cacheReadInputTokens: 10,
			cacheCreationInputTokens: 5,
			reasoningTokens: 5,
			completeness: 'complete',
			cost: { status: 'exact', costUsdTicks: '13' },
		},
	];
	const native = makeInfo({
		projectPath: project,
		inputTokens: 105,
		outputTokens: 50,
		cacheReadTokens: 40,
		cacheCreationTokens: 15,
		accounting: {
			source: 'runtime-stream',
			scope: 'native-session',
			reporting: 'snapshot',
			providerSessionId: 'sess-1',
			cacheReadCounting: 'beside-input',
			cacheCreationCounting: 'beside-input',
			completeness: 'complete',
			childInclusion: 'completed',
			childCompleteness: 'unknown',
			cost: { status: 'exact', costUsdTicks: '9007199254741006' },
			models: turns,
		},
	});

	afterEach(() => {
		invalidateTokenUsageMemo();
		setTokenUsageCacheForTest(null);
		vi.restoreAllMocks();
	});

	it('reconciles new and resumed models to one native lifetime without summing detail twice', () => {
		const bd = toBreakdown('grok', native, accounts[0]);
		const result = aggregate([bd], {});
		expect(result.totals).toMatchObject({
			sessionCount: 1,
			inputTokens: 60 + 45,
			outputTokens: 20 + 30,
			cacheReadTokens: 30 + 10,
			cacheCreationTokens: 10 + 5,
			accounting: { cost: { status: 'exact', costUsdTicks: '9007199254741006' } },
		});
		expect(result.byModel.map((m) => [m.label, m.inputTokens, m.accounting?.cost])).toEqual([
			['grok-fixture', 60, turns[0].cost],
			['unknown-model-raw', 45, turns[1].cost],
		]);
		expect(bd.byModel.map((m) => m.rawModel)).toEqual(turns.map((m) => m.model));
		expect(bd.accounting).not.toBe(native.accounting);
		expect(bd.byModel[0].accounting).not.toBe(turns[0]);
		expect(Object.values(result.series.byDay)).toEqual([210]);
	});

	it.each([
		{ status: 'unknown' },
		{ status: 'partial', costUsdTicks: '0' },
		{ status: 'exact', costUsdTicks: '0' },
	] as const)('keeps $status cost evidence distinct from compatibility zero', (cost) => {
		const { status } = cost;
		const bd = toBreakdown(
			'grok',
			makeInfo({
				...native,
				accounting: {
					...native.accounting!,
					cost,
					models: undefined,
					completeness: status === 'exact' ? 'complete' : 'partial',
				},
			}),
			accounts[0]
		);
		const result = aggregate([bd], {});
		expect(result.totals.costUsd).toBe(0);
		expect(result.totals.accounting?.cost).toEqual(cost);
		expect(usageCostUsd(result.totals.accounting!.cost)).toBe(status === 'unknown' ? undefined : 0);
		expect(result.coverageByAgent.grok).toBe(status === 'exact' ? 'full' : 'partial');
		expect(result.byModel[0].accounting?.cost).toEqual(cost);
	});

	it.each([false, true])(
		'retains interrupted coverage regardless of order (reverse=%s)',
		(reverse) => {
			const interrupted = toBreakdown(
				'grok',
				makeInfo({
					...native,
					sessionId: 'interrupted',
					accounting: {
						...native.accounting!,
						completeness: 'partial',
						cost: { status: 'unknown' },
						models: [{ ...turns[0], cost: { status: 'unknown' } }],
					},
				}),
				accounts[1]
			);
			const all = [interrupted, toBreakdown('grok', native, accounts[0])];
			const result = aggregate(reverse ? all.reverse() : all, {});
			expect(result.totals.inputTokens).toBe(210);
			expect(result.coverageByAgent.grok).toBe('partial');
			expect(result.totals.accounting?.cost).toMatchObject({
				status: 'partial',
				costUsdTicks: '9007199254741006',
			});
			expect(result.byAccount.find((a) => a.key.endsWith(accounts[1]))?.accounting?.cost).toEqual({
				status: 'unknown',
			});
			expect(result.byModel.find((m) => m.label === 'grok-fixture')?.accounting?.cost.status).toBe(
				'partial'
			);
		}
	);

	it('keeps unknown native dates out of timelines without losing lifetime totals', () => {
		const bd = toBreakdown(
			'grok',
			makeInfo({ ...native, timestamp: '', modifiedAt: '' }),
			accounts[0]
		);
		const result = aggregate([bd], {});
		expect(bd.timestampMs).toBe(0);
		expect(result.totals.inputTokens).toBe(105);
		expect(result.timeline).toEqual([]);
		expect(result.series.byDay).toEqual({});
		expect(result.series.byHour).toEqual({});
		expect(result.series.bySessionByDay).toEqual({});
	});

	describe('collection through isolated ports', () => {
		let cache: TokenUsageCache;
		const listSessions = vi.fn();

		beforeEach(() => {
			vi.mocked(getStatsDB).mockReset();
			vi.mocked(getSessionStorage).mockReset();
			vi.mocked(getProviderAccountDirs).mockReset();
			listSessions.mockReset();
			// Reuse the real in-memory cache; every disk boundary is replaced.
			cache = new TokenUsageCache(path.join(project, 'cache.json'));
			vi.spyOn(cache, 'load').mockResolvedValue(undefined);
			vi.spyOn(cache, 'persist').mockResolvedValue(undefined);
			vi.spyOn(cache, 'get');
			vi.spyOn(cache, 'set');
			setTokenUsageCacheForTest(cache);
			vi.mocked(getStatsDB).mockReturnValue({
				isReady: () => true,
				getSessionLifecycleEvents: () =>
					[project, path.join(project, 'alias')].map((projectPath) => ({
						agentType: 'grok',
						projectPath,
						isRemote: false,
					})),
			} as unknown as ReturnType<typeof getStatsDB>);
			vi.mocked(getSessionStorage).mockReturnValue({ listSessions } as unknown as ReturnType<
				typeof getSessionStorage
			>);
			vi.mocked(getProviderAccountDirs).mockResolvedValue(accounts);
		});

		it('keeps colliding account IDs separate, deduplicates cwd aliases and omits ambiguous tab series', async () => {
			listSessions.mockImplementation(async (_project, _ssh, account) => [
				makeInfo({
					...native,
					inputTokens: account === accounts[0] ? 105 : 7,
					accounting: { ...native.accounting!, models: undefined },
				}),
			]);
			const result = await getTokenUsageAggregate({}, true);
			expect(result.totals).toMatchObject({ sessionCount: 2, inputTokens: 112 });
			expect(result.byAccount.map((a) => [a.key, a.inputTokens])).toEqual([
				[`grok::${accounts[0]}`, 105],
				[`grok::${accounts[1]}`, 7],
			]);
			expect(result.byProject).toHaveLength(1);
			expect(result.series.bySessionByDay).toEqual({});
			expect(Object.values(result.series.byDay)).toEqual([322]);
			expect(new Set(vi.mocked(cache.set).mock.calls.map(([key]) => key)).size).toBe(2);
			expect(
				new Set(vi.mocked(cache.set).mock.calls.map(([, , bd]) => bd.accounting?.scopeId)).size
			).toBe(2);
			for (const account of accounts)
				expect(listSessions).toHaveBeenCalledWith(project, undefined, account, {
					onSkippedFile: expect.any(Function),
				});
		});

		it('refreshes usage-only changes and unavailable usage despite unchanged metadata', async () => {
			vi.mocked(getProviderAccountDirs).mockResolvedValue([accounts[0]]);
			listSessions.mockResolvedValue([native]);
			const initial = await getTokenUsageAggregate({}, true);
			const next = makeInfo({
				...native,
				inputTokens: 106,
				accounting: {
					...native.accounting!,
					cost: { status: 'exact', costUsdTicks: '9007199254741007' },
				},
			});
			listSessions.mockResolvedValue([next]);
			const refreshed = await getTokenUsageAggregate({}, true);
			expect(initial.totals.inputTokens).toBe(105);
			expect(refreshed.totals.inputTokens).toBe(106);
			expect(refreshed.totals.accounting?.cost).toEqual(next.accounting!.cost);
			listSessions.mockResolvedValue([
				makeInfo({
					...native,
					accounting: {
						...native.accounting!,
						source: 'none',
						completeness: 'unknown',
						cost: { status: 'unknown' },
						models: undefined,
					},
				}),
			]);
			const unavailable = await getTokenUsageAggregate({}, true);
			expect(unavailable.totals.accounting?.cost).toEqual({ status: 'unknown' });
			expect(unavailable.coverageByAgent.grok).toBe('partial');
			expect(cache.get).not.toHaveBeenCalled();
			expect(
				new Set(vi.mocked(cache.set).mock.calls.map(([, fingerprint]) => fingerprint)).size
			).toBe(1);
		});
	});
});

describe('bucketStart', () => {
	it('rounds down to the hour for hour granularity', () => {
		const ms = new Date(2026, 2, 15, 13, 45, 30).getTime();
		expect(bucketStart(ms, 'hour')).toBe(new Date(2026, 2, 15, 13).getTime());
	});

	it('rounds down to local midnight for day granularity', () => {
		const ms = new Date(2026, 2, 15, 13, 45, 30).getTime();
		const start = new Date(bucketStart(ms, 'day'));
		expect(start.getHours()).toBe(0);
		expect(start.getMinutes()).toBe(0);
		expect(start.getDate()).toBe(15);
	});

	it('rounds down to the first of the month for month granularity', () => {
		const ms = new Date(2026, 2, 15, 13, 45, 30).getTime();
		const start = new Date(bucketStart(ms, 'month'));
		expect(start.getDate()).toBe(1);
		expect(start.getMonth()).toBe(2);
	});

	it('rounds down to Monday for week granularity', () => {
		// 2026-03-15 is a Sunday; the containing week (Mon-start) begins 2026-03-09.
		const ms = new Date(2026, 2, 15, 13, 0, 0).getTime();
		const start = new Date(bucketStart(ms, 'week'));
		expect(start.getDay()).toBe(1); // Monday
		expect(start.getDate()).toBe(9);
	});
});

describe('aggregate - byAccount', () => {
	it('splits totals across provider accounts instead of blending them', () => {
		const all = [
			breakdown({
				sessionId: 's1',
				accountKey: '/home/u/.claude',
				byModel: [model({ inputTokens: 100, costUsd: 1 })],
			}),
			breakdown({
				sessionId: 's2',
				accountKey: '/home/u/.claude-work',
				byModel: [model({ inputTokens: 300, costUsd: 3 })],
			}),
		];

		const agg = aggregate(all, {});
		expect(agg.byAccount).toHaveLength(2);
		// Sorted by highest spend first. Keyed by provider AND account so two
		// providers' default accounts cannot land in one row.
		expect(agg.byAccount[0].key).toBe('claude-code::/home/u/.claude-work');
		expect(agg.byAccount[0].label).toBe('Claude Code - work');
		expect(agg.byAccount[0].costUsd).toBe(3);
		expect(agg.byAccount[1].label).toBe('Claude Code - Default account');
		expect(agg.byAccount[1].costUsd).toBe(1);
		// Grand total still reconciles to the sum of the accounts.
		expect(agg.totals.costUsd).toBe(4);
	});

	it('keeps two Codex accounts in separate rows', () => {
		const all = [
			breakdown({
				sessionId: 'c1',
				agentType: 'codex',
				accountKey: '/home/u/.codex',
				byModel: [model({ inputTokens: 100, costUsd: 1 })],
			}),
			breakdown({
				sessionId: 'c2',
				agentType: 'codex',
				accountKey: '/home/u/.codex-project-acc-1',
				byModel: [model({ inputTokens: 300, costUsd: 3 })],
			}),
		];

		const agg = aggregate(all, {});
		expect(agg.byAccount.map((g) => g.label)).toEqual([
			'Codex - project-acc-1',
			'Codex - Default account',
		]);
	});

	it('does not collide the default accounts of different providers', () => {
		// Every provider with no account split reports the same literal
		// DEFAULT_ACCOUNT_KEY. Keyed on that alone, these merged into one
		// unlabelled "Default" row whose cost summed four different vendors.
		const all = [
			breakdown({
				sessionId: 'o1',
				agentType: 'opencode',
				accountKey: DEFAULT_ACCOUNT_KEY,
				byModel: [model({ inputTokens: 100, costUsd: 1 })],
			}),
			breakdown({
				sessionId: 'f1',
				agentType: 'factory-droid',
				accountKey: DEFAULT_ACCOUNT_KEY,
				byModel: [model({ inputTokens: 300, costUsd: 3 })],
			}),
		];

		const agg = aggregate(all, {});
		expect(agg.byAccount).toHaveLength(2);
		expect(agg.byAccount.map((g) => g.key)).toEqual(['factory-droid', 'opencode']);
		expect(agg.byAccount.map((g) => g.label)).toEqual(['Factory Droid', 'OpenCode']);
	});

	it('counts a session once per account even when it spans several models', () => {
		const all = [
			breakdown({
				accountKey: '/home/u/.claude',
				byModel: [
					model({ model: 'claude-opus-4-8', inputTokens: 10, costUsd: 1 }),
					model({ model: 'claude-haiku-4-5', inputTokens: 5, costUsd: 0.1 }),
				],
			}),
		];

		const agg = aggregate(all, {});
		expect(agg.byAccount).toHaveLength(1);
		expect(agg.byAccount[0].sessionCount).toBe(1);
	});
});

describe('accountGroup', () => {
	const { accountGroup } = _internal;

	it('names the account and the provider it belongs to', () => {
		expect(accountGroup('claude-code', '/home/u/.claude-gmail')).toEqual({
			key: 'claude-code::/home/u/.claude-gmail',
			label: 'Claude Code - gmail',
		});
	});

	it('humanizes the implicit default account dir', () => {
		expect(accountGroup('codex', '/home/u/.codex').label).toBe('Codex - Default account');
	});

	it('falls back to the provider itself when it has no account concept', () => {
		expect(accountGroup('opencode', DEFAULT_ACCOUNT_KEY)).toEqual({
			key: 'opencode',
			label: 'OpenCode',
		});
	});
});

describe('buildSeries', () => {
	const { buildSeries, localDayKey } = _internal;
	const ALL = -Infinity;
	const NONE = Infinity;

	/** A breakdown whose tokens land on a known local day. */
	function at(ms: number, overrides: Partial<SessionTokenBreakdown> = {}) {
		return breakdown({
			timestampMs: ms,
			byModel: [model({ inputTokens: 10, outputTokens: 5, costUsd: 1 })],
			inputTokens: 10,
			outputTokens: 5,
			...overrides,
		});
	}

	it('buckets tokens by local day, hour, agent, and provider session', () => {
		const ms = new Date(2026, 4, 20, 14, 30).getTime();
		const s = buildSeries([at(ms, { sessionId: 'prov-1', agentType: 'claude-code' })], ALL, NONE);
		const day = localDayKey(ms);

		expect(s.byDay[day]).toBe(15);
		expect(s.byHour['14']).toBe(15);
		expect(s.byAgentByDay['claude-code'][day]).toBe(15);
		expect(s.bySessionByDay['prov-1'][day]).toBe(15);
	});

	it('sums several sessions landing on the same day', () => {
		const ms = new Date(2026, 4, 20, 9, 0).getTime();
		const s = buildSeries([at(ms, { sessionId: 'a' }), at(ms, { sessionId: 'b' })], ALL, NONE);
		expect(s.byDay[localDayKey(ms)]).toBe(30);
		expect(Object.keys(s.bySessionByDay)).toHaveLength(2);
	});

	it('splits tokens by session origin and ignores sessions with none', () => {
		const ms = new Date(2026, 4, 20, 9, 0).getTime();
		const s = buildSeries(
			[
				at(ms, { sessionId: 'a', origin: 'user' }),
				at(ms, { sessionId: 'b', origin: 'auto' }),
				at(ms, { sessionId: 'c' }), // no origin recorded
			],
			ALL,
			NONE
		);
		expect(s.bySource).toEqual({ user: 15, auto: 15 });
	});

	it('excludes sessions outside the query window', () => {
		const inside = new Date(2026, 4, 20, 9, 0).getTime();
		const outside = new Date(2020, 0, 1, 9, 0).getTime();
		const s = buildSeries([at(inside), at(outside, { sessionId: 'old' })], inside - 1000, NONE);
		expect(Object.keys(s.byDay)).toEqual([localDayKey(inside)]);
	});

	it('skips zero-token sessions entirely', () => {
		const ms = new Date(2026, 4, 20, 9, 0).getTime();
		const s = buildSeries(
			[breakdown({ timestampMs: ms, byModel: [], inputTokens: 0, outputTokens: 0 })],
			ALL,
			NONE
		);
		expect(s.byDay).toEqual({});
		expect(s.bySessionByDay).toEqual({});
	});

	it('never writes through a conversation id that names a prototype key', () => {
		const ms = new Date(2026, 4, 20, 9, 0).getTime();
		const day = localDayKey(ms);
		try {
			const s = buildSeries(
				[
					at(ms, { sessionId: '__proto__' }),
					at(ms, { sessionId: 'constructor', agentType: '__proto__' }),
				],
				ALL,
				NONE
			);
			expect(Object.getOwnPropertyDescriptor(s.bySessionByDay, '__proto__')?.value).toEqual({
				[day]: 15,
			});
			expect(Object.getOwnPropertyDescriptor(s.bySessionByDay, 'constructor')?.value).toEqual({
				[day]: 15,
			});
			expect(({} as Record<string, unknown>)[day]).toBeUndefined();
		} finally {
			delete (Object.prototype as Record<string, unknown>)[day];
			delete (Function.prototype as Record<string, unknown>)[day];
		}
	});

	it('keeps a timestamp-less session out of the day/hour buckets but still in bySource', () => {
		const s = buildSeries([at(0, { origin: 'user' })], ALL, NONE);
		expect(s.byDay).toEqual({});
		expect(s.byHour).toEqual({});
		expect(s.bySource.user).toBe(15);
	});
});

describe('token speed', () => {
	const hour = new Date(2026, 4, 20, 14, 0).getTime();
	const speedBucket = (overrides: Partial<TokenSpeedBucket> = {}): TokenSpeedBucket => ({
		startMs: hour,
		model: 'claude-opus-4-8',
		calls: 2,
		inputTokens: 1000,
		outputTokens: 200,
		durationMs: 4000,
		...overrides,
	});

	it('carries a storage-supplied speed split onto the breakdown, and omits an empty one', () => {
		const withSpeed = toBreakdown('claude-code', makeInfo({ speed: [speedBucket()] }));
		expect(withSpeed.speed).toEqual([speedBucket()]);

		const withoutSpeed = toBreakdown('claude-code', makeInfo({ speed: [] }));
		expect(withoutSpeed).not.toHaveProperty('speed');
	});

	it('summarizes speed per provider and model in the aggregate', () => {
		const all = [
			breakdown({ sessionId: 'a', timestampMs: hour + 60_000, speed: [speedBucket()] }),
			breakdown({
				sessionId: 'b',
				agentType: 'codex',
				timestampMs: hour + 60_000,
				speed: [
					speedBucket({ model: 'gpt-5', outputTokens: 50, inputTokens: 0, durationMs: 1000 }),
				],
			}),
			// No speed data: absent from the speed summary, not counted as zero.
			breakdown({ sessionId: 'c', agentType: 'opencode', timestampMs: hour + 60_000 }),
		];

		const { speed } = aggregate(all, { granularity: 'day' });
		expect(speed.overall.calls).toBe(4);
		expect(speed.overall.avgOutputTps).toBeCloseTo(250 / 5);
		expect(speed.byAgent.map((g) => g.key).sort()).toEqual(['claude-code', 'codex']);
		expect(speed.byAgent.find((g) => g.key === 'codex')?.label).toBe('Codex');
		expect(speed.byModel.map((g) => g.key).sort()).toEqual(['claude-opus-4-8', 'gpt-5']);
		expect(speed.measuredAgents).toEqual(['claude-code', 'codex']);
	});

	it('filters speed by the hour each call finished, not by session activity', () => {
		const since = hour + 2 * 3_600_000;
		const all = [
			breakdown({
				timestampMs: since + 3_600_000,
				speed: [
					speedBucket({ startMs: hour }), // before the window
					speedBucket({ startMs: since + 3_600_000, outputTokens: 900 }),
				],
			}),
		];

		const { speed } = aggregate(all, { sinceMs: since });
		expect(speed.overall.outputTokens).toBe(900);
	});

	it('merges stream-timed calls with the transcript ones, and names every measurable provider', () => {
		const all = [breakdown({ sessionId: 'a', timestampMs: hour + 60_000, speed: [speedBucket()] })];
		const stream = [{ agentType: 'pi', buckets: [speedBucket({ model: 'gpt-5.5', calls: 3 })] }];

		const { speed } = aggregate(all, { granularity: 'day' }, undefined, hour + 3_600_000, stream);
		expect(speed.overall.calls).toBe(5);
		expect(speed.measuredAgents).toEqual(['claude-code', 'pi']);
		// From the capabilities: every provider whose tokenSpeedMeasurement is not 'none'.
		expect(speed.measurableAgents).toEqual(
			expect.arrayContaining(['claude-code', 'codex', 'copilot-cli', 'omp', 'opencode', 'pi'])
		);
		expect(speed.measurableAgents).not.toContain('grok');
		expect(speed.measurableAgents).not.toContain('terminal');
	});
});

describe('Grok usage aggregation', () => {
	const exact = (usd: number): UsageCost => ({
		status: 'exact',
		costUsdTicks: String(Math.round(usd * 1e10)),
	});
	type Accounting = NonNullable<AgentSessionInfo['accounting']>;
	/** Normalized storage output (Grok storage fixtures), derived through toBreakdown. */
	function grokInfo(
		sessionId: string,
		over: {
			account?: string;
			project?: string;
			model?: string;
			day?: string;
			input?: number;
			cacheRead?: number;
			cacheCreation?: number;
			cost?: UsageCost;
			completeness?: Accounting['completeness'];
			origin?: AgentSessionInfo['origin'];
		} = {}
	): AgentSessionInfo {
		const { input = 100, cacheRead = 0, cacheCreation = 0, cost = exact(1) } = over;
		const completeness = over.completeness ?? 'complete';
		const detail = {
			model: over.model ?? 'grok-fixture',
			inputTokens: input,
			outputTokens: 10,
			cacheReadInputTokens: cacheRead,
			cacheCreationInputTokens: cacheCreation,
			completeness,
			cost,
		};
		return makeInfo({
			sessionId,
			projectPath: over.project ?? '/proj/grok',
			timestamp: over.day ?? '2026-01-15T12:00:00Z',
			modifiedAt: over.day ?? '2026-01-15T12:00:00Z',
			inputTokens: input,
			outputTokens: 10,
			cacheReadTokens: cacheRead,
			cacheCreationTokens: cacheCreation,
			origin: over.origin,
			accounting: {
				source: 'runtime-stream',
				scope: 'native-session',
				reporting: 'snapshot',
				providerSessionId: sessionId,
				cacheReadCounting: 'beside-input',
				cacheCreationCounting: 'beside-input',
				completeness,
				childInclusion: 'completed',
				childCompleteness: 'unknown',
				cost,
				models: [detail],
			} as Accounting,
		});
	}
	const grok = (
		sessionId: string,
		over: Parameters<typeof grokInfo>[1] & { account?: string } = {}
	) => toBreakdown('grok', grokInfo(sessionId, over), over.account ?? '/home/u/.grok-alpha');
	const tokenKeys = [
		'inputTokens',
		'outputTokens',
		'cacheReadTokens',
		'cacheCreationTokens',
	] as const;

	it('counts the lifetime snapshot once when model detail covers only the resumed call', () => {
		const first = grokInfo('resumed');
		const info = makeInfo({
			...first,
			inputTokens: 300,
			outputTokens: 40,
			accounting: {
				...first.accounting!,
				cost: exact(2),
				models: [{ ...first.accounting!.models![0], inputTokens: 120, cost: exact(0.5) }],
			},
		});
		const bd = toBreakdown('grok', info, '/home/u/.grok-alpha');
		const result = aggregate([bd], {});
		expect(result.totals).toMatchObject({ sessionCount: 1, inputTokens: 300, outputTokens: 40 });
		expect(result.totals.accounting?.cost).toEqual(exact(2));
		expect(result.byModel.map((m) => [m.inputTokens, m.accounting?.cost])).toEqual([
			[120, exact(0.5)],
		]);
		expect(Object.values(result.series.byDay)).toEqual([340]);
	});

	it('reconciles every exported group to the totals across accounts, models, projects and days', () => {
		const all = [
			grok('a1', {
				input: 100,
				cacheRead: 40,
				cacheCreation: 5,
				model: 'grok-a',
				project: '/p/one',
			}),
			grok('a2', {
				input: 50,
				cacheCreation: 20,
				cost: exact(0.25),
				model: 'grok-b',
				project: '/p/two',
				day: '2026-01-16T12:00:00Z',
			}),
			grok('a1', {
				account: '/home/u/.grok-beta',
				input: 7,
				cacheRead: 3,
				cacheCreation: 1,
				cost: exact(0),
				model: 'grok-a',
				project: '/p/one',
				day: '2026-01-16T12:00:00Z',
			}),
		];
		// Day slices, so the two days stay apart (an open window picks its own,
		// coarser granularity from the span up to now).
		const result = aggregate(all, { granularity: 'day' });
		// Cache buckets stay disjoint from input; nothing is folded or double-added.
		expect(result.totals).toMatchObject({
			sessionCount: 3,
			inputTokens: 157,
			outputTokens: 30,
			cacheReadTokens: 43,
			cacheCreationTokens: 26,
		});
		expect(result.totals.accounting?.cost).toMatchObject(exact(1.25));
		expect(result.byAccount.map((a) => a.key)).toEqual([
			'grok::/home/u/.grok-alpha',
			'grok::/home/u/.grok-beta',
		]);
		expect(result.byModel.map((m) => m.key)).toEqual(
			['grok-a', 'grok-b'].map((m) => JSON.stringify(['grok', m]))
		);
		for (const groups of [
			result.byAgent,
			result.byAccount,
			result.byProject,
			result.byModel,
			result.timeline,
		]) {
			for (const key of [...tokenKeys, 'sessionCount'] as const)
				expect(groups.reduce((sum, g) => sum + g[key], 0)).toBe(result.totals[key]);
		}
		// The timeline is dense over the window; two of its slices hold the sessions.
		expect(result.timeline.filter((bucket) => bucket.sessionCount > 0)).toHaveLength(2);
		// The payload the dashboard exports survives a JSON round trip unchanged.
		expect(JSON.parse(JSON.stringify(result))).toEqual(result);
	});

	it('mixes unknown, zero and partial Grok spend without converting unknown to zero', () => {
		const result = aggregate(
			[
				grok('unknown', {
					account: '/home/u/.grok-a',
					cost: { status: 'unknown' },
					completeness: 'unknown',
				}),
				grok('zero', { account: '/home/u/.grok-b', cost: exact(0) }),
				grok('partial', {
					account: '/home/u/.grok-c',
					cost: { status: 'partial', costUsdTicks: '5000000000' },
					completeness: 'partial',
				}),
			],
			{}
		);
		expect(result.totals.accounting?.cost.status).toBe('partial');
		expect(usageCostUsd(result.totals.accounting!.cost)).toBe(0.5);
		expect(result.coverageByAgent.grok).toBe('partial');
		const account = (suffix: string) =>
			result.byAccount.find((a) => a.key.endsWith(suffix))!.accounting!.cost;
		expect(account('grok-a')).toEqual({ status: 'unknown' });
		expect(usageCostUsd(account('grok-a'))).toBeUndefined();
		expect(account('grok-b')).toEqual(exact(0));
		expect(usageCostUsd(account('grok-b'))).toBe(0);
	});

	it.each([false, true])(
		'keeps summed legacy reported spend beside exact Grok spend (reverse=%s)',
		(reverse) => {
			const legacy = breakdown({
				sessionId: 'claude',
				byModel: [model({ costUsd: 0.1 }), model({ model: 'claude-fable-5', costUsd: 0.2 })],
			});
			const all = [grok('g', { cost: exact(1) }), legacy];
			const result = aggregate(reverse ? all.reverse() : all, {});
			expect(result.totals.accounting?.cost.status).toBe('partial');
			expect(usageCostUsd(result.totals.accounting!.cost)).toBeCloseTo(1.3, 10);
			expect(result.byAgent.find((a) => a.key === 'grok')?.accounting?.cost).toEqual(exact(1));
			expect(result.byAgent.find((a) => a.key === 'claude-code')?.costUsd).toBeCloseTo(0.3, 10);
		}
	);

	it('attributes interactive and Auto Run Grok tokens by origin and carries no quota data', () => {
		const result = aggregate(
			[
				grok('typed', { origin: 'user', input: 30 }),
				grok('auto-run', { origin: 'auto', input: 70, account: '/home/u/.grok-beta' }),
			],
			{}
		);
		expect(result.series.bySource).toEqual({ user: 40, auto: 80 });
		expect(result.byAgent).toHaveLength(1);
		expect(result.byAgent[0]).toMatchObject({ key: 'grok', sessionCount: 2, inputTokens: 100 });
		expect(Object.keys(result).sort()).toEqual(
			[
				'byAccount',
				'byAgent',
				'byModel',
				'byProject',
				'coverageByAgent',
				'excluded',
				'generatedAtMs',
				'granularity',
				'series',
				'speed',
				'timeline',
				'totals',
				'windowEndMs',
				'windowStartMs',
			].sort()
		);
		expect(JSON.stringify(result)).not.toMatch(/quota|balance|unlimited|reset/i);
	});
});

// A range never reaches before the first use of Maestro here, where lifetime
// totals start, so no range can hold more than the lifetime total.
describe('startAtFirstUse', () => {
	const { startAtFirstUse } = _internal;
	const firstUsedMs = Date.UTC(2025, 10, 22);

	it('moves an all-time or earlier start up to the first use', () => {
		expect(startAtFirstUse({ granularity: 'day' } as never, firstUsedMs)).toMatchObject({
			sinceMs: firstUsedMs,
		});
		expect(startAtFirstUse({ sinceMs: 0 } as never, firstUsedMs)).toMatchObject({
			sinceMs: firstUsedMs,
		});
	});

	it('leaves a later start, or an unknown first use, as asked', () => {
		const later = { sinceMs: firstUsedMs + 1 } as never;
		expect(startAtFirstUse(later, firstUsedMs)).toBe(later);
		const all = {} as never;
		expect(startAtFirstUse(all, undefined)).toBe(all);
	});
});
