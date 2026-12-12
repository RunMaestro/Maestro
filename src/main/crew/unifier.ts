/**
 * Phase 2A: 3-Tier + Intra-Tier-C Deduplicating Telemetry Unifier for Maestro Crew.
 *
 * 100% Electron-free (`src/main/crew/`) so both Electron main and `maestro-cli`
 * compute identical audited KPIs and reconciliation checksums.
 *
 * Reconciled Invariants (board.md Post #18, metrics-and-vv-spec.md Sections 1-2):
 * - Precedence: Tier A (Crew `ledger.db`) > Tier B (FlashMob `board.md` + `wave-telemetry.sqlite`)
 *   > Tier C (Maestro `stats.db` `query_events` + `ledger.db` `harness_sessions_cache`).
 * - Intra-Tier-C dedup between Maestro `stats.db` `query_events` and Crew `harness_sessions_cache`
 *   prevents 2x token/cost inflation.
 * - Dedup of `fast_runs.budget_spent_usd` against `runs(workflow_mode='fast')`.
 * - INV-14 Honest VV: strictly `0.0 VV` on failed gates, unaccepted work, retry churn,
 *   Go Fast runs, rejected/pending `team_contributions`, and ALL Tier C unverified turns.
 * - `team_contributions` (`crossTeamVvGiven` / `crossTeamVvReceived`) stay strictly on Team/Fleet
 *   rollups and are NEVER folded into single-persona `totalAuditedVv` or `vvPerUsd`.
 * - `firstPassGateRatePct` computed strictly per unique slice (`COUNT(DISTINCT slice_key)`)
 *   with 95% Wilson CI.
 * - `openCriticalRisks` is a point-in-time latest-`stat_id` gauge across active efforts ONLY.
 * - Raw turn `latencyDistribution` (`p50/p25/p75/iqr/p95` gated at `n >= 20`) reuses
 *   `src/shared/percentiles.ts` (never averages run-level `latency_p95_ms`).
 * - Default workspace scoping (`workspaceHash` filter) unless `allWorkspaces: true` / `workspaceScope: 'all'`,
 *   plus regulated enclave compartment filtering.
 */

import {
	classifyCrewSampleTier,
	isRegulatedEnclaveValues,
	MAX_ACTIVE_TURN_GAP_MS,
	MAX_EVIDENCE_SNIPPET_CHARS,
	MIN_SAMPLE_SIZE_ESTABLISHED,
} from '../../shared/crew/constants';
import {
	buildBoardRosterKindMap,
	buildCrewHandleResolverContext,
	classifyBoardPostForTelemetry,
	findBoardReviewRoundsCaseInsensitive,
	formatTierBBoardLocalRunId,
	resolveCrewHandleToPersonaId,
	type CrewPersonaHandleDescriptor,
} from '../../shared/crew/handleResolver';
import type {
	CrewAcceptanceAuthority,
	CrewDataProvenance,
	CrewDossierAuditedMetrics,
	CrewDossierEffortSummary,
	CrewGateLedgerBadge,
	CrewLatencyDistribution,
	CrewSpecialtyCounters,
	CrewWorkspaceScope,
} from '../../shared/crew/types';
import { percentileOfSorted, percentilesFromSorted } from '../../shared/percentiles';
import type { CrewLocalPersonaRunRow } from './crew-cache-db';
import { redactCrewText } from './dlp-redactor';
import type { ParsedFlashMobBoard } from './ingestors/board-parser';
import type {
	CrewLedgerEffortRow,
	CrewLedgerSnapshot,
	CrewLedgerTeamRow,
} from './ingestors/crew-ledger-reader';
import type { TierCStatsSnapshot } from './ingestors/maestro-session-tap';
import type { WorkspaceSidecarsSnapshot } from './ingestors/sidecar-reader';
import type { CrewWaveTelemetryEvent } from './ingestors/wave-telemetry-reader';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const INACTIVE_EFFORT_STATUSES = new Set([
	'shipped_verified',
	'archived',
	'completed',
	'cancelled',
	'closed',
]);

const ACCEPTED_CONTRIBUTION_STATUSES = new Set(['verified', 'accepted']);

const WILSON_Z_95 = 1.959963984540054;

// ---------------------------------------------------------------------------
// Exported Types
// ---------------------------------------------------------------------------

export interface UnifierWorkspaceInput {
	workspaceHash: string;
	workspaceLabel: string;
	/** Optional enclave compartment ID when this workspace is regulated. */
	enclaveId?: string | null;
	/** Optional compliance posture (`'commercial'`, `'cmmc'`, `'hipaa'`, etc.). */
	compliancePosture?: string | null;
	boards?: readonly ParsedFlashMobBoard[];
	waveTelemetry?: readonly CrewWaveTelemetryEvent[];
	sidecars?: WorkspaceSidecarsSnapshot | null;
}

export interface UnifyCrewTelemetryInput {
	ledger?: CrewLedgerSnapshot | null;
	workspaces?: readonly UnifierWorkspaceInput[];
	maestroStats?: TierCStatsSnapshot | null;
	localRuns?: readonly CrewLocalPersonaRunRow[];
	/** Active workspace hash for default single-workspace scoping. */
	workspaceHash?: string | null;
	/** Explicit workspace scope (`'current'` default when `workspaceHash` is provided). */
	workspaceScope?: CrewWorkspaceScope;
	/** Convenience boolean equivalent to `workspaceScope: 'all'`. */
	allWorkspaces?: boolean;
	/** Enclave compartment filter (`null` = commercial compartment only; regulated withheld). */
	enclaveId?: string | null;
	/** Optional inclusive window start (ms). */
	sinceMs?: number;
	/** Optional inclusive window end (ms). */
	untilMs?: number;
	/** Dynamically loaded registry/roster personas for open-string handle resolution. */
	knownPersonas?: readonly CrewPersonaHandleDescriptor[];
	/** Optional additional known open-string persona IDs. */
	knownPersonaIds?: Iterable<string>;
	/** Optional deterministic clock override (replaces impure `Date.now()`). */
	nowMs?: number;
}

/**
 * Normalized verified contribution candidate produced by the Unifier for
 * the 5-Horizon Monotonic CIS Spotlight Engine (`spotlight-engine.ts`).
 */
export interface UnifiedContributionCandidate {
	candidateId: string;
	personaId: string;
	sourceTier: 'A' | 'B';
	sourceKind: CrewDataProvenance;
	effortId: string | null;
	effortTitle: string;
	workspaceHash: string;
	workspaceLabel: string;
	runId: string | null;
	statId: number | null;
	flashmobSlug: string | null;
	postNumber: number | null;
	sliceId: string | null;
	milestoneId: string | null;
	releaseVersion: string | null;
	commitSha: string | null;
	effectiveVv: number;
	vvTier: 'tier_a_ledger' | 'tier_b_board' | 'unscored_board_approved';
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	billableTokens: number;
	costUsd: number | null;
	retryCount: number;
	gatePassed: boolean;
	acceptedBy: CrewAcceptanceAuthority | null;
	checkerHandle: string | null;
	vibesSealVerified: boolean | null;
	hasVerifiedRelease: boolean;
	hasCanonOrTeamLink: boolean;
	isMultiPersonaEffort: boolean;
	isActiveOnTrackOrApproved: boolean;
	domainSignals: Partial<CrewSpecialtyCounters>;
	timestampMs: number;
	evidenceSnippet: string;
}

export interface UnifiedPersonaResult {
	personaId: string;
	provenanceSources: CrewDataProvenance[];
	auditedMetrics: CrewDossierAuditedMetrics;
	gateLedgerBadge: CrewGateLedgerBadge;
	candidates: UnifiedContributionCandidate[];
	recentEfforts: CrewDossierEffortSummary[];
	/** Raw unverified runs in window (used by Spotlight empty-state reporting). */
	unverifiedEvents: Array<{
		timestampMs: number;
		tokensTotal: number;
		costUsd: number | null;
	}>;
}

export interface CrewFleetReconciliation {
	totalReconciledTokens: number;
	tierATokens: number;
	tierBTokens: number;
	tierCTokens: number;
	totalReconciledCostUsd: number | null;
	suppressedDuplicateTokens: number;
	suppressedDuplicateCostUsd: number;
	totalAuditedVv: number;
	/** Strictly Team/Fleet rollup (never folded into persona `totalAuditedVv`). */
	crossTeamVvGiven: number;
	/** Strictly Team/Fleet rollup (never folded into persona `totalAuditedVv`). */
	crossTeamVvReceived: number;
	fastRunBudgetSpentUsd: number;
	fastRunDedupedCount: number;
	intraTierCDedupedSessions: number;
	unattributedTokens: number;
	unattributedCostUsd: number;
	regulatedEffortsWithheldCount: number;
}

export interface UnifyCrewTelemetryOutput {
	byPersona: Record<string, UnifiedPersonaResult>;
	reconciliation: CrewFleetReconciliation;
	effortsGateBadges: Record<string, CrewGateLedgerBadge>;
}

// ---------------------------------------------------------------------------
// Statistical & Pure Helpers
// ---------------------------------------------------------------------------

/**
 * INV-14 parity effective Verified Value calculation (mirrors `ledger.rs::compute_verified_value`).
 */
export function computeEffectiveVerifiedValue(input: {
	valueScore: number;
	gatePassed: boolean;
	acceptedBy: CrewAcceptanceAuthority | null;
	isRetryChurn: boolean;
	workflowMode?: 'standard' | 'fast';
}): number {
	if (
		!input.gatePassed ||
		input.acceptedBy === null ||
		input.isRetryChurn ||
		input.workflowMode === 'fast' ||
		!Number.isFinite(input.valueScore) ||
		input.valueScore <= 0
	) {
		return 0.0;
	}
	return input.valueScore;
}

/**
 * 95% Wilson Score confidence interval for binomial gate-pass proportions (`[0..1]`).
 * Returns `null` when `total <= 0`.
 */
