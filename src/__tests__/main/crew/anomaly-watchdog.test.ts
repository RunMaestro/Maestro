import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	computeLiveCrewMeter,
	computeWatchdogBaseline,
	CrewAnomalyWatchdog,
	parseCrewMeterLine,
	type WatchdogBaselineSample,
} from '../../../main/crew/anomaly-watchdog';
import { CrewCacheDB } from '../../../main/crew/crew-cache-db';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);
import {
	WATCHDOG_COOLDOWN_MS,
	WATCHDOG_IQR_ABSOLUTE_FLOOR_TOKENS,
	WATCHDOG_STALL_THRESHOLD_MS,
} from '../../../shared/crew/constants';

const NOW_MS = 1_750_000_000_000;

function makeBaselineSamples(
	count: number,
	tokens: number | ((idx: number) => number),
	overrides: Partial<WatchdogBaselineSample> = {}
): WatchdogBaselineSample[] {
	return Array.from({ length: count }, (_, idx) => ({
		personaId: overrides.personaId ?? 'neckbeard',
		workspaceId: overrides.workspaceId ?? 'ws-1',
		enclaveId: overrides.enclaveId ?? null,
		compliancePosture: overrides.compliancePosture ?? 'commercial',
		billableTokens: typeof tokens === 'function' ? tokens(idx) : tokens,
		timestampMs: NOW_MS - (idx + 1) * 60_000,
	}));
}

