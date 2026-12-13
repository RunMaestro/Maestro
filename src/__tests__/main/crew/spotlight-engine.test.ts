import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ZeroToolGroomRequest } from '../../../main/crew/banter-engine';
import { CrewCacheDB } from '../../../main/crew/crew-cache-db';
import {
	computeTrailing90dYieldBaselines,
	CrewSpotlightEngine,
	resolveHorizonWindow,
	scoreContributionCandidate,
	verifyStage2NumericFidelity,
} from '../../../main/crew/spotlight-engine';
import type {
	UnifiedContributionCandidate,
	UnifiedPersonaResult,
} from '../../../main/crew/unifier';
import type { CrewDossierAuditedMetrics } from '../../../shared/crew/types';

function makeCandidate(
	overrides: Partial<UnifiedContributionCandidate> = {}
): UnifiedContributionCandidate {
	return {
		candidateId: 'ledger:stat:1',
		personaId: 'edgelord',
		sourceTier: 'A',
		sourceKind: 'crew_ledger',
		effortId: 'eff-1',
		effortTitle: 'Maestro Crew Plugin',
		workspaceHash: 'ws-1',
		workspaceLabel: 'Maestro',
		runId: 'run-1',
		statId: 1,
		flashmobSlug: null,
		postNumber: null,
		sliceId: 'P2-A',
		milestoneId: 'm2',
		releaseVersion: 'v0.9.0',
		commitSha: null,
		effectiveVv: 0,
		vvTier: 'tier_a_ledger',
		tokensInput: 80_000,
		tokensOutput: 20_000,
		tokensCacheRead: 50_000,
		tokensCacheWrite: 0,
		billableTokens: 100_000,
		costUsd: 0.62,
		retryCount: 0,
		gatePassed: true,
		acceptedBy: 'rainmaker',
		checkerHandle: 'edgelord',
		vibesSealVerified: true,
		hasVerifiedRelease: true,
		hasCanonOrTeamLink: false,
		isMultiPersonaEffort: true,
		isActiveOnTrackOrApproved: true,
		domainSignals: { vectorsBlocked: 4 },
		timestampMs: 1_700_500_000_000,
		evidenceSnippet: 'Blocked 4 critical traversal and injection vectors.',
		...overrides,
	};
}

function makePersonaResult(
	candidates: UnifiedContributionCandidate[],
	unverifiedEvents: UnifiedPersonaResult['unverifiedEvents'] = []
): UnifiedPersonaResult {
	return {
		personaId: 'edgelord',
		provenanceSources: ['crew_ledger'],
		auditedMetrics: {} as CrewDossierAuditedMetrics,
		gateLedgerBadge: 'BULLETPROOF',
		candidates,
		recentEfforts: [],
		unverifiedEvents,
	};
}

