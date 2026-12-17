/**
 * Phase 7B Tests (`CP-08-02`): Electron-Free Analytics Engine (`analytics-engine.ts`)
 * covering Cost-to-VV Efficiency Quadrant, Writer x Verifier Chemistry Matrix,
 * retry/Cartesian non-double-count, rubber-stamp distinction, caps, poison filter,
 * enclave compartment wall, and `CUI//` / `PHI:` / `ITAR` DLP scrubbing.
 */

import { describe, expect, it } from 'vitest';
import {
	computeChemistryMatrix,
	computeEfficiencyQuadrant,
} from '../../../main/crew/analytics-engine';
import type {
	CrewLedgerEffortRow,
	CrewLedgerPersonaStatRow,
	CrewLedgerSnapshot,
	CrewLedgerTeamRow,
} from '../../../main/crew/crew-ledger-types';
import { redactCrewText } from '../../../main/crew/dlp-redactor';
import type { ParsedFlashMobBoard } from '../../../main/crew/ingestors/board-parser';
import type { CrewWaveTelemetryEvent } from '../../../main/crew/ingestors/wave-telemetry-reader';
import { evaluatePersonaTrophyCase } from '../../../main/crew/trophy-evaluator';
import {
	CHEMISTRY_MAX_CELLS,
	CHEMISTRY_MAX_PERSONAS,
	CHEMISTRY_UI_DEFAULT_CAP,
	CREW_CANONICAL_TROPHY_IDS,
	QUADRANT_MAX_POINTS,
	TROPHY_MAX_PROOF_IDS,
} from '../../../shared/crew/constants';
import {
	makeAttributedTurn,
	makeEmptyMaestroStats,
	makeLedgerEffort,
	makeLedgerSnapshot,
	makeLedgerStat,
	makeLedgerTeam,
	makeLocalPersonaRun,
	makeWaveEvent as makeSharedWaveEvent,
} from '../../helpers/crewFixtures';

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

const makeWaveEvent = (overrides: Partial<CrewWaveTelemetryEvent> = {}) =>
	makeSharedWaveEvent(overrides, NOW_MS);

