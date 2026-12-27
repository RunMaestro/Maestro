/**
 * `getCueFleetSummary()` / `getCueFleetHourRuns()`: the main-process assembly
 * of the Cue fleet summary from engine state (a stub {@link CueFleetSources})
 * and the bounded SQL reads in `cue-db` (mocked here; their SQL is covered by
 * `cue-db-fleet.test.ts`). The pure bucketing, projection and attention rules
 * have their own tests under `src/__tests__/shared/cue/`; this file checks the
 * wiring between them: which reads run with which windows, which agents count
 * as live, and how names are resolved.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type {
	CueGraphSession,
	CueSessionStatus,
	CueSubscription,
} from '../../../shared/cue/contracts';
import type { CueFailureStreak } from '../../../shared/cue/failure-streak';
import type { CueAttentionItem } from '../../../shared/cue/fleet-attention';
import type { CueFlowStep } from '../../../shared/cue/fleet-flows';

const db = vi.hoisted(() => ({
	getCueFleetRunBuckets: vi.fn(),
	getCueFleetSubscriptionRuns: vi.fn(),
	getCueObservedChainEdges: vi.fn(),
	getCueSubscriptionTriggerStats: vi.fn(),
}));

vi.mock('../../../main/cue/cue-db', () => db);

import {
	getCueFleetHourRuns,
	getCueFleetSummary,
	type CueFleetSources,
} from '../../../main/cue/cue-fleet-summary';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** 10:30 local time: the current hour starts at 10:00. */
const NOW = new Date(2026, 11, 21, 10, 30).getTime();
const CURRENT_HOUR = new Date(2026, 11, 21, 10, 0).getTime();
const at = (hour: number, minute = 0) => new Date(2026, 11, 21, hour, minute).getTime();

function status(
	sessionId: string,
	sessionName: string,
	overrides: Partial<CueSessionStatus> = {}
): CueSessionStatus {
	return {
		sessionId,
		sessionName,
		toolType: 'claude-code',
		// Alpha and Bravo share one cue.yaml (see inboxSweep below).
		projectRoot: '/projects/shared',
		enabled: true,
		subscriptionCount: 1,
		activeRuns: 0,
		...overrides,
	};
}

function sub(overrides: Partial<CueSubscription> & Pick<CueSubscription, 'name'>): CueSubscription {
	return { event: 'time.heartbeat', enabled: true, prompt: 'go', ...overrides } as CueSubscription;
}

function graphSession(
	sessionId: string,
	sessionName: string,
	subscriptions: CueSubscription[]
): CueGraphSession {
	return { sessionId, sessionName, toolType: 'claude-code', subscriptions };
}

/** Alpha owns both pipelines; Nightly Digest fans out to Bravo. */
const nightlyDigest = sub({
	name: 'Nightly Digest',
	pipeline_name: 'Nightly Digest',
	event: 'time.scheduled',
	schedule_times: ['14:00'],
	agent_id: 'alpha',
	fan_out: ['Bravo'],
	fan_out_ids: ['bravo'],
});
/** Legacy unowned subscription listed under every agent that shares the cue.yaml. */
const inboxSweep = sub({
	name: 'Inbox Sweep',
	pipeline_name: 'Inbox Sweep',
	interval_minutes: 60,
});

function defaultGraph(): CueGraphSession[] {
	return [
		graphSession('alpha', 'Alpha', [nightlyDigest, inboxSweep]),
		graphSession('bravo', 'Bravo', [nightlyDigest, inboxSweep]),
	];
}

function makeSources(overrides: Partial<CueFleetSources> = {}): CueFleetSources {
	return {
		isEnabled: () => true,
		getStatus: () => [status('alpha', 'Alpha'), status('bravo', 'Bravo')],
		getGraphData: defaultGraph,
		getQueueStatus: () => new Map(),
		getActiveRunCount: () => 0,
		getRetentionDays: () => 7,
		getFailureStreaks: () => [],
		getStoredFailureStreaks: () => [],
		getAgents: () => [
			{ id: 'alpha', name: 'Alpha', projectRoot: '/projects/shared' },
			{ id: 'bravo', name: 'Bravo', projectRoot: '/projects/shared' },
		],
		getNextFireAt: () => null,
		isAgentElsewhere: () => false,
		getBatteryStatus: () => ({
			saveBattery: false,
			onBattery: false,
			subscriptions: 0,
			waiting: [],
		}),
		isHistoryAvailable: () => true,
		...overrides,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	db.getCueFleetRunBuckets.mockReturnValue([]);
	db.getCueFleetSubscriptionRuns.mockReturnValue([]);
	db.getCueObservedChainEdges.mockReturnValue([]);
	// Both pipelines have run recently, so nothing is "never fired" or overdue
	// unless a test says so.
	db.getCueSubscriptionTriggerStats.mockReturnValue([
		{
			sessionId: 'alpha',
			subscriptionName: 'Inbox Sweep',
			triggerCount: 12,
			lastTriggered: NOW - 30 * MIN,
			lastStatus: 'completed',
		},
		{
			sessionId: 'bravo',
			subscriptionName: 'Nightly Digest',
			triggerCount: 3,
			lastTriggered: at(9, 5),
			lastStatus: 'completed',
		},
	]);
});

