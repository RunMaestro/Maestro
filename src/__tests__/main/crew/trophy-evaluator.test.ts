/**
 * Phase 7B Tests (`CP-08-02`): Evidence-Grounded Trophy Case Evaluator (`trophy-evaluator.ts`).
 *
 * Verifies all 5 canonical receipt-backed milestones, anti-gaming guards (Go Fast,
 * retry churn, unaccepted, self-certified, synthetic/zero-cost turns), `proofIds <= 25` cap,
 * poison rejection, and enclave compartment isolation.
 */

import { describe, expect, it } from 'vitest';
import { CREW_CANONICAL_TROPHY_IDS, TROPHY_MAX_PROOF_IDS } from '../../../shared/crew/constants';
import { evaluatePersonaTrophyCase } from '../../../main/crew/trophy-evaluator';
import type {
	CrewLedgerEffortRow,
	CrewLedgerPersonaStatRow,
	CrewLedgerSnapshot,
	CrewLedgerTeamRow,
} from '../../../main/crew/ingestors/crew-ledger-reader';

const NOW_MS = 1_750_000_000_000;

function makeEffort(overrides: Partial<CrewLedgerEffortRow> = {}): CrewLedgerEffortRow {
	return {
		effortId: 'eff-1',
		title: 'Core Effort',
		domain: 'eng',
		status: 'active',
		northStar: 'Deliver cleanly',
		workspaceLabel: 'maestro-app',
		workspaceHash: 'ws-1',
		budgetCapUsd: 200,
		spentUsd: 40,
		tokensInput: 100_000,
		tokensOutput: 20_000,
		tokensCacheRead: 500_000,
		cacheSavingsUsd: 35,
		verifiedValueVv: 150,
		activePersona: 'edgelord',
		activeHarness: 'claude',
		latestReleaseVersion: null,
		latestReleaseVerdict: null,
		teamId: null,
		enclaveId: null,
		createdAtMs: NOW_MS - 100_000,
		updatedAtMs: NOW_MS - 1_000,
		...overrides,
	};
}

function makeStat(overrides: Partial<CrewLedgerPersonaStatRow> = {}): CrewLedgerPersonaStatRow {
	return {
		statId: 1,
		idempotencyKey: null,
		effortId: 'eff-1',
		runId: null,
		personaId: 'edgelord',
		harnessType: 'claude',
		milestoneId: null,
		currentFocus: 'Audit slice',
		sliceId: 'slice-1',
		workflowMode: 'standard',
		tokensInput: 10_000,
		tokensOutput: 5_000,
		tokensCacheRead: 90_000, // 90% hit rate when input=10k, cacheWrite=0
		tokensCacheWrite: 0,
		costUsd: 1.25,
		cacheSavingsUsd: 1.5,
		durationMs: 5_000,
		latencyP95Ms: null,
		rawVerifiedValueVv: 12,
		effectiveVerifiedValueVv: 12,
		acceptedBy: 'executive',
		gatePassed: true,
		isRetryChurn: false,
		bloatCutUsd: 0,
		slicesVerified: 0,
		frictionRemoved: 0,
		vectorsBlocked: 0,
		openCriticalRisks: 0,
		createdAtMs: NOW_MS - 50_000,
		...overrides,
	};
}

function makeLedger(
	stats: CrewLedgerPersonaStatRow[],
	efforts: CrewLedgerEffortRow[] = [makeEffort()],
	teams: CrewLedgerTeamRow[] = []
): CrewLedgerSnapshot {
	return {
		ledgerStatus: 'connected',
		userVersion: 12,
		activeEnclaveId: null,
		regulatedEffortsWithheldCount: 0,
		teams,
		efforts,
		runs: [],
		personaRunStats: stats,
		fastRuns: [],
		teamContributions: [],
		canonDecisions: [],
		effortReleases: [],
		harnessSessionsCache: [],
		queriedAtMs: NOW_MS,
	};
}

