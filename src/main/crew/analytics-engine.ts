/**
 * Phase 7B: Electron-Free Local Analytics Engine (`src/main/crew/analytics-engine.ts`).
 *
 * Implements:
 * 1. Cost-to-VV Efficiency Quadrant (`computeEfficiencyQuadrant`)
 * 2. Writer x Verifier Team Chemistry & Friction Matrix (`computeChemistryMatrix`)
 *
 * Hard Invariants Enforced (`expansion-board.md` Post #17 & #18, Floor #12):
 * - 100% `$0` local deterministic computation; zero LLM calls; zero writes to `ledger.db`.
 * - Shared poison filter rejecting `!Number.isFinite`, `< 0`, and `ts > nowMs + 300_000`.
 * - Regulated enclave & compliance posture compartment wall (`cmmc`, `finsec`, `hipaa`,
 *   `regulated`, `regulated_custom`, or non-null `enclave_id`), plus `CUI//` / `PHI:` / `ITAR`
 *   DLP scrubbing via `dlp-redactor.ts`.
 * - Honest VV (`INV-14`) & Playful Firewall (`INV-CREW-FUN-01`): zero VV on Go Fast,
 *   retries, failed gates, unaccepted work, or Tier C turns; zero banter/kudos inputs.
 * - Quadrant X denominator strictly scoped to `scoredVvEligibleSlices` so unscored Tier B/C
 *   spend never drags down `VV/$`; uniform fallback to `VV / 1M billable tokens` when
 *   `pricedTurnCoveragePct < 80%`; `n >= 5` admission gate + `lowSampleBench` + `<= 200` point cap.
 * - Chemistry strictly enforces `writerPersonaId !== verifierPersonaId`, pre-aggregates costs
 *   per unique slice BEFORE Tier A override (zero retry/Cartesian double-count), emits
 *   `early_signal` at `n >= 3` and ranked cells at `n >= 5`, enforces `<= 32` personas /
 *   `<= 496` directed cells (`uiDefaultCap = 16`), and gates Rubber-Stamp detection at
 *   `approvedSlices >= 15` (`0%` rejection) distinguishing verified downstream defect receipts
 *   (`Rubber-Stamp Alert`) from unobserved downstream defects (`Low-Friction / Check Rigor`).
 */

import {
	ANALYTICS_FUTURE_CLOCK_SKEW_MS,
	CHEMISTRY_EARLY_SIGNAL_MIN_SLICES,
	CHEMISTRY_ECHO_CHAMBER_MAX_REJECTION_PCT,
	CHEMISTRY_ECHO_CHAMBER_MIN_SLICES,
	CHEMISTRY_ECHO_CHAMBER_SAME_FAMILY_RATIO,
	CHEMISTRY_ESTABLISHED_MIN_SLICES,
	CHEMISTRY_MAX_CELLS,
	CHEMISTRY_MAX_PERSONAS,
	CHEMISTRY_PRICED_COVERAGE_MIN_PCT,
	CHEMISTRY_RANKED_MIN_SLICES,
	CHEMISTRY_RUBBER_STAMP_MIN_APPROVED_SLICES,
	CHEMISTRY_UI_DEFAULT_CAP,
	QUADRANT_BUBBLE_MAX_RADIUS_PX,
	QUADRANT_BUBBLE_MIN_RADIUS_PX,
	QUADRANT_ESTABLISHED_RUNS,
	QUADRANT_MAX_POINTS,
	QUADRANT_MEDIAN_Y_MAX_PCT,
	QUADRANT_MEDIAN_Y_MIN_PCT,
	QUADRANT_MIN_VERIFIED_RUNS,
	QUADRANT_PRICED_COVERAGE_MIN_PCT,
	QUADRANT_SMALL_FLEET_MAX_PERSONAS,
	QUADRANT_SMALL_FLEET_X_TOKEN_ANCHOR,
	QUADRANT_SMALL_FLEET_X_USD_ANCHOR,
	QUADRANT_SMALL_FLEET_Y_THRESHOLD_PCT,
	QUADRANT_ZERO_VV_X_TOKEN_ANCHOR,
	QUADRANT_ZERO_VV_X_USD_ANCHOR,
} from '../../shared/crew/constants';
import type {
	CrewAnalyticsHorizon,
	CrewAnalyticsScopeMeta,
	CrewChemistryPairCell,
	CrewChemistryReport,
	CrewQuadrantArchetype,
	CrewQuadrantBenchEntry,
	CrewQuadrantBenchReason,
	CrewQuadrantOverflowBucket,
	CrewQuadrantPoint,
	CrewQuadrantReport,
	CrewQuadrantXAxisMode,
	CrewRubberStampStatus,
	CrewVerifierRigorSummary,
	CrewWindowMode,
	CrewWorkspaceScope,
} from '../../shared/crew/types';
import { addLocalDays, parseLocalYmd, startOfLocalDay, toLocalYmd } from '../../shared/localDay';
import { percentileOfSorted } from '../../shared/percentiles';
import { normalizePersonaToken } from './diff-attribution';
import { redactCrewPayload } from './dlp-redactor';
import type { ParsedFlashMobBoard } from './ingestors/board-parser';
import {
	REGULATED_COMPLIANCE_POSTURES,
	type CrewLedgerEffortRow,
	type CrewLedgerPersonaStatRow,
	type CrewLedgerReleaseRow,
	type CrewLedgerRunRow,
	type CrewLedgerSnapshot,
	type CrewLedgerTeamRow,
} from './ingestors/crew-ledger-reader';
import type { TierCStatsSnapshot } from './ingestors/maestro-session-tap';
import type { CrewWaveTelemetryEvent } from './ingestors/wave-telemetry-reader';
import { computeEffectiveVerifiedValue, wilson95Ci } from './unifier';

// ---------------------------------------------------------------------------
// Shared Constants & Helpers (Reused by trophy-evaluator.ts)
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const DOWNSTREAM_DEFECT_WINDOW_MS = 14 * DAY_MS;

const EXTENDED_REGULATED_POSTURES = new Set([
	...REGULATED_COMPLIANCE_POSTURES,
	'regulated',
	'itar',
	'fedramp',
]);

const VERIFIED_RELEASE_VERDICTS = new Set(['verified', 'passed', 'pass', 'approved']);

const CANONICAL_MODEL_FAMILY_PATTERNS: ReadonlyArray<{ family: string; re: RegExp }> = [
	{ family: 'claude', re: /^(?:claude|anthropic)/i },
	{ family: 'openai', re: /^(?:gpt|o1|o3|o4|codex|openai|chatgpt)/i },
	{ family: 'gemini', re: /^(?:gemini|google)/i },
	{ family: 'grok', re: /^(?:grok|xai)/i },
	{ family: 'qwen', re: /^qwen/i },
	{ family: 'deepseek', re: /^deepseek/i },
	{ family: 'llama', re: /^(?:llama|meta-llama)/i },
	{ family: 'mistral', re: /^(?:mistral|mixtral|codestral)/i },
];

const UNVERIFIED_MODEL_LABELS = new Set([
	'',
	'unknown',
	'none',
	'null',
	'opencode',
	'pi',
	'omp',
	'multi',
	'custom',
]);

/** Rejects `!Number.isFinite(v)` or `v < 0` (Floor #12 poison filter). */
export function isPoisonedMetric(value: unknown): boolean {
	return typeof value !== 'number' || !Number.isFinite(value) || value < 0;
}

/** Rejects `!Number.isFinite(ts)`, `ts < 0`, or `ts > nowMs + 300_000` (year-9999 poison). */
export function isPoisonedTimestamp(ts: unknown, nowMs: number): boolean {
	return (
		typeof ts !== 'number' ||
		!Number.isFinite(ts) ||
		ts < 0 ||
		ts > nowMs + ANALYTICS_FUTURE_CLOCK_SKEW_MS
	);
}

/** Whether a compliance posture string designates a regulated compartment. */
export function isRegulatedCompliancePosture(posture: string | null | undefined): boolean {
	if (!posture || typeof posture !== 'string') return false;
	return EXTENDED_REGULATED_POSTURES.has(posture.trim().toLowerCase());
}

/**
 * Enforce the regulated enclave compartment wall (Floor #12).
 * - Commercial query (`requestedEnclaveId == null`): drops any regulated row (`enclaveId != null`
 *   OR regulated `compliancePosture`).
 * - Regulated enclave query (`requestedEnclaveId != null`): admits ONLY rows matching that exact
 *   `enclaveId`.
 */
export function isCompartmentAllowed(
	record: { enclaveId?: string | null; compliancePosture?: string | null },
	requestedEnclaveId: string | null
): boolean {
	const recEnclave = record.enclaveId?.trim() || null;
	const recRegulated =
		recEnclave !== null || isRegulatedCompliancePosture(record.compliancePosture);

	if (requestedEnclaveId === null) {
		return !recRegulated;
	}
	return recEnclave === requestedEnclaveId;
}

/**
 * Normalize raw model/harness identifiers to canonical model families.
 * Multi-model harnesses without a resolved model ID return `null` (unverified).
 */
export function normalizeModelFamily(raw: string | null | undefined): string | null {
	if (!raw || typeof raw !== 'string') return null;
	const trimmed = raw.trim().toLowerCase();
	if (UNVERIFIED_MODEL_LABELS.has(trimmed)) return null;
	for (const entry of CANONICAL_MODEL_FAMILY_PATTERNS) {
		if (entry.re.test(trimmed)) return entry.family;
	}
	return null;
}

export function resolveAnalyticsWindow(
	horizon: CrewAnalyticsHorizon,
	windowMode: CrewWindowMode,
	nowMs: number
): { windowStartMs: number | null; windowEndMs: number } {
	if (horizon === 'all') {
		return { windowStartMs: null, windowEndMs: nowMs };
	}

	if (windowMode === 'calendar') {
		const todayStartMs = startOfLocalDay(nowMs);
		const today = new Date(todayStartMs);
		if (horizon === '1w') {
			// ISO week starting Monday
			const dayOfWeek = today.getDay();
			const diffFromMonday = (dayOfWeek + 6) % 7;
			const mondayYmd = addLocalDays(toLocalYmd(today), -diffFromMonday);
			const monday = parseLocalYmd(mondayYmd) ?? today;
			return { windowStartMs: monday.getTime(), windowEndMs: nowMs };
		}
		if (horizon === '1m') {
			const start = new Date(today.getFullYear(), today.getMonth(), 1);
			return { windowStartMs: start.getTime(), windowEndMs: nowMs };
		}
		if (horizon === '1q') {
			const qStartMonth = Math.floor(today.getMonth() / 3) * 3;
			const start = new Date(today.getFullYear(), qStartMonth, 1);
			return { windowStartMs: start.getTime(), windowEndMs: nowMs };
		}
		// '1y'
		const start = new Date(today.getFullYear(), 0, 1);
		return { windowStartMs: start.getTime(), windowEndMs: nowMs };
	}

	const days = horizon === '1w' ? 7 : horizon === '1m' ? 30 : horizon === '1q' ? 90 : 365;
	return {
		windowStartMs: nowMs - days * DAY_MS,
		windowEndMs: nowMs,
	};
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

function round4(n: number): number {
	return Math.round(n * 10_000) / 10_000;
}

function clamp(n: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, n));
}

function buildEnclaveNotice(
	workspaceScope: CrewWorkspaceScope,
	enclaveId: string | null
): string | null {
	if (workspaceScope !== 'all') return null;
	if (enclaveId) {
		return `All Workspaces (enclave compartment: ${enclaveId} only)`;
	}
	return 'All Workspaces (commercial compartment only; regulated enclaves excluded)';
}

// ---------------------------------------------------------------------------
// Input Interfaces
// ---------------------------------------------------------------------------

export interface AnalyticsWorkspaceInput {
	workspaceHash: string;
	workspaceLabel: string;
	enclaveId?: string | null;
	compliancePosture?: string | null;
	boards?: readonly ParsedFlashMobBoard[];
	waveTelemetry?: readonly CrewWaveTelemetryEvent[];
}

export interface DownstreamDefectReceiptInput {
	sliceId: string;
	canonicalId: string;
	detectedAtMs: number;
	detectedByPersonaId?: string | null;
	effortId?: string | null;
	workspaceHash?: string | null;
	flashmobSlug?: string | null;
}

export interface ComputeAnalyticsBaseInput {
	ledger?: CrewLedgerSnapshot | null;
	workspaces?: readonly AnalyticsWorkspaceInput[];
	maestroStats?: TierCStatsSnapshot | null;
	/** Optional display name + squad catalog keyed by canonical personaId. */
	personaCatalog?: ReadonlyMap<string, { displayName: string; squad: string }>;
	workspaceHash?: string | null;
	workspaceScope?: CrewWorkspaceScope;
	allWorkspaces?: boolean;
	enclaveId?: string | null;
	horizon?: CrewAnalyticsHorizon;
	windowMode?: CrewWindowMode;
	sanitized?: boolean;
	nowMs?: number;
}

