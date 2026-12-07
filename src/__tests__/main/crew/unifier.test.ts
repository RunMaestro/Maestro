import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CrewLedgerSnapshot } from '../../../main/crew/ingestors/crew-ledger-reader';
import type { TierCStatsSnapshot } from '../../../main/crew/ingestors/maestro-session-tap';
import {
	computeMergedActiveDurationMs,
	unifyCrewTelemetry,
	wilson95Ci,
} from '../../../main/crew/unifier';

function makeEmptyLedger(overrides: Partial<CrewLedgerSnapshot> = {}): CrewLedgerSnapshot {
	return {
		ledgerStatus: 'connected',
		userVersion: 5,
		activeEnclaveId: null,
		regulatedEffortsWithheldCount: 0,
		teams: [],
		efforts: [],
		runs: [],
		personaRunStats: [],
		fastRuns: [],
		teamContributions: [],
		canonDecisions: [],
		effortReleases: [],
		harnessSessionsCache: [],
		queriedAtMs: 1_700_000_000_000,
		...overrides,
	};
}

function makeEmptyMaestroStats(overrides: Partial<TierCStatsSnapshot> = {}): TierCStatsSnapshot {
	return {
		status: 'ok',
		attributedTurns: [],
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
			totalQueryEventsRead: 0,
			attributedTurnsCount: 0,
			unattributedTurnsCount: 0,
			totalTokens: 0,
			attributedTokens: 0,
			unattributedTokens: 0,
			totalCostUsd: 0,
			attributedCostUsd: 0,
			unattributedCostUsd: 0,
		},
		...overrides,
	};
}