describe('getCueFleetSummary', () => {
	it('counts each pipeline once and every agent a subscription owns or runs on', () => {
		const summary = getCueFleetSummary(
			makeSources({
				// Charlie is loaded but has no subscriptions: not part of the fleet.
				getStatus: () => [
					status('alpha', 'Alpha'),
					status('bravo', 'Bravo'),
					status('charlie', 'Charlie', { subscriptionCount: 0 }),
				],
			}),
			NOW
		);

		expect(summary.pipelineCount).toBe(2);
		expect(summary.agentCount).toBe(2);
		expect(summary.generatedAtMs).toBe(NOW);
	});

	it('sums the queue and reports running, retention and the engine flag', () => {
		const summary = getCueFleetSummary(
			makeSources({
				getQueueStatus: () =>
					new Map([
						['alpha', 2],
						['bravo', 3],
					]),
				getActiveRunCount: () => 4,
				getRetentionDays: () => 14,
			}),
			NOW
		);

		expect(summary.queued).toBe(5);
		expect(summary.running).toBe(4);
		expect(summary.retentionDays).toBe(14);
		expect(summary.engineEnabled).toBe(true);
	});

	it('reads the run buckets for the last 24 local hours and folds them into hours', () => {
		db.getCueFleetRunBuckets.mockReturnValue([
			{
				bucketStart: CURRENT_HOUR + 15 * MIN,
				heartbeat: false,
				runs: 3,
				runtimeMs: 9_000,
				failed: 1,
			},
			{ bucketStart: CURRENT_HOUR - 2 * HOUR, heartbeat: true, runs: 5, runtimeMs: 500, failed: 0 },
		]);

		const summary = getCueFleetSummary(makeSources(), NOW);

		expect(db.getCueFleetRunBuckets).toHaveBeenCalledWith({
			sinceMs: CURRENT_HOUR - 23 * HOUR,
			untilMs: CURRENT_HOUR + HOUR,
			bucketMs: 15 * MIN,
		});
		expect(summary.hours).toHaveLength(24);
		expect(summary.hours[23]).toMatchObject({
			startMs: CURRENT_HOUR,
			hour: 10,
			work: { runs: 3, runtimeMs: 9_000, failed: 1 },
			heartbeat: { runs: 0, runtimeMs: 0, failed: 0 },
		});
		expect(summary.hours[21].heartbeat).toEqual({ runs: 5, runtimeMs: 500, failed: 0 });
		expect(summary.totals).toEqual({
			work: { runs: 3, runtimeMs: 9_000, failed: 1 },
			heartbeat: { runs: 5, runtimeMs: 500, failed: 0 },
		});
	});

	it('projects upcoming fires for live owners, phased from the last run, with the average runtime', () => {
		db.getCueFleetSubscriptionRuns.mockReturnValue([
			{
				sessionId: 'alpha',
				subscriptionName: 'Inbox Sweep',
				eventType: 'time.heartbeat',
				runs: 3,
				runtimeMs: 6_000,
				finished: 2,
				failed: 0,
				lastAtMs: NOW - 30 * MIN,
			},
			// Nothing finished yet: no average, so no estimate.
			{
				sessionId: 'alpha',
				subscriptionName: 'Nightly Digest',
				eventType: 'time.scheduled',
				runs: 1,
				runtimeMs: 0,
				finished: 0,
				failed: 0,
				lastAtMs: NOW - HOUR,
			},
		]);

		const summary = getCueFleetSummary(makeSources(), NOW);

		expect(db.getCueFleetSubscriptionRuns).toHaveBeenCalledWith({
			sinceMs: NOW - DAY,
			untilMs: NOW + 1,
			includeHeartbeats: true,
		});
		expect(summary.upcoming).toHaveLength(9);
		expect(summary.upcoming[0].startMs).toBe(CURRENT_HOUR);

		const sweep = summary.upcomingFires.filter((f) => f.subscriptionName === 'Inbox Sweep');
		// Last run 10:00, every hour: 11:00 through 18:00.
		expect(sweep.map((f) => f.firstAtMs)).toEqual(
			[11, 12, 13, 14, 15, 16, 17, 18].map((h) => at(h))
		);
		expect(sweep[0]).toMatchObject({
			heartbeat: true,
			fires: 1,
			estRuntimeMs: 3_000,
			pipelineName: 'Inbox Sweep',
			sessionId: 'alpha',
			sessionName: 'Alpha',
		});

		const digest = summary.upcomingFires.filter((f) => f.subscriptionName === 'Nightly Digest');
		expect(digest).toEqual([
			expect.objectContaining({
				firstAtMs: at(14),
				heartbeat: false,
				estRuntimeMs: 0,
				sessionId: 'alpha',
				sessionName: 'Alpha',
			}),
		]);
		expect(summary.upcoming[4].work.fires).toBe(1);
		expect(summary.upcoming[4].heartbeat).toEqual({ fires: 1, estRuntimeMs: 3_000 });
	});

	it('projects nothing for a subscription whose owner the engine has not loaded', () => {
		const summary = getCueFleetSummary(
			makeSources({
				getStatus: () => [status('alpha', 'Alpha', { enabled: false }), status('bravo', 'Bravo')],
			}),
			NOW
		);

		// Both subscriptions are owned by Alpha, which is off.
		expect(summary.upcomingFires).toEqual([]);
		expect(summary.upcoming.every((h) => h.work.fires === 0 && h.heartbeat.fires === 0)).toBe(true);
	});

	it('projects only the live owner when owners differ', () => {
		const bravoSweep = sub({
			name: 'Bravo Sweep',
			pipeline_name: 'Inbox Sweep',
			interval_minutes: 60,
			agent_id: 'bravo',
		});
		const summary = getCueFleetSummary(
			makeSources({
				getStatus: () => [status('alpha', 'Alpha'), status('bravo', 'Bravo', { enabled: false })],
				getGraphData: () => [
					graphSession('alpha', 'Alpha', [inboxSweep]),
					graphSession('bravo', 'Bravo', [bravoSweep]),
				],
			}),
			NOW
		);

		const names = new Set(summary.upcomingFires.map((f) => f.subscriptionName));
		expect(names).toEqual(new Set(['Inbox Sweep']));
	});

	it('projects nothing when the engine is off, but still counts the fleet', () => {
		const summary = getCueFleetSummary(makeSources({ isEnabled: () => false }), NOW);

		expect(summary.engineEnabled).toBe(false);
		expect(summary.upcomingFires).toEqual([]);
		expect(summary.upcoming).toHaveLength(9);
		expect(summary.upcoming.every((h) => h.work.fires === 0 && h.heartbeat.fires === 0)).toBe(true);
		expect(summary.pipelineCount).toBe(2);
	});

	it('wires failing streaks, ownership warnings and never-fired into attention', () => {
		const streak: CueFailureStreak = {
			sessionId: 'alpha',
			sessionName: 'Alpha',
			subscriptionName: 'Inbox Sweep',
			consecutiveFailures: 3,
			firstFailedAt: new Date(NOW - 3 * HOUR).toISOString(),
			lastFailedAt: new Date(NOW - 30 * MIN).toISOString(),
			lastStatus: 'failed',
			lastError: 'exit 1',
			alertThreshold: 3,
			failing: true,
		};
		const weeklyReport = sub({
			name: 'Weekly Report',
			pipeline_name: 'Weekly Report',
			interval_minutes: 30,
			agent_id: 'alpha',
		});
		const summary = getCueFleetSummary(
			makeSources({
				getStatus: () => [
					status('alpha', 'Alpha'),
					status('bravo', 'Bravo', { ownershipWarning: 'Alpha owns this cue.yaml' }),
				],
				getFailureStreaks: () => [streak],
				getGraphData: () => [
					graphSession('alpha', 'Alpha', [nightlyDigest, inboxSweep, weeklyReport]),
					graphSession('bravo', 'Bravo', [nightlyDigest, inboxSweep]),
				],
				getRetentionDays: () => 30,
			}),
			NOW
		);

		const byKind = new Map(summary.attention.map((g) => [g.kind, g]));
		expect(byKind.get('failing')?.items).toEqual([
			expect.objectContaining({
				sessionId: 'alpha',
				subscriptionName: 'Inbox Sweep',
				pipelineName: 'Inbox Sweep',
				detail: '3 failed runs in a row - last error: exit 1',
			}),
		]);
		expect(byKind.get('not-owner')?.items).toEqual([
			expect.objectContaining({ sessionId: 'bravo', detail: 'Alpha owns this cue.yaml' }),
		]);
		expect(byKind.get('never-fired')?.items).toEqual([
			expect.objectContaining({
				subscriptionName: 'Weekly Report',
				detail: 'every 30m, no run in the last 30 days',
			}),
		]);
	});

	describe('failing', () => {
		const streakOn = (
			sessionId: string,
			subscriptionName: string,
			failing = true
		): CueFailureStreak => ({
			sessionId,
			sessionName: sessionId === 'alpha' ? 'Alpha' : 'Bravo',
			subscriptionName,
			consecutiveFailures: failing ? 3 : 1,
			firstFailedAt: new Date(NOW - 3 * HOUR).toISOString(),
			lastFailedAt: new Date(NOW - 30 * MIN).toISOString(),
			lastStatus: 'failed',
			alertThreshold: 3,
			failing,
		});
		const failingItems = (summary: ReturnType<typeof getCueFleetSummary>) =>
			summary.attention.find((g) => g.kind === 'failing')?.items ?? [];

		it('counts a fan-out target failing a subscription declared in the source agent file', () => {
			// Bravo's own status never lists this streak: the subscription lives in
			// Alpha's cue.yaml. The summary reads the engine's streaks instead.
			const releaseWatch = sub({
				name: 'Release Watch',
				pipeline_name: 'Release Watch',
				interval_minutes: 60,
				agent_id: 'alpha',
				fan_out: ['Alpha', 'Bravo'],
			});
			const summary = getCueFleetSummary(
				makeSources({
					getGraphData: () => [graphSession('alpha', 'Alpha', [releaseWatch])],
					getFailureStreaks: () => [streakOn('bravo', 'Release Watch')],
				}),
				NOW
			);
			expect(failingItems(summary)).toEqual([
				expect.objectContaining({ sessionId: 'bravo', subscriptionName: 'Release Watch' }),
			]);
		});

		it('lists a streak under its alert threshold as last run failed, and ignores deleted subscriptions and agents that do not run them', () => {
			const summary = getCueFleetSummary(
				makeSources({
					getGraphData: () => [
						graphSession('alpha', 'Alpha', [{ ...inboxSweep, agent_id: 'alpha' }]),
					],
					getFailureStreaks: () => [
						streakOn('alpha', 'Inbox Sweep', false),
						streakOn('alpha', 'Renamed Away'),
						streakOn('bravo', 'Inbox Sweep'),
					],
				}),
				NOW
			);
			expect(failingItems(summary)).toEqual([]);
			expect(summary.attention.find((g) => g.kind === 'failed-last-run')?.items).toEqual([
				expect.objectContaining({ sessionId: 'alpha', subscriptionName: 'Inbox Sweep' }),
			]);
		});

		it('drops a streak once its subscription is switched off', () => {
			const summary = getCueFleetSummary(
				makeSources({
					getGraphData: () => [
						graphSession('alpha', 'Alpha', [{ ...inboxSweep, agent_id: 'alpha', enabled: false }]),
					],
					getFailureStreaks: () => [streakOn('alpha', 'Inbox Sweep')],
				}),
				NOW
			);
			expect(failingItems(summary)).toEqual([]);
		});
	});

	it('does not flag a subscription as never fired when its owner is not live', () => {
		db.getCueSubscriptionTriggerStats.mockReturnValue([]);
		const summary = getCueFleetSummary(
			makeSources({
				getStatus: () => [
					status('alpha', 'Alpha', { enabled: false }),
					status('bravo', 'Bravo', { enabled: false }),
				],
			}),
			NOW
		);

		expect(summary.attention.find((g) => g.kind === 'never-fired')).toBeUndefined();
	});

	it('flags never-fired for a live owner with no recorded run', () => {
		db.getCueSubscriptionTriggerStats.mockReturnValue([]);
		const summary = getCueFleetSummary(makeSources(), NOW);

		const neverFired = summary.attention.find((g) => g.kind === 'never-fired');
		expect(neverFired?.items.map((i) => i.subscriptionName).sort()).toEqual([
			'Inbox Sweep',
			'Nightly Digest',
		]);
	});

	it('reads observed chain edges for the last 7 days and feeds them to the chains', () => {
		db.getCueObservedChainEdges.mockReturnValue([
			{
				parentSessionId: 'alpha',
				parentSubscription: 'Inbox Sweep',
				childSessionId: 'bravo',
				childSubscription: 'Nightly Digest',
				runs: 4,
				lastAtMs: NOW - HOUR,
			},
		]);

		const summary = getCueFleetSummary(makeSources(), NOW);

		expect(db.getCueObservedChainEdges).toHaveBeenCalledWith(NOW - 7 * DAY);
		expect(summary.chains.totalPipelines).toBe(2);
		const edges = summary.chains.chains.flatMap((c) => c.edges);
		expect(edges).toEqual([expect.objectContaining({ declared: false, observedRuns: 4 })]);
	});

	it('names an agent that only appears in the graph from the graph', () => {
		const summary = getCueFleetSummary(
			makeSources({
				getStatus: () => [],
				getGraphData: () => [graphSession('bravo', 'Bravo', [inboxSweep])],
			}),
			NOW
		);

		expect(summary.agentCount).toBe(1);
		// Not in the engine's status list, so not live: nothing projected.
		expect(summary.upcomingFires).toEqual([]);
	});
});