export function wilson95Ci(successes: number, total: number): [number, number] | null {
	if (!Number.isFinite(total) || total <= 0) return null;
	const clampedSuccesses = Math.max(0, Math.min(successes, total));
	const z2 = WILSON_Z_95 * WILSON_Z_95;
	const p = clampedSuccesses / total;
	const denom = 1 + z2 / total;
	const center = (p + z2 / (2 * total)) / denom;
	const half = (WILSON_Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
	return [round4(Math.max(0, center - half)), round4(Math.min(1, center + half))];
}

/**
 * Merge overlapping or closely spaced `[startMs, endMs]` active compute intervals.
 * Caps any inter-turn idle gap at `maxGapMs` (`MAX_ACTIVE_TURN_GAP_MS = 25 min`).
 */
export function computeMergedActiveDurationMs(
	intervals: ReadonlyArray<{ startMs: number; endMs: number }>,
	maxGapMs = MAX_ACTIVE_TURN_GAP_MS
): number {
	const safeMaxGapMs =
		Number.isFinite(maxGapMs) && maxGapMs >= 0 ? maxGapMs : MAX_ACTIVE_TURN_GAP_MS;
	const valid = intervals
		.filter(
			(i) =>
				Number.isFinite(i.startMs) &&
				Number.isFinite(i.endMs) &&
				i.startMs > 0 &&
				i.endMs >= i.startMs
		)
		.map((i) => ({ startMs: i.startMs, endMs: i.endMs }))
		.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

	if (valid.length === 0) return 0;

	let totalMs = 0;
	let curStart = valid[0].startMs;
	let curEnd = valid[0].endMs;

	for (let idx = 1; idx < valid.length; idx++) {
		const next = valid[idx];
		if (next.startMs - curEnd <= safeMaxGapMs) {
			curEnd = Math.max(curEnd, next.endMs);
		} else {
			totalMs += Math.max(0, curEnd - curStart);
			curStart = next.startMs;
			curEnd = next.endMs;
		}
	}
	totalMs += Math.max(0, curEnd - curStart);
	return totalMs;
}

/**
 * Build a statistically honest `CrewLatencyDistribution` via `src/shared/percentiles.ts`.
 * `p95Ms` is strictly gated on `sampleCount >= 20` (`MIN_SAMPLE_SIZE_ESTABLISHED`).
 */
export function buildLatencyDistribution(
	rawTurnDurationsMs: readonly number[],
	runLevelP95SamplesMs: readonly number[] = []
): CrewLatencyDistribution {
	const cleanRaw = rawTurnDurationsMs
		.filter((v) => Number.isFinite(v) && v >= 0)
		.sort((a, b) => a - b);

	if (cleanRaw.length > 0) {
		const dist = percentilesFromSorted(cleanRaw);
		const p25 = percentileOfSorted(cleanRaw, 25);
		return {
			sampleCount: dist.count,
			p50Ms: dist.p50,
			p25Ms: p25,
			p75Ms: dist.p75,
			iqrMs: Math.max(0, dist.p75 - p25),
			p95Ms: dist.count >= MIN_SAMPLE_SIZE_ESTABLISHED ? dist.p95 : null,
			minMs: dist.min,
			maxMs: dist.max,
			source: 'raw_turns',
		};
	}

	const cleanRunP95 = runLevelP95SamplesMs
		.filter((v) => Number.isFinite(v) && v >= 0)
		.sort((a, b) => a - b);
	if (cleanRunP95.length > 0) {
		// Never average latency_p95_ms across runs: report median/range only and keep p95Ms gated
		const dist = percentilesFromSorted(cleanRunP95);
		const p25 = percentileOfSorted(cleanRunP95, 25);
		return {
			sampleCount: dist.count,
			p50Ms: dist.p50,
			p25Ms: p25,
			p75Ms: dist.p75,
			iqrMs: Math.max(0, dist.p75 - p25),
			p95Ms: dist.count >= MIN_SAMPLE_SIZE_ESTABLISHED ? dist.p50 : null,
			minMs: dist.min,
			maxMs: dist.max,
			source: 'run_level_p95',
		};
	}

	return {
		sampleCount: 0,
		p50Ms: null,
		p25Ms: null,
		p75Ms: null,
		iqrMs: null,
		p95Ms: null,
		minMs: null,
		maxMs: null,
		source: 'none',
	};
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

function round4(n: number): number {
	return Math.round(n * 10_000) / 10_000;
}

function normalizeId(raw: string | null | undefined): string {
	return (raw ?? '').trim().toLowerCase();
}

function inTimeRange(tsMs: number, sinceMs?: number, untilMs?: number): boolean {
	if (typeof sinceMs === 'number' && tsMs > 0 && tsMs < sinceMs) return false;
	if (typeof untilMs === 'number' && tsMs > 0 && tsMs > untilMs) return false;
	return true;
}

function cleanSnippet(raw: string): string {
	const scrubbed = redactCrewText(raw, { preserveNewlines: false }).text.trim();
	return scrubbed.length > MAX_EVIDENCE_SNIPPET_CHARS
		? scrubbed.slice(0, MAX_EVIDENCE_SNIPPET_CHARS)
		: scrubbed;
}

function emptySpecialtyCounters(): CrewSpecialtyCounters {
	return {
		bloatCutUsd: 0,
		slicesVerified: 0,
		frictionRemoved: 0,
		vectorsBlocked: 0,
		invariantsLocked: 0,
		rootCausesResolved: 0,
		liveGlassProofs: 0,
	};
}

// ---------------------------------------------------------------------------
// Internal Per-Persona Accumulator
// ---------------------------------------------------------------------------

interface SliceGateOutcome {
	passedFirstPass: boolean;
	hasAnyFailureOrRetry: boolean;
}

interface EffortAccumulator {
	effortId: string;
	title: string;
	projectName: string;
	status: string;
	runs: number;
	vvProduced: number;
	tokensTotal: number;
	costUsd: number;
	hasPricedCost: boolean;
	lastActiveAtMs: number;
}

interface PersonaAccumulator {
	personaId: string;
	provenance: Set<CrewDataProvenance>;
	tierARuns: number;
	tierBRuns: number;
	tierCRuns: number;
	verifiedRunsCount: number;
	slicesOwnedKeys: Set<string>;
	verificationsPerformed: number;
	distinctEffortKeys: Set<string>;
	milestones: Set<string>;
	activeIntervals: Array<{ startMs: number; endMs: number }>;
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	cacheSavingsUsd: number;
	hasCacheSavings: boolean;
	totalCostUsd: number;
	hasAnyPricedTurn: boolean;
	pricedTurnsCount: number;
	totalTurnsCount: number;
	totalAuditedVv: number;
	sliceGateOutcomes: Map<string, SliceGateOutcome>;
	retryChurnRunsCount: number;
	evaluatedGateRunsCount: number;
	failedGateRunsCount: number;
	retryBillableTokens: number;
	reviewRoundsSamples: number[];
	maxReviewRounds: number;
	/** Latest statId per active effort for `openCriticalRisks` point-in-time gauge. */
	latestRiskByActiveEffort: Map<
		string,
		{ statId: number; createdAtMs: number; openCriticalRisks: number }
	>;
	rawTurnDurationsMs: number[];
	runLevelP95SamplesMs: number[];
	unverifiedRunsCount: number;
	unverifiedCostUsd: number;
	hasUnverifiedCost: boolean;
	specialtyCounters: CrewSpecialtyCounters;
	firstSeenAtMs: number | null;
	lastActiveAtMs: number | null;
	candidates: UnifiedContributionCandidate[];
	efforts: Map<string, EffortAccumulator>;
	unverifiedEvents: Array<{ timestampMs: number; tokensTotal: number; costUsd: number | null }>;
}

function createPersonaAccumulator(personaId: string): PersonaAccumulator {
	return {
		personaId,
		provenance: new Set(),
		tierARuns: 0,
		tierBRuns: 0,
		tierCRuns: 0,
		verifiedRunsCount: 0,
		slicesOwnedKeys: new Set(),
		verificationsPerformed: 0,
		distinctEffortKeys: new Set(),
		milestones: new Set(),
		activeIntervals: [],
		tokensInput: 0,
		tokensOutput: 0,
		tokensCacheRead: 0,
		tokensCacheWrite: 0,
		cacheSavingsUsd: 0,
		hasCacheSavings: false,
		totalCostUsd: 0,
		hasAnyPricedTurn: false,
		pricedTurnsCount: 0,
		totalTurnsCount: 0,
		totalAuditedVv: 0,
		sliceGateOutcomes: new Map(),
		retryChurnRunsCount: 0,
		evaluatedGateRunsCount: 0,
		failedGateRunsCount: 0,
		retryBillableTokens: 0,
		reviewRoundsSamples: [],
		maxReviewRounds: 0,
		latestRiskByActiveEffort: new Map(),
		rawTurnDurationsMs: [],
		runLevelP95SamplesMs: [],
		unverifiedRunsCount: 0,
		unverifiedCostUsd: 0,
		hasUnverifiedCost: false,
		specialtyCounters: emptySpecialtyCounters(),
		firstSeenAtMs: null,
		lastActiveAtMs: null,
		candidates: [],
		efforts: new Map(),
		unverifiedEvents: [],
	};
}

function recordTimestamp(acc: PersonaAccumulator, tsMs: number): void {
	if (!Number.isFinite(tsMs) || tsMs <= 0) return;
	if (acc.firstSeenAtMs === null || tsMs < acc.firstSeenAtMs) {
		acc.firstSeenAtMs = tsMs;
	}
	if (acc.lastActiveAtMs === null || tsMs > acc.lastActiveAtMs) {
		acc.lastActiveAtMs = tsMs;
	}
}

function recordSliceGateOutcome(
	acc: PersonaAccumulator,
	sliceKey: string,
	passedCleanFirstPass: boolean
): void {
	const existing = acc.sliceGateOutcomes.get(sliceKey);
	if (!existing) {
		acc.sliceGateOutcomes.set(sliceKey, {
			passedFirstPass: passedCleanFirstPass,
			hasAnyFailureOrRetry: !passedCleanFirstPass,
		});
		return;
	}
	if (!passedCleanFirstPass) {
		existing.passedFirstPass = false;
		existing.hasAnyFailureOrRetry = true;
	}
}

function recordEffortTouch(
	acc: PersonaAccumulator,
	info: {
		effortId: string;
		title: string;
		projectName: string;
		status: string;
		vv: number;
		tokens: number;
		costUsd: number | null;
		timestampMs: number;
	}
): void {
	const existing = acc.efforts.get(info.effortId);
	if (!existing) {
		acc.efforts.set(info.effortId, {
			effortId: info.effortId,
			title: info.title,
			projectName: info.projectName,
			status: info.status,
			runs: 1,
			vvProduced: info.vv,
			tokensTotal: info.tokens,
			costUsd: info.costUsd ?? 0,
			hasPricedCost: info.costUsd !== null,
			lastActiveAtMs: info.timestampMs,
		});
		return;
	}
	existing.runs += 1;
	existing.vvProduced += info.vv;
	existing.tokensTotal += info.tokens;
	if (info.costUsd !== null) {
		existing.costUsd += info.costUsd;
		existing.hasPricedCost = true;
	}
	if (info.timestampMs > existing.lastActiveAtMs) {
		existing.lastActiveAtMs = info.timestampMs;
	}
}

// ---------------------------------------------------------------------------
// Main Unifier Entry Point
// ---------------------------------------------------------------------------

/**
 * Unify Tier A (`ledger.db`), Tier B (FlashMob `board.md`, `wave-telemetry.sqlite`, sidecars),
 * and Tier C (Maestro `stats.db` `query_events`, `harness_sessions_cache`, local runs) into
 * deduplicated per-persona `auditedMetrics`, verified contribution candidates, and fleet
 * reconciliation checksums.
 */
export function unifyCrewTelemetry(input: UnifyCrewTelemetryInput): UnifyCrewTelemetryOutput {
	const nowMs =
		typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
	const explicitCurrentMissingHash =
		input.allWorkspaces !== true &&
		input.workspaceScope === 'current' &&
		(!input.workspaceHash || input.workspaceHash.trim().length === 0);
	const useAllWorkspaces =
		input.allWorkspaces === true ||
		input.workspaceScope === 'all' ||
		(!explicitCurrentMissingHash &&
			(!input.workspaceHash || input.workspaceHash.trim().length === 0));
	// When `workspaceScope === 'current'` and `workspaceHash` is missing, fail closed with an
	// unmatchable sentinel so zero cross-workspace rows leak across Tier A/B/C/localRuns.
	const targetWorkspaceHash = useAllWorkspaces
		? null
		: explicitCurrentMissingHash
			? '__missing_workspace_hash__'
			: (input.workspaceHash?.trim() ?? null);
	const targetEnclaveId = input.enclaveId?.trim() || null;
	const handleResolverCtx = buildCrewHandleResolverContext({
		knownPersonas: input.knownPersonas,
		knownPersonaIds: input.knownPersonaIds,
	});

	const personas = new Map<string, PersonaAccumulator>();
	const getPersona = (rawId: string): PersonaAccumulator | null => {
		const id = normalizeId(rawId);
		if (!id) return null;
		let acc = personas.get(id);
		if (!acc) {
			acc = createPersonaAccumulator(id);
			personas.set(id, acc);
		}
		return acc;
	};

	let totalReconciledTokens = 0;
	let tierATokens = 0;
	let tierBTokens = 0;
	let tierCTokens = 0;
	let totalReconciledCostSum = 0;
	let hasAnyReconciledCost = false;
	let suppressedDuplicateTokens = 0;
	let suppressedDuplicateCostUsd = 0;
	let totalAuditedVv = 0;
	let crossTeamVvGiven = 0;
	let crossTeamVvReceived = 0;
	let fastRunBudgetSpentUsd = 0;
	let fastRunDedupedCount = 0;
	let intraTierCDedupedSessions = 0;
	let regulatedEffortsWithheldCount = input.ledger?.regulatedEffortsWithheldCount ?? 0;

	const effortsGateBadges: Record<string, CrewGateLedgerBadge> = {};
	const effortFaults = new Set<string>();
	const effortVerified = new Set<string>();

	// Dedup indexes populated by higher tiers
	const tierAIdempotencyKeys = new Set<string>();
	const tierASliceKeys = new Set<string>(); // `${workspaceHash}::${sliceId}::${personaId}` and `${effortId}::${sliceId}::${personaId}`
	const tierAHarnessSessionRefs = new Set<string>(); // `${sessionRef}` and `${harnessType}::${sessionRef}::${personaId}`
	const tierACountedFastRunIds = new Set<string>();
	const tierBWaveWindows: Array<{
		workspaceHash: string;
		personaId: string;
		startMs: number;
		endMs: number;
	}> = [];
	const tierBBoardMetadataBySlice = new Map<
		string,
		{
			awardKey: string;
			flashmobSlug: string;
			postNumber: number | null;
			checkerHandle: string | null;
			retryCount: number;
			approvedOnBoard: boolean;
			explicitVv: { vv: number; acceptedBy: CrewAcceptanceAuthority } | null;
		}
	>();
	const consumedBoardAwardKeys = new Set<string>();

	// -----------------------------------------------------------------------
	// Compartment Gate: classify watched workspaces before indexing/aggregating
	// -----------------------------------------------------------------------
	const ledger = input.ledger;
	const withheldWorkspaceHashes = new Set<string>();
	const enclavePermittedWorkspaceHashes = new Set<string>();
	const teamsByIdPre = new Map<string, CrewLedgerTeamRow>();
	if (ledger && ledger.ledgerStatus === 'connected') {
		for (const h of ledger.withheldRegulatedWorkspaceHashes ?? []) {
			if (typeof h === 'string' && h.trim().length > 0) {
				withheldWorkspaceHashes.add(h.trim());
			}
		}
		for (const team of ledger.teams) {
			teamsByIdPre.set(team.teamId, team);
		}
		for (const effort of ledger.efforts) {
			const team = effort.teamId ? teamsByIdPre.get(effort.teamId) : undefined;
			const isRegulated = team?.isRegulated === true || effort.enclaveId !== null;
			const wsHash = effort.workspaceHash?.trim() ?? '';
			if (!wsHash) continue;
			if (targetEnclaveId === null) {
				if (isRegulated) {
					withheldWorkspaceHashes.add(wsHash);
				}
			} else if (effort.enclaveId === targetEnclaveId) {
				enclavePermittedWorkspaceHashes.add(wsHash);
			} else if (isRegulated) {
				withheldWorkspaceHashes.add(wsHash);
			}
		}
	}

	const isWorkspacePermittedByCompartment = (ws: UnifierWorkspaceInput): boolean => {
		const wsEnclave = typeof ws.enclaveId === 'string' ? ws.enclaveId.trim() || null : null;
		const posturePresent = ws.compliancePosture !== undefined && ws.compliancePosture !== null;
		const wsExplicitlyRegulated = isRegulatedEnclaveValues(ws.compliancePosture, wsEnclave, {
			posturePresent,
		});
		if (targetEnclaveId === null) {
			if (wsExplicitlyRegulated) return false;
			if (withheldWorkspaceHashes.has(ws.workspaceHash)) return false;
			return true;
		}
		// Specific enclave requested: require positive compartment match and reject conflicts
		if (wsEnclave !== null && wsEnclave !== targetEnclaveId) return false;
		if (withheldWorkspaceHashes.has(ws.workspaceHash)) return false;
		return wsEnclave === targetEnclaveId || enclavePermittedWorkspaceHashes.has(ws.workspaceHash);
	};

	const compartmentPermittedWorkspaces = (input.workspaces ?? []).filter(
		isWorkspacePermittedByCompartment
	);
	const permittedWorkspaceHashSet = new Set(
		compartmentPermittedWorkspaces.map((ws) => ws.workspaceHash)
	);

	// -----------------------------------------------------------------------
	// Pre-index Tier B board metadata so Tier A can enrich receipts with
	// flashmobSlug / postNumber / checkerHandle without double-counting tokens
	// -----------------------------------------------------------------------
	const filteredWorkspaces = compartmentPermittedWorkspaces.filter(
		(ws) => targetWorkspaceHash === null || ws.workspaceHash === targetWorkspaceHash
	);

	// Unique label lookup for resolving legacy v6 ledger efforts that lack workspace_hash
	const labelCounts = new Map<string, number>();
	for (const ws of compartmentPermittedWorkspaces) {
		const lbl = normalizeId(ws.workspaceLabel);
		if (lbl && lbl !== 'workspace') {
			labelCounts.set(lbl, (labelCounts.get(lbl) ?? 0) + 1);
		}
	}
	const uniqueActiveWorkspaceLabel = (() => {
		if (targetWorkspaceHash === null || targetWorkspaceHash === '__missing_workspace_hash__') {
			return null;
		}
		const activeWs = filteredWorkspaces.find((ws) => ws.workspaceHash === targetWorkspaceHash);
		if (!activeWs) return null;
		const lbl = normalizeId(activeWs.workspaceLabel);
		if (!lbl || lbl === 'workspace') return null;
		return (labelCounts.get(lbl) ?? 0) === 1 ? lbl : null;
	})();

	for (const ws of filteredWorkspaces) {
		for (const board of ws.boards ?? []) {
			const gatesPass =
				board.auditGates.disjointOwnership !== 'fail' &&
				board.auditGates.verified1to4 !== 'fail' &&
				board.auditGates.idempotentBoard !== 'fail';

			if (
				board.auditGates.disjointOwnership === 'fail' ||
				board.auditGates.verified1to4 === 'fail' ||
				board.auditGates.idempotentBoard === 'fail'
			) {
				effortFaults.add(`flashmob:${board.slug}`);
			}

			const rosterKindMap = buildBoardRosterKindMap(board);
			const planSliceIdsByHandle = new Map<string, string[]>();
			if (board.plan && Array.isArray(board.plan.slices)) {
				for (const s of board.plan.slices) {
					const h = normalizeId(s.handle);
					const sid = normalizeId(s.sliceId);
					if (h && sid && h !== sid) {
						const list = planSliceIdsByHandle.get(h) ?? [];
						list.push(sid);
						planSliceIdsByHandle.set(h, list);
					}
				}
			}
			for (const post of board.posts) {
				if (post.verdict !== 'pass') continue;
				const classified = classifyBoardPostForTelemetry(board, post, {
					context: handleResolverCtx,
					rosterKindByHandle: rosterKindMap,
				});
				if (classified.kind !== 'verifier_review') continue;
				const workerKey = normalizeId(classified.workerHandle);
				if (!workerKey) continue;
				const awardKey = `${ws.workspaceHash}::${board.slug}::${workerKey}`;
				const roundsForWorker = findBoardReviewRoundsCaseInsensitive(
					board.reviewRoundsByWorker,
					workerKey
				);
				const boardMeta = {
					awardKey,
					flashmobSlug: board.slug,
					postNumber: post.postNumber,
					checkerHandle: classified.reviewerHandle,
					retryCount: Math.max(0, (roundsForWorker ?? 1) - 1),
					approvedOnBoard: gatesPass,
					explicitVv: post.explicitVvAward,
				};
				tierBBoardMetadataBySlice.set(awardKey, boardMeta);
				for (const aliasSliceId of planSliceIdsByHandle.get(workerKey) ?? []) {
					tierBBoardMetadataBySlice.set(
						`${ws.workspaceHash}::${board.slug}::${aliasSliceId}`,
						boardMeta
					);
				}
			}
		}
	}

	// -----------------------------------------------------------------------
	// TIER A: Authoritative Crew Ledger (`ledger.db`)
	// -----------------------------------------------------------------------
	const teamsById = new Map<string, CrewLedgerTeamRow>();
	const permittedEffortsById = new Map<string, CrewLedgerEffortRow>();
	const resolvedEffortWorkspaceHashById = new Map<string, string>();
	const distinctPersonasPerEffort = new Map<string, Set<string>>();
	const verifiedReleaseByEffort = new Map<
		string,
		{ versionLabel: string; vibesSealVerified: boolean }
	>();
	const activeCanonOwners = new Set<string>();
	const verifiedContribEffortIds = new Set<string>();

	if (ledger && ledger.ledgerStatus === 'connected') {
		for (const team of ledger.teams) {
			teamsById.set(team.teamId, team);
		}

		for (const effort of ledger.efforts) {
			const team = effort.teamId ? teamsById.get(effort.teamId) : undefined;
			const isRegulated = team?.isRegulated === true || effort.enclaveId !== null;
			if (targetEnclaveId === null) {
				if (isRegulated) {
					regulatedEffortsWithheldCount += 1;
					continue;
				}
			} else if (effort.enclaveId !== targetEnclaveId) {
				if (isRegulated) regulatedEffortsWithheldCount += 1;
				continue;
			}

			const hasExplicitWsHash =
				effort.workspaceHashResolved !== false && effort.workspaceHash.trim().length > 0;
			let effectiveWsHash = hasExplicitWsHash ? effort.workspaceHash.trim() : '';

			if (targetWorkspaceHash !== null) {
				if (hasExplicitWsHash) {
					if (effectiveWsHash !== targetWorkspaceHash) {
						continue;
					}
				} else {
					// Legacy v6 ledger without workspace_hash column: allow unambiguous active-workspace label match.
					const effortLabelNorm = normalizeId(effort.workspaceLabel);
					if (
						uniqueActiveWorkspaceLabel !== null &&
						effortLabelNorm === uniqueActiveWorkspaceLabel
					) {
						effectiveWsHash = targetWorkspaceHash;
					} else {
						continue;
					}
				}
			}
			permittedEffortsById.set(effort.effortId, effort);
			if (effectiveWsHash) {
				resolvedEffortWorkspaceHashById.set(effort.effortId, effectiveWsHash);
			}
		}

		// Index verified releases, active canon decisions, and multi-persona efforts
		for (const rel of ledger.effortReleases) {
			if (!permittedEffortsById.has(rel.effortId)) continue;
			if (rel.verdict.toLowerCase() === 'verified' && rel.vibesSealVerified) {
				verifiedReleaseByEffort.set(rel.effortId, {
					versionLabel: rel.versionLabel,
					vibesSealVerified: true,
				});
			}
		}

		for (const canon of ledger.canonDecisions) {
			if (canon.status.toLowerCase() === 'active') {
				activeCanonOwners.add(normalizeId(canon.ownerSlug));
			}
		}

		// Team Contributions: strictly Team/Fleet rollup (NEVER folded into persona totalAuditedVv)
		for (const contrib of ledger.teamContributions) {
			if (!inTimeRange(contrib.createdAtMs, input.sinceMs, input.untilMs)) continue;
			if (contrib.toEffortId && !permittedEffortsById.has(contrib.toEffortId)) continue;
			const status = contrib.status.trim().toLowerCase();
			if (ACCEPTED_CONTRIBUTION_STATUSES.has(status) && contrib.vvContributed > 0) {
				crossTeamVvGiven += contrib.vvContributed;
				crossTeamVvReceived += contrib.vvContributed;
				if (contrib.toEffortId) {
					verifiedContribEffortIds.add(contrib.toEffortId);
				}
			}
		}

		// Index Tier A runs for metadata lookup (active intervals, workflowMode, harnessSessionRef).
		// Do NOT mark sessions as Tier A covered here: a run without counted `persona_run_stats` in the
		// selected scope/window must not suppress Tier C telemetry as duplicates.
		const runsById = new Map<string, (typeof ledger.runs)[number]>();
		for (const run of ledger.runs) {
			if (ledger.efforts.length > 0 && run.effortId && !permittedEffortsById.has(run.effortId)) {
				continue;
			}
			runsById.set(run.runId, run);
			if (run.effortId && run.personaId) {
				const set = distinctPersonasPerEffort.get(run.effortId) ?? new Set();
				set.add(normalizeId(run.personaId));
				distinctPersonasPerEffort.set(run.effortId, set);
			}
		}

		// Pre-scan stats for multi-persona effort membership
		for (const stat of ledger.personaRunStats) {
			if (ledger.efforts.length > 0 && stat.effortId && !permittedEffortsById.has(stat.effortId)) {
				continue;
			}
			if (stat.effortId && stat.personaId) {
				const set = distinctPersonasPerEffort.get(stat.effortId) ?? new Set();
				set.add(normalizeId(stat.personaId));
				distinctPersonasPerEffort.set(stat.effortId, set);
			}
		}

		// Process Tier A persona_run_stats
		for (const stat of ledger.personaRunStats) {
			if (!inTimeRange(stat.createdAtMs, input.sinceMs, input.untilMs)) continue;
			const effort = stat.effortId ? permittedEffortsById.get(stat.effortId) : undefined;
			if (ledger.efforts.length > 0 && stat.effortId && !effort) {
				continue;
			}
			const acc = getPersona(stat.personaId);
			if (!acc) continue;

			tierAIdempotencyKeys.add(`tierA:${stat.statId}`);
			if (stat.idempotencyKey) {
				if (tierAIdempotencyKeys.has(stat.idempotencyKey)) {
					const dupTokens =
						stat.tokensInput + stat.tokensOutput + stat.tokensCacheRead + stat.tokensCacheWrite;
					suppressedDuplicateTokens += dupTokens;
					if (stat.costUsd !== null) suppressedDuplicateCostUsd += stat.costUsd;
					continue;
				}
				tierAIdempotencyKeys.add(stat.idempotencyKey);
			}

			const linkedRun = stat.runId ? runsById.get(stat.runId) : undefined;
			const workflowMode: 'standard' | 'fast' =
				stat.workflowMode === 'fast' || linkedRun?.workflowMode === 'fast' ? 'fast' : 'standard';

			const effectiveVv = computeEffectiveVerifiedValue({
				valueScore: stat.effectiveVerifiedValueVv || stat.rawVerifiedValueVv,
				gatePassed: stat.gatePassed,
				acceptedBy: stat.acceptedBy,
				isRetryChurn: stat.isRetryChurn,
				workflowMode,
			});

			const resolvedWsHash =
				(stat.effortId ? resolvedEffortWorkspaceHashById.get(stat.effortId) : undefined) ??
				(effort?.workspaceHash?.trim() || '');
			const wsHash = resolvedWsHash || 'ledger-workspace';
			const wsLabel = effort?.workspaceLabel ?? 'Workspace';
			const effortTitle = effort?.title || stat.currentFocus || 'Crew Effort';
			const sliceId = stat.sliceId ?? linkedRun?.sliceId ?? null;

			if (sliceId) {
				if (resolvedWsHash) {
					tierASliceKeys.add(`${resolvedWsHash}::${sliceId}::${acc.personaId}`);
				}
				if (stat.effortId) {
					tierASliceKeys.add(`${stat.effortId}::${sliceId}::${acc.personaId}`);
				}
			}

			acc.provenance.add('crew_ledger');
			acc.tierARuns += 1;
			acc.totalTurnsCount += 1;

			const grossTok =
				stat.tokensInput + stat.tokensOutput + stat.tokensCacheRead + stat.tokensCacheWrite;
			const billableTok = stat.tokensInput + stat.tokensOutput + stat.tokensCacheWrite;
			acc.tokensInput += stat.tokensInput;
			acc.tokensOutput += stat.tokensOutput;
			acc.tokensCacheRead += stat.tokensCacheRead;
			acc.tokensCacheWrite += stat.tokensCacheWrite;
			totalReconciledTokens += grossTok;
			tierATokens += grossTok;

			const isPriced = typeof stat.costUsd === 'number' && Number.isFinite(stat.costUsd);
			if (linkedRun?.harnessSessionRef && (grossTok > 0 || isPriced)) {
				tierAHarnessSessionRefs.add(linkedRun.harnessSessionRef);
				tierAHarnessSessionRefs.add(
					`${normalizeId(linkedRun.harnessType)}::${linkedRun.harnessSessionRef}::${acc.personaId}`
				);
			}
			if (isPriced) {
				acc.pricedTurnsCount += 1;
			}
			if (stat.costUsd !== null) {
				acc.totalCostUsd += stat.costUsd;
				acc.hasAnyPricedTurn = true;
				totalReconciledCostSum += stat.costUsd;
				hasAnyReconciledCost = true;
			}
			if (stat.cacheSavingsUsd !== null) {
				acc.cacheSavingsUsd += stat.cacheSavingsUsd;
				acc.hasCacheSavings = true;
			}

			if (stat.effortId) {
				acc.distinctEffortKeys.add(`effort:${stat.effortId}`);
			}
			if (stat.milestoneId) {
				acc.milestones.add(stat.milestoneId);
			}
			if (sliceId) {
				acc.slicesOwnedKeys.add(`a:${stat.effortId}:${sliceId}`);
			}

			// Active interval (bounded by run start/end or stat duration)
			if (linkedRun && linkedRun.startedAtMs > 0) {
				const endMs =
					linkedRun.endedAtMs && linkedRun.endedAtMs >= linkedRun.startedAtMs
						? linkedRun.endedAtMs
						: linkedRun.startedAtMs + Math.max(0, stat.durationMs);
				acc.activeIntervals.push({ startMs: linkedRun.startedAtMs, endMs });
			} else if (stat.createdAtMs > 0 && stat.durationMs > 0) {
				acc.activeIntervals.push({
					startMs: Math.max(1, stat.createdAtMs - stat.durationMs),
					endMs: stat.createdAtMs,
				});
			}

			if (stat.durationMs > 0) {
				acc.rawTurnDurationsMs.push(stat.durationMs);
			} else if (stat.latencyP95Ms !== null && stat.latencyP95Ms >= 0) {
				acc.runLevelP95SamplesMs.push(stat.latencyP95Ms);
			}

			recordTimestamp(acc, stat.createdAtMs);

			// Specialty counters
			acc.specialtyCounters.bloatCutUsd += stat.bloatCutUsd;
			acc.specialtyCounters.slicesVerified += stat.slicesVerified;
			acc.specialtyCounters.frictionRemoved += stat.frictionRemoved;
			acc.specialtyCounters.vectorsBlocked += stat.vectorsBlocked;
			acc.verificationsPerformed += stat.slicesVerified;

			// Point-in-time openCriticalRisks gauge over ACTIVE efforts ONLY
			const effortStatus = (effort?.status ?? 'active').toLowerCase();
			const isActiveEffort = !INACTIVE_EFFORT_STATUSES.has(effortStatus);
			if (isActiveEffort && stat.effortId) {
				const prev = acc.latestRiskByActiveEffort.get(stat.effortId);
				if (
					!prev ||
					stat.statId > prev.statId ||
					(stat.statId === prev.statId && stat.createdAtMs >= prev.createdAtMs)
				) {
					acc.latestRiskByActiveEffort.set(stat.effortId, {
						statId: stat.statId,
						createdAtMs: stat.createdAtMs,
						openCriticalRisks: Math.max(0, stat.openCriticalRisks),
					});
				}
			}

			if (workflowMode === 'fast') {
				acc.unverifiedRunsCount += 1;
				if (stat.costUsd !== null) {
					acc.unverifiedCostUsd += stat.costUsd;
					acc.hasUnverifiedCost = true;
					if (stat.runId) {
						tierACountedFastRunIds.add(stat.runId);
					}
				}
				acc.unverifiedEvents.push({
					timestampMs: stat.createdAtMs,
					tokensTotal: grossTok,
					costUsd: stat.costUsd,
				});
			} else {
				const uniqueSliceKey = sliceId ? `a:${stat.effortId}:${sliceId}` : `a:stat:${stat.statId}`;
				const cleanFirstPass = stat.gatePassed && !stat.isRetryChurn;
				recordSliceGateOutcome(acc, uniqueSliceKey, cleanFirstPass);

				acc.evaluatedGateRunsCount += 1;
				if (stat.isRetryChurn) {
					acc.retryChurnRunsCount += 1;
					acc.retryBillableTokens += billableTok;
				} else if (!stat.gatePassed) {
					acc.failedGateRunsCount += 1;
					acc.retryBillableTokens += billableTok;
					if (stat.effortId) effortFaults.add(stat.effortId);
				}

				if (stat.gatePassed && !stat.isRetryChurn) {
					acc.verifiedRunsCount += 1;
					if (stat.effortId) effortVerified.add(stat.effortId);
				}

				acc.totalAuditedVv += effectiveVv;
				totalAuditedVv += effectiveVv;

				// Eligible verified contribution candidate for Spotlight
				const hasLeverage =
					stat.bloatCutUsd > 0 ||
					stat.slicesVerified > 0 ||
					stat.frictionRemoved > 0 ||
					stat.vectorsBlocked > 0;
				if (stat.gatePassed && !stat.isRetryChurn && (effectiveVv > 0 || hasLeverage)) {
					const verifiedRel = stat.effortId
						? verifiedReleaseByEffort.get(stat.effortId)
						: undefined;
					const hasVerifiedRelease =
						verifiedRel !== undefined || effortStatus === 'shipped_verified';
					const hasCanonOrTeamLink =
						activeCanonOwners.has(acc.personaId) ||
						(stat.effortId !== '' && verifiedContribEffortIds.has(stat.effortId));
					const isMultiPersonaEffort =
						(distinctPersonasPerEffort.get(stat.effortId)?.size ?? 1) >= 2 ||
						stat.milestoneId !== null;
					const isActiveOnTrackOrApproved =
						effortStatus === 'on_track' || effortStatus === 'active' || hasVerifiedRelease;

					acc.candidates.push({
						candidateId: `ledger:stat:${stat.statId}`,
						personaId: acc.personaId,
						sourceTier: 'A',
						sourceKind: 'crew_ledger',
						effortId: stat.effortId || null,
						effortTitle,
						workspaceHash: wsHash,
						workspaceLabel: wsLabel,
						runId: stat.runId,
						statId: stat.statId,
						flashmobSlug: null,
						postNumber: null,
						sliceId,
						milestoneId: stat.milestoneId,
						releaseVersion: verifiedRel?.versionLabel ?? effort?.latestReleaseVersion ?? null,
						commitSha: null,
						effectiveVv,
						vvTier: 'tier_a_ledger',
						tokensInput: stat.tokensInput,
						tokensOutput: stat.tokensOutput,
						tokensCacheRead: stat.tokensCacheRead,
						tokensCacheWrite: stat.tokensCacheWrite,
						billableTokens: billableTok,
						costUsd: stat.costUsd,
						retryCount: 0,
						gatePassed: true,
						acceptedBy: stat.acceptedBy,
						checkerHandle: null,
						vibesSealVerified: verifiedRel?.vibesSealVerified ?? null,
						hasVerifiedRelease,
						hasCanonOrTeamLink,
						isMultiPersonaEffort,
						isActiveOnTrackOrApproved,
						domainSignals: {
							...(stat.bloatCutUsd > 0 ? { bloatCutUsd: stat.bloatCutUsd } : {}),
							...(stat.slicesVerified > 0 ? { slicesVerified: stat.slicesVerified } : {}),
							...(stat.frictionRemoved > 0 ? { frictionRemoved: stat.frictionRemoved } : {}),
							...(stat.vectorsBlocked > 0 ? { vectorsBlocked: stat.vectorsBlocked } : {}),
						},
						timestampMs: stat.createdAtMs,
						evidenceSnippet: cleanSnippet(
							stat.currentFocus || `${effortTitle}${sliceId ? ` (${sliceId})` : ''}`
						),
					});
				}
			}

			if (stat.effortId) {
				recordEffortTouch(acc, {
					effortId: stat.effortId,
					title: effortTitle,
					projectName: wsLabel,
					status: effort?.status ?? 'active',
					vv: effectiveVv,
					tokens: grossTok,
					costUsd: stat.costUsd,
					timestampMs: stat.createdAtMs,
				});
			}
		}

		// Dedup `fast_runs.budget_spent_usd` against `runs(workflow_mode='fast')`
		const seenFastRunKeys = new Set<string>();
		for (const fastRun of ledger.fastRuns) {
			if (!inTimeRange(fastRun.createdAtMs, input.sinceMs, input.untilMs)) continue;
			if (
				fastRun.effortId &&
				ledger.efforts.length > 0 &&
				!permittedEffortsById.has(fastRun.effortId)
			) {
				continue;
			}
			const isCoveredByFastRunsTable =
				(fastRun.runId !== null && tierACountedFastRunIds.has(fastRun.runId)) ||
				seenFastRunKeys.has(fastRun.runId ?? fastRun.fastRunId);

			if (isCoveredByFastRunsTable) {
				fastRunDedupedCount += 1;
				if (fastRun.budgetSpentUsd !== null) {
					suppressedDuplicateCostUsd += fastRun.budgetSpentUsd;
				}
				continue;
			}
			seenFastRunKeys.add(fastRun.runId ?? fastRun.fastRunId);

			if (fastRun.budgetSpentUsd !== null && fastRun.budgetSpentUsd > 0) {
				fastRunBudgetSpentUsd += fastRun.budgetSpentUsd;
				totalReconciledCostSum += fastRun.budgetSpentUsd;
				hasAnyReconciledCost = true;
			}
			if (fastRun.personaId) {
				const acc = getPersona(fastRun.personaId);
				if (acc) {
					acc.provenance.add('crew_ledger');
					acc.unverifiedRunsCount += 1;
					if (fastRun.budgetSpentUsd !== null) {
						acc.unverifiedCostUsd += fastRun.budgetSpentUsd;
						acc.hasUnverifiedCost = true;
						acc.totalCostUsd += fastRun.budgetSpentUsd;
						acc.hasAnyPricedTurn = true;
					}
					recordTimestamp(acc, fastRun.createdAtMs);
				}
			}
		}
	}

	// -----------------------------------------------------------------------
	// TIER B: FlashMob Workspace `wave-telemetry.sqlite`, `board.md`, sidecars
	// -----------------------------------------------------------------------
	const seenTierBWaveKeys = new Set<string>();
	const seenTierBLocalRunIds = new Set<string>();
	for (const ws of filteredWorkspaces) {
		const boardBySlug = new Map<string, ParsedFlashMobBoard>();
		for (const board of ws.boards ?? []) {
			boardBySlug.set(board.slug, board);
		}

		// Record sidecar craft counters once per workspace (never inflating VV)
		if (ws.sidecars) {
			if (ws.sidecars.propellerhead) {
				const ph = getPersona('propellerhead');
				if (ph) {
					ph.specialtyCounters.invariantsLocked += ws.sidecars.propellerhead.invariants.length;
					ph.specialtyCounters.rootCausesResolved += ws.sidecars.propellerhead.rootCausesCount;
				}
			}
			if (ws.sidecars.hipster) {
				const hp = getPersona('hipster');
				if (hp) {
					hp.specialtyCounters.liveGlassProofs += ws.sidecars.hipster.liveProofsCount;
					if (hp.specialtyCounters.frictionRemoved === 0) {
						hp.specialtyCounters.frictionRemoved += ws.sidecars.hipster.frictionRemovedCount;
					}
				}
			}
			if (ws.sidecars.edgelord) {
				const el = getPersona('edgelord');
				if (el && el.specialtyCounters.vectorsBlocked === 0) {
					el.specialtyCounters.vectorsBlocked += ws.sidecars.edgelord.shieldBlocksCount;
				}
			}

			// Ingest public `.rainmaker.json` delivered verified backlog items (INV-LLM-07 compliant)
			const verifiedRmItems = ws.sidecars.rainmaker?.verifiedItems ?? [];
			for (const item of verifiedRmItems) {
				if (item.assignedTo.length === 0 || item.valueScore <= 0) continue;
				const itemTs = item.deliveredAtMs ?? 0;
				if (itemTs > 0 && !inTimeRange(itemTs, input.sinceMs, input.untilMs)) continue;
				const perPersonaVv = round2(item.valueScore / item.assignedTo.length);
				if (perPersonaVv <= 0) continue;
				const effortId = `rainmaker:${ws.workspaceHash}`;
				const effortTitle = ws.sidecars.rainmaker?.activeOutcome ?? ws.workspaceLabel;

				for (const rawPersona of item.assignedTo) {
					const acc = getPersona(rawPersona);
					if (!acc) continue;
					const localRunId = `tierB:rainmaker:${ws.workspaceHash}:${item.id}:${acc.personaId}`;
					seenTierBLocalRunIds.add(localRunId);

					const matchedInTierA =
						tierASliceKeys.has(`${ws.workspaceHash}::${item.id}::${acc.personaId}`) ||
						tierASliceKeys.has(`slice::${item.id}::${acc.personaId}`);
					if (matchedInTierA) continue;

					acc.provenance.add('flashmob_telemetry');
					acc.tierBRuns += 1;
					acc.totalTurnsCount += 1;
					acc.verifiedRunsCount += 1;
					acc.totalAuditedVv += perPersonaVv;
					totalAuditedVv += perPersonaVv;

					const sliceKey = `rm:${ws.workspaceHash}:${item.id}`;
					acc.slicesOwnedKeys.add(sliceKey);
					acc.distinctEffortKeys.add(effortId);
					recordSliceGateOutcome(acc, sliceKey, item.reviewRounds <= 1);
					acc.evaluatedGateRunsCount += 1;
					effortVerified.add(effortId);
					recordTimestamp(acc, itemTs);

					acc.candidates.push({
						candidateId: localRunId,
						personaId: acc.personaId,
						sourceTier: 'B',
						sourceKind: 'flashmob_telemetry',
						effortId,
						effortTitle,
						workspaceHash: ws.workspaceHash,
						workspaceLabel: ws.workspaceLabel,
						runId: null,
						statId: null,
						flashmobSlug: null,
						postNumber: null,
						sliceId: item.id,
						milestoneId: null,
						releaseVersion: null,
						commitSha: null,
						effectiveVv: perPersonaVv,
						vvTier: 'tier_b_board',
						tokensInput: 0,
						tokensOutput: 0,
						tokensCacheRead: 0,
						tokensCacheWrite: 0,
						billableTokens: 0,
						costUsd: null,
						retryCount: Math.max(0, item.reviewRounds - 1),
						gatePassed: true,
						acceptedBy: 'rainmaker',
						checkerHandle: 'rainmaker',
						vibesSealVerified: null,
						hasVerifiedRelease: false,
						hasCanonOrTeamLink: false,
						isMultiPersonaEffort: item.assignedTo.length >= 2,
						isActiveOnTrackOrApproved: true,
						domainSignals: { slicesVerified: 1 },
						timestampMs: itemTs,
						evidenceSnippet: cleanSnippet(`${item.title} (${item.acceptanceProof})`),
					});

					recordEffortTouch(acc, {
						effortId,
						title: effortTitle,
						projectName: ws.workspaceLabel,
						status: 'verified',
						vv: perPersonaVv,
						tokens: 0,
						costUsd: null,
						timestampMs: itemTs,
					});
				}
			}

			// Ingest standalone `.measureup.json` baseline only when no per-item RainMaker items exist
			const muSummary = ws.sidecars.measureup;
			if (muSummary && muSummary.verifiedValueTotal > 0 && verifiedRmItems.length === 0) {
				const muTs = muSummary.updatedAtMs ?? 0;
				if (muTs === 0 || inTimeRange(muTs, input.sinceMs, input.untilMs)) {
					const acc = getPersona('measureup');
					if (acc) {
						const localRunId = `tierB:measureup:${ws.workspaceHash}:baseline:measureup`;
						seenTierBLocalRunIds.add(localRunId);
						acc.provenance.add('flashmob_telemetry');
						acc.tierBRuns += 1;
						acc.totalTurnsCount += 1;
						acc.verifiedRunsCount += 1;
						acc.totalAuditedVv += muSummary.verifiedValueTotal;
						totalAuditedVv += muSummary.verifiedValueTotal;
						recordTimestamp(acc, muTs);
					}
				}
			}
		}

		// Ingest standalone `board.md` slices, gate verdicts, verifications, and evidence receipts
		// whenever `wave-telemetry.sqlite` is absent for that FlashMob slug.
		const waveCoveredSlugs = new Set((ws.waveTelemetry ?? []).map((ev) => ev.flashmobSlug));
		for (const board of ws.boards ?? []) {
			if (waveCoveredSlugs.has(board.slug)) continue;
			const boardTs =
				typeof board.updatedAtMs === 'number' && board.updatedAtMs > 0 ? board.updatedAtMs : 0;
			if (boardTs > 0 && !inTimeRange(boardTs, input.sinceMs, input.untilMs)) continue;

			const boardGatesOk =
				board.auditGates.disjointOwnership !== 'fail' &&
				board.auditGates.verified1to4 !== 'fail' &&
				board.auditGates.idempotentBoard !== 'fail';
			const effortId = `flashmob:${board.slug}`;
			const effortTitle = board.plan?.title ?? board.slug;
			const multiPersonaCount = new Set(
				Object.values(board.briefs)
					.map((b) =>
						resolveCrewHandleToPersonaId(b.handle, {
							briefPersonaName: b.personaName,
							context: handleResolverCtx,
						})
					)
					.filter((id): id is string => Boolean(id))
			).size;

			const rosterKindByHandle = buildBoardRosterKindMap(board);

			// Group work deliverables and verifier reviews per worker slice handle
			const sliceBuckets = new Map<
				string,
				{
					handle: string;
					personaId: string;
					workPosts: typeof board.posts;
					reviewPosts: typeof board.posts;
				}
			>();
			const ensureSlice = (
				handleKey: string,
				personaId: string | null
			): ReturnType<typeof sliceBuckets.get> => {
				if (!handleKey || !personaId) return undefined;
				let bucket = sliceBuckets.get(handleKey);
				if (!bucket) {
					bucket = { handle: handleKey, personaId, workPosts: [], reviewPosts: [] };
					sliceBuckets.set(handleKey, bucket);
				}
				return bucket;
			};

			const markBoardPostSeen = (
				postNumber: number,
				workerHandle: string,
				workerPersonaId: string
			): void => {
				seenTierBLocalRunIds.add(
					formatTierBBoardLocalRunId(ws.workspaceHash, board.slug, postNumber, workerPersonaId)
				);
				if (workerHandle && workerHandle !== workerPersonaId) {
					seenTierBLocalRunIds.add(
						formatTierBBoardLocalRunId(ws.workspaceHash, board.slug, postNumber, workerHandle)
					);
				}
			};

			for (const post of board.posts) {
				const classified = classifyBoardPostForTelemetry(board, post, {
					context: handleResolverCtx,
					rosterKindByHandle,
				});
				if (classified.kind === 'skip') continue;

				if (classified.kind === 'verifier_review') {
					const targetSlice = ensureSlice(classified.workerHandle, classified.workerPersonaId);
					if (targetSlice) {
						targetSlice.reviewPosts.push(post);
						markBoardPostSeen(post.postNumber, targetSlice.handle, targetSlice.personaId);
					}
					// Credit reviewer persona for performing verification
					if (
						classified.reviewerPersonaId &&
						(post.verdict === 'pass' || post.verdict === 'reject')
					) {
						const reviewerAcc = getPersona(classified.reviewerPersonaId);
						if (reviewerAcc) {
							reviewerAcc.provenance.add('flashmob_telemetry');
							reviewerAcc.verificationsPerformed += 1;
							if (boardTs > 0) recordTimestamp(reviewerAcc, boardTs);
						}
					}
					continue;
				}

				// Worker deliverable / worker-to-verifier handoff post
				const authorSlice = ensureSlice(classified.workerHandle, classified.workerPersonaId);
				if (authorSlice) {
					authorSlice.workPosts.push(post);
					markBoardPostSeen(post.postNumber, authorSlice.handle, authorSlice.personaId);
				}
			}

			for (const slice of sliceBuckets.values()) {
				// Skip pure verifier handles that never authored their own slice deliverable
				const isPureVerifier =
					slice.workPosts.length === 0 &&
					slice.reviewPosts.length === 0 &&
					rosterKindByHandle.get(slice.handle) === 'verifier';
				if (isPureVerifier) continue;

				const acc = getPersona(slice.personaId);
				if (!acc) continue;

				// Check if Tier A already owns this slice in the SAME workspace / effort
				const matchedInTierA =
					tierASliceKeys.has(`${ws.workspaceHash}::${slice.handle}::${acc.personaId}`) ||
					tierASliceKeys.has(`${effortId}::${slice.handle}::${acc.personaId}`);
				if (matchedInTierA) continue;

				const sliceKey = `b:${ws.workspaceHash}:${board.slug}:${slice.handle}`;
				acc.provenance.add('flashmob_telemetry');
				acc.tierBRuns += 1;
				acc.totalTurnsCount += 1;
				acc.slicesOwnedKeys.add(sliceKey);
				acc.distinctEffortKeys.add(`flashmob:${ws.workspaceHash}:${board.slug}`);

				const roundsFromBoard = findBoardReviewRoundsCaseInsensitive(
					board.reviewRoundsByWorker,
					slice.handle
				);
				const rounds =
					typeof roundsFromBoard === 'number' && roundsFromBoard > 0
						? roundsFromBoard
						: Math.max(1, slice.reviewPosts.length);
				if (slice.reviewPosts.length > 0 || roundsFromBoard) {
					acc.reviewRoundsSamples.push(rounds);
					if (rounds > acc.maxReviewRounds) {
						acc.maxReviewRounds = rounds;
					}
				}

				const lastReview =
					slice.reviewPosts.length > 0 ? slice.reviewPosts[slice.reviewPosts.length - 1] : null;
				const hasPassingReview = slice.reviewPosts.some((p) => p.verdict === 'pass');
				const hasRejectReview = slice.reviewPosts.some(
					(p) => p.verdict === 'reject' || p.verdict === 'blocked'
				);
				const slicePassed =
					boardGatesOk &&
					hasPassingReview &&
					lastReview?.verdict !== 'reject' &&
					lastReview?.verdict !== 'blocked';

				const cleanFirstPass = slicePassed && rounds <= 1 && !hasRejectReview;
				if (slice.reviewPosts.length > 0) {
					recordSliceGateOutcome(acc, sliceKey, cleanFirstPass);
					acc.evaluatedGateRunsCount += 1;
					if (rounds > 1 || hasRejectReview) {
						acc.retryChurnRunsCount += 1;
					}
					if (!slicePassed && hasRejectReview) {
						acc.failedGateRunsCount += 1;
					}
				}

				const explicitVvPost =
					slice.reviewPosts.find((p) => p.verdict === 'pass' && p.explicitVvAward) ??
					slice.workPosts.find((p) => p.explicitVvAward) ??
					null;
				// INV-14: retried standalone board slices keep eventual verification & retry history,
				// but strictly yield 0.0 audited VV unless clean first-pass.
				const explicitVv =
					cleanFirstPass && explicitVvPost?.explicitVvAward ? explicitVvPost.explicitVvAward : null;
				const vv = explicitVv ? explicitVv.vv : 0;
				const effectiveTs = boardTs > 0 ? boardTs : nowMs;
				if (boardTs > 0) recordTimestamp(acc, boardTs);

				if (slicePassed) {
					acc.verifiedRunsCount += 1;
					acc.specialtyCounters.slicesVerified += 1;
					effortVerified.add(effortId);
					if (vv > 0) {
						acc.totalAuditedVv += vv;
						totalAuditedVv += vv;
					}

					const bestPost = lastReview ?? slice.workPosts[slice.workPosts.length - 1] ?? null;
					const workBody = slice.workPosts[slice.workPosts.length - 1]?.body ?? '';
					const reviewBody = lastReview?.body ?? '';
					const snippetSource =
						reviewBody || workBody || `FlashMob ${board.slug} slice @${slice.handle} verified`;

					acc.candidates.push({
						candidateId: `flashmob:${ws.workspaceHash}:${board.slug}:${slice.handle}`,
						personaId: acc.personaId,
						sourceTier: 'B',
						sourceKind: 'flashmob_telemetry',
						effortId,
						effortTitle,
						workspaceHash: ws.workspaceHash,
						workspaceLabel: ws.workspaceLabel,
						runId: null,
						statId: null,
						flashmobSlug: board.slug,
						postNumber: bestPost?.postNumber ?? null,
						sliceId: slice.handle,
						milestoneId: null,
						releaseVersion: null,
						commitSha: null,
						effectiveVv: vv,
						vvTier: explicitVv ? 'tier_b_board' : 'unscored_board_approved',
						tokensInput: 0,
						tokensOutput: 0,
						tokensCacheRead: 0,
						tokensCacheWrite: 0,
						billableTokens: 0,
						costUsd: null,
						retryCount: Math.max(0, rounds - 1),
						gatePassed: true,
						acceptedBy: explicitVv?.acceptedBy ?? null,
						checkerHandle: lastReview?.from ?? null,
						vibesSealVerified: null,
						hasVerifiedRelease: false,
						hasCanonOrTeamLink: false,
						isMultiPersonaEffort: multiPersonaCount >= 2,
						isActiveOnTrackOrApproved: true,
						domainSignals: { slicesVerified: 1 },
						timestampMs: effectiveTs,
						evidenceSnippet: cleanSnippet(snippetSource),
					});
				} else {
					acc.unverifiedRunsCount += 1;
					acc.unverifiedEvents.push({
						timestampMs: effectiveTs,
						tokensTotal: 0,
						costUsd: null,
					});
				}

				recordEffortTouch(acc, {
					effortId,
					title: effortTitle,
					projectName: ws.workspaceLabel,
					status: slicePassed ? 'verified' : 'active',
					vv,
					tokens: 0,
					costUsd: null,
					timestampMs: boardTs,
				});
			}
		}

		for (const ev of ws.waveTelemetry ?? []) {
			if (!inTimeRange(ev.recordedAtMs, input.sinceMs, input.untilMs)) continue;
			const acc = getPersona(ev.personaId);
			if (!acc) continue;

			// Intra-Tier-B dedup on repeated imports
			const importKey = `${ws.workspaceHash}::${ev.flashmobSlug}::${ev.waveNumber}::${ev.sliceId}::${acc.personaId}::${ev.recordedAtMs}`;
			seenTierBLocalRunIds.add(
				`tierB:wave:${ws.workspaceHash}:${ev.flashmobSlug}:${ev.sliceId}:w${ev.waveNumber}:${acc.personaId}`
			);
			if (seenTierBWaveKeys.has(importKey)) {
				suppressedDuplicateTokens += ev.tokensInput + ev.tokensOutput + ev.tokensCacheRead;
				if (ev.estimatedCostUsd !== null) suppressedDuplicateCostUsd += ev.estimatedCostUsd;
				continue;
			}
			seenTierBWaveKeys.add(importKey);

			// Record wave window for Tier C temporal overlap suppression
			if (ev.recordedAtMs > 0) {
				tierBWaveWindows.push({
					workspaceHash: ws.workspaceHash,
					personaId: acc.personaId,
					startMs: Math.max(0, ev.recordedAtMs - Math.max(0, ev.latencyMs)),
					endMs: ev.recordedAtMs,
				});
			}

			// Check if Tier A already owns this slice's tokens/cost/VV in the SAME workspace / effort
			const waveEffortId = `flashmob:${ev.flashmobSlug}`;
			const matchedInTierA =
				tierASliceKeys.has(`${ws.workspaceHash}::${ev.sliceId}::${acc.personaId}`) ||
				tierASliceKeys.has(`${waveEffortId}::${ev.sliceId}::${acc.personaId}`);

			const grossTok = ev.tokensInput + ev.tokensOutput + ev.tokensCacheRead;
			const billableTok = ev.tokensInput + ev.tokensOutput;

			// Review rounds are useful supplementary metadata even when Tier A owns tokens
			const reviewRounds = 1 + Math.max(0, ev.retryCount);
			acc.reviewRoundsSamples.push(reviewRounds);
			if (reviewRounds > acc.maxReviewRounds) {
				acc.maxReviewRounds = reviewRounds;
			}

			// Credit verifier persona if distinct checker performed verification
			if (ev.checkerHandle && (ev.checkerVerdict === 'pass' || ev.checkerVerdict === 'reject')) {
				const checkerPersonaId = resolveCrewHandleToPersonaId(ev.checkerHandle, {
					context: handleResolverCtx,
				});
				if (checkerPersonaId && checkerPersonaId !== acc.personaId) {
					const checkerAcc = getPersona(checkerPersonaId);
					if (checkerAcc) {
						checkerAcc.provenance.add('flashmob_telemetry');
						checkerAcc.verificationsPerformed += 1;
						if (ev.checkerVerdict === 'pass') {
							checkerAcc.specialtyCounters.slicesVerified += 1;
						}
					}
				}
			}

			if (matchedInTierA) {
				suppressedDuplicateTokens += grossTok;
				if (ev.estimatedCostUsd !== null) {
					suppressedDuplicateCostUsd += ev.estimatedCostUsd;
				}
				// Enrich matching Tier A candidate ONLY when workspace & slice identity match
				for (const cand of acc.candidates) {
					if (
						cand.workspaceHash === ws.workspaceHash &&
						cand.sliceId === ev.sliceId &&
						cand.flashmobSlug === null
					) {
						cand.flashmobSlug = ev.flashmobSlug || null;
						cand.checkerHandle = ev.checkerHandle;
						cand.retryCount = Math.max(cand.retryCount, ev.retryCount);
					}
				}
				continue;
			}

			// Unmatched Tier B standalone FlashMob slice
			acc.provenance.add('flashmob_telemetry');
			acc.tierBRuns += 1;
			acc.totalTurnsCount += 1;
			acc.tokensInput += ev.tokensInput;
			acc.tokensOutput += ev.tokensOutput;
			acc.tokensCacheRead += ev.tokensCacheRead;
			totalReconciledTokens += grossTok;
			tierBTokens += grossTok;

			const isPriced =
				typeof ev.estimatedCostUsd === 'number' && Number.isFinite(ev.estimatedCostUsd);
			if (isPriced) acc.pricedTurnsCount += 1;
			if (ev.estimatedCostUsd !== null) {
				acc.totalCostUsd += ev.estimatedCostUsd;
				acc.hasAnyPricedTurn = true;
				totalReconciledCostSum += ev.estimatedCostUsd;
				hasAnyReconciledCost = true;
			}

			const sliceKey = `b:${ws.workspaceHash}:${ev.flashmobSlug}:${ev.sliceId}`;
			acc.slicesOwnedKeys.add(sliceKey);
			acc.distinctEffortKeys.add(`flashmob:${ws.workspaceHash}:${ev.flashmobSlug}`);

			if (ev.recordedAtMs > 0 && ev.latencyMs > 0) {
				acc.activeIntervals.push({
					startMs: Math.max(1, ev.recordedAtMs - ev.latencyMs),
					endMs: ev.recordedAtMs,
				});
				acc.rawTurnDurationsMs.push(ev.latencyMs);
			}
			recordTimestamp(acc, ev.recordedAtMs);

			const board = boardBySlug.get(ev.flashmobSlug);
			const evSliceNorm = normalizeId(ev.sliceId);
			const boardMeta = evSliceNorm
				? tierBBoardMetadataBySlice.get(`${ws.workspaceHash}::${ev.flashmobSlug}::${evSliceNorm}`)
				: undefined;
			const checkerIsDistinct =
				ev.checkerHandle !== null &&
				normalizeId(ev.checkerHandle) !== acc.personaId &&
				resolveCrewHandleToPersonaId(ev.checkerHandle, {
					context: handleResolverCtx,
				}) !== acc.personaId;

			const boardGatesApproved = board
				? board.auditGates.disjointOwnership !== 'fail' &&
					board.auditGates.verified1to4 !== 'fail' &&
					board.auditGates.idempotentBoard !== 'fail'
				: true;
			const slicePassed = ev.checkerVerdict === 'pass' && checkerIsDistinct && boardGatesApproved;

			if (
				ev.checkerVerdict === 'pass' ||
				ev.checkerVerdict === 'reject' ||
				ev.checkerVerdict === 'error'
			) {
				const cleanFirstPass = slicePassed && ev.retryCount === 0;
				recordSliceGateOutcome(acc, sliceKey, cleanFirstPass);
				acc.evaluatedGateRunsCount += 1;
				const isRetryEvent = ev.retryCount > 0;
				const isFailedVerdict = ev.checkerVerdict === 'reject' || ev.checkerVerdict === 'error';
				if (isRetryEvent) {
					acc.retryChurnRunsCount += 1;
				}
				if (isFailedVerdict) {
					acc.failedGateRunsCount += 1;
					effortFaults.add(`flashmob:${ev.flashmobSlug}`);
				}
				if (isRetryEvent || isFailedVerdict) {
					acc.retryBillableTokens += billableTok;
				}
			}

			// Tier B Honest VV Rule: NEVER invent VV without explicit signed tag on APPROVED board
			let provisionalVv = 0.0;
			let vvTier: 'tier_b_board' | 'unscored_board_approved' = 'unscored_board_approved';
			let acceptedBy: CrewAcceptanceAuthority | null = null;

			if (slicePassed) {
				acc.verifiedRunsCount += 1;
				effortVerified.add(`flashmob:${ev.flashmobSlug}`);
				if (
					boardMeta?.explicitVv &&
					ev.retryCount === 0 &&
					!consumedBoardAwardKeys.has(boardMeta.awardKey)
				) {
					consumedBoardAwardKeys.add(boardMeta.awardKey);
					provisionalVv = boardMeta.explicitVv.vv;
					acceptedBy = boardMeta.explicitVv.acceptedBy;
					vvTier = 'tier_b_board';
					acc.totalAuditedVv += provisionalVv;
					totalAuditedVv += provisionalVv;
				}

				const effortTitle = board?.plan?.title ?? ev.flashmobSlug;
				acc.candidates.push({
					candidateId: `flashmob:${ws.workspaceHash}:${ev.flashmobSlug}:${ev.sliceId}:w${ev.waveNumber}`,
					personaId: acc.personaId,
					sourceTier: 'B',
					sourceKind: 'flashmob_telemetry',
					effortId: `flashmob:${ev.flashmobSlug}`,
					effortTitle,
					workspaceHash: ws.workspaceHash,
					workspaceLabel: ws.workspaceLabel,
					runId: null,
					statId: null,
					flashmobSlug: ev.flashmobSlug,
					postNumber: boardMeta?.postNumber ?? null,
					sliceId: ev.sliceId || null,
					milestoneId: null,
					releaseVersion: null,
					commitSha: null,
					effectiveVv: provisionalVv,
					vvTier,
					tokensInput: ev.tokensInput,
					tokensOutput: ev.tokensOutput,
					tokensCacheRead: ev.tokensCacheRead,
					tokensCacheWrite: 0,
					billableTokens: billableTok,
					costUsd: ev.estimatedCostUsd,
					retryCount: ev.retryCount,
					gatePassed: true,
					acceptedBy,
					checkerHandle: ev.checkerHandle,
					vibesSealVerified: null,
					hasVerifiedRelease: false,
					hasCanonOrTeamLink: false,
					isMultiPersonaEffort: (board?.roster.length ?? 0) >= 2,
					isActiveOnTrackOrApproved: true,
					domainSignals: { slicesVerified: 1 },
					timestampMs: ev.recordedAtMs,
					evidenceSnippet: cleanSnippet(
						`FlashMob ${ev.flashmobSlug} slice ${ev.sliceId} verified by ${ev.checkerHandle ?? 'verifier'}`
					),
				});
			}

			recordEffortTouch(acc, {
				effortId: `flashmob:${ev.flashmobSlug}`,
				title: board?.plan?.title ?? ev.flashmobSlug,
				projectName: ws.workspaceLabel,
				status: slicePassed ? 'verified' : 'active',
				vv: provisionalVv,
				tokens: grossTok,
				costUsd: ev.estimatedCostUsd,
				timestampMs: ev.recordedAtMs,
			});
		}
	}

	// -----------------------------------------------------------------------
	// TIER C1: Maestro `stats.db` Attributed Turns (strictly 0.0 VV, INV-14)
	// -----------------------------------------------------------------------
	const maestroCoveredSessionKeys = new Set<string>();
	const seenTierCLocalRunIds = new Set<string>();
	const maestroStats = input.maestroStats;

	if (maestroStats && maestroStats.status === 'ok') {
		for (const turn of maestroStats.attributedTurns) {
			if (!inTimeRange(turn.startTimeMs, input.sinceMs, input.untilMs)) continue;
			if (targetWorkspaceHash !== null && turn.workspaceHash !== targetWorkspaceHash) continue;
			if (targetEnclaveId === null) {
				if (turn.workspaceHash && withheldWorkspaceHashes.has(turn.workspaceHash)) continue;
			} else if (
				!turn.workspaceHash ||
				(!enclavePermittedWorkspaceHashes.has(turn.workspaceHash) &&
					!permittedWorkspaceHashSet.has(turn.workspaceHash))
			) {
				continue;
			}

			const acc = getPersona(turn.personaId);
			if (!acc) continue;
			seenTierCLocalRunIds.add(
				`tierC:stats:${turn.sessionId}:${turn.startTimeMs}:${acc.personaId}`
			);

			const grossTok =
				turn.tokensInput + turn.tokensOutput + turn.tokensCacheRead + turn.tokensCacheWrite;

			// Track stable session identity for intra-Tier-C dedup against `harness_sessions_cache`
			if (turn.sessionId && turn.sessionId.trim().length > 0) {
				maestroCoveredSessionKeys.add(turn.sessionId.trim());
			}

			// Priority 4a: Reconcile against Tier A `runs.harness_session_ref`
			const matchedTierA =
				tierAHarnessSessionRefs.has(turn.sessionId) ||
				tierAHarnessSessionRefs.has(
					`${normalizeId(turn.agentType)}::${turn.sessionId}::${acc.personaId}`
				);
			if (matchedTierA) {
				suppressedDuplicateTokens += grossTok;
				if (turn.costUsd !== null) suppressedDuplicateCostUsd += turn.costUsd;
				continue;
			}

			// Priority 4b: Reconcile against Tier B wave overlap on same (workspaceHash, personaId)
			const turnEndMs = turn.startTimeMs + Math.max(0, turn.durationMs);
			const matchedTierB = tierBWaveWindows.some(
				(w) =>
					w.workspaceHash === turn.workspaceHash &&
					w.personaId === acc.personaId &&
					turn.startTimeMs <= w.endMs &&
					turnEndMs >= w.startMs
			);
			if (matchedTierB) {
				suppressedDuplicateTokens += grossTok;
				if (turn.costUsd !== null) suppressedDuplicateCostUsd += turn.costUsd;
				continue;
			}

			// Unmatched Tier C turn: strictly 0.0 VV (`Unverified / Pending Gate`)
			acc.provenance.add('maestro_live');
			acc.tierCRuns += 1;
			acc.totalTurnsCount += 1;
			acc.unverifiedRunsCount += 1;
			acc.tokensInput += turn.tokensInput;
			acc.tokensOutput += turn.tokensOutput;
			acc.tokensCacheRead += turn.tokensCacheRead;
			acc.tokensCacheWrite += turn.tokensCacheWrite;
			totalReconciledTokens += grossTok;
			tierCTokens += grossTok;

			if (turn.isPriced) {
				acc.pricedTurnsCount += 1;
			}
			if (turn.costUsd !== null) {
				acc.totalCostUsd += turn.costUsd;
				acc.unverifiedCostUsd += turn.costUsd;
				acc.hasAnyPricedTurn = true;
				acc.hasUnverifiedCost = true;
				totalReconciledCostSum += turn.costUsd;
				hasAnyReconciledCost = true;
			}

			if (turn.startTimeMs > 0 && turn.durationMs > 0) {
				acc.activeIntervals.push({
					startMs: turn.startTimeMs,
					endMs: turn.startTimeMs + turn.durationMs,
				});
				acc.rawTurnDurationsMs.push(turn.durationMs);
			}
			recordTimestamp(acc, turn.startTimeMs);
			acc.unverifiedEvents.push({
				timestampMs: turn.startTimeMs,
				tokensTotal: grossTok,
				costUsd: turn.costUsd,
			});
		}
	}

	// -----------------------------------------------------------------------
	// TIER C2: Crew `ledger.db` `harness_sessions_cache` with INTRA-TIER-C DEDUP
	// -----------------------------------------------------------------------
	if (ledger && ledger.ledgerStatus === 'connected') {
		// Known non-generic workspace labels belonging to `targetWorkspaceHash` (fallback for
		// legacy `harness_sessions_cache` rows that predate `workspaceHash`/`effortId` columns).
		const targetWorkspaceLabels = new Set<string>();
		if (targetWorkspaceHash !== null) {
			for (const ws of filteredWorkspaces) {
				const lbl = normalizeId(ws.workspaceLabel);
				if (lbl && lbl !== 'workspace') targetWorkspaceLabels.add(lbl);
			}
			for (const eff of permittedEffortsById.values()) {
				const lbl = normalizeId(eff.workspaceLabel);
				if (lbl && lbl !== 'workspace') targetWorkspaceLabels.add(lbl);
			}
		}

		for (const cachedSession of ledger.harnessSessionsCache) {
			if (!inTimeRange(cachedSession.updatedAtMs, input.sinceMs, input.untilMs)) continue;
			if (cachedSession.attributedPersonas.length === 0) continue;

			// Scope Tier C2 harness_sessions_cache strictly to `targetWorkspaceHash` when
			// `workspaceScope === 'current'` (fail closed when row cannot be attributed to target).
			if (targetWorkspaceHash !== null) {
				const rowWsHash = cachedSession.workspaceHash?.trim() || null;
				const rowEffortId = cachedSession.effortId?.trim() || null;
				const matchesHash = rowWsHash !== null && rowWsHash === targetWorkspaceHash;
				const matchesEffort = rowEffortId !== null && permittedEffortsById.has(rowEffortId);
				const rowLabel = normalizeId(cachedSession.workspaceLabel);
				const matchesLabel =
					rowWsHash === null &&
					rowEffortId === null &&
					rowLabel.length > 0 &&
					rowLabel !== 'workspace' &&
					targetWorkspaceLabels.has(rowLabel);
				if (!matchesHash && !matchesEffort && !matchesLabel) {
					continue;
				}
			}

			const grossTok =
				cachedSession.tokensInput +
				cachedSession.tokensOutput +
				cachedSession.tokensCacheRead +
				cachedSession.tokensCacheWrite;

			// 1. Suppress if already accounted for in Tier A `runs.harness_session_ref`
			if (tierAHarnessSessionRefs.has(cachedSession.sessionKey)) {
				suppressedDuplicateTokens += grossTok;
				if (cachedSession.costUsd !== null) suppressedDuplicateCostUsd += cachedSession.costUsd;
				continue;
			}

			// 2. INTRA-TIER-C DEDUP: require a matching stable session ID (never suppress distinct
			//    sessions solely because they share harness, workspace label, and persona).
			const normalizedSessionKey = cachedSession.sessionKey.trim();
			const matchedBySessionKey =
				normalizedSessionKey.length > 0 && maestroCoveredSessionKeys.has(normalizedSessionKey);
			if (matchedBySessionKey) {
				intraTierCDedupedSessions += 1;
				suppressedDuplicateTokens += grossTok;
				if (cachedSession.costUsd !== null) suppressedDuplicateCostUsd += cachedSession.costUsd;
				continue;
			}

			// 3. Unmatched Tier C harness cache entry: conserve tokens/cost by splitting evenly across attributed personas
			const uniquePersonas = Array.from(
				new Set(cachedSession.attributedPersonas.map(normalizeId).filter(Boolean))
			);
			if (uniquePersonas.length === 0) continue;

			const split = uniquePersonas.length;
			totalReconciledTokens += grossTok;
			tierCTokens += grossTok;
			if (cachedSession.costUsd !== null) {
				totalReconciledCostSum += cachedSession.costUsd;
				hasAnyReconciledCost = true;
			}

			for (const pid of uniquePersonas) {
				const acc = getPersona(pid);
				if (!acc) continue;
				acc.provenance.add('maestro_live');
				acc.tierCRuns += 1;
				acc.totalTurnsCount += 1;
				acc.unverifiedRunsCount += 1;
				acc.tokensInput += Math.round(cachedSession.tokensInput / split);
				acc.tokensOutput += Math.round(cachedSession.tokensOutput / split);
				acc.tokensCacheRead += Math.round(cachedSession.tokensCacheRead / split);
				acc.tokensCacheWrite += Math.round(cachedSession.tokensCacheWrite / split);
				if (typeof cachedSession.costUsd === 'number' && Number.isFinite(cachedSession.costUsd)) {
					acc.pricedTurnsCount += 1;
				}
				if (cachedSession.costUsd !== null) {
					const shareCost = cachedSession.costUsd / split;
					acc.totalCostUsd += shareCost;
					acc.unverifiedCostUsd += shareCost;
					acc.hasAnyPricedTurn = true;
					acc.hasUnverifiedCost = true;
				}
				recordTimestamp(acc, cachedSession.updatedAtMs);
				acc.unverifiedEvents.push({
					timestampMs: cachedSession.updatedAtMs,
					tokensTotal: Math.round(grossTok / split),
					costUsd: cachedSession.costUsd !== null ? cachedSession.costUsd / split : null,
				});
			}
		}
	}

	// -----------------------------------------------------------------------
	// Local Cached Runs (deduplicated against live Tier A / B / C sources)
	// Preserves per-agent, per-project, per-run VVU history across closed workspaces.
	// -----------------------------------------------------------------------
	for (const run of input.localRuns ?? []) {
		if (!inTimeRange(run.createdAtMs, input.sinceMs, input.untilMs)) continue;
		if (targetWorkspaceHash !== null && run.workspaceHash !== targetWorkspaceHash) continue;
		const runEnclaveId = typeof run.enclaveId === 'string' ? run.enclaveId.trim() || null : null;
		if (targetEnclaveId === null) {
			if (runEnclaveId !== null || withheldWorkspaceHashes.has(run.workspaceHash)) continue;
		} else if (runEnclaveId !== targetEnclaveId) {
			continue;
		}
		const normalizedTierALocalRunId = run.localRunId.replace(
			/^tierA:[0-9a-f]{16}:(.+)$/i,
			'tierA:$1'
		);
		const normalizedTierAIdempotencyKey =
			run.idempotencyKey !== null
				? run.idempotencyKey.replace(/^tierA:[0-9a-f]{16}:(.+)$/i, 'tierA:$1')
				: null;
		const isDupTierA =
			tierAIdempotencyKeys.has(run.localRunId) ||
			tierAIdempotencyKeys.has(normalizedTierALocalRunId) ||
			(run.idempotencyKey !== null &&
				(tierAIdempotencyKeys.has(run.idempotencyKey) ||
					(normalizedTierAIdempotencyKey !== null &&
						tierAIdempotencyKeys.has(normalizedTierAIdempotencyKey))));
		const isDupTierB = seenTierBLocalRunIds.has(run.localRunId);
		const isDupTierC =
			seenTierCLocalRunIds.has(run.localRunId) ||
			(run.localRunId.startsWith('tierC:live:') &&
				run.taskId !== null &&
				maestroCoveredSessionKeys.has(run.taskId));
		if (isDupTierA || isDupTierB || isDupTierC) {
			const dupTok =
				run.tokensInput + run.tokensOutput + run.tokensCacheRead + run.tokensCacheWrite;
			suppressedDuplicateTokens += dupTok;
			if (run.costUsd !== null) suppressedDuplicateCostUsd += run.costUsd;
			continue;
		}
		const acc = getPersona(run.personaId);
		if (!acc) continue;
		const grossTok =
			run.tokensInput + run.tokensOutput + run.tokensCacheRead + run.tokensCacheWrite;
		const isAuditedTier =
			(run.sourceTier === 'A' || run.sourceTier === 'B') && run.gatePassed && !run.isRetryChurn;
		const effectiveLocalVv =
			isAuditedTier && Number.isFinite(run.verifiedValueVv) && run.verifiedValueVv > 0
				? run.verifiedValueVv
				: 0;

		if (run.sourceTier === 'A') {
			acc.provenance.add('crew_ledger');
			acc.tierARuns += 1;
		} else if (run.sourceTier === 'B') {
			acc.provenance.add('flashmob_telemetry');
			acc.tierBRuns += 1;
		} else {
			acc.provenance.add('maestro_live');
			acc.tierCRuns += 1;
		}
		acc.totalTurnsCount += 1;
		const localSliceKey = run.sliceId
			? `local:${run.workspaceHash}:${run.flashmobSlug ?? run.effortId ?? 'run'}:${run.sliceId}`
			: null;
		if (localSliceKey) {
			acc.slicesOwnedKeys.add(localSliceKey);
		}
		if (run.effortId || run.flashmobSlug) {
			acc.distinctEffortKeys.add(
				run.effortId ?? `flashmob:${run.workspaceHash}:${run.flashmobSlug}`
			);
		}
		acc.specialtyCounters.slicesVerified += Math.max(0, run.slicesVerified);
		acc.specialtyCounters.frictionRemoved += Math.max(0, run.frictionRemoved);
		acc.specialtyCounters.vectorsBlocked += Math.max(0, run.vectorsBlocked);
		acc.specialtyCounters.invariantsLocked += Math.max(0, run.invariantsLocked);
		acc.specialtyCounters.rootCausesResolved += Math.max(0, run.rootCausesResolved);
		acc.specialtyCounters.liveGlassProofs += Math.max(0, run.liveGlassProofs);
		acc.specialtyCounters.bloatCutUsd += Math.max(0, run.bloatCutUsd);

		if (run.sourceTier === 'A' || run.sourceTier === 'B') {
			const gateKey = localSliceKey ?? `local-run:${run.localRunId}`;
			recordSliceGateOutcome(acc, gateKey, run.gatePassed && !run.isRetryChurn);
			acc.evaluatedGateRunsCount += 1;
			if (run.isRetryChurn) {
				acc.retryChurnRunsCount += 1;
				acc.retryBillableTokens += run.tokensInput + run.tokensOutput + run.tokensCacheWrite;
			}
		}

		if (isAuditedTier) {
			acc.verifiedRunsCount += 1;
			if (effectiveLocalVv > 0) {
				acc.totalAuditedVv += effectiveLocalVv;
				totalAuditedVv += effectiveLocalVv;
			}
			const effortId = run.effortId ?? (run.flashmobSlug ? `flashmob:${run.flashmobSlug}` : null);
			const effortTitle = run.effortLabel || run.flashmobSlug || run.summary || 'Crew Run';
			acc.candidates.push({
				candidateId: run.localRunId,
				personaId: acc.personaId,
				sourceTier: run.sourceTier === 'A' ? 'A' : 'B',
				sourceKind: run.sourceTier === 'A' ? 'crew_ledger' : 'flashmob_telemetry',
				effortId,
				effortTitle,
				workspaceHash: run.workspaceHash,
				workspaceLabel: run.workspaceLabel || 'Workspace',
				runId: run.localRunId,
				statId: null,
				flashmobSlug: run.flashmobSlug,
				postNumber: null,
				sliceId: run.sliceId,
				milestoneId: null,
				releaseVersion: null,
				commitSha: null,
				effectiveVv: effectiveLocalVv,
				vvTier:
					effectiveLocalVv > 0
						? run.sourceTier === 'A'
							? 'tier_a_ledger'
							: 'tier_b_board'
						: 'unscored_board_approved',
				tokensInput: run.tokensInput,
				tokensOutput: run.tokensOutput,
				tokensCacheRead: run.tokensCacheRead,
				tokensCacheWrite: run.tokensCacheWrite,
				billableTokens: run.tokensInput + run.tokensOutput + run.tokensCacheWrite,
				costUsd: run.costUsd,
				retryCount: run.isRetryChurn ? 1 : 0,
				gatePassed: true,
				acceptedBy: run.acceptedBy,
				checkerHandle: null,
				vibesSealVerified: null,
				hasVerifiedRelease: false,
				hasCanonOrTeamLink: false,
				isMultiPersonaEffort: Boolean(run.flashmobSlug),
				isActiveOnTrackOrApproved: true,
				domainSignals: {
					slicesVerified: run.slicesVerified,
					frictionRemoved: run.frictionRemoved,
					vectorsBlocked: run.vectorsBlocked,
					invariantsLocked: run.invariantsLocked,
					rootCausesResolved: run.rootCausesResolved,
					liveGlassProofs: run.liveGlassProofs,
					bloatCutUsd: run.bloatCutUsd,
				},
				timestampMs: run.createdAtMs > 0 ? run.createdAtMs : nowMs,
				evidenceSnippet: cleanSnippet(run.summary || effortTitle),
			});
		} else {
			acc.unverifiedRunsCount += 1;
			acc.unverifiedEvents.push({
				timestampMs: run.createdAtMs > 0 ? run.createdAtMs : nowMs,
				tokensTotal: grossTok,
				costUsd: run.costUsd,
			});
		}
		acc.tokensInput += run.tokensInput;
		acc.tokensOutput += run.tokensOutput;
		acc.tokensCacheRead += run.tokensCacheRead;
		acc.tokensCacheWrite += run.tokensCacheWrite;
		totalReconciledTokens += grossTok;
		if (run.sourceTier === 'A') {
			tierATokens += grossTok;
		} else if (run.sourceTier === 'B') {
			tierBTokens += grossTok;
		} else {
			tierCTokens += grossTok;
		}
		if (typeof run.costUsd === 'number' && Number.isFinite(run.costUsd)) acc.pricedTurnsCount += 1;
		if (run.costUsd !== null) {
			acc.totalCostUsd += run.costUsd;
			if (!isAuditedTier) {
				acc.unverifiedCostUsd += run.costUsd;
				acc.hasUnverifiedCost = true;
			}
			acc.hasAnyPricedTurn = true;
			totalReconciledCostSum += run.costUsd;
			hasAnyReconciledCost = true;
		}
		if (run.durationMs > 0) {
			acc.rawTurnDurationsMs.push(run.durationMs);
			if (run.createdAtMs > 0) {
				acc.activeIntervals.push({
					startMs: Math.max(1, run.createdAtMs - run.durationMs),
					endMs: run.createdAtMs,
				});
			}
		}
		if (run.effortId || run.flashmobSlug) {
			recordEffortTouch(acc, {
				effortId: run.effortId ?? `flashmob:${run.flashmobSlug}`,
				title: run.effortLabel || run.flashmobSlug || run.summary || 'Crew Run',
				projectName: run.workspaceLabel || 'Workspace',
				status: isAuditedTier ? 'verified' : 'active',
				vv: effectiveLocalVv,
				tokens: grossTok,
				costUsd: run.costUsd,
				timestampMs: run.createdAtMs,
			});
		}
		recordTimestamp(acc, run.createdAtMs);
	}

	// -----------------------------------------------------------------------
	// Finalize Per-Persona Audited Metrics & Breach/Gate Ledger Badges
	// -----------------------------------------------------------------------
	const byPersona: Record<string, UnifiedPersonaResult> = {};

	for (const [personaId, acc] of personas.entries()) {
		const runsCount = acc.tierARuns + acc.tierBRuns + acc.tierCRuns;
		const grossTokens =
			acc.tokensInput + acc.tokensOutput + acc.tokensCacheRead + acc.tokensCacheWrite;
		const billableTokens = acc.tokensInput + acc.tokensOutput + acc.tokensCacheWrite;
		const cacheDenom = acc.tokensInput + acc.tokensCacheRead + acc.tokensCacheWrite;
		const cacheHitPct =
			cacheDenom > 0
				? round2(Math.max(0, Math.min(100, (acc.tokensCacheRead / cacheDenom) * 100)))
				: null;

		const totalCostUsd = acc.hasAnyPricedTurn ? round4(acc.totalCostUsd) : null;
		const cacheSavingsUsd = acc.hasCacheSavings ? round4(acc.cacheSavingsUsd) : null;
		const unverifiedCostUsd = acc.hasUnverifiedCost ? round4(acc.unverifiedCostUsd) : null;

		const activeDurationMs = computeMergedActiveDurationMs(acc.activeIntervals);
		const activeHours = activeDurationMs > 0 ? round4(activeDurationMs / 3_600_000) : null;

		const vvPerUsd =
			totalCostUsd !== null && totalCostUsd > 0 && acc.pricedTurnsCount > 0
				? round4(acc.totalAuditedVv / totalCostUsd)
				: null;
		const vvPerMillionBillableTokens =
			billableTokens > 0 ? round4(acc.totalAuditedVv / (billableTokens / 1_000_000)) : null;
		const vvPerMillionGrossTokens =
			grossTokens > 0 ? round4(acc.totalAuditedVv / (grossTokens / 1_000_000)) : null;
		const deliveryPaceVvPerHr =
			activeHours !== null && activeHours > 0 ? round4(acc.totalAuditedVv / activeHours) : null;

		// Unique-slice first-pass gate rate + 95% Wilson CI
		const firstPassGateEvaluatedCount = acc.sliceGateOutcomes.size;
		let firstPassGatePassedCount = 0;
		for (const outcome of acc.sliceGateOutcomes.values()) {
			if (outcome.passedFirstPass && !outcome.hasAnyFailureOrRetry) {
				firstPassGatePassedCount += 1;
			}
		}
		const firstPassGateRatePct =
			firstPassGateEvaluatedCount > 0
				? round2((firstPassGatePassedCount / firstPassGateEvaluatedCount) * 100)
				: null;
		const ci = wilson95Ci(firstPassGatePassedCount, firstPassGateEvaluatedCount);

		const pricedTurnCoveragePct =
			acc.totalTurnsCount > 0 ? round2((acc.pricedTurnsCount / acc.totalTurnsCount) * 100) : null;

		const retryChurnRatePct =
			acc.evaluatedGateRunsCount > 0
				? round2((acc.retryChurnRunsCount / acc.evaluatedGateRunsCount) * 100)
				: null;
		const retryTokenWastePct =
			billableTokens > 0 ? round2((acc.retryBillableTokens / billableTokens) * 100) : null;

		const avgReviewRounds =
			acc.reviewRoundsSamples.length > 0
				? round2(
						acc.reviewRoundsSamples.reduce((sum, v) => sum + v, 0) / acc.reviewRoundsSamples.length
					)
				: null;

		// Point-in-time openCriticalRisks gauge (sum of latest stat_id across active efforts ONLY)
		let openCriticalRisks = 0;
		for (const latest of acc.latestRiskByActiveEffort.values()) {
			openCriticalRisks += latest.openCriticalRisks;
		}

		const latencyDistribution = buildLatencyDistribution(
			acc.rawTurnDurationsMs,
			acc.runLevelP95SamplesMs
		);

		const auditedMetrics: CrewDossierAuditedMetrics = {
			runsCount,
			verifiedRunsCount: acc.verifiedRunsCount,
			runsByTier: {
				tierA: acc.tierARuns,
				tierB: acc.tierBRuns,
				tierC: acc.tierCRuns,
			},
			slicesOwned: acc.slicesOwnedKeys.size,
			verificationsPerformed: acc.verificationsPerformed,
			distinctEfforts: acc.distinctEffortKeys.size,
			milestonesTouched: acc.milestones.size,
			activeHours,
			tokensInput: acc.tokensInput,
			tokensOutput: acc.tokensOutput,
			tokensCacheRead: acc.tokensCacheRead,
			tokensCacheWrite: acc.tokensCacheWrite,
			grossTokens,
			billableTokens,
			cacheHitPct,
			cacheSavingsUsd,
			totalCostUsd,
			totalAuditedVv: round4(acc.totalAuditedVv),
			vvPerUsd,
			vvPerMillionBillableTokens,
			vvPerMillionGrossTokens,
			deliveryPaceVvPerHr,
			firstPassGateRatePct,
			firstPassGatePassedCount,
			firstPassGateEvaluatedCount,
			wilson95Ci: ci,
			sampleTier: classifyCrewSampleTier(acc.verifiedRunsCount),
			pricedTurnCoveragePct,
			pricedTurnsCount: acc.pricedTurnsCount,
			totalTurnsCount: acc.totalTurnsCount,
			retryChurnRunsCount: acc.retryChurnRunsCount,
			retryChurnRatePct,
			retryTokenWastePct,
			avgReviewRounds,
			maxReviewRounds: acc.maxReviewRounds,
			openCriticalRisks,
			latencyDistribution,
			unverifiedRunsCount: acc.unverifiedRunsCount,
			unverifiedCostUsd,
			specialtyCounters: {
				...acc.specialtyCounters,
				bloatCutUsd: round2(acc.specialtyCounters.bloatCutUsd),
			},
			firstSeenAtMs: acc.firstSeenAtMs,
			lastActiveAtMs: acc.lastActiveAtMs,
		};

		// Breach & Gate Ledger badge
		let gateLedgerBadge: CrewGateLedgerBadge = 'UNVERIFIED';
		if (openCriticalRisks > 0 || acc.failedGateRunsCount > 0) {
			gateLedgerBadge = 'FAULT';
		} else if (acc.verifiedRunsCount > 0) {
			gateLedgerBadge = 'BULLETPROOF';
		}
		auditedMetrics.gateLedgerBadge = gateLedgerBadge;

		const recentEfforts: CrewDossierEffortSummary[] = Array.from(acc.efforts.values())
			.sort((a, b) => b.lastActiveAtMs - a.lastActiveAtMs)
			.slice(0, 20)
			.map((e) => ({
				effortId: e.effortId,
				title: e.title,
				projectName: e.projectName,
				status: e.status,
				runs: e.runs,
				vvProduced: round4(e.vvProduced),
				tokensTotal: e.tokensTotal,
				costUsd: e.hasPricedCost ? round4(e.costUsd) : null,
				lastActiveAtMs: e.lastActiveAtMs,
			}));

		const provenanceSources: CrewDataProvenance[] =
			acc.provenance.size > 1
				? [...Array.from(acc.provenance), 'merged']
				: Array.from(acc.provenance);

		byPersona[personaId] = {
			personaId,
			provenanceSources,
			auditedMetrics,
			gateLedgerBadge,
			candidates: acc.candidates,
			recentEfforts,
			unverifiedEvents: acc.unverifiedEvents,
		};
	}

	// Build effort-level gate ledger badges
	const allEffortIds = new Set([...effortFaults, ...effortVerified]);
	for (const eid of allEffortIds) {
		if (effortFaults.has(eid)) {
			effortsGateBadges[eid] = 'FAULT';
		} else if (effortVerified.has(eid)) {
			effortsGateBadges[eid] = 'BULLETPROOF';
		} else {
			effortsGateBadges[eid] = 'UNVERIFIED';
		}
	}

	// Never copy unscoped `unattributed` aggregate into workspace-, enclave-, or date-scoped results.
	const hasActiveScopeOrWindowFilter =
		targetWorkspaceHash !== null ||
		targetEnclaveId !== null ||
		typeof input.sinceMs === 'number' ||
		typeof input.untilMs === 'number';
	const unattributedTokens = hasActiveScopeOrWindowFilter
		? 0
		: (maestroStats?.unattributed.totalTokens ?? 0);
	const unattributedCostUsd = hasActiveScopeOrWindowFilter
		? 0
		: round4(maestroStats?.unattributed.totalCostUsd ?? 0);

	return {
		byPersona,
		reconciliation: {
			totalReconciledTokens,
			tierATokens,
			tierBTokens,
			tierCTokens,
			totalReconciledCostUsd: hasAnyReconciledCost ? round4(totalReconciledCostSum) : null,
			suppressedDuplicateTokens,
			suppressedDuplicateCostUsd: round4(suppressedDuplicateCostUsd),
			totalAuditedVv: round4(totalAuditedVv),
			crossTeamVvGiven: round4(crossTeamVvGiven),
			crossTeamVvReceived: round4(crossTeamVvReceived),
			fastRunBudgetSpentUsd: round4(fastRunBudgetSpentUsd),
			fastRunDedupedCount,
			intraTierCDedupedSessions,
			unattributedTokens,
			unattributedCostUsd,
			regulatedEffortsWithheldCount,
		},
		effortsGateBadges,
	};
}

/**
 * Resolve a persona ID from a FlashMob handle like `@hipster-verifier`, `cipherpunk`,
 * or custom DomainCraft IDs using the shared dynamic resolver.
 */
export function resolvePersonaFromHandle(
	handle: string,
	knownPersonas?: readonly CrewPersonaHandleDescriptor[]
): string | null {
	return resolveCrewHandleToPersonaId(handle, { knownPersonas });
}