export interface ComputeQuadrantInput extends ComputeAnalyticsBaseInput {
	/** Optional trailing 90d fleet median X when fleet has >= 20 scored runs (small-fleet helper). */
	trailing90dFleetMedianX?: number | null;
}

export interface ComputeChemistryInput extends ComputeAnalyticsBaseInput {
	/** Optional additional verifiable downstream defect receipts matching `sliceId`. */
	downstreamDefects?: readonly DownstreamDefectReceiptInput[];
}

// ---------------------------------------------------------------------------
// Shared Ledger Compartment Indexing
// ---------------------------------------------------------------------------

interface FilteredLedgerData {
	allowedEffortIds: Set<string>;
	effortsById: Map<string, CrewLedgerEffortRow>;
	runsById: Map<string, CrewLedgerRunRow>;
	releasesByEffort: Map<string, CrewLedgerReleaseRow[]>;
	stats: CrewLedgerPersonaStatRow[];
	regulatedWithheldCount: number;
	poisonedRejectedCount: number;
	withheldWorkspaceHashes: Set<string>;
	enclavePermittedWorkspaceHashes: Set<string>;
}

function buildTeamMap(teams: readonly CrewLedgerTeamRow[]): Map<string, CrewLedgerTeamRow> {
	const map = new Map<string, CrewLedgerTeamRow>();
	for (const t of teams) {
		map.set(t.teamId, t);
	}
	return map;
}

function isStatPoisoned(stat: CrewLedgerPersonaStatRow, nowMs: number): boolean {
	if (isPoisonedTimestamp(stat.createdAtMs, nowMs)) return true;
	if (isPoisonedMetric(stat.tokensInput)) return true;
	if (isPoisonedMetric(stat.tokensOutput)) return true;
	if (isPoisonedMetric(stat.tokensCacheRead)) return true;
	if (isPoisonedMetric(stat.tokensCacheWrite)) return true;
	if (stat.costUsd !== null && isPoisonedMetric(stat.costUsd)) return true;
	if (stat.cacheSavingsUsd !== null && isPoisonedMetric(stat.cacheSavingsUsd)) return true;
	if (isPoisonedMetric(stat.effectiveVerifiedValueVv)) return true;
	if (isPoisonedMetric(stat.rawVerifiedValueVv)) return true;
	if (isPoisonedMetric(stat.bloatCutUsd)) return true;
	if (isPoisonedMetric(stat.vectorsBlocked)) return true;
	if (isPoisonedMetric(stat.slicesVerified)) return true;
	return false;
}

function isWaveEventPoisoned(ev: CrewWaveTelemetryEvent, nowMs: number): boolean {
	if (isPoisonedTimestamp(ev.recordedAtMs, nowMs)) return true;
	if (isPoisonedMetric(ev.tokensInput)) return true;
	if (isPoisonedMetric(ev.tokensOutput)) return true;
	if (isPoisonedMetric(ev.tokensCacheRead)) return true;
	if (ev.estimatedCostUsd !== null && isPoisonedMetric(ev.estimatedCostUsd)) return true;
	if (isPoisonedMetric(ev.retryCount)) return true;
	if (isPoisonedMetric(ev.latencyMs)) return true;
	return false;
}

function filterLedgerForScope(
	ledger: CrewLedgerSnapshot | null | undefined,
	options: {
		workspaceScope: CrewWorkspaceScope;
		workspaceHash: string | null;
		enclaveId: string | null;
		windowStartMs: number | null;
		windowEndMs: number;
		nowMs: number;
	}
): FilteredLedgerData {
	const allowedEffortIds = new Set<string>();
	const effortsById = new Map<string, CrewLedgerEffortRow>();
	const runsById = new Map<string, CrewLedgerRunRow>();
	const releasesByEffort = new Map<string, CrewLedgerReleaseRow[]>();
	const stats: CrewLedgerPersonaStatRow[] = [];
	const withheldWorkspaceHashes = new Set<string>();
	const enclavePermittedWorkspaceHashes = new Set<string>();
	let regulatedWithheldCount = ledger?.regulatedEffortsWithheldCount ?? 0;
	let poisonedRejectedCount = 0;

	if (ledger) {
		for (const h of ledger.withheldRegulatedWorkspaceHashes ?? []) {
			if (typeof h === 'string' && h.trim().length > 0) {
				withheldWorkspaceHashes.add(h.trim());
			}
		}
	}

	if (!ledger || ledger.ledgerStatus !== 'connected') {
		return {
			allowedEffortIds,
			effortsById,
			runsById,
			releasesByEffort,
			stats,
			regulatedWithheldCount,
			poisonedRejectedCount,
			withheldWorkspaceHashes,
			enclavePermittedWorkspaceHashes,
		};
	}

	const teamsById = buildTeamMap(ledger.teams);

	for (const effort of ledger.efforts) {
		const team = effort.teamId ? teamsById.get(effort.teamId) : undefined;
		const effectiveEnclave = effort.enclaveId ?? team?.enclaveId ?? null;
		const effectivePosture = team?.compliancePosture ?? null;
		const effortWsHash = effort.workspaceHash?.trim() ?? '';

		if (
			!isCompartmentAllowed(
				{ enclaveId: effectiveEnclave, compliancePosture: effectivePosture },
				options.enclaveId
			)
		) {
			regulatedWithheldCount += 1;
			if (effortWsHash) {
				withheldWorkspaceHashes.add(effortWsHash);
			}
			continue;
		}

		if (options.enclaveId !== null && effortWsHash) {
			enclavePermittedWorkspaceHashes.add(effortWsHash);
		}

		// Fail closed when Current Workspace scope has no workspaceHash.
		if (options.workspaceScope === 'current') {
			if (!options.workspaceHash || effortWsHash !== options.workspaceHash) {
				continue;
			}
		}

		allowedEffortIds.add(effort.effortId);
		effortsById.set(effort.effortId, effort);
	}

	for (const run of ledger.runs) {
		if (!allowedEffortIds.has(run.effortId)) continue;
		if (isPoisonedTimestamp(run.startedAtMs, options.nowMs)) {
			poisonedRejectedCount += 1;
			continue;
		}
		runsById.set(run.runId, run);
	}

	for (const rel of ledger.effortReleases) {
		if (!allowedEffortIds.has(rel.effortId)) continue;
		if (isPoisonedTimestamp(rel.createdAtMs, options.nowMs)) {
			poisonedRejectedCount += 1;
			continue;
		}
		const list = releasesByEffort.get(rel.effortId) ?? [];
		list.push(rel);
		releasesByEffort.set(rel.effortId, list);
	}

	for (const stat of ledger.personaRunStats) {
		if (!allowedEffortIds.has(stat.effortId)) continue;
		if (isStatPoisoned(stat, options.nowMs)) {
			poisonedRejectedCount += 1;
			continue;
		}
		if (options.windowStartMs !== null && stat.createdAtMs < options.windowStartMs) {
			continue;
		}
		if (stat.createdAtMs > options.windowEndMs) {
			continue;
		}
		stats.push(stat);
	}

	return {
		allowedEffortIds,
		effortsById,
		runsById,
		releasesByEffort,
		stats,
		regulatedWithheldCount,
		poisonedRejectedCount,
		withheldWorkspaceHashes,
		enclavePermittedWorkspaceHashes,
	};
}

function effortMatchesBoardSlug(effortId: string, flashmobSlug: string): boolean {
	if (effortId.startsWith('flashmob:')) {
		return effortId === `flashmob:${flashmobSlug}`;
	}
	return true;
}

function isWorkspaceCompartmentAllowed(
	ws: AnalyticsWorkspaceInput,
	requestedEnclaveId: string | null,
	filteredLedger: FilteredLedgerData
): boolean {
	const wsEnclave = ws.enclaveId?.trim() || null;
	if (filteredLedger.withheldWorkspaceHashes.has(ws.workspaceHash)) {
		return false;
	}
	if (requestedEnclaveId === null) {
		return isCompartmentAllowed(
			{ enclaveId: wsEnclave, compliancePosture: ws.compliancePosture ?? null },
			null
		);
	}
	// Specific enclave requested: reject any explicit mismatch, allow explicit match OR
	// ledger-verified enclave workspace association when caller omitted workspace classification.
	if (wsEnclave !== null && wsEnclave !== requestedEnclaveId) {
		return false;
	}
	if (wsEnclave === requestedEnclaveId) {
		return true;
	}
	return filteredLedger.enclavePermittedWorkspaceHashes.has(ws.workspaceHash);
}

// ---------------------------------------------------------------------------
// 1. Cost-to-VV Efficiency Quadrant (`computeEfficiencyQuadrant`)
// ---------------------------------------------------------------------------

interface QuadrantSliceAccumulator {
	sliceKey: string;
	tier: 'A' | 'B';
	isScoredVvEligible: boolean;
	/** True when every attempt on this slice passed cleanly on first pass without retries. */
	isFirstPassClean: boolean;
	hadFailureOrRetry: boolean;
	hadCleanPass: boolean;
	effectiveVv: number;
	costUsd: number;
	hasAllPricedTurns: boolean;
	pricedTurns: number;
	totalTurns: number;
	billableTokens: number;
}

interface QuadrantPersonaAccumulator {
	personaId: string;
	slices: Map<string, QuadrantSliceAccumulator>;
	tierCUnverifiedTurns: number;
}

function classifyQuadrantArchetype(
	xValue: number,
	yValue: number,
	xThreshold: number,
	yThresholdPct: number
): CrewQuadrantArchetype {
	if (xValue >= xThreshold && yValue >= yThresholdPct) return 'surgical_ace';
	if (xValue < xThreshold && yValue >= yThresholdPct) return 'heavy_lifter';
	if (xValue >= xThreshold && yValue < yThresholdPct) return 'volatile_bargain';
	return 'retry_burner';
}

function computeBubbleRadiusPx(totalAuditedVv: number, maxVv: number): number {
	const safeMax = Math.max(1.0, maxVv);
	const normalizedArea = clamp(totalAuditedVv / safeMax, 0, 1);
	return round2(
		QUADRANT_BUBBLE_MIN_RADIUS_PX +
			(QUADRANT_BUBBLE_MAX_RADIUS_PX - QUADRANT_BUBBLE_MIN_RADIUS_PX) * Math.sqrt(normalizedArea)
	);
}

/**
 * Compute the `$0` local Cost-to-VV Efficiency Quadrant report.
 */
