/**
 * Phase 03 task #4 - unit tests for `cue-stats-query.ts`.
 *
 * The aggregation function reads from two upstream subsystems we'd rather
 * keep out of the test runtime:
 *   1. `getCueEventsForStats()` from `cue-db` - backed by `better-sqlite3`,
 *      whose native binding is built for Electron's NODE_MODULE_VERSION and
 *      fails to load under vitest (every other Cue test works around this
 *      the same way; see `cue-db.test.ts` and `cue-chain-lineage.test.ts`).
 *   2. `getSessionTokenSummaries()` + `getAgentTypesForSessions()` from the
 *      token accessor - which themselves read `session_lifecycle` and dispatch
 *      to per-agent storage.
 *
 * We mock both at the module boundary and seed deterministic event lists +
 * token summaries per test, then assert on the aggregation output. This
 * exercises the actual pipeline/agent/subscription rollups, chain forest
 * builder, time-series bucketing, and coverage-warning logic - none of which
 * touch SQL.
 *
 * Token attribution joins on the provider session id; these fixtures set each
 * event's `providerSessionId` equal to its `sessionId` for brevity (the
 * id-space split is exercised in `cue-token-accessor.test.ts`), and key
 * `mockSummaries` by that shared id.
 */

import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';
import type { CueEventRecord } from '../../../main/cue/cue-db';
import type { CueDailyProfile, CueDailyStats } from '../../../main/cue/stats/cue-daily-rollup';
import type { SessionTokenSummary } from '../../../main/cue/stats/cue-token-accessor';

// ─── Mocks ──────────────────────────────────────────────────────────────────

let mockEvents: Array<CueEventRecord & { orphaned?: boolean }> = [];
let mockSummaries = new Map<string, SessionTokenSummary>();
let mockDailyStats: CueDailyStats[] = [];
let mockDailyProfiles: Array<CueDailyProfile & { day: string }> = [];
let mockStatsSince: string | null = null;

vi.mock('../../../main/cue/cue-db', () => ({
	getCueEventsForStats: vi.fn((sinceMs: number) =>
		mockEvents.filter((e) => e.createdAt >= sinceMs)
	),
	getCueDailyStats: vi.fn(() => mockDailyStats),
	getCueDailyProfiles: vi.fn(() => mockDailyProfiles),
	getCueStatsSince: vi.fn(() => mockStatsSince),
}));

vi.mock('../../../main/cue/cue-recovery-service', () => ({
	ORPHANED_RUN_MESSAGE: 'orphaned-run',
}));

vi.mock('../../../main/cue/stats/cue-token-accessor', () => ({
	getSessionTokenSummaries: vi.fn(
		async (lookups: Array<{ maestroSessionId: string; providerSessionId: string }>) => {
			const result = new Map<string, SessionTokenSummary>();
			for (const { providerSessionId } of lookups) {
				const summary = mockSummaries.get(providerSessionId);
				if (summary) result.set(providerSessionId, summary);
			}
			return result;
		}
	),
	// Agent type is keyed by the Maestro agent id; in these fixtures that equals
	// the (shared) summary key, so derive the label from the seeded summaries.
	getAgentTypesForSessions: vi.fn((maestroSessionIds: string[]) => {
		const result = new Map<string, string>();
		for (const id of maestroSessionIds) {
			const agentType = mockSummaries.get(id)?.agentType;
			if (agentType) result.set(id, agentType);
		}
		return result;
	}),
}));