const row = (overrides: Record<string, unknown>) => ({
	sessionId: 'alpha',
	subscriptionName: 'Nightly Digest',
	eventType: 'time.scheduled',
	runs: 1,
	runtimeMs: 1_000,
	finished: 1,
	failed: 0,
	lastAtMs: at(10, 5),
	outputPhase: false,
	...overrides,
});

describe('getCueFleetHourRuns', () => {
	it('names the pipeline of a fan-out target run declared only in the source agent file', () => {
		// Bravo has no graph entry of its own for Nightly Digest; its runs still
		// belong to that pipeline because it is a fan-out target.
		db.getCueFleetSubscriptionRuns.mockReturnValue([row({ sessionId: 'bravo' })]);
		const runs = getCueFleetHourRuns(
			makeSources({
				getGraphData: () => [graphSession('alpha', 'Alpha', [nightlyDigest])],
			}),
			{ startMs: CURRENT_HOUR, endMs: CURRENT_HOUR + HOUR, includeHeartbeats: false }
		);
		expect(runs).toEqual([
			expect.objectContaining({
				sessionId: 'bravo',
				sessionName: 'Bravo',
				pipelineName: 'Nightly Digest',
			}),
		]);
	});

	it('reads the window capped at 200 groups and resolves agent and pipeline names', () => {
		db.getCueFleetSubscriptionRuns.mockReturnValue([
			row({ runs: 3, runtimeMs: 9_000, failed: 1 }),
			row({
				sessionId: 'bravo',
				subscriptionName: 'Inbox Sweep',
				eventType: 'time.heartbeat',
			}),
		]);

		const runs = getCueFleetHourRuns(makeSources(), {
			startMs: CURRENT_HOUR,
			endMs: CURRENT_HOUR + HOUR,
			includeHeartbeats: true,
		});

		expect(db.getCueFleetSubscriptionRuns).toHaveBeenCalledWith({
			sinceMs: CURRENT_HOUR,
			untilMs: CURRENT_HOUR + HOUR,
			includeHeartbeats: true,
			limit: 200,
		});
		expect(runs).toEqual([
			{
				sessionId: 'alpha',
				sessionName: 'Alpha',
				subscriptionName: 'Nightly Digest',
				pipelineName: 'Nightly Digest',
				eventType: 'time.scheduled',
				heartbeat: false,
				runs: 3,
				runtimeMs: 9_000,
				failed: 1,
				lastAtMs: at(10, 5),
				outputPhase: false,
			},
			{
				sessionId: 'bravo',
				sessionName: 'Bravo',
				subscriptionName: 'Inbox Sweep',
				pipelineName: 'Inbox Sweep',
				eventType: 'time.heartbeat',
				heartbeat: true,
				runs: 1,
				runtimeMs: 1_000,
				failed: 0,
				lastAtMs: at(10, 5),
				outputPhase: false,
			},
		]);
	});

	it('passes includeHeartbeats through', () => {
		db.getCueFleetSubscriptionRuns.mockReturnValue([]);
		getCueFleetHourRuns(makeSources(), {
			startMs: CURRENT_HOUR,
			endMs: CURRENT_HOUR + HOUR,
			includeHeartbeats: false,
		});
		expect(db.getCueFleetSubscriptionRuns).toHaveBeenCalledWith(
			expect.objectContaining({ includeHeartbeats: false })
		);
	});

	it('prefers the engine status name, falls back to the graph name, then to the id', () => {
		db.getCueFleetSubscriptionRuns.mockReturnValue([
			row({ sessionId: 'alpha' }),
			row({ sessionId: 'bravo', subscriptionName: 'Inbox Sweep' }),
			row({ sessionId: 'ghost-agent', subscriptionName: 'Retired Job' }),
		]);

		const runs = getCueFleetHourRuns(
			{
				getStatus: () => [status('alpha', 'Alpha Renamed')],
				getGraphData: () => [
					graphSession('alpha', 'Alpha', [nightlyDigest]),
					graphSession('bravo', 'Bravo', [inboxSweep]),
				],
				getAgents: () => [],
			},
			{ startMs: CURRENT_HOUR, endMs: CURRENT_HOUR + HOUR, includeHeartbeats: true }
		);

		expect(runs.map((r) => [r.sessionName, r.pipelineName])).toEqual([
			['Alpha Renamed', 'Nightly Digest'],
			['Bravo', 'Inbox Sweep'],
			// No longer in any cue.yaml: no pipeline, the raw id as its name.
			['ghost-agent', ''],
		]);
	});

	it('resolves a pipeline by the agent the run happened on, not only the owner', () => {
		db.getCueFleetSubscriptionRuns.mockReturnValue([
			// Nightly Digest is owned by Alpha but runs on Bravo.
			row({ sessionId: 'bravo', subscriptionName: 'Nightly Digest' }),
		]);

		const runs = getCueFleetHourRuns(makeSources(), {
			startMs: CURRENT_HOUR,
			endMs: CURRENT_HOUR + HOUR,
			includeHeartbeats: true,
		});

		expect(runs[0]).toMatchObject({ sessionName: 'Bravo', pipelineName: 'Nightly Digest' });
	});

	it("files a two-phase run's output row under its subscription's pipeline", () => {
		db.getCueFleetSubscriptionRuns.mockReturnValue([
			row({ sessionId: 'bravo', subscriptionName: 'Nightly Digest:output', outputPhase: true }),
		]);

		const runs = getCueFleetHourRuns(makeSources(), {
			startMs: CURRENT_HOUR,
			endMs: CURRENT_HOUR + HOUR,
			includeHeartbeats: true,
		});

		expect(runs[0]).toMatchObject({
			subscriptionName: 'Nightly Digest:output',
			pipelineName: 'Nightly Digest',
		});
	});

	it('files a subscription the user named `<name>:output` under its own pipeline', () => {
		db.getCueFleetSubscriptionRuns.mockReturnValue([
			row({ sessionId: 'alpha', subscriptionName: 'report:output' }),
		]);
		const report = sub({ name: 'report', pipeline_name: 'Weekly', agent_id: 'alpha' });
		const follow = sub({
			name: 'report:output',
			event: 'agent.completed',
			pipeline_name: 'Daily',
			agent_id: 'alpha',
			source_session: 'Alpha',
			source_sub: 'report',
		});

		const runs = getCueFleetHourRuns(
			makeSources({ getGraphData: () => [graphSession('alpha', 'Alpha', [report, follow])] }),
			{ startMs: CURRENT_HOUR, endMs: CURRENT_HOUR + HOUR, includeHeartbeats: true }
		);

		expect(runs[0]).toMatchObject({ subscriptionName: 'report:output', pipelineName: 'Daily' });
	});

	it('files a generated output row and a same-named subscription each under its own pipeline', () => {
		db.getCueFleetSubscriptionRuns.mockReturnValue([
			row({ sessionId: 'alpha', subscriptionName: 'report:output', outputPhase: true }),
			row({ sessionId: 'alpha', subscriptionName: 'report:output', runs: 2 }),
		]);
		const report = sub({
			name: 'report',
			pipeline_name: 'Weekly',
			agent_id: 'alpha',
			output_prompt: 'summarize',
		});
		const follow = sub({
			name: 'report:output',
			event: 'agent.completed',
			pipeline_name: 'Daily',
			agent_id: 'alpha',
			source_session: 'Alpha',
			source_sub: 'report',
		});

		const runs = getCueFleetHourRuns(
			makeSources({ getGraphData: () => [graphSession('alpha', 'Alpha', [report, follow])] }),
			{ startMs: CURRENT_HOUR, endMs: CURRENT_HOUR + HOUR, includeHeartbeats: true }
		);

		expect(runs).toEqual([
			expect.objectContaining({ outputPhase: true, pipelineName: 'Weekly' }),
			expect.objectContaining({ outputPhase: false, pipelineName: 'Daily', runs: 2 }),
		]);
	});

	it('names a fan-out target that has no cue.yaml of its own', () => {
		db.getCueFleetSubscriptionRuns.mockReturnValue([
			row({ sessionId: 'charlie', subscriptionName: 'Night Shift' }),
		]);
		const nightShift = sub({
			name: 'Night Shift',
			pipeline_name: 'Night Shift',
			agent_id: 'alpha',
			fan_out: ['Charlie'],
		});

		const runs = getCueFleetHourRuns(
			makeSources({
				getGraphData: () => [graphSession('alpha', 'Alpha', [nightShift])],
				getAgents: () => [
					{ id: 'alpha', name: 'Alpha' },
					{ id: 'charlie', name: 'Charlie' },
				],
			}),
			{ startMs: CURRENT_HOUR, endMs: CURRENT_HOUR + HOUR, includeHeartbeats: true }
		);

		expect(runs[0]).toMatchObject({ sessionName: 'Charlie', pipelineName: 'Night Shift' });
	});
});