describe('trophy-evaluator.ts (CP-08-02)', () => {
	it('evaluates exactly the 5 canonical receipt-backed trophies and caps proofIds <= 25', () => {
		// 30 clean verified priced runs with 90% cache hit, $1.50 savings each ($45 total),
		// 1 vector blocked each (30 total), $500 bloat cut each ($15,000 total).
		const stats = Array.from({ length: 30 }, (_, i) =>
			makeStat({
				statId: i + 1,
				sliceId: `clean-${i + 1}`,
				tokensInput: 10_000,
				tokensOutput: 5_000,
				tokensCacheRead: 90_000,
				costUsd: 1.5,
				cacheSavingsUsd: 1.5,
				vectorsBlocked: 1,
				bloatCutUsd: 500,
				effectiveVerifiedValueVv: i === 17 ? 25 : 8, // stat 18 has peak yield!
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

		const streak = tc.trophies.find((t) => t.trophyId === 'clean_sweep_streak')!;
		expect(streak.currentValue).toBe(30);
		expect(streak.proofIds).toHaveLength(25);
		expect(streak.totalQualifyingReceipts).toBe(30);

		const cache = tc.trophies.find((t) => t.trophyId === 'cache_whisperer')!;
		expect(cache.currentValue).toBe(90);
		expect(cache.proofIds).toHaveLength(25);

		const shield = tc.trophies.find((t) => t.trophyId === 'shield_wall')!;
		expect(shield.currentValue).toBe(30);

		const bloat = tc.trophies.find((t) => t.trophyId === 'bloat_slayer')!;
		expect(bloat.currentValue).toBe(15_000);

		const bestYield = tc.trophies.find((t) => t.trophyId === 'personal_best_yield')!;
		expect(bestYield.winningCanonicalId).toBe('ledger:stat:18');
		expect(bestYield.proofIds).toEqual(['ledger:stat:18']);
	});

	it('breaks clean_sweep_streak on retry churn or failed gates and strictly excludes Go Fast runs', () => {
		// 6 clean -> 1 retry churn -> 6 clean (max streak = 6 < 10)
		// plus 10 Go Fast runs that must be completely ignored!
		const stats: CrewLedgerPersonaStatRow[] = [
			...Array.from({ length: 6 }, (_, i) =>
				makeStat({
					statId: i + 1,
					sliceId: `s-${i + 1}`,
					createdAtMs: NOW_MS - 30_000 + i * 1000,
				})
			),
			makeStat({
				statId: 7,
				sliceId: 's-churn',
				isRetryChurn: true,
				gatePassed: false,
				acceptedBy: null,
				effectiveVerifiedValueVv: 0,
				createdAtMs: NOW_MS - 23_000,
			}),
			...Array.from({ length: 6 }, (_, i) =>
				makeStat({
					statId: 8 + i,
					sliceId: `s2-${i + 1}`,
					createdAtMs: NOW_MS - 20_000 + i * 1000,
				})
			),
			...Array.from({ length: 12 }, (_, i) =>
				makeStat({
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

		const tc = evaluatePersonaTrophyCase({
			personaId: 'edgelord',
			ledger: makeLedger(stats),
			workspaceHash: 'ws-1',
			nowMs: NOW_MS,
		});

		const streak = tc.trophies.find((t) => t.trophyId === 'clean_sweep_streak')!;
		expect(streak.unlocked).toBe(false);
		expect(streak.currentValue).toBe(6);

		// Go Fast vectorsBlocked and bloatCutUsd MUST NOT unlock Shield Wall or Bloat Slayer
		expect(tc.trophies.find((t) => t.trophyId === 'shield_wall')!.unlocked).toBe(false);
		expect(tc.trophies.find((t) => t.trophyId === 'bloat_slayer')!.unlocked).toBe(false);
	});

	it('blocks cache_whisperer anti-gaming (synthetic/zero-cost, unaccepted, self-certified)', () => {
		// 25 runs with zero costUsd -> excluded
		const zeroCostStats = Array.from({ length: 25 }, (_, i) =>
			makeStat({
				statId: i + 1,
				sliceId: `zero-${i}`,
				costUsd: 0,
				cacheSavingsUsd: 5.0,
				tokensCacheRead: 95_000,
			})
		);
		// 25 runs with acceptedBy === null -> excluded
		const unacceptedStats = Array.from({ length: 25 }, (_, i) =>
			makeStat({
				statId: 100 + i,
				sliceId: `unacc-${i}`,
				acceptedBy: null,
				costUsd: 2.0,
				cacheSavingsUsd: 5.0,
			})
		);
		// 25 runs where checker === persona (self-certified via wave telemetry) -> excluded
		const selfCertifiedStats = Array.from({ length: 25 }, (_, i) =>
			makeStat({
				statId: 200 + i,
				sliceId: `self-${i}`,
				costUsd: 2.0,
				cacheSavingsUsd: 5.0,
			})
		);

		const tc = evaluatePersonaTrophyCase({
			personaId: 'edgelord',
			ledger: makeLedger([...zeroCostStats, ...unacceptedStats, ...selfCertifiedStats]),
			workspaces: [
				{
					workspaceHash: 'ws-1',
					workspaceLabel: 'maestro-app',
					waveTelemetry: selfCertifiedStats.map((s) => ({
						recordedAtMs: s.createdAtMs,
						flashmobSlug: 'fm-self',
						waveNumber: 1,
						sliceId: s.sliceId!,
						personaId: 'edgelord',
						lane: 'audit',
						checkerHandle: 'edgelord', // self-certified!
						workerModelFamily: 'claude',
						checkerModelFamily: 'claude',
						latencyMs: 1000,
						retryCount: 0,
						checkerVerdict: 'pass',
						tokensInput: 10_000,
						tokensOutput: 5_000,
						tokensCacheRead: 90_000,
						estimatedCostUsd: 2.0,
						filesOwnedCount: 1,
					})),
				},
			],
			workspaceHash: 'ws-1',
			nowMs: NOW_MS,
		});

		const cache = tc.trophies.find((t) => t.trophyId === 'cache_whisperer')!;
		expect(cache.unlocked).toBe(false);
		expect(cache.totalQualifyingReceipts).toBe(0);
	});

	it('blocks personal_best_yield micro-slices (VV < 5.0), tiny-token spikes (< 1000), poisoned rows, and regulated enclaves', () => {
		const regulatedTeam: CrewLedgerTeamRow = {
			teamId: 'team-hipaa',
			displayName: 'Clinical PHI',
			compliancePosture: 'hipaa',
			enclaveId: 'enclave-phi',
			isRegulated: true,
			memberPersonaIds: ['edgelord'],
		};
		const regulatedEffort = makeEffort({
			effortId: 'eff-phi',
			workspaceHash: 'ws-phi',
			teamId: 'team-hipaa',
			enclaveId: 'enclave-phi',
		});

		const stats = [
			// Micro-slice VV = 4.9 (< 5.0 threshold)
			makeStat({ statId: 1, effectiveVerifiedValueVv: 4.9, tokensInput: 2_000, tokensOutput: 500 }),
			// Corrupted tiny-token spike (< 1000 billable tokens)
			makeStat({ statId: 2, effectiveVerifiedValueVv: 50, tokensInput: 100, tokensOutput: 50 }),
			// Poisoned NaN / year-9999
			makeStat({ statId: 3, effectiveVerifiedValueVv: Number.POSITIVE_INFINITY }),
			makeStat({ statId: 4, effectiveVerifiedValueVv: 50, createdAtMs: 253_402_300_799_000 }),
			// Regulated enclave run (must be withheld from commercial query)
			makeStat({
				statId: 5,
				effortId: 'eff-phi',
				effectiveVerifiedValueVv: 80,
				vectorsBlocked: 20,
			}),
		];

		const tc = evaluatePersonaTrophyCase({
			personaId: 'edgelord',
			ledger: makeLedger(stats, [makeEffort(), regulatedEffort], [regulatedTeam]),
			allWorkspaces: true,
			nowMs: NOW_MS,
		});

		expect(tc.scope.poisonedRowsRejectedCount).toBe(2);
		expect(tc.scope.regulatedRowsWithheldCount).toBeGreaterThanOrEqual(1);
		expect(tc.unlockedCount).toBe(0);
		expect(tc.trophies.find((t) => t.trophyId === 'personal_best_yield')!.unlocked).toBe(false);
		expect(tc.trophies.find((t) => t.trophyId === 'shield_wall')!.unlocked).toBe(false);
	});
});