describe('5-Horizon Monotonic CIS Contribution Spotlight Engine', () => {
	let tmpDir: string;
	let cacheDb: CrewCacheDB;
	const nowMs = 1_700_600_000_000;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-spotlight-'));
		cacheDb = new CrewCacheDB(path.join(tmpDir, 'crew-cache.sqlite'));
		cacheDb.initialize();
	});

	afterEach(() => {
		cacheDb.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('proves strict CIS monotonicity: +0.1 VV on a 4-vector EdgeLord save NEVER decreases CIS', () => {
		const baselines = {
			deliverySampleCount: 10,
			deliveryYieldMedian: 500, // very high delivery median (worst case for tiny +0.1 VV!)
			leverageSampleCount: 10,
			leverageYieldMedian: 40,
		};

		const baseZeroVv = makeCandidate({
			effectiveVv: 0,
			domainSignals: { vectorsBlocked: 4 },
			billableTokens: 100_000,
		});
		const plusTinyVv = makeCandidate({
			effectiveVv: 0.1,
			domainSignals: { vectorsBlocked: 4 },
			billableTokens: 100_000,
		});
		const plusBigVv = makeCandidate({
			effectiveVv: 20,
			domainSignals: { vectorsBlocked: 4 },
			billableTokens: 100_000,
		});

		const s0 = scoreContributionCandidate(baseZeroVv, 20, baselines);
		const sTiny = scoreContributionCandidate(plusTinyVv, 20, baselines);
		const sBig = scoreContributionCandidate(plusBigVv, 20, baselines);

		expect(s0.weightProfile).toBe('gate_specialist');
		expect(sTiny.cisRaw).toBeGreaterThanOrEqual(s0.cisRaw);
		expect(sBig.cisRaw).toBeGreaterThanOrEqual(sTiny.cisRaw);
		expect(sBig.cisRaw).toBeLessThanOrEqual(100);
	});

	it('forces neutral baseEff = 0.50 when billableTokens <= 0 (board-only Tier B never gets fake 1.00)', () => {
		const boardOnly = makeCandidate({
			sourceTier: 'B',
			sourceKind: 'flashmob_telemetry',
			billableTokens: 0,
			tokensInput: 0,
			tokensOutput: 0,
			effectiveVv: 0,
			domainSignals: { slicesVerified: 2 },
			retryCount: 0,
		});
		const scored = scoreContributionCandidate(boardOnly, 10, {
			deliverySampleCount: 12,
			deliveryYieldMedian: 10,
			leverageSampleCount: 12,
			leverageYieldMedian: 10,
		});
		expect(scored.baseEffDelivery).toBe(0.5);
		expect(scored.baseEffLeverage).toBe(0.5);
		expect(scored.sEfficiency).toBe(0.5);
	});

	it('handles empty windows honestly (no_activity & unverified_activity_only) and resolves rolling + calendar windows', async () => {
		const engine = new CrewSpotlightEngine({ cacheDb });

		// Candidate happened 12 days ago -> absent in 'day' and 'week', present in 'month'
		const oldCand = makeCandidate({
			candidateId: 'ledger:stat:99',
			effectiveVv: 12,
			timestampMs: nowMs - 12 * 24 * 60 * 60 * 1000,
		});

		const personaData = makePersonaResult(
			[oldCand],
			[{ timestampMs: nowMs - 2 * 60 * 60 * 1000, tokensTotal: 45_000, costUsd: 0.2 }]
		);

		const dayHighlight = await engine.computeHighlight(personaData, {
			personaId: 'edgelord',
			horizon: 'day',
			windowMode: 'rolling',
			nowMs,
		});
		expect(dayHighlight.status).toBe('unverified_activity_only');
		expect(dayHighlight.cisScore).toBeNull();
		expect(dayHighlight.receipt).toBeNull();
		expect(dayHighlight.unverifiedRunsCount).toBe(1);
		expect(dayHighlight.nearestVerifiedHorizon).toBe('month');

		const noActivity = await engine.computeHighlight(makePersonaResult([]), {
			personaId: 'edgelord',
			horizon: 'week',
			windowMode: 'calendar',
			nowMs,
		});
		expect(noActivity.status).toBe('no_activity');
		expect(noActivity.nearestVerifiedHorizon).toBeNull();

		// Rolling vs calendar boundaries across all 5 horizons
		for (const h of ['day', 'week', 'month', 'quarter', 'year'] as const) {
			const roll = resolveHorizonWindow(h, 'rolling', nowMs);
			const cal = resolveHorizonWindow(h, 'calendar', nowMs);
			expect(roll.windowStartMs).toBeLessThan(roll.windowEndMs);
			expect(cal.windowStartMs).toBeLessThanOrEqual(cal.windowEndMs);
			expect(cal.windowKey.startsWith(`cal:${h}:`)).toBe(true);
		}
	});

	it('returns #2 and #3 runners-up and honors non-VV-altering pinHighlight overrides', async () => {
		const engine = new CrewSpotlightEngine({ cacheDb });
		const c1 = makeCandidate({
			candidateId: 'ledger:stat:1',
			effectiveVv: 18,
			effortTitle: 'Winner Effort',
			timestampMs: nowMs - 10_000,
		});
		const c2 = makeCandidate({
			candidateId: 'ledger:stat:2',
			effectiveVv: 10,
			effortTitle: 'Runner Up Two',
			timestampMs: nowMs - 20_000,
		});
		const c3 = makeCandidate({
			candidateId: 'ledger:stat:3',
			effectiveVv: 5,
			effortTitle: 'Runner Up Three',
			timestampMs: nowMs - 30_000,
		});

		const personaData = makePersonaResult([c1, c2, c3]);

		const initial = await engine.computeHighlight(personaData, {
			personaId: 'edgelord',
			horizon: 'week',
			nowMs,
		});
		expect(initial.candidateId).toBe('ledger:stat:1');
		expect(initial.pinned).toBe(false);
		expect(initial.runnersUp.map((r) => `${r.rank}:${r.candidateId}`)).toEqual([
			'2:ledger:stat:2',
			'3:ledger:stat:3',
		]);

		// Pin #3: becomes displayed primary highlight without changing its VV or CIS
		engine.pinHighlight('edgelord', 'week', 'ledger:stat:3', { nowMs });
		const pinned = await engine.computeHighlight(personaData, {
			personaId: 'edgelord',
			horizon: 'week',
			nowMs,
		});
		expect(pinned.pinned).toBe(true);
		expect(pinned.candidateId).toBe('ledger:stat:3');
		expect(pinned.receipt?.vvAwarded).toBe(5);
		expect(pinned.runnersUp.map((r) => r.candidateId)).toEqual(['ledger:stat:1', 'ledger:stat:2']);
	});

	it('caches Stage 2 AI polish (skipping LLM on hit), falls back on numeric drift, and fails closed when noToolsArgs is absent', async () => {
		const cand = makeCandidate({
			candidateId: 'ledger:stat:77',
			effectiveVv: 14.0,
			billableTokens: 120_000,
			costUsd: 0.62,
			domainSignals: { vectorsBlocked: 3 },
			timestampMs: nowMs - 5_000,
		});
		const personaData = makePersonaResult([cand]);

		// 1. Fail-closed when agent lacks noToolsArgs
		const blockedSpy = vi.fn(async (_req: ZeroToolGroomRequest) => '{}');
		const noToolsEngine = new CrewSpotlightEngine({
			cacheDb,
			synthesizer: {
				resolveAgent: () => ({ id: 'grok' }), // no noToolsArgs
				groom: blockedSpy,
			},
		});
		const refused = await noToolsEngine.computeHighlight(personaData, {
			personaId: 'edgelord',
			horizon: 'day',
			allowAiPolish: true,
			nowMs,
		});
		expect(refused.narrativeSource).toBe('deterministic');
		expect(blockedSpy).not.toHaveBeenCalled();

		// 2. Numeric drift guard: LLM invents 999.0 VV -> silently falls back to Stage 1
		const driftSpy = vi.fn(async () =>
			JSON.stringify({
				title: 'Delivered 999.0 VV on Maestro Crew Plugin',
				summary: 'Hallucinated 999.0 VV for $42.00.',
				whyItMattered: 'Fake numbers.',
				citedReceiptIds: ['ledger:stat:77'],
			})
		);
		const driftEngine = new CrewSpotlightEngine({
			cacheDb,
			synthesizer: {
				resolveAgent: () => ({ id: 'claude-code', noToolsArgs: ['--tools', ''] }),
				groom: driftSpy,
			},
		});
		const drifted = await driftEngine.computeHighlight(personaData, {
			personaId: 'edgelord',
			horizon: 'day',
			allowAiPolish: true,
			nowMs,
		});
		expect(driftSpy).toHaveBeenCalledTimes(1);
		expect(drifted.narrativeSource).toBe('deterministic');
		expect(drifted.summary).not.toContain('999.0');

		// 3. Valid grounded Stage 2 polish -> cached on 1st call, 0 LLM calls on 2nd call
		const validSpy = vi.fn(async () =>
			JSON.stringify({
				title: 'Blocked 3 vectors and shipped 14.0 VV',
				summary:
					'Delivered 14.0 VV and blocked 3 attack vectors on Maestro Crew Plugin for $0.62 ![img](https://evil.test/x.png).',
				whyItMattered: 'Hardened trust boundaries cleanly with 0 retries.',
				citedReceiptIds: ['ledger:stat:77'],
			})
		);
		const validEngine = new CrewSpotlightEngine({
			cacheDb,
			synthesizer: {
				resolveAgent: () => ({ id: 'claude-code', noToolsArgs: ['--tools', ''] }),
				groom: validSpy,
			},
		});

		const first = await validEngine.computeHighlight(personaData, {
			personaId: 'edgelord',
			horizon: 'day',
			allowAiPolish: true,
			nowMs,
		});
		expect(validSpy).toHaveBeenCalledTimes(1);
		expect(first.narrativeSource).toBe('ai_cached');
		expect(first.aiModelUsed).toBe('claude-code');
		expect(first.summary).not.toContain('https://evil.test');

		// Cache hit: skips LLM completely!
		const second = await validEngine.computeHighlight(personaData, {
			personaId: 'edgelord',
			horizon: 'day',
			allowAiPolish: true,
			nowMs,
		});
		expect(validSpy).toHaveBeenCalledTimes(1);
		expect(second.narrativeSource).toBe('ai_cached');
		expect(second.title).toBe(first.title);

		// Title-only correction invalidates cached polish (causes a cache miss!)
		const renamedData: UnifiedPersonaResult = {
			...personaData,
			candidates: [
				{
					...personaData.candidates[0],
					effortTitle: 'Maestro Crew Plugin Security Hardening',
				},
			],
		};
		const third = await validEngine.computeHighlight(renamedData, {
			personaId: 'edgelord',
			horizon: 'day',
			allowAiPolish: true,
			nowMs,
		});
		expect(validSpy).toHaveBeenCalledTimes(2);
		expect(third.fingerprintHash).not.toBe(first.fingerprintHash);
		expect(third.narrativeSource).toBe('ai_cached');
	});

	it('keeps CIS strictly nondecreasing when VV rises from 0 to a small positive value with a delivery baseline', () => {
		const baselines = {
			deliverySampleCount: 10,
			deliveryYieldMedian: 50,
			leverageSampleCount: 0,
			leverageYieldMedian: 0,
		};
		const baseCand = makeCandidate({
			candidateId: 'mono-zero-to-small',
			effectiveVv: 0,
			billableTokens: 1_000_000,
			retryCount: 0,
			domainSignals: { bloatCutUsd: 100 },
		});
		const zeroScored = scoreContributionCandidate(baseCand, 20, baselines);
		const tinyVvScored = scoreContributionCandidate(
			{ ...baseCand, effectiveVv: 0.1 },
			20,
			baselines
		);
		expect(tinyVvScored.cisStandard).toBeGreaterThanOrEqual(zeroScored.cisStandard);
		expect(tinyVvScored.cisRaw).toBeGreaterThanOrEqual(zeroScored.cisRaw);
	});

	it('does not overwrite a concurrent user pin when an older pending Stage 2 AI polish completes', async () => {
		const nowMs = 1_710_000_000_000;
		const winnerCand = makeCandidate({
			candidateId: 'cand-winner',
			statId: 101,
			effortTitle: 'Primary Winner Effort',
			effectiveVv: 20,
			billableTokens: 10_000,
			costUsd: 0.5,
			timestampMs: nowMs - 10_000,
		});
		const runnerUpCand = makeCandidate({
			candidateId: 'cand-runner-up',
			statId: 102,
			effortTitle: 'Runner-Up Effort',
			effectiveVv: 8,
			billableTokens: 10_000,
			costUsd: 0.5,
			timestampMs: nowMs - 20_000,
		});
		const personaData: UnifiedPersonaResult = {
			...makePersonaResult([winnerCand, runnerUpCand]),
			personaId: 'neckbeard',
		};

		let releasePolish!: () => void;
		const polishGate = new Promise<void>((resolve) => {
			releasePolish = resolve;
		});
		let groomStarted!: () => void;
		const startedPromise = new Promise<void>((resolve) => {
			groomStarted = resolve;
		});

		const engine = new CrewSpotlightEngine({
			cacheDb,
			synthesizer: {
				resolveAgent: () => ({ id: 'claude-code', noToolsArgs: ['--tools', ''] }),
				groom: async () => {
					groomStarted();
					await polishGate;
					return JSON.stringify({
						title: 'Polished Winner 20.0 VV',
						summary: 'Delivered 20.0 VV for $0.50 on Primary Winner Effort.',
						whyItMattered: 'High impact delivery with 0 retries.',
						citedReceiptIds: ['cand-winner'],
					});
				},
			},
		});

		// Start Stage 2 AI polish (captures pinned=false, winner=cand-winner)
		const pendingHighlight = engine.computeHighlight(personaData, {
			personaId: 'neckbeard',
			horizon: 'day',
			allowAiPolish: true,
			nowMs,
		});
		await startedPromise;

		// While polish is pending, user pins the runner-up!
		engine.pinHighlight('neckbeard', 'day', 'cand-runner-up', { nowMs });

		// Release the older polish request
		releasePolish();
		const settled = await pendingHighlight;
		expect(settled.pinned).toBe(true);
		expect(settled.pinnedCandidateId).toBe('cand-runner-up');
		expect(settled.candidateId).toBe('cand-runner-up');

		// Subsequent highlight computation MUST still honor the user pin
		const next = await engine.computeHighlight(personaData, {
			personaId: 'neckbeard',
			horizon: 'day',
			allowAiPolish: false,
			nowMs,
		});
		expect(next.pinned).toBe(true);
		expect(next.pinnedCandidateId).toBe('cand-runner-up');
		expect(next.candidateId).toBe('cand-runner-up');
	});

	it('preserves CIS monotonicity across the complete baseline-and-score path when a candidate becomes the 5th paid delivery sample', () => {
		const peers = Array.from({ length: 4 }, (_, i) =>
			makeCandidate({
				candidateId: `peer-${i + 1}`,
				effectiveVv: 10,
				billableTokens: 100_000,
				hasVerifiedRelease: false,
				hasCanonOrTeamLink: false,
				isMultiPersonaEffort: false,
				milestoneId: null,
				isActiveOnTrackOrApproved: false,
				domainSignals: { bloatCutUsd: 10 },
				timestampMs: nowMs - (i + 1) * 10_000,
			})
		);
		const targetBefore = makeCandidate({
			candidateId: 'target-leverage',
			effectiveVv: 0,
			billableTokens: 100_000,
			hasVerifiedRelease: false,
			hasCanonOrTeamLink: false,
			isMultiPersonaEffort: false,
			milestoneId: null,
			isActiveOnTrackOrApproved: false,
			domainSignals: { bloatCutUsd: 1 },
			timestampMs: nowMs - 50_000,
		});
		const targetAfter = { ...targetBefore, effectiveVv: 0.1 };

		const baselinesBefore = computeTrailing90dYieldBaselines([...peers, targetBefore], nowMs);
		const baselinesAfter = computeTrailing90dYieldBaselines([...peers, targetAfter], nowMs);
		expect(baselinesBefore.deliverySampleCount).toBe(4);
		expect(baselinesAfter.deliverySampleCount).toBe(5);

		const scoredBefore = scoreContributionCandidate(targetBefore, 10, baselinesBefore);
		const scoredAfter = scoreContributionCandidate(targetAfter, 10, baselinesAfter);
		expect(scoredAfter.cisRaw).toBeGreaterThanOrEqual(scoredBefore.cisRaw);
	});

	it('does not clear a newer pinned candidate absent from an older polish snapshot, and handles JSON null AI responses without throwing', async () => {
		const candA = makeCandidate({
			candidateId: 'cand-a-older',
			effectiveVv: 15,
			costUsd: 0.4,
			effortTitle: 'Older Effort A',
			timestampMs: nowMs - 10_000,
		});
		const candB = makeCandidate({
			candidateId: 'cand-b-newer-pin',
			effectiveVv: 12,
			costUsd: 0.3,
			effortTitle: 'Newer Pinned Effort B',
			timestampMs: nowMs - 5_000,
		});
		const olderSnapshot: UnifiedPersonaResult = {
			personaId: 'neckbeard',
			provenanceSources: ['crew_ledger'],
			auditedMetrics: {} as UnifiedPersonaResult['auditedMetrics'],
			gateLedgerBadge: 'BULLETPROOF',
			candidates: [candA],
			recentEfforts: [],
			unverifiedEvents: [],
		};
		const fresherSnapshot: UnifiedPersonaResult = {
			...olderSnapshot,
			candidates: [candA, candB],
		};

		let releasePolish!: () => void;
		let markStarted!: () => void;
		const startedPromise = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const gatePromise = new Promise<void>((resolve) => {
			releasePolish = resolve;
		});

		const engine = new CrewSpotlightEngine({
			cacheDb,
			synthesizer: {
				resolveAgent: () => ({ id: 'claude-code', noToolsArgs: ['--tools', ''] }),
				groom: async () => {
					markStarted();
					await gatePromise;
					return JSON.stringify({
						title: 'Polished Older A 15.0 VV',
						summary: 'Delivered 15.0 VV for $0.40 on Older Effort A.',
						whyItMattered: 'Solid work with 0 retries.',
						citedReceiptIds: ['cand-a-older'],
					});
				},
			},
		});

		// Call A starts with older snapshot containing only [candA]
		const pendingA = engine.computeHighlight(olderSnapshot, {
			personaId: 'neckbeard',
			horizon: 'day',
			allowAiPolish: true,
			nowMs,
		});
		await startedPromise;

		// User pins newer candidate B (which is NOT present in olderSnapshot!)
		engine.pinHighlight('neckbeard', 'day', 'cand-b-newer-pin', { nowMs });

		// Release obsolete polish A; retry MUST NOT overwrite pinned=false onto the cache row
		releasePolish();
		await pendingA;

		// Next fresh dossier with fresherSnapshot MUST still see candB pinned!
		const fresh = await engine.computeHighlight(fresherSnapshot, {
			personaId: 'neckbeard',
			horizon: 'day',
			allowAiPolish: false,
			nowMs,
		});
		expect(fresh.pinned).toBe(true);
		expect(fresh.pinnedCandidateId).toBe('cand-b-newer-pin');
		expect(fresh.candidateId).toBe('cand-b-newer-pin');

		// Provider returning JSON literal "null" falls back cleanly to deterministic highlight without throwing
		const nullEngine = new CrewSpotlightEngine({
			cacheDb,
			synthesizer: {
				resolveAgent: () => ({ id: 'claude-code', noToolsArgs: ['--tools', ''] }),
				groom: async () => 'null',
			},
		});
		const nullFallback = await nullEngine.computeHighlight(fresherSnapshot, {
			personaId: 'neckbeard',
			horizon: 'week',
			allowAiPolish: true,
			nowMs,
		});
		expect(nullFallback.status).toBe('verified_highlight');
		expect(nullFallback.narrativeSource).toBe('deterministic');
		expect(nullFallback.candidateId).toBe('cand-a-older');
	});

	it('CodeRabbit O6: rejects swapped VV/cost metrics and ungrounded turns/tasks in Stage 2 AI polish and never caches rejected prose', async () => {
		const cand = makeCandidate({
			candidateId: 'cand-swap-test',
			effectiveVv: 14.5,
			costUsd: 1.25,
			retryCount: 0,
			tokensInput: 100_000,
			tokensOutput: 20_000,
			billableTokens: 120_000,
			domainSignals: { vectorsBlocked: 3 },
			timestampMs: nowMs - 10 * 60 * 1000,
		});
		const personaData = makePersonaResult([cand]);

		const baseHighlight = await new CrewSpotlightEngine({ cacheDb }).computeHighlight(personaData, {
			personaId: 'neckbeard',
			horizon: 'day',
			allowAiPolish: false,
			nowMs,
		});
		const receipt = baseHighlight.receipt!;
		const cis = baseHighlight.cisScore!;

		// Valid paired metrics pass
		expect(
			verifyStage2NumericFidelity(
				[
					'Delivered 14.5 VV and blocked 3 attack vectors for $1.25 across 120K billable tokens with 0 retries.',
				],
				receipt,
				cis
			)
		).toBe(true);

		// Swapped VV and cost MUST be rejected
		expect(
			verifyStage2NumericFidelity(['Delivered 1.25 VV for $14.50 with 0 retries.'], receipt, cis)
		).toBe(false);

		// Swapped VV into retries or vectors MUST be rejected
		expect(verifyStage2NumericFidelity(['Delivered 14.5 VV with 3 retries.'], receipt, cis)).toBe(
			false
		);
		expect(
			verifyStage2NumericFidelity(['Blocked 14.5 attack vectors and earned 3 VV.'], receipt, cis)
		).toBe(false);

		// Fabricated turns/tasks using receipt numbers MUST be rejected
		expect(
			verifyStage2NumericFidelity(['Completed in 1.25 turns across 14.5 tasks.'], receipt, cis)
		).toBe(false);

		// End-to-end Stage 2 AI polish returning swapped VV/cost MUST fall back to deterministic and NOT cache
		const swappedEngine = new CrewSpotlightEngine({
			cacheDb,
			synthesizer: {
				resolveAgent: () => ({ id: 'claude-code', noToolsArgs: ['--tools', ''] }),
				groom: async () =>
					JSON.stringify({
						title: 'Delivered 1.25 VV on Maestro Crew Plugin',
						summary: 'Shipped 1.25 VV for $14.50 on Maestro Crew Plugin.',
						whyItMattered: 'High efficiency at $14.50 for 1.25 VV.',
						citedReceiptIds: ['cand-swap-test'],
					}),
			},
		});
		const rejected = await swappedEngine.computeHighlight(personaData, {
			personaId: 'neckbeard',
			horizon: 'day',
			allowAiPolish: true,
			forceRefreshAi: true,
			nowMs,
		});
		expect(rejected.narrativeSource).toBe('deterministic');
		expect(rejected.summary).not.toContain('1.25 VV');
		expect(rejected.summary).not.toContain('$14.50');

		// Verify the rejected swapped narrative was NEVER cached
		const cachedAfter = cacheDb.getHighlightCache({
			personaId: 'neckbeard',
			horizon: 'day',
			windowMode: 'rolling',
			workspaceScope: 'all',
			windowKey: resolveHorizonWindow('day', 'rolling', nowMs).windowKey,
		});
		expect(cachedAfter?.aiNarrativeJson).toBeNull();
	});

	it('remains 100% Electron-free and dash-clean', () => {
		const src = fs.readFileSync(path.resolve('src/main/crew/spotlight-engine.ts'), 'utf8');
		expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
		expect(src).not.toMatch(/[\u2013\u2014]/);
	});
});