describe('fan-out targets outside Cue', () => {
	// Charlie has no cue.yaml: it is in neither the status nor the graph, only
	// in the full agent list the dispatcher resolves fan-out against.
	const nightShift = sub({
		name: 'Night Shift',
		pipeline_name: 'Night Shift',
		event: 'time.scheduled',
		schedule_times: ['14:00'],
		agent_id: 'alpha',
		fan_out: ['Charlie'],
	});
	const sources = (overrides: Partial<CueFleetSources> = {}) =>
		makeSources({
			getStatus: () => [status('alpha', 'Alpha')],
			getGraphData: () => [graphSession('alpha', 'Alpha', [nightShift])],
			getAgents: () => [
				{ id: 'alpha', name: 'Alpha', projectRoot: '/projects/shared' },
				{ id: 'charlie', name: 'Charlie', projectRoot: '/projects/charlie' },
			],
			...overrides,
		});

	it('counts the target among the agents and its failures as failing', () => {
		const summary = getCueFleetSummary(
			sources({
				getFailureStreaks: () => [
					{
						sessionId: 'charlie',
						sessionName: 'Charlie',
						subscriptionName: 'Night Shift',
						consecutiveFailures: 4,
						firstFailedAt: new Date(NOW - 4 * DAY).toISOString(),
						lastFailedAt: new Date(NOW - DAY).toISOString(),
						lastStatus: 'failed',
						alertThreshold: 3,
						failing: true,
					},
				],
			}),
			NOW
		);

		expect(summary.agentCount).toBe(2);
		const failing = summary.attention.find((g) => g.kind === 'failing');
		expect(failing?.items).toEqual([
			expect.objectContaining({
				sessionId: 'charlie',
				subscriptionName: 'Night Shift',
				pipelineName: 'Night Shift',
			}),
		]);
	});

	it('estimates the next fire from the runs on every target, not the owner alone', () => {
		// A fan-out records its runs under each target; the owner has none.
		db.getCueFleetSubscriptionRuns.mockReturnValue([
			row({
				sessionId: 'charlie',
				subscriptionName: 'Night Shift',
				finished: 2,
				runtimeMs: 120_000,
			}),
		]);
		const summary = getCueFleetSummary(sources(), NOW);
		const fire = summary.upcomingFires.find((f) => f.subscriptionName === 'Night Shift');
		expect(fire?.estRuntimeMs).toBe(60_000);
	});

	it("never estimates a subscription from another subscription's generated output phase", () => {
		// Night Shift's runs on Charlie are all generated output phases of some
		// other subscription that happen to carry the same key.
		db.getCueFleetSubscriptionRuns.mockReturnValue([
			row({
				sessionId: 'charlie',
				subscriptionName: 'Night Shift',
				finished: 2,
				runtimeMs: 120_000,
				outputPhase: true,
			}),
		]);
		const summary = getCueFleetSummary(sources(), NOW);
		const fire = summary.upcomingFires.find((f) => f.subscriptionName === 'Night Shift');
		expect(fire?.estRuntimeMs).toBe(0);
	});
});

