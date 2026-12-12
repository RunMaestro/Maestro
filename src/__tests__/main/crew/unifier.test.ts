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
						{
							slug: 'public-release-audit',
							hasValidHeader: true,
							updatedAtMs: nowMs,
							roster: [
								{ handle: 'ux-experience', role: 'experience', kind: 'worker' },
								{ handle: 'code-architecture', role: 'implement', kind: 'worker' },
								{ handle: 'hipster-verifier', role: 'verify', kind: 'verifier' },
								{ handle: 'neckbeard-reviewer', role: 'verify', kind: 'verifier' },
							],
							briefs: {
								'ux-experience': {
									handle: 'ux-experience',
									personaName: 'Hipster',
									goal: 'Audit UX',
									ownedPaths: ['src/ui'],
									checkedPaths: [],
									mustNotTouchPaths: [],
									checksWorkers: [],
								},
								'code-architecture': {
									handle: 'code-architecture',
									personaName: 'NeckBeard',
									goal: 'Audit code',
									ownedPaths: ['src/core'],
									checkedPaths: [],
									mustNotTouchPaths: [],
									checksWorkers: [],
								},
								'hipster-verifier': {
									handle: 'hipster-verifier',
									personaName: 'Hipster',
									goal: 'Verify UX',
									ownedPaths: [],
									checkedPaths: ['src/ui'],
									mustNotTouchPaths: [],
									checksWorkers: ['ux-experience'],
								},
								'neckbeard-reviewer': {
									handle: 'neckbeard-reviewer',
									personaName: 'NeckBeard',
									goal: 'Verify code',
									ownedPaths: [],
									checkedPaths: ['src/core'],
									mustNotTouchPaths: [],
									checksWorkers: ['code-architecture'],
								},
							},
							posts: [
								{
									postNumber: 13,
									from: 'code-architecture',
									to: 'coordinator',
									body: 'NeckBeard round-1 audit complete.',
									wireTags: [],
									verdict: 'pass',
									explicitVvAward: null,
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
								{
									postNumber: 14,
									from: 'ux-experience',
									to: 'coordinator',
									body: 'Hipster UX audit complete: 9 bugs documented.',
									wireTags: [],
									verdict: 'info',
									explicitVvAward: null,
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
								{
									postNumber: 19,
									from: 'hipster-verifier',
									to: 'ux-experience',
									body: 'PASS WITH NOTES (round 1/3). Verified 9/9 UX bugs.',
									wireTags: [],
									verdict: 'pass',
									explicitVvAward: null,
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
								{
									postNumber: 22,
									from: 'code-architecture',
									to: 'neckbeard-reviewer',
									body: 'Round-2 fixes addressing reviewer notes.',
									wireTags: [],
									verdict: 'pass',
									explicitVvAward: null,
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
								{
									postNumber: 23,
									from: 'neckbeard-reviewer',
									to: 'code-architecture',
									body: 'APPROVED / PASS (round 2/3). All round-1 items closed.',
									wireTags: [],
									verdict: 'pass',
									explicitVvAward: null,
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
							],
							reviewRoundsByWorker: {
								'ux-experience': 1,
								'code-architecture': 2,
							},
							auditGates: {
								disjointOwnership: 'pass',
								verified1to4: 'pass',
								idempotentBoard: 'pass',
							},
							truncated: false,
							liveTailOnly: false,
							boardParseWarning: null,
							rawHtmlStrippedCount: 0,
							externalImagesBlockedCount: 0,
							plan: null,
						},
					],
				},
			],
		});

		const hp = unified.byPersona.hipster;
		expect(hp).toBeDefined();
		expect(hp.auditedMetrics.verifiedRunsCount).toBe(1);
		expect(hp.auditedMetrics.firstPassGateRatePct).toBe(100);
		expect(hp.auditedMetrics.specialtyCounters.slicesVerified).toBe(1);
		expect(hp.auditedMetrics.verificationsPerformed).toBe(1);
		expect(hp.auditedMetrics.totalAuditedVv).toBe(0);
		expect(hp.candidates).toHaveLength(1);
		expect(hp.candidates[0]?.vvTier).toBe('unscored_board_approved');
		expect(hp.candidates[0]?.timestampMs).toBe(nowMs);
		expect(hp.recentEfforts).toHaveLength(1);
		expect(hp.recentEfforts[0]?.projectName).toBe('carson-tool');

		// NeckBeard worker reply to neckbeard-reviewer must not create a duplicate slice; round 2/3 is not first-pass
		const nb = unified.byPersona.neckbeard;
		expect(nb).toBeDefined();
		expect(nb.auditedMetrics.runsCount).toBe(1);
		expect(nb.auditedMetrics.verifiedRunsCount).toBe(1);
		expect(nb.auditedMetrics.firstPassGateRatePct).toBe(0);
		expect(nb.auditedMetrics.firstPassGateEvaluatedCount).toBe(1);
		expect(nb.auditedMetrics.verificationsPerformed).toBe(1);
	});

	it('scopes Tier C2 harnessSessionsCache to targetWorkspaceHash, dedups Tier B board+localRuns without ghost IDs, preserves worker-to-verifier direction, resolves cipherpunk/DomainCraft IDs, excludes unpriced turns from pricedTurnsCount, and uses injected nowMs', () => {
		const fixedNowMs = 1_700_555_000_000;
		const ledger: CrewLedgerSnapshot = {
			ledgerStatus: 'connected',
			userVersion: 6,
			activeEnclaveId: null,
			regulatedEffortsWithheldCount: 0,
			teams: [],
			efforts: [
				{
					effortId: 'eff-a',
					title: 'Alpha Effort',
					domain: 'code',
					status: 'active',
					northStar: 'Ship alpha',
					workspaceLabel: 'alpha-repo',
					workspaceHash: 'ws-alpha',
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
					updatedAtMs: fixedNowMs - 10_000,
				},
			],
			runs: [],
			personaRunStats: [
				{
					statId: 501,
					idempotencyKey: 'stat-unpriced-1',
					effortId: 'eff-a',
					runId: null,
					personaId: 'hipster',
					harnessType: 'codex',
					milestoneId: null,
					currentFocus: 'Unpriced token turn',
					sliceId: 's-unpriced',
					workflowMode: 'standard',
					tokensInput: 8000,
					tokensOutput: 2000,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: null,
					cacheSavingsUsd: null,
					durationMs: 4000,
					latencyP95Ms: null,
					rawVerifiedValueVv: 2,
					effectiveVerifiedValueVv: 2,
					acceptedBy: 'rainmaker',
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 1,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					openCriticalRisks: 0,
					createdAtMs: fixedNowMs - 8000,
				},
				{
					statId: 502,
					idempotencyKey: 'stat-priced-1',
					effortId: 'eff-a',
					runId: null,
					personaId: 'hipster',
					harnessType: 'claude',
					milestoneId: null,
					currentFocus: 'Priced turn',
					sliceId: 's-priced',
					workflowMode: 'standard',
					tokensInput: 4000,
					tokensOutput: 1000,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.12,
					cacheSavingsUsd: null,
					durationMs: 3000,
					latencyP95Ms: null,
					rawVerifiedValueVv: 3,
					effectiveVerifiedValueVv: 3,
					acceptedBy: 'rainmaker',
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 1,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					openCriticalRisks: 0,
					createdAtMs: fixedNowMs - 6000,
				},
			],
			fastRuns: [],
			teamContributions: [],
			canonDecisions: [],
			effortReleases: [],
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
			queriedAtMs: fixedNowMs,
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
						{
							slug: 'pqc-sprint',
							hasValidHeader: true,
							updatedAtMs: 0,
							roster: [
								{ handle: 'NeckBeard-S1', role: 'implement', kind: 'worker' },
								{ handle: 'quantum_smith-s1', role: 'domain', kind: 'worker' },
								{ handle: 'edgelord', role: 'verify', kind: 'verifier' },
							],
							briefs: {
								'NeckBeard-S1': {
									handle: 'NeckBeard-S1',
									personaName: 'NeckBeard',
									goal: 'Core work',
									ownedPaths: ['src/core.ts'],
									checkedPaths: [],
									mustNotTouchPaths: [],
									checksWorkers: [],
								},
								'quantum_smith-s1': {
									handle: 'quantum_smith-s1',
									personaName: 'QuantumSmith',
									goal: 'Lattice math',
									ownedPaths: ['src/pqc.ts'],
									checkedPaths: [],
									mustNotTouchPaths: [],
									checksWorkers: [],
								},
								edgelord: {
									handle: 'edgelord',
									personaName: 'EdgeLord',
									goal: 'Verify slices',
									ownedPaths: [],
									checkedPaths: ['src/core.ts', 'src/pqc.ts'],
									mustNotTouchPaths: [],
									checksWorkers: ['NeckBeard-S1', 'quantum_smith-s1'],
								},
							},
							posts: [
								// Worker -> verifier handoff with PASS text must NOT be inverted into a review of edgelord!
								{
									postNumber: 4,
									from: 'NeckBeard-S1',
									to: 'edgelord',
									body: 'All unit tests PASS. Ready for review.',
									wireTags: [],
									verdict: 'pass',
									explicitVvAward: null,
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
								// Verifier -> worker approval with explicit VV
								{
									postNumber: 5,
									from: 'edgelord',
									to: 'NeckBeard-S1',
									body: 'APPROVED vv=4.5 signed_by=rainmaker',
									wireTags: [],
									verdict: 'pass',
									explicitVvAward: { vv: 4.5, acceptedBy: 'rainmaker' },
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
								{
									postNumber: 6,
									from: 'edgelord',
									to: 'quantum_smith-s1',
									body: 'APPROVED vv=3.0 signed_by=rainmaker',
									wireTags: [],
									verdict: 'pass',
									explicitVvAward: { vv: 3.0, acceptedBy: 'rainmaker' },
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
							],
							reviewRoundsByWorker: { 'NeckBeard-S1': 1, 'quantum_smith-s1': 1 },
							auditGates: {
								disjointOwnership: 'pass',
								verified1to4: 'pass',
								idempotentBoard: 'pass',
							},
							truncated: false,
							liveTailOnly: false,
							boardParseWarning: null,
							rawHtmlStrippedCount: 0,
							externalImagesBlockedCount: 0,
							plan: null,
						},
					],
				},
			],
			localRuns: [
				// Canonical Tier B localRun matching post 5 -> MUST be deduplicated!
				{
					localRunId: 'tierB:board:ws-alpha:pqc-sprint:p5:neckbeard',
					taskId: 'ws-alpha:pqc-sprint',
					idempotencyKey: 'tierB:board:ws-alpha:pqc-sprint:p5:neckbeard',
					personaId: 'neckbeard',
					workspaceHash: 'ws-alpha',
					workspaceLabel: 'alpha-repo',
					effortId: 'flashmob:pqc-sprint',
					effortLabel: 'pqc-sprint',
					flashmobSlug: 'pqc-sprint',
					sliceId: 'neckbeard-s1',
					summary: 'APPROVED',
					sourceTier: 'B',
					workflowMode: 'standard',
					acceptedBy: 'rainmaker',
					tokensInput: 0,
					tokensOutput: 0,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: null,
					durationMs: 0,
					verifiedValueVv: 4.5,
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 1,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					invariantsLocked: 0,
					rootCausesResolved: 0,
					liveGlassProofs: 0,
					openCriticalRisks: 0,
					receiptsJson: '[]',
					createdAtMs: fixedNowMs - 2000,
				},
				// Legacy ghost-ID localRun for post 5 -> MUST ALSO be suppressed (no ghost persona)!
				{
					localRunId: 'tierB:board:ws-alpha:pqc-sprint:p5:neckbeard-s1',
					taskId: 'ws-alpha:pqc-sprint',
					idempotencyKey: 'tierB:board:ws-alpha:pqc-sprint:p5:neckbeard-s1',
					personaId: 'neckbeard-s1',
					workspaceHash: 'ws-alpha',
					workspaceLabel: 'alpha-repo',
					effortId: 'flashmob:pqc-sprint',
					effortLabel: 'pqc-sprint',
					flashmobSlug: 'pqc-sprint',
					sliceId: 'neckbeard-s1',
					summary: 'APPROVED',
					sourceTier: 'B',
					workflowMode: 'standard',
					acceptedBy: 'rainmaker',
					tokensInput: 0,
					tokensOutput: 0,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: null,
					durationMs: 0,
					verifiedValueVv: 4.5,
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 1,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					invariantsLocked: 0,
					rootCausesResolved: 0,
					liveGlassProofs: 0,
					openCriticalRisks: 0,
					receiptsJson: '[]',
					createdAtMs: fixedNowMs - 2000,
				},
			],
		});

		// (a) Tier C2 harnessSessionsCache filtered strictly to ws-alpha (ws-beta 99k tokens / $9.99 excluded)
		const cp = result.byPersona.cipherpunk;
		expect(cp).toBeDefined();
		expect(cp.auditedMetrics.grossTokens).toBe(6000);
		expect(cp.auditedMetrics.totalCostUsd).toBeNull();
		// (e) Unpriced Tier C2 token-only turn must NOT count as priced!
		expect(cp.auditedMetrics.pricedTurnsCount).toBe(0);
		expect(cp.auditedMetrics.pricedTurnCoveragePct).toBe(0);

		// (e) Tier A unpriced turn excluded from pricedTurnsCount (1 of 2 turns priced -> 50%)
		const hp = result.byPersona.hipster;
		expect(hp.auditedMetrics.totalTurnsCount).toBe(2);
		expect(hp.auditedMetrics.pricedTurnsCount).toBe(1);
		expect(hp.auditedMetrics.pricedTurnCoveragePct).toBe(50);

		// (b) Exact single-counted VV/slices for neckbeard & custom DomainCraft quantum_smith, zero ghost IDs
		expect(result.byPersona['neckbeard-s1']).toBeUndefined();
		const nb = result.byPersona.neckbeard;
		expect(nb.auditedMetrics.runsCount).toBe(1);
		expect(nb.auditedMetrics.verifiedRunsCount).toBe(1);
		expect(nb.auditedMetrics.totalAuditedVv).toBe(4.5);
		expect(nb.auditedMetrics.verificationsPerformed).toBe(0);
		// Deterministic nowMs used when board.updatedAtMs === 0
		expect(nb.candidates[0]?.timestampMs).toBe(fixedNowMs);

		const qs = result.byPersona.quantum_smith;
		expect(qs).toBeDefined();
		expect(qs.auditedMetrics.verifiedRunsCount).toBe(1);
		expect(qs.auditedMetrics.totalAuditedVv).toBe(3.0);

		// Worker-to-verifier handoff did NOT turn edgelord into a verified worker slice; edgelord performed 2 verifications
		const el = result.byPersona.edgelord;
		expect(el.auditedMetrics.verificationsPerformed).toBe(2);
		expect(el.auditedMetrics.verifiedRunsCount).toBe(0);

		// (a) Failing closed when workspaceScope === 'current' and workspaceHash is omitted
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
		const ledger = makeEmptyLedger({
			withheldRegulatedWorkspaceHashes: ['ws-reg'],
			efforts: [
				{
					effortId: 'eff-a',
					title: 'Workspace A Effort',
					domain: 'core',
					status: 'active',
					northStar: 'Ship A',
					workspaceLabel: 'repo-a',
					workspaceHash: 'ws-a',
					budgetCapUsd: 20,
					spentUsd: 2,
					tokensInput: 0,
					tokensOutput: 0,
					tokensCacheRead: 0,
					cacheSavingsUsd: null,
					verifiedValueVv: 10,
					activePersona: 'neckbeard',
					activeHarness: 'claude',
					latestReleaseVersion: null,
					latestReleaseVerdict: null,
					teamId: null,
					enclaveId: null,
					createdAtMs: fixedNowMs - 10_000,
					updatedAtMs: fixedNowMs - 1_000,
				},
			],
			runs: [
				{
					runId: 'run-fast-uncounted',
					effortId: 'eff-a',
					personaId: 'neckbeard',
					harnessType: 'claude',
					harnessSessionRef: null,
					sliceId: 's-fast',
					status: 'completed',
					startedAtMs: fixedNowMs - 9_000,
					endedAtMs: fixedNowMs - 8_000,
					exitCode: 0,
					workflowMode: 'fast',
				},
			],
			personaRunStats: [
				{
					statId: 1,
					idempotencyKey: 'k-a-p2a',
					effortId: 'eff-a',
					runId: null,
					personaId: 'neckbeard',
					harnessType: 'claude',
					milestoneId: null,
					currentFocus: 'P2-A in ws-a',
					sliceId: 'P2-A',
					workflowMode: 'standard',
					tokensInput: 1_000,
					tokensOutput: 500,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.5,
					cacheSavingsUsd: null,
					durationMs: 2_000,
					latencyP95Ms: null,
					rawVerifiedValueVv: 6,
					effectiveVerifiedValueVv: 6,
					acceptedBy: 'rainmaker',
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 0,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					openCriticalRisks: 0,
					createdAtMs: fixedNowMs - 5_000,
				},
			],
			// fast_runs linked to run-fast-uncounted (which has NO counted personaRunStats cost!) -> MUST count $3.00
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
			// Tier C2 session B shares harness/workspace/persona with Maestro session A, but has a DIFFERENT sessionKey -> MUST NOT drop!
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
				{
					maestroTurnKey: 'm-sess-A',
					queryEventId: 'q-A',
					sessionId: 'sess-A',
					tabId: 'tab-1',
					workspaceHash: 'ws-a',
					workspaceLabel: 'repo-a',
					agentType: 'claude',
					source: 'user',
					personaId: 'hipster',
					attributionId: 'attr-A',
					attributionSource: 'slash_command',
					sourceTier: 'C',
					vvLabel: 'Unverified / Pending Gate',
					verifiedValueVv: 0,
					gatePassed: false,
					acceptedBy: null,
					startTimeMs: fixedNowMs - 6_000,
					durationMs: 1_000,
					tokensInput: 1_000,
					tokensOutput: 200,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.1,
					isPriced: true,
				},
			],
		});

		const result = unifyCrewTelemetry({
			ledger,
			maestroStats,
			workspaces: [
				// Regulated workspace withheld by ledger -> MUST be excluded from commercial all-workspaces report!
				{
					workspaceHash: 'ws-reg',
					workspaceLabel: 'classified-repo',
					waveTelemetry: [
						{
							recordedAtMs: fixedNowMs - 3_000,
							flashmobSlug: 'secret-mob',
							waveNumber: 1,
							sliceId: 'S-SEC',
							personaId: 'cipherpunk',
							lane: 'build',
							checkerHandle: 'edgelord',
							workerModelFamily: 'claude',
							checkerModelFamily: 'openai',
							latencyMs: 1_000,
							retryCount: 0,
							checkerVerdict: 'pass',
							tokensInput: 9_000,
							tokensOutput: 1_000,
							tokensCacheRead: 0,
							estimatedCostUsd: 4.0,
							filesOwnedCount: 1,
						},
					],
				},
				// Workspace B has its own P2-A wave (must NOT be suppressed by ws-a's P2-A or enrich ws-a's candidate)
				// AND a retry+reject wave event (billable tokens counted ONCE as waste, not 200%)
				// AND a retried standalone board slice with signed VV tag (must yield 0.0 VV!)
				{
					workspaceHash: 'ws-b',
					workspaceLabel: 'repo-b',
					boards: [
						{
							slug: 'retried-board',
							boardPath: 'board.md',
							planPath: null,
							plan: {
								slug: 'retried-board',
								title: 'Retried Feature',
								goal: 'Test',
								waves: 1,
							},
							roster: [
								{ handle: 'edgelord-w', role: 'worker', kind: 'worker' },
								{ handle: 'propellerhead-v', role: 'verifier', kind: 'verifier' },
							],
							briefs: {
								'edgelord-w': {
									handle: 'edgelord-w',
									personaName: 'edgelord',
									goal: 'Fix bug',
									ownedPaths: ['src/a.ts'],
									checkedPaths: [],
									mustNotTouchPaths: [],
									checksWorkers: [],
								},
							},
							posts: [
								{
									postNumber: 2,
									from: 'propellerhead-v',
									to: 'edgelord-w',
									body: 'REJECTED: missing edge case',
									wireTags: [],
									verdict: 'reject',
									explicitVvAward: null,
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
								{
									postNumber: 3,
									from: 'propellerhead-v',
									to: 'edgelord-w',
									body: 'PASS vv=7.5 signed_by=rainmaker',
									wireTags: [],
									verdict: 'pass',
									explicitVvAward: { vv: 7.5, acceptedBy: 'rainmaker' },
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
							],
							reviewRoundsByWorker: { 'edgelord-w': 2 },
							pushbacks: [],
							auditGates: {
								disjointOwnership: 'pass',
								verified1to4: 'pass',
								idempotentBoard: 'pass',
							},
							updatedAtMs: fixedNowMs - 2_000,
							truncatedToLiveTail: false,
							warnings: [],
						},
					],
					waveTelemetry: [
						{
							recordedAtMs: fixedNowMs - 3_000,
							flashmobSlug: 'mob-b',
							waveNumber: 1,
							sliceId: 'P2-A',
							personaId: 'neckbeard',
							lane: 'build',
							checkerHandle: 'hipster',
							workerModelFamily: 'claude',
							checkerModelFamily: 'openai',
							latencyMs: 1_000,
							retryCount: 0,
							checkerVerdict: 'pass',
							tokensInput: 800,
							tokensOutput: 200,
							tokensCacheRead: 0,
							estimatedCostUsd: 0.4,
							filesOwnedCount: 1,
						},
						{
							recordedAtMs: fixedNowMs - 2_000,
							flashmobSlug: 'mob-b',
							waveNumber: 2,
							sliceId: 'RETRY-REJECT',
							personaId: 'storyteller',
							lane: 'build',
							checkerHandle: 'edgelord',
							workerModelFamily: 'claude',
							checkerModelFamily: 'openai',
							latencyMs: 1_000,
							retryCount: 1,
							checkerVerdict: 'reject',
							tokensInput: 70,
							tokensOutput: 30,
							tokensCacheRead: 0,
							estimatedCostUsd: 0.05,
							filesOwnedCount: 1,
						},
					],
				},
			],
			allWorkspaces: true,
			nowMs: fixedNowMs,
		});

		// 1. Regulated watched workspace excluded
		expect(result.byPersona.cipherpunk).toBeUndefined();
		// 2. Session B NOT dropped by Session A
		expect(result.byPersona.hipster.auditedMetrics.grossTokens).toBe(3_700);
		expect(result.byPersona.hipster.auditedMetrics.totalCostUsd).toBe(0.35);
		expect(result.reconciliation.intraTierCDedupedSessions).toBe(0);
		// 3. Uncounted fast_runs budget ($3.00) counted, NOT suppressed; ws-b P2-A ($0.40) also preserved (NOT suppressed by ws-a)
		expect(result.reconciliation.fastRunBudgetSpentUsd).toBe(3.0);
		expect(result.byPersona.neckbeard.auditedMetrics.totalCostUsd).toBe(3.9);
		const wsACand = result.byPersona.neckbeard.candidates.find((c) => c.workspaceHash === 'ws-a');
		expect(wsACand?.checkerHandle).toBeNull();
		// 4. Retried standalone board slice keeps verification/retry history but yields 0.0 audited VV
		expect(result.byPersona.edgelord.auditedMetrics.verifiedRunsCount).toBe(1);
		expect(result.byPersona.edgelord.auditedMetrics.totalAuditedVv).toBe(0);
		// 5. Wave retry+reject counts 100 billable tokens ONCE as retry waste (100%, never 200%)
		expect(result.byPersona.storyteller.auditedMetrics.retryTokenWastePct).toBe(100);
	});

	it('requires counted Tier A stats for session coverage, binds board awards per slice once, omits unscoped unattributed in scoped views, and splits tokens by tier', () => {
		const fixedNowMs = 1_700_000_100_000;

		// 1. A ledger run naming a Maestro session with NO counted personaRunStats must NOT suppress Tier C
		const uncoveredLedger: CrewLedgerSnapshot = makeEmptyLedger({
			efforts: [
				{
					effortId: 'eff-uncovered',
					title: 'Uncovered Run Effort',
					status: 'active',
					workspaceHash: 'ws-a',
					workspaceHashResolved: true,
					workspaceLabel: 'repo-a',
					teamId: null,
					enclaveId: null,
					createdAtMs: fixedNowMs - 10_000,
					updatedAtMs: fixedNowMs - 1_000,
				},
			],
			runs: [
				{
					runId: 'run-empty-stats',
					effortId: 'eff-uncovered',
					personaId: 'neckbeard',
					workflowMode: 'standard',
					harnessType: 'claude',
					harnessSessionRef: 'sess-tier-c-live',
					sliceId: null,
					startedAtMs: fixedNowMs - 5_000,
					endedAtMs: fixedNowMs - 4_000,
				},
			],
			personaRunStats: [],
		});

		const result = unifyCrewTelemetry({
			ledger: uncoveredLedger,
			workspaces: [
				{
					workspaceHash: 'ws-a',
					workspaceLabel: 'repo-a',
					boards: [
						{
							slug: 'award-mob',
							hasValidHeader: true,
							roster: [
								{ handle: 'neckbeard-s1', role: 'build', kind: 'worker' },
								{ handle: 'neckbeard-s2', role: 'build', kind: 'worker' },
								{ handle: 'edgelord-v', role: 'verify', kind: 'verifier' },
							],
							briefs: {},
							posts: [
								{
									postNumber: 1,
									from: 'edgelord-v',
									to: 'neckbeard-s1',
									body: 'APPROVED vv=6.0 signed_by=rainmaker',
									wireTags: [],
									verdict: 'pass',
									explicitVvAward: { vv: 6.0, acceptedBy: 'rainmaker' },
									rawHtmlStrippedCount: 0,
									externalImagesBlockedCount: 0,
								},
							],
							reviewRoundsByWorker: { 'neckbeard-s1': 1 },
							auditGates: {
								disjointOwnership: 'pass',
								verified1to4: 'pass',
								idempotentBoard: 'pass',
							},
							truncated: false,
							liveTailOnly: false,
							boardParseWarning: null,
							rawHtmlStrippedCount: 0,
							externalImagesBlockedCount: 0,
							plan: null,
						},
					],
					waveTelemetry: [
						{
							recordedAtMs: fixedNowMs - 3_000,
							flashmobSlug: 'award-mob',
							waveNumber: 1,
							sliceId: 'neckbeard-s1',
							personaId: 'neckbeard',
							lane: 'build',
							checkerHandle: 'edgelord-v',
							workerModelFamily: 'claude',
							checkerModelFamily: 'openai',
							latencyMs: 500,
							retryCount: 0,
							checkerVerdict: 'pass',
							tokensInput: 1000,
							tokensOutput: 200,
							tokensCacheRead: 0,
							estimatedCostUsd: 0.05,
							filesOwnedCount: 1,
						},
						// Second clean wave row for the same slice must NOT count the same board award twice
						{
							recordedAtMs: fixedNowMs - 2_500,
							flashmobSlug: 'award-mob',
							waveNumber: 2,
							sliceId: 'neckbeard-s1',
							personaId: 'neckbeard',
							lane: 'build',
							checkerHandle: 'edgelord-v',
							workerModelFamily: 'claude',
							checkerModelFamily: 'openai',
							latencyMs: 400,
							retryCount: 0,
							checkerVerdict: 'pass',
							tokensInput: 300,
							tokensOutput: 100,
							tokensCacheRead: 0,
							estimatedCostUsd: 0.02,
							filesOwnedCount: 1,
						},
						// Distinct slice by the same persona without its own award gets 0.0 VV
						{
							recordedAtMs: fixedNowMs - 2_000,
							flashmobSlug: 'award-mob',
							waveNumber: 1,
							sliceId: 'neckbeard-s2',
							personaId: 'neckbeard',
							lane: 'build',
							checkerHandle: 'edgelord-v',
							workerModelFamily: 'claude',
							checkerModelFamily: 'openai',
							latencyMs: 500,
							retryCount: 0,
							checkerVerdict: 'pass',
							tokensInput: 500,
							tokensOutput: 100,
							tokensCacheRead: 0,
							estimatedCostUsd: 0.03,
							filesOwnedCount: 1,
						},
					],
				},
			],
			maestroStats: makeEmptyMaestroStats({
				attributedTurns: [
					{
						maestroTurnKey: 'maestro::sess-tier-c-live::t1',
						queryEventId: 't1',
						sessionId: 'sess-tier-c-live',
						tabId: 'tab-1',
						workspaceHash: 'ws-a',
						workspaceLabel: 'repo-a',
						agentType: 'claude',
						source: 'user',
						personaId: 'hipster',
						attributionId: 'attr-1',
						attributionSource: 'wire_envelope',
						sourceTier: 'C',
						vvLabel: 'Unverified / Pending Gate',
						verifiedValueVv: 0,
						gatePassed: false,
						acceptedBy: null,
						startTimeMs: fixedNowMs - 1_000,
						durationMs: 500,
						tokensInput: 700,
						tokensOutput: 300,
						tokensCacheRead: 0,
						tokensCacheWrite: 0,
						costUsd: 0.04,
						isPriced: true,
					},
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

		// Tier C turn was NOT suppressed by the stat-less Tier A run
		expect(result.byPersona.hipster?.auditedMetrics.grossTokens).toBe(1000);
		expect(result.reconciliation.suppressedDuplicateTokens).toBe(0);

		// Signed board award (6.0 VV) counted ONCE for neckbeard-s1 only (NOT 12.0 or 18.0)
		expect(result.byPersona.neckbeard?.auditedMetrics.totalAuditedVv).toBe(6);
		expect(result.reconciliation.totalAuditedVv).toBe(6);

		// Unscoped unattributed aggregate is NOT leaked into workspace-scoped reconciliation
		expect(result.reconciliation.unattributedTokens).toBe(0);
		expect(result.reconciliation.unattributedCostUsd).toBe(0);

		// Per-tier tokens accurately reflect Tier A = 0, Tier B = 2200, Tier C = 1000
		expect(result.reconciliation.tierATokens).toBe(0);
		expect(result.reconciliation.tierBTokens).toBe(2200);
		expect(result.reconciliation.tierCTokens).toBe(1000);
		expect(result.reconciliation.totalReconciledTokens).toBe(3200);
	});

	it('deduplicates namespaced Tier A localRunIds (tierA:<16-hex>:<statId>) and attaches gateLedgerBadge on auditedMetrics', () => {
		const fixedNowMs = Date.UTC(2026, 11, 12, 12, 0, 0);
		const ledger = makeEmptyLedger({
			efforts: [
				{
					effortId: 'eff-1',
					title: 'Effort 1',
					domain: 'core',
					status: 'active',
					northStar: 'Ship',
					workspaceLabel: 'RepoA',
					workspaceHash: 'ws-a',
					workspaceHashResolved: true,
					budgetCapUsd: null,
					spentUsd: null,
					tokensInput: 1000,
					tokensOutput: 500,
					tokensCacheRead: 0,
					cacheSavingsUsd: 0,
					verifiedValueVv: 18,
					activePersona: 'neckbeard',
					activeHarness: 'claude',
					latestReleaseVersion: null,
					latestReleaseVerdict: null,
					teamId: null,
					enclaveId: null,
					createdAtMs: fixedNowMs - 20_000,
					updatedAtMs: fixedNowMs - 10_000,
				},
			],
			personaRunStats: [
				{
					statId: 42,
					idempotencyKey: null,
					effortId: 'eff-1',
					runId: 'run-1',
					personaId: 'neckbeard',
					harnessType: 'claude',
					milestoneId: null,
					currentFocus: 'Core fix',
					sliceId: 'slice-1',
					workflowMode: 'standard',
					tokensInput: 1000,
					tokensOutput: 500,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.25,
					cacheSavingsUsd: 0,
					durationMs: 2000,
					latencyP95Ms: null,
					rawVerifiedValueVv: 18,
					effectiveVerifiedValueVv: 18,
					acceptedBy: 'rainmaker',
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 1,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					openCriticalRisks: 0,
					createdAtMs: fixedNowMs - 10_000,
				},
			],
		});

		const result = unifyCrewTelemetry({
			ledger,
			localRuns: [
				{
					localRunId: 'tierA:0123456789abcdef:42',
					taskId: 'run-1',
					idempotencyKey: 'tierA:0123456789abcdef:42',
					personaId: 'neckbeard',
					enclaveId: null,
					workspaceHash: 'ws-a',
					workspaceLabel: 'RepoA',
					effortId: 'eff-1',
					effortLabel: 'Effort 1',
					flashmobSlug: null,
					sliceId: 'slice-1',
					summary: 'Core fix',
					sourceTier: 'A',
					harnessType: 'claude',
					tokensInput: 1000,
					tokensOutput: 500,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: 0.25,
					verifiedValueVv: 18,
					gatePassed: true,
					isRetryChurn: false,
					durationMs: 2000,
					createdAtMs: fixedNowMs - 10_000,
					updatedAtMs: fixedNowMs - 9_000,
				},
			],
			nowMs: fixedNowMs,
		});

		expect(result.byPersona.neckbeard?.auditedMetrics.totalAuditedVv).toBe(18);
		expect(result.byPersona.neckbeard?.auditedMetrics.runsCount).toBe(1);
		expect(result.byPersona.neckbeard?.gateLedgerBadge).toBe('BULLETPROOF');
		expect(result.byPersona.neckbeard?.auditedMetrics.gateLedgerBadge).toBe('BULLETPROOF');
		expect(result.reconciliation.suppressedDuplicateTokens).toBe(1500);
	});

	it('remains 100% Electron-free and dash-clean', () => {
		const source = readFileSync(resolve('src/main/crew/unifier.ts'), 'utf8');
		expect(source).not.toMatch(/\bfrom\s+['"]electron['"]/);
		expect(source).not.toMatch(/[\u2013\u2014]/);
	});
});