export function computeEfficiencyQuadrant(input: ComputeQuadrantInput): CrewQuadrantReport {
	const nowMs = input.nowMs ?? Date.now();
	const sanitized = input.sanitized === true;
	const horizon: CrewAnalyticsHorizon = input.horizon ?? '1m';
	const windowMode: CrewWindowMode = input.windowMode ?? 'rolling';
	const workspaceScope: CrewWorkspaceScope =
		input.allWorkspaces === true
			? 'all'
			: (input.workspaceScope ?? (input.workspaceHash ? 'current' : 'all'));
	const workspaceHash = input.workspaceHash ?? null;
	const enclaveId = input.enclaveId?.trim() || null;

	const { windowStartMs, windowEndMs } = resolveAnalyticsWindow(horizon, windowMode, nowMs);

	const filteredLedger = filterLedgerForScope(input.ledger, {
		workspaceScope,
		workspaceHash,
		enclaveId,
		windowStartMs,
		windowEndMs,
		nowMs,
	});

	let regulatedRowsWithheldCount = filteredLedger.regulatedWithheldCount;
	let poisonedRowsRejectedCount = filteredLedger.poisonedRejectedCount;

	const personas = new Map<string, QuadrantPersonaAccumulator>();
	const getOrCreatePersona = (personaId: string): QuadrantPersonaAccumulator => {
		let acc = personas.get(personaId);
		if (!acc) {
			acc = { personaId, slices: new Map(), tierCUnverifiedTurns: 0 };
			personas.set(personaId, acc);
		}
		return acc;
	};

	// Track Tier A slice keys by full effort identity AND per-workspace uniqueness so unrelated
	// efforts/boards reusing a sliceId never collapse or wrongly suppress each other.
	const tierAEffortSliceKeySet = new Set<string>();
	const tierAEffortsByWsSlicePersona = new Map<string, Set<string>>();

	// 1. Ingest Tier A persona_run_stats (excluding Go Fast runs under INV-14).
	for (const stat of filteredLedger.stats) {
		const linkedRun = stat.runId ? filteredLedger.runsById.get(stat.runId) : undefined;
		const effectiveMode =
			stat.workflowMode === 'fast' || linkedRun?.workflowMode === 'fast' ? 'fast' : 'standard';
		if (effectiveMode === 'fast') continue;

		const personaId = normalizePersonaToken(stat.personaId);
		if (!personaId) continue;

		const effort = filteredLedger.effortsById.get(stat.effortId);
		const wsHash = effort?.workspaceHash ?? 'unknown-ws';
		const logicalSliceId = stat.sliceId ?? linkedRun?.sliceId ?? `stat:${stat.statId}`;
		const sliceKey = `tierA::${wsHash}::${stat.effortId}::${logicalSliceId}::${personaId}`;
		tierAEffortSliceKeySet.add(`${wsHash}::${stat.effortId}::${logicalSliceId}::${personaId}`);
		if (stat.sliceId || linkedRun?.sliceId) {
			const wsSlicePersonaKey = `${wsHash}::${logicalSliceId}::${personaId}`;
			const effortSet = tierAEffortsByWsSlicePersona.get(wsSlicePersonaKey) ?? new Set<string>();
			effortSet.add(stat.effortId);
			tierAEffortsByWsSlicePersona.set(wsSlicePersonaKey, effortSet);
		}

		const pAcc = getOrCreatePersona(personaId);
		let sAcc = pAcc.slices.get(sliceKey);
		if (!sAcc) {
			sAcc = {
				sliceKey,
				tier: 'A',
				isScoredVvEligible: true,
				isFirstPassClean: false,
				hadFailureOrRetry: false,
				hadCleanPass: false,
				effectiveVv: 0,
				costUsd: 0,
				hasAllPricedTurns: true,
				pricedTurns: 0,
				totalTurns: 0,
				billableTokens: 0,
			};
			pAcc.slices.set(sliceKey, sAcc);
		}

		const effectiveVv = computeEffectiveVerifiedValue({
			valueScore: stat.effectiveVerifiedValueVv,
			gatePassed: stat.gatePassed,
			acceptedBy: stat.acceptedBy,
			isRetryChurn: stat.isRetryChurn,
			workflowMode: effectiveMode,
		});
		sAcc.effectiveVv += effectiveVv;

		if (stat.gatePassed && !stat.isRetryChurn && stat.acceptedBy !== null) {
			sAcc.hadCleanPass = true;
		} else if (!stat.gatePassed || stat.isRetryChurn) {
			sAcc.hadFailureOrRetry = true;
		}
		sAcc.isFirstPassClean = sAcc.hadCleanPass && !sAcc.hadFailureOrRetry;

		const billable = stat.tokensInput + stat.tokensOutput + stat.tokensCacheWrite;
		sAcc.billableTokens += billable;
		sAcc.totalTurns += 1;
		if (stat.costUsd !== null && stat.costUsd > 0) {
			sAcc.costUsd += stat.costUsd;
			sAcc.pricedTurns += 1;
		} else {
			sAcc.hasAllPricedTurns = false;
		}
	}

	// 2. Ingest unmatched Tier B wave_events + signed board VV tags.
	for (const ws of input.workspaces ?? []) {
		if (!isWorkspaceCompartmentAllowed(ws, enclaveId, filteredLedger)) {
			regulatedRowsWithheldCount += (ws.waveTelemetry?.length ?? 0) + (ws.boards?.length ?? 0);
			continue;
		}
		if (workspaceScope === 'current') {
			if (!workspaceHash || ws.workspaceHash !== workspaceHash) {
				continue;
			}
		}

		// Map explicit signed Tier B VV awards strictly to the verified slice they cite
		// (or unambiguously to a single clean passing slice on that board for that persona).
		const signedBoardVvBySlice = new Map<string, number>();
		const signedBoardVvUnlinked = new Map<string, number>();
		const boardHandleToPersona = new Map<string, string>();
		for (const board of ws.boards ?? []) {
			for (const [handle, brief] of Object.entries(board.briefs)) {
				const p = normalizePersonaToken(brief.personaName) ?? normalizePersonaToken(handle);
				if (p) boardHandleToPersona.set(`${board.slug}::${handle}`, p);
			}
			const gates = board.auditGates;
			if (
				gates &&
				(gates.disjointOwnership === 'fail' ||
					gates.verified1to4 === 'fail' ||
					gates.idempotentBoard === 'fail')
			) {
				continue;
			}
			for (const post of board.posts) {
				if (post.verdict === 'reject' || post.verdict === 'blocked') continue;
				if (post.explicitVvAward && post.explicitVvAward.vv > 0) {
					const targetPersona =
						boardHandleToPersona.get(`${board.slug}::${post.to}`) ?? normalizePersonaToken(post.to);
					if (!targetPersona) continue;
					const explicitSliceMatch = post.body.match(
						/\bslice(?:_id)?\s*[:=]\s*([A-Za-z0-9._:-]+)/i
					);
					const citedSliceId = explicitSliceMatch?.[1] ?? null;
					if (citedSliceId) {
						const sliceAwardKey = `${board.slug}::${citedSliceId}::${targetPersona}`;
						signedBoardVvBySlice.set(
							sliceAwardKey,
							(signedBoardVvBySlice.get(sliceAwardKey) ?? 0) + post.explicitVvAward.vv
						);
					} else if (post.to && normalizePersonaToken(post.to) !== post.to.trim().toLowerCase()) {
						// Targeted handle differs from bare persona (e.g. slice handle such as neckbeard-s1)
						const handleAwardKey = `${board.slug}::${post.to.trim()}::${targetPersona}`;
						signedBoardVvBySlice.set(
							handleAwardKey,
							(signedBoardVvBySlice.get(handleAwardKey) ?? 0) + post.explicitVvAward.vv
						);
					} else {
						const unlinkedKey = `${board.slug}::${targetPersona}`;
						signedBoardVvUnlinked.set(
							unlinkedKey,
							(signedBoardVvUnlinked.get(unlinkedKey) ?? 0) + post.explicitVvAward.vv
						);
					}
				}
			}
		}

		// Pre-scan valid wave events in this workspace to detect multi-board slice collisions
		// and count distinct slices per (board, persona) so unlinked board VV awards are never broadcast.
		const validWsEvents: CrewWaveTelemetryEvent[] = [];
		const boardsPerSlicePersona = new Map<string, Set<string>>();
		const slicesPerBoardPersona = new Map<string, Set<string>>();
		for (const ev of ws.waveTelemetry ?? []) {
			if (isWaveEventPoisoned(ev, nowMs)) {
				poisonedRowsRejectedCount += 1;
				continue;
			}
			if (windowStartMs !== null && ev.recordedAtMs < windowStartMs) continue;
			if (ev.recordedAtMs > windowEndMs) continue;
			if (
				ev.checkerVerdict !== 'pass' &&
				ev.checkerVerdict !== 'reject' &&
				ev.checkerVerdict !== 'error'
			) {
				continue;
			}
			const personaId = normalizePersonaToken(ev.personaId);
			if (!personaId) continue;
			validWsEvents.push(ev);

			const spKey = `${ev.sliceId}::${personaId}`;
			const bSet = boardsPerSlicePersona.get(spKey) ?? new Set<string>();
			bSet.add(ev.flashmobSlug);
			boardsPerSlicePersona.set(spKey, bSet);

			const bpKey = `${ev.flashmobSlug}::${personaId}`;
			const sSet = slicesPerBoardPersona.get(bpKey) ?? new Set<string>();
			sSet.add(ev.sliceId);
			slicesPerBoardPersona.set(bpKey, sSet);
		}

		const tierBSlicesCreated = new Map<
			string,
			{ acc: QuadrantSliceAccumulator; linkedSignedVv: number }
		>();

		for (const ev of validWsEvents) {
			const personaId = normalizePersonaToken(ev.personaId);
			if (!personaId) continue;

			// Suppress Tier B ONLY when Tier A unambiguously owns this exact board/effort slice.
			const directEffortMatch = tierAEffortSliceKeySet.has(
				`${ws.workspaceHash}::flashmob:${ev.flashmobSlug}::${ev.sliceId}::${personaId}`
			);
			const wsEffortSet = tierAEffortsByWsSlicePersona.get(
				`${ws.workspaceHash}::${ev.sliceId}::${personaId}`
			);
			const boardsForSlice = boardsPerSlicePersona.get(`${ev.sliceId}::${personaId}`)?.size ?? 0;
			const soleEffortId =
				wsEffortSet !== undefined && wsEffortSet.size === 1 ? Array.from(wsEffortSet)[0] : null;
			const uniqueWorkspaceSliceMatch =
				soleEffortId !== null &&
				boardsForSlice === 1 &&
				effortMatchesBoardSlug(soleEffortId, ev.flashmobSlug);
			if (directEffortMatch || uniqueWorkspaceSliceMatch) continue;

			const sliceKey = `tierB::${ws.workspaceHash}::${ev.flashmobSlug}::${ev.sliceId}::${personaId}`;

			const checkerPersona = ev.checkerHandle
				? (boardHandleToPersona.get(`${ev.flashmobSlug}::${ev.checkerHandle}`) ??
					normalizePersonaToken(ev.checkerHandle))
				: null;
			const isSelfCheck = checkerPersona !== null && checkerPersona === personaId;

			const directSignedVv =
				signedBoardVvBySlice.get(`${ev.flashmobSlug}::${ev.sliceId}::${personaId}`) ?? 0;
			const distinctSlicesForBoardPersona =
				slicesPerBoardPersona.get(`${ev.flashmobSlug}::${personaId}`)?.size ?? 0;
			const fallbackUnlinkedVv =
				directSignedVv === 0 && distinctSlicesForBoardPersona === 1
					? (signedBoardVvUnlinked.get(`${ev.flashmobSlug}::${personaId}`) ?? 0)
					: 0;
			const linkedSignedVv = directSignedVv > 0 ? directSignedVv : fallbackUnlinkedVv;

			const pAcc = getOrCreatePersona(personaId);
			let sAcc = pAcc.slices.get(sliceKey);
			if (!sAcc) {
				sAcc = {
					sliceKey,
					tier: 'B',
					isScoredVvEligible: false,
					isFirstPassClean: false,
					hadFailureOrRetry: false,
					hadCleanPass: false,
					effectiveVv: 0,
					costUsd: 0,
					hasAllPricedTurns: true,
					pricedTurns: 0,
					totalTurns: 0,
					billableTokens: 0,
				};
				pAcc.slices.set(sliceKey, sAcc);
				tierBSlicesCreated.set(sliceKey, { acc: sAcc, linkedSignedVv });
			}

			const hasIdentifiedChecker = checkerPersona !== null && !isSelfCheck;
			if (ev.checkerVerdict === 'pass' && ev.retryCount === 0 && hasIdentifiedChecker) {
				sAcc.hadCleanPass = true;
			}
			if (ev.checkerVerdict === 'reject' || ev.checkerVerdict === 'error' || ev.retryCount > 0) {
				sAcc.hadFailureOrRetry = true;
			}
			sAcc.isFirstPassClean = sAcc.hadCleanPass && !sAcc.hadFailureOrRetry;

			// Cost and tokens are still tracked per slice; Quadrant X denominator filters strictly on sAcc.isScoredVvEligible!
			sAcc.billableTokens += ev.tokensInput + ev.tokensOutput;
			sAcc.totalTurns += 1;
			if (ev.estimatedCostUsd !== null && ev.estimatedCostUsd > 0) {
				sAcc.costUsd += ev.estimatedCostUsd;
				sAcc.pricedTurns += 1;
			} else {
				sAcc.hasAllPricedTurns = false;
			}
		}

		// Finalize Tier B slice VV strictly for clean first-pass verified slices with unambiguous linked awards.
		for (const { acc: sAcc, linkedSignedVv } of tierBSlicesCreated.values()) {
			if (linkedSignedVv > 0 && sAcc.isFirstPassClean) {
				sAcc.isScoredVvEligible = true;
				sAcc.effectiveVv = linkedSignedVv;
			} else {
				sAcc.isScoredVvEligible = false;
				sAcc.effectiveVv = 0;
			}
		}
	}

	// 3. Count Tier C unverified turns ONLY for `lowSampleBench` reason classification (NEVER VV or X denominator).
	if (input.maestroStats && enclaveId === null) {
		const disallowedCommercialWsHashes = new Set<string>(filteredLedger.withheldWorkspaceHashes);
		for (const ws of input.workspaces ?? []) {
			if (!isWorkspaceCompartmentAllowed(ws, null, filteredLedger)) {
				disallowedCommercialWsHashes.add(ws.workspaceHash);
			}
		}
		for (const turn of input.maestroStats.attributedTurns ?? []) {
			if (isPoisonedTimestamp(turn.startTimeMs, nowMs)) {
				poisonedRowsRejectedCount += 1;
				continue;
			}
			if (windowStartMs !== null && turn.startTimeMs < windowStartMs) continue;
			if (turn.startTimeMs > windowEndMs) continue;
			if (turn.workspaceHash && disallowedCommercialWsHashes.has(turn.workspaceHash)) {
				regulatedRowsWithheldCount += 1;
				continue;
			}
			if (workspaceScope === 'current') {
				if (!workspaceHash || !turn.workspaceHash || turn.workspaceHash !== workspaceHash) {
					continue;
				}
			}
			const personaId = normalizePersonaToken(turn.personaId);
			if (!personaId) continue;
			const pAcc = getOrCreatePersona(personaId);
			pAcc.tierCUnverifiedTurns += 1;
		}
	}

	// Ensure any catalog personas with zero activity still appear cleanly if desired?
	// Only active/observed personas are evaluated to avoid cluttering with unused personas.

	// 4. Compute per-persona aggregates strictly scoping X denominator to `scoredVvEligibleSlices`.
	interface CandidateSummary {
		personaId: string;
		displayName: string;
		squad: string;
		nEvaluated: number;
		scoredVvEligibleSlices: number;
		firstPassSlices: number;
		firstPassGateRatePct: number | null;
		firstPassWilson95CiPct: [number, number] | null;
		totalAuditedVv: number;
		scoredCostUsd: number | null;
		scoredBillableTokens: number;
		scoredPricedTurns: number;
		scoredTotalTurns: number;
		pricedTurnCoveragePct: number;
		vvPerDollar: number | null;
		vvPer1mBillableTokens: number | null;
		tierCUnverifiedTurns: number;
	}

	const summaries: CandidateSummary[] = [];

	for (const pAcc of personas.values()) {
		const catalogEntry = input.personaCatalog?.get(pAcc.personaId);
		const displayName = catalogEntry?.displayName ?? pAcc.personaId;
		const squad = catalogEntry?.squad ?? 'crew';

		let nEvaluated = 0;
		let scoredVvEligibleSlices = 0;
		let firstPassSlices = 0;
		let totalAuditedVv = 0;
		let scoredCostUsdSum = 0;
		let scoredBillableTokens = 0;
		let scoredPricedTurns = 0;
		let scoredTotalTurns = 0;

		for (const slice of pAcc.slices.values()) {
			nEvaluated += 1;
			if (slice.isFirstPassClean) firstPassSlices += 1;
			if (slice.isScoredVvEligible) {
				scoredVvEligibleSlices += 1;
				totalAuditedVv += slice.effectiveVv;
				scoredBillableTokens += slice.billableTokens;
				scoredPricedTurns += slice.pricedTurns;
				scoredTotalTurns += slice.totalTurns;
				if (slice.pricedTurns > 0) {
					scoredCostUsdSum += slice.costUsd;
				}
			}
		}

		const pricedTurnCoveragePct =
			scoredTotalTurns === 0 ? 0 : round2((scoredPricedTurns / scoredTotalTurns) * 100);
		const scoredCostUsd =
			scoredPricedTurns > 0 && scoredCostUsdSum > 0 ? round4(scoredCostUsdSum) : null;
		const vvPerDollar =
			scoredCostUsd !== null && scoredCostUsd > 0 ? round4(totalAuditedVv / scoredCostUsd) : null;
		const vvPer1mBillableTokens =
			scoredBillableTokens > 0 ? round4(totalAuditedVv / (scoredBillableTokens / 1_000_000)) : null;

		const firstPassGateRatePct =
			nEvaluated === 0 ? null : round2((firstPassSlices / nEvaluated) * 100);
		const rawCi = nEvaluated === 0 ? null : wilson95Ci(firstPassSlices, nEvaluated);
		const firstPassWilson95CiPct: [number, number] | null = rawCi
			? [round2(rawCi[0] * 100), round2(rawCi[1] * 100)]
			: null;

		summaries.push({
			personaId: pAcc.personaId,
			displayName,
			squad,
			nEvaluated,
			scoredVvEligibleSlices,
			firstPassSlices,
			firstPassGateRatePct,
			firstPassWilson95CiPct,
			totalAuditedVv: round4(totalAuditedVv),
			scoredCostUsd,
			scoredBillableTokens,
			scoredPricedTurns,
			scoredTotalTurns,
			pricedTurnCoveragePct,
			vvPerDollar,
			vvPer1mBillableTokens,
			tierCUnverifiedTurns: pAcc.tierCUnverifiedTurns,
		});
	}

	// 5. Partition into admission-eligible candidates (`nEvaluated >= 5 && scoredVvEligibleSlices >= 5`) vs bench.
	const eligibleForAxisCheck = summaries.filter(
		(s) =>
			s.nEvaluated >= QUADRANT_MIN_VERIFIED_RUNS &&
			s.scoredVvEligibleSlices >= QUADRANT_MIN_VERIFIED_RUNS
	);

	const totalFleetPricedTurns = eligibleForAxisCheck.reduce(
		(sum, s) => sum + s.scoredPricedTurns,
		0
	);
	const totalFleetTurns = eligibleForAxisCheck.reduce((sum, s) => sum + s.scoredTotalTurns, 0);
	const fleetPricedTurnCoveragePct =
		totalFleetTurns === 0 ? null : round2((totalFleetPricedTurns / totalFleetTurns) * 100);
	const minEligiblePricedCoveragePct =
		eligibleForAxisCheck.length === 0
			? 0
			: Math.min(...eligibleForAxisCheck.map((s) => s.pricedTurnCoveragePct));
	const allEligibleHavePositiveCost =
		eligibleForAxisCheck.length > 0 &&
		eligibleForAxisCheck.every((s) => s.scoredCostUsd !== null && s.scoredCostUsd > 0);

	let xAxisMode: CrewQuadrantXAxisMode = 'vv_per_dollar';
	let xAxisFallbackReason: CrewQuadrantReport['xAxisFallbackReason'] = null;

	if (eligibleForAxisCheck.length === 0) {
		xAxisMode = 'vv_per_dollar';
		xAxisFallbackReason = null;
	} else if (
		fleetPricedTurnCoveragePct === null ||
		fleetPricedTurnCoveragePct < QUADRANT_PRICED_COVERAGE_MIN_PCT ||
		minEligiblePricedCoveragePct < QUADRANT_PRICED_COVERAGE_MIN_PCT
	) {
		xAxisMode = 'vv_per_1m_billable_tokens';
		xAxisFallbackReason = 'priced_turn_coverage_below_80pct';
	} else if (!allEligibleHavePositiveCost) {
		xAxisMode = 'vv_per_1m_billable_tokens';
		xAxisFallbackReason = 'unpriced_eligible_persona';
	}

	const plottedCandidates: Array<CandidateSummary & { xValue: number }> = [];
	const lowSampleBench: CrewQuadrantBenchEntry[] = [];

	for (const s of summaries) {
		let benchReason: CrewQuadrantBenchReason | null = null;
		let xValue: number | null = null;

		if (s.nEvaluated === 0) {
			benchReason = s.tierCUnverifiedTurns > 0 ? 'tier_c_unverified_only' : 'no_activity';
		} else if (s.nEvaluated < QUADRANT_MIN_VERIFIED_RUNS) {
			benchReason = 'insufficient_verified_runs';
		} else if (s.scoredVvEligibleSlices < QUADRANT_MIN_VERIFIED_RUNS) {
			benchReason = 'unscored_vv_only';
		} else {
			xValue = xAxisMode === 'vv_per_dollar' ? s.vvPerDollar : s.vvPer1mBillableTokens;
			if (xValue === null || !Number.isFinite(xValue)) {
				benchReason = 'missing_token_telemetry';
			}
		}

		if (benchReason !== null || xValue === null) {
			lowSampleBench.push({
				personaId: s.personaId,
				displayName: s.displayName,
				squad: s.squad,
				nEvaluated: s.nEvaluated,
				scoredVvEligibleSlices: s.scoredVvEligibleSlices,
				tierCUnverifiedTurns: s.tierCUnverifiedTurns,
				firstPassGateRatePct: s.firstPassGateRatePct,
				totalAuditedVv: s.totalAuditedVv,
				scoredCostUsd: s.scoredCostUsd,
				benchReason: benchReason ?? 'missing_token_telemetry',
			});
		} else {
			plottedCandidates.push({ ...s, xValue });
		}
	}

	// Deterministic sort for plotted points & cap at `<= 200` (+ overflow bucket).
	plottedCandidates.sort(
		(a, b) =>
			b.totalAuditedVv - a.totalAuditedVv ||
			b.nEvaluated - a.nEvaluated ||
			a.personaId.localeCompare(b.personaId)
	);
	lowSampleBench.sort(
		(a, b) =>
			b.nEvaluated - a.nEvaluated ||
			b.tierCUnverifiedTurns - a.tierCUnverifiedTurns ||
			a.personaId.localeCompare(b.personaId)
	);

	const cappedCandidates = plottedCandidates.slice(0, QUADRANT_MAX_POINTS);
	const overflowList = plottedCandidates.slice(QUADRANT_MAX_POINTS);
	const overflowBucket: CrewQuadrantOverflowBucket | null =
		overflowList.length > 0
			? {
					omittedPersonaCount: overflowList.length,
					totalAuditedVv: round4(overflowList.reduce((sum, p) => sum + p.totalAuditedVv, 0)),
					totalEvaluatedSlices: overflowList.reduce((sum, p) => sum + p.nEvaluated, 0),
				}
			: null;

	// 6. Compute bounded hybrid thresholds & unified 0-VV anchor.
	const k = cappedCandidates.length;
	let thresholdMode: CrewQuadrantReport['thresholdMode'];
	let yThresholdPct: number;
	let xThreshold: number | null;

	if (k === 0) {
		thresholdMode = 'no_eligible_personas';
		yThresholdPct = QUADRANT_SMALL_FLEET_Y_THRESHOLD_PCT;
		xThreshold = null;
	} else if (k <= QUADRANT_SMALL_FLEET_MAX_PERSONAS) {
		thresholdMode = 'absolute_small_fleet';
		yThresholdPct = QUADRANT_SMALL_FLEET_Y_THRESHOLD_PCT;
		const trailing = input.trailing90dFleetMedianX;
		if (typeof trailing === 'number' && Number.isFinite(trailing) && trailing > 0) {
			xThreshold = round4(trailing);
		} else {
			xThreshold =
				xAxisMode === 'vv_per_dollar'
					? QUADRANT_SMALL_FLEET_X_USD_ANCHOR
					: QUADRANT_SMALL_FLEET_X_TOKEN_ANCHOR;
		}
	} else {
		thresholdMode = 'bounded_fleet_median';
		const sortedY = cappedCandidates.map((p) => p.firstPassGateRatePct ?? 0).sort((a, b) => a - b);
		const rawMedianY = percentileOfSorted(sortedY, 50);
		yThresholdPct = round2(clamp(rawMedianY, QUADRANT_MEDIAN_Y_MIN_PCT, QUADRANT_MEDIAN_Y_MAX_PCT));

		const sortedX = cappedCandidates.map((p) => p.xValue).sort((a, b) => a - b);
		const rawMedianX = percentileOfSorted(sortedX, 50);
		if (rawMedianX > 0) {
			xThreshold = round4(rawMedianX);
		} else {
			const positiveX = sortedX.filter((x) => x > 0);
			if (positiveX.length > 0) {
				xThreshold = round4(percentileOfSorted(positiveX, 50));
			} else {
				// Unified 0-VV anchor when entire fleet has 0 audited VV
				xThreshold =
					xAxisMode === 'vv_per_dollar'
						? QUADRANT_ZERO_VV_X_USD_ANCHOR
						: QUADRANT_ZERO_VV_X_TOKEN_ANCHOR;
			}
		}
	}

	const maxVv = Math.max(1.0, ...cappedCandidates.map((p) => p.totalAuditedVv));

	const points: CrewQuadrantPoint[] = cappedCandidates.map((p) => {
		const yVal = p.firstPassGateRatePct ?? 0;
		const archetype = classifyQuadrantArchetype(p.xValue, yVal, xThreshold ?? 0, yThresholdPct);
		return {
			personaId: p.personaId,
			displayName: p.displayName,
			squad: p.squad,
			nEvaluated: p.nEvaluated,
			scoredVvEligibleSlices: p.scoredVvEligibleSlices,
			sampleTier: p.nEvaluated >= QUADRANT_ESTABLISHED_RUNS ? 'established' : 'developing',
			xValue: round4(p.xValue),
			vvPerDollar: p.vvPerDollar,
			vvPer1mBillableTokens: p.vvPer1mBillableTokens,
			firstPassGateRatePct: yVal,
			firstPassWilson95CiPct: p.firstPassWilson95CiPct ?? [0, 0],
			totalAuditedVv: p.totalAuditedVv,
			scoredCostUsd: p.scoredCostUsd,
			scoredBillableTokens: p.scoredBillableTokens,
			pricedTurnCoveragePct: p.pricedTurnCoveragePct,
			archetype,
			bubbleRadiusPx: computeBubbleRadiusPx(p.totalAuditedVv, maxVv),
			zeroVvIndicator: p.totalAuditedVv === 0,
		};
	});

	const scopeMeta: CrewAnalyticsScopeMeta = {
		workspaceScope,
		workspaceHash: workspaceScope === 'current' ? workspaceHash : null,
		enclaveId,
		enclaveIsolationNotice: buildEnclaveNotice(workspaceScope, enclaveId),
		regulatedRowsWithheldCount,
		poisonedRowsRejectedCount,
		horizon,
		windowMode,
		windowStartMs,
		windowEndMs,
	};

	const rawReport: CrewQuadrantReport = {
		scope: scopeMeta,
		xAxisMode,
		xAxisFallbackReason,
		fleetPricedTurnCoveragePct,
		thresholdMode,
		xThreshold,
		yThresholdPct,
		maxPointsCap: QUADRANT_MAX_POINTS,
		points,
		overflowBucket,
		lowSampleBench,
		sanitized,
		generatedAtMs: nowMs,
	};

	return redactCrewPayload(rawReport, {
		sanitized,
		workspaceHashSeed: workspaceHash ?? 'fleet',
		nowMs,
	}).data;
}