describe('heartbeat phase', () => {
	it("projects a heartbeat from the engine's own next fire, not the last (manual) run", () => {
		const beat = sub({
			name: 'Pulse',
			pipeline_name: 'Pulse',
			agent_id: 'alpha',
			interval_minutes: 60,
		});
		// A manual run at 10:25 would put the next fire at 11:25; the timer says 10:50.
		db.getCueSubscriptionTriggerStats.mockReturnValue([
			{
				sessionId: 'alpha',
				subscriptionName: 'Pulse',
				triggerCount: 3,
				lastTriggered: at(10, 25),
				lastStatus: 'completed',
			},
		]);
		const getNextFireAt = vi.fn((sessionId: string, name: string) =>
			sessionId === 'alpha' && name === 'Pulse' ? at(10, 50) : null
		);
		const summary = getCueFleetSummary(
			makeSources({
				getStatus: () => [status('alpha', 'Alpha')],
				getGraphData: () => [graphSession('alpha', 'Alpha', [beat])],
				getNextFireAt,
			}),
			NOW
		);
		const fires = summary.upcomingFires.filter((f) => f.subscriptionName === 'Pulse');
		expect(fires[0]).toMatchObject({ hourStartMs: CURRENT_HOUR, firstAtMs: at(10, 50) });
		expect(getNextFireAt).toHaveBeenCalledWith('alpha', 'Pulse');
	});
});

