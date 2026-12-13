/**
 * Phase 7B Tests (`CP-08-02`): Electron-Free Analytics Engine (`analytics-engine.ts`)
 * covering Cost-to-VV Efficiency Quadrant, Writer x Verifier Chemistry Matrix,
 * retry/Cartesian non-double-count, rubber-stamp distinction, caps, poison filter,
 * enclave compartment wall, and `CUI//` / `PHI:` / `ITAR` DLP scrubbing.
 */

import { describe, expect, it } from 'vitest';
import {
	CHEMISTRY_MAX_CELLS,
	CHEMISTRY_MAX_PERSONAS,
	CHEMISTRY_UI_DEFAULT_CAP,
	CREW_CANONICAL_TROPHY_IDS,
	QUADRANT_MAX_POINTS,
	TROPHY_MAX_PROOF_IDS,
} from '../../../shared/crew/constants';
import {
	computeChemistryMatrix,
	computeEfficiencyQuadrant,
} from '../../../main/crew/analytics-engine';
import { redactCrewText } from '../../../main/crew/dlp-redactor';
import { evaluatePersonaTrophyCase } from '../../../main/crew/trophy-evaluator';
import type {
	CrewLedgerEffortRow,
	CrewLedgerPersonaStatRow,
	CrewLedgerSnapshot,
	CrewLedgerTeamRow,
} from '../../../main/crew/ingestors/crew-ledger-reader';
import type { CrewWaveTelemetryEvent } from '../../../main/crew/ingestors/wave-telemetry-reader';
import { makeLedgerEffort, makeLedgerSnapshot, makeLedgerStat } from '../../helpers/crewFixtures';

const NOW_MS = 1_750_000_000_000;

const makeEffort = (overrides: Partial<CrewLedgerEffortRow> = {}) =>
	makeLedgerEffort(
		{
			title: 'Commercial Effort',
			northStar: 'Ship clean',
			workspaceLabel: 'maestro-repo',
			budgetCapUsd: 500,
			spentUsd: 50,
			tokensCacheRead: 0,
			cacheSavingsUsd: 0,
			verifiedValueVv: 100,
			activePersona: 'neckbeard',
			createdAtMs: NOW_MS - 10_000,
			updatedAtMs: NOW_MS - 1_000,
			...overrides,
		},
		NOW_MS
	);

const makeStat = (overrides: Partial<CrewLedgerPersonaStatRow> = {}) =>
	makeLedgerStat(
		{
			personaId: 'neckbeard',
			harnessType: 'claude-sonnet',
			currentFocus: 'Build slice',
			tokensInput: 8_000,
			tokensOutput: 2_000,
			tokensCacheRead: 4_000,
			costUsd: 1.0,
			cacheSavingsUsd: 0.2,
			durationMs: 10_000,
			rawVerifiedValueVv: 10,
			effectiveVerifiedValueVv: 10,
			createdAtMs: NOW_MS - 5_000,
			...overrides,
		},
		NOW_MS
	);

const makeLedger = (
	stats: CrewLedgerPersonaStatRow[],
	efforts: CrewLedgerEffortRow[] = [makeEffort()],
	teams: CrewLedgerTeamRow[] = []
): CrewLedgerSnapshot => makeLedgerSnapshot(stats, efforts, teams, NOW_MS);

function makeWaveEvent(overrides: Partial<CrewWaveTelemetryEvent> = {}): CrewWaveTelemetryEvent {
	return {
		recordedAtMs: NOW_MS - 5_000,
		flashmobSlug: 'fm-1',
		waveNumber: 1,
		sliceId: 'slice-1',
		personaId: 'neckbeard',
		lane: 'build',
		checkerHandle: 'edgelord',
		workerModelFamily: 'claude-3-7',
		checkerModelFamily: 'gpt-5',
		latencyMs: 5_000,
		retryCount: 0,
		checkerVerdict: 'pass',
		tokensInput: 8_000,
		tokensOutput: 2_000,
		tokensCacheRead: 0,
		estimatedCostUsd: 1.0,
		filesOwnedCount: 2,
		...overrides,
	};
}