// ---------------------------------------------------------------------------
// 2. Team Chemistry & Friction Matrix (`computeChemistryMatrix`)
// ---------------------------------------------------------------------------

interface ResolvedPairSlice {
	pairSliceKey: string;
	sliceId: string;
	workspaceHash: string | null;
	flashmobSlug: string | null;
	effortId: string | null;
	writerPersonaId: string;
	verifierPersonaId: string;
	provenance: 'tier_b_explicit' | 'tier_a_cooccurrence';
	isFirstPass: boolean;
	hadRejection: boolean;
	eventuallyAccepted: boolean;
	maxRetryCount: number;
	writerCostUsd: number;
	verifierCostUsd: number;
	hasWriterCost: boolean;
	hasVerifierCost: boolean;
	writerBillableTokens: number;
	verifierBillableTokens: number;
	workerModelFamily: string | null;
	checkerModelFamily: string | null;
	approvedAtMs: number | null;
	receiptRef: string;
}

function evaluateRubberStamp(input: {
	evaluatedSlices: number;
	approvedSlices: number;
	rejectedSlices: number;
	downstreamDefectIds: string[];
}): {
	status: CrewRubberStampStatus;
	badge: 'Rubber-Stamp Alert' | 'Low-Friction / Check Rigor' | null;
} {
	if (
		input.rejectedSlices > 0 &&
		input.evaluatedSlices >= CHEMISTRY_RUBBER_STAMP_MIN_APPROVED_SLICES
	) {
		return { status: 'active_gatekeeping', badge: null };
	}
	if (input.approvedSlices < CHEMISTRY_RUBBER_STAMP_MIN_APPROVED_SLICES) {
		return { status: 'insufficient_sample', badge: null };
	}
	if (input.rejectedSlices === 0) {
		if (input.downstreamDefectIds.length >= 1) {
			return { status: 'confirmed_rubber_stamp', badge: 'Rubber-Stamp Alert' };
		}
		return { status: 'low_friction_check_rigor', badge: 'Low-Friction / Check Rigor' };
	}
	return { status: 'active_gatekeeping', badge: null };
}