describe('Crew Telemetry Unifier (3-tier + intra-Tier-C dedup & INV-14)', () => {
	it('deduplicates intra-Tier-C sessions between Maestro stats.db and Crew harness_sessions_cache (zero 2x inflation)', () => {
		const ledger = makeEmptyLedger({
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
					updatedAtMs: 1_700_000_100_000,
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
					updatedAtMs: 1_700_000_200_000,
				},
			],
		});

		const maestroStats = makeEmptyMaestroStats({
			attributedTurns: [
				{
					maestroTurnKey: 'maestro::sess-shared-1::q1',
					queryEventId: 'q1',
					sessionId: 'sess-shared-1',
					tabId: 'tab-1',
					workspaceHash: 'ws-1',
					workspaceLabel: 'Maestro',
					agentType: 'claude',
					source: 'user',
					personaId: 'neckbeard',
					attributionId: 'attr-1',
					attributionSource: 'slash_command',
					sourceTier: 'C',
					vvLabel: 'Unverified / Pending Gate',
					verifiedValueVv: 0,
					gatePassed: false,
					acceptedBy: null,
					startTimeMs: 1_700_000_050_000,
					durationMs: 3200,
					tokensInput: 10_000,
					tokensOutput: 2_000,
					tokensCacheRead: 5_000,
					tokensCacheWrite: 1_000,
					costUsd: 0.42,
					isPriced: true,
				},
			],
		});

		const result = unifyCrewTelemetry({ ledger, maestroStats, allWorkspaces: true });

		// Shared session counted ONCE (18,000 gross tokens, $0.42), NOT 2x (36,000 / $0.84)
		expect(result.byPersona.neckbeard.auditedMetrics.grossTokens).toBe(18_000);
		expect(result.byPersona.neckbeard.auditedMetrics.totalCostUsd).toBe(0.42);
		expect(result.byPersona.neckbeard.auditedMetrics.totalAuditedVv).toBe(0);
		expect(result.byPersona.neckbeard.gateLedgerBadge).toBe('UNVERIFIED');

		// Non-overlapping harness_sessions_cache entry preserved
		expect(result.byPersona.hipster.auditedMetrics.grossTokens).toBe(5_000);
		expect(result.byPersona.hipster.auditedMetrics.totalCostUsd).toBe(0.15);

		expect(result.reconciliation.intraTierCDedupedSessions).toBe(1);
		expect(result.reconciliation.suppressedDuplicateTokens).toBe(18_000);
		expect(result.reconciliation.totalReconciledTokens).toBe(23_000);
		expect(result.reconciliation.totalReconciledCostUsd).toBe(0.57);
	});

	it('deduplicates fast_runs.budget_spent_usd against runs(workflow_mode=fast) and enforces 0.0 VV', () => {
		const ledger = makeEmptyLedger({
			efforts: [
				{
					effortId: 'eff-1',
					title: 'Explore',
					domain: 'core',
					status: 'active',
					northStar: 'test',
					workspaceLabel: 'Maestro',
					workspaceHash: 'ws-1',
					budgetCapUsd: 10,
					spentUsd: 1.2,
					tokensInput: 0,
					tokensOutput: 0,
					tokensCacheRead: 0,
					cacheSavingsUsd: null,
					verifiedValueVv: 0,
					activePersona: null,
					activeHarness: null,
					latestReleaseVersion: null,
					latestReleaseVerdict: null,
					teamId: null,
					enclaveId: null,
					createdAtMs: 1_700_000_000_000,
					updatedAtMs: 1_700_000_100_000,
				},
			],
			runs: [
				{
					runId: 'run-fast-1',
					effortId: 'eff-1',
					personaId: 'neckbeard',
					harnessType: 'claude',
					harnessSessionRef: null,
					sliceId: 's-fast',
					status: 'completed',
					startedAtMs: 1_700_000_000_000,
					endedAtMs: 1_700_000_010_000,
					exitCode: 0,
					workflowMode: 'fast',
				},
			],
			personaRunStats: [
				{
					statId: 1,
					idempotencyKey: 'k-fast-1',
					effortId: 'eff-1',
					runId: 'run-fast-1',
					personaId: 'neckbeard',
					harnessType: 'claude',
					milestoneId: null,
					currentFocus: 'Go Fast spike',
					sliceId: 's-fast',
					workflowMode: 'fast',
					tokensInput: 5000,
					tokensOutput: 1000,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.35,
					cacheSavingsUsd: null,
					durationMs: 10_000,
					latencyP95Ms: null,
					rawVerifiedValueVv: 9.0,
					effectiveVerifiedValueVv: 0,
					acceptedBy: 'rainmaker',
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 0,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					openCriticalRisks: 0,
					createdAtMs: 1_700_000_010_000,
				},
			],
			fastRuns: [
				{
					fastRunId: 'fr-1',
					effortId: 'eff-1',
					runId: 'run-fast-1', // overlaps runs(workflow_mode='fast') -> deduped!
					personaId: 'neckbeard',
					route: 'go_fast',
					adoptionState: null,
					budgetSpentUsd: 0.35,
					createdAtMs: 1_700_000_010_000,
				},
				{
					fastRunId: 'fr-2',
					effortId: 'eff-1',
					runId: null, // unique standalone fast run -> counted once!
					personaId: 'neckbeard',
					route: 'go_fast',
					adoptionState: null,
					budgetSpentUsd: 0.25,
					createdAtMs: 1_700_000_020_000,
				},
			],
		});

		const result = unifyCrewTelemetry({ ledger, allWorkspaces: true });
		expect(result.byPersona.neckbeard.auditedMetrics.totalAuditedVv).toBe(0);
		expect(result.byPersona.neckbeard.auditedMetrics.totalCostUsd).toBe(0.6);
		expect(result.reconciliation.fastRunDedupedCount).toBe(1);
		expect(result.reconciliation.fastRunBudgetSpentUsd).toBe(0.25);
		expect(result.reconciliation.totalReconciledCostUsd).toBe(0.6);
	});

	it('keeps team_contributions strictly on fleet rollups and NEVER folds them into persona totalAuditedVv or VV/$', () => {
		const ledger = makeEmptyLedger({
			efforts: [
				{
					effortId: 'eff-1',
					title: 'Core Plugin',
					domain: 'core',
					status: 'active',
					northStar: 'ship',
					workspaceLabel: 'Maestro',
					workspaceHash: 'ws-1',
					budgetCapUsd: 20,
					spentUsd: 2,
					tokensInput: 10_000,
					tokensOutput: 5_000,
					tokensCacheRead: 0,
					cacheSavingsUsd: null,
					verifiedValueVv: 10,
					activePersona: 'neckbeard',
					activeHarness: 'claude',
					latestReleaseVersion: null,
					latestReleaseVerdict: null,
					teamId: null,
					enclaveId: null,
					createdAtMs: 1_700_000_000_000,
					updatedAtMs: 1_700_000_100_000,
				},
			],
			personaRunStats: [
				{
					statId: 10,
					idempotencyKey: 'stat-10',
					effortId: 'eff-1',
					runId: 'run-1',
					personaId: 'neckbeard',
					harnessType: 'claude',
					milestoneId: 'm1',
					currentFocus: 'Unifier',
					sliceId: 'P2-A',
					workflowMode: 'standard',
					tokensInput: 50_000,
					tokensOutput: 10_000,
					tokensCacheRead: 40_000,
					tokensCacheWrite: 0,
					costUsd: 2.0,
					cacheSavingsUsd: 0.4,
					durationMs: 60_000,
					latencyP95Ms: null,
					rawVerifiedValueVv: 10.0,
					effectiveVerifiedValueVv: 10.0,
					acceptedBy: 'rainmaker',
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 1,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					openCriticalRisks: 0,
					createdAtMs: 1_700_000_060_000,
				},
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
					createdAtMs: 1_700_000_070_000,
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
					createdAtMs: 1_700_000_080_000,
				},
			],
		});

		const result = unifyCrewTelemetry({ ledger, allWorkspaces: true });

		// Persona totalAuditedVv MUST remain 10.0 (NOT 35.0) and VV/$ = 5.0 (NOT 17.5)
		expect(result.byPersona.neckbeard.auditedMetrics.totalAuditedVv).toBe(10);
		expect(result.byPersona.neckbeard.auditedMetrics.vvPerUsd).toBe(5);
		expect(result.byPersona.neckbeard.gateLedgerBadge).toBe('BULLETPROOF');

		// Cross-team VV lives strictly on fleet reconciliation (and ignores rejected rows)
		expect(result.reconciliation.crossTeamVvGiven).toBe(25);
		expect(result.reconciliation.crossTeamVvReceived).toBe(25);
	});

	it('computes firstPassGateRatePct per unique slice with 95% Wilson CI and openCriticalRisks as latest-stat_id gauge over active efforts only', () => {
		const ledger = makeEmptyLedger({
			efforts: [
				{
					effortId: 'eff-active',
					title: 'Active Effort',
					domain: 'sec',
					status: 'active',
					northStar: 'harden',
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
					latestReleaseVersion: null,
					latestReleaseVerdict: null,
					teamId: null,
					enclaveId: null,
					createdAtMs: 1_700_000_000_000,
					updatedAtMs: 1_700_000_500_000,
				},
				{
					effortId: 'eff-archived',
					title: 'Archived Effort',
					domain: 'sec',
					status: 'shipped_verified',
					northStar: 'done',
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
					latestReleaseVersion: 'v1.0.0',
					latestReleaseVerdict: 'verified',
					teamId: null,
					enclaveId: null,
					createdAtMs: 1_699_000_000_000,
					updatedAtMs: 1_699_500_000_000,
				},
			],
			personaRunStats: [
				// Slice 1: passed first pass; openCriticalRisks initially 3
				{
					statId: 100,
					idempotencyKey: 'k1',
					effortId: 'eff-active',
					runId: 'r1',
					personaId: 'edgelord',
					harnessType: 'claude',
					milestoneId: null,
					currentFocus: 's1',
					sliceId: 'slice-1',
					workflowMode: 'standard',
					tokensInput: 1000,
					tokensOutput: 500,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.1,
					cacheSavingsUsd: null,
					durationMs: 1000,
					latencyP95Ms: null,
					rawVerifiedValueVv: 5,
					effectiveVerifiedValueVv: 5,
					acceptedBy: 'rainmaker',
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 1,
					frictionRemoved: 0,
					vectorsBlocked: 2,
					openCriticalRisks: 3,
					createdAtMs: 1_700_000_100_000,
				},
				// Slice 2 attempt 1: failed gate (openCriticalRisks = 2)
				{
					statId: 101,
					idempotencyKey: 'k2',
					effortId: 'eff-active',
					runId: 'r2',
					personaId: 'edgelord',
					harnessType: 'claude',
					milestoneId: null,
					currentFocus: 's2 fail',
					sliceId: 'slice-2',
					workflowMode: 'standard',
					tokensInput: 1000,
					tokensOutput: 500,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.1,
					cacheSavingsUsd: null,
					durationMs: 1200,
					latencyP95Ms: null,
					rawVerifiedValueVv: 0,
					effectiveVerifiedValueVv: 0,
					acceptedBy: null,
					gatePassed: false,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 0,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					openCriticalRisks: 2,
					createdAtMs: 1_700_000_200_000,
				},
				// Slice 2 attempt 2: retry pass -> latest stat_id for eff-active has openCriticalRisks = 1
				{
					statId: 102,
					idempotencyKey: 'k3',
					effortId: 'eff-active',
					runId: 'r3',
					personaId: 'edgelord',
					harnessType: 'claude',
					milestoneId: null,
					currentFocus: 's2 pass',
					sliceId: 'slice-2',
					workflowMode: 'standard',
					tokensInput: 1000,
					tokensOutput: 500,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.1,
					cacheSavingsUsd: null,
					durationMs: 900,
					latencyP95Ms: null,
					rawVerifiedValueVv: 4,
					effectiveVerifiedValueVv: 4,
					acceptedBy: 'rainmaker',
					gatePassed: true,
					isRetryChurn: true,
					bloatCutUsd: 0,
					slicesVerified: 1,
					frictionRemoved: 0,
					vectorsBlocked: 1,
					openCriticalRisks: 1,
					createdAtMs: 1_700_000_300_000,
				},
				// Archived effort with stale openCriticalRisks = 9 MUST NOT count in gauge!
				{
					statId: 200,
					idempotencyKey: 'k4',
					effortId: 'eff-archived',
					runId: 'r4',
					personaId: 'edgelord',
					harnessType: 'claude',
					milestoneId: null,
					currentFocus: 'archived',
					sliceId: 'slice-3',
					workflowMode: 'standard',
					tokensInput: 1000,
					tokensOutput: 500,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.1,
					cacheSavingsUsd: null,
					durationMs: 800,
					latencyP95Ms: null,
					rawVerifiedValueVv: 6,
					effectiveVerifiedValueVv: 6,
					acceptedBy: 'executive',
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 1,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					openCriticalRisks: 9,
					createdAtMs: 1_699_500_000_000,
				},
			],
		});

		const result = unifyCrewTelemetry({ ledger, allWorkspaces: true });
		const metrics = result.byPersona.edgelord.auditedMetrics;

		// 3 unique slices: slice-1 (pass), slice-2 (had failure + retry -> NOT first-pass), slice-3 (pass) => 2/3
		expect(metrics.firstPassGateEvaluatedCount).toBe(3);
		expect(metrics.firstPassGatePassedCount).toBe(2);
		expect(metrics.firstPassGateRatePct).toBeCloseTo(66.67, 1);
		expect(metrics.wilson95Ci).toEqual(wilson95Ci(2, 3));

		// Latest stat_id (102) on eff-active is 1 (NOT 3+2+1=6 and NOT +9 from archived!)
		expect(metrics.openCriticalRisks).toBe(1);
		expect(result.byPersona.edgelord.gateLedgerBadge).toBe('FAULT');

		// Retry churn run got 0.0 VV: only slice-1 (5) + slice-3 (6) = 11 VV
		expect(metrics.totalAuditedVv).toBe(11);
		// Latency p95 is gated when n < 20
		expect(metrics.latencyDistribution.sampleCount).toBe(4);
		expect(metrics.latencyDistribution.p50Ms).not.toBeNull();
		expect(metrics.latencyDistribution.p95Ms).toBeNull();
	});

	it('enforces default workspace scoping, enclave isolation, p95 n>=20 gating, and 25m active interval capping', () => {
		const stats = Array.from({ length: 22 }, (_, i) => ({
			statId: i + 1,
			idempotencyKey: `k-${i}`,
			effortId: i < 20 ? 'eff-ws1' : 'eff-ws2',
			runId: `r-${i}`,
			personaId: 'hipster',
			harnessType: 'claude',
			milestoneId: null,
			currentFocus: `task-${i}`,
			sliceId: `s-${i}`,
			workflowMode: 'standard' as const,
			tokensInput: 1000,
			tokensOutput: 500,
			tokensCacheRead: 500,
			tokensCacheWrite: 0,
			costUsd: 0.05,
			cacheSavingsUsd: 0.01,
			durationMs: (i + 1) * 1000,
			latencyP95Ms: null,
			rawVerifiedValueVv: 2,
			effectiveVerifiedValueVv: 2,
			acceptedBy: 'rainmaker' as const,
			gatePassed: true,
			isRetryChurn: false,
			bloatCutUsd: 0,
			slicesVerified: 1,
			frictionRemoved: 1,
			vectorsBlocked: 0,
			openCriticalRisks: 0,
			createdAtMs: 1_700_000_000_000 + i * 60_000,
		}));

		const ledger = makeEmptyLedger({
			efforts: [
				{
					effortId: 'eff-ws1',
					title: 'Workspace One',
					domain: 'ux',
					status: 'active',
					northStar: 'ux',
					workspaceLabel: 'AppOne',
					workspaceHash: 'ws-one',
					budgetCapUsd: null,
					spentUsd: null,
					tokensInput: 0,
					tokensOutput: 0,
					tokensCacheRead: 0,
					cacheSavingsUsd: null,
					verifiedValueVv: 40,
					activePersona: null,
					activeHarness: null,
					latestReleaseVersion: null,
					latestReleaseVerdict: null,
					teamId: null,
					enclaveId: null,
					createdAtMs: 1_700_000_000_000,
					updatedAtMs: 1_700_002_000_000,
				},
				{
					effortId: 'eff-ws2',
					title: 'Secret Enclave',
					domain: 'gov',
					status: 'active',
					northStar: 'classified',
					workspaceLabel: 'GovApp',
					workspaceHash: 'ws-two',
					budgetCapUsd: null,
					spentUsd: null,
					tokensInput: 0,
					tokensOutput: 0,
					tokensCacheRead: 0,
					cacheSavingsUsd: null,
					verifiedValueVv: 4,
					activePersona: null,
					activeHarness: null,
					latestReleaseVersion: null,
					latestReleaseVerdict: null,
					teamId: null,
					enclaveId: 'cmmc-enclave-1',
					createdAtMs: 1_700_000_000_000,
					updatedAtMs: 1_700_002_000_000,
				},
			],
			personaRunStats: stats,
		});

		// Default workspace scope ('ws-one') + commercial enclave (null)
		const scoped = unifyCrewTelemetry({ ledger, workspaceHash: 'ws-one' });
		const m = scoped.byPersona.hipster.auditedMetrics;
		expect(m.verifiedRunsCount).toBe(20);
		expect(m.sampleTier).toBe('established');
		expect(m.latencyDistribution.p95Ms).toBe(20_000);
		expect(scoped.reconciliation.regulatedEffortsWithheldCount).toBe(1);

		// Active duration merging caps gaps > 25 min
		const mergedMs = computeMergedActiveDurationMs([
			{ startMs: 1000, endMs: 11_000 }, // 10s
			{ startMs: 15_000, endMs: 25_000 }, // 4s gap (<25m) -> merged into [1000, 25000] = 24s
			{ startMs: 10_000_000, endMs: 10_010_000 }, // huge gap (>25m) -> separate 10s
		]);
		expect(mergedMs).toBe(34_000);
	});

	it('remains 100% Electron-free and dash-clean', () => {
		const source = readFileSync(resolve('src/main/crew/unifier.ts'), 'utf8');
		expect(source).not.toMatch(/\bfrom\s+['"]electron['"]/);
		expect(source).not.toMatch(/[\u2013\u2014]/);
	});
});