describe('analytics-engine.ts (CP-08-02)', () => {
	describe('Cost-to-VV Efficiency Quadrant', () => {
		it('scopes X denominator strictly to scoredVvEligibleSlices (unscored Tier B/C spend never drags down VV/$)', () => {
			// 5 Tier A scored slices for neckbeard: total VV = 50, total scored cost = $5.00 -> exact VV/$ = 10.0
			const tierAStats = Array.from({ length: 5 }, (_, i) =>
				makeStat({
					statId: i + 1,
					personaId: 'neckbeard',
					sliceId: `scored-${i + 1}`,
					effectiveVerifiedValueVv: 10,
					rawVerifiedValueVv: 10,
					costUsd: 1.0,
					tokensInput: 8_000,
					tokensOutput: 2_000,
				})
			);

			// Add 5 expensive UNSCORED Tier B wave slices ($20 each = $100!) that must NOT pollute X denominator
			const unscoredWaves = Array.from({ length: 5 }, (_, i) =>
				makeWaveEvent({
					sliceId: `unscored-tierb-${i + 1}`,
					personaId: 'neckbeard',
					estimatedCostUsd: 20.0,
					tokensInput: 500_000,
					tokensOutput: 100_000,
				})
			);

			// Add Tier C unverified turns that also must NOT pollute VV/$
			const report = computeEfficiencyQuadrant({
				ledger: makeLedger(tierAStats),
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'maestro-repo',
						waveTelemetry: unscoredWaves,
					},
				],
				maestroStats: {
					status: 'ok',
					attributedTurns: [
						{
							maestroTurnKey: 'turn-1',
							queryEventId: 'q1',
							sessionId: 's1',
							tabId: 't1',
							workspaceHash: 'ws-1',
							workspaceLabel: 'maestro-repo',
							agentType: 'claude',
							source: 'user',
							personaId: 'neckbeard',
							attributionId: 'a1',
							attributionSource: 'slash_command',
							sourceTier: 'C',
							vvLabel: 'Unverified / Pending Gate',
							verifiedValueVv: 0,
							gatePassed: false,
							acceptedBy: null,
							startTimeMs: NOW_MS - 2_000,
							durationMs: 1000,
							tokensInput: 900_000,
							tokensOutput: 100_000,
							tokensCacheRead: 0,
							tokensCacheWrite: 0,
							costUsd: 50,
							isPriced: true,
						},
						{
							maestroTurnKey: 'turn-2',
							queryEventId: 'q2',
							sessionId: 's1',
							tabId: 't1',
							workspaceHash: 'ws-1',
							workspaceLabel: 'maestro-repo',
							agentType: 'claude',
							source: 'user',
							personaId: 'storyteller',
							attributionId: 'a2',
							attributionSource: 'slash_command',
							sourceTier: 'C',
							vvLabel: 'Unverified / Pending Gate',
							verifiedValueVv: 0,
							gatePassed: false,
							acceptedBy: null,
							startTimeMs: NOW_MS - 1_500,
							durationMs: 1000,
							tokensInput: 50_000,
							tokensOutput: 10_000,
							tokensCacheRead: 0,
							tokensCacheWrite: 0,
							costUsd: 2,
							isPriced: true,
						},
					],
					unattributed: {
						bucket: 'unattributed_direct_harness',
						turnsCount: 0,
						pricedTurnsCount: 0,
						tokensInput: 0,
						tokensOutput: 0,
						tokensCacheRead: 0,
						tokensCacheWrite: 0,
						totalTokens: 0,
						totalCostUsd: 0,
					},
					excludedAutoRunTasksCount: 0,
					uncoveredAutoRunTasksCount: 0,
					conservation: {
						totalQueryEventsRead: 2,
						attributedTurnsCount: 2,
						unattributedTurnsCount: 0,
						totalTokens: 1_060_000,
						attributedTokens: 1_060_000,
						unattributedTokens: 0,
						totalCostUsd: 52,
						attributedCostUsd: 52,
						unattributedCostUsd: 0,
					},
				},
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});

			expect(report.xAxisMode).toBe('vv_per_dollar');
			expect(report.points).toHaveLength(1);
			const nb = report.points[0];
			expect(nb.personaId).toBe('neckbeard');
			expect(nb.scoredVvEligibleSlices).toBe(5);
			expect(nb.nEvaluated).toBe(10);
			// Exact VV/$ = 50 / 5 = 10.0 (unscored $100 Tier B + $50 Tier C spend excluded!)
			expect(nb.scoredCostUsd).toBe(5);
			expect(nb.vvPerDollar).toBe(10);
			expect(nb.xValue).toBe(10);

			// storyteller had only Tier C turns -> parked in lowSampleBench
			const stBench = report.lowSampleBench.find((b) => b.personaId === 'storyteller');
			expect(stBench).toBeDefined();
			expect(stBench?.benchReason).toBe('tier_c_unverified_only');
		});

		it('falls back to VV / 1M billable tokens when pricedTurnCoveragePct < 80% and excludes cache reads', () => {
			// 5 slices where only 2 have costUsd (40% priced coverage < 80%)
			const stats = Array.from({ length: 5 }, (_, i) =>
				makeStat({
					statId: i + 1,
					personaId: 'hipster',
					sliceId: `h-${i + 1}`,
					effectiveVerifiedValueVv: 10,
					costUsd: i < 2 ? 1.0 : null,
					tokensInput: 150_000,
					tokensOutput: 50_000,
					tokensCacheWrite: 0,
					tokensCacheRead: 9_000_000, // excluded from billable tokens!
				})
			);

			const report = computeEfficiencyQuadrant({
				ledger: makeLedger(stats),
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});

			expect(report.xAxisMode).toBe('vv_per_1m_billable_tokens');
			expect(report.xAxisFallbackReason).toBe('priced_turn_coverage_below_80pct');
			expect(report.points).toHaveLength(1);
			// 5 * 200k = 1,000,000 billable tokens -> 50 VV / 1M = 50.0
			expect(report.points[0].scoredBillableTokens).toBe(1_000_000);
			expect(report.points[0].xValue).toBe(50);
			expect(report.points[0].vvPer1mBillableTokens).toBe(50);
		});

		it('classifies 4 archetypes, parks n < 5 in lowSampleBench, and unifies 0-VV anchor', () => {
			const mkGroup = (
				personaId: string,
				count: number,
				vvEach: number,
				costEach: number,
				firstPassCount: number
			) =>
				Array.from({ length: count }, (_, i) => {
					const passed = i < firstPassCount;
					return makeStat({
						statId: personaId.charCodeAt(0) * 100 + i,
						personaId,
						sliceId: `${personaId}-s-${i}`,
						effectiveVerifiedValueVv: passed ? vvEach : 0,
						rawVerifiedValueVv: vvEach,
						costUsd: costEach,
						gatePassed: passed,
						acceptedBy: passed ? 'executive' : null,
						isRetryChurn: !passed,
					});
				});

			const stats = [
				...mkGroup('ace', 6, 20, 1.0, 6), // high VV/$ (20), 100% 1st-pass -> surgical_ace
				...mkGroup('lifter', 6, 4, 2.0, 6), // low VV/$ (2), 100% 1st-pass -> heavy_lifter
				...mkGroup('bargain', 6, 30, 0.5, 3), // high VV/$ (30), 50% 1st-pass -> volatile_bargain
				...mkGroup('burner', 6, 1, 5.0, 2), // low VV/$ (0.067), 33% 1st-pass -> retry_burner
				...mkGroup('rookie', 4, 10, 1.0, 4), // n=4 < 5 -> lowSampleBench
			];

			const report = computeEfficiencyQuadrant({
				ledger: makeLedger(stats),
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});

			expect(report.thresholdMode).toBe('bounded_fleet_median');
			expect(report.points).toHaveLength(4);
			expect(report.lowSampleBench.map((b) => b.personaId)).toEqual(['rookie']);
			expect(report.lowSampleBench[0].benchReason).toBe('insufficient_verified_runs');

			const byId = Object.fromEntries(report.points.map((p) => [p.personaId, p]));
			expect(byId.ace.archetype).toBe('surgical_ace');
			expect(byId.lifter.archetype).toBe('heavy_lifter');
			expect(byId.bargain.archetype).toBe('volatile_bargain');
			expect(byId.burner.archetype).toBe('retry_burner');

			// Unified 0-VV fleet check: all 4 personas produce 0 VV -> positive anchor (1.0), zeroVvIndicator = true
			const zeroStats = ['z1', 'z2', 'z3', 'z4'].flatMap((p, idx) =>
				Array.from({ length: 5 }, (_, i) =>
					makeStat({
						statId: 9000 + idx * 10 + i,
						personaId: p,
						sliceId: `${p}-${i}`,
						effectiveVerifiedValueVv: 0,
						rawVerifiedValueVv: 0,
						gatePassed: false,
						acceptedBy: null,
						costUsd: 2.0,
					})
				)
			);
			const zeroReport = computeEfficiencyQuadrant({
				ledger: makeLedger(zeroStats),
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(zeroReport.xThreshold).toBe(1.0);
			expect(
				zeroReport.points.every((p) => p.zeroVvIndicator && p.archetype === 'retry_burner')
			).toBe(true);
		});

		it('enforces <= 200 scatter point cap with deterministic overflowBucket', () => {
			const stats: CrewLedgerPersonaStatRow[] = [];
			let statId = 1;
			for (let p = 0; p < 215; p++) {
				const personaId = `p${String(p).padStart(3, '0')}`;
				for (let s = 0; s < 5; s++) {
					stats.push(
						makeStat({
							statId: statId++,
							personaId,
							sliceId: `${personaId}-s-${s}`,
							effectiveVerifiedValueVv: 10 + (p % 7),
							costUsd: 1.0,
						})
					);
				}
			}

			const report = computeEfficiencyQuadrant({
				ledger: makeLedger(stats),
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});

			expect(report.maxPointsCap).toBe(QUADRANT_MAX_POINTS);
			expect(report.points).toHaveLength(200);
			expect(report.overflowBucket).not.toBeNull();
			expect(report.overflowBucket?.omittedPersonaCount).toBe(15);
		});
	});

	describe('Team Chemistry & Friction Matrix', () => {
		it('pre-aggregates costs per unique slice before Tier A override (zero retry / Cartesian double-count)', () => {
			// Slice "auth-1" had 3 writer wave attempts (retry 0 reject, retry 1 reject, retry 2 pass)
			// plus 1 separate verifier wave event ($0.50).
			// Authoritative Tier A ledger reports writer slice cost = $2.00 total.
			// Naive per-attempt SQL SUM would compute 3 * $2.00 + 3 * $0.50 = $7.50 (WRONG!).
			// Correct pre-aggregated cost = $2.00 + $0.50 = $2.50!
			const waves: CrewWaveTelemetryEvent[] = [
				makeWaveEvent({
					sliceId: 'auth-1',
					personaId: 'neckbeard',
					lane: 'build',
					checkerHandle: 'edgelord',
					retryCount: 0,
					checkerVerdict: 'reject',
					estimatedCostUsd: 0.8,
					recordedAtMs: NOW_MS - 30_000,
				}),
				makeWaveEvent({
					sliceId: 'auth-1',
					personaId: 'neckbeard',
					lane: 'build',
					checkerHandle: 'edgelord',
					retryCount: 1,
					checkerVerdict: 'reject',
					estimatedCostUsd: 0.9,
					recordedAtMs: NOW_MS - 20_000,
				}),
				makeWaveEvent({
					sliceId: 'auth-1',
					personaId: 'neckbeard',
					lane: 'build',
					checkerHandle: 'edgelord',
					retryCount: 2,
					checkerVerdict: 'pass',
					estimatedCostUsd: 0.7,
					recordedAtMs: NOW_MS - 10_000,
				}),
				// Separate verifier wave row
				makeWaveEvent({
					sliceId: 'auth-1',
					personaId: 'edgelord',
					lane: 'verify',
					checkerHandle: null,
					checkerVerdict: 'pass',
					estimatedCostUsd: 0.5,
					tokensInput: 2_000,
					tokensOutput: 500,
					recordedAtMs: NOW_MS - 9_000,
				}),
			];

			const tierAStats = [
				makeStat({
					statId: 101,
					personaId: 'neckbeard',
					sliceId: 'auth-1',
					costUsd: 2.0,
					tokensInput: 10_000,
					tokensOutput: 3_000,
				}),
			];

			const report = computeChemistryMatrix({
				ledger: makeLedger(tierAStats),
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'maestro-repo',
						waveTelemetry: waves,
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});

			expect(report.cells).toHaveLength(1);
			const cell = report.cells[0];
			expect(cell.sharedSlices).toBe(1);
			expect(cell.acceptedSlices).toBe(1);
			expect(cell.firstPassSlices).toBe(0);
			expect(cell.rejectedSlices).toBe(1);
			expect(cell.avgReviewRounds).toBe(3);
			// Exact pre-aggregated cost = $2.00 (Tier A writer) + $0.50 (verifier) = $2.50!
			expect(cell.combinedCostPerAcceptedSliceUsd).toBe(2.5);
			expect(cell.costCompleteness).toBe('writer_and_verifier');
		});

		it('excludes self-checks, emits early_signal at n>=3 and ranked at n>=5, and enforces <=32 personas / <=496 cells', () => {
			// Build 36 personas with directed pairs so total personas > 32 and pairs > 496
			const waves: CrewWaveTelemetryEvent[] = [];
			// Self-check that must be excluded
			waves.push(
				makeWaveEvent({
					sliceId: 'self-check-1',
					personaId: 'neckbeard',
					checkerHandle: 'neckbeard',
				})
			);
			// Early signal pair (n = 3)
			for (let i = 0; i < 3; i++) {
				waves.push(
					makeWaveEvent({
						sliceId: `early-${i}`,
						personaId: 'alpha',
						checkerHandle: 'beta',
					})
				);
			}
			// Ranked pair (n = 5)
			for (let i = 0; i < 5; i++) {
				waves.push(
					makeWaveEvent({
						sliceId: `ranked-${i}`,
						personaId: 'gamma',
						checkerHandle: 'delta',
					})
				);
			}

			const smallReport = computeChemistryMatrix({
				workspaces: [{ workspaceHash: 'ws-1', workspaceLabel: 'repo', waveTelemetry: waves }],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(smallReport.selfChecksExcludedCount).toBe(1);
			expect(smallReport.uiDefaultCap).toBe(CHEMISTRY_UI_DEFAULT_CAP);
			const earlyCell = smallReport.cells.find(
				(c) => c.writerPersonaId === 'alpha' && c.verifierPersonaId === 'beta'
			);
			expect(earlyCell).toMatchObject({
				sharedSlices: 3,
				meetsEarlySignal: true,
				meetsMinSample: false,
				sampleTier: 'early_signal',
			});
			const rankedCell = smallReport.cells.find(
				(c) => c.writerPersonaId === 'gamma' && c.verifierPersonaId === 'delta'
			);
			expect(rankedCell).toMatchObject({
				sharedSlices: 5,
				meetsEarlySignal: true,
				meetsMinSample: true,
				sampleTier: 'developing',
			});
			expect(smallReport.bestDuo?.writerPersonaId).toBe('gamma');

			// Now test backend cap: 36 distinct personas, each pair with directed edges -> capped to <= 32 personas & <= 496 cells
			const largeWaves: CrewWaveTelemetryEvent[] = [];
			const ids = Array.from({ length: 36 }, (_, i) => `dev${String(i).padStart(2, '0')}`);
			for (let i = 0; i < ids.length; i++) {
				for (let j = 0; j < ids.length; j++) {
					if (i === j) continue;
					largeWaves.push(
						makeWaveEvent({
							sliceId: `s-${i}-${j}`,
							personaId: ids[i],
							checkerHandle: ids[j],
						})
					);
				}
			}
			const cappedReport = computeChemistryMatrix({
				workspaces: [{ workspaceHash: 'ws-1', workspaceLabel: 'repo', waveTelemetry: largeWaves }],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(cappedReport.maxPersonasCap).toBe(CHEMISTRY_MAX_PERSONAS);
			expect(cappedReport.maxCellsCap).toBe(CHEMISTRY_MAX_CELLS);
			expect(
				new Set([...cappedReport.writers, ...cappedReport.verifiers]).size
			).toBeLessThanOrEqual(32);
			expect(cappedReport.cells.length).toBeLessThanOrEqual(496);
			expect(cappedReport.omittedPersonaCount).toBe(4);
			expect(cappedReport.omittedCellCount).toBeGreaterThan(0);
		});

		it('distinguishes approvedSlices >= 15 Rubber-Stamp Alert (with defect receipt) vs Low-Friction / Check Rigor (without)', () => {
			// Pair 1: 14 approved slices -> insufficient_sample (strictly gated at >= 15)
			const waves14 = Array.from({ length: 14 }, (_, i) =>
				makeWaveEvent({
					sliceId: `p14-${i}`,
					personaId: 'hipster',
					checkerHandle: 'rainmaker',
					recordedAtMs: NOW_MS - 10_000,
				})
			);
			// Pair 2: 15 approved slices, 0% reject, NO downstream defects -> Low-Friction / Check Rigor
			const waves15Clean = Array.from({ length: 15 }, (_, i) =>
				makeWaveEvent({
					sliceId: `clean15-${i}`,
					personaId: 'neckbeard',
					checkerHandle: 'propellerhead',
					recordedAtMs: NOW_MS - 10_000,
				})
			);
			// Pair 3: 15 approved slices, 0% reject, WITH downstream defect receipt on slice `leaky15-7` -> Rubber-Stamp Alert
			const waves15Leaky = Array.from({ length: 15 }, (_, i) =>
				makeWaveEvent({
					sliceId: `leaky15-${i}`,
					personaId: 'storyteller',
					checkerHandle: 'cloutchaser',
					recordedAtMs: NOW_MS - 10_000,
				})
			);

			const report = computeChemistryMatrix({
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'maestro-repo',
						waveTelemetry: [...waves14, ...waves15Clean, ...waves15Leaky],
					},
				],
				downstreamDefects: [
					{
						sliceId: 'leaky15-7',
						canonicalId: 'ledger:release:rel-bad-1',
						detectedAtMs: NOW_MS - 2_000,
						detectedByPersonaId: 'edgelord',
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});

			const c14 = report.cells.find((c) => c.verifierPersonaId === 'rainmaker');
			expect(c14?.rubberStampStatus).toBe('insufficient_sample');
			expect(c14?.rubberStampBadge).toBeNull();

			const cClean = report.cells.find((c) => c.verifierPersonaId === 'propellerhead');
			expect(cClean?.rubberStampStatus).toBe('low_friction_check_rigor');
			expect(cClean?.rubberStampBadge).toBe('Low-Friction / Check Rigor');
			expect(cClean?.downstreamDefectCanonicalIds).toEqual([]);

			const cLeaky = report.cells.find((c) => c.verifierPersonaId === 'cloutchaser');
			expect(cLeaky?.rubberStampStatus).toBe('confirmed_rubber_stamp');
			expect(cLeaky?.rubberStampBadge).toBe('Rubber-Stamp Alert');
			expect(cLeaky?.downstreamDefectCanonicalIds).toEqual(['ledger:release:rel-bad-1']);
			// Confirmed rubber-stamp pair MUST NOT be chosen as bestDuo
			expect(report.bestDuo?.verifierPersonaId).not.toBe('cloutchaser');
		});
	});

	describe('Poison rejection, Enclave compartment wall & CUI/PHI/ITAR DLP (Floor #12)', () => {
		it('rejects NaN, Infinity, negative, and year-9999 timestamps and isolates regulated enclaves', () => {
			const regulatedTeam: CrewLedgerTeamRow = {
				teamId: 'team-cmmc',
				displayName: 'Defense CMMC',
				compliancePosture: 'cmmc',
				enclaveId: 'enclave-dod',
				isRegulated: true,
				memberPersonaIds: ['edgelord'],
			};
			const commercialEffort = makeEffort({ effortId: 'eff-comm', workspaceHash: 'ws-1' });
			const regulatedEffort = makeEffort({
				effortId: 'eff-reg',
				title: 'CUI//SP-CTI Secret Radar',
				workspaceHash: 'ws-reg',
				teamId: 'team-cmmc',
				enclaveId: 'enclave-dod',
			});

			const validCommercialStats = Array.from({ length: 5 }, (_, i) =>
				makeStat({
					statId: i + 1,
					effortId: 'eff-comm',
					personaId: 'neckbeard',
					sliceId: `comm-${i}`,
					effectiveVerifiedValueVv: 10,
					costUsd: 1.0,
				})
			);
			const poisonedStats = [
				makeStat({ statId: 500, effortId: 'eff-comm', costUsd: Number.NaN }),
				makeStat({ statId: 501, effortId: 'eff-comm', tokensInput: Number.POSITIVE_INFINITY }),
				makeStat({ statId: 502, effortId: 'eff-comm', effectiveVerifiedValueVv: -5 }),
				// Year-9999 future poison timestamp
				makeStat({ statId: 503, effortId: 'eff-comm', createdAtMs: 253_402_300_799_000 }),
			];
			const regulatedStats = Array.from({ length: 6 }, (_, i) =>
				makeStat({
					statId: 600 + i,
					effortId: 'eff-reg',
					personaId: 'edgelord',
					sliceId: `reg-${i}`,
					effectiveVerifiedValueVv: 50,
					costUsd: 1.0,
				})
			);

			const commercialReport = computeEfficiencyQuadrant({
				ledger: makeLedger(
					[...validCommercialStats, ...poisonedStats, ...regulatedStats],
					[commercialEffort, regulatedEffort],
					[regulatedTeam]
				),
				allWorkspaces: true,
				nowMs: NOW_MS,
			});

			expect(commercialReport.scope.poisonedRowsRejectedCount).toBe(4);
			expect(commercialReport.scope.regulatedRowsWithheldCount).toBeGreaterThanOrEqual(1);
			expect(commercialReport.scope.enclaveIsolationNotice).toContain(
				'regulated enclaves excluded'
			);
			expect(commercialReport.points.map((p) => p.personaId)).toEqual(['neckbeard']);
			expect(JSON.stringify(commercialReport)).not.toContain('CUI//');

			// Explicit DLP check for CUI//, PHI:, and ITAR markings
			const scrubbed = redactCrewText(
				'Notes: CUI//SP-CTI/NOFORN detail; PHI: patient-12345; ITAR: USML-Cat-XI'
			);
			expect(scrubbed.redacted).toBe(true);
			expect(scrubbed.text).not.toContain('CUI//');
			expect(scrubbed.text).not.toContain('PHI:');
			expect(scrubbed.text).not.toContain('ITAR');
		});

		it('fails closed on current workspace without workspaceHash, blocks withheld regulated workspaces across Quadrant/Chemistry/Tier C bench, scopes signed VV per slice, isolates multi-board costs & defects, and never infers writers from verifier-only rows', () => {
			// 1. Current workspace scope without workspaceHash fails closed
			const stats = Array.from({ length: 5 }, (_, i) =>
				makeStat({
					statId: i + 1,
					personaId: 'neckbeard',
					sliceId: `s-${i}`,
					effectiveVerifiedValueVv: 10,
					costUsd: 1.0,
				})
			);
			const emptyCurrentQuad = computeEfficiencyQuadrant({
				ledger: makeLedger(stats),
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'repo',
						waveTelemetry: [makeWaveEvent({ sliceId: 'w-1' })],
					},
				],
				workspaceScope: 'current',
				workspaceHash: null,
				nowMs: NOW_MS,
			});
			expect(emptyCurrentQuad.points).toHaveLength(0);
			expect(emptyCurrentQuad.lowSampleBench).toHaveLength(0);

			const emptyCurrentChem = computeChemistryMatrix({
				ledger: makeLedger(stats),
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'repo',
						waveTelemetry: [makeWaveEvent({ sliceId: 'w-1' })],
					},
				],
				workspaceScope: 'current',
				workspaceHash: null,
				nowMs: NOW_MS,
			});
			expect(emptyCurrentChem.cells).toHaveLength(0);

			// 2. Known withheld regulated workspace is excluded from commercial Quadrant, Chemistry, and Tier C bench
			//    even when workspace DTO omits enclaveId/compliancePosture!
			const ledgerWithWithheld: CrewLedgerSnapshot = {
				...makeLedger([], []),
				withheldRegulatedWorkspaceHashes: ['ws-reg-hidden'],
			};
			const regFilteredQuad = computeEfficiencyQuadrant({
				ledger: ledgerWithWithheld,
				workspaces: [
					{
						workspaceHash: 'ws-reg-hidden',
						workspaceLabel: 'hidden-repo',
						waveTelemetry: Array.from({ length: 5 }, (_, i) =>
							makeWaveEvent({ sliceId: `reg-${i}`, personaId: 'edgelord' })
						),
					},
				],
				maestroStats: {
					status: 'ok',
					attributedTurns: [
						{
							maestroTurnKey: 't-reg',
							queryEventId: 'q-reg',
							sessionId: 's-reg',
							tabId: 'tab-1',
							workspaceHash: 'ws-reg-hidden',
							workspaceLabel: 'hidden-repo',
							agentType: 'claude',
							source: 'user',
							personaId: 'cipherpunk',
							attributionId: 'a-reg',
							attributionSource: 'slash_command',
							sourceTier: 'C',
							vvLabel: 'Unverified / Pending Gate',
							verifiedValueVv: 0,
							gatePassed: false,
							acceptedBy: null,
							startTimeMs: NOW_MS - 1_000,
							durationMs: 500,
							tokensInput: 1_000,
							tokensOutput: 200,
							tokensCacheRead: 0,
							tokensCacheWrite: 0,
							costUsd: 0.1,
							isPriced: true,
						},
					],
					unattributed: {
						bucket: 'unattributed_direct_harness',
						turnsCount: 0,
						pricedTurnsCount: 0,
						tokensInput: 0,
						tokensOutput: 0,
						tokensCacheRead: 0,
						tokensCacheWrite: 0,
						totalTokens: 0,
						totalCostUsd: 0,
					},
					excludedAutoRunTasksCount: 0,
					uncoveredAutoRunTasksCount: 0,
					conservation: {
						totalQueryEventsRead: 1,
						attributedTurnsCount: 1,
						unattributedTurnsCount: 0,
						totalTokens: 1_200,
						attributedTokens: 1_200,
						unattributedTokens: 0,
						totalCostUsd: 0.1,
						attributedCostUsd: 0.1,
						unattributedCostUsd: 0,
					},
				},
				allWorkspaces: true,
				nowMs: NOW_MS,
			});
			expect(regFilteredQuad.points).toHaveLength(0);
			expect(regFilteredQuad.lowSampleBench).toHaveLength(0);

			// 3. Signed board VV award applies ONLY to the verified slice, never copied to a failed slice on same board
			const boardVvQuad = computeEfficiencyQuadrant({
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'repo',
						boards: [
							{
								slug: 'board-vv',
								boardPath: 'board.md',
								planPath: null,
								plan: null,
								roster: [],
								briefs: {},
								posts: [
									{
										postNumber: 2,
										from: 'rainmaker',
										to: 'neckbeard',
										body: 'PASS slice=slice-pass vv=5 signed_by=rainmaker',
										wireTags: [],
										verdict: 'pass',
										explicitVvAward: { vv: 5, acceptedBy: 'rainmaker' },
										rawHtmlStrippedCount: 0,
										externalImagesBlockedCount: 0,
									},
								],
								reviewRoundsByWorker: {},
								pushbacks: [],
								auditGates: {
									disjointOwnership: 'pass',
									verified1to4: 'pass',
									idempotentBoard: 'pass',
								},
								updatedAtMs: NOW_MS - 1_000,
								truncatedToLiveTail: false,
								warnings: [],
							},
						],
						waveTelemetry: [
							makeWaveEvent({
								flashmobSlug: 'board-vv',
								sliceId: 'slice-pass',
								personaId: 'neckbeard',
								checkerVerdict: 'pass',
								estimatedCostUsd: 1.0,
							}),
							makeWaveEvent({
								flashmobSlug: 'board-vv',
								sliceId: 'slice-fail',
								personaId: 'neckbeard',
								checkerVerdict: 'reject',
								estimatedCostUsd: 2.0,
							}),
						],
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			const nbBench = boardVvQuad.lowSampleBench.find((b) => b.personaId === 'neckbeard');
			expect(nbBench).toBeDefined();
			expect(nbBench?.nEvaluated).toBe(2);
			expect(nbBench?.scoredVvEligibleSlices).toBe(1);
			expect(nbBench?.totalAuditedVv).toBe(5);

			// 4. Two boards reusing `s1` do NOT share one ledger cost override; verifier-only rows never become writers;
			//    board-b reject on `s1` does NOT trigger Rubber-Stamp Alert on board-a!
			const verifierOnlyStats = Array.from({ length: 5 }, (_, i) => [
				makeStat({
					statId: 900 + i * 2,
					effortId: 'eff-verify-only',
					personaId: 'edgelord',
					sliceId: `vo-${i}`,
					slicesVerified: 1,
					effectiveVerifiedValueVv: 0,
					rawVerifiedValueVv: 0,
					acceptedBy: null,
				}),
				makeStat({
					statId: 901 + i * 2,
					effortId: 'eff-verify-only',
					personaId: 'propellerhead',
					sliceId: `vo-${i}`,
					slicesVerified: 1,
					effectiveVerifiedValueVv: 0,
					rawVerifiedValueVv: 0,
					acceptedBy: null,
				}),
			]).flat();

			const multiBoardWaves: CrewWaveTelemetryEvent[] = [
				...Array.from({ length: 15 }, (_, i) =>
					makeWaveEvent({
						flashmobSlug: 'board-a',
						sliceId: i === 0 ? 's1' : `a-${i}`,
						personaId: 'neckbeard',
						checkerHandle: 'hipster',
						checkerVerdict: 'pass',
						estimatedCostUsd: 1.0,
						recordedAtMs: NOW_MS - 20_000,
					})
				),
				// Unrelated board-b rejects its own `s1` later -> MUST NOT taint board-a's Rubber-Stamp status!
				makeWaveEvent({
					flashmobSlug: 'board-b',
					sliceId: 's1',
					personaId: 'neckbeard',
					checkerHandle: 'edgelord',
					checkerVerdict: 'reject',
					estimatedCostUsd: 3.0,
					recordedAtMs: NOW_MS - 5_000,
				}),
			];

			const chem = computeChemistryMatrix({
				ledger: makeLedger(
					[
						...verifierOnlyStats,
						makeStat({
							statId: 999,
							effortId: 'eff-1',
							personaId: 'neckbeard',
							sliceId: 's1',
							costUsd: 9.0,
						}),
					],
					[makeEffort({ effortId: 'eff-1' }), makeEffort({ effortId: 'eff-verify-only' })]
				),
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'repo',
						waveTelemetry: multiBoardWaves,
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});

			// Verifier-only rows produced ZERO directed pairs between edgelord and propellerhead
			expect(
				chem.cells.find(
					(c) =>
						(c.writerPersonaId === 'edgelord' && c.verifierPersonaId === 'propellerhead') ||
						(c.writerPersonaId === 'propellerhead' && c.verifierPersonaId === 'edgelord')
				)
			).toBeUndefined();

			// board-a (neckbeard -> hipster) keeps its own Tier B cost ($1.00/slice, NOT $9.00 override from unrelated eff-1)
			// and is NOT falsely flagged as confirmed_rubber_stamp by board-b's reject on `s1`!
			const boardACell = chem.cells.find(
				(c) => c.writerPersonaId === 'neckbeard' && c.verifierPersonaId === 'hipster'
			);
			expect(boardACell).toBeDefined();
			expect(boardACell?.combinedCostPerAcceptedSliceUsd).toBe(1.0);
			expect(boardACell?.rubberStampStatus).toBe('low_friction_check_rigor');
			expect(boardACell?.downstreamDefectCanonicalIds).toEqual([]);
		});

		it('enforces workspace-scoped defect dedup, Tier C workspace enclave checks, board-scoped ledger matching, and identified Tier B checkers', () => {
			// 1. L1348: Same board slug + post number across two workspaces MUST NOT drop the second workspace's defect
			const makeSharedBoard = (slug: string, postNumber: number): ParsedFlashMobBoard => ({
				slug,
				boardPath: `/tmp/${slug}/board.md`,
				goal: 'Verify auth',
				briefs: {
					'neckbeard-1': {
						handle: 'neckbeard-1',
						personaName: 'neckbeard',
						role: 'worker',
						summary: 'Implement slice',
						rawBody: 'Implement slice',
					},
					'hipster-1': {
						handle: 'hipster-1',
						personaName: 'hipster',
						role: 'verify',
						summary: 'Verify slice',
						rawBody: 'Verify slice',
					},
					'edgelord-1': {
						handle: 'edgelord-1',
						personaName: 'edgelord',
						role: 'audit',
						summary: 'Audit slice',
						rawBody: 'Audit slice',
					},
				},
				posts: [
					{
						postNumber,
						from: 'edgelord-1',
						to: 'coordinator',
						timestampMs: NOW_MS - 1_000,
						body: '[CREW-PUSHBACK] hard-block slice:s1 regression detected',
						wireTags: ['[CREW-PUSHBACK]'],
						verdict: 'reject',
						explicitVvAward: null,
					},
				],
				warnings: [],
				mtimeMs: NOW_MS - 1_000,
			});

			const ws1Waves = Array.from({ length: 10 }, (_, i) =>
				makeWaveEvent({
					flashmobSlug: 'shared-slug',
					sliceId: i === 0 ? 's1' : `ws1-${i}`,
					personaId: 'neckbeard',
					checkerHandle: 'hipster',
					checkerVerdict: 'pass',
					recordedAtMs: NOW_MS - 20_000,
				})
			);
			const ws2Waves = Array.from({ length: 10 }, (_, i) =>
				makeWaveEvent({
					flashmobSlug: 'shared-slug',
					sliceId: i === 0 ? 's1' : `ws2-${i}`,
					personaId: 'neckbeard',
					checkerHandle: 'hipster',
					checkerVerdict: 'pass',
					recordedAtMs: NOW_MS - 20_000,
				})
			);

			const dualWsChem = computeChemistryMatrix({
				workspaces: [
					{
						workspaceHash: 'ws-one',
						workspaceLabel: 'RepoOne',
						boards: [makeSharedBoard('shared-slug', 3)],
						waveTelemetry: ws1Waves,
					},
					{
						workspaceHash: 'ws-two',
						workspaceLabel: 'RepoTwo',
						boards: [makeSharedBoard('shared-slug', 3)],
						waveTelemetry: ws2Waves,
					},
				],
				workspaceScope: 'all',
				nowMs: NOW_MS,
			});
			const pairCell = dualWsChem.cells.find(
				(c) => c.writerPersonaId === 'neckbeard' && c.verifierPersonaId === 'hipster'
			);
			expect(pairCell?.downstreamDefectCanonicalIds).toHaveLength(2);
			expect(pairCell?.downstreamDefectCanonicalIds).toEqual(
				expect.arrayContaining([
					'flashmob:ws-one:shared-slug#post-3',
					'flashmob:ws-two:shared-slug#post-3',
				])
			);

			// 2. L852: Tier C turns from an explicitly classified regulated workspace MUST be withheld from commercial lowSampleBench
			const quadWithExplicitRegWs = computeEfficiencyQuadrant({
				workspaces: [
					{
						workspaceHash: 'ws-cmmc-only',
						workspaceLabel: 'DefenseRepo',
						enclaveId: 'enclave-cmmc',
						compliancePosture: 'cmmc',
					},
				],
				maestroStats: {
					status: 'ok',
					attributedTurns: [
						{
							maestroTurnKey: 't-explicit-reg',
							queryEventId: 'q-explicit-reg',
							sessionId: 's-explicit-reg',
							tabId: 'tab-1',
							workspaceHash: 'ws-cmmc-only',
							workspaceLabel: 'DefenseRepo',
							agentType: 'claude',
							source: 'user',
							personaId: 'cipherpunk',
							attributionId: 'a-explicit-reg',
							attributionSource: 'slash_command',
							sourceTier: 'C',
							vvLabel: 'Unverified / Pending Gate',
							verifiedValueVv: 0,
							gatePassed: false,
							acceptedBy: null,
							startTimeMs: NOW_MS - 1_000,
							durationMs: 500,
							tokensInput: 1_000,
							tokensOutput: 200,
							tokensCacheRead: 0,
							tokensCacheWrite: 0,
							costUsd: 0.1,
							isPriced: true,
						},
					],
					unattributed: {
						bucket: 'unattributed_direct_harness',
						turnsCount: 0,
						pricedTurnsCount: 0,
						tokensInput: 0,
						tokensOutput: 0,
						tokensCacheRead: 0,
						tokensCacheWrite: 0,
						totalTokens: 0,
						totalCostUsd: 0,
					},
					excludedAutoRunTasksCount: 0,
					uncoveredAutoRunTasksCount: 0,
				},
				workspaceScope: 'all',
				nowMs: NOW_MS,
			});
			expect(
				quadWithExplicitRegWs.lowSampleBench.find((b) => b.personaId === 'cipherpunk')
			).toBeUndefined();
			expect(quadWithExplicitRegWs.scope.regulatedRowsWithheldCount).toBeGreaterThanOrEqual(1);

			// 3. L769-771 & L1604: Ledger effort `flashmob:board-a` MUST NOT match/suppress or override cost on `board-b`
			const boardBBoard: ParsedFlashMobBoard = {
				slug: 'board-b',
				boardPath: '/tmp/board-b/board.md',
				goal: 'Board B',
				briefs: {
					'neckbeard-1': {
						handle: 'neckbeard-1',
						personaName: 'neckbeard',
						role: 'worker',
						summary: 'Work',
						rawBody: 'Work',
					},
				},
				posts: [
					{
						postNumber: 2,
						from: 'edgelord',
						to: 'neckbeard-1',
						timestampMs: NOW_MS - 1_000,
						body: 'Approved slice:s1 [CREW-SYNC vv=12]',
						wireTags: ['[CREW-SYNC]'],
						verdict: 'approve',
						explicitVvAward: { vv: 12, rawTag: '[CREW-SYNC vv=12]' },
					},
				],
				warnings: [],
				mtimeMs: NOW_MS - 1_000,
			};
			const crossBoardLedger = makeLedger(
				[
					makeStat({
						statId: 101,
						effortId: 'flashmob:board-a',
						personaId: 'neckbeard',
						sliceId: 's1',
						costUsd: 9.0,
						effectiveVerifiedValueVv: 5,
					}),
				],
				[makeEffort({ effortId: 'flashmob:board-a', workspaceHash: 'ws-1' })]
			);
			const crossBoardQuad = computeEfficiencyQuadrant({
				ledger: crossBoardLedger,
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'Repo',
						boards: [boardBBoard],
						waveTelemetry: [
							makeWaveEvent({
								flashmobSlug: 'board-b',
								sliceId: 's1',
								personaId: 'neckbeard',
								checkerHandle: 'edgelord',
								checkerVerdict: 'pass',
								estimatedCostUsd: 1.5,
							}),
						],
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			// Both flashmob:board-a (5 VV) AND board-b (12 VV) must be preserved (2 evaluated slices, not suppressed!)
			const nbBench = crossBoardQuad.lowSampleBench.find((b) => b.personaId === 'neckbeard');
			expect(nbBench?.nEvaluated).toBe(2);

			const crossBoardChem = computeChemistryMatrix({
				ledger: crossBoardLedger,
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'Repo',
						waveTelemetry: [
							makeWaveEvent({
								flashmobSlug: 'board-b',
								sliceId: 's1',
								personaId: 'neckbeard',
								checkerHandle: 'edgelord',
								checkerVerdict: 'pass',
								estimatedCostUsd: 1.5,
							}),
						],
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			const nbEdCell = crossBoardChem.cells.find(
				(c) => c.writerPersonaId === 'neckbeard' && c.verifierPersonaId === 'edgelord'
			);
			// Must keep board-b's $1.50 cost, NOT $9.00 from flashmob:board-a
			expect(nbEdCell?.combinedCostPerAcceptedSliceUsd).toBe(1.5);

			// 4. L812: Tier B pass WITHOUT an identified checkerHandle MUST NOT score as a clean verified pass
			const unidentifiedCheckerQuad = computeEfficiencyQuadrant({
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'Repo',
						boards: [boardBBoard],
						waveTelemetry: Array.from({ length: 5 }, (_, i) =>
							makeWaveEvent({
								flashmobSlug: 'board-b',
								sliceId: i === 0 ? 's1' : `u-${i}`,
								personaId: 'neckbeard',
								checkerHandle: null,
								checkerVerdict: 'pass',
								retryCount: 0,
								estimatedCostUsd: 1.0,
							})
						),
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			// None of the 5 slices had an identified checker, so neckbeard must NOT qualify for the plotted quadrant
			expect(unidentifiedCheckerQuad.points).toHaveLength(0);
			const nbUnidentified = unidentifiedCheckerQuad.lowSampleBench.find(
				(b) => b.personaId === 'neckbeard'
			);
			expect(nbUnidentified?.nEvaluated).toBe(5);
			expect(nbUnidentified?.benchReason).toBe('unscored_vv_only');

			// 5. Board with disjointOwnership === 'fail' MUST NOT earn audited VV even with clean distinct checker
			const failedGateBoard = {
				slug: 'failed-gate-board',
				hasValidHeader: true,
				roster: [],
				briefs: {},
				posts: Array.from({ length: 5 }, (_, i) => ({
					postNumber: i + 2,
					from: 'edgelord-verifier',
					to: 'neckbeard',
					body: `APPROVED slice=fg-${i} vv=6.0 accepted_by=rainmaker`,
					wireTags: [],
					verdict: 'pass' as const,
					explicitVvAward: { vv: 6.0, acceptedBy: 'rainmaker' as const },
					rawHtmlStrippedCount: 0,
					externalImagesBlockedCount: 0,
				})),
				reviewRoundsByWorker: {},
				sliceVerdicts: {},
				postsOmittedCount: 0,
				auditGates: {
					disjointOwnership: 'fail' as const,
					verified1to4: 'pass' as const,
					idempotentBoard: 'pass' as const,
				},
				truncated: false,
				liveTailOnly: false,
				boardParseWarning: null,
				rawHtmlStrippedCount: 0,
				externalImagesBlockedCount: 0,
				plan: null,
			};
			const failedGateQuad = computeEfficiencyQuadrant({
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'Repo',
						boards: [failedGateBoard],
						waveTelemetry: Array.from({ length: 5 }, (_, i) =>
							makeWaveEvent({
								flashmobSlug: 'failed-gate-board',
								sliceId: `fg-${i}`,
								personaId: 'neckbeard',
								checkerHandle: 'edgelord',
								checkerVerdict: 'pass',
								retryCount: 0,
								estimatedCostUsd: 1.0,
							})
						),
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(failedGateQuad.points).toHaveLength(0);
			const nbFailedGate = failedGateQuad.lowSampleBench.find((b) => b.personaId === 'neckbeard');
			expect(nbFailedGate?.nEvaluated).toBe(5);
			expect(nbFailedGate?.benchReason).toBe('unscored_vv_only');

			// 6. Undated failed legacy release (createdAtMs === 0) MUST NOT trigger confirmed_rubber_stamp
			const undatedReleaseLedger: CrewLedgerSnapshot = {
				...makeLedger([], [makeEffort({ effortId: 'eff-legacy', workspaceHash: 'ws-1' })], []),
				effortReleases: [
					{
						releaseId: 'rel-undated-0',
						effortId: 'eff-legacy',
						version: 'v0.1.0',
						verdict: 'failed',
						notes: 'Post-ship bug on slice=clean15-3',
						createdAtMs: 0,
					},
				],
			};
			const undatedChem = computeChemistryMatrix({
				ledger: undatedReleaseLedger,
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'Repo',
						waveTelemetry: Array.from({ length: 15 }, (_, i) =>
							makeWaveEvent({
								flashmobSlug: 'clean-board',
								sliceId: `clean15-${i}`,
								personaId: 'neckbeard',
								checkerHandle: 'edgelord',
								checkerVerdict: 'pass',
								recordedAtMs: NOW_MS - 10_000,
							})
						),
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			const cleanCell = undatedChem.cells.find(
				(c) => c.writerPersonaId === 'neckbeard' && c.verifierPersonaId === 'edgelord'
			);
			expect(cleanCell?.rubberStampStatus).toBe('low_friction_check_rigor');
			expect(cleanCell?.downstreamDefectCanonicalIds).toEqual([]);
		});
	});

	describe('Evidence-Grounded Trophy Case Evaluator (trophy-evaluator.ts)', () => {
		const makeTrophyStat = (overrides: Partial<CrewLedgerPersonaStatRow> = {}) =>
			makeLedgerStat(
				{
					personaId: 'edgelord',
					tokensInput: 10_000,
					tokensOutput: 5_000,
					tokensCacheRead: 90_000,
					costUsd: 1.25,
					cacheSavingsUsd: 1.5,
					...overrides,
				},
				NOW_MS
			);

		it('evaluates the 5 canonical receipt-backed trophies and caps proofIds <= 25', () => {
			const stats = Array.from({ length: 30 }, (_, i) =>
				makeTrophyStat({
					statId: i + 1,
					sliceId: `clean-${i + 1}`,
					costUsd: 1.5,
					vectorsBlocked: 1,
					bloatCutUsd: 500,
					effectiveVerifiedValueVv: i === 17 ? 25 : 8,
					rawVerifiedValueVv: i === 17 ? 25 : 8,
					createdAtMs: NOW_MS - (30 - i) * 1_000,
				})
			);
			const tc = evaluatePersonaTrophyCase({
				personaId: 'edgelord',
				ledger: makeLedger(stats),
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});

			expect(tc.totalCount).toBe(5);
			expect(tc.trophies.map((t) => t.trophyId)).toEqual([...CREW_CANONICAL_TROPHY_IDS]);
			expect(tc.unlockedCount).toBe(5);
			for (const trophy of tc.trophies) {
				expect(trophy.unlocked).toBe(true);
				expect(trophy.proofIds.length).toBeLessThanOrEqual(TROPHY_MAX_PROOF_IDS);
				expect(trophy.proofHash).not.toBeNull();
			}
			expect(tc.trophies.find((t) => t.trophyId === 'clean_sweep_streak')?.currentValue).toBe(30);
			expect(tc.trophies.find((t) => t.trophyId === 'clean_sweep_streak')?.proofIds).toHaveLength(
				25
			);
			expect(tc.trophies.find((t) => t.trophyId === 'cache_whisperer')?.currentValue).toBe(90);
			expect(tc.trophies.find((t) => t.trophyId === 'shield_wall')?.currentValue).toBe(30);
			expect(tc.trophies.find((t) => t.trophyId === 'bloat_slayer')?.currentValue).toBe(15_000);
			expect(
				tc.trophies.find((t) => t.trophyId === 'personal_best_yield')?.winningCanonicalId
			).toBe('ledger:stat:18');
		});

		it('breaks streaks on retry churn, excludes Go Fast runs, and blocks cache/yield anti-gaming & regulated enclaves', () => {
			// Streak break + Go Fast exclusion
			const streakStats: CrewLedgerPersonaStatRow[] = [
				...Array.from({ length: 6 }, (_, i) =>
					makeTrophyStat({
						statId: i + 1,
						sliceId: `s-${i + 1}`,
						createdAtMs: NOW_MS - 30_000 + i * 1000,
					})
				),
				makeTrophyStat({
					statId: 7,
					sliceId: 's-churn',
					isRetryChurn: true,
					gatePassed: false,
					acceptedBy: null,
					effectiveVerifiedValueVv: 0,
					createdAtMs: NOW_MS - 23_000,
				}),
				...Array.from({ length: 6 }, (_, i) =>
					makeTrophyStat({
						statId: 8 + i,
						sliceId: `s2-${i + 1}`,
						createdAtMs: NOW_MS - 20_000 + i * 1000,
					})
				),
				...Array.from({ length: 12 }, (_, i) =>
					makeTrophyStat({
						statId: 100 + i,
						sliceId: `fast-${i + 1}`,
						workflowMode: 'fast',
						vectorsBlocked: 5,
						bloatCutUsd: 5_000,
						effectiveVerifiedValueVv: 50,
						createdAtMs: NOW_MS - 5_000 + i * 100,
					})
				),
			];
			const tcStreak = evaluatePersonaTrophyCase({
				personaId: 'edgelord',
				ledger: makeLedger(streakStats),
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(tcStreak.trophies.find((t) => t.trophyId === 'clean_sweep_streak')?.unlocked).toBe(
				false
			);
			expect(tcStreak.trophies.find((t) => t.trophyId === 'clean_sweep_streak')?.currentValue).toBe(
				6
			);
			expect(tcStreak.trophies.find((t) => t.trophyId === 'shield_wall')?.unlocked).toBe(false);
			expect(tcStreak.trophies.find((t) => t.trophyId === 'bloat_slayer')?.unlocked).toBe(false);

			// Zero-cost, unaccepted, and self-certified runs excluded from cache_whisperer
			const selfCertified = Array.from({ length: 25 }, (_, i) =>
				makeTrophyStat({
					statId: 200 + i,
					sliceId: `self-${i}`,
					costUsd: 2.0,
					cacheSavingsUsd: 5.0,
				})
			);
			const tcCache = evaluatePersonaTrophyCase({
				personaId: 'edgelord',
				ledger: makeLedger([
					...Array.from({ length: 25 }, (_, i) =>
						makeTrophyStat({
							statId: i + 1,
							sliceId: `zero-${i}`,
							costUsd: 0,
							cacheSavingsUsd: 5.0,
						})
					),
					...Array.from({ length: 25 }, (_, i) =>
						makeTrophyStat({
							statId: 100 + i,
							sliceId: `unacc-${i}`,
							acceptedBy: null,
							costUsd: 2.0,
						})
					),
					...selfCertified,
				]),
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'maestro-app',
						waveTelemetry: selfCertified.map((s) =>
							makeWaveEvent({
								recordedAtMs: s.createdAtMs,
								flashmobSlug: 'fm-self',
								sliceId: s.sliceId!,
								personaId: 'edgelord',
								checkerHandle: 'edgelord',
								tokensInput: 10_000,
								tokensOutput: 5_000,
								tokensCacheRead: 90_000,
								estimatedCostUsd: 2.0,
							})
						),
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(
				tcCache.trophies.find((t) => t.trophyId === 'cache_whisperer')?.totalQualifyingReceipts
			).toBe(0);

			// Micro-slices (< 5 VV), tiny-token spikes (< 1000), poisoned rows, and regulated enclaves
			const regTeam: CrewLedgerTeamRow = {
				teamId: 'team-hipaa',
				displayName: 'Clinical PHI',
				compliancePosture: 'hipaa',
				enclaveId: 'enclave-phi',
				isRegulated: true,
				memberPersonaIds: ['edgelord'],
			};
			const tcGuard = evaluatePersonaTrophyCase({
				personaId: 'edgelord',
				ledger: makeLedger(
					[
						makeTrophyStat({
							statId: 1,
							effectiveVerifiedValueVv: 4.9,
							tokensInput: 2_000,
							tokensOutput: 500,
						}),
						makeTrophyStat({
							statId: 2,
							effectiveVerifiedValueVv: 50,
							tokensInput: 100,
							tokensOutput: 50,
						}),
						makeTrophyStat({ statId: 3, effectiveVerifiedValueVv: Number.POSITIVE_INFINITY }),
						makeTrophyStat({
							statId: 4,
							effectiveVerifiedValueVv: 50,
							createdAtMs: 253_402_300_799_000,
						}),
						makeTrophyStat({
							statId: 5,
							effortId: 'eff-phi',
							effectiveVerifiedValueVv: 80,
							vectorsBlocked: 20,
						}),
					],
					[
						makeEffort(),
						makeEffort({
							effortId: 'eff-phi',
							workspaceHash: 'ws-phi',
							teamId: 'team-hipaa',
							enclaveId: 'enclave-phi',
						}),
					],
					[regTeam]
				),
				allWorkspaces: true,
				nowMs: NOW_MS,
			});
			expect(tcGuard.scope.poisonedRowsRejectedCount).toBe(2);
			expect(tcGuard.scope.regulatedRowsWithheldCount).toBeGreaterThanOrEqual(1);
			expect(tcGuard.unlockedCount).toBe(0);
		});
	});
});