/**
 * Compute the `$0` local Writer x Verifier Team Chemistry & Friction Matrix report.
 *
 * Pre-aggregates writer and verifier costs per unique slice BEFORE Tier A override so
 * retries and multi-attempt wave rows NEVER double-count cost or Cartesian-explode!
 */
export function computeChemistryMatrix(input: ComputeChemistryInput): CrewChemistryReport {
	const nowMs = input.nowMs ?? Date.now();
	const sanitized = input.sanitized === true;
	const horizon: CrewAnalyticsHorizon = input.horizon ?? '1m';
	const windowMode: CrewWindowMode = input.windowMode ?? 'rolling';
	const workspaceScope: CrewWorkspaceScope =
		input.allWorkspaces === true
			? 'all'
			: (input.workspaceScope ?? (input.workspaceHash ? 'current' : 'all'));
	const workspaceHash = input.workspaceHash ?? null;
	const enclaveId = input.enclaveId?.trim() || null;

	const { windowStartMs, windowEndMs } = resolveAnalyticsWindow(horizon, windowMode, nowMs);

	const filteredLedger = filterLedgerForScope(input.ledger, {
		workspaceScope,
		workspaceHash,
		enclaveId,
		windowStartMs,
		windowEndMs,
		nowMs,
	});

	let regulatedRowsWithheldCount = filteredLedger.regulatedWithheldCount;
	let poisonedRowsRejectedCount = filteredLedger.poisonedRejectedCount;
	let selfChecksExcludedCount = 0;
	let unmatchedMultiVerifierMilestones = 0;

	// Pre-aggregate Tier A non-fast writer stats per unique `(workspaceHash, effortId, sliceId, writerPersonaId)`
	// ONCE before applying Tier A overrides to Tier B wave slices (eliminates retry/Cartesian double-count
	// and never reuses ledger cost across unrelated efforts or boards).
	const tierAWriterEffortSliceAgg = new Map<
		string,
		{
			effortId: string;
			costUsd: number;
			hasAllPriced: boolean;
			hasAnyPriced: boolean;
			billableTokens: number;
			statIds: number[];
		}
	>();
	const tierAEffortsByWsSliceWriter = new Map<string, Set<string>>();
	const nonFastStats: CrewLedgerPersonaStatRow[] = [];

	for (const stat of filteredLedger.stats) {
		const linkedRun = stat.runId ? filteredLedger.runsById.get(stat.runId) : undefined;
		const effectiveMode =
			stat.workflowMode === 'fast' || linkedRun?.workflowMode === 'fast' ? 'fast' : 'standard';
		if (effectiveMode === 'fast') continue;
		nonFastStats.push(stat);

		// Verifier-only rows must not populate writer cost overrides.
		if (stat.slicesVerified > 0) continue;

		const writer = normalizePersonaToken(stat.personaId);
		const sliceId = stat.sliceId ?? linkedRun?.sliceId ?? null;
		const effort = filteredLedger.effortsById.get(stat.effortId);
		if (!writer || !sliceId || !effort) continue;

		const effortKey = `${effort.workspaceHash}::${stat.effortId}::${sliceId}::${writer}`;
		let agg = tierAWriterEffortSliceAgg.get(effortKey);
		if (!agg) {
			agg = {
				effortId: stat.effortId,
				costUsd: 0,
				hasAllPriced: true,
				hasAnyPriced: false,
				billableTokens: 0,
				statIds: [],
			};
			tierAWriterEffortSliceAgg.set(effortKey, agg);
		}
		agg.billableTokens += stat.tokensInput + stat.tokensOutput + stat.tokensCacheWrite;
		agg.statIds.push(stat.statId);
		if (stat.costUsd !== null && stat.costUsd > 0) {
			agg.costUsd += stat.costUsd;
			agg.hasAnyPriced = true;
		} else {
			agg.hasAllPriced = false;
		}

		const wsSliceKey = `${effort.workspaceHash}::${sliceId}::${writer}`;
		const effSet = tierAEffortsByWsSliceWriter.get(wsSliceKey) ?? new Set<string>();
		effSet.add(stat.effortId);
		tierAEffortsByWsSliceWriter.set(wsSliceKey, effSet);
	}

	const resolvedSlices: ResolvedPairSlice[] = [];
	const tierBCoveredEffortSliceWriterKeys = new Set<string>();

	// Track downstream defects carrying full slice identity (workspaceHash, flashmobSlug, effortId, sliceId)
	interface IndexedDownstreamDefect {
		canonicalId: string;
		detectedAtMs: number;
		verifierPersonaId: string | null;
		workspaceHash: string | null;
		flashmobSlug: string | null;
		effortId: string | null;
	}
	const downstreamDefectsBySlice = new Map<string, IndexedDownstreamDefect[]>();
	const addDownstreamDefect = (
		sliceId: string,
		canonicalId: string,
		detectedAtMs: number,
		verifierPersonaId: string | null = null,
		identity: {
			workspaceHash?: string | null;
			flashmobSlug?: string | null;
			effortId?: string | null;
		} = {}
	) => {
		if (!sliceId || !Number.isFinite(detectedAtMs) || detectedAtMs <= 0) return;
		const list = downstreamDefectsBySlice.get(sliceId) ?? [];
		const normWsHash = identity.workspaceHash?.trim() || null;
		const normSlug = identity.flashmobSlug?.trim() || null;
		const normEffortId = identity.effortId?.trim() || null;
		if (
			!list.some(
				(d) =>
					d.canonicalId === canonicalId &&
					d.workspaceHash === normWsHash &&
					d.flashmobSlug === normSlug &&
					d.effortId === normEffortId
			)
		) {
			list.push({
				canonicalId,
				detectedAtMs,
				verifierPersonaId,
				workspaceHash: normWsHash,
				flashmobSlug: normSlug,
				effortId: normEffortId,
			});
		}
		downstreamDefectsBySlice.set(sliceId, list);
	};

	for (const d of input.downstreamDefects ?? []) {
		if (isPoisonedTimestamp(d.detectedAtMs, nowMs)) {
			poisonedRowsRejectedCount += 1;
			continue;
		}
		addDownstreamDefect(
			d.sliceId,
			d.canonicalId,
			d.detectedAtMs,
			d.detectedByPersonaId ? normalizePersonaToken(d.detectedByPersonaId) : null,
			{
				workspaceHash: d.workspaceHash ?? null,
				flashmobSlug: d.flashmobSlug ?? null,
				effortId: d.effortId ?? null,
			}
		);
	}

	// 1. Primary Link: Tier B `wave_events` + `board.md` (pre-aggregated per unique slice!).
	for (const ws of input.workspaces ?? []) {
		if (!isWorkspaceCompartmentAllowed(ws, enclaveId, filteredLedger)) {
			regulatedRowsWithheldCount += (ws.waveTelemetry?.length ?? 0) + (ws.boards?.length ?? 0);
			continue;
		}
		if (workspaceScope === 'current') {
			if (!workspaceHash || ws.workspaceHash !== workspaceHash) {
				continue;
			}
		}

		// Map board handle -> canonical personaId and detect post-approval hard-block pushbacks citing slice_id
		const handleToPersona = new Map<string, string>();
		for (const board of ws.boards ?? []) {
			for (const [handle, brief] of Object.entries(board.briefs)) {
				const p = normalizePersonaToken(brief.personaName) ?? normalizePersonaToken(handle);
				if (p) handleToPersona.set(`${board.slug}::${handle}`, p);
			}
			for (const post of board.posts) {
				const isHardBlock =
					post.wireTags.includes('[CREW-PUSHBACK]') && /\bhard-block\b/i.test(post.body);
				if (isHardBlock) {
					const sliceMatch = post.body.match(/\bslice(?:_id)?\s*[:=]\s*([A-Za-z0-9._:-]+)/i);
					// Require usable pushback event timestamp; never fabricate nowMs for undated posts.
					const pushbackTs =
						typeof post.timestampMs === 'number' &&
						Number.isFinite(post.timestampMs) &&
						post.timestampMs > 0 &&
						!isPoisonedTimestamp(post.timestampMs, nowMs)
							? post.timestampMs
							: null;
					if (sliceMatch && pushbackTs !== null) {
						addDownstreamDefect(
							sliceMatch[1],
							`flashmob:${ws.workspaceHash}:${board.slug}#post-${post.postNumber}`,
							pushbackTs,
							handleToPersona.get(`${board.slug}::${post.from}`) ??
								normalizePersonaToken(post.from),
							{
								workspaceHash: ws.workspaceHash,
								flashmobSlug: board.slug,
							}
						);
					}
				}
			}
		}

		const validEvents: CrewWaveTelemetryEvent[] = [];
		for (const ev of ws.waveTelemetry ?? []) {
			if (isWaveEventPoisoned(ev, nowMs)) {
				poisonedRowsRejectedCount += 1;
				continue;
			}
			if (windowStartMs !== null && ev.recordedAtMs < windowStartMs) continue;
			if (ev.recordedAtMs > windowEndMs) continue;
			validEvents.push(ev);
		}

		// 1a. Pre-aggregate separate verifier-lane rows ONCE per `(flashmobSlug, sliceId, verifierPersonaId)`
		// so joining onto writer attempts NEVER Cartesian-multiplies verifier cost!
		const verifierSliceCostAgg = new Map<
			string,
			{ costUsd: number; hasCost: boolean; billableTokens: number }
		>();
		for (const ev of validEvents) {
			const lane = ev.lane.toLowerCase();
			if (lane !== 'verify' && lane !== 'audit') continue;
			const verifierId = normalizePersonaToken(ev.personaId);
			if (!verifierId || !ev.sliceId) continue;

			const vKey = `${ev.flashmobSlug}::${ev.sliceId}::${verifierId}`;
			let vAgg = verifierSliceCostAgg.get(vKey);
			if (!vAgg) {
				vAgg = { costUsd: 0, hasCost: false, billableTokens: 0 };
				verifierSliceCostAgg.set(vKey, vAgg);
			}
			vAgg.billableTokens += ev.tokensInput + ev.tokensOutput;
			if (ev.estimatedCostUsd !== null && ev.estimatedCostUsd > 0) {
				vAgg.costUsd += ev.estimatedCostUsd;
				vAgg.hasCost = true;
			}
		}

		// 1b. Group writer attempt rows by unique `pairSliceKey` BEFORE applying Tier A override or verifier cost.
		interface WaveGroup {
			pairSliceKey: string;
			flashmobSlug: string;
			sliceId: string;
			writerPersonaId: string;
			verifierPersonaId: string;
			maxRetryCount: number;
			hadRejection: boolean;
			hadError: boolean;
			eventuallyPassed: boolean;
			tierBWriterCostUsd: number;
			tierBWriterHasAllPriced: boolean;
			tierBWriterHasAnyPriced: boolean;
			tierBWriterBillableTokens: number;
			workerModelFamily: string | null;
			checkerModelFamily: string | null;
			latestPassAtMs: number | null;
			latestRejectAtMs: number | null;
		}

		const waveGroups = new Map<string, WaveGroup>();

		for (const ev of validEvents) {
			if (
				ev.checkerVerdict !== 'pass' &&
				ev.checkerVerdict !== 'reject' &&
				ev.checkerVerdict !== 'error'
			) {
				continue;
			}
			const lane = ev.lane.toLowerCase();
			if (lane === 'verify' || lane === 'audit') continue;

			const writer = normalizePersonaToken(ev.personaId);
			const verifier = ev.checkerHandle
				? (handleToPersona.get(`${ev.flashmobSlug}::${ev.checkerHandle}`) ??
					normalizePersonaToken(ev.checkerHandle))
				: null;
			if (!writer || !verifier) continue;
			if (writer === verifier) {
				selfChecksExcludedCount += 1;
				continue;
			}

			// If this verifier rejected the slice, record potential downstream defect with full slice identity.
			if (ev.checkerVerdict === 'reject' && ev.sliceId) {
				addDownstreamDefect(
					ev.sliceId,
					`wave:${ws.workspaceHash}:${ev.flashmobSlug}:${ev.sliceId}:reject:${verifier}`,
					ev.recordedAtMs,
					verifier,
					{
						workspaceHash: ws.workspaceHash,
						flashmobSlug: ev.flashmobSlug,
					}
				);
			}

			const pairSliceKey = `flashmob::${ws.workspaceHash}::${ev.flashmobSlug}::${ev.sliceId}::${writer}::${verifier}`;
			let grp = waveGroups.get(pairSliceKey);
			if (!grp) {
				grp = {
					pairSliceKey,
					flashmobSlug: ev.flashmobSlug,
					sliceId: ev.sliceId,
					writerPersonaId: writer,
					verifierPersonaId: verifier,
					maxRetryCount: 0,
					hadRejection: false,
					hadError: false,
					eventuallyPassed: false,
					tierBWriterCostUsd: 0,
					tierBWriterHasAllPriced: true,
					tierBWriterHasAnyPriced: false,
					tierBWriterBillableTokens: 0,
					workerModelFamily: null,
					checkerModelFamily: null,
					latestPassAtMs: null,
					latestRejectAtMs: null,
				};
				waveGroups.set(pairSliceKey, grp);
			}

			grp.maxRetryCount = Math.max(grp.maxRetryCount, ev.retryCount);
			if (ev.checkerVerdict === 'reject') {
				grp.hadRejection = true;
				grp.latestRejectAtMs =
					grp.latestRejectAtMs === null
						? ev.recordedAtMs
						: Math.max(grp.latestRejectAtMs, ev.recordedAtMs);
			}
			if (ev.checkerVerdict === 'error') grp.hadError = true;
			if (ev.checkerVerdict === 'pass') {
				grp.eventuallyPassed = true;
				grp.latestPassAtMs =
					grp.latestPassAtMs === null
						? ev.recordedAtMs
						: Math.max(grp.latestPassAtMs, ev.recordedAtMs);
			}

			grp.tierBWriterBillableTokens += ev.tokensInput + ev.tokensOutput;
			if (ev.estimatedCostUsd !== null && ev.estimatedCostUsd > 0) {
				grp.tierBWriterCostUsd += ev.estimatedCostUsd;
				grp.tierBWriterHasAnyPriced = true;
			} else {
				grp.tierBWriterHasAllPriced = false;
			}

			const wf = normalizeModelFamily(ev.workerModelFamily);
			const cf = normalizeModelFamily(ev.checkerModelFamily);
			if (wf) grp.workerModelFamily = wf;
			if (cf) grp.checkerModelFamily = cf;
		}

		// Count distinct boards per (sliceId, writerPersonaId) so we NEVER reuse one ledger effort's
		// cost across two unrelated boards that happen to share a slice ID.
		const boardsPerSliceWriter = new Map<string, Set<string>>();
		for (const grp of waveGroups.values()) {
			const swKey = `${grp.sliceId}::${grp.writerPersonaId}`;
			const bSet = boardsPerSliceWriter.get(swKey) ?? new Set<string>();
			bSet.add(grp.flashmobSlug);
			boardsPerSliceWriter.set(swKey, bSet);
		}

		// 1c. Finalize each unique wave group, applying Tier A writer override ONLY on unique identity match
		// and joining pre-aggregated verifier cost ONCE per slice.
		for (const grp of waveGroups.values()) {
			const directEffortId = `flashmob:${grp.flashmobSlug}`;
			let tierAOverride = tierAWriterEffortSliceAgg.get(
				`${ws.workspaceHash}::${directEffortId}::${grp.sliceId}::${grp.writerPersonaId}`
			);
			let matchedEffortId: string | null = tierAOverride ? directEffortId : null;

			if (!tierAOverride) {
				const candidateEfforts = tierAEffortsByWsSliceWriter.get(
					`${ws.workspaceHash}::${grp.sliceId}::${grp.writerPersonaId}`
				);
				const boardCount =
					boardsPerSliceWriter.get(`${grp.sliceId}::${grp.writerPersonaId}`)?.size ?? 0;
				if (candidateEfforts && candidateEfforts.size === 1 && boardCount === 1) {
					const soleEffortId = Array.from(candidateEfforts)[0];
					if (effortMatchesBoardSlug(soleEffortId, grp.flashmobSlug)) {
						tierAOverride = tierAWriterEffortSliceAgg.get(
							`${ws.workspaceHash}::${soleEffortId}::${grp.sliceId}::${grp.writerPersonaId}`
						);
						matchedEffortId = tierAOverride ? soleEffortId : null;
					}
				}
			}

			if (matchedEffortId) {
				tierBCoveredEffortSliceWriterKeys.add(
					`${ws.workspaceHash}::${matchedEffortId}::${grp.sliceId}::${grp.writerPersonaId}`
				);
			}

			const writerCostUsd = tierAOverride?.hasAnyPriced
				? tierAOverride.costUsd
				: grp.tierBWriterCostUsd;
			const hasWriterCost = tierAOverride
				? tierAOverride.hasAllPriced && tierAOverride.hasAnyPriced
				: grp.tierBWriterHasAllPriced && grp.tierBWriterHasAnyPriced;
			const writerBillableTokens =
				tierAOverride && tierAOverride.billableTokens > 0
					? tierAOverride.billableTokens
					: grp.tierBWriterBillableTokens;

			const vAgg = verifierSliceCostAgg.get(
				`${grp.flashmobSlug}::${grp.sliceId}::${grp.verifierPersonaId}`
			);

			const isFirstPass =
				grp.maxRetryCount === 0 && !grp.hadRejection && !grp.hadError && grp.eventuallyPassed;

			resolvedSlices.push({
				pairSliceKey: grp.pairSliceKey,
				sliceId: grp.sliceId,
				workspaceHash: ws.workspaceHash,
				flashmobSlug: grp.flashmobSlug,
				effortId: matchedEffortId,
				writerPersonaId: grp.writerPersonaId,
				verifierPersonaId: grp.verifierPersonaId,
				provenance: 'tier_b_explicit',
				isFirstPass,
				hadRejection: grp.hadRejection,
				eventuallyAccepted: grp.eventuallyPassed,
				maxRetryCount: grp.maxRetryCount,
				writerCostUsd,
				verifierCostUsd: vAgg?.hasCost ? vAgg.costUsd : 0,
				hasWriterCost,
				hasVerifierCost: vAgg?.hasCost === true,
				writerBillableTokens,
				verifierBillableTokens: vAgg?.billableTokens ?? 0,
				workerModelFamily: grp.workerModelFamily,
				checkerModelFamily: grp.checkerModelFamily,
				approvedAtMs: grp.latestPassAtMs,
				receiptRef: `flashmob:${grp.flashmobSlug}:slice:${grp.sliceId}`,
			});
		}
	}

	// 2. Secondary Link: Tier A Co-Occurrence for slices NOT already covered by Tier B.
	// Pre-aggregate per unique `(effortId, sliceOrMilestone, writerPersonaId, verifierPersonaId)`.
	const verifierStatsByEffortSlice = new Map<string, CrewLedgerPersonaStatRow[]>();
	const verifierStatsByEffortMilestone = new Map<string, CrewLedgerPersonaStatRow[]>();

	for (const stat of nonFastStats) {
		if (stat.slicesVerified <= 0) continue;
		const linkedRun = stat.runId ? filteredLedger.runsById.get(stat.runId) : undefined;
		const sliceId = stat.sliceId ?? linkedRun?.sliceId ?? null;
		if (sliceId) {
			const k = `${stat.effortId}::${sliceId}`;
			const list = verifierStatsByEffortSlice.get(k) ?? [];
			list.push(stat);
			verifierStatsByEffortSlice.set(k, list);
		} else if (stat.milestoneId) {
			const k = `${stat.effortId}::${stat.milestoneId}`;
			const list = verifierStatsByEffortMilestone.get(k) ?? [];
			list.push(stat);
			verifierStatsByEffortMilestone.set(k, list);
		}
	}

	// Also index downstream failed effort releases matching `slice_id` in notes (Post #17 Fix #2)
	for (const [effortId, releases] of filteredLedger.releasesByEffort.entries()) {
		const releaseEffort = filteredLedger.effortsById.get(effortId);
		for (const rel of releases) {
			if (VERIFIED_RELEASE_VERDICTS.has(rel.verdict.trim().toLowerCase())) continue;
			const sliceMatches = rel.notes.matchAll(/\bslice(?:_id)?\s*[:=]\s*([A-Za-z0-9._:-]+)/gi);
			for (const m of sliceMatches) {
				addDownstreamDefect(m[1], `ledger:release:${rel.releaseId}`, rel.createdAtMs, null, {
					workspaceHash: releaseEffort?.workspaceHash ?? null,
					effortId,
				});
			}
		}
	}

	interface TierAPairGroup {
		pairSliceKey: string;
		sliceId: string;
		workspaceHash: string;
		effortId: string;
		writerPersonaId: string;
		verifierPersonaId: string;
		writerStatIds: Set<number>;
		verifierStatIds: Set<number>;
		writerCostUsd: number;
		writerAllPriced: boolean;
		writerAnyPriced: boolean;
		writerBillableTokens: number;
		verifierCostUsd: number;
		verifierAnyPriced: boolean;
		verifierBillableTokens: number;
		hadRejection: boolean;
		eventuallyAccepted: boolean;
		maxRetryCount: number;
		workerModelFamily: string | null;
		checkerModelFamily: string | null;
		approvedAtMs: number | null;
		firstStatId: number;
	}

	const tierAGroups = new Map<string, TierAPairGroup>();
	const countedAmbiguousMilestones = new Set<string>();

	for (const wStat of nonFastStats) {
		// Require writer evidence: verifier-only rows (slicesVerified > 0) MUST NOT be inferred as writers.
		if (wStat.slicesVerified > 0) continue;
		const hasWriterEvidence =
			!wStat.gatePassed ||
			wStat.isRetryChurn ||
			wStat.acceptedBy !== null ||
			wStat.rawVerifiedValueVv > 0 ||
			wStat.effectiveVerifiedValueVv > 0;
		if (!hasWriterEvidence) continue;

		const writer = normalizePersonaToken(wStat.personaId);
		if (!writer) continue;
		const effort = filteredLedger.effortsById.get(wStat.effortId);
		if (!effort) continue;

		const linkedRun = wStat.runId ? filteredLedger.runsById.get(wStat.runId) : undefined;
		const sliceId = wStat.sliceId ?? linkedRun?.sliceId ?? null;

		if (
			sliceId &&
			tierBCoveredEffortSliceWriterKeys.has(
				`${effort.workspaceHash}::${wStat.effortId}::${sliceId}::${writer}`
			)
		) {
			continue;
		}

		let matchedVerifiers: CrewLedgerPersonaStatRow[] = [];
		let matchKeySuffix = '';

		if (sliceId) {
			const candidates = verifierStatsByEffortSlice.get(`${wStat.effortId}::${sliceId}`) ?? [];
			const distinctOther = new Set<string>();
			for (const v of candidates) {
				const vId = normalizePersonaToken(v.personaId);
				if (!vId) continue;
				if (vId === writer) {
					selfChecksExcludedCount += 1;
					continue;
				}
				distinctOther.add(vId);
				matchedVerifiers.push(v);
			}
			matchKeySuffix = sliceId;
		} else if (wStat.milestoneId) {
			const mKey = `${wStat.effortId}::${wStat.milestoneId}`;
			const candidates = verifierStatsByEffortMilestone.get(mKey) ?? [];
			const distinctOther = new Set<string>();
			const inWindow: CrewLedgerPersonaStatRow[] = [];
			for (const v of candidates) {
				const vId = normalizePersonaToken(v.personaId);
				if (!vId) continue;
				if (vId === writer) continue;
				if (v.createdAtMs >= wStat.createdAtMs && v.createdAtMs <= wStat.createdAtMs + DAY_MS) {
					distinctOther.add(vId);
					inWindow.push(v);
				}
			}
			if (distinctOther.size > 1) {
				if (!countedAmbiguousMilestones.has(mKey)) {
					countedAmbiguousMilestones.add(mKey);
					unmatchedMultiVerifierMilestones += 1;
				}
				continue;
			}
			matchedVerifiers = inWindow;
			matchKeySuffix = `milestone:${wStat.milestoneId}`;
		}

		if (matchedVerifiers.length === 0) continue;

		// Group matched verifiers by verifierPersonaId so we pre-aggregate each verifier's cost ONCE per slice.
		const verifiersByPersona = new Map<string, CrewLedgerPersonaStatRow[]>();
		for (const vStat of matchedVerifiers) {
			const vId = normalizePersonaToken(vStat.personaId);
			if (!vId || vId === writer) continue;
			const list = verifiersByPersona.get(vId) ?? [];
			list.push(vStat);
			verifiersByPersona.set(vId, list);
		}

		for (const [verifier, vRows] of verifiersByPersona.entries()) {
			const pairSliceKey = `ledger::${effort.workspaceHash}::${wStat.effortId}::${matchKeySuffix}::${writer}::${verifier}`;
			let grp = tierAGroups.get(pairSliceKey);
			if (!grp) {
				grp = {
					pairSliceKey,
					sliceId: sliceId ?? matchKeySuffix,
					workspaceHash: effort.workspaceHash,
					effortId: wStat.effortId,
					writerPersonaId: writer,
					verifierPersonaId: verifier,
					writerStatIds: new Set(),
					verifierStatIds: new Set(),
					writerCostUsd: 0,
					writerAllPriced: true,
					writerAnyPriced: false,
					writerBillableTokens: 0,
					verifierCostUsd: 0,
					verifierAnyPriced: false,
					verifierBillableTokens: 0,
					hadRejection: false,
					eventuallyAccepted: false,
					maxRetryCount: 0,
					workerModelFamily: normalizeModelFamily(wStat.harnessType),
					checkerModelFamily: null,
					approvedAtMs: null,
					firstStatId: wStat.statId,
				};
				tierAGroups.set(pairSliceKey, grp);
			}

			// Add each writer stat ONCE (prevents double-count across retries / joins)
			if (!grp.writerStatIds.has(wStat.statId)) {
				grp.writerStatIds.add(wStat.statId);
				grp.writerBillableTokens += wStat.tokensInput + wStat.tokensOutput + wStat.tokensCacheWrite;
				if (wStat.costUsd !== null && wStat.costUsd > 0) {
					grp.writerCostUsd += wStat.costUsd;
					grp.writerAnyPriced = true;
				} else {
					grp.writerAllPriced = false;
				}
				if (!wStat.gatePassed || wStat.isRetryChurn) {
					grp.hadRejection = true;
					grp.maxRetryCount += 1;
				}
				if (wStat.gatePassed && wStat.acceptedBy !== null) {
					grp.eventuallyAccepted = true;
					grp.approvedAtMs =
						grp.approvedAtMs === null
							? wStat.createdAtMs
							: Math.max(grp.approvedAtMs, wStat.createdAtMs);
				}
			}

			// Add each verifier stat ONCE (prevents Cartesian multiplication!)
			for (const vStat of vRows) {
				if (!grp.verifierStatIds.has(vStat.statId)) {
					grp.verifierStatIds.add(vStat.statId);
					grp.verifierBillableTokens +=
						vStat.tokensInput + vStat.tokensOutput + vStat.tokensCacheWrite;
					if (vStat.costUsd !== null && vStat.costUsd > 0) {
						grp.verifierCostUsd += vStat.costUsd;
						grp.verifierAnyPriced = true;
					}
					const cf = normalizeModelFamily(vStat.harnessType);
					if (cf) grp.checkerModelFamily = cf;
				}
			}
		}
	}

	for (const grp of tierAGroups.values()) {
		const isFirstPass = grp.maxRetryCount === 0 && !grp.hadRejection && grp.eventuallyAccepted;
		resolvedSlices.push({
			pairSliceKey: grp.pairSliceKey,
			sliceId: grp.sliceId,
			workspaceHash: grp.workspaceHash,
			flashmobSlug: null,
			effortId: grp.effortId,
			writerPersonaId: grp.writerPersonaId,
			verifierPersonaId: grp.verifierPersonaId,
			provenance: 'tier_a_cooccurrence',
			isFirstPass,
			hadRejection: grp.hadRejection,
			eventuallyAccepted: grp.eventuallyAccepted,
			maxRetryCount: grp.maxRetryCount,
			writerCostUsd: grp.writerCostUsd,
			verifierCostUsd: grp.verifierCostUsd,
			hasWriterCost: grp.writerAllPriced && grp.writerAnyPriced,
			hasVerifierCost: grp.verifierAnyPriced,
			writerBillableTokens: grp.writerBillableTokens,
			verifierBillableTokens: grp.verifierBillableTokens,
			workerModelFamily: grp.workerModelFamily,
			checkerModelFamily: grp.checkerModelFamily,
			approvedAtMs: grp.approvedAtMs,
			receiptRef: `ledger:stat:${grp.firstStatId}`,
		});
	}

	// 3. Aggregate directed `(writer, verifier)` cells and pooled per-verifier rigor summaries.
	interface CellAccumulator {
		writerPersonaId: string;
		verifierPersonaId: string;
		slices: ResolvedPairSlice[];
	}

	const cellMap = new Map<string, CellAccumulator>();
	const slicesByVerifier = new Map<string, ResolvedPairSlice[]>();
	const participationByPersona = new Map<string, number>();

	for (const slice of resolvedSlices) {
		const pairKey = `${slice.writerPersonaId}::${slice.verifierPersonaId}`;
		let cell = cellMap.get(pairKey);
		if (!cell) {
			cell = {
				writerPersonaId: slice.writerPersonaId,
				verifierPersonaId: slice.verifierPersonaId,
				slices: [],
			};
			cellMap.set(pairKey, cell);
		}
		cell.slices.push(slice);

		const vList = slicesByVerifier.get(slice.verifierPersonaId) ?? [];
		vList.push(slice);
		slicesByVerifier.set(slice.verifierPersonaId, vList);

		participationByPersona.set(
			slice.writerPersonaId,
			(participationByPersona.get(slice.writerPersonaId) ?? 0) + 1
		);
		participationByPersona.set(
			slice.verifierPersonaId,
			(participationByPersona.get(slice.verifierPersonaId) ?? 0) + 1
		);
	}

	// Enforce backend persona cap `<= 32` deterministically by total slice participation DESC, personaId ASC.
	const rankedPersonas = Array.from(participationByPersona.entries()).sort(
		(a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
	);
	const allowedPersonas = new Set(
		rankedPersonas.slice(0, CHEMISTRY_MAX_PERSONAS).map(([id]) => id)
	);
	const omittedPersonaCount = Math.max(0, rankedPersonas.length - allowedPersonas.size);

	const collectDownstreamDefectsForSlices = (
		slices: readonly ResolvedPairSlice[],
		verifierPersonaId: string
	): string[] => {
		const found: string[] = [];
		const seen = new Set<string>();
		for (const slice of slices) {
			if (!slice.eventuallyAccepted || !slice.sliceId) continue;
			const defects = downstreamDefectsBySlice.get(slice.sliceId) ?? [];
			for (const def of defects) {
				// Match full slice identity before applying the downstream time window.
				if (
					def.workspaceHash !== null &&
					slice.workspaceHash !== null &&
					def.workspaceHash !== slice.workspaceHash
				) {
					continue;
				}
				if (def.flashmobSlug !== null && slice.flashmobSlug !== def.flashmobSlug) {
					continue;
				}
				if (def.effortId !== null && slice.effortId !== null && def.effortId !== slice.effortId) {
					continue;
				}
				// Must not be the same verifier's own pre-approval rejection
				if (def.verifierPersonaId !== null && def.verifierPersonaId === verifierPersonaId) {
					continue;
				}
				// Require a usable detection timestamp strictly after approval and within the downstream window.
				if (
					!Number.isFinite(def.detectedAtMs) ||
					def.detectedAtMs <= 0 ||
					slice.approvedAtMs === null ||
					!Number.isFinite(slice.approvedAtMs) ||
					slice.approvedAtMs <= 0 ||
					def.detectedAtMs <= slice.approvedAtMs ||
					def.detectedAtMs > slice.approvedAtMs + DOWNSTREAM_DEFECT_WINDOW_MS
				) {
					continue;
				}
				const dedupeKey = `${def.workspaceHash ?? ''}::${def.flashmobSlug ?? ''}::${def.effortId ?? ''}::${def.canonicalId}`;
				if (!seen.has(dedupeKey)) {
					seen.add(dedupeKey);
					found.push(def.canonicalId);
				}
			}
		}
		return found.slice(0, 25);
	};

	const allBuiltCells: CrewChemistryPairCell[] = [];

	for (const acc of cellMap.values()) {
		if (!allowedPersonas.has(acc.writerPersonaId) || !allowedPersonas.has(acc.verifierPersonaId)) {
			continue;
		}
		const slices = acc.slices;
		const sharedSlices = slices.length;
		let approvedSlices = 0;
		let acceptedSlices = 0;
		let firstPassSlices = 0;
		let rejectedSlices = 0;
		let tierBExplicitSlices = 0;
		let tierACooccurrenceSlices = 0;
		let totalReviewRounds = 0;
		let crossFamilySlices = 0;
		let crossFamilyDefectsCaught = 0;
		let sameFamilySlices = 0;
		let sameFamilyDefectsCaught = 0;
		let unverifiedModelFamilySlices = 0;
		let totalCombinedCostUsd = 0;
		let totalCombinedBillableTokens = 0;
		let pricedPairSlices = 0;
		let slicesWithVerifierCost = 0;
		const receiptRefs: string[] = [];

		for (const s of slices) {
			if (s.eventuallyAccepted) {
				approvedSlices += 1;
				acceptedSlices += 1;
			}
			if (s.isFirstPass) firstPassSlices += 1;
			if (s.hadRejection) rejectedSlices += 1;
			if (s.provenance === 'tier_b_explicit') tierBExplicitSlices += 1;
			else tierACooccurrenceSlices += 1;
			totalReviewRounds += 1 + s.maxRetryCount;

			if (s.workerModelFamily !== null && s.checkerModelFamily !== null) {
				if (s.workerModelFamily !== s.checkerModelFamily) {
					crossFamilySlices += 1;
					if (s.hadRejection) crossFamilyDefectsCaught += 1;
				} else {
					sameFamilySlices += 1;
					if (s.hadRejection) sameFamilyDefectsCaught += 1;
				}
			} else {
				unverifiedModelFamilySlices += 1;
			}

			totalCombinedBillableTokens += s.writerBillableTokens + s.verifierBillableTokens;
			if (s.hasWriterCost) {
				pricedPairSlices += 1;
				totalCombinedCostUsd += s.writerCostUsd + (s.hasVerifierCost ? s.verifierCostUsd : 0);
				if (s.hasVerifierCost) slicesWithVerifierCost += 1;
			}

			if (receiptRefs.length < 10 && !receiptRefs.includes(s.receiptRef)) {
				receiptRefs.push(s.receiptRef);
			}
		}

		const pairFirstPassRatePct =
			sharedSlices === 0 ? null : round2((firstPassSlices / sharedSlices) * 100);
		const rawFpCi = wilson95Ci(firstPassSlices, sharedSlices);
		const pairFirstPassWilson95CiPct: [number, number] | null = rawFpCi
			? [round2(rawFpCi[0] * 100), round2(rawFpCi[1] * 100)]
			: null;
		const pairRejectionRatePct =
			sharedSlices === 0 ? null : round2((rejectedSlices / sharedSlices) * 100);
		const avgReviewRounds = sharedSlices === 0 ? null : round2(totalReviewRounds / sharedSlices);

		const crossFamilyDefectCatchRatePct =
			crossFamilySlices === 0 ? null : round2((crossFamilyDefectsCaught / crossFamilySlices) * 100);
		const rawCfCi = wilson95Ci(crossFamilyDefectsCaught, crossFamilySlices);
		const crossFamilyWilson95CiPct: [number, number] | null = rawCfCi
			? [round2(rawCfCi[0] * 100), round2(rawCfCi[1] * 100)]
			: null;
		const sameFamilyDefectCatchRatePct =
			sameFamilySlices === 0 ? null : round2((sameFamilyDefectsCaught / sameFamilySlices) * 100);

		const pairPricedCoveragePct =
			sharedSlices === 0 ? null : round2((pricedPairSlices / sharedSlices) * 100);
		const combinedCostPerAcceptedSliceUsd =
			acceptedSlices === 0 ||
			pairPricedCoveragePct === null ||
			pairPricedCoveragePct < CHEMISTRY_PRICED_COVERAGE_MIN_PCT ||
			totalCombinedCostUsd <= 0
				? null
				: round4(totalCombinedCostUsd / acceptedSlices);
		const combinedBillableTokensPerAcceptedSlice =
			acceptedSlices === 0 || totalCombinedBillableTokens <= 0
				? null
				: Math.round(totalCombinedBillableTokens / acceptedSlices);

		const costCompleteness: CrewChemistryPairCell['costCompleteness'] =
			pricedPairSlices === 0
				? 'unpriced'
				: slicesWithVerifierCost === pricedPairSlices
					? 'writer_and_verifier'
					: 'writer_only';

		const downstreamDefectCanonicalIds = collectDownstreamDefectsForSlices(
			slices,
			acc.verifierPersonaId
		);
		const rs = evaluateRubberStamp({
			evaluatedSlices: sharedSlices,
			approvedSlices,
			rejectedSlices,
			downstreamDefectIds: downstreamDefectCanonicalIds,
		});

		const sameFamilyEchoChamber =
			sharedSlices >= CHEMISTRY_ECHO_CHAMBER_MIN_SLICES &&
			sameFamilySlices / sharedSlices >= CHEMISTRY_ECHO_CHAMBER_SAME_FAMILY_RATIO &&
			(pairRejectionRatePct ?? 100) < CHEMISTRY_ECHO_CHAMBER_MAX_REJECTION_PCT;

		const sampleTier: CrewChemistryPairCell['sampleTier'] =
			sharedSlices >= CHEMISTRY_ESTABLISHED_MIN_SLICES
				? 'established'
				: sharedSlices >= CHEMISTRY_RANKED_MIN_SLICES
					? 'developing'
					: sharedSlices >= CHEMISTRY_EARLY_SIGNAL_MIN_SLICES
						? 'early_signal'
						: 'insufficient';

		allBuiltCells.push({
			writerPersonaId: acc.writerPersonaId,
			verifierPersonaId: acc.verifierPersonaId,
			sharedSlices,
			approvedSlices,
			acceptedSlices,
			firstPassSlices,
			rejectedSlices,
			meetsEarlySignal: sharedSlices >= CHEMISTRY_EARLY_SIGNAL_MIN_SLICES,
			meetsMinSample: sharedSlices >= CHEMISTRY_RANKED_MIN_SLICES,
			sampleTier,
			provenanceBreakdown: {
				tierBExplicitSlices,
				tierACooccurrenceSlices,
			},
			pairFirstPassRatePct,
			pairFirstPassWilson95CiPct,
			pairRejectionRatePct,
			avgReviewRounds,
			crossFamilySlices,
			crossFamilyDefectCatchRatePct,
			crossFamilyWilson95CiPct,
			crossFamilySampleAdequate: crossFamilySlices >= CHEMISTRY_RANKED_MIN_SLICES,
			sameFamilySlices,
			sameFamilyDefectCatchRatePct,
			unverifiedModelFamilySlices,
			combinedCostPerAcceptedSliceUsd,
			combinedBillableTokensPerAcceptedSlice,
			costCompleteness,
			pairPricedCoveragePct,
			rubberStampStatus: rs.status,
			rubberStampBadge: rs.badge,
			downstreamDefectCanonicalIds,
			sameFamilyEchoChamber,
			receiptRefs,
		});
	}

	// Sort deterministically & enforce backend `<= 496` directed cells cap.
	allBuiltCells.sort(
		(a, b) =>
			b.sharedSlices - a.sharedSlices ||
			a.writerPersonaId.localeCompare(b.writerPersonaId) ||
			a.verifierPersonaId.localeCompare(b.verifierPersonaId)
	);
	const cells = allBuiltCells.slice(0, CHEMISTRY_MAX_CELLS);
	const omittedCellCount = Math.max(0, allBuiltCells.length - cells.length);

	const writers = Array.from(new Set(cells.map((c) => c.writerPersonaId))).sort(
		(a, b) =>
			(participationByPersona.get(b) ?? 0) - (participationByPersona.get(a) ?? 0) ||
			a.localeCompare(b)
	);
	const verifiers = Array.from(new Set(cells.map((c) => c.verifierPersonaId))).sort(
		(a, b) =>
			(participationByPersona.get(b) ?? 0) - (participationByPersona.get(a) ?? 0) ||
			a.localeCompare(b)
	);

	// Build pooled per-verifier rigor summaries.
	const verifierRigor: CrewVerifierRigorSummary[] = [];
	for (const verifierId of verifiers) {
		const vSlices = slicesByVerifier.get(verifierId) ?? [];
		const evaluatedSlices = vSlices.length;
		const approvedSlices = vSlices.filter((s) => s.eventuallyAccepted).length;
		const rejectedSlices = vSlices.filter((s) => s.hadRejection).length;
		const rejectionRatePct =
			evaluatedSlices === 0 ? null : round2((rejectedSlices / evaluatedSlices) * 100);
		const sameFamilySlices = vSlices.filter(
			(s) =>
				s.workerModelFamily !== null &&
				s.checkerModelFamily !== null &&
				s.workerModelFamily === s.checkerModelFamily
		).length;
		const downstreamDefectCanonicalIds = collectDownstreamDefectsForSlices(vSlices, verifierId);
		const rs = evaluateRubberStamp({
			evaluatedSlices,
			approvedSlices,
			rejectedSlices,
			downstreamDefectIds: downstreamDefectCanonicalIds,
		});
		const sameFamilyEchoChamber =
			evaluatedSlices >= CHEMISTRY_ECHO_CHAMBER_MIN_SLICES &&
			sameFamilySlices / evaluatedSlices >= CHEMISTRY_ECHO_CHAMBER_SAME_FAMILY_RATIO &&
			(rejectionRatePct ?? 100) < CHEMISTRY_ECHO_CHAMBER_MAX_REJECTION_PCT;

		verifierRigor.push({
			verifierPersonaId: verifierId,
			evaluatedSlices,
			approvedSlices,
			rejectedSlices,
			rejectionRatePct,
			rubberStampStatus: rs.status,
			rubberStampBadge: rs.badge,
			downstreamDefectCanonicalIds,
			sameFamilyEchoChamber,
		});
	}

	// Best Duo (`n >= 5`, excluding `confirmed_rubber_stamp`)
	const bestDuoCandidates = cells.filter(
		(c) =>
			c.meetsMinSample &&
			c.pairFirstPassRatePct !== null &&
			c.rubberStampStatus !== 'confirmed_rubber_stamp'
	);
	bestDuoCandidates.sort((a, b) => {
		const fpDiff = (b.pairFirstPassRatePct ?? 0) - (a.pairFirstPassRatePct ?? 0);
		if (fpDiff !== 0) return fpDiff;
		const ciDiff =
			(b.pairFirstPassWilson95CiPct?.[0] ?? 0) - (a.pairFirstPassWilson95CiPct?.[0] ?? 0);
		if (ciDiff !== 0) return ciDiff;
		const tokA = a.combinedBillableTokensPerAcceptedSlice ?? Number.POSITIVE_INFINITY;
		const tokB = b.combinedBillableTokensPerAcceptedSlice ?? Number.POSITIVE_INFINITY;
		if (tokA !== tokB) return tokA - tokB;
		if (b.sharedSlices !== a.sharedSlices) return b.sharedSlices - a.sharedSlices;
		return `${a.writerPersonaId}:${a.verifierPersonaId}`.localeCompare(
			`${b.writerPersonaId}:${b.verifierPersonaId}`
		);
	});
	const bestDuoCell = bestDuoCandidates[0] ?? null;
	const bestDuo = bestDuoCell
		? {
				writerPersonaId: bestDuoCell.writerPersonaId,
				verifierPersonaId: bestDuoCell.verifierPersonaId,
				reason: `${bestDuoCell.pairFirstPassRatePct}% 1st-pass across ${bestDuoCell.sharedSlices} verified slices`,
			}
		: null;

	// Highest Friction Pair (`n >= 5`, `pairRejectionRatePct > 0`)
	const frictionCandidates = cells.filter(
		(c) => c.meetsMinSample && (c.pairRejectionRatePct ?? 0) > 0
	);
	frictionCandidates.sort((a, b) => {
		const rejDiff = (b.pairRejectionRatePct ?? 0) - (a.pairRejectionRatePct ?? 0);
		if (rejDiff !== 0) return rejDiff;
		const rndDiff = (b.avgReviewRounds ?? 0) - (a.avgReviewRounds ?? 0);
		if (rndDiff !== 0) return rndDiff;
		if (b.sharedSlices !== a.sharedSlices) return b.sharedSlices - a.sharedSlices;
		return `${a.writerPersonaId}:${a.verifierPersonaId}`.localeCompare(
			`${b.writerPersonaId}:${b.verifierPersonaId}`
		);
	});
	const highestFrictionCell = frictionCandidates[0] ?? null;
	const highestFrictionPair = highestFrictionCell
		? {
				writerPersonaId: highestFrictionCell.writerPersonaId,
				verifierPersonaId: highestFrictionCell.verifierPersonaId,
				reason: `${highestFrictionCell.pairRejectionRatePct}% rejection rate (avg ${highestFrictionCell.avgReviewRounds ?? 1} rounds over ${highestFrictionCell.sharedSlices} slices)`,
			}
		: null;

	const scopeMeta: CrewAnalyticsScopeMeta = {
		workspaceScope,
		workspaceHash: workspaceScope === 'current' ? workspaceHash : null,
		enclaveId,
		enclaveIsolationNotice: buildEnclaveNotice(workspaceScope, enclaveId),
		regulatedRowsWithheldCount,
		poisonedRowsRejectedCount,
		horizon,
		windowMode,
		windowStartMs,
		windowEndMs,
	};

	const rawReport: CrewChemistryReport = {
		scope: scopeMeta,
		maxPersonasCap: CHEMISTRY_MAX_PERSONAS,
		maxCellsCap: CHEMISTRY_MAX_CELLS,
		uiDefaultCap: CHEMISTRY_UI_DEFAULT_CAP,
		writers,
		verifiers,
		omittedPersonaCount,
		omittedCellCount,
		cells,
		verifierRigor,
		bestDuo,
		highestFrictionPair,
		selfChecksExcludedCount,
		unmatchedMultiVerifierMilestones,
		sanitized,
		generatedAtMs: nowMs,
	};

	return redactCrewPayload(rawReport, {
		sanitized,
		workspaceHashSeed: workspaceHash ?? 'fleet',
		nowMs,
	}).data;
}