import { addLocalDays, toLocalYmd } from '../../../shared/localDay';
import { emptyRunTotals } from '../../../main/cue/stats/cue-run-totals';
import {
	getCueStatsAggregation,
	getCueStatsSourceTotals,
} from '../../../main/cue/stats/cue-stats-query';

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeEvent(
	overrides: Partial<CueEventRecord & { orphaned: boolean }> = {}
): CueEventRecord & { orphaned?: boolean } {
	const id = overrides.id ?? 'evt-1';
	const sessionId = overrides.sessionId ?? 'session-1';
	return {
		id,
		type: 'time.heartbeat',
		triggerName: 'trigger',
		sessionId,
		subscriptionName: 'sub-default',
		status: 'completed',
		createdAt: Date.now(),
		completedAt: null,
		payload: null,
		pipelineId: null,
		chainRootId: id,
		parentEventId: null,
		// Default the provider session id to the Maestro session id so token
		// attribution resolves; tests that care about the distinction override it.
		providerSessionId: overrides.providerSessionId ?? sessionId,
		...overrides,
	};
}

function makeSummary(overrides: Partial<SessionTokenSummary> = {}): SessionTokenSummary {
	return {
		sessionId: 'session-1',
		agentType: 'claude-code',
		inputTokens: 100,
		outputTokens: 50,
		cacheReadTokens: 10,
		cacheCreationTokens: 5,
		costUsd: 0.01,
		windowStartMs: 0,
		windowEndMs: 0,
		coverage: 'full',
		...overrides,
	};
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('cue-stats-query - getCueStatsAggregation', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEvents = [];
		mockSummaries = new Map();
		mockDailyStats = [];
		mockDailyProfiles = [];
		mockStatsSince = null;
		// 'day' starts at local midnight and most cases place events minutes before
		// Date.now(). Pin the clock to local noon so a run just after midnight does
		// not drop them into yesterday (seen on CI at 00:03 UTC).
		const noon = new Date();
		noon.setHours(12, 0, 0, 0);
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(noon);
		onTestFinished(() => {
			vi.useRealTimers();
		});
	});

	describe('totals', () => {
		it('sums occurrences, success/failure counts, durations, and tokens across events', async () => {
			const now = Date.now();
			mockEvents = [
				makeEvent({
					id: 'e1',
					sessionId: 's1',
					status: 'completed',
					createdAt: now - 60_000,
					completedAt: now - 30_000,
				}),
				makeEvent({
					id: 'e2',
					sessionId: 's2',
					status: 'failed',
					createdAt: now - 50_000,
					completedAt: now - 25_000,
				}),
				makeEvent({
					id: 'e3',
					sessionId: 's3',
					status: 'running',
					createdAt: now - 10_000,
					completedAt: null,
				}),
			];
			mockSummaries.set(
				's1',
				makeSummary({
					sessionId: 's1',
					inputTokens: 100,
					outputTokens: 40,
					cacheReadTokens: 10,
					cacheCreationTokens: 5,
					costUsd: 0.01,
				})
			);
			mockSummaries.set(
				's2',
				makeSummary({
					sessionId: 's2',
					inputTokens: 200,
					outputTokens: 80,
					cacheReadTokens: 20,
					cacheCreationTokens: 10,
					costUsd: 0.02,
				})
			);
			mockSummaries.set(
				's3',
				makeSummary({
					sessionId: 's3',
					inputTokens: 300,
					outputTokens: 120,
					cacheReadTokens: 30,
					cacheCreationTokens: 15,
					costUsd: null,
				})
			);

			const result = await getCueStatsAggregation('day');

			expect(result.totals.occurrences).toBe(3);
			expect(result.totals.successCount).toBe(1);
			expect(result.totals.failureCount).toBe(1);
			// Only COMPLETED runs count toward run time: e1 30s. e2 failed (its span
			// is not run time) and e3 is still running.
			expect(result.totals.totalDurationMs).toBe(30_000);
			expect(result.totals.timedRunCount).toBe(1);
			expect(result.totals.totalInputTokens).toBe(600);
			expect(result.totals.totalOutputTokens).toBe(240);
			expect(result.totals.totalCacheReadTokens).toBe(60);
			expect(result.totals.totalCacheCreationTokens).toBe(30);
			// 0.01 + 0.02 = 0.03 (s3 contributes nothing - costUsd null)
			expect(result.totals.totalCostUsd).toBeCloseTo(0.03, 5);
		});

		it('reports totalCostUsd as null when no event in the window has cost data', async () => {
			mockEvents = [makeEvent({ id: 'e1', sessionId: 's1', status: 'completed' })];
			mockSummaries.set(
				's1',
				makeSummary({ sessionId: 's1', costUsd: null, agentType: 'codex', coverage: 'partial' })
			);

			const result = await getCueStatsAggregation('day');
			expect(result.totals.totalCostUsd).toBeNull();
		});
	});

	describe('byPipeline rollup', () => {
		it('groups events with the same pipeline_id together', async () => {
			mockEvents = [
				makeEvent({ id: 'e1', sessionId: 's1', pipelineId: 'pipe-a', status: 'completed' }),
				makeEvent({ id: 'e2', sessionId: 's2', pipelineId: 'pipe-a', status: 'completed' }),
				makeEvent({ id: 'e3', sessionId: 's3', pipelineId: 'pipe-b', status: 'failed' }),
			];
			mockSummaries.set('s1', makeSummary({ sessionId: 's1', inputTokens: 100 }));
			mockSummaries.set('s2', makeSummary({ sessionId: 's2', inputTokens: 200 }));
			mockSummaries.set('s3', makeSummary({ sessionId: 's3', inputTokens: 50 }));

			const result = await getCueStatsAggregation('day');

			const pipeA = result.byPipeline.find((g) => g.key === 'pipe-a');
			expect(pipeA).toBeDefined();
			expect(pipeA!.totals.occurrences).toBe(2);
			expect(pipeA!.totals.successCount).toBe(2);
			expect(pipeA!.totals.totalInputTokens).toBe(300);

			const pipeB = result.byPipeline.find((g) => g.key === 'pipe-b');
			expect(pipeB).toBeDefined();
			expect(pipeB!.totals.occurrences).toBe(1);
			expect(pipeB!.totals.failureCount).toBe(1);
			expect(pipeB!.totals.totalInputTokens).toBe(50);
		});

		it('puts NULL pipeline_id events in the "Unattributed" group, sorted last', async () => {
			mockEvents = [
				makeEvent({ id: 'e1', sessionId: 's1', pipelineId: 'pipe-a', status: 'completed' }),
				makeEvent({ id: 'e2', sessionId: 's2', pipelineId: null, status: 'completed' }),
				makeEvent({ id: 'e3', sessionId: 's3', pipelineId: null, status: 'failed' }),
			];
			mockSummaries.set('s1', makeSummary({ sessionId: 's1' }));
			mockSummaries.set('s2', makeSummary({ sessionId: 's2' }));
			mockSummaries.set('s3', makeSummary({ sessionId: 's3' }));

			const result = await getCueStatsAggregation('day');

			const unattributed = result.byPipeline.find((g) => g.label === 'Unattributed');
			expect(unattributed).toBeDefined();
			expect(unattributed!.totals.occurrences).toBe(2);
			expect(unattributed!.totals.successCount).toBe(1);
			expect(unattributed!.totals.failureCount).toBe(1);

			// Unattributed must sort last regardless of occurrences ordering.
			expect(result.byPipeline[result.byPipeline.length - 1]?.label).toBe('Unattributed');
		});
	});

	describe('chain trees', () => {
		it('builds a two-deep chain (root → child → grandchild) as one entry with three linked nodes', async () => {
			const baseTime = Date.now() - 5 * 60_000;
			mockEvents = [
				makeEvent({
					id: 'root',
					sessionId: 's1',
					subscriptionName: 'sub-root',
					chainRootId: 'root',
					parentEventId: null,
					createdAt: baseTime,
				}),
				makeEvent({
					id: 'child',
					sessionId: 's2',
					subscriptionName: 'sub-child',
					chainRootId: 'root',
					parentEventId: 'root',
					createdAt: baseTime + 1_000,
				}),
				makeEvent({
					id: 'grand',
					sessionId: 's3',
					subscriptionName: 'sub-grand',
					chainRootId: 'root',
					parentEventId: 'child',
					createdAt: baseTime + 2_000,
				}),
			];
			mockSummaries.set('s1', makeSummary({ sessionId: 's1' }));
			mockSummaries.set('s2', makeSummary({ sessionId: 's2' }));
			mockSummaries.set('s3', makeSummary({ sessionId: 's3' }));

			const result = await getCueStatsAggregation('day');

			expect(result.chains).toHaveLength(1);
			const chain = result.chains[0];
			expect(chain.rootId).toBe('root');
			expect(chain.rootSubscriptionName).toBe('sub-root');
			expect(chain.nodes).toHaveLength(3);

			// Nodes are created_at-sorted; first is the root.
			expect(chain.nodes[0]).toMatchObject({
				eventId: 'root',
				parentEventId: null,
				subscriptionName: 'sub-root',
			});
			expect(chain.nodes[1]).toMatchObject({
				eventId: 'child',
				parentEventId: 'root',
				subscriptionName: 'sub-child',
			});
			expect(chain.nodes[2]).toMatchObject({
				eventId: 'grand',
				parentEventId: 'child',
				subscriptionName: 'sub-grand',
			});
		});

		it('renders a partial chain with synthetic <partial chain> root when the root event is outside the window', async () => {
			const now = Date.now();
			// Window for 'day' is now-24h. Place root outside (older), child + grandchild inside.
			mockEvents = [
				// Note: root event is NOT in the events list - it predates the window.
				makeEvent({
					id: 'child',
					sessionId: 's2',
					subscriptionName: 'sub-child',
					chainRootId: 'orphan-root',
					parentEventId: 'orphan-root',
					createdAt: now - 60_000,
				}),
				makeEvent({
					id: 'grand',
					sessionId: 's3',
					subscriptionName: 'sub-grand',
					chainRootId: 'orphan-root',
					parentEventId: 'child',
					createdAt: now - 30_000,
				}),
			];
			mockSummaries.set('s2', makeSummary({ sessionId: 's2' }));
			mockSummaries.set('s3', makeSummary({ sessionId: 's3' }));

			const result = await getCueStatsAggregation('day');

			expect(result.chains).toHaveLength(1);
			const chain = result.chains[0];
			expect(chain.rootId).toBe('orphan-root');
			expect(chain.rootSubscriptionName).toBe('<partial chain>');
			// 1 synthetic root + 2 real events = 3 nodes
			expect(chain.nodes).toHaveLength(3);
			expect(chain.nodes[0]).toMatchObject({
				eventId: 'orphan-root',
				parentEventId: null,
				subscriptionName: '<partial chain>',
				pipelineId: null,
				agentType: null,
			});
			expect(chain.nodes[1].eventId).toBe('child');
			expect(chain.nodes[2].eventId).toBe('grand');
		});
	});

	describe('coverageWarnings', () => {
		it('emits a warning when an agent in the window reports unsupported coverage', async () => {
			mockEvents = [
				makeEvent({ id: 'e1', sessionId: 's-claude' }),
				makeEvent({ id: 'e2', sessionId: 's-unknown' }),
			];
			mockSummaries.set(
				's-claude',
				makeSummary({ sessionId: 's-claude', agentType: 'claude-code', coverage: 'full' })
			);
			mockSummaries.set(
				's-unknown',
				makeSummary({
					sessionId: 's-unknown',
					agentType: 'made-up-agent',
					coverage: 'unsupported',
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheCreationTokens: 0,
					costUsd: null,
				})
			);

			const result = await getCueStatsAggregation('day');

			expect(result.coverageWarnings.length).toBeGreaterThan(0);
			expect(
				result.coverageWarnings.some(
					(w) => w.includes('made-up-agent') && w.includes('no token data')
				)
			).toBe(true);
		});

		it('emits a warning for partial-coverage agents and stays silent when all coverage is full', async () => {
			mockEvents = [
				makeEvent({ id: 'e1', sessionId: 's-codex' }),
				makeEvent({ id: 'e2', sessionId: 's-claude' }),
			];
			mockSummaries.set(
				's-codex',
				makeSummary({ sessionId: 's-codex', agentType: 'codex', coverage: 'partial' })
			);
			mockSummaries.set(
				's-claude',
				makeSummary({ sessionId: 's-claude', agentType: 'claude-code', coverage: 'full' })
			);

			const result = await getCueStatsAggregation('day');

			expect(
				result.coverageWarnings.some((w) => w.includes('Codex') && w.includes('partial'))
			).toBe(true);
			// No warning for the full-coverage agent.
			expect(result.coverageWarnings.some((w) => w.includes('Claude Code'))).toBe(false);
		});

		it('returns no warnings when every session reports full coverage', async () => {
			mockEvents = [makeEvent({ id: 'e1', sessionId: 's-claude' })];
			mockSummaries.set(
				's-claude',
				makeSummary({ sessionId: 's-claude', agentType: 'claude-code', coverage: 'full' })
			);

			const result = await getCueStatsAggregation('day');
			expect(result.coverageWarnings).toEqual([]);
		});
	});

	describe('byTriggerType rollup', () => {
		it('groups events by event.type and sorts by occurrences desc', async () => {
			const now = Date.now();
			mockEvents = [
				makeEvent({ id: 'e1', type: 'file.changed', createdAt: now - 60_000 }),
				makeEvent({ id: 'e2', type: 'file.changed', createdAt: now - 50_000 }),
				makeEvent({ id: 'e3', type: 'file.changed', createdAt: now - 40_000 }),
				makeEvent({ id: 'e4', type: 'time.scheduled', createdAt: now - 30_000 }),
				makeEvent({ id: 'e5', type: 'time.scheduled', createdAt: now - 20_000 }),
				makeEvent({ id: 'e6', type: 'github.pull_request', createdAt: now - 10_000 }),
			];

			const result = await getCueStatsAggregation('day');

			expect(result.byTriggerType.map((g) => g.key)).toEqual([
				'file.changed',
				'time.scheduled',
				'github.pull_request',
			]);
			expect(result.byTriggerType[0].label).toBe('File Change');
			expect(result.byTriggerType[0].totals.occurrences).toBe(3);
			expect(result.byTriggerType[1].label).toBe('Scheduled');
			expect(result.byTriggerType[1].totals.occurrences).toBe(2);
			expect(result.byTriggerType[2].label).toBe('GitHub PR');
			expect(result.byTriggerType[2].totals.occurrences).toBe(1);
		});

		it('preserves the raw key as label for unknown trigger types', async () => {
			const now = Date.now();
			mockEvents = [
				makeEvent({ id: 'e1', type: 'custom.future-trigger', createdAt: now - 60_000 }),
			];

			const result = await getCueStatsAggregation('day');

			expect(result.byTriggerType).toHaveLength(1);
			expect(result.byTriggerType[0].key).toBe('custom.future-trigger');
			expect(result.byTriggerType[0].label).toBe('custom.future-trigger');
		});
	});

	describe('excludeTriggerTypes filter', () => {
		function heartbeatHeavy(now: number) {
			return [
				makeEvent({ id: 'h1', type: 'time.heartbeat', createdAt: now - 60_000 }),
				makeEvent({ id: 'h2', type: 'time.heartbeat', createdAt: now - 50_000 }),
				makeEvent({ id: 'h3', type: 'time.heartbeat', createdAt: now - 40_000 }),
				makeEvent({ id: 'f1', type: 'file.changed', createdAt: now - 30_000 }),
			];
		}

		it('drops the excluded types from totals and every rollup', async () => {
			const now = Date.now();
			mockEvents = heartbeatHeavy(now);

			const result = await getCueStatsAggregation('day', {
				excludeTriggerTypes: ['time.heartbeat'],
			});

			expect(result.totals.occurrences).toBe(1);
			expect(result.byTriggerType.map((g) => g.key)).toEqual(['file.changed']);
			expect(result.excludedTriggerTypes).toEqual(['time.heartbeat']);
			expect(result.byHourOfDay.reduce((sum, bucket) => sum + bucket.occurrences, 0)).toBe(1);
			expect(result.timeSeries.reduce((sum, bucket) => sum + bucket.occurrences, 0)).toBe(1);
		});

		it('still reports the excluded type in triggerTypeOptions with its full count', async () => {
			const now = Date.now();
			mockEvents = heartbeatHeavy(now);

			const result = await getCueStatsAggregation('day', {
				excludeTriggerTypes: ['time.heartbeat'],
			});

			expect(result.triggerTypeOptions).toEqual([
				{ key: 'time.heartbeat', label: 'Heartbeat', occurrences: 3 },
				{ key: 'file.changed', label: 'File Change', occurrences: 1 },
			]);
		});

		it('is a no-op when no exclusions are supplied', async () => {
			const now = Date.now();
			mockEvents = heartbeatHeavy(now);

			const result = await getCueStatsAggregation('day');

			expect(result.totals.occurrences).toBe(4);
			expect(result.excludedTriggerTypes).toEqual([]);
		});
	});

	describe('byHourOfDay distribution', () => {
		it('always returns 24 entries (hour 0..23) regardless of input volume', async () => {
			mockEvents = [];
			const result = await getCueStatsAggregation('day');
			expect(result.byHourOfDay).toHaveLength(24);
			expect(result.byHourOfDay.map((b) => b.hour)).toEqual(
				Array.from({ length: 24 }, (_, i) => i)
			);
		});

		it('buckets events by their local-time hour and tracks success / failure counts', async () => {
			// Build timestamps anchored to a known local hour by constructing
			// Date objects in the host TZ, so the assertion is deterministic
			// regardless of where the test runs.
			const at = (hour: number, status: string, idx: number) => {
				const d = new Date();
				d.setHours(hour, 30, 0, 0);
				return makeEvent({ id: `e-${hour}-${idx}`, status, createdAt: d.getTime() });
			};
			mockEvents = [
				at(9, 'completed', 1),
				at(9, 'completed', 2),
				at(9, 'failed', 3),
				at(14, 'completed', 1),
			];

			const result = await getCueStatsAggregation('day');

			expect(result.byHourOfDay[9]).toEqual({
				hour: 9,
				occurrences: 3,
				successCount: 2,
				failureCount: 1,
			});
			expect(result.byHourOfDay[14]).toEqual({
				hour: 14,
				occurrences: 1,
				successCount: 1,
				failureCount: 0,
			});
			// Hours with no events stay at zero.
			expect(result.byHourOfDay[0].occurrences).toBe(0);
			expect(result.byHourOfDay[23].occurrences).toBe(0);
		});
	});

	describe('completed-only durations', () => {
		it('leaves failed, timed-out, stopped and swept runs out of run time and percentiles', async () => {
			// 'day' starts at local midnight and the swept run began 2.5 hours ago, so pin the
			// clock to local noon or a run just after midnight drops it into yesterday.
			const noon = new Date();
			noon.setHours(12, 0, 0, 0);
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(noon);
			onTestFinished(() => {
				vi.useRealTimers();
			});
			const now = Date.now();
			mockEvents = [
				makeEvent({
					id: 'ok',
					status: 'completed',
					createdAt: now - 10_000,
					completedAt: now - 5_000,
				}),
				makeEvent({ id: 'f', status: 'failed', createdAt: now - 60_000, completedAt: now - 1_000 }),
				makeEvent({
					id: 't',
					status: 'timeout',
					createdAt: now - 60_000,
					completedAt: now - 1_000,
				}),
				makeEvent({
					id: 'swept',
					status: 'failed',
					orphaned: true,
					createdAt: now - 9_000_000,
					completedAt: now,
				}),
			];

			const result = await getCueStatsAggregation('day');

			expect(result.totals.occurrences).toBe(4);
			expect(result.totals.totalDurationMs).toBe(5_000);
			expect(result.totals.timedRunCount).toBe(1);
			expect(result.durationPercentiles.count).toBe(1);
			expect(result.durationPercentiles.max).toBe(5_000);
		});
	});

	describe('slowestRuns', () => {
		it('ranks finished runs of every status by span, skips running and swept runs', async () => {
			const now = Date.now();
			mockEvents = [
				makeEvent({
					id: 'ok',
					status: 'completed',
					createdAt: now - 10_000,
					completedAt: now - 5_000,
				}),
				makeEvent({ id: 'slow-fail', status: 'failed', createdAt: now - 60_000, completedAt: now }),
				makeEvent({ id: 'running', status: 'running', createdAt: now - 99_000, completedAt: null }),
				makeEvent({
					id: 'swept',
					status: 'failed',
					orphaned: true,
					createdAt: now - 9_000_000,
					completedAt: now,
				}),
			];
			mockSummaries.set('session-1', makeSummary({ inputTokens: 7, outputTokens: 3 }));

			const result = await getCueStatsAggregation('day');

			expect(result.slowestRuns.map((r) => r.eventId)).toEqual(['slow-fail', 'ok']);
			expect(result.slowestRuns[0]).toMatchObject({
				status: 'failed',
				durationMs: 60_000,
				agentType: 'claude-code',
				tokens: 10,
			});
		});
	});

	describe('zero-filled time series', () => {
		it('has one bucket per hour of the day range even when only one hour saw runs', async () => {
			const now = Date.now();
			mockEvents = [makeEvent({ id: 'e1', createdAt: now - 1_000 })];

			const result = await getCueStatsAggregation('day');

			const startOfToday = new Date(now);
			startOfToday.setHours(0, 0, 0, 0);
			expect(result.timeSeries[0].bucketStartMs).toBe(startOfToday.getTime());
			expect(result.timeSeries.length).toBe(new Date(now).getHours() + 1);
			expect(result.timeSeries.reduce((sum, b) => sum + b.occurrences, 0)).toBe(1);
			expect(result.timeSeries.filter((b) => b.occurrences === 0).length).toBe(
				result.timeSeries.length - 1
			);
		});

		it('starts an all-time series at the first run and is empty with no runs', async () => {
			expect((await getCueStatsAggregation('all')).timeSeries).toEqual([]);

			const now = Date.now();
			mockEvents = [makeEvent({ id: 'old', createdAt: now - 3 * 86_400_000 })];
			const result = await getCueStatsAggregation('all');
			// Three days ago, two days ago, yesterday, today (a DST change cannot
			// add or drop a calendar day).
			expect(result.timeSeries.length).toBe(4);
			expect(result.timeSeries[0].occurrences).toBe(1);
		});
	});

	describe('getCueStatsSourceTotals', () => {
		it('returns runs, completed run time and input+output tokens', async () => {
			const now = Date.now();
			mockEvents = [
				makeEvent({
					id: 'a',
					sessionId: 's1',
					status: 'completed',
					createdAt: now - 4_000,
					completedAt: now - 1_000,
				}),
				makeEvent({
					id: 'b',
					sessionId: 's2',
					status: 'failed',
					createdAt: now - 4_000,
					completedAt: now,
				}),
			];
			mockSummaries.set('s1', makeSummary({ sessionId: 's1', inputTokens: 10, outputTokens: 5 }));
			mockSummaries.set('s2', makeSummary({ sessionId: 's2', inputTokens: 1, outputTokens: 1 }));

			expect(await getCueStatsSourceTotals('day')).toEqual({
				occurrences: 2,
				totalDurationMs: 3_000,
				tokens: 17,
				statsSince: null,
			});
		});
	});

	describe('rolled-up days', () => {
		/** Three days ago: 5 completed runs of 2 s each, all in the 09:00 hour. */
		const seedRolledUpDay = (type = 'time.heartbeat') => {
			const day = addLocalDays(toLocalYmd(Date.now()), -3);
			mockStatsSince = day;
			mockDailyStats = [
				{
					type,
					sessionId: 'session-1',
					subscriptionName: 'sub-default',
					pipelineId: '',
					agentType: 'claude-code',
					totals: {
						...emptyRunTotals(),
						occurrences: 5,
						successCount: 5,
						totalDurationMs: 10_000,
						timedRunCount: 5,
						totalInputTokens: 100,
						totalOutputTokens: 50,
						costSum: 0.5,
						knownCostRuns: 5,
					},
				},
			];
			mockDailyProfiles = [
				{
					day,
					type,
					hours: new Map([
						[
							9,
							{
								occurrences: 5,
								successCount: 5,
								failureCount: 0,
								inputTokens: 100,
								outputTokens: 50,
							},
						],
					]),
					durations: new Map([[2_000, 5]]),
					slowest: [
						{
							eventId: 'rolled-up',
							sessionId: 'session-1',
							subscriptionName: 'sub-default',
							pipelineId: null,
							agentType: 'claude-code',
							status: 'completed',
							startedAtMs: Date.now() - 3 * 86_400_000,
							durationMs: 2_000,
							tokens: 150,
						},
					],
				},
			];
		};

		it('adds them to the runs still in the history', async () => {
			seedRolledUpDay();
			const now = Date.now();
			mockEvents = [makeEvent({ id: 'live', createdAt: now - 9_000, completedAt: now })];

			const result = await getCueStatsAggregation('month');
			expect(result.totals).toMatchObject({
				occurrences: 6,
				successCount: 6,
				totalDurationMs: 19_000,
				timedRunCount: 6,
			});
			expect(result.bySubscription).toHaveLength(1);
			expect(result.bySubscription[0].totals.occurrences).toBe(6);
			expect(result.durationPercentiles).toMatchObject({ count: 6, min: 2_000, max: 9_000 });
			expect(result.slowestRuns.map((run) => run.eventId)).toEqual(['live', 'rolled-up']);
			expect(result.byHourOfDay[9].occurrences).toBeGreaterThanOrEqual(5);
			expect(result.timeSeries.reduce((sum, b) => sum + b.occurrences, 0)).toBe(6);
			expect(result.statsSince).toBe(mockStatsSince);
			// Chains need the individual runs.
			expect(result.chains).toHaveLength(1);
		});

		it('starts an all-time series at the first rolled-up day', async () => {
			seedRolledUpDay();
			const result = await getCueStatsAggregation('all');
			expect(result.timeSeries).toHaveLength(4);
			expect(result.timeSeries[0].occurrences).toBe(5);
		});

		it('counts them in the source totals', async () => {
			seedRolledUpDay();
			expect(await getCueStatsSourceTotals('month')).toEqual({
				occurrences: 5,
				totalDurationMs: 10_000,
				tokens: 150,
				statsSince: mockStatsSince,
			});
		});
	});

	describe('bucketSizeMs', () => {
		it("is 3600000 (1 hour) for 'day'", async () => {
			const result = await getCueStatsAggregation('day');
			expect(result.bucketSizeMs).toBe(3_600_000);
		});

		it("is 3600000 (1 hour) for 'week'", async () => {
			const result = await getCueStatsAggregation('week');
			expect(result.bucketSizeMs).toBe(3_600_000);
		});

		it("is 86400000 (1 day) for 'month'", async () => {
			const result = await getCueStatsAggregation('month');
			expect(result.bucketSizeMs).toBe(86_400_000);
		});

		it("is 86400000 (1 day) for 'quarter', 'year', and 'all'", async () => {
			const quarter = await getCueStatsAggregation('quarter');
			const year = await getCueStatsAggregation('year');
			const all = await getCueStatsAggregation('all');
			expect(quarter.bucketSizeMs).toBe(86_400_000);
			expect(year.bucketSizeMs).toBe(86_400_000);
			expect(all.bucketSizeMs).toBe(86_400_000);
		});
	});
});
