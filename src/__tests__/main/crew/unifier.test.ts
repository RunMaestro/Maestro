import { describe, expect, it } from 'vitest';
import type { CrewLedgerSnapshot } from '../../../main/crew/crew-ledger-types';
import type {
	ParsedBoardPost,
	ParsedFlashMobBoard,
	ParsedWorkerBrief,
} from '../../../main/crew/ingestors/board-parser';
import {
	computeMergedActiveDurationMs,
	unifyCrewTelemetry,
	wilson95Ci,
} from '../../../main/crew/unifier';
import {
	makeAttributedTurn,
	makeEmptyMaestroStats,
	makeLedgerEffort,
	makeLedgerRun,
	makeLedgerSnapshot,
	makeLedgerStat,
	makeLocalPersonaRun,
	makeWaveEvent,
} from '../../helpers/crewFixtures';

const T0 = 1_700_000_000_000;

const makeLedger = (overrides: Partial<CrewLedgerSnapshot> = {}): CrewLedgerSnapshot => ({
	...makeLedgerSnapshot([], [], [], T0),
	userVersion: 5,
	...overrides,
});

const makeEffort = (overrides: Parameters<typeof makeLedgerEffort>[0] = {}) =>
	makeLedgerEffort(
		{
			effortId: 'eff-1',
			title: 'Core Effort',
			domain: 'core',
			northStar: 'ship',
			workspaceLabel: 'Maestro',
			workspaceHash: 'ws-1',
			budgetCapUsd: null,
			spentUsd: null,
			tokensInput: 0,
			tokensOutput: 0,
			tokensCacheRead: 0,
			cacheSavingsUsd: null,
			verifiedValueVv: 0,
			activePersona: null,
			activeHarness: null,
			createdAtMs: T0,
			updatedAtMs: T0 + 100_000,
			...overrides,
		},
		T0
	);

const makeStat = (overrides: Parameters<typeof makeLedgerStat>[0] = {}) =>
	makeLedgerStat(
		{
			effortId: 'eff-1',
			personaId: 'neckbeard',
			tokensInput: 1000,
			tokensOutput: 500,
			tokensCacheRead: 0,
			costUsd: 0.1,
			cacheSavingsUsd: null,
			durationMs: 1000,
			rawVerifiedValueVv: 5,
			effectiveVerifiedValueVv: 5,
			acceptedBy: 'rainmaker',
			slicesVerified: 1,
			createdAtMs: T0 + 10_000,
			...overrides,
		},
		T0
	);

const makeBrief = (
	handle: string,
	personaName: string,
	overrides: Partial<ParsedWorkerBrief> = {}
): ParsedWorkerBrief => ({
	handle,
	personaName,
	goal: 'Work',
	ownedPaths: [],
	checkedPaths: [],
	mustNotTouchPaths: [],
	checksWorkers: [],
	...overrides,
});

const makePost = (
	postNumber: number,
	from: string,
	to: string,
	body: string,
	overrides: Partial<ParsedBoardPost> = {}
): ParsedBoardPost => ({
	postNumber,
	from,
	to,
	body,
	wireTags: [],
	verdict: 'pass',
	explicitVvAward: null,
	rawHtmlStrippedCount: 0,
	externalImagesBlockedCount: 0,
	...overrides,
});

const makeBoard = (
	slug: string,
	overrides: Partial<ParsedFlashMobBoard> = {}
): ParsedFlashMobBoard => ({
	slug,
	hasValidHeader: true,
	updatedAtMs: T0,
	roster: [],
	briefs: {},
	posts: [],
	reviewRoundsByWorker: {},
	auditGates: { disjointOwnership: 'pass', verified1to4: 'pass', idempotentBoard: 'pass' },
	truncated: false,
	liveTailOnly: false,
	boardParseWarning: null,
	rawHtmlStrippedCount: 0,
	externalImagesBlockedCount: 0,
	plan: null,
	...overrides,
});