describe('analytics-engine.ts (CP-08-02)', () => {
	describe('Cost-to-VV Efficiency Quadrant', () => {
		it('scopes X denominator strictly to scoredVvEligibleSlices (unscored Tier B/C spend never drags down VV/$)', () => {
			const tierAStats = Array.from({ length: 5 }, (_, i) =>
				makeStat({
					statId: i + 1,
					sliceId: `scored-${i + 1}`,
					effectiveVerifiedValueVv: 10,
					rawVerifiedValueVv: 10,
					costUsd: 1.0,
				})
			);
			const unscoredWaves = Array.from({ length: 5 }, (_, i) =>
				makeWaveEvent({
					sliceId: `unscored-tierb-${i + 1}`,
					estimatedCostUsd: 20.0,
					tokensInput: 500_000,
					tokensOutput: 100_000,
				})
			);

			const report = computeEfficiencyQuadrant({
				ledger: makeLedger(tierAStats),
				workspaces: [
					{ workspaceHash: 'ws-1', workspaceLabel: 'maestro-repo', waveTelemetry: unscoredWaves },
				],
				maestroStats: makeEmptyMaestroStats({
					attributedTurns: [
						makeAttributedTurn({
							maestroTurnKey: 'turn-1',
							queryEventId: 'q1',
							sessionId: 's1',
							workspaceLabel: 'maestro-repo',
							startTimeMs: NOW_MS - 2_000,
							durationMs: 1000,
							tokensInput: 900_000,
							tokensOutput: 100_000,
							tokensCacheRead: 0,
							tokensCacheWrite: 0,
							costUsd: 50,
						}),
						makeAttributedTurn({
							maestroTurnKey: 'turn-2',
							queryEventId: 'q2',
							sessionId: 's1',
							workspaceLabel: 'maestro-repo',
							personaId: 'storyteller',
							attributionId: 'a2',
							startTimeMs: NOW_MS - 1_500,
							durationMs: 1000,
							tokensInput: 50_000,
							tokensOutput: 10_000,
							tokensCacheRead: 0,
							tokensCacheWrite: 0,
							costUsd: 2,
						}),
					],
				}),
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});

			expect(report.xAxisMode).toBe('vv_per_dollar');
			expect(report.points).toHaveLength(1);
			expect(report.points[0]).toMatchObject({
				personaId: 'neckbeard',
				scoredVvEligibleSlices: 5,
				nEvaluated: 10,
				scoredCostUsd: 5,
				vvPerDollar: 10,
				xValue: 10,
			});
			expect(report.lowSampleBench.find((b) => b.personaId === 'storyteller')?.benchReason).toBe(
				'tier_c_unverified_only'
			);
		});

		it('falls back to VV / 1M billable tokens when pricedTurnCoveragePct < 80% and excludes cache reads', () => {
			const stats = Array.from({ length: 5 }, (_, i) =>
				makeStat({
					statId: i + 1,
					personaId: 'hipster',
					sliceId: `h-${i + 1}`,
					costUsd: i < 2 ? 1.0 : null,
					tokensInput: 150_000,
					tokensOutput: 50_000,
					tokensCacheRead: 9_000_000,
				})
			);
			const report = computeEfficiencyQuadrant({
				ledger: makeLedger(stats),
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(report).toMatchObject({
				xAxisMode: 'vv_per_1m_billable_tokens',
				xAxisFallbackReason: 'priced_turn_coverage_below_80pct',
			});
			expect(report.points[0]).toMatchObject({
				scoredBillableTokens: 1_000_000,
				xValue: 50,
				vvPer1mBillableTokens: 50,
			});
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

			const report = computeEfficiencyQuadrant({
				ledger: makeLedger([
					...mkGroup('ace', 6, 20, 1.0, 6),
					...mkGroup('lifter', 6, 4, 2.0, 6),
					...mkGroup('bargain', 6, 30, 0.5, 3),
					...mkGroup('burner', 6, 1, 5.0, 2),
					...mkGroup('rookie', 4, 10, 1.0, 4),
				]),
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(report.thresholdMode).toBe('bounded_fleet_median');
			expect(report.points).toHaveLength(4);
			expect(report.lowSampleBench.map((b) => b.personaId)).toEqual(['rookie']);
			expect(report.lowSampleBench[0].benchReason).toBe('insufficient_verified_runs');
			const byId = Object.fromEntries(report.points.map((p) => [p.personaId, p.archetype]));
			expect(byId).toEqual({
				ace: 'surgical_ace',
				lifter: 'heavy_lifter',
				bargain: 'volatile_bargain',
				burner: 'retry_burner',
			});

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
			let statId = 1;
			const stats = Array.from({ length: 215 }, (_, p) => {
				const personaId = `p${String(p).padStart(3, '0')}`;
				return Array.from({ length: 5 }, (_, s) =>
					makeStat({
						statId: statId++,
						personaId,
						sliceId: `${personaId}-s-${s}`,
						effectiveVerifiedValueVv: 10 + (p % 7),
					})
				);
			}).flat();
			const report = computeEfficiencyQuadrant({
				ledger: makeLedger(stats),
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(report.maxPointsCap).toBe(QUADRANT_MAX_POINTS);
			expect(report.points).toHaveLength(200);
			expect(report.overflowBucket?.omittedPersonaCount).toBe(15);
		});
	});

	describe('Team Chemistry & Friction Matrix', () => {
		it('pre-aggregates costs per unique slice before Tier A override (zero retry / Cartesian double-count)', () => {
			const waves = [
				makeWaveEvent({
					sliceId: 'auth-1',
					retryCount: 0,
					checkerVerdict: 'reject',
					estimatedCostUsd: 0.8,
					recordedAtMs: NOW_MS - 30_000,
				}),
				makeWaveEvent({
					sliceId: 'auth-1',
					retryCount: 1,
					checkerVerdict: 'reject',
					estimatedCostUsd: 0.9,
					recordedAtMs: NOW_MS - 20_000,
				}),
				makeWaveEvent({
					sliceId: 'auth-1',
					retryCount: 2,
					checkerVerdict: 'pass',
					estimatedCostUsd: 0.7,
					recordedAtMs: NOW_MS - 10_000,
				}),
				makeWaveEvent({
					sliceId: 'auth-1',
					personaId: 'edgelord',
					lane: 'verify',
					checkerHandle: null,
					estimatedCostUsd: 0.5,
					tokensInput: 2_000,
					tokensOutput: 500,
					recordedAtMs: NOW_MS - 9_000,
				}),
			];
			const report = computeChemistryMatrix({
				ledger: makeLedger([
					makeStat({
						statId: 101,
						sliceId: 'auth-1',
						costUsd: 2.0,
						tokensInput: 10_000,
						tokensOutput: 3_000,
					}),
				]),
				workspaces: [
					{ workspaceHash: 'ws-1', workspaceLabel: 'maestro-repo', waveTelemetry: waves },
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(report.cells).toHaveLength(1);
			expect(report.cells[0]).toMatchObject({
				sharedSlices: 1,
				acceptedSlices: 1,
				firstPassSlices: 0,
				rejectedSlices: 1,
				avgReviewRounds: 3,
				combinedCostPerAcceptedSliceUsd: 2.5,
				costCompleteness: 'writer_and_verifier',
			});
		});

		it('excludes self-checks, emits early_signal at n>=3 and ranked at n>=5, and enforces <=32 personas / <=496 cells', () => {
			const waves = [
				makeWaveEvent({
					sliceId: 'self-check-1',
					personaId: 'neckbeard',
					checkerHandle: 'neckbeard',
				}),
				...Array.from({ length: 3 }, (_, i) =>
					makeWaveEvent({ sliceId: `early-${i}`, personaId: 'alpha', checkerHandle: 'beta' })
				),
				...Array.from({ length: 5 }, (_, i) =>
					makeWaveEvent({ sliceId: `ranked-${i}`, personaId: 'gamma', checkerHandle: 'delta' })
				),
			];
			const smallReport = computeChemistryMatrix({
				workspaces: [{ workspaceHash: 'ws-1', workspaceLabel: 'repo', waveTelemetry: waves }],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(smallReport).toMatchObject({
				selfChecksExcludedCount: 1,
				uiDefaultCap: CHEMISTRY_UI_DEFAULT_CAP,
			});
			expect(
				smallReport.cells.find(
					(c) => c.writerPersonaId === 'alpha' && c.verifierPersonaId === 'beta'
				)
			).toMatchObject({
				sharedSlices: 3,
				meetsEarlySignal: true,
				meetsMinSample: false,
				sampleTier: 'early_signal',
			});
			expect(
				smallReport.cells.find(
					(c) => c.writerPersonaId === 'gamma' && c.verifierPersonaId === 'delta'
				)
			).toMatchObject({
				sharedSlices: 5,
				meetsEarlySignal: true,
				meetsMinSample: true,
				sampleTier: 'developing',
			});
			expect(smallReport.bestDuo?.writerPersonaId).toBe('gamma');

			const ids = Array.from({ length: 36 }, (_, i) => `dev${String(i).padStart(2, '0')}`);
			const largeWaves = ids.flatMap((w, i) =>
				ids
					.filter((_, j) => i !== j)
					.map((v, j) => makeWaveEvent({ sliceId: `s-${i}-${j}`, personaId: w, checkerHandle: v }))
			);
			const capped = computeChemistryMatrix({
				workspaces: [{ workspaceHash: 'ws-1', workspaceLabel: 'repo', waveTelemetry: largeWaves }],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(capped).toMatchObject({
				maxPersonasCap: CHEMISTRY_MAX_PERSONAS,
				maxCellsCap: CHEMISTRY_MAX_CELLS,
				omittedPersonaCount: 4,
			});
			expect(new Set([...capped.writers, ...capped.verifiers]).size).toBeLessThanOrEqual(32);
			expect(capped.cells.length).toBeLessThanOrEqual(496);
			expect(capped.omittedCellCount).toBeGreaterThan(0);
		});

		it('distinguishes approvedSlices >= 15 Rubber-Stamp Alert (with defect receipt) vs Low-Friction / Check Rigor (without)', () => {
			const mkPair = (prefix: string, n: number, personaId: string, checkerHandle: string) =>
				Array.from({ length: n }, (_, i) =>
					makeWaveEvent({
						sliceId: `${prefix}-${i}`,
						personaId,
						checkerHandle,
						recordedAtMs: NOW_MS - 10_000,
					})
				);
			const report = computeChemistryMatrix({
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'maestro-repo',
						waveTelemetry: [
							...mkPair('p14', 14, 'hipster', 'rainmaker'),
							...mkPair('clean15', 15, 'neckbeard', 'propellerhead'),
							...mkPair('leaky15', 15, 'storyteller', 'cloutchaser'),
						],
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

			expect(report.cells.find((c) => c.verifierPersonaId === 'rainmaker')).toMatchObject({
				rubberStampStatus: 'insufficient_sample',
				rubberStampBadge: null,
			});
			expect(report.cells.find((c) => c.verifierPersonaId === 'propellerhead')).toMatchObject({
				rubberStampStatus: 'low_friction_check_rigor',
				rubberStampBadge: 'Low-Friction / Check Rigor',
				downstreamDefectCanonicalIds: [],
			});
			expect(report.cells.find((c) => c.verifierPersonaId === 'cloutchaser')).toMatchObject({
				rubberStampStatus: 'confirmed_rubber_stamp',
				rubberStampBadge: 'Rubber-Stamp Alert',
				downstreamDefectCanonicalIds: ['ledger:release:rel-bad-1'],
			});
			expect(report.bestDuo?.verifierPersonaId).not.toBe('cloutchaser');
		});
	});

	describe('Poison rejection, Enclave compartment wall & CUI/PHI/ITAR DLP (Floor #12)', () => {
		it('rejects NaN, Infinity, negative, and year-9999 timestamps and isolates regulated enclaves', () => {
			const regulatedTeam = makeLedgerTeam({
				teamId: 'team-cmmc',
				displayName: 'Defense CMMC',
				compliancePosture: 'cmmc',
				enclaveId: 'enclave-dod',
				isRegulated: true,
				memberPersonaIds: ['edgelord'],
			});
			const report = computeEfficiencyQuadrant({
				ledger: makeLedger(
					[
						...Array.from({ length: 5 }, (_, i) =>
							makeStat({ statId: i + 1, effortId: 'eff-comm', sliceId: `comm-${i}` })
						),
						makeStat({ statId: 500, effortId: 'eff-comm', costUsd: Number.NaN }),
						makeStat({ statId: 501, effortId: 'eff-comm', tokensInput: Number.POSITIVE_INFINITY }),
						makeStat({ statId: 502, effortId: 'eff-comm', effectiveVerifiedValueVv: -5 }),
						makeStat({ statId: 503, effortId: 'eff-comm', createdAtMs: 253_402_300_799_000 }),
						...Array.from({ length: 6 }, (_, i) =>
							makeStat({
								statId: 600 + i,
								effortId: 'eff-reg',
								personaId: 'edgelord',
								sliceId: `reg-${i}`,
								effectiveVerifiedValueVv: 50,
							})
						),
					],
					[
						makeEffort({ effortId: 'eff-comm', workspaceHash: 'ws-1' }),
						makeEffort({
							effortId: 'eff-reg',
							title: 'CUI//SP-CTI Secret Radar',
							workspaceHash: 'ws-reg',
							teamId: 'team-cmmc',
							enclaveId: 'enclave-dod',
						}),
					],
					[regulatedTeam]
				),
				allWorkspaces: true,
				nowMs: NOW_MS,
			});

			expect(report.scope.poisonedRowsRejectedCount).toBe(4);
			expect(report.scope.regulatedRowsWithheldCount).toBeGreaterThanOrEqual(1);
			expect(report.scope.enclaveIsolationNotice).toContain('regulated enclaves excluded');
			expect(report.points.map((p) => p.personaId)).toEqual(['neckbeard']);
			expect(JSON.stringify(report)).not.toContain('CUI//');

			const scrubbed = redactCrewText(
				'Notes: CUI//SP-CTI/NOFORN detail; PHI: patient-12345; ITAR: USML-Cat-XI'
			);
			expect(scrubbed.redacted).toBe(true);
			expect(scrubbed.text).not.toMatch(/CUI\/\/|PHI:|ITAR/);
		});

		it('fails closed on current workspace without workspaceHash, blocks withheld regulated workspaces across Quadrant/Chemistry/Tier C bench, scopes signed VV per slice, isolates multi-board costs & defects, and never infers writers from verifier-only rows', () => {
			const stats = Array.from({ length: 5 }, (_, i) =>
				makeStat({ statId: i + 1, sliceId: `s-${i}` })
			);
			const wsInput = [
				{
					workspaceHash: 'ws-1',
					workspaceLabel: 'repo',
					waveTelemetry: [makeWaveEvent({ sliceId: 'w-1' })],
				},
			];
			const emptyCurrentQuad = computeEfficiencyQuadrant({
				ledger: makeLedger(stats),
				workspaces: wsInput,
				workspaceScope: 'current',
				workspaceHash: null,
				nowMs: NOW_MS,
			});
			expect(emptyCurrentQuad.points).toHaveLength(0);
			expect(emptyCurrentQuad.lowSampleBench).toHaveLength(0);
			expect(
				computeChemistryMatrix({
					ledger: makeLedger(stats),
					workspaces: wsInput,
					workspaceScope: 'current',
					workspaceHash: null,
					nowMs: NOW_MS,
				}).cells
			).toHaveLength(0);

			const regFilteredQuad = computeEfficiencyQuadrant({
				ledger: { ...makeLedger([], []), withheldRegulatedWorkspaceHashes: ['ws-reg-hidden'] },
				workspaces: [
					{
						workspaceHash: 'ws-reg-hidden',
						workspaceLabel: 'hidden-repo',
						waveTelemetry: Array.from({ length: 5 }, (_, i) =>
							makeWaveEvent({ sliceId: `reg-${i}`, personaId: 'edgelord' })
						),
					},
				],
				maestroStats: makeEmptyMaestroStats({
					attributedTurns: [
						makeAttributedTurn({
							maestroTurnKey: 't-reg',
							workspaceHash: 'ws-reg-hidden',
							workspaceLabel: 'hidden-repo',
							personaId: 'cipherpunk',
							startTimeMs: NOW_MS - 1_000,
							durationMs: 500,
							tokensInput: 1_000,
							tokensOutput: 200,
							tokensCacheRead: 0,
							tokensCacheWrite: 0,
							costUsd: 0.1,
						}),
					],
				}),
				allWorkspaces: true,
				nowMs: NOW_MS,
			});
			expect(regFilteredQuad.points).toHaveLength(0);
			expect(regFilteredQuad.lowSampleBench).toHaveLength(0);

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
							} as unknown as ParsedFlashMobBoard,
						],
						waveTelemetry: [
							makeWaveEvent({
								flashmobSlug: 'board-vv',
								sliceId: 'slice-pass',
								estimatedCostUsd: 1.0,
							}),
							makeWaveEvent({
								flashmobSlug: 'board-vv',
								sliceId: 'slice-fail',
								checkerVerdict: 'reject',
								estimatedCostUsd: 2.0,
							}),
						],
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(boardVvQuad.lowSampleBench.find((b) => b.personaId === 'neckbeard')).toMatchObject({
				nEvaluated: 2,
				scoredVvEligibleSlices: 1,
				totalAuditedVv: 5,
			});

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
			const multiBoardWaves = [
				...Array.from({ length: 15 }, (_, i) =>
					makeWaveEvent({
						flashmobSlug: 'board-a',
						sliceId: i === 0 ? 's1' : `a-${i}`,
						checkerHandle: 'hipster',
						recordedAtMs: NOW_MS - 20_000,
					})
				),
				makeWaveEvent({
					flashmobSlug: 'board-b',
					sliceId: 's1',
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
						makeStat({ statId: 999, effortId: 'eff-1', sliceId: 's1', costUsd: 9.0 }),
					],
					[makeEffort({ effortId: 'eff-1' }), makeEffort({ effortId: 'eff-verify-only' })]
				),
				workspaces: [
					{ workspaceHash: 'ws-1', workspaceLabel: 'repo', waveTelemetry: multiBoardWaves },
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(
				chem.cells.find(
					(c) =>
						(c.writerPersonaId === 'edgelord' && c.verifierPersonaId === 'propellerhead') ||
						(c.writerPersonaId === 'propellerhead' && c.verifierPersonaId === 'edgelord')
				)
			).toBeUndefined();
			expect(
				chem.cells.find(
					(c) => c.writerPersonaId === 'neckbeard' && c.verifierPersonaId === 'hipster'
				)
			).toMatchObject({
				combinedCostPerAcceptedSliceUsd: 1.0,
				rubberStampStatus: 'low_friction_check_rigor',
				downstreamDefectCanonicalIds: [],
			});
		});

		it('enforces workspace-scoped defect dedup, Tier C workspace enclave checks, board-scoped ledger matching, and identified Tier B checkers', () => {
			const makeSharedBoard = (slug: string, postNumber: number) =>
				({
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
				}) as unknown as ParsedFlashMobBoard;

			const mkWaves = (prefix: string) =>
				Array.from({ length: 10 }, (_, i) =>
					makeWaveEvent({
						flashmobSlug: 'shared-slug',
						sliceId: i === 0 ? 's1' : `${prefix}-${i}`,
						checkerHandle: 'hipster',
						recordedAtMs: NOW_MS - 20_000,
					})
				);
			const dualWsChem = computeChemistryMatrix({
				workspaces: [
					{
						workspaceHash: 'ws-one',
						workspaceLabel: 'RepoOne',
						boards: [makeSharedBoard('shared-slug', 3)],
						waveTelemetry: mkWaves('ws1'),
					},
					{
						workspaceHash: 'ws-two',
						workspaceLabel: 'RepoTwo',
						boards: [makeSharedBoard('shared-slug', 3)],
						waveTelemetry: mkWaves('ws2'),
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

			const quadReg = computeEfficiencyQuadrant({
				workspaces: [
					{
						workspaceHash: 'ws-cmmc-only',
						workspaceLabel: 'DefenseRepo',
						enclaveId: 'enclave-cmmc',
						compliancePosture: 'cmmc',
					},
				],
				maestroStats: makeEmptyMaestroStats({
					attributedTurns: [
						makeAttributedTurn({
							maestroTurnKey: 't-explicit-reg',
							workspaceHash: 'ws-cmmc-only',
							workspaceLabel: 'DefenseRepo',
							personaId: 'cipherpunk',
							startTimeMs: NOW_MS - 1_000,
							durationMs: 500,
							tokensInput: 1_000,
							tokensOutput: 200,
							tokensCacheRead: 0,
							tokensCacheWrite: 0,
							costUsd: 0.1,
						}),
					],
				}),
				workspaceScope: 'all',
				nowMs: NOW_MS,
			});
			expect(quadReg.lowSampleBench.find((b) => b.personaId === 'cipherpunk')).toBeUndefined();
			expect(quadReg.scope.regulatedRowsWithheldCount).toBeGreaterThanOrEqual(1);

			const boardBBoard = {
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
			} as unknown as ParsedFlashMobBoard;
			const crossBoardLedger = makeLedger(
				[
					makeStat({
						statId: 101,
						effortId: 'flashmob:board-a',
						sliceId: 's1',
						costUsd: 9.0,
						effectiveVerifiedValueVv: 5,
					}),
				],
				[makeEffort({ effortId: 'flashmob:board-a' })]
			);
			const boardBWave = [
				makeWaveEvent({ flashmobSlug: 'board-b', sliceId: 's1', estimatedCostUsd: 1.5 }),
			];
			expect(
				computeEfficiencyQuadrant({
					ledger: crossBoardLedger,
					workspaces: [
						{
							workspaceHash: 'ws-1',
							workspaceLabel: 'Repo',
							boards: [boardBBoard],
							waveTelemetry: boardBWave,
						},
					],
					workspaceHash: 'ws-1',
					nowMs: NOW_MS,
				}).lowSampleBench.find((b) => b.personaId === 'neckbeard')?.nEvaluated
			).toBe(2);
			expect(
				computeChemistryMatrix({
					ledger: crossBoardLedger,
					workspaces: [
						{ workspaceHash: 'ws-1', workspaceLabel: 'Repo', waveTelemetry: boardBWave },
					],
					workspaceHash: 'ws-1',
					nowMs: NOW_MS,
				}).cells.find(
					(c) => c.writerPersonaId === 'neckbeard' && c.verifierPersonaId === 'edgelord'
				)?.combinedCostPerAcceptedSliceUsd
			).toBe(1.5);

			const unidentifiedQuad = computeEfficiencyQuadrant({
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'Repo',
						boards: [boardBBoard],
						waveTelemetry: Array.from({ length: 5 }, (_, i) =>
							makeWaveEvent({
								flashmobSlug: 'board-b',
								sliceId: i === 0 ? 's1' : `u-${i}`,
								checkerHandle: null,
							})
						),
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(unidentifiedQuad.points).toHaveLength(0);
			expect(
				unidentifiedQuad.lowSampleBench.find((b) => b.personaId === 'neckbeard')
			).toMatchObject({ nEvaluated: 5, benchReason: 'unscored_vv_only' });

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
							makeWaveEvent({ flashmobSlug: 'failed-gate-board', sliceId: `fg-${i}` })
						),
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(failedGateQuad.points).toHaveLength(0);
			expect(failedGateQuad.lowSampleBench.find((b) => b.personaId === 'neckbeard')).toMatchObject({
				nEvaluated: 5,
				benchReason: 'unscored_vv_only',
			});

			const undatedChem = computeChemistryMatrix({
				ledger: {
					...makeLedger([], [makeEffort({ effortId: 'eff-legacy' })], []),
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
				},
				workspaces: [
					{
						workspaceHash: 'ws-1',
						workspaceLabel: 'Repo',
						waveTelemetry: Array.from({ length: 15 }, (_, i) =>
							makeWaveEvent({
								flashmobSlug: 'clean-board',
								sliceId: `clean15-${i}`,
								recordedAtMs: NOW_MS - 10_000,
							})
						),
					},
				],
				workspaceHash: 'ws-1',
				nowMs: NOW_MS,
			});
			expect(
				undatedChem.cells.find(
					(c) => c.writerPersonaId === 'neckbeard' && c.verifierPersonaId === 'edgelord'
				)
			).toMatchObject({
				rubberStampStatus: 'low_friction_check_rigor',
				downstreamDefectCanonicalIds: [],
			});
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
			expect(tc).toMatchObject({ totalCount: 5, unlockedCount: 5 });
			expect(tc.trophies.map((t) => t.trophyId)).toEqual([...CREW_CANONICAL_TROPHY_IDS]);
			for (const trophy of tc.trophies) {
				expect(trophy.unlocked).toBe(true);
				expect(trophy.proofIds.length).toBeLessThanOrEqual(TROPHY_MAX_PROOF_IDS);
				expect(trophy.proofHash).not.toBeNull();
			}
			const byId = Object.fromEntries(tc.trophies.map((t) => [t.trophyId, t]));
			expect(byId.clean_sweep_streak.currentValue).toBe(30);
			expect(byId.clean_sweep_streak.proofIds).toHaveLength(25);
			expect(byId.cache_whisperer.currentValue).toBe(90);
			expect(byId.shield_wall.currentValue).toBe(30);
			expect(byId.bloat_slayer.currentValue).toBe(15_000);
			expect(byId.personal_best_yield.winningCanonicalId).toBe('ledger:stat:18');
		});

		it('earns Clean Sweep and Personal Best from cached FlashMob runs when no ledger is connected', () => {
			const localRuns = [
				...Array.from({ length: 10 }, (_, i) =>
					makeLocalPersonaRun({
						localRunId: `tierB:wave:ws-1:board:s-${i}:edgelord`,
						personaId: 'edgelord',
						workspaceHash: 'ws-1',
						workspaceLabel: 'Repo',
						sliceId: `s-${i}`,
						verifiedValueVv: i === 4 ? 12 : 6,
						createdAtMs: NOW_MS - (20 - i) * 1_000,
					})
				),
				// Another persona, a Go Fast run, and a Tier C row never count for edgelord.
				makeLocalPersonaRun({
					localRunId: 'other',
					personaId: 'neckbeard',
					createdAtMs: NOW_MS - 500,
				}),
				makeLocalPersonaRun({
					localRunId: 'fast',
					personaId: 'edgelord',
					sliceId: 'fast',
					workflowMode: 'fast',
					verifiedValueVv: 50,
					createdAtMs: NOW_MS - 400,
				}),
				makeLocalPersonaRun({
					localRunId: 'tier-c',
					personaId: 'edgelord',
					sliceId: 'tier-c',
					sourceTier: 'C',
					gatePassed: false,
					createdAtMs: NOW_MS - 300,
				}),
			];
			const tc = evaluatePersonaTrophyCase({
				personaId: 'edgelord',
				ledger: null,
				localRuns,
				allWorkspaces: true,
				nowMs: NOW_MS,
			});
			// Cache, vector, and scope-cut trophies need ledger-only evidence, so they are not listed.
			expect(tc.trophies.map((t) => t.trophyId)).toEqual([
				'clean_sweep_streak',
				'personal_best_yield',
			]);
			expect(tc).toMatchObject({ totalCount: 2, unlockedCount: 2 });
			const byId = Object.fromEntries(tc.trophies.map((t) => [t.trophyId, t]));
			expect(byId.clean_sweep_streak.currentValue).toBe(10);
			expect(byId.clean_sweep_streak.projectNames).toEqual(['Repo']);
			expect(byId.personal_best_yield.winningCanonicalId).toBe(
				'local:tierB:wave:ws-1:board:s-4:edgelord'
			);

			// One failed gate in the middle breaks the streak.
			const broken = evaluatePersonaTrophyCase({
				personaId: 'edgelord',
				localRuns: localRuns.map((run) =>
					run.sliceId === 's-5' ? { ...run, gatePassed: false, acceptedBy: null } : run
				),
				allWorkspaces: true,
				nowMs: NOW_MS,
			});
			expect(broken.trophies[0]).toMatchObject({ trophyId: 'clean_sweep_streak', unlocked: false });
		});

		it('breaks streaks on retry churn, excludes Go Fast runs, and blocks cache/yield anti-gaming & regulated enclaves', () => {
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
			expect(tcStreak.trophies.find((t) => t.trophyId === 'clean_sweep_streak')).toMatchObject({
				unlocked: false,
				currentValue: 6,
			});
			expect(tcStreak.trophies.find((t) => t.trophyId === 'shield_wall')?.unlocked).toBe(false);
			expect(tcStreak.trophies.find((t) => t.trophyId === 'bloat_slayer')?.unlocked).toBe(false);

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

			const regTeam = makeLedgerTeam({
				teamId: 'team-hipaa',
				displayName: 'Clinical PHI',
				compliancePosture: 'hipaa',
				enclaveId: 'enclave-phi',
				isRegulated: true,
				memberPersonaIds: ['edgelord'],
			});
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