describe('history availability', () => {
	it('passes through whether history could be read, and judges nothing by it when not', () => {
		const lonely = sub({
			name: 'Lonely',
			pipeline_name: 'Lonely',
			agent_id: 'alpha',
			interval_minutes: 30,
		});
		const summary = getCueFleetSummary(
			makeSources({
				getStatus: () => [status('alpha', 'Alpha')],
				getGraphData: () => [graphSession('alpha', 'Alpha', [lonely])],
				isHistoryAvailable: () => false,
			}),
			NOW
		);
		expect(summary.historyAvailable).toBe(false);
		// No history is not the same as no runs: nothing is called "never fired".
		expect(summary.attention.find((g) => g.kind === 'never-fired')).toBeUndefined();
	});
});

describe('pipelines across cue.yaml files', () => {
	it('counts a pipeline that chains from one cue.yaml to another once', () => {
		const start = sub({
			name: 'start',
			pipeline_name: 'Pipeline 1',
			agent_id: 'alpha',
			interval_minutes: 30,
		});
		const next = sub({
			name: 'next',
			event: 'agent.completed',
			pipeline_name: 'Pipeline 1',
			agent_id: 'charlie',
			source_session: 'Alpha',
			source_sub: 'start',
		});
		const summary = getCueFleetSummary(
			makeSources({
				getStatus: () => [
					status('alpha', 'Alpha'),
					status('charlie', 'Charlie', { projectRoot: '/projects/other' }),
				],
				getGraphData: () => [
					graphSession('alpha', 'Alpha', [start]),
					graphSession('charlie', 'Charlie', [next]),
				],
			}),
			NOW
		);
		expect(summary.pipelineCount).toBe(1);
		expect(summary.chains.totalPipelines).toBe(1);
		expect(summary.chains.chainingPipelines).toBe(1);
	});

	it('builds flows from the same last runs, streaks and next fires as the other panels', () => {
		const start = sub({
			name: 'start',
			pipeline_name: 'Pipeline 1',
			agent_id: 'alpha',
			interval_minutes: 30,
		});
		const next = sub({
			name: 'next',
			event: 'agent.completed',
			pipeline_name: 'Pipeline 1',
			agent_id: 'bravo',
			source_session: 'Alpha',
			source_sub: 'start',
		});
		db.getCueSubscriptionTriggerStats.mockReturnValue([
			{
				sessionId: 'alpha',
				subscriptionName: 'start',
				triggerCount: 4,
				lastTriggered: NOW - HOUR,
				lastStatus: 'completed',
			},
			{
				sessionId: 'bravo',
				subscriptionName: 'next',
				triggerCount: 4,
				lastTriggered: NOW - 50 * MIN,
				lastStatus: 'failed',
			},
		]);
		const summary = getCueFleetSummary(
			makeSources({
				getGraphData: () => [
					graphSession('alpha', 'Alpha', [start]),
					graphSession('bravo', 'Bravo', [next]),
				],
				getFailureStreaks: () => [
					{
						sessionId: 'bravo',
						sessionName: 'Bravo',
						subscriptionName: 'next',
						consecutiveFailures: 1,
						firstFailedAt: new Date(NOW - 50 * MIN).toISOString(),
						lastFailedAt: new Date(NOW - 50 * MIN).toISOString(),
						lastStatus: 'failed',
						alertThreshold: 3,
						failing: false,
					},
				],
				getNextFireAt: (sessionId, name) =>
					sessionId === 'alpha' && name === 'start' ? NOW + 10 * MIN : null,
			}),
			NOW
		);
		expect(summary.flows.totalPipelines).toBe(1);
		expect(summary.flows.chainPipelines).toBe(1);
		expect(summary.flows.flows).toHaveLength(1);
		const [flow] = summary.flows.flows;
		expect(flow).toMatchObject({
			kind: 'heartbeat',
			trigger: 'Every 30m',
			nextFireMs: NOW + 10 * MIN,
			lastRunMs: NOW - HOUR,
			stepCount: 2,
			failedAtStep: 2,
			needsAttention: true,
		});
		expect(flow.steps[0].status).toBe('ok');
		expect(flow.steps[0].children[0]).toMatchObject({
			label: 'next',
			status: 'failed',
			consecutiveFailures: 1,
			handsOff: true,
		});
		// Below its alert threshold: not failing yet, but Needs Attention still
		// lists the step Flows shows red.
		expect(summary.attention.find((g) => g.kind === 'failing')).toBeUndefined();
		expect(summary.attention.find((g) => g.kind === 'failed-last-run')?.items).toEqual([
			expect.objectContaining({ sessionId: 'bravo', subscriptionName: 'next' }),
		]);
	});

	it('counts every step Flows marks failed or orphaned in Needs Attention', () => {
		const start = sub({
			name: 'start',
			pipeline_name: 'Relay',
			agent_id: 'alpha',
			interval_minutes: 30,
		});
		const relay = (name: string, source: string, extra: Partial<CueSubscription> = {}) =>
			sub({
				name,
				event: 'agent.completed',
				pipeline_name: 'Relay',
				agent_id: 'alpha',
				source_session: 'Alpha',
				source_sub: source,
				...extra,
			});
		const hop = relay('hop', 'start', { agent_id: 'bravo' });
		const last = relay('last', 'hop', { source_session: 'Bravo' });
		// Orphans: a missing source with a step after it, and one that is off.
		const stray = relay('stray', 'gone', { pipeline_name: 'Stray' });
		const strayNext = relay('stray-next', 'stray', { pipeline_name: 'Stray' });
		const parked = relay('parked', 'nowhere', { pipeline_name: 'Parked', enabled: false });
		const streak = (
			sessionId: string,
			name: string,
			consecutiveFailures: number
		): CueFailureStreak => ({
			sessionId,
			sessionName: sessionId === 'alpha' ? 'Alpha' : 'Bravo',
			subscriptionName: name,
			consecutiveFailures,
			firstFailedAt: new Date(NOW - HOUR).toISOString(),
			lastFailedAt: new Date(NOW - 30 * MIN).toISOString(),
			lastStatus: 'failed',
			alertThreshold: 3,
			failing: consecutiveFailures >= 3,
		});
		const summary = getCueFleetSummary(
			makeSources({
				getGraphData: () => [
					graphSession('alpha', 'Alpha', [start, last, stray, strayNext, parked]),
					graphSession('bravo', 'Bravo', [hop]),
				],
				getFailureStreaks: () => [streak('bravo', 'hop', 3), streak('alpha', 'last', 1)],
			}),
			NOW
		);

		const steps = (list: CueFlowStep[]): CueFlowStep[] =>
			list.flatMap((s) => [s, ...steps(s.children)]);
		const groupOf = (match: (item: CueAttentionItem) => boolean) =>
			summary.attention.find((g) => g.items.some(match))?.kind;

		const failed = summary.flows.flows
			.flatMap((f) => steps(f.steps))
			.filter((s) => s.status === 'failed');
		expect(failed.map((s) => s.label)).toEqual(['hop', 'last']);
		for (const step of failed) {
			const kind = groupOf(
				(item) =>
					item.subscriptionName === step.subscriptionName && step.agentIds.includes(item.sessionId)
			);
			expect(kind, step.label).toMatch(/^(failing|failed-last-run)$/);
		}
		// The strip counts the failing group: the one streak at its threshold.
		expect(summary.attention.find((g) => g.kind === 'failing')?.items).toHaveLength(1);

		const orphans = summary.flows.flows.filter((f) => f.kind === 'orphan');
		const orphaned = orphans.flatMap((f) => steps(f.steps));
		expect(orphaned.map((s) => s.label).sort()).toEqual(['parked', 'stray', 'stray-next']);
		for (const step of orphaned) {
			expect(
				groupOf((item) => item.key === step.key),
				step.label
			).toBe(step.enabled ? 'unreachable' : 'switched-off');
		}
		// Counted once: an orphan is not also waiting for its first event.
		const awaiting = summary.attention.find((g) => g.kind === 'awaiting-event')?.items ?? [];
		expect(awaiting.filter((item) => orphaned.some((s) => s.key === item.key))).toEqual([]);

		// And the Needs attention filter shows exactly those rows.
		expect(summary.flows.flows.filter((f) => f.needsAttention).map((f) => f.id)).toEqual(
			summary.flows.flows
				.filter((f) =>
					steps(f.steps).some((s) => s.status === 'failed' || (f.kind === 'orphan' && s.enabled))
				)
				.map((f) => f.id)
		);
	});

	it('keeps a failed step failed while Cue is off, from the streaks history still holds', () => {
		const sweep = { ...inboxSweep, agent_id: 'alpha' };
		const stored: CueFailureStreak = {
			sessionId: 'alpha',
			sessionName: 'Alpha',
			subscriptionName: 'Inbox Sweep',
			consecutiveFailures: 3,
			firstFailedAt: new Date(NOW - 2 * HOUR).toISOString(),
			lastFailedAt: new Date(NOW - 30 * MIN).toISOString(),
			lastStatus: 'failed',
			alertThreshold: 3,
			failing: true,
		};
		db.getCueSubscriptionTriggerStats.mockReturnValue([
			{
				sessionId: 'alpha',
				subscriptionName: 'Inbox Sweep',
				triggerCount: 3,
				lastTriggered: NOW - 30 * MIN,
				lastStatus: 'failed',
			},
		]);
		const summary = getCueFleetSummary(
			makeSources({
				isEnabled: () => false,
				getGraphData: () => [graphSession('alpha', 'Alpha', [sweep])],
				// Stopping the engine cleared its live streaks.
				getFailureStreaks: () => [],
				getStoredFailureStreaks: () => [stored],
			}),
			NOW
		);
		const step = summary.flows.flows[0].steps[0];
		expect(step.status).toBe('failed');
		expect(summary.attention.find((g) => g.kind === 'failing')?.items).toEqual([
			expect.objectContaining({ sessionId: 'alpha', subscriptionName: 'Inbox Sweep' }),
		]);
	});

	it('reads the newest run status from history: a run still going is running, not ok', () => {
		const sweep = { ...inboxSweep, agent_id: 'alpha' };
		db.getCueSubscriptionTriggerStats.mockReturnValue([
			{
				sessionId: 'alpha',
				subscriptionName: 'Inbox Sweep',
				triggerCount: 1,
				lastTriggered: NOW - MIN,
				lastStatus: 'running',
			},
		]);
		const summary = getCueFleetSummary(
			makeSources({ getGraphData: () => [graphSession('alpha', 'Alpha', [sweep])] }),
			NOW
		);
		expect(summary.flows.flows[0].steps[0].status).toBe('running');
	});

	it('gives a one-shot task its date however far ahead it is', () => {
		const fireAt = NOW + 20 * 24 * HOUR;
		const once = sub({
			name: 'Launch',
			event: 'time.once',
			fire_at: new Date(fireAt).toISOString(),
			agent_id: 'alpha',
		});
		const summary = getCueFleetSummary(
			makeSources({ getGraphData: () => [graphSession('alpha', 'Alpha', [once])] }),
			NOW
		);
		expect(summary.flows.flows[0]).toMatchObject({ kind: 'once', nextFireMs: fireAt });
	});

	it('leaves the next fire out while the engine is off', () => {
		const summary = getCueFleetSummary(
			makeSources({ isEnabled: () => false, getNextFireAt: () => NOW + MIN }),
			NOW
		);
		expect(summary.flows.flows.every((f) => f.nextFireMs === undefined)).toBe(true);
	});
});