describe('Crew Telemetry Unifier (3-tier + intra-Tier-C dedup & INV-14)', () => {
	it('deduplicates intra-Tier-C sessions between Maestro stats.db and Crew harness_sessions_cache (zero 2x inflation)', () => {
		const ledger = makeLedger({
			harnessSessionsCache: [
				{
					sessionKey: 'sess-shared-1',
					harnessType: 'claude',
					workspaceLabel: 'Maestro',
					attributedPersonas: ['neckbeard'],
					tokensInput: 10_000,
					tokensOutput: 2_000,
					tokensCacheRead: 5_000,
					tokensCacheWrite: 1_000,
					costUsd: 0.42,
					updatedAtMs: T0 + 100_000,
				},
				{
					sessionKey: 'sess-cache-only-2',
					harnessType: 'codex',
					workspaceLabel: 'Maestro',
					attributedPersonas: ['hipster'],
					tokensInput: 4_000,
					tokensOutput: 1_000,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.15,
					updatedAtMs: T0 + 200_000,
				},
			],
		});
		const maestroStats = makeEmptyMaestroStats({
			attributedTurns: [
				makeAttributedTurn({
					maestroTurnKey: 'maestro::sess-shared-1::q1',
					sessionId: 'sess-shared-1',
				}),
			],
		});

		const result = unifyCrewTelemetry({ ledger, maestroStats, allWorkspaces: true });
		expect(result.byPersona.neckbeard.auditedMetrics).toMatchObject({
			grossTokens: 18_000,
			totalCostUsd: 0.42,
			totalAuditedVv: 0,
		});
		expect(result.byPersona.neckbeard.gateLedgerBadge).toBe('UNVERIFIED');
		expect(result.byPersona.hipster.auditedMetrics).toMatchObject({
			grossTokens: 5_000,
			totalCostUsd: 0.15,
		});
		expect(result.reconciliation).toMatchObject({
			intraTierCDedupedSessions: 1,
			suppressedDuplicateTokens: 18_000,
			totalReconciledTokens: 23_000,
			totalReconciledCostUsd: 0.57,
		});
	});

	it('deduplicates fast_runs.budget_spent_usd against runs(workflow_mode=fast) and enforces 0.0 VV', () => {
		const ledger = makeLedger({
			efforts: [makeEffort({ title: 'Explore', budgetCapUsd: 10, spentUsd: 1.2 })],
			runs: [
				makeLedgerRun(
					{
						runId: 'run-fast-1',
						sliceId: 's-fast',
						startedAtMs: T0,
						endedAtMs: T0 + 10_000,
						workflowMode: 'fast',
					},
					T0
				),
			],
			personaRunStats: [
				makeStat({
					statId: 1,
					idempotencyKey: 'k-fast-1',
					runId: 'run-fast-1',
					sliceId: 's-fast',
					workflowMode: 'fast',
					tokensInput: 5000,
					tokensOutput: 1000,
					costUsd: 0.35,
					durationMs: 10_000,
					rawVerifiedValueVv: 9.0,
					effectiveVerifiedValueVv: 0,
					slicesVerified: 0,
				}),
			],
			fastRuns: [
				{
					fastRunId: 'fr-1',
					effortId: 'eff-1',
					runId: 'run-fast-1',
					personaId: 'neckbeard',
					route: 'go_fast',
					adoptionState: null,
					budgetSpentUsd: 0.35,
					createdAtMs: T0 + 10_000,
				},
				{
					fastRunId: 'fr-2',
					effortId: 'eff-1',
					runId: null,
					personaId: 'neckbeard',
					route: 'go_fast',
					adoptionState: null,
					budgetSpentUsd: 0.25,
					createdAtMs: T0 + 20_000,
				},
			],
		});

		const result = unifyCrewTelemetry({ ledger, allWorkspaces: true });
		expect(result.byPersona.neckbeard.auditedMetrics).toMatchObject({
			totalAuditedVv: 0,
			totalCostUsd: 0.6,
		});
		expect(result.reconciliation).toMatchObject({
			fastRunDedupedCount: 1,
			fastRunBudgetSpentUsd: 0.25,
			totalReconciledCostUsd: 0.6,
		});
	});

	it('keeps team_contributions strictly on fleet rollups and NEVER folds them into persona totalAuditedVv or VV/$', () => {
		const ledger = makeLedger({
			efforts: [
				makeEffort({
					title: 'Core Plugin',
					budgetCapUsd: 20,
					spentUsd: 2,
					tokensInput: 10_000,
					tokensOutput: 5_000,
					verifiedValueVv: 10,
					activePersona: 'neckbeard',
					activeHarness: 'claude',
				}),
			],
			personaRunStats: [
				makeStat({
					statId: 10,
					idempotencyKey: 'stat-10',
					runId: 'run-1',
					milestoneId: 'm1',
					sliceId: 'P2-A',
					tokensInput: 50_000,
					tokensOutput: 10_000,
					tokensCacheRead: 40_000,
					costUsd: 2.0,
					cacheSavingsUsd: 0.4,
					durationMs: 60_000,
					rawVerifiedValueVv: 10.0,
					effectiveVerifiedValueVv: 10.0,
					createdAtMs: T0 + 60_000,
				}),
			],
			teamContributions: [
				{
					contribId: 'tc-1',
					fromTeamSlug: 'core-team',
					toProjectSlug: 'maestro',
					toEffortId: 'eff-1',
					canonOrDeliverable: 'shared-sdk',
					kind: 'canon',
					vvContributed: 25.0,
					estHoursSaved: 5,
					estBudgetSavedUsd: 500,
					tokensUsed: 10_000,
					status: 'accepted',
					createdAtMs: T0 + 70_000,
				},
				{
					contribId: 'tc-2',
					fromTeamSlug: 'core-team',
					toProjectSlug: 'maestro',
					toEffortId: 'eff-1',
					canonOrDeliverable: 'rejected-spec',
					kind: 'canon',
					vvContributed: 50.0,
					estHoursSaved: 10,
					estBudgetSavedUsd: 1000,
					tokensUsed: 5_000,
					status: 'rejected',
					createdAtMs: T0 + 80_000,
				},
			],
		});

		const result = unifyCrewTelemetry({ ledger, allWorkspaces: true });
		expect(result.byPersona.neckbeard.auditedMetrics).toMatchObject({
			totalAuditedVv: 10,
			vvPerUsd: 5,
		});
		expect(result.byPersona.neckbeard.gateLedgerBadge).toBe('BULLETPROOF');
		expect(result.reconciliation).toMatchObject({
			crossTeamVvGiven: 25,
			crossTeamVvReceived: 25,
		});
	});

	it('computes firstPassGateRatePct per unique slice with 95% Wilson CI and openCriticalRisks as latest-stat_id gauge over active efforts only', () => {
		const ledger = makeLedger({
			efforts: [
				makeEffort({ effortId: 'eff-active', domain: 'sec', updatedAtMs: T0 + 500_000 }),
				makeEffort({
					effortId: 'eff-archived',
					domain: 'sec',
					status: 'shipped_verified',
					latestReleaseVersion: 'v1.0.0',
					latestReleaseVerdict: 'verified',
					createdAtMs: T0 - 1_000_000,
					updatedAtMs: T0 - 500_000,
				}),
			],
			personaRunStats: [
				makeStat({
					statId: 100,
					idempotencyKey: 'k1',
					effortId: 'eff-active',
					runId: 'r1',
					personaId: 'edgelord',
					sliceId: 'slice-1',
					vectorsBlocked: 2,
					openCriticalRisks: 3,
					createdAtMs: T0 + 100_000,
				}),
				makeStat({
					statId: 101,
					idempotencyKey: 'k2',
					effortId: 'eff-active',
					runId: 'r2',
					personaId: 'edgelord',
					sliceId: 'slice-2',
					durationMs: 1200,
					rawVerifiedValueVv: 0,
					effectiveVerifiedValueVv: 0,
					acceptedBy: null,
					gatePassed: false,
					slicesVerified: 0,
					openCriticalRisks: 2,
					createdAtMs: T0 + 200_000,
				}),
				makeStat({
					statId: 102,
					idempotencyKey: 'k3',
					effortId: 'eff-active',
					runId: 'r3',
					personaId: 'edgelord',
					sliceId: 'slice-2',
					durationMs: 900,
					rawVerifiedValueVv: 4,
					effectiveVerifiedValueVv: 4,
					isRetryChurn: true,
					vectorsBlocked: 1,
					openCriticalRisks: 1,
					createdAtMs: T0 + 300_000,
				}),
				makeStat({
					statId: 200,
					idempotencyKey: 'k4',
					effortId: 'eff-archived',
					runId: 'r4',
					personaId: 'edgelord',
					sliceId: 'slice-3',
					durationMs: 800,
					rawVerifiedValueVv: 6,
					effectiveVerifiedValueVv: 6,
					acceptedBy: 'executive',
					openCriticalRisks: 9,
					createdAtMs: T0 - 500_000,
				}),
			],
		});

		const result = unifyCrewTelemetry({ ledger, allWorkspaces: true });
		const metrics = result.byPersona.edgelord.auditedMetrics;
		expect(metrics).toMatchObject({
			firstPassGateEvaluatedCount: 3,
			firstPassGatePassedCount: 2,
			openCriticalRisks: 1,
			totalAuditedVv: 11,
		});
		expect(metrics.firstPassGateRatePct).toBeCloseTo(66.67, 1);
		expect(metrics.wilson95Ci).toEqual(wilson95Ci(2, 3));
		expect(result.byPersona.edgelord.gateLedgerBadge).toBe('FAULT');
		expect(metrics.latencyDistribution).toMatchObject({ sampleCount: 4, p95Ms: null });
		expect(metrics.latencyDistribution.p50Ms).not.toBeNull();
	});

	it('enforces default workspace scoping, enclave isolation, p95 n>=20 gating, and 25m active interval capping', () => {
		const stats = Array.from({ length: 22 }, (_, i) =>
			makeStat({
				statId: i + 1,
				idempotencyKey: `k-${i}`,
				effortId: i < 20 ? 'eff-ws1' : 'eff-ws2',
				runId: `r-${i}`,
				personaId: 'hipster',
				sliceId: `s-${i}`,
				tokensCacheRead: 500,
				costUsd: 0.05,
				cacheSavingsUsd: 0.01,
				durationMs: (i + 1) * 1000,
				rawVerifiedValueVv: 2,
				effectiveVerifiedValueVv: 2,
				frictionRemoved: 1,
				createdAtMs: T0 + i * 60_000,
			})
		);

		const ledger = makeLedger({
			efforts: [
				makeEffort({
					effortId: 'eff-ws1',
					workspaceLabel: 'AppOne',
					workspaceHash: 'ws-one',
					verifiedValueVv: 40,
				}),
				makeEffort({
					effortId: 'eff-ws2',
					workspaceLabel: 'GovApp',
					workspaceHash: 'ws-two',
					enclaveId: 'cmmc-enclave-1',
					verifiedValueVv: 4,
				}),
			],
			personaRunStats: stats,
		});

		const scoped = unifyCrewTelemetry({ ledger, workspaceHash: 'ws-one' });
		expect(scoped.byPersona.hipster.auditedMetrics).toMatchObject({
			verifiedRunsCount: 20,
			sampleTier: 'established',
		});
		expect(scoped.byPersona.hipster.auditedMetrics.latencyDistribution.p95Ms).toBe(20_000);
		expect(scoped.reconciliation.regulatedEffortsWithheldCount).toBe(1);

		expect(
			computeMergedActiveDurationMs([
				{ startMs: 1000, endMs: 11_000 },
				{ startMs: 15_000, endMs: 25_000 },
				{ startMs: 10_000_000, endMs: 10_010_000 },
			])
		).toBe(34_000);
	});

	it('ingests standalone FlashMob board.md slices, gate rates, verifications, and Spotlight candidates without requiring ledger.db or explicit VV tags', () => {
		const nowMs = 1_700_100_000_000;
		const unified = unifyCrewTelemetry({
			workspaceScope: 'all',
			allWorkspaces: true,
			workspaces: [
				{
					workspaceHash: 'ws-carson',
					workspaceLabel: 'carson-tool',
					waveTelemetry: [],
					sidecars: null,
					boards: [
						makeBoard('public-release-audit', {
							updatedAtMs: nowMs,
							roster: [
								{ handle: 'ux-experience', role: 'experience', kind: 'worker' },
								{ handle: 'code-architecture', role: 'implement', kind: 'worker' },
								{ handle: 'hipster-verifier', role: 'verify', kind: 'verifier' },
								{ handle: 'neckbeard-reviewer', role: 'verify', kind: 'verifier' },
							],
							briefs: {
								'ux-experience': makeBrief('ux-experience', 'Hipster', { ownedPaths: ['src/ui'] }),
								'code-architecture': makeBrief('code-architecture', 'NeckBeard', {
									ownedPaths: ['src/core'],
								}),
								'hipster-verifier': makeBrief('hipster-verifier', 'Hipster', {
									checkedPaths: ['src/ui'],
									checksWorkers: ['ux-experience'],
								}),
								'neckbeard-reviewer': makeBrief('neckbeard-reviewer', 'NeckBeard', {
									checkedPaths: ['src/core'],
									checksWorkers: ['code-architecture'],
								}),
							},
							posts: [
								makePost(
									13,
									'code-architecture',
									'coordinator',
									'NeckBeard round-1 audit complete.'
								),
								makePost(
									14,
									'ux-experience',
									'coordinator',
									'Hipster UX audit complete: 9 bugs documented.',
									{
										verdict: 'info',
									}
								),
								makePost(
									19,
									'hipster-verifier',
									'ux-experience',
									'PASS WITH NOTES (round 1/3). Verified 9/9 UX bugs.'
								),
								makePost(
									22,
									'code-architecture',
									'neckbeard-reviewer',
									'Round-2 fixes addressing reviewer notes.'
								),
								makePost(
									23,
									'neckbeard-reviewer',
									'code-architecture',
									'APPROVED / PASS (round 2/3). All round-1 items closed.'
								),
							],
							reviewRoundsByWorker: { 'ux-experience': 1, 'code-architecture': 2 },
						}),
					],
				},
			],
		});

		const hp = unified.byPersona.hipster;
		expect(hp.auditedMetrics).toMatchObject({
			verifiedRunsCount: 1,
			firstPassGateRatePct: 100,
			verificationsPerformed: 1,
			totalAuditedVv: 0,
		});
		expect(hp.auditedMetrics.specialtyCounters.slicesVerified).toBe(1);
		expect(hp.candidates).toHaveLength(1);
		expect(hp.candidates[0]).toMatchObject({
			vvTier: 'unscored_board_approved',
			timestampMs: nowMs,
		});
		expect(hp.recentEfforts[0]?.projectName).toBe('carson-tool');

		expect(unified.byPersona.neckbeard.auditedMetrics).toMatchObject({
			runsCount: 1,
			verifiedRunsCount: 1,
			firstPassGateRatePct: 0,
			firstPassGateEvaluatedCount: 1,
			verificationsPerformed: 1,
		});
	});

	it('scopes Tier C2 harnessSessionsCache to targetWorkspaceHash, dedups Tier B board+localRuns without ghost IDs, preserves worker-to-verifier direction, resolves cipherpunk/DomainCraft IDs, excludes unpriced turns from pricedTurnsCount, and uses injected nowMs', () => {
		const fixedNowMs = 1_700_555_000_000;
		const ledger = makeLedger({
			userVersion: 6,
			queriedAtMs: fixedNowMs,
			efforts: [
				makeEffort({
					effortId: 'eff-a',
					workspaceLabel: 'alpha-repo',
					workspaceHash: 'ws-alpha',
					updatedAtMs: fixedNowMs - 10_000,
				}),
			],
			personaRunStats: [
				makeStat({
					statId: 501,
					idempotencyKey: 'stat-unpriced-1',
					effortId: 'eff-a',
					personaId: 'hipster',
					harnessType: 'codex',
					sliceId: 's-unpriced',
					tokensInput: 8000,
					tokensOutput: 2000,
					costUsd: null,
					durationMs: 4000,
					rawVerifiedValueVv: 2,
					effectiveVerifiedValueVv: 2,
					createdAtMs: fixedNowMs - 8000,
				}),
				makeStat({
					statId: 502,
					idempotencyKey: 'stat-priced-1',
					effortId: 'eff-a',
					personaId: 'hipster',
					sliceId: 's-priced',
					tokensInput: 4000,
					tokensOutput: 1000,
					costUsd: 0.12,
					durationMs: 3000,
					rawVerifiedValueVv: 3,
					effectiveVerifiedValueVv: 3,
					createdAtMs: fixedNowMs - 6000,
				}),
			],
			harnessSessionsCache: [
				{
					sessionKey: 'sess-alpha-c2',
					harnessType: 'claude',
					workspaceLabel: 'alpha-repo',
					workspaceHash: 'ws-alpha',
					effortId: 'eff-a',
					attributedPersonas: ['cipherpunk'],
					tokensInput: 5000,
					tokensOutput: 1000,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: null,
					updatedAtMs: fixedNowMs - 5000,
				},
				{
					sessionKey: 'sess-other-c2',
					harnessType: 'claude',
					workspaceLabel: 'beta-repo',
					workspaceHash: 'ws-beta',
					effortId: null,
					attributedPersonas: ['cipherpunk'],
					tokensInput: 99_000,
					tokensOutput: 11_000,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 9.99,
					updatedAtMs: fixedNowMs - 4000,
				},
			],
		});

		const localBase = {
			taskId: 'ws-alpha:pqc-sprint',
			workspaceHash: 'ws-alpha',
			workspaceLabel: 'alpha-repo',
			effortId: 'flashmob:pqc-sprint',
			effortLabel: 'pqc-sprint',
			flashmobSlug: 'pqc-sprint',
			sliceId: 'neckbeard-s1',
			summary: 'APPROVED',
			tokensInput: 0,
			tokensOutput: 0,
			costUsd: null,
			durationMs: 0,
			verifiedValueVv: 4.5,
			createdAtMs: fixedNowMs - 2000,
		};

		const result = unifyCrewTelemetry({
			ledger,
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha',
			nowMs: fixedNowMs,
			knownPersonas: [
				{ id: 'cipherpunk', handle: 'CipherPunk', displayName: 'CipherPunk' },
				{ id: 'quantum_smith', handle: 'QuantumSmith', displayName: 'QuantumSmith' },
			],
			workspaces: [
				{
					workspaceHash: 'ws-alpha',
					workspaceLabel: 'alpha-repo',
					waveTelemetry: [],
					sidecars: null,
					boards: [
						makeBoard('pqc-sprint', {
							updatedAtMs: 0,
							roster: [
								{ handle: 'NeckBeard-S1', role: 'implement', kind: 'worker' },
								{ handle: 'quantum_smith-s1', role: 'domain', kind: 'worker' },
								{ handle: 'edgelord', role: 'verify', kind: 'verifier' },
							],
							briefs: {
								'NeckBeard-S1': makeBrief('NeckBeard-S1', 'NeckBeard', {
									ownedPaths: ['src/core.ts'],
								}),
								'quantum_smith-s1': makeBrief('quantum_smith-s1', 'QuantumSmith', {
									ownedPaths: ['src/pqc.ts'],
								}),
								edgelord: makeBrief('edgelord', 'EdgeLord', {
									checkedPaths: ['src/core.ts', 'src/pqc.ts'],
									checksWorkers: ['NeckBeard-S1', 'quantum_smith-s1'],
								}),
							},
							posts: [
								makePost(4, 'NeckBeard-S1', 'edgelord', 'All unit tests PASS. Ready for review.'),
								makePost(5, 'edgelord', 'NeckBeard-S1', 'APPROVED vv=4.5 signed_by=rainmaker', {
									explicitVvAward: { vv: 4.5, acceptedBy: 'rainmaker' },
								}),
								makePost(6, 'edgelord', 'quantum_smith-s1', 'APPROVED vv=3.0 signed_by=rainmaker', {
									explicitVvAward: { vv: 3.0, acceptedBy: 'rainmaker' },
								}),
							],
							reviewRoundsByWorker: { 'NeckBeard-S1': 1, 'quantum_smith-s1': 1 },
						}),
					],
				},
			],
			localRuns: [
				makeLocalPersonaRun({
					...localBase,
					localRunId: 'tierB:board:ws-alpha:pqc-sprint:p5:neckbeard',
					personaId: 'neckbeard',
				}),
				makeLocalPersonaRun({
					...localBase,
					localRunId: 'tierB:board:ws-alpha:pqc-sprint:p5:neckbeard-s1',
					personaId: 'neckbeard-s1',
				}),
			],
		});

		expect(result.byPersona.cipherpunk.auditedMetrics).toMatchObject({
			grossTokens: 6000,
			totalCostUsd: null,
			pricedTurnsCount: 0,
			pricedTurnCoveragePct: 0,
		});
		expect(result.byPersona.hipster.auditedMetrics).toMatchObject({
			totalTurnsCount: 2,
			pricedTurnsCount: 1,
			pricedTurnCoveragePct: 50,
		});
		expect(result.byPersona['neckbeard-s1']).toBeUndefined();
		expect(result.byPersona.neckbeard.auditedMetrics).toMatchObject({
			runsCount: 1,
			verifiedRunsCount: 1,
			totalAuditedVv: 4.5,
			verificationsPerformed: 0,
		});
		expect(result.byPersona.neckbeard.candidates[0]?.timestampMs).toBe(fixedNowMs);
		expect(result.byPersona.quantum_smith.auditedMetrics).toMatchObject({
			verifiedRunsCount: 1,
			totalAuditedVv: 3.0,
		});
		expect(result.byPersona.edgelord.auditedMetrics).toMatchObject({
			verificationsPerformed: 2,
			verifiedRunsCount: 0,
		});

		const emptyScoped = unifyCrewTelemetry({
			ledger,
			workspaceScope: 'current',
			workspaceHash: undefined,
			nowMs: fixedNowMs,
		});
		expect(Object.keys(emptyScoped.byPersona)).toHaveLength(0);
	});

	it('gates watched regulated workspaces, requires session ID for Tier C2 dedup, keeps uncounted fast_runs budgets, scopes Tier A/B slice dedup by workspace, excludes retried board slices from VV, and counts wave retry+reject waste once', () => {
		const fixedNowMs = 1_710_000_000_000;
		const ledger = makeLedger({
			withheldRegulatedWorkspaceHashes: ['ws-reg'],
			efforts: [
				makeEffort({
					effortId: 'eff-a',
					workspaceLabel: 'repo-a',
					workspaceHash: 'ws-a',
					budgetCapUsd: 20,
					spentUsd: 2,
					verifiedValueVv: 10,
					activePersona: 'neckbeard',
					activeHarness: 'claude',
					createdAtMs: fixedNowMs - 10_000,
					updatedAtMs: fixedNowMs - 1_000,
				}),
			],
			runs: [
				makeLedgerRun(
					{
						runId: 'run-fast-uncounted',
						effortId: 'eff-a',
						sliceId: 's-fast',
						startedAtMs: fixedNowMs - 9_000,
						endedAtMs: fixedNowMs - 8_000,
						workflowMode: 'fast',
					},
					fixedNowMs
				),
			],
			personaRunStats: [
				makeStat({
					statId: 1,
					idempotencyKey: 'k-a-p2a',
					effortId: 'eff-a',
					sliceId: 'P2-A',
					costUsd: 0.5,
					durationMs: 2_000,
					rawVerifiedValueVv: 6,
					effectiveVerifiedValueVv: 6,
					slicesVerified: 0,
					createdAtMs: fixedNowMs - 5_000,
				}),
			],
			fastRuns: [
				{
					fastRunId: 'fr-uncounted',
					effortId: 'eff-a',
					runId: 'run-fast-uncounted',
					personaId: 'neckbeard',
					route: 'go_fast',
					adoptionState: null,
					budgetSpentUsd: 3.0,
					createdAtMs: fixedNowMs - 8_000,
				},
			],
			harnessSessionsCache: [
				{
					sessionKey: 'sess-B',
					harnessType: 'claude',
					workspaceLabel: 'repo-a',
					workspaceHash: 'ws-a',
					effortId: null,
					attributedPersonas: ['hipster'],
					tokensInput: 2_000,
					tokensOutput: 500,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.25,
					updatedAtMs: fixedNowMs - 4_000,
				},
			],
		});

		const maestroStats = makeEmptyMaestroStats({
			attributedTurns: [
				makeAttributedTurn(
					{
						maestroTurnKey: 'm-sess-A',
						queryEventId: 'q-A',
						sessionId: 'sess-A',
						workspaceHash: 'ws-a',
						workspaceLabel: 'repo-a',
						personaId: 'hipster',
						attributionId: 'attr-A',
						startTimeMs: fixedNowMs - 6_000,
						durationMs: 1_000,
						tokensInput: 1_000,
						tokensOutput: 200,
						tokensCacheRead: 0,
						tokensCacheWrite: 0,
						costUsd: 0.1,
					},
					fixedNowMs
				),
			],
		});

		const result = unifyCrewTelemetry({
			ledger,
			maestroStats,
			workspaces: [
				{
					workspaceHash: 'ws-reg',
					workspaceLabel: 'classified-repo',
					waveTelemetry: [
						makeWaveEvent(
							{
								recordedAtMs: fixedNowMs - 3_000,
								flashmobSlug: 'secret-mob',
								sliceId: 'S-SEC',
								personaId: 'cipherpunk',
								tokensInput: 9_000,
								tokensOutput: 1_000,
								estimatedCostUsd: 4.0,
							},
							fixedNowMs
						),
					],
				},
				{
					workspaceHash: 'ws-b',
					workspaceLabel: 'repo-b',
					boards: [
						makeBoard('retried-board', {
							updatedAtMs: fixedNowMs - 2_000,
							roster: [
								{ handle: 'edgelord-w', role: 'worker', kind: 'worker' },
								{ handle: 'propellerhead-v', role: 'verifier', kind: 'verifier' },
							],
							briefs: {
								'edgelord-w': makeBrief('edgelord-w', 'edgelord', { ownedPaths: ['src/a.ts'] }),
							},
							posts: [
								makePost(2, 'propellerhead-v', 'edgelord-w', 'REJECTED: missing edge case', {
									verdict: 'reject',
								}),
								makePost(3, 'propellerhead-v', 'edgelord-w', 'PASS vv=7.5 signed_by=rainmaker', {
									explicitVvAward: { vv: 7.5, acceptedBy: 'rainmaker' },
								}),
							],
							reviewRoundsByWorker: { 'edgelord-w': 2 },
						}),
					],
					waveTelemetry: [
						makeWaveEvent(
							{
								recordedAtMs: fixedNowMs - 3_000,
								flashmobSlug: 'mob-b',
								sliceId: 'P2-A',
								checkerHandle: 'hipster',
								tokensInput: 800,
								tokensOutput: 200,
								estimatedCostUsd: 0.4,
							},
							fixedNowMs
						),
						makeWaveEvent(
							{
								recordedAtMs: fixedNowMs - 2_000,
								flashmobSlug: 'mob-b',
								waveNumber: 2,
								sliceId: 'RETRY-REJECT',
								personaId: 'storyteller',
								retryCount: 1,
								checkerVerdict: 'reject',
								tokensInput: 70,
								tokensOutput: 30,
								estimatedCostUsd: 0.05,
							},
							fixedNowMs
						),
					],
				},
			],
			allWorkspaces: true,
			nowMs: fixedNowMs,
		});

		expect(result.byPersona.cipherpunk).toBeUndefined();
		expect(result.byPersona.hipster.auditedMetrics).toMatchObject({
			grossTokens: 3_700,
			totalCostUsd: 0.35,
		});
		expect(result.reconciliation).toMatchObject({
			intraTierCDedupedSessions: 0,
			fastRunBudgetSpentUsd: 3.0,
		});
		expect(result.byPersona.neckbeard.auditedMetrics.totalCostUsd).toBe(3.9);
		expect(
			result.byPersona.neckbeard.candidates.find((c) => c.workspaceHash === 'ws-a')?.checkerHandle
		).toBeNull();
		expect(result.byPersona.edgelord.auditedMetrics).toMatchObject({
			verifiedRunsCount: 1,
			totalAuditedVv: 0,
		});
		expect(result.byPersona.storyteller.auditedMetrics.retryTokenWastePct).toBe(100);
	});

	it('requires counted Tier A stats for session coverage, binds board awards per slice once, omits unscoped unattributed in scoped views, and splits tokens by tier', () => {
		const fixedNowMs = 1_700_000_100_000;
		const uncoveredLedger = makeLedger({
			efforts: [
				makeEffort({
					effortId: 'eff-uncovered',
					workspaceHash: 'ws-a',
					workspaceHashResolved: true,
					workspaceLabel: 'repo-a',
					createdAtMs: fixedNowMs - 10_000,
					updatedAtMs: fixedNowMs - 1_000,
				}),
			],
			runs: [
				makeLedgerRun(
					{
						runId: 'run-empty-stats',
						effortId: 'eff-uncovered',
						harnessSessionRef: 'sess-tier-c-live',
						sliceId: null,
						startedAtMs: fixedNowMs - 5_000,
						endedAtMs: fixedNowMs - 4_000,
					},
					fixedNowMs
				),
			],
		});

		const result = unifyCrewTelemetry({
			ledger: uncoveredLedger,
			workspaces: [
				{
					workspaceHash: 'ws-a',
					workspaceLabel: 'repo-a',
					boards: [
						makeBoard('award-mob', {
							roster: [
								{ handle: 'neckbeard-s1', role: 'build', kind: 'worker' },
								{ handle: 'neckbeard-s2', role: 'build', kind: 'worker' },
								{ handle: 'edgelord-v', role: 'verify', kind: 'verifier' },
							],
							posts: [
								makePost(1, 'edgelord-v', 'neckbeard-s1', 'APPROVED vv=6.0 signed_by=rainmaker', {
									explicitVvAward: { vv: 6.0, acceptedBy: 'rainmaker' },
								}),
							],
							reviewRoundsByWorker: { 'neckbeard-s1': 1 },
						}),
					],
					waveTelemetry: [
						makeWaveEvent({
							recordedAtMs: fixedNowMs - 3_000,
							flashmobSlug: 'award-mob',
							sliceId: 'neckbeard-s1',
							checkerHandle: 'edgelord-v',
							tokensInput: 1000,
							tokensOutput: 200,
							estimatedCostUsd: 0.05,
						}),
						makeWaveEvent({
							recordedAtMs: fixedNowMs - 2_500,
							flashmobSlug: 'award-mob',
							waveNumber: 2,
							sliceId: 'neckbeard-s1',
							checkerHandle: 'edgelord-v',
							tokensInput: 300,
							tokensOutput: 100,
							estimatedCostUsd: 0.02,
						}),
						makeWaveEvent({
							recordedAtMs: fixedNowMs - 2_000,
							flashmobSlug: 'award-mob',
							sliceId: 'neckbeard-s2',
							checkerHandle: 'edgelord-v',
							tokensInput: 500,
							tokensOutput: 100,
							estimatedCostUsd: 0.03,
						}),
					],
				},
			],
			maestroStats: makeEmptyMaestroStats({
				attributedTurns: [
					makeAttributedTurn({
						maestroTurnKey: 'maestro::sess-tier-c-live::t1',
						queryEventId: 't1',
						sessionId: 'sess-tier-c-live',
						workspaceHash: 'ws-a',
						workspaceLabel: 'repo-a',
						personaId: 'hipster',
						attributionSource: 'wire_envelope',
						startTimeMs: fixedNowMs - 1_000,
						durationMs: 500,
						tokensInput: 700,
						tokensOutput: 300,
						tokensCacheRead: 0,
						tokensCacheWrite: 0,
						costUsd: 0.04,
					}),
				],
				unattributed: {
					...makeEmptyMaestroStats().unattributed,
					turnsCount: 5,
					totalTokens: 99_000,
					totalCostUsd: 4.5,
				},
			}),
			workspaceHash: 'ws-a',
			workspaceScope: 'current',
			nowMs: fixedNowMs,
		});

		expect(result.byPersona.hipster?.auditedMetrics.grossTokens).toBe(1000);
		expect(result.byPersona.neckbeard?.auditedMetrics.totalAuditedVv).toBe(6);
		expect(result.reconciliation).toMatchObject({
			suppressedDuplicateTokens: 0,
			totalAuditedVv: 6,
			unattributedTokens: 0,
			unattributedCostUsd: 0,
			tierATokens: 0,
			tierBTokens: 2200,
			tierCTokens: 1000,
			totalReconciledTokens: 3200,
		});
	});

	it('deduplicates namespaced Tier A localRunIds (tierA:<16-hex>:<statId>) and attaches gateLedgerBadge on auditedMetrics', () => {
		const fixedNowMs = Date.UTC(2026, 11, 12, 12, 0, 0);
		const ledger = makeLedger({
			efforts: [
				makeEffort({
					workspaceLabel: 'RepoA',
					workspaceHash: 'ws-a',
					workspaceHashResolved: true,
					tokensInput: 1000,
					tokensOutput: 500,
					verifiedValueVv: 18,
					activePersona: 'neckbeard',
					activeHarness: 'claude',
					createdAtMs: fixedNowMs - 20_000,
					updatedAtMs: fixedNowMs - 10_000,
				}),
			],
			personaRunStats: [
				makeStat({
					statId: 42,
					idempotencyKey: null,
					runId: 'run-1',
					sliceId: 'slice-1',
					costUsd: 0.25,
					cacheSavingsUsd: 0,
					durationMs: 2000,
					rawVerifiedValueVv: 18,
					effectiveVerifiedValueVv: 18,
					createdAtMs: fixedNowMs - 10_000,
				}),
			],
		});

		const result = unifyCrewTelemetry({
			ledger,
			localRuns: [
				makeLocalPersonaRun({
					localRunId: 'tierA:0123456789abcdef:42',
					taskId: 'run-1',
					workspaceHash: 'ws-a',
					workspaceLabel: 'RepoA',
					effortId: 'eff-1',
					effortLabel: 'Effort 1',
					flashmobSlug: null,
					sliceId: 'slice-1',
					summary: 'Core fix',
					sourceTier: 'A',
					tokensInput: 1000,
					tokensOutput: 500,
					costUsd: 0.25,
					verifiedValueVv: 18,
					durationMs: 2000,
					createdAtMs: fixedNowMs - 10_000,
				}),
			],
			nowMs: fixedNowMs,
		});

		expect(result.byPersona.neckbeard?.auditedMetrics).toMatchObject({
			totalAuditedVv: 18,
			runsCount: 1,
			gateLedgerBadge: 'BULLETPROOF',
		});
		expect(result.byPersona.neckbeard?.gateLedgerBadge).toBe('BULLETPROOF');
		expect(result.reconciliation.suppressedDuplicateTokens).toBe(1500);
	});
});