describe('CP-07-02: CrewAnomalyWatchdog & Live [crew-meter]', () => {
	let tmpDir: string;
	let cacheDb: CrewCacheDB;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-watchdog-'));
		cacheDb = new CrewCacheDB(path.join(tmpDir, 'crew-cache.sqlite'));
		cacheDb.initialize();
	});

	afterEach(() => {
		cacheDb.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('strictly gates statistical burn alerts at n=20 (suppressed at n=19, active at n=20)', () => {
		const watchdog = new CrewAnomalyWatchdog({ cacheDb, now: () => NOW_MS });

		// n = 19 -> statistical alerts MUST NOT fire even on a massive 200k token turn
		const samples19 = makeBaselineSamples(19, 8_000);
		const res19 = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-19',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 2,
			observedTurnBillable: 200_000,
			runTurns: [{ billableTokens: 200_000, costUsd: 1.2, timestampMs: NOW_MS - 60_000 }],
			baselineSamples: samples19,
			nowMs: NOW_MS,
		});
		expect(res19.baseline.count).toBe(19);
		expect(res19.baseline.baselineStatus).toBe('insufficient_baseline');
		expect(res19.baseline.iqrThreshold).toBeNull();
		expect(res19.baseline.p95Threshold).toBeNull();
		expect(res19.alert).toBeNull();

		// n = 20 -> statistical alerts activate
		const samples20 = makeBaselineSamples(20, 8_000);
		const res20 = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-20',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 2,
			observedTurnBillable: 200_000,
			runTurns: [{ billableTokens: 200_000, costUsd: 1.2, timestampMs: NOW_MS - 60_000 }],
			baselineSamples: samples20,
			nowMs: NOW_MS,
		});
		expect(res20.baseline.count).toBe(20);
		expect(res20.baseline.baselineStatus).toBe('ready');
		expect(res20.alert).not.toBeNull();
		expect(res20.alert?.triggeredRules).toContain('iqr_outlier');
		expect(res20.alert?.triggeredRules).toContain('p95_tail_spike');
		expect(res20.alert?.severity).toBe('critical');
	});

	it('applies effectiveIqr floor when iqr=0 and enforces Turn-1 cold-start guard', () => {
		// 20 uniform turns of 4,000 tokens => p25 = p50 = p75 = 4000, iqr = 0
		const uniformSamples = makeBaselineSamples(20, 4_000);
		const turn2Stats = computeWatchdogBaseline(uniformSamples, {
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 2,
			nowMs: NOW_MS,
		});
		// effectiveIqr = max(0, 0.25 * 4000 = 1000, 5000) = 5000
		expect(turn2Stats.iqr).toBe(0);
		expect(turn2Stats.effectiveIqr).toBe(WATCHDOG_IQR_ABSOLUTE_FLOOR_TOKENS);
		// Turn 2 threshold = max(4000 + 3 * 5000 = 19000, 25000) = 25000
		expect(turn2Stats.iqrThreshold).toBe(25_000);

		// Turn 1 cold-start guard: max(4000 + 5 * 5000 = 29000, 50000) = 50000
		const turn1Stats = computeWatchdogBaseline(uniformSamples, {
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 1,
			nowMs: NOW_MS,
		});
		expect(turn1Stats.iqrThreshold).toBe(50_000);

		// A 30k Turn-1 cold start should NOT trigger
		const watchdog = new CrewAnomalyWatchdog({ cacheDb, now: () => NOW_MS });
		const resTurn1 = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-cold',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 1,
			observedTurnBillable: 30_000,
			runTurns: [{ billableTokens: 30_000, costUsd: 0.2, timestampMs: NOW_MS - 30_000 }],
			baselineSamples: uniformSamples,
			nowMs: NOW_MS,
		});
		expect(resTurn1.alert).toBeNull();
	});

	it('fires hard INV-LLM-07 churn alert at n=0 on attemptCount=4 (retryCount=3) and on >20m stall with 0.0 VV', () => {
		const watchdog = new CrewAnomalyWatchdog({ cacheDb, now: () => NOW_MS });

		const retryRes = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-churn',
			personaId: 'edgelord',
			workspaceId: 'ws-1',
			turnIndexInRun: 4,
			observedTurnBillable: 5_000,
			attemptCount: 4,
			runTurns: [{ billableTokens: 5_000, costUsd: null, timestampMs: NOW_MS - 60_000 }],
			baselineSamples: [], // n = 0!
			nowMs: NOW_MS,
		});

		expect(retryRes.alert).not.toBeNull();
		expect(retryRes.alert?.severity).toBe('critical');
		expect(retryRes.alert?.triggeredRules).toContain('inv_llm_07_retry_loop');
		expect(retryRes.alert?.invLlm07Reason).toContain('Retry loop: attempt 4');
		expect(retryRes.alert?.baselineN).toBe(0);

		// Stall > 20m with 0.0 VV fires on a separate persona
		const stallRes = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-stall',
			personaId: 'hipster',
			workspaceId: 'ws-1',
			turnIndexInRun: 2,
			observedTurnBillable: 4_000,
			stallDurationMs: WATCHDOG_STALL_THRESHOLD_MS + 60_000,
			verifiedValueVv: 0,
			runTurns: [{ billableTokens: 4_000, costUsd: null, timestampMs: NOW_MS - 60_000 }],
			baselineSamples: [],
			nowMs: NOW_MS,
		});
		expect(stallRes.alert).not.toBeNull();
		expect(stallRes.alert?.triggeredRules).toContain('inv_llm_07_slice_stall');
		expect(stallRes.alert?.invLlm07Reason).toContain('Slice stalled for');

		// Stall does NOT fire when verifiedValueVv > 0
		const progressRes = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-progressed',
			personaId: 'rainmaker',
			workspaceId: 'ws-1',
			turnIndexInRun: 2,
			observedTurnBillable: 4_000,
			stallDurationMs: WATCHDOG_STALL_THRESHOLD_MS + 60_000,
			verifiedValueVv: 1.5,
			runTurns: [{ billableTokens: 4_000, costUsd: 0.1, timestampMs: NOW_MS - 60_000 }],
			baselineSamples: [],
			nowMs: NOW_MS,
		});
		expect(progressRes.alert).toBeNull();
	});

	it('enforces 15-minute AND >= 3-turn cooldown per persona before firing a repeat alert', () => {
		const watchdog = new CrewAnomalyWatchdog({ cacheDb });
		// p50 = 10_000, effectiveIqr = 5_000 => iqrThreshold = 25_000, p95Threshold = 25_000
		// Use higher p95 via 25k top tail so 32k triggers warning iqr_outlier only
		const samples = makeBaselineSamples(20, (i) => (i === 19 ? 20_000 : 10_000));

		// Alert 1 at t = NOW_MS (warning)
		const first = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-cd',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 2,
			observedTurnBillable: 30_000,
			runTurns: [{ billableTokens: 30_000, costUsd: 0.3, timestampMs: NOW_MS - 60_000 }],
			baselineSamples: samples,
			nowMs: NOW_MS,
		});
		expect(first.alert?.severity).toBe('warning');

		// Turn +1 at +16m (time satisfied, turns=1 < 3) => SUPPRESSED
		const tooFewTurns = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-cd',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 3,
			observedTurnBillable: 30_000,
			runTurns: [
				{ billableTokens: 30_000, costUsd: 0.3, timestampMs: NOW_MS + WATCHDOG_COOLDOWN_MS },
			],
			baselineSamples: samples,
			nowMs: NOW_MS + WATCHDOG_COOLDOWN_MS + 60_000,
		});
		expect(tooFewTurns.alert).toBeNull();
		expect(tooFewTurns.suppressedByCooldown).toBe(true);

		// Turn +2 at +5m (turns=2 < 3, time < 15m) => SUPPRESSED
		const turn2 = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-cd',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 4,
			observedTurnBillable: 30_000,
			runTurns: [{ billableTokens: 30_000, costUsd: 0.3, timestampMs: NOW_MS + 5 * 60_000 }],
			baselineSamples: samples,
			nowMs: NOW_MS + 5 * 60_000,
		});
		expect(turn2.alert).toBeNull();
		expect(turn2.suppressedByCooldown).toBe(true);

		// Turn +3 at +10m (turns=3 satisfied, time=10m < 15m) => STILL SUPPRESSED
		const tooSoon = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-cd',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 5,
			observedTurnBillable: 30_000,
			runTurns: [{ billableTokens: 30_000, costUsd: 0.3, timestampMs: NOW_MS + 10 * 60_000 }],
			baselineSamples: samples,
			nowMs: NOW_MS + 10 * 60_000,
		});
		expect(tooSoon.alert).toBeNull();
		expect(tooSoon.suppressedByCooldown).toBe(true);

		// Turn +4 at +16m (BOTH >= 15m AND >= 3 turns satisfied) => FIRES!
		const unblocked = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-cd',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 6,
			observedTurnBillable: 30_000,
			runTurns: [
				{ billableTokens: 30_000, costUsd: 0.3, timestampMs: NOW_MS + WATCHDOG_COOLDOWN_MS },
			],
			baselineSamples: samples,
			nowMs: NOW_MS + WATCHDOG_COOLDOWN_MS + 60_000,
		});
		expect(unblocked.alert).not.toBeNull();
		expect(unblocked.suppressedByCooldown).toBe(false);
	});

	it('returns strictly null USD on unpriced models and excludes 0-token turns from pricingStatus', () => {
		const unpriced = computeLiveCrewMeter({
			runOrSliceKey: 'run-ollama',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turns: [
				{
					billableTokens: 12_000,
					costUsd: null,
					timestampMs: NOW_MS - 120_000,
					modelUnpriced: true,
				},
				{ billableTokens: 15_000, costUsd: 0, timestampMs: NOW_MS - 60_000, modelUnpriced: true },
			],
			elapsedActiveMs: 60_000,
			nowMs: NOW_MS,
		});
		expect(unpriced.pricingStatus).toBe('unpriced_model');
		expect(unpriced.estimatedCostUsd).toBeNull();
		expect(unpriced.observedCostUsd).toBeNull();
		expect(unpriced.costBurnRateUsdPerHr).toBeNull();
		expect(unpriced.projectedNext3TurnsCostUsd).toBeNull();
		expect(unpriced.observedBillableTokens).toBe(27_000);
		expect(unpriced.billableTokensPerMin).toBe(27_000);

		// 0-token control turn does NOT taint pricingStatus of a priced run
		const pricedWithZeroTurn = computeLiveCrewMeter({
			runOrSliceKey: 'run-claude',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turns: [
				{ billableTokens: 0, costUsd: null, timestampMs: NOW_MS - 90_000 },
				{ billableTokens: 10_000, costUsd: 0.25, timestampMs: NOW_MS - 60_000 },
				{ billableTokens: 20_000, costUsd: 0.5, timestampMs: NOW_MS - 30_000 },
			],
			elapsedActiveMs: 60_000,
			nowMs: NOW_MS,
		});
		expect(pricedWithZeroTurn.pricingStatus).toBe('priced');
		expect(pricedWithZeroTurn.observedCostUsd).toBe(0.75);
		expect(pricedWithZeroTurn.estimatedCostUsd).toBeGreaterThan(0.75);
		expect(pricedWithZeroTurn.costBurnRateUsdPerHr).toBe(45);
	});

	it('rejects poisoned NaN, Infinity, negative, and year-9999 future timestamps & isolates enclaves', () => {
		const year9999Ms = Date.UTC(9999, 0, 1);
		const poisonedSamples: WatchdogBaselineSample[] = [
			...makeBaselineSamples(19, 8_000),
			// Poisoned rows that MUST be discarded (so count stays 19, never reaches 20)
			{
				personaId: 'neckbeard',
				workspaceId: 'ws-1',
				billableTokens: Number.NaN,
				timestampMs: NOW_MS - 1000,
			},
			{
				personaId: 'neckbeard',
				workspaceId: 'ws-1',
				billableTokens: Number.POSITIVE_INFINITY,
				timestampMs: NOW_MS - 1000,
			},
			{
				personaId: 'neckbeard',
				workspaceId: 'ws-1',
				billableTokens: -5000,
				timestampMs: NOW_MS - 1000,
			},
			{
				personaId: 'neckbeard',
				workspaceId: 'ws-1',
				billableTokens: 8_000,
				timestampMs: year9999Ms,
			},
			// Regulated enclave sample MUST NOT leak into commercial baseline
			{
				personaId: 'neckbeard',
				workspaceId: 'ws-1',
				enclaveId: 'hipaa-vault',
				compliancePosture: 'hipaa',
				billableTokens: 8_000,
				timestampMs: NOW_MS - 5000,
			},
		];

		const stats = computeWatchdogBaseline(poisonedSamples, {
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 2,
			nowMs: NOW_MS,
		});
		expect(stats.count).toBe(19);
		expect(stats.baselineStatus).toBe('insufficient_baseline');

		// Poisoned current turn returns rejectedPoisonInput: true
		const watchdog = new CrewAnomalyWatchdog({ cacheDb, now: () => NOW_MS });
		const badTurn = watchdog.evaluateTurn({
			runOrSliceKey: 'slice-bad',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			turnIndexInRun: 2,
			observedTurnBillable: Number.POSITIVE_INFINITY,
			runTurns: [{ billableTokens: Number.NaN, costUsd: -1, timestampMs: year9999Ms }],
			baselineSamples: makeBaselineSamples(25, 8_000),
			nowMs: NOW_MS,
		});
		expect(badTurn.rejectedPoisonInput).toBe(true);
		expect(badTurn.alert).toBeNull();
		expect(badTurn.meter.observedBillableTokens).toBe(0);

		// Parse [crew-meter ...] helper
		expect(parseCrewMeterLine('[crew-meter tokens=42000 cost=0.85 slice=SL-1 round=2]')).toEqual({
			tokens: 42000,
			costUsd: 0.85,
			sliceId: 'SL-1',
			round: 2,
		});
		expect(parseCrewMeterLine('[crew-meter tokens=12000 cost=unpriced]')).toEqual({
			tokens: 12000,
			costUsd: null,
			sliceId: null,
			round: null,
		});
		expect(parseCrewMeterLine('[crew-meter tokens=-500 cost=NaN]')).toBeNull();
	});

	it('triggers active-slice stall alert without waiting for another turn and cancels when slice progresses or ends', async () => {
		vi.useFakeTimers();
		let fakeNow = NOW_MS;
		const emittedAlerts: string[] = [];
		const watchdog = new CrewAnomalyWatchdog({
			cacheDb,
			now: () => fakeNow,
			stallThresholdMs: 25,
			onAlert: (alert) => {
				emittedAlerts.push(alert.runOrSliceKey);
			},
		});

		try {
			// Slice A starts at 0 VV with no explicit stallDurationMs and goes silent past threshold
			const initialA = watchdog.evaluateTurn({
				runOrSliceKey: 'slice-silent-a',
				personaId: 'hipster',
				workspaceId: 'ws-stall',
				turnIndexInRun: 1,
				observedTurnBillable: 5_000,
				verifiedValueVv: 0,
				runTurns: [{ billableTokens: 5_000, costUsd: 0.05, timestampMs: fakeNow }],
				baselineSamples: [],
				nowMs: fakeNow,
			});
			expect(initialA.alert).toBeNull();

			// Slice B starts at 0 VV but progresses with VV > 0 before threshold, cancelling its stall timer
			watchdog.evaluateTurn({
				runOrSliceKey: 'slice-progress-b',
				personaId: 'rainmaker',
				workspaceId: 'ws-stall',
				turnIndexInRun: 1,
				observedTurnBillable: 4_000,
				verifiedValueVv: 0,
				runTurns: [{ billableTokens: 4_000, costUsd: 0.04, timestampMs: fakeNow }],
				baselineSamples: [],
				nowMs: fakeNow,
			});
			watchdog.evaluateTurn({
				runOrSliceKey: 'slice-progress-b',
				personaId: 'rainmaker',
				workspaceId: 'ws-stall',
				turnIndexInRun: 2,
				observedTurnBillable: 4_000,
				verifiedValueVv: 2.5,
				runTurns: [{ billableTokens: 4_000, costUsd: 0.04, timestampMs: fakeNow }],
				baselineSamples: [],
				nowMs: fakeNow,
			});

			// Slice C starts at 0 VV then ends via cancelSlice()
			watchdog.evaluateTurn({
				runOrSliceKey: 'sess-c:tab-1:edgelord',
				personaId: 'edgelord',
				workspaceId: 'ws-stall',
				turnIndexInRun: 1,
				observedTurnBillable: 4_000,
				verifiedValueVv: 0,
				runTurns: [{ billableTokens: 4_000, costUsd: 0.04, timestampMs: fakeNow }],
				baselineSamples: [],
				nowMs: fakeNow,
			});
			expect(
				watchdog.cancelSlice({
					workspaceId: 'ws-stall',
					personaId: 'edgelord',
					runOrSliceKeyPrefix: 'sess-c:tab-1:',
				})
			).toBe(1);

			// Advance clock past threshold via fake timers (0ms wall clock)
			fakeNow += 50;
			await vi.advanceTimersByTimeAsync(60);

			expect(emittedAlerts).toEqual(['slice-silent-a']);
			const alerts = watchdog.getAlerts({ workspaceId: 'ws-stall' });
			expect(alerts).toHaveLength(1);
			expect(alerts[0].runOrSliceKey).toBe('slice-silent-a');
			expect(alerts[0].triggeredRules).toContain('inv_llm_07_slice_stall');
		} finally {
			watchdog.dispose();
			vi.useRealTimers();
		}
	});

	it('caps and evicts in-memory liveMeters and memoryCooldowns to prevent unbounded heap growth', () => {
		let fakeNow = Date.parse('2026-12-10T18:00:00.000Z');
		const watchdog = new CrewAnomalyWatchdog({
			now: () => fakeNow,
			maxLiveMeters: 20,
			maxMemoryCooldowns: 20,
		});
		try {
			for (let i = 0; i < 40; i += 1) {
				fakeNow += 1_000;
				watchdog.evaluateTurn({
					runOrSliceKey: `slice-evict-${i}`,
					personaId: `persona-${i}`,
					workspaceId: 'ws-evict',
					turnIndexInRun: 1,
					observedTurnBillable: 4_000,
					attemptCount: 4, // triggers INV-LLM-07 alert -> writes cooldown entry
					verifiedValueVv: 0,
					runTurns: [{ billableTokens: 4_000, costUsd: 0.04, timestampMs: fakeNow }],
					baselineSamples: [],
					nowMs: fakeNow,
				});
			}

			// liveMeters capped strictly at maxLiveMeters (20) with newest retained
			const meters = watchdog.getMeters({ workspaceId: 'ws-evict' });
			expect(meters).toHaveLength(20);
			expect(meters[0].runOrSliceKey).toBe('slice-evict-39');
			expect(meters.some((m) => m.runOrSliceKey === 'slice-evict-0')).toBe(false);

			// Oldest persona-0 cooldown was evicted -> re-evaluating persona-0 fires instead of being suppressed by stale cooldown
			fakeNow += 1_000;
			const evictedPersonaRes = watchdog.evaluateTurn({
				runOrSliceKey: 'slice-recheck-0',
				personaId: 'persona-0',
				workspaceId: 'ws-evict',
				turnIndexInRun: 1,
				observedTurnBillable: 4_000,
				attemptCount: 4,
				verifiedValueVv: 0,
				runTurns: [{ billableTokens: 4_000, costUsd: 0.04, timestampMs: fakeNow }],
				baselineSamples: [],
				nowMs: fakeNow,
			});
			expect(evictedPersonaRes.suppressedByCooldown).toBe(false);
			expect(evictedPersonaRes.alert).not.toBeNull();

			// Most recent persona-39 cooldown is still retained -> re-evaluating is suppressed by cooldown
			const recentPersonaRes = watchdog.evaluateTurn({
				runOrSliceKey: 'slice-recheck-39',
				personaId: 'persona-39',
				workspaceId: 'ws-evict',
				turnIndexInRun: 2,
				observedTurnBillable: 4_000,
				attemptCount: 4,
				verifiedValueVv: 0,
				runTurns: [{ billableTokens: 4_000, costUsd: 0.04, timestampMs: fakeNow }],
				baselineSamples: [],
				nowMs: fakeNow,
			});
			expect(recentPersonaRes.suppressedByCooldown).toBe(true);
		} finally {
			watchdog.dispose();
		}
	});
});
