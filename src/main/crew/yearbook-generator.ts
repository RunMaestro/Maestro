/**
 * Phase 8A: Electron-Free Executive Impact Review & Crew Yearbook Generator
 * (`src/main/crew/yearbook-generator.ts`).
 *
 * Implements `expansion-board.md` Post #17 & #18 (Section 3, Floor #9 & #12) and
 * `metrics-expansion-spec.md` Section 5:
 * - Horizons: `1w | 1m | 1q | 1y` across `rolling` or `calendar` windows.
 * - Strict QoQ / period-over-period delta gate: emits numeric deltas ONLY when
 *   `scoredSlices >= 5` in BOTH current and previous periods (else `Insufficient Baseline`).
 * - Audited Hall of Fame (4 deterministic, receipt-backed awards):
 *   1. Team MVP (highest `VV / 1M billable tokens`, gated `n >= 5`, `VV > 0`)
 *   2. Most Important Contribution (highest monotonic `CIS`, receipt-linked)
 *   3. Biggest Scope Cut (`RainMaker` / verified `bloat_cut_usd > 0`, non-`go_fast`)
 *   4. Most Brutal Save (`EdgeLord` / verified `vectors_blocked > 0` or cross-family rescue,
 *      strictly excluding `workflow_mode = 'fast'`)
 * - Blooper Award (`INV-CREW-FUN-01`): grounded strictly in DLP-scrubbed retry-waste /
 *   token-outlier telemetry or bounded `crew_banter_history`, isolated inside
 *   `watercoolerAwards` and badged `Watercooler · Non-VV` (NEVER in `hallOfFame` or
 *   Executive Impact Review).
 * - Privacy: Yearbook defaults to `sanitized: true` with deterministic codenames,
 *   enclave compartment wall, DLP scrubbing, and `REDACTION VERIFIED` watermark.
 * - Export formats: Executive Review (`md | json`), Yearbook (`md | svg | json`) with
 *   pure XML-escaped declarative SVG (zero `<script>`, zero `<foreignObject>`, zero external URLs).
 */

import {
	CREW_BUILTIN_PERSONA_CATALOG,
	classifyCrewSampleTier,
	YEARBOOK_BLOOPER_MIN_BASELINE_N,
	YEARBOOK_BLOOPER_MIN_OUTLIER_RATIO,
	YEARBOOK_BLOOPER_MIN_OUTLIER_TOKENS,
	YEARBOOK_BLOOPER_MIN_RETRY_COUNT,
	YEARBOOK_BLOOPER_MIN_WASTE_TOKENS,
	YEARBOOK_DLP_REDACTOR_VERSION,
	YEARBOOK_MAX_BLOOPER_ROAST_CHARS,
	YEARBOOK_PRICED_COVERAGE_MIN_PCT,
	YEARBOOK_QOQ_MIN_SCORED_SLICES,
	YEARBOOK_REDACTION_WATERMARK,
	YEARBOOK_WATERCOOLER_BADGE,
} from '../../shared/crew/constants';
import type {
	CrewAnalyticsScopeMeta,
	CrewExecutiveReview,
	CrewExecutiveReviewFormat,
	CrewExecutiveReviewPersonaRow,
	CrewPeriodDelta,
	CrewQuadrantArchetype,
	CrewWindowMode,
	CrewWorkspaceScope,
	CrewYearbookAuditedAward,
	CrewYearbookBlooperAward,
	CrewYearbookCard,
	CrewYearbookFormat,
	CrewYearbookHorizon,
} from '../../shared/crew/types';
import { percentilesFromSorted } from '../../shared/percentiles';
import {
	computeChemistryMatrix,
	computeEfficiencyQuadrant,
	isCompartmentAllowed,
	isPoisonedMetric,
	isPoisonedTimestamp,
	normalizeModelFamily,
	resolveAnalyticsWindow,
	type AnalyticsWorkspaceInput,
} from './analytics-engine';
import type { CrewBanterHistoryRow, CrewLocalPersonaRunRow } from './crew-cache-db';
import { normalizePersonaToken } from './diff-attribution';
import { getSanitizedProjectCodename, redactCrewPayload, redactCrewText } from './dlp-redactor';
import type {
	CrewLedgerEffortRow,
	CrewLedgerPersonaStatRow,
	CrewLedgerRunRow,
	CrewLedgerSnapshot,
	CrewLedgerTeamRow,
} from './ingestors/crew-ledger-reader';
import type { TierCStatsSnapshot } from './ingestors/maestro-session-tap';
import { sanitizeUntrustedText } from './path-safety';
import {
	compareScoredCandidates,
	computeTrailing90dYieldBaselines,
	scoreContributionCandidate,
} from './spotlight-engine';
import {
	computeEffectiveVerifiedValue,
	unifyCrewTelemetry,
	type UnifiedContributionCandidate,
	type UnifyCrewTelemetryOutput,
} from './unifier';

// ---------------------------------------------------------------------------
// Input Types
// ---------------------------------------------------------------------------

export interface GenerateYearbookBaseInput {
	horizon?: CrewYearbookHorizon;
	windowMode?: CrewWindowMode;
	workspaceHash?: string | null;
	workspaceScope?: CrewWorkspaceScope;
	allWorkspaces?: boolean;
	enclaveId?: string | null;
	allowEnclaveSanitized?: boolean;
	nowMs?: number;
	ledger?: CrewLedgerSnapshot | null;
	workspaces?: readonly AnalyticsWorkspaceInput[];
	maestroStats?: TierCStatsSnapshot | null;
	localRuns?: readonly CrewLocalPersonaRunRow[];
	banterHistory?: readonly CrewBanterHistoryRow[];
}

export interface GenerateExecutiveReviewInput extends GenerateYearbookBaseInput {
	format?: CrewExecutiveReviewFormat;
	/** Executive Review defaults to `sanitized: false` unless explicitly requested. */
	sanitized?: boolean;
}

export interface GenerateYearbookCardInput extends GenerateYearbookBaseInput {
	format?: CrewYearbookFormat;
	/** Yearbook defaults to `sanitized: true` (Floor #9 / Privacy invariant). */
	sanitized?: boolean;
	/** Include the strictly isolated `Watercooler · Non-VV` Blooper section (default `true`). */
	includeBlooper?: boolean;
	themePolarity?: 'dark' | 'light';
}

// ---------------------------------------------------------------------------
// Constants & Formatting Helpers
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const WILSON_Z_95 = 1.959963984540054;
const PERSONA_DISPLAY_MAP = new Map(
	CREW_BUILTIN_PERSONA_CATALOG.map((p) => [p.id, { displayName: p.displayName, squad: p.squad }])
);
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\([^)]*\)|!\[[^\]]*\]\[[^\]]*\]|<img\b[^>]*>/gi;

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

function round4(n: number): number {
	return Math.round(n * 10_000) / 10_000;
}

function personaDisplayName(personaId: string): string {
	return PERSONA_DISPLAY_MAP.get(personaId)?.displayName ?? personaId;
}

function personaSquad(personaId: string): string {
	return PERSONA_DISPLAY_MAP.get(personaId)?.squad ?? 'specialist';
}

function wilson95Pct(successes: number, total: number): [number, number] | null {
	if (total <= 0) return null;
	const p = successes / total;
	const z2 = WILSON_Z_95 * WILSON_Z_95;
	const denom = 1 + z2 / total;
	const center = (p + z2 / (2 * total)) / denom;
	const margin = (WILSON_Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
	return [
		round2(Math.max(0, Math.min(100, (center - margin) * 100))),
		round2(Math.max(0, Math.min(100, (center + margin) * 100))),
	];
}

export function escapeXml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function cleanPlainLine(raw: string, maxChars = 200): string {
	const noImg = raw.replace(MARKDOWN_IMAGE_RE, '[image removed]');
	const clean = sanitizeUntrustedText(noImg, { preserveNewlines: false, maxChars });
	return redactCrewText(clean, { preserveNewlines: false }).text.trim();
}

function formatHorizonLabel(
	horizon: CrewYearbookHorizon,
	windowMode: CrewWindowMode,
	windowEndMs: number
): string {
	if (windowMode === 'calendar') {
		const dt = new Date(windowEndMs);
		const year = dt.getFullYear();
		if (horizon === '1y') return `CY ${year}`;
		if (horizon === '1q') {
			const q = Math.floor(dt.getMonth() / 3) + 1;
			return `Q${q} ${year}`;
		}
		if (horizon === '1m') {
			return `${year}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
		}
		return `Week of ${year}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
	}
	switch (horizon) {
		case '1w':
			return 'Last 7 Days (1W)';
		case '1m':
			return 'Last 30 Days (1M)';
		case '1q':
			return 'Last 90 Days (1Q)';
		case '1y':
			return 'Last 365 Days (1Y)';
	}
}

function resolvePreviousPeriodBounds(
	horizon: CrewYearbookHorizon,
	windowMode: CrewWindowMode,
	currStartMs: number,
	currEndMs: number
): { prevStartMs: number; prevEndMs: number } {
	if (windowMode === 'calendar') {
		const startDate = new Date(currStartMs);
		if (horizon === '1y') {
			const prevStart = new Date(startDate.getFullYear() - 1, 0, 1, 0, 0, 0, 0).getTime();
			return { prevStartMs: prevStart, prevEndMs: currStartMs - 1 };
		}
		if (horizon === '1q') {
			const prevStart = new Date(
				startDate.getFullYear(),
				startDate.getMonth() - 3,
				1,
				0,
				0,
				0,
				0
			).getTime();
			return { prevStartMs: prevStart, prevEndMs: currStartMs - 1 };
		}
		if (horizon === '1m') {
			const prevStart = new Date(
				startDate.getFullYear(),
				startDate.getMonth() - 1,
				1,
				0,
				0,
				0,
				0
			).getTime();
			return { prevStartMs: prevStart, prevEndMs: currStartMs - 1 };
		}
		return { prevStartMs: currStartMs - 7 * DAY_MS, prevEndMs: currStartMs - 1 };
	}

	const span = Math.max(DAY_MS, currEndMs - currStartMs);
	return {
		prevStartMs: currStartMs - span,
		prevEndMs: currStartMs - 1,
	};
}

// ---------------------------------------------------------------------------
// Scoped Ledger Filtering & Period Summary
// ---------------------------------------------------------------------------

interface ScopedLedgerContext {
	effortsById: Map<string, CrewLedgerEffortRow>;
	runsById: Map<string, CrewLedgerRunRow>;
	statsInWindow: CrewLedgerPersonaStatRow[];
	allAllowedStats: CrewLedgerPersonaStatRow[];
	regulatedWithheldCount: number;
	poisonedRejectedCount: number;
	enclavePostureLabel: string | null;
	withheldWorkspaceHashes: Set<string>;
	enclavePermittedWorkspaceHashes: Set<string>;
}

function filterLedgerForScope(
	input: GenerateYearbookBaseInput,
	workspaceScope: CrewWorkspaceScope,
	workspaceHash: string | null,
	enclaveId: string | null,
	windowStartMs: number,
	windowEndMs: number,
	nowMs: number
): ScopedLedgerContext {
	const effortsById = new Map<string, CrewLedgerEffortRow>();
	const runsById = new Map<string, CrewLedgerRunRow>();
	const statsInWindow: CrewLedgerPersonaStatRow[] = [];
	const allAllowedStats: CrewLedgerPersonaStatRow[] = [];
	const withheldWorkspaceHashes = new Set<string>();
	const enclavePermittedWorkspaceHashes = new Set<string>();
	let regulatedWithheldCount = input.ledger?.regulatedEffortsWithheldCount ?? 0;
	let poisonedRejectedCount = 0;
	let enclavePostureLabel: string | null = null;

	for (const h of input.ledger?.withheldRegulatedWorkspaceHashes ?? []) {
		if (typeof h === 'string' && h.trim().length > 0) {
			withheldWorkspaceHashes.add(h.trim());
		}
	}

	if (!input.ledger || input.ledger.ledgerStatus !== 'connected') {
		return {
			effortsById,
			runsById,
			statsInWindow,
			allAllowedStats,
			regulatedWithheldCount,
			poisonedRejectedCount,
			enclavePostureLabel,
			withheldWorkspaceHashes,
			enclavePermittedWorkspaceHashes,
		};
	}

	const teamsById = new Map<string, CrewLedgerTeamRow>();
	for (const t of input.ledger.teams) {
		teamsById.set(t.teamId, t);
	}

	for (const effort of input.ledger.efforts) {
		const team = effort.teamId ? teamsById.get(effort.teamId) : undefined;
		const effectiveEnclave = effort.enclaveId ?? team?.enclaveId ?? null;
		const effectivePosture = team?.compliancePosture ?? null;
		const effortWsHash = effort.workspaceHash?.trim() ?? '';
		if (
			!isCompartmentAllowed(
				{ enclaveId: effectiveEnclave, compliancePosture: effectivePosture },
				enclaveId
			)
		) {
			regulatedWithheldCount += 1;
			if (effortWsHash) {
				withheldWorkspaceHashes.add(effortWsHash);
			}
			continue;
		}
		if (enclaveId !== null && effortWsHash) {
			enclavePermittedWorkspaceHashes.add(effortWsHash);
		}
		// Fail closed when Current Workspace scope has no workspaceHash.
		if (workspaceScope === 'current') {
			if (!workspaceHash || effortWsHash !== workspaceHash) {
				continue;
			}
		}
		if (enclaveId && effectivePosture && !enclavePostureLabel) {
			enclavePostureLabel = effectivePosture;
		}
		effortsById.set(effort.effortId, effort);
	}

	for (const run of input.ledger.runs) {
		if (!effortsById.has(run.effortId)) continue;
		if (isPoisonedTimestamp(run.startedAtMs, nowMs)) {
			poisonedRejectedCount += 1;
			continue;
		}
		runsById.set(run.runId, run);
	}

	const seenStatIds = new Set<number>();
	const seenIdemKeys = new Set<string>();

	for (const stat of input.ledger.personaRunStats) {
		if (!effortsById.has(stat.effortId)) continue;
		if (
			isPoisonedTimestamp(stat.createdAtMs, nowMs) ||
			isPoisonedMetric(stat.tokensInput) ||
			isPoisonedMetric(stat.tokensOutput) ||
			isPoisonedMetric(stat.tokensCacheRead) ||
			isPoisonedMetric(stat.tokensCacheWrite) ||
			(stat.costUsd !== null && isPoisonedMetric(stat.costUsd)) ||
			(stat.cacheSavingsUsd !== null && isPoisonedMetric(stat.cacheSavingsUsd)) ||
			isPoisonedMetric(stat.effectiveVerifiedValueVv) ||
			isPoisonedMetric(stat.rawVerifiedValueVv) ||
			isPoisonedMetric(stat.bloatCutUsd) ||
			isPoisonedMetric(stat.vectorsBlocked)
		) {
			poisonedRejectedCount += 1;
			continue;
		}
		if (seenStatIds.has(stat.statId)) continue;
		if (stat.idempotencyKey && seenIdemKeys.has(stat.idempotencyKey)) continue;
		seenStatIds.add(stat.statId);
		if (stat.idempotencyKey) seenIdemKeys.add(stat.idempotencyKey);

		allAllowedStats.push(stat);
		if (stat.createdAtMs >= windowStartMs && stat.createdAtMs <= windowEndMs) {
			statsInWindow.push(stat);
		}
	}

	return {
		effortsById,
		runsById,
		statsInWindow,
		allAllowedStats,
		regulatedWithheldCount,
		poisonedRejectedCount,
		enclavePostureLabel,
		withheldWorkspaceHashes,
		enclavePermittedWorkspaceHashes,
	};
}

function filterWorkspacesForScope(
	workspaces: readonly AnalyticsWorkspaceInput[] | undefined,
	workspaceScope: CrewWorkspaceScope,
	workspaceHash: string | null,
	enclaveId: string | null,
	scopedLedger: ScopedLedgerContext
): AnalyticsWorkspaceInput[] {
	if (!workspaces || workspaces.length === 0) return [];
	if (workspaceScope === 'current' && !workspaceHash) {
		return [];
	}
	return workspaces.filter((ws) => {
		if (workspaceScope === 'current' && ws.workspaceHash !== workspaceHash) {
			return false;
		}
		if (scopedLedger.withheldWorkspaceHashes.has(ws.workspaceHash)) {
			return false;
		}
		const wsEnclave = ws.enclaveId?.trim() || null;
		if (enclaveId === null) {
			return isCompartmentAllowed(
				{ enclaveId: wsEnclave, compliancePosture: ws.compliancePosture ?? null },
				null
			);
		}
		if (wsEnclave !== null && wsEnclave !== enclaveId) {
			return false;
		}
		return (
			wsEnclave === enclaveId || scopedLedger.enclavePermittedWorkspaceHashes.has(ws.workspaceHash)
		);
	});
}

interface PeriodAggregateMetrics {
	scoredSlices: number;
	verifiedSlices: number;
	verifiedEfforts: number;
	totalAuditedVv: number;
	crossTeamVvGiven: number;
	crossTeamVvReceived: number;
	firstPassCount: number;
	evaluatedSlices: number;
	firstPassGateRatePct: number | null;
	firstPassWilson95CiPct: [number, number] | null;
	totalCostUsd: number | null;
	vvPerDollar: number | null;
	yieldVvPer1mBillableTokens: number | null;
	costPerVerifiedSliceUsd: number | null;
	cacheSavingsUsd: number;
	retryTokenWastePct: number | null;
	pricedTurnCoveragePct: number | null;
	totalBillableTokens: number;
	openCriticalRisks: number;
	unified: UnifyCrewTelemetryOutput;
}

function aggregatePeriod(
	input: GenerateYearbookBaseInput,
	workspaceScope: CrewWorkspaceScope,
	workspaceHash: string | null,
	enclaveId: string | null,
	windowStartMs: number,
	windowEndMs: number,
	nowMs: number
): { aggregate: PeriodAggregateMetrics; scopedLedger: ScopedLedgerContext } {
	const scopedLedger = filterLedgerForScope(
		input,
		workspaceScope,
		workspaceHash,
		enclaveId,
		windowStartMs,
		windowEndMs,
		nowMs
	);

	const unified = unifyCrewTelemetry({
		ledger: input.ledger,
		workspaces: input.workspaces,
		maestroStats: input.maestroStats,
		localRuns: input.localRuns,
		workspaceHash,
		workspaceScope,
		allWorkspaces: workspaceScope === 'all',
		enclaveId,
		sinceMs: windowStartMs,
		untilMs: windowEndMs,
		nowMs,
	});

	// Count distinct non-go_fast scored slices & verified efforts directly from scoped Tier A stats.
	const scoredSliceKeys = new Set<string>();
	const evaluatedSliceKeys = new Set<string>();
	const firstPassSliceKeys = new Set<string>();
	const retrySliceKeys = new Set<string>();
	const verifiedEffortIds = new Set<string>();

	let totalBillableTokens = 0;
	let retryWasteBillableTokens = 0;
	let pricedTurns = 0;
	let totalNonZeroTokenTurns = 0;
	let totalCostUsdSum = 0;
	let hasAnyPrice = false;
	let cacheSavingsUsd = 0;

	const statEffVv = (stat: CrewLedgerPersonaStatRow, run?: CrewLedgerRunRow): number =>
		computeEffectiveVerifiedValue({
			valueScore: stat.effectiveVerifiedValueVv || stat.rawVerifiedValueVv,
			gatePassed: stat.gatePassed,
			acceptedBy: stat.acceptedBy,
			isRetryChurn: stat.isRetryChurn,
			workflowMode:
				stat.workflowMode === 'fast' || run?.workflowMode === 'fast' ? 'fast' : 'standard',
		});

	for (const stat of scopedLedger.statsInWindow) {
		const run = stat.runId ? scopedLedger.runsById.get(stat.runId) : undefined;
		const isFast = stat.workflowMode === 'fast' || run?.workflowMode === 'fast';
		const billable = stat.tokensInput + stat.tokensOutput + stat.tokensCacheWrite;
		totalBillableTokens += billable;

		if (billable > 0) {
			totalNonZeroTokenTurns += 1;
			if (stat.costUsd !== null) {
				pricedTurns += 1;
				totalCostUsdSum += stat.costUsd;
				hasAnyPrice = true;
			}
		}
		if (stat.cacheSavingsUsd !== null && stat.cacheSavingsUsd > 0) {
			cacheSavingsUsd += stat.cacheSavingsUsd;
		}
		if (stat.isRetryChurn || !stat.gatePassed) {
			retryWasteBillableTokens += billable;
		}

		if (isFast) continue;

		const sliceKey = `${stat.effortId}:${stat.sliceId ?? run?.sliceId ?? `stat-${stat.statId}`}`;
		evaluatedSliceKeys.add(sliceKey);
		if (stat.isRetryChurn || !stat.gatePassed) {
			retrySliceKeys.add(sliceKey);
		}
		const effVv = statEffVv(stat, run);
		if (stat.gatePassed && !stat.isRetryChurn) {
			verifiedEffortIds.add(stat.effortId);
			if (effVv > 0 || stat.acceptedBy !== null) {
				scoredSliceKeys.add(sliceKey);
			}
		}
	}

	for (const sliceKey of evaluatedSliceKeys) {
		if (!retrySliceKeys.has(sliceKey) && scoredSliceKeys.has(sliceKey)) {
			firstPassSliceKeys.add(sliceKey);
		}
	}

	let totalAuditedVv = 0;
	let verifiedSlicesFromUnifier = 0;
	let openCriticalRisks = 0;
	let unifierBillableTokens = 0;
	// Decide whether to fall back to reconciled per-persona costs BEFORE iterating so every
	// qualifying persona's cost is summed rather than stopping after the first persona.
	const useReconciledCostFallback = !hasAnyPrice;

	for (const persona of Object.values(unified.byPersona)) {
		totalAuditedVv += persona.auditedMetrics.totalAuditedVv;
		verifiedSlicesFromUnifier += persona.auditedMetrics.verifiedRunsCount;
		openCriticalRisks = Math.max(openCriticalRisks, persona.auditedMetrics.openCriticalRisks);
		unifierBillableTokens +=
			persona.auditedMetrics.tokensInput +
			persona.auditedMetrics.tokensOutput +
			persona.auditedMetrics.tokensCacheWrite;
		if (useReconciledCostFallback && persona.auditedMetrics.totalCostUsd !== null) {
			totalCostUsdSum += persona.auditedMetrics.totalCostUsd;
			hasAnyPrice = true;
		}
	}

	if (totalBillableTokens === 0 && unifierBillableTokens > 0) {
		totalBillableTokens = unifierBillableTokens;
	}

	const scoredSlices = scoredSliceKeys.size;
	const evaluatedSlices = evaluatedSliceKeys.size;
	const verifiedSlices = Math.max(scoredSlices, verifiedSlicesFromUnifier);
	const firstPassCount = firstPassSliceKeys.size;
	const firstPassGateRatePct =
		evaluatedSlices > 0 ? round2((firstPassCount / evaluatedSlices) * 100) : null;
	const firstPassWilson95CiPct = wilson95Pct(firstPassCount, evaluatedSlices);
	const pricedTurnCoveragePct =
		totalNonZeroTokenTurns > 0 ? round2((pricedTurns / totalNonZeroTokenTurns) * 100) : null;
	const totalCostUsd = hasAnyPrice ? round4(totalCostUsdSum) : null;
	const vvPerDollar =
		totalCostUsd !== null &&
		totalCostUsd > 0 &&
		(pricedTurnCoveragePct === null || pricedTurnCoveragePct >= YEARBOOK_PRICED_COVERAGE_MIN_PCT)
			? round4(totalAuditedVv / totalCostUsd)
			: null;
	const yieldVvPer1mBillableTokens =
		totalBillableTokens > 0 ? round2((totalAuditedVv / totalBillableTokens) * 1_000_000) : null;
	const costPerVerifiedSliceUsd =
		totalCostUsd !== null && verifiedSlices > 0 ? round4(totalCostUsd / verifiedSlices) : null;
	const retryTokenWastePct =
		totalBillableTokens > 0 ? round2((retryWasteBillableTokens / totalBillableTokens) * 100) : null;

	return {
		scopedLedger,
		aggregate: {
			scoredSlices,
			verifiedSlices,
			verifiedEfforts: verifiedEffortIds.size,
			totalAuditedVv: round2(totalAuditedVv),
			crossTeamVvGiven: round2(unified.reconciliation.crossTeamVvGiven),
			crossTeamVvReceived: round2(unified.reconciliation.crossTeamVvReceived),
			firstPassCount,
			evaluatedSlices,
			firstPassGateRatePct,
			firstPassWilson95CiPct,
			totalCostUsd,
			vvPerDollar,
			yieldVvPer1mBillableTokens,
			costPerVerifiedSliceUsd,
			cacheSavingsUsd: round2(cacheSavingsUsd),
			retryTokenWastePct,
			pricedTurnCoveragePct,
			totalBillableTokens,
			openCriticalRisks,
			unified,
		},
	};
}

function buildPeriodDelta(options: {
	metricKey: string;
	label: string;
	currentValue: number | null;
	previousValue: number | null;
	currentSampleN: number;
	previousSampleN: number;
	costDependent?: boolean;
	currentPricedCoveragePct?: number | null;
	previousPricedCoveragePct?: number | null;
}): CrewPeriodDelta {
	const {
		metricKey,
		label,
		currentValue,
		previousValue,
		currentSampleN,
		previousSampleN,
		costDependent = false,
		currentPricedCoveragePct = null,
		previousPricedCoveragePct = null,
	} = options;

	// Hard Gate (metrics-expansion-spec.md Section 5.1): scoredSlices >= 5 in BOTH periods.
	if (
		currentSampleN < YEARBOOK_QOQ_MIN_SCORED_SLICES ||
		previousSampleN < YEARBOOK_QOQ_MIN_SCORED_SLICES
	) {
		return {
			metricKey,
			label,
			currentValue,
			previousValue,
			deltaStatus: 'insufficient_baseline',
			deltaAbs: null,
			deltaPct: null,
			currentSampleN,
			previousSampleN,
			displayText: `Insufficient Baseline (prev n=${previousSampleN}, curr n=${currentSampleN}; requires n >= ${YEARBOOK_QOQ_MIN_SCORED_SLICES} in both periods)`,
		};
	}

	if (
		costDependent &&
		(currentValue === null ||
			previousValue === null ||
			currentPricedCoveragePct === null ||
			previousPricedCoveragePct === null ||
			currentPricedCoveragePct < YEARBOOK_PRICED_COVERAGE_MIN_PCT ||
			previousPricedCoveragePct < YEARBOOK_PRICED_COVERAGE_MIN_PCT)
	) {
		return {
			metricKey,
			label,
			currentValue,
			previousValue,
			deltaStatus: 'unpriced_period',
			deltaAbs: null,
			deltaPct: null,
			currentSampleN,
			previousSampleN,
			displayText: 'Unpriced Period (requires >= 80% priced coverage in both periods)',
		};
	}

	if (currentValue === null || previousValue === null) {
		return {
			metricKey,
			label,
			currentValue,
			previousValue,
			deltaStatus: 'insufficient_baseline',
			deltaAbs: null,
			deltaPct: null,
			currentSampleN,
			previousSampleN,
			displayText: `Insufficient Baseline (prev n=${previousSampleN}, curr n=${currentSampleN}; requires n >= ${YEARBOOK_QOQ_MIN_SCORED_SLICES} in both periods)`,
		};
	}

	const deltaAbs = round4(currentValue - previousValue);
	if (previousValue === 0) {
		return {
			metricKey,
			label,
			currentValue,
			previousValue,
			deltaStatus: 'zero_denominator',
			deltaAbs,
			deltaPct: null,
			currentSampleN,
			previousSampleN,
			displayText: `${deltaAbs >= 0 ? '+' : ''}${round2(deltaAbs)} (prev=0)`,
		};
	}

	const deltaPct = round2(((currentValue - previousValue) / Math.abs(previousValue)) * 100);
	const sign = deltaPct >= 0 ? '+' : '';
	return {
		metricKey,
		label,
		currentValue,
		previousValue,
		deltaStatus: 'available',
		deltaAbs,
		deltaPct,
		currentSampleN,
		previousSampleN,
		displayText: `${sign}${deltaPct}% (${deltaAbs >= 0 ? '+' : ''}${round2(deltaAbs)})`,
	};
}

function computeAllPeriodDeltas(
	curr: PeriodAggregateMetrics,
	prev: PeriodAggregateMetrics
): CrewPeriodDelta[] {
	return [
		buildPeriodDelta({
			metricKey: 'totalAuditedVv',
			label: 'Audited VV',
			currentValue: curr.totalAuditedVv,
			previousValue: prev.totalAuditedVv,
			currentSampleN: curr.scoredSlices,
			previousSampleN: prev.scoredSlices,
		}),
		buildPeriodDelta({
			metricKey: 'firstPassGateRatePct',
			label: 'First-Pass Gate Rate (%)',
			currentValue: curr.firstPassGateRatePct,
			previousValue: prev.firstPassGateRatePct,
			currentSampleN: curr.scoredSlices,
			previousSampleN: prev.scoredSlices,
		}),
		buildPeriodDelta({
			metricKey: 'yieldVvPer1mBillableTokens',
			label: 'Yield (VV / 1M Billable Tokens)',
			currentValue: curr.yieldVvPer1mBillableTokens,
			previousValue: prev.yieldVvPer1mBillableTokens,
			currentSampleN: curr.scoredSlices,
			previousSampleN: prev.scoredSlices,
		}),
		buildPeriodDelta({
			metricKey: 'vvPerDollar',
			label: 'Cost Efficiency (VV / $)',
			currentValue: curr.vvPerDollar,
			previousValue: prev.vvPerDollar,
			currentSampleN: curr.scoredSlices,
			previousSampleN: prev.scoredSlices,
			costDependent: true,
			currentPricedCoveragePct: curr.pricedTurnCoveragePct,
			previousPricedCoveragePct: prev.pricedTurnCoveragePct,
		}),
	];
}

// ---------------------------------------------------------------------------
// Audited Hall of Fame & Watercooler Blooper Evaluators
// ---------------------------------------------------------------------------

function buildPersonaScorecard(
	curr: PeriodAggregateMetrics,
	scopedLedger: ScopedLedgerContext
): CrewExecutiveReviewPersonaRow[] {
	const scoredByPersona = new Map<string, Set<string>>();
	const evalByPersona = new Map<string, Set<string>>();
	const firstPassByPersona = new Map<string, Set<string>>();
	const retryByPersona = new Map<string, Set<string>>();
	const billableByPersona = new Map<string, number>();
	const costByPersona = new Map<string, { sum: number; hasPrice: boolean }>();

	for (const stat of scopedLedger.statsInWindow) {
		const run = stat.runId ? scopedLedger.runsById.get(stat.runId) : undefined;
		const isFast = stat.workflowMode === 'fast' || run?.workflowMode === 'fast';
		if (isFast) continue;
		const p = normalizePersonaToken(stat.personaId) ?? stat.personaId;
		const sliceKey = `${stat.effortId}:${stat.sliceId ?? run?.sliceId ?? `stat-${stat.statId}`}`;
		const billable = stat.tokensInput + stat.tokensOutput + stat.tokensCacheWrite;

		const evalSet = evalByPersona.get(p) ?? new Set<string>();
		evalSet.add(sliceKey);
		evalByPersona.set(p, evalSet);

		if (stat.isRetryChurn || !stat.gatePassed) {
			const retrySet = retryByPersona.get(p) ?? new Set<string>();
			retrySet.add(sliceKey);
			retryByPersona.set(p, retrySet);
		}

		const effVv = computeEffectiveVerifiedValue({
			valueScore: stat.effectiveVerifiedValueVv || stat.rawVerifiedValueVv,
			gatePassed: stat.gatePassed,
			acceptedBy: stat.acceptedBy,
			isRetryChurn: stat.isRetryChurn,
			workflowMode: 'standard',
		});
		if (stat.gatePassed && !stat.isRetryChurn && (effVv > 0 || stat.acceptedBy !== null)) {
			const scoredSet = scoredByPersona.get(p) ?? new Set<string>();
			scoredSet.add(sliceKey);
			scoredByPersona.set(p, scoredSet);
		}

		billableByPersona.set(p, (billableByPersona.get(p) ?? 0) + billable);
		if (stat.costUsd !== null) {
			const prevCost = costByPersona.get(p) ?? { sum: 0, hasPrice: false };
			costByPersona.set(p, { sum: prevCost.sum + stat.costUsd, hasPrice: true });
		}
	}

	for (const [p, evalSet] of evalByPersona.entries()) {
		const retrySet = retryByPersona.get(p) ?? new Set<string>();
		const scoredSet = scoredByPersona.get(p) ?? new Set<string>();
		const fpSet = new Set<string>();
		for (const k of evalSet) {
			if (!retrySet.has(k) && scoredSet.has(k)) fpSet.add(k);
		}
		firstPassByPersona.set(p, fpSet);
	}

	const rows: CrewExecutiveReviewPersonaRow[] = [];
	for (const [personaId, unifiedPersona] of Object.entries(curr.unified.byPersona)) {
		const m = unifiedPersona.auditedMetrics;
		const evalN = Math.max(evalByPersona.get(personaId)?.size ?? 0, m.verifiedRunsCount);
		const scoredN = scoredByPersona.get(personaId)?.size ?? m.verifiedRunsCount;
		const fpN = firstPassByPersona.get(personaId)?.size ?? 0;
		const billable =
			billableByPersona.get(personaId) ?? m.tokensInput + m.tokensOutput + m.tokensCacheWrite;
		const costRec = costByPersona.get(personaId);
		const totalCostUsd =
			costRec?.hasPrice === true
				? round4(costRec.sum)
				: m.totalCostUsd !== null
					? round4(m.totalCostUsd)
					: null;
		const yieldPer1m = billable > 0 ? round2((m.totalAuditedVv / billable) * 1_000_000) : null;
		const vvPerDollar =
			totalCostUsd !== null && totalCostUsd > 0 ? round4(m.totalAuditedVv / totalCostUsd) : null;
		const fpRate =
			evalByPersona.has(personaId) && (evalByPersona.get(personaId)?.size ?? 0) > 0
				? round2((fpN / (evalByPersona.get(personaId)?.size ?? 1)) * 100)
				: m.firstPassGateRatePct;
		const fpCi: [number, number] | null =
			evalByPersona.has(personaId) && (evalByPersona.get(personaId)?.size ?? 0) > 0
				? wilson95Pct(fpN, evalByPersona.get(personaId)?.size ?? 0)
				: m.wilson95Ci
					? [round2(m.wilson95Ci[0] * 100), round2(m.wilson95Ci[1] * 100)]
					: null;

		rows.push({
			personaId,
			displayName: personaDisplayName(personaId),
			squad: personaSquad(personaId),
			nEvaluated: evalN,
			scoredSlices: scoredN,
			sampleTier: classifyCrewSampleTier(evalN),
			totalAuditedVv: round2(m.totalAuditedVv),
			firstPassGateRatePct: fpRate,
			firstPassWilson95CiPct: fpCi,
			vvPerDollar,
			yieldVvPer1mBillableTokens: yieldPer1m,
			totalCostUsd,
			billableTokens: billable,
		});
	}

	rows.sort(
		(a, b) =>
			b.totalAuditedVv - a.totalAuditedVv ||
			(b.yieldVvPer1mBillableTokens ?? -1) - (a.yieldVvPer1mBillableTokens ?? -1) ||
			a.personaId.localeCompare(b.personaId)
	);
	return rows;
}

function evaluateHallOfFame(options: {
	scorecard: readonly CrewExecutiveReviewPersonaRow[];
	curr: PeriodAggregateMetrics;
	scopedLedger: ScopedLedgerContext;
	workspaces: readonly AnalyticsWorkspaceInput[];
	windowStartMs: number;
	windowEndMs: number;
	sanitized: boolean;
	nowMs: number;
}): {
	hallOfFame: CrewYearbookAuditedAward[];
	topContributions: CrewExecutiveReview['topContributions'];
} {
	const {
		scorecard,
		curr,
		scopedLedger,
		workspaces,
		windowStartMs,
		windowEndMs,
		sanitized,
		nowMs,
	} = options;

	// Collect all verified non-go_fast candidates and score via Spotlight CIS.
	const allCandidates: UnifiedContributionCandidate[] = [];
	for (const persona of Object.values(curr.unified.byPersona)) {
		for (const c of persona.candidates) {
			if (c.timestampMs >= windowStartMs && c.timestampMs <= windowEndMs) {
				allCandidates.push(c);
			}
		}
	}
	const baselines = computeTrailing90dYieldBaselines(allCandidates, nowMs);
	const maxEffectiveVvInWindow = allCandidates.reduce(
		(max, c) => (c.effectiveVv > max ? c.effectiveVv : max),
		0
	);
	const scoredCandidates = allCandidates
		.map((c) => scoreContributionCandidate(c, maxEffectiveVvInWindow, baselines))
		.sort((a, b) => compareScoredCandidates(a, b).cmp);

	const topContributions: CrewExecutiveReview['topContributions'] = scoredCandidates
		.slice(0, 5)
		.map((sc, idx) => ({
			personaId: sc.candidate.personaId,
			displayName: personaDisplayName(sc.candidate.personaId),
			title: sanitized ? `Effort #${idx + 1}` : cleanPlainLine(sc.candidate.effortTitle, 120),
			projectName: sanitized
				? getSanitizedProjectCodename(sc.candidate.workspaceHash)
				: cleanPlainLine(sc.candidate.workspaceLabel, 80),
			vvDelivered: round2(sc.candidate.effectiveVv),
			cisScore: round2(sc.cisRounded),
			receiptIds: [sanitized ? `receipt-top-${idx + 1}` : sc.candidate.candidateId],
		}));

	// 1. Team MVP (highest VV / 1M billable tokens; eligibility: nEvaluated >= 5 & totalAuditedVv > 0).
	const mvpEligible = scorecard.filter(
		(p) =>
			p.nEvaluated >= YEARBOOK_QOQ_MIN_SCORED_SLICES &&
			p.totalAuditedVv > 0 &&
			(p.yieldVvPer1mBillableTokens ?? 0) > 0
	);
	let teamMvpAward: CrewYearbookAuditedAward;
	if (mvpEligible.length === 0) {
		teamMvpAward = {
			awardId: 'hall_of_fame_team_mvp',
			awardTitle: 'Team MVP',
			status: 'no_qualifying_candidate',
			personaId: null,
			displayName: null,
			metricSummary: `No qualifying candidate (requires n >= ${YEARBOOK_QOQ_MIN_SCORED_SLICES} verified slices and VV > 0)`,
			score: null,
			proofCanonicalIds: [],
			proof: null,
		};
	} else {
		const sortedMvp = [...mvpEligible].sort(
			(a, b) =>
				(b.yieldVvPer1mBillableTokens ?? 0) - (a.yieldVvPer1mBillableTokens ?? 0) ||
				b.totalAuditedVv - a.totalAuditedVv ||
				(b.firstPassGateRatePct ?? 0) - (a.firstPassGateRatePct ?? 0) ||
				a.billableTokens - b.billableTokens ||
				a.personaId.localeCompare(b.personaId)
		);
		const winner = sortedMvp[0];
		const winnerReceipts = scoredCandidates
			.filter((sc) => sc.candidate.personaId === winner.personaId)
			.slice(0, 3)
			.map((sc, i) => (sanitized ? `receipt-mvp-${i + 1}` : sc.candidate.candidateId));
		teamMvpAward = {
			awardId: 'hall_of_fame_team_mvp',
			awardTitle: 'Team MVP',
			status: 'awarded',
			personaId: winner.personaId,
			displayName: winner.displayName,
			metricSummary: `${winner.yieldVvPer1mBillableTokens} VV / 1M billable tok (${winner.totalAuditedVv} Audited VV, n=${winner.nEvaluated})`,
			score: winner.yieldVvPer1mBillableTokens,
			proofCanonicalIds: winnerReceipts,
			proof: {
				yieldVvPer1mBillableTokens: winner.yieldVvPer1mBillableTokens,
				vvPerDollar: winner.vvPerDollar,
				totalAuditedVv: winner.totalAuditedVv,
				firstPassGateRatePct: winner.firstPassGateRatePct,
				nEvaluated: winner.nEvaluated,
			},
		};
	}

	// 2. Most Important Contribution (receipt-linked highest monotonic CIS).
	let topContributionAward: CrewYearbookAuditedAward;
	if (scoredCandidates.length === 0) {
		topContributionAward = {
			awardId: 'hall_of_fame_top_contribution',
			awardTitle: 'Most Important Contribution',
			status: 'no_qualifying_candidate',
			personaId: null,
			displayName: null,
			metricSummary: 'No verified contribution receipts in horizon',
			score: null,
			proofCanonicalIds: [],
			proof: null,
		};
	} else {
		const best = scoredCandidates[0];
		const receiptId = sanitized ? 'receipt-contrib-01' : best.candidate.candidateId;
		const title = sanitized ? 'Effort #1' : cleanPlainLine(best.candidate.effortTitle, 100);
		const project = sanitized
			? getSanitizedProjectCodename(best.candidate.workspaceHash)
			: cleanPlainLine(best.candidate.workspaceLabel, 64);
		topContributionAward = {
			awardId: 'hall_of_fame_top_contribution',
			awardTitle: 'Most Important Contribution',
			status: 'awarded',
			personaId: best.candidate.personaId,
			displayName: personaDisplayName(best.candidate.personaId),
			metricSummary: `${title} (${project}): +${round2(best.candidate.effectiveVv)} VV (CIS ${round2(best.cisRounded)})`,
			score: round2(best.cisRounded),
			proofCanonicalIds: [receiptId],
			proof: {
				effortTitle: title,
				projectName: project,
				effectiveVv: round2(best.candidate.effectiveVv),
				cisScore: round2(best.cisRounded),
				winningProfile: best.weightProfile,
			},
		};
	}

	// 3. Biggest Scope Cut (RainMaker / verified bloat_cut_usd > 0, non-go_fast, acceptedBy executive|rainmaker).
	interface ScopeCutCandidate {
		personaId: string;
		canonicalId: string;
		bloatCutUsd: number;
		effortTitle: string;
		projectName: string;
		acceptedBy: string;
		billableTokens: number;
		timestampMs: number;
		hasRelease: boolean;
	}
	const scopeCuts: ScopeCutCandidate[] = [];
	for (const stat of scopedLedger.statsInWindow) {
		const run = stat.runId ? scopedLedger.runsById.get(stat.runId) : undefined;
		if (stat.workflowMode === 'fast' || run?.workflowMode === 'fast') continue;
		if (
			stat.bloatCutUsd > 0 &&
			stat.gatePassed &&
			!stat.isRetryChurn &&
			(stat.acceptedBy === 'executive' || stat.acceptedBy === 'rainmaker')
		) {
			const effort = scopedLedger.effortsById.get(stat.effortId);
			const personaId = normalizePersonaToken(stat.personaId) ?? stat.personaId;
			scopeCuts.push({
				personaId,
				canonicalId: `ledger:stat:${stat.statId}`,
				bloatCutUsd: round2(stat.bloatCutUsd),
				effortTitle: effort?.title ?? stat.effortId,
				projectName: effort?.workspaceLabel ?? 'workspace',
				acceptedBy: stat.acceptedBy,
				billableTokens: stat.tokensInput + stat.tokensOutput + stat.tokensCacheWrite,
				timestampMs: stat.createdAtMs,
				hasRelease: effort?.status === 'shipped_verified',
			});
		}
	}
	scopeCuts.sort(
		(a, b) =>
			b.bloatCutUsd - a.bloatCutUsd ||
			Number(b.hasRelease) - Number(a.hasRelease) ||
			a.billableTokens - b.billableTokens ||
			b.timestampMs - a.timestampMs ||
			a.canonicalId.localeCompare(b.canonicalId)
	);

	let biggestScopeCutAward: CrewYearbookAuditedAward;
	if (scopeCuts.length === 0) {
		biggestScopeCutAward = {
			awardId: 'hall_of_fame_biggest_scope_cut',
			awardTitle: 'Biggest Scope Cut',
			status: 'no_qualifying_candidate',
			personaId: null,
			displayName: null,
			metricSummary: 'No verified scope cuts (bloat_cut_usd > 0) in horizon',
			score: null,
			proofCanonicalIds: [],
			proof: null,
		};
	} else {
		const best = scopeCuts[0];
		const receiptId = sanitized ? 'receipt-cut-01' : best.canonicalId;
		const effTitle = sanitized ? 'Effort #1' : cleanPlainLine(best.effortTitle, 100);
		const projName = sanitized
			? getSanitizedProjectCodename(best.projectName)
			: cleanPlainLine(best.projectName, 64);
		biggestScopeCutAward = {
			awardId: 'hall_of_fame_biggest_scope_cut',
			awardTitle: 'Biggest Scope Cut',
			status: 'awarded',
			personaId: best.personaId,
			displayName: personaDisplayName(best.personaId),
			metricSummary: `$${best.bloatCutUsd.toLocaleString('en-US')} verified scope cut (${effTitle})`,
			score: best.bloatCutUsd,
			proofCanonicalIds: [receiptId],
			proof: {
				bloatCutUsd: best.bloatCutUsd,
				effortTitle: effTitle,
				projectName: projName,
				acceptedBy: best.acceptedBy,
			},
		};
	}

	// 4. Most Brutal Save (EdgeLord / verified vectors_blocked > 0 or Tier B rescue; STRICTLY excludes go_fast).
	interface BrutalSaveCandidate {
		personaId: string;
		canonicalId: string;
		saveScore: number;
		vectorsBlocked: number;
		isCrossFamilyRescue: boolean;
		isVerifiedRescue: boolean;
		rescuedSliceVv: number;
		timestampMs: number;
		projectName: string;
		rescuedPassCanonicalId?: string;
	}
	const brutalSaves: BrutalSaveCandidate[] = [];

	// Fast-mode slice keys so Tier B rescues also strictly exclude workflow_mode='fast'.
	const fastSliceKeys = new Set<string>();
	for (const run of scopedLedger.runsById.values()) {
		if (run.workflowMode === 'fast' && run.sliceId) {
			const eff = scopedLedger.effortsById.get(run.effortId);
			if (eff) fastSliceKeys.add(`${eff.workspaceHash}::${run.sliceId}`);
		}
	}

	// (a) Tier A verified security/risk saves (strictly excluding workflow_mode='fast').
	for (const stat of scopedLedger.statsInWindow) {
		const run = stat.runId ? scopedLedger.runsById.get(stat.runId) : undefined;
		if (stat.workflowMode === 'fast' || run?.workflowMode === 'fast') continue;
		if (
			stat.vectorsBlocked > 0 &&
			stat.gatePassed &&
			!stat.isRetryChurn &&
			stat.acceptedBy !== null
		) {
			const effort = scopedLedger.effortsById.get(stat.effortId);
			const personaId = normalizePersonaToken(stat.personaId) ?? stat.personaId;
			const linkedRelease = effort?.status === 'shipped_verified';
			const saveScore = stat.vectorsBlocked * 25.0 + (linkedRelease ? 20.0 : 0.0);
			brutalSaves.push({
				personaId,
				canonicalId: `ledger:stat:${stat.statId}`,
				saveScore,
				vectorsBlocked: stat.vectorsBlocked,
				isCrossFamilyRescue: false,
				isVerifiedRescue: false,
				rescuedSliceVv: computeEffectiveVerifiedValue({
					valueScore: stat.effectiveVerifiedValueVv || stat.rawVerifiedValueVv,
					gatePassed: stat.gatePassed,
					acceptedBy: stat.acceptedBy,
					isRetryChurn: stat.isRetryChurn,
					workflowMode: 'standard',
				}),
				timestampMs: stat.createdAtMs,
				projectName: effort?.workspaceLabel ?? 'workspace',
			});
		}
	}

	// (b) Tier B verified rejection rescues (checker != writer on non-go_fast slice that later passed).
	for (const ws of workspaces) {
		const handleMap = new Map<string, string>();
		for (const board of ws.boards ?? []) {
			for (const [handle, brief] of Object.entries(board.briefs)) {
				const p = normalizePersonaToken(brief.personaName) ?? normalizePersonaToken(handle);
				if (p) handleMap.set(`${board.slug}::${handle}`, p);
			}
		}

		const eventsByBoardSlice = new Map<
			string,
			{
				flashmobSlug: string;
				sliceId: string;
				events: Array<{
					eventId: string;
					writer: string;
					checker: string | null;
					verdict: string | null;
					writerFamily: string | null;
					checkerFamily: string | null;
					ts: number;
				}>;
			}
		>();
		for (const ev of ws.waveTelemetry ?? []) {
			if (!ev.sliceId) continue;
			if (isPoisonedTimestamp(ev.recordedAtMs, nowMs)) continue;
			if (ev.recordedAtMs < windowStartMs || ev.recordedAtMs > windowEndMs) continue;
			if (fastSliceKeys.has(`${ws.workspaceHash}::${ev.sliceId}`)) continue;
			const writer = normalizePersonaToken(ev.personaId) ?? ev.personaId;
			const checker = ev.checkerHandle
				? (handleMap.get(`${ev.flashmobSlug}::${ev.checkerHandle}`) ??
					normalizePersonaToken(ev.checkerHandle))
				: null;
			const groupKey = `${ev.flashmobSlug}::${ev.sliceId}`;
			let grp = eventsByBoardSlice.get(groupKey);
			if (!grp) {
				grp = {
					flashmobSlug: ev.flashmobSlug,
					sliceId: ev.sliceId,
					events: [],
				};
				eventsByBoardSlice.set(groupKey, grp);
			}
			grp.events.push({
				eventId: `${ev.flashmobSlug}:${ev.waveNumber}:${ev.sliceId}:${ev.recordedAtMs}`,
				writer,
				checker,
				verdict: ev.checkerVerdict,
				writerFamily: normalizeModelFamily(ev.workerModelFamily),
				checkerFamily: normalizeModelFamily(ev.checkerModelFamily),
				ts: ev.recordedAtMs,
			});
		}

		for (const { sliceId, events: evs } of eventsByBoardSlice.values()) {
			evs.sort((a, b) => a.ts - b.ts);
			const passEv = [...evs].reverse().find((e) => e.verdict === 'pass');
			if (!passEv) continue;
			const rejectEv = evs.find(
				(e) =>
					e.verdict === 'reject' &&
					e.checker !== null &&
					e.checker !== e.writer &&
					e.ts <= passEv.ts
			);
			if (!rejectEv || !rejectEv.checker) continue;
			const isCrossFamily =
				rejectEv.writerFamily !== null &&
				rejectEv.checkerFamily !== null &&
				rejectEv.writerFamily !== rejectEv.checkerFamily;
			const saveScore = isCrossFamily ? 30.0 : 15.0;
			brutalSaves.push({
				personaId: rejectEv.checker,
				canonicalId: `wave:${ws.workspaceHash}:${sliceId}:${rejectEv.eventId}`,
				rescuedPassCanonicalId: `wave:${ws.workspaceHash}:${sliceId}:${passEv.eventId}`,
				saveScore,
				vectorsBlocked: 0,
				isCrossFamilyRescue: isCrossFamily,
				isVerifiedRescue: true,
				rescuedSliceVv: 0,
				timestampMs: rejectEv.ts,
				projectName: ws.workspaceLabel,
			});
		}
	}

	brutalSaves.sort(
		(a, b) =>
			b.saveScore - a.saveScore ||
			b.vectorsBlocked - a.vectorsBlocked ||
			Number(b.isCrossFamilyRescue) - Number(a.isCrossFamilyRescue) ||
			b.rescuedSliceVv - a.rescuedSliceVv ||
			b.timestampMs - a.timestampMs ||
			a.canonicalId.localeCompare(b.canonicalId)
	);

	let mostBrutalSaveAward: CrewYearbookAuditedAward;
	if (brutalSaves.length === 0) {
		mostBrutalSaveAward = {
			awardId: 'hall_of_fame_most_brutal_save',
			awardTitle: 'Most Brutal Save',
			status: 'no_qualifying_candidate',
			personaId: null,
			displayName: null,
			metricSummary: 'No verified security blocks or rejection rescues in horizon',
			score: null,
			proofCanonicalIds: [],
			proof: null,
		};
	} else {
		const best = brutalSaves[0];
		const proofIds = [sanitized ? 'receipt-save-01' : best.canonicalId];
		if (best.rescuedPassCanonicalId) {
			proofIds.push(sanitized ? 'receipt-save-pass-01' : best.rescuedPassCanonicalId);
		}
		const summary =
			best.vectorsBlocked > 0
				? `${best.vectorsBlocked} critical vector${best.vectorsBlocked === 1 ? '' : 's'} blocked (save score ${round2(best.saveScore)})`
				: `${best.isCrossFamilyRescue ? 'Cross-family' : 'Verified'} rejection rescue (save score ${round2(best.saveScore)})`;
		mostBrutalSaveAward = {
			awardId: 'hall_of_fame_most_brutal_save',
			awardTitle: 'Most Brutal Save',
			status: 'awarded',
			personaId: best.personaId,
			displayName: personaDisplayName(best.personaId),
			metricSummary: summary,
			score: round2(best.saveScore),
			proofCanonicalIds: proofIds,
			proof: {
				vectorsBlocked: best.vectorsBlocked,
				isCrossFamilyRescue: best.isCrossFamilyRescue,
				isVerifiedRescue: best.isVerifiedRescue,
				projectName: sanitized
					? getSanitizedProjectCodename(best.projectName)
					: cleanPlainLine(best.projectName, 64),
			},
		};
	}

	return {
		hallOfFame: [teamMvpAward, topContributionAward, biggestScopeCutAward, mostBrutalSaveAward],
		topContributions,
	};
}

function evaluateBlooperAward(options: {
	scopedLedger: ScopedLedgerContext;
	workspaces: readonly AnalyticsWorkspaceInput[];
	banterHistory: readonly CrewBanterHistoryRow[];
	workspaceScope: CrewWorkspaceScope;
	workspaceHash: string | null;
	enclaveId: string | null;
	windowStartMs: number;
	windowEndMs: number;
	sanitized: boolean;
}): CrewYearbookBlooperAward {
	const {
		scopedLedger,
		workspaces,
		banterHistory,
		workspaceScope,
		workspaceHash,
		enclaveId,
		windowStartMs,
		windowEndMs,
		sanitized,
	} = options;

	// Build per-persona billable-token baseline p50 from all allowed historical stats.
	const baselineByPersona = new Map<string, number[]>();
	for (const stat of scopedLedger.allAllowedStats) {
		const p = normalizePersonaToken(stat.personaId) ?? stat.personaId;
		const billable = stat.tokensInput + stat.tokensOutput + stat.tokensCacheWrite;
		if (billable > 0) {
			const arr = baselineByPersona.get(p) ?? [];
			arr.push(billable);
			baselineByPersona.set(p, arr);
		}
	}
	const p50ByPersona = new Map<string, { p50: number; n: number }>();
	for (const [p, arr] of baselineByPersona.entries()) {
		arr.sort((a, b) => a - b);
		const dist = percentilesFromSorted(arr);
		if (dist) {
			p50ByPersona.set(p, { p50: dist.p50, n: arr.length });
		}
	}

	// Count retry attempts per `(personaId, effortId, sliceId)` across stats in window.
	const retryCountBySlice = new Map<string, number>();
	for (const stat of scopedLedger.statsInWindow) {
		if (!stat.isRetryChurn && stat.gatePassed) continue;
		const p = normalizePersonaToken(stat.personaId) ?? stat.personaId;
		const key = `${p}:${stat.effortId}:${stat.sliceId ?? `stat-${stat.statId}`}`;
		retryCountBySlice.set(key, (retryCountBySlice.get(key) ?? 0) + 1);
	}

	interface BlooperCandidate {
		personaId: string;
		factKind: 'retry_loop' | 'token_outlier' | 'wasted_retry_burn';
		canonicalId: string;
		retryCount: number;
		billableTokens: number;
		baselineP50Billable: number | null;
		outlierRatio: number | null;
		wastedCostUsd: number | null;
		score: number;
		timestampMs: number;
	}

	const candidates: BlooperCandidate[] = [];
	for (const stat of scopedLedger.statsInWindow) {
		const p = normalizePersonaToken(stat.personaId) ?? stat.personaId;
		const billable = stat.tokensInput + stat.tokensOutput + stat.tokensCacheWrite;
		const baseline = p50ByPersona.get(p);
		const outlierRatio =
			baseline && baseline.n >= YEARBOOK_BLOOPER_MIN_BASELINE_N && baseline.p50 > 0
				? billable / baseline.p50
				: null;

		const sliceKey = `${p}:${stat.effortId}:${stat.sliceId ?? `stat-${stat.statId}`}`;
		const retryCount = retryCountBySlice.get(sliceKey) ?? (stat.isRetryChurn ? 1 : 0);

		const isRetryLoop = retryCount >= YEARBOOK_BLOOPER_MIN_RETRY_COUNT;
		const isTokenOutlier =
			outlierRatio !== null &&
			outlierRatio >= YEARBOOK_BLOOPER_MIN_OUTLIER_RATIO &&
			billable >= YEARBOOK_BLOOPER_MIN_OUTLIER_TOKENS;
		const isWasteBurn =
			(stat.isRetryChurn || !stat.gatePassed) && billable >= YEARBOOK_BLOOPER_MIN_WASTE_TOKENS;

		if (!isRetryLoop && !isTokenOutlier && !isWasteBurn) continue;

		const factKind: BlooperCandidate['factKind'] = isRetryLoop
			? 'retry_loop'
			: isTokenOutlier
				? 'token_outlier'
				: 'wasted_retry_burn';
		const retryWasteTokens = stat.isRetryChurn || !stat.gatePassed ? billable : 0;
		const score =
			(isRetryLoop ? retryCount * 20.0 : 0.0) +
			(isTokenOutlier && outlierRatio !== null ? Math.min(80.0, outlierRatio * 10.0) : 0.0) +
			Math.min(50.0, retryWasteTokens / 10_000.0);

		candidates.push({
			personaId: p,
			factKind,
			canonicalId: `ledger:stat:${stat.statId}`,
			retryCount,
			billableTokens: billable,
			baselineP50Billable: baseline ? Math.round(baseline.p50) : null,
			outlierRatio,
			wastedCostUsd: stat.costUsd !== null ? round4(stat.costUsd) : null,
			score,
			timestampMs: stat.createdAtMs,
		});
	}

	// Also inspect Tier B wave telemetry for explicit retry loops (`retryCount >= 2`).
	for (const ws of workspaces) {
		for (const ev of ws.waveTelemetry ?? []) {
			if (ev.recordedAtMs < windowStartMs || ev.recordedAtMs > windowEndMs) continue;
			if (ev.retryCount < YEARBOOK_BLOOPER_MIN_RETRY_COUNT) continue;
			const p = normalizePersonaToken(ev.personaId) ?? ev.personaId;
			const billable = ev.tokensInput + ev.tokensOutput;
			const score = ev.retryCount * 20.0 + Math.min(50.0, billable / 10_000.0);
			candidates.push({
				personaId: p,
				factKind: 'retry_loop',
				canonicalId: `wave:${ws.workspaceHash}:${ev.flashmobSlug}:${ev.sliceId}:${ev.recordedAtMs}`,
				retryCount: ev.retryCount,
				billableTokens: billable,
				baselineP50Billable: null,
				outlierRatio: null,
				wastedCostUsd: ev.estimatedCostUsd !== null ? round4(ev.estimatedCostUsd) : null,
				score,
				timestampMs: ev.recordedAtMs,
			});
		}
	}

	candidates.sort(
		(a, b) =>
			b.score - a.score ||
			b.billableTokens - a.billableTokens ||
			b.timestampMs - a.timestampMs ||
			a.canonicalId.localeCompare(b.canonicalId)
	);

	if (candidates.length > 0) {
		const top = candidates[0];
		const displayName = personaDisplayName(top.personaId);
		const tokK = `${Math.round(top.billableTokens / 1000)}k tok`;
		let rawRoast: string;
		if (top.factKind === 'retry_loop') {
			rawRoast = `${displayName} went ${top.retryCount} retry rounds burning ${tokK} on a single slice before calling it.`;
		} else if (top.factKind === 'token_outlier' && top.outlierRatio !== null) {
			rawRoast = `${displayName} hit a ${round2(top.outlierRatio)}x token spike (${tokK} vs ${Math.round((top.baselineP50Billable ?? 0) / 1000)}k p50 baseline).`;
		} else {
			rawRoast = `${displayName} burned ${tokK} on a rejected retry slice (0 VV landed).`;
		}
		return {
			awardId: 'watercooler_blooper_award',
			badge: YEARBOOK_WATERCOOLER_BADGE,
			sectionKind: 'watercooler_non_vv',
			affectsVv: false,
			affectsRankings: false,
			status: 'awarded',
			personaId: top.personaId,
			displayName,
			factKind: top.factKind,
			canonicalId: sanitized ? 'receipt-blooper-01' : top.canonicalId,
			retryCount: top.retryCount,
			billableTokens: top.billableTokens,
			baselineP50Billable: top.baselineP50Billable,
			wastedCostUsd: top.wastedCostUsd,
			roastLine: cleanPlainLine(rawRoast, YEARBOOK_MAX_BLOOPER_ROAST_CHARS),
		};
	}

	// Secondary factual grounding: bounded DLP-scrubbed `crew_banter_history` in horizon.
	// Exclude unscoped global banter from scoped exports (current workspace, regulated enclave,
	// or commercial exports with withheld regulated enclaves) unless the banter row has trusted
	// provenance linking it to an allowed scoped workspace or effort.
	const isScopedExport =
		workspaceScope === 'current' ||
		enclaveId !== null ||
		scopedLedger.regulatedWithheldCount > 0 ||
		scopedLedger.withheldWorkspaceHashes.size > 0;
	const allowedWorkspaceHashes = new Set<string>(workspaces.map((ws) => ws.workspaceHash));
	if (workspaceScope === 'current' && workspaceHash) {
		allowedWorkspaceHashes.add(workspaceHash);
	}
	for (const eff of scopedLedger.effortsById.values()) {
		if (eff.workspaceHash) allowedWorkspaceHashes.add(eff.workspaceHash);
	}
	const isBanterRowAllowedForScope = (b: CrewBanterHistoryRow): boolean => {
		if (!isScopedExport) return true;
		const rowWithMeta = b as CrewBanterHistoryRow & {
			workspaceHash?: string | null;
			enclaveId?: string | null;
		};
		const rowEnclave =
			typeof rowWithMeta.enclaveId === 'string' ? rowWithMeta.enclaveId.trim() || null : null;
		const rowWsHash =
			typeof rowWithMeta.workspaceHash === 'string'
				? rowWithMeta.workspaceHash.trim() || null
				: null;
		if (enclaveId !== null) {
			if (rowEnclave !== null) {
				if (rowEnclave !== enclaveId) return false;
				return workspaceScope !== 'current' || (rowWsHash !== null && rowWsHash === workspaceHash);
			}
		} else if (rowEnclave !== null) {
			return false;
		}
		if (rowWsHash !== null) {
			if (scopedLedger.withheldWorkspaceHashes.has(rowWsHash)) return false;
			if (workspaceScope === 'current') {
				return workspaceHash !== null && rowWsHash === workspaceHash;
			}
			return enclaveId === null
				? true
				: scopedLedger.enclavePermittedWorkspaceHashes.has(rowWsHash);
		}
		// Check receiptRefsJson for explicit scoped receipt provenance (e.g. `wave:<wsHash>:...` or `ledger:effort:<effortId>`)
		if (b.receiptRefsJson && b.receiptRefsJson !== '[]') {
			try {
				const refs: unknown = JSON.parse(b.receiptRefsJson);
				if (Array.isArray(refs) && refs.length > 0) {
					return refs.some((ref) => {
						if (typeof ref !== 'string') return false;
						for (const effId of scopedLedger.effortsById.keys()) {
							if (ref === effId || ref.includes(`:${effId}:`) || ref.endsWith(`:${effId}`)) {
								return true;
							}
						}
						for (const wsH of allowedWorkspaceHashes) {
							if (
								wsH &&
								!scopedLedger.withheldWorkspaceHashes.has(wsH) &&
								(ref.startsWith(`wave:${wsH}:`) || ref.startsWith(`flashmob:${wsH}:`))
							) {
								return true;
							}
						}
						return false;
					});
				}
			} catch {
				return false;
			}
		}
		return false;
	};

	const banterInWindow = banterHistory
		.filter(
			(b) =>
				b.createdAtMs >= windowStartMs &&
				b.createdAtMs <= windowEndMs &&
				(b.kind === 'roast' || b.kind === 'watercooler' || b.kind === 'pip') &&
				b.reply.trim().length > 0 &&
				isBanterRowAllowedForScope(b)
		)
		.sort((a, b) => b.createdAtMs - a.createdAtMs || a.banterId.localeCompare(b.banterId));

	if (banterInWindow.length > 0) {
		const row = banterInWindow[0];
		const personaId = row.personaId ?? null;
		return {
			awardId: 'watercooler_blooper_award',
			badge: YEARBOOK_WATERCOOLER_BADGE,
			sectionKind: 'watercooler_non_vv',
			affectsVv: false,
			affectsRankings: false,
			status: 'awarded',
			personaId,
			displayName: personaId ? personaDisplayName(personaId) : 'Crew Watercooler',
			factKind: 'watercooler_banter',
			canonicalId: sanitized ? 'banter-01' : row.banterId,
			retryCount: null,
			billableTokens: null,
			baselineP50Billable: null,
			wastedCostUsd: null,
			roastLine: cleanPlainLine(row.reply, YEARBOOK_MAX_BLOOPER_ROAST_CHARS),
		};
	}

	return {
		awardId: 'watercooler_blooper_award',
		badge: YEARBOOK_WATERCOOLER_BADGE,
		sectionKind: 'watercooler_non_vv',
		affectsVv: false,
		affectsRankings: false,
		status: 'clean_period_no_bloopers',
		personaId: null,
		displayName: null,
		factKind: null,
		canonicalId: null,
		retryCount: null,
		billableTokens: null,
		baselineP50Billable: null,
		wastedCostUsd: null,
		roastLine: null,
	};
}

// ---------------------------------------------------------------------------
// Renderers (Markdown, Declarative XML-Escaped SVG, JSON)
// ---------------------------------------------------------------------------

function renderExecutiveReviewMarkdown(
	review: Omit<CrewExecutiveReview, 'renderedContent'>
): string {
	const lines: string[] = [];
	lines.push(`# Maestro Crew Executive Impact Review - ${review.windowLabel}`);
	lines.push('');
	if (review.watermark) {
		lines.push(`> ${review.watermark}`);
		lines.push('');
	}
	if (review.scope.enclaveIsolationNotice) {
		lines.push(`> Scope Notice: ${review.scope.enclaveIsolationNotice}`);
		lines.push('');
	}

	lines.push('## Audited Headline KPIs');
	lines.push('');
	lines.push(`- **Audited VV:** ${review.headline.totalAuditedVv}`);
	lines.push(
		`- **Team Leverage (Cross-Team VV):** Given ${review.headline.crossTeamVvGiven} / Received ${review.headline.crossTeamVvReceived}`
	);
	lines.push(
		`- **Verified Efforts / Slices:** ${review.headline.verifiedEfforts} efforts / ${review.headline.verifiedSlices} verified slices (${review.headline.scoredSlices} scored)`
	);
	lines.push(
		`- **First-Pass Gate Rate:** ${review.headline.firstPassGateRatePct !== null ? `${review.headline.firstPassGateRatePct}%` : 'N/A'}`
	);
	lines.push(
		`- **Total Cost:** ${review.headline.totalCostUsd !== null ? `$${review.headline.totalCostUsd.toFixed(2)}` : 'Unpriced'}`
	);
	lines.push(
		`- **Efficiency:** ${review.headline.vvPerDollar !== null ? `${review.headline.vvPerDollar} VV/$` : 'N/A'} | ${review.headline.yieldVvPer1mBillableTokens !== null ? `${review.headline.yieldVvPer1mBillableTokens} VV / 1M billable tok` : 'N/A'}`
	);
	lines.push(
		`- **Retry Token Waste:** ${review.headline.retryTokenWastePct !== null ? `${review.headline.retryTokenWastePct}%` : 'N/A'} | **Open Critical Risks:** ${review.headline.openCriticalRisks}`
	);
	lines.push('');

	lines.push('## Period-over-Period Deltas');
	lines.push('');
	for (const delta of review.periodDeltas) {
		lines.push(`- **${delta.label}:** ${delta.displayText}`);
	}
	lines.push('');

	lines.push('## Per-Persona Audited Scorecard');
	lines.push('');
	if (review.scorecard.length === 0) {
		lines.push('_No verified persona activity in this window._');
	} else {
		lines.push('| Persona | Evaluated Slices | Audited VV | First-Pass % | VV / 1M Tok | VV / $ |');
		lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
		for (const row of review.scorecard) {
			lines.push(
				`| ${row.displayName} | ${row.nEvaluated} | ${row.totalAuditedVv} | ${row.firstPassGateRatePct !== null ? `${row.firstPassGateRatePct}%` : 'N/A'} | ${row.yieldVvPer1mBillableTokens !== null ? row.yieldVvPer1mBillableTokens : 'N/A'} | ${row.vvPerDollar !== null ? row.vvPerDollar : 'N/A'} |`
			);
		}
	}
	lines.push('');

	lines.push('## Top Verified Contributions');
	lines.push('');
	if (review.topContributions.length === 0) {
		lines.push('_No verified contributions in this window._');
	} else {
		for (let i = 0; i < review.topContributions.length; i++) {
			const c = review.topContributions[i];
			lines.push(
				`${i + 1}. **${c.displayName}** - ${c.title} (${c.projectName}): +${c.vvDelivered} VV (CIS ${c.cisScore}) [${c.receiptIds.join(', ')}]`
			);
		}
	}
	lines.push('');

	lines.push('## Reconciliation & Audit Checksum');
	lines.push('');
	lines.push(
		`- Tier A Tokens: ${review.reconciliation.tierATokens} | Tier B Unmatched: ${review.reconciliation.tierBUnmatchedTokens} | Tier C Unmatched: ${review.reconciliation.tierCUnmatchedTokens} | Suppressed Dups: ${review.reconciliation.suppressedDupTokens}`
	);
	lines.push(`- Enclave Compartment: ${review.reconciliation.enclaveCompartment}`);
	lines.push('');

	return lines.join('\n').trim() + '\n';
}

function renderYearbookMarkdown(card: Omit<CrewYearbookCard, 'renderedContent'>): string {
	const lines: string[] = [];
	lines.push(`# Maestro Crew Yearbook - ${card.windowLabel}`);
	lines.push('');
	if (card.watermark) {
		lines.push(`> ${card.watermark}`);
		lines.push('');
	}

	lines.push('## Audited Summary');
	lines.push('');
	lines.push(
		`- **Verified Efforts:** ${card.headline.verifiedEfforts} | **Audited VV:** ${card.headline.auditedVv} | **First-Pass:** ${card.headline.firstPassGateRatePct !== null ? `${card.headline.firstPassGateRatePct}%` : 'N/A'} | **Cost:** ${card.headline.totalCostUsd !== null ? `$${card.headline.totalCostUsd.toFixed(2)}` : 'Unpriced'}`
	);
	lines.push('');

	lines.push('## Audited Hall of Fame');
	lines.push('');
	for (const award of card.hallOfFame) {
		if (award.status === 'awarded') {
			lines.push(
				`- **${award.awardTitle}:** ${award.displayName} - ${award.metricSummary}${award.proofCanonicalIds.length > 0 ? ` [${award.proofCanonicalIds.join(', ')}]` : ''}`
			);
		} else {
			lines.push(`- **${award.awardTitle}:** ${award.metricSummary}`);
		}
	}
	lines.push('');

	lines.push('## Period-over-Period Deltas');
	lines.push('');
	for (const delta of card.periodDeltas) {
		lines.push(`- **${delta.label}:** ${delta.displayText}`);
	}
	lines.push('');

	if (card.watercoolerAwards.included && card.watercoolerAwards.blooperAward) {
		const b = card.watercoolerAwards.blooperAward;
		lines.push('---');
		lines.push('');
		lines.push(`## Blooper Award (${YEARBOOK_WATERCOOLER_BADGE})`);
		lines.push('');
		if (b.status === 'awarded' && b.roastLine) {
			lines.push(`- **[${b.badge}]** ${b.roastLine}`);
		} else {
			lines.push(`- **[${b.badge}]** Clean period - zero factual retry/outlier bloopers recorded.`);
		}
		lines.push('');
	}

	return lines.join('\n').trim() + '\n';
}

/**
 * Render a fixed `1200 x 675` single-page XML-escaped declarative SVG Yearbook share card.
 * Strictly zero `<script>`, zero `<foreignObject>`, zero external `<image href>`, zero `on*` handlers.
 */
export function renderYearbookSvg(card: Omit<CrewYearbookCard, 'renderedContent'>): string {
	const isLight = card.svgThemePolarity === 'light';
	const bg = isLight ? '#f8fafc' : '#0f172a';
	const surface = isLight ? '#ffffff' : '#1e293b';
	const border = isLight ? '#cbd5e1' : '#334155';
	const textPrimary = isLight ? '#0f172a' : '#f8fafc';
	const textSecondary = isLight ? '#475569' : '#94a3b8';
	const accent = isLight ? '#2563eb' : '#60a5fa';
	const badgeBg = isLight ? '#dbeafe' : '#1e3a8a';
	const badgeText = isLight ? '#1e40af' : '#bfdbfe';
	const funBg = isLight ? '#fef3c7' : '#451a03';
	const funText = isLight ? '#92400e' : '#fde68a';

	const title = escapeXml(`MAESTRO CREW YEARBOOK - ${card.windowLabel}`);
	const subline = escapeXml(
		`${card.headline.verifiedEfforts} Verified Efforts | ${card.headline.auditedVv} Audited VV | First-Pass ${card.headline.firstPassGateRatePct !== null ? `${card.headline.firstPassGateRatePct}%` : 'N/A'} | Cost ${card.headline.totalCostUsd !== null ? `$${card.headline.totalCostUsd.toFixed(2)}` : 'Unpriced'}`
	);

	const awardBoxes: string[] = [];
	for (let i = 0; i < Math.min(4, card.hallOfFame.length); i++) {
		const award = card.hallOfFame[i];
		const col = i % 2;
		const row = Math.floor(i / 2);
		const x = 48 + col * 560;
		const y = 160 + row * 140;
		const winnerLine =
			award.status === 'awarded' && award.displayName
				? `${award.displayName}`
				: 'No Qualifying Candidate';
		const detailLine = award.metricSummary.slice(0, 72);

		awardBoxes.push(
			`<g transform="translate(${x}, ${y})">` +
				`<rect x="0" y="0" width="544" height="122" rx="12" fill="${surface}" stroke="${border}" stroke-width="1.5" />` +
				`<text x="20" y="30" font-family="system-ui, -apple-system, sans-serif" font-size="13" font-weight="700" fill="${accent}">${escapeXml(award.awardTitle.toUpperCase())}</text>` +
				`<text x="20" y="64" font-family="system-ui, -apple-system, sans-serif" font-size="22" font-weight="700" fill="${textPrimary}">${escapeXml(winnerLine)}</text>` +
				`<text x="20" y="96" font-family="system-ui, -apple-system, sans-serif" font-size="13" fill="${textSecondary}">${escapeXml(detailLine)}</text>` +
				`</g>`
		);
	}

	// Strictly separated Watercooler · Non-VV Blooper section (INV-CREW-FUN-01).
	let blooperSvg = '';
	if (card.watercoolerAwards.included && card.watercoolerAwards.blooperAward) {
		const b = card.watercoolerAwards.blooperAward;
		const blooperText =
			b.status === 'awarded' && b.roastLine
				? b.roastLine.slice(0, 118)
				: 'Clean period - zero factual retry or token-outlier bloopers recorded.';
		blooperSvg =
			`<line x1="48" y1="466" x2="1152" y2="466" stroke="${border}" stroke-width="1" />` +
			`<g transform="translate(48, 484)">` +
			`<rect x="0" y="0" width="1104" height="96" rx="12" fill="${surface}" stroke="${border}" stroke-width="1.5" />` +
			`<rect x="20" y="16" width="176" height="24" rx="12" fill="${funBg}" />` +
			`<text x="108" y="32" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="${funText}">${escapeXml(YEARBOOK_WATERCOOLER_BADGE)}</text>` +
			`<text x="210" y="33" font-family="system-ui, -apple-system, sans-serif" font-size="14" font-weight="700" fill="${textPrimary}">Blooper Award</text>` +
			`<text x="20" y="68" font-family="system-ui, -apple-system, sans-serif" font-size="14" fill="${textSecondary}">${escapeXml(blooperText)}</text>` +
			`</g>`;
	}

	const watermarkBadge = card.sanitized
		? `<g transform="translate(932, 34)">` +
			`<rect x="0" y="0" width="220" height="30" rx="15" fill="${badgeBg}" />` +
			`<text x="110" y="20" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="700" fill="${badgeText}">REDACTION VERIFIED</text>` +
			`</g>`
		: '';

	const footerText = escapeXml(
		card.watermark ??
			`Maestro Crew Yearbook (${card.dlpRedactorVersion}) - Audited Hall of Fame strictly isolated from Watercooler Non-VV awards.`
	);

	return [
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 675" width="1200" height="675" role="img" aria-label="${title}">`,
		`<rect x="0" y="0" width="1200" height="675" fill="${bg}" />`,
		`<text x="48" y="62" font-family="system-ui, -apple-system, sans-serif" font-size="28" font-weight="800" fill="${textPrimary}">${title}</text>`,
		watermarkBadge,
		`<text x="48" y="102" font-family="system-ui, -apple-system, sans-serif" font-size="15" fill="${textSecondary}">${subline}</text>`,
		`<line x1="48" y1="128" x2="1152" y2="128" stroke="${border}" stroke-width="1" />`,
		...awardBoxes,
		blooperSvg,
		`<text x="48" y="640" font-family="system-ui, -apple-system, sans-serif" font-size="12" fill="${textSecondary}">${footerText}</text>`,
		`</svg>`,
	]
		.filter(Boolean)
		.join('\n');
}

// ---------------------------------------------------------------------------
// Public Generators
// ---------------------------------------------------------------------------

/**
 * Generate a strictly audited Executive Impact Review (`md` or `json`) across `1W | 1M | 1Q | 1Y`.
 * Strictly omits social banter/bloopers (`INV-CREW-FUN-01`) and gates QoQ deltas at `scoredSlices >= 5` in BOTH periods.
 */
export function generateExecutiveReview(input: GenerateExecutiveReviewInput): CrewExecutiveReview {
	const nowMs = input.nowMs ?? Date.now();
	const horizon: CrewYearbookHorizon = input.horizon ?? '1q';
	const windowMode: CrewWindowMode = input.windowMode ?? 'rolling';
	const format: CrewExecutiveReviewFormat = input.format ?? 'md';
	const sanitized = input.sanitized === true;
	const workspaceScope: CrewWorkspaceScope =
		input.allWorkspaces === true
			? 'all'
			: (input.workspaceScope ?? (input.workspaceHash ? 'current' : 'all'));
	const workspaceHash = input.workspaceHash ?? null;
	const enclaveId = input.enclaveId?.trim() || null;

	const currWindow = resolveAnalyticsWindow(horizon, windowMode, nowMs);
	const currStartMs = currWindow.windowStartMs ?? nowMs - 90 * DAY_MS;
	const currEndMs = currWindow.windowEndMs;
	const prevBounds = resolvePreviousPeriodBounds(horizon, windowMode, currStartMs, currEndMs);

	const currRes = aggregatePeriod(
		input,
		workspaceScope,
		workspaceHash,
		enclaveId,
		currStartMs,
		currEndMs,
		nowMs
	);
	const prevRes = aggregatePeriod(
		input,
		workspaceScope,
		workspaceHash,
		enclaveId,
		prevBounds.prevStartMs,
		prevBounds.prevEndMs,
		nowMs
	);

	const scorecard = buildPersonaScorecard(currRes.aggregate, currRes.scopedLedger);
	const periodDeltas = computeAllPeriodDeltas(currRes.aggregate, prevRes.aggregate);
	const scopedWorkspaces = filterWorkspacesForScope(
		input.workspaces,
		workspaceScope,
		workspaceHash,
		enclaveId,
		currRes.scopedLedger
	);
	const { topContributions } = evaluateHallOfFame({
		scorecard,
		curr: currRes.aggregate,
		scopedLedger: currRes.scopedLedger,
		workspaces: scopedWorkspaces,
		windowStartMs: currStartMs,
		windowEndMs: currEndMs,
		sanitized,
		nowMs,
	});

	const quadrant = computeEfficiencyQuadrant({
		ledger: input.ledger,
		workspaces: input.workspaces,
		workspaceHash,
		workspaceScope,
		allWorkspaces: workspaceScope === 'all',
		enclaveId,
		horizon,
		windowMode,
		sanitized,
		nowMs,
	});
	const chemistry = computeChemistryMatrix({
		ledger: input.ledger,
		workspaces: input.workspaces,
		workspaceHash,
		workspaceScope,
		allWorkspaces: workspaceScope === 'all',
		enclaveId,
		horizon,
		windowMode,
		sanitized,
		nowMs,
	});

	const archetypes: Record<CrewQuadrantArchetype, number> = {
		surgical_ace: 0,
		heavy_lifter: 0,
		volatile_bargain: 0,
		retry_burner: 0,
	};
	for (const pt of quadrant.points) {
		archetypes[pt.archetype] += 1;
	}

	const topChemistryDuos = [...chemistry.cells]
		.filter((c) => c.meetsMinSample)
		.sort(
			(a, b) =>
				(b.pairFirstPassRatePct ?? 0) - (a.pairFirstPassRatePct ?? 0) ||
				b.sharedSlices - a.sharedSlices
		)
		.slice(0, 5)
		.map((c) => ({
			writerPersonaId: c.writerPersonaId,
			verifierPersonaId: c.verifierPersonaId,
			sharedSlices: c.sharedSlices,
			pairFirstPassRatePct: c.pairFirstPassRatePct,
			crossFamilyDefectCatchRatePct: c.crossFamilyDefectCatchRatePct,
			rubberStampBadge: c.rubberStampBadge,
		}));

	const regulatedWithheld = currRes.scopedLedger.regulatedWithheldCount;
	const enclaveIsolationNotice =
		enclaveId !== null
			? `Scoped to regulated enclave "${enclaveId}". Commercial workspaces excluded.`
			: regulatedWithheld > 0
				? `Regulated enclave efforts (${regulatedWithheld}) withheld from commercial review.`
				: workspaceScope === 'all'
					? 'All commercial workspaces included; regulated enclaves isolated.'
					: null;

	const scope: CrewAnalyticsScopeMeta = {
		workspaceScope,
		workspaceHash: sanitized ? null : workspaceHash,
		enclaveId,
		enclaveIsolationNotice,
		regulatedRowsWithheldCount: regulatedWithheld,
		poisonedRowsRejectedCount: currRes.scopedLedger.poisonedRejectedCount,
		horizon,
		windowMode,
		windowStartMs: currStartMs,
		windowEndMs: currEndMs,
	};

	const watermark = sanitized
		? enclaveId !== null
			? `REDACTION VERIFIED - SANITIZED · ENCLAVE (${currRes.scopedLedger.enclavePostureLabel ?? enclaveId})`
			: YEARBOOK_REDACTION_WATERMARK
		: null;

	const baseReview: Omit<CrewExecutiveReview, 'renderedContent'> = {
		scope,
		horizon,
		windowLabel: formatHorizonLabel(horizon, windowMode, currEndMs),
		sanitized,
		dlpRedactorVersion: YEARBOOK_DLP_REDACTOR_VERSION,
		watermark,
		headline: {
			totalAuditedVv: currRes.aggregate.totalAuditedVv,
			crossTeamVvGiven: currRes.aggregate.crossTeamVvGiven,
			crossTeamVvReceived: currRes.aggregate.crossTeamVvReceived,
			verifiedEfforts: currRes.aggregate.verifiedEfforts,
			verifiedSlices: currRes.aggregate.verifiedSlices,
			scoredSlices: currRes.aggregate.scoredSlices,
			firstPassGateRatePct: currRes.aggregate.firstPassGateRatePct,
			firstPassWilson95CiPct: currRes.aggregate.firstPassWilson95CiPct,
			totalCostUsd: currRes.aggregate.totalCostUsd,
			vvPerDollar: currRes.aggregate.vvPerDollar,
			yieldVvPer1mBillableTokens: currRes.aggregate.yieldVvPer1mBillableTokens,
			costPerVerifiedSliceUsd: currRes.aggregate.costPerVerifiedSliceUsd,
			cacheSavingsUsd: currRes.aggregate.cacheSavingsUsd,
			retryTokenWastePct: currRes.aggregate.retryTokenWastePct,
			pricedTurnCoveragePct: currRes.aggregate.pricedTurnCoveragePct,
			totalBillableTokens: currRes.aggregate.totalBillableTokens,
			openCriticalRisks: currRes.aggregate.openCriticalRisks,
		},
		periodDeltas,
		scorecard,
		topContributions,
		quadrantSummary: {
			xAxisMode: quadrant.xAxisMode,
			totalEligible: quadrant.points.length,
			benchCount: quadrant.lowSampleBench.length,
			archetypes,
		},
		topChemistryDuos,
		reconciliation: {
			tierATokens: currRes.aggregate.unified.reconciliation.totalReconciledTokens,
			tierBUnmatchedTokens: 0,
			tierCUnmatchedTokens: currRes.aggregate.unified.reconciliation.unattributedTokens,
			unattributedDirectHarnessCostUsd:
				currRes.aggregate.unified.reconciliation.unattributedCostUsd,
			suppressedDupTokens: currRes.aggregate.unified.reconciliation.suppressedDuplicateTokens,
			enclaveCompartment: enclaveId ?? 'commercial',
		},
		format,
		generatedAtMs: nowMs,
	};

	const scrubbedBase = redactCrewPayload(baseReview, {
		sanitized,
		workspaceHashSeed: workspaceHash ?? undefined,
		nowMs,
	}).data;

	const renderedContent =
		format === 'json'
			? JSON.stringify(scrubbedBase, null, 2)
			: redactCrewText(renderExecutiveReviewMarkdown(scrubbedBase), {
					preserveNewlines: true,
				}).text;

	return {
		...scrubbedBase,
		renderedContent,
	};
}

/**
 * Generate a Crew Yearbook Card (`md`, `svg`, or `json`) across `1W | 1M | 1Q | 1Y`.
 * Defaults to `sanitized: true` with deterministic codenames, enclave isolation,
 * DLP scrubbing, `REDACTION VERIFIED` watermark, and strict `Watercooler · Non-VV`
 * separation for the Blooper Award (`INV-CREW-FUN-01`).
 */
export function generateYearbookCard(input: GenerateYearbookCardInput): CrewYearbookCard {
	const nowMs = input.nowMs ?? Date.now();
	const horizon: CrewYearbookHorizon = input.horizon ?? '1q';
	const windowMode: CrewWindowMode = input.windowMode ?? 'rolling';
	const format: CrewYearbookFormat = input.format ?? 'md';
	// Privacy invariant: Yearbook defaults to `sanitized: true`.
	const sanitized = input.sanitized !== false;
	const includeBlooper = input.includeBlooper !== false;
	const svgThemePolarity: 'dark' | 'light' = input.themePolarity === 'light' ? 'light' : 'dark';
	const workspaceScope: CrewWorkspaceScope =
		input.allWorkspaces === true
			? 'all'
			: (input.workspaceScope ?? (input.workspaceHash ? 'current' : 'all'));
	const workspaceHash = input.workspaceHash ?? null;
	const enclaveId = input.enclaveId?.trim() || null;

	const currWindow = resolveAnalyticsWindow(horizon, windowMode, nowMs);
	const currStartMs = currWindow.windowStartMs ?? nowMs - 90 * DAY_MS;
	const currEndMs = currWindow.windowEndMs;
	const prevBounds = resolvePreviousPeriodBounds(horizon, windowMode, currStartMs, currEndMs);

	const currRes = aggregatePeriod(
		input,
		workspaceScope,
		workspaceHash,
		enclaveId,
		currStartMs,
		currEndMs,
		nowMs
	);
	const prevRes = aggregatePeriod(
		input,
		workspaceScope,
		workspaceHash,
		enclaveId,
		prevBounds.prevStartMs,
		prevBounds.prevEndMs,
		nowMs
	);

	const scorecard = buildPersonaScorecard(currRes.aggregate, currRes.scopedLedger);
	const periodDeltas = computeAllPeriodDeltas(currRes.aggregate, prevRes.aggregate);
	const scopedWorkspaces = filterWorkspacesForScope(
		input.workspaces,
		workspaceScope,
		workspaceHash,
		enclaveId,
		currRes.scopedLedger
	);
	const { hallOfFame } = evaluateHallOfFame({
		scorecard,
		curr: currRes.aggregate,
		scopedLedger: currRes.scopedLedger,
		workspaces: scopedWorkspaces,
		windowStartMs: currStartMs,
		windowEndMs: currEndMs,
		sanitized,
		nowMs,
	});

	const blooperAward = includeBlooper
		? evaluateBlooperAward({
				scopedLedger: currRes.scopedLedger,
				workspaces: scopedWorkspaces,
				banterHistory: input.banterHistory ?? [],
				workspaceScope,
				workspaceHash,
				enclaveId,
				windowStartMs: currStartMs,
				windowEndMs: currEndMs,
				sanitized,
			})
		: null;

	const regulatedWithheld = currRes.scopedLedger.regulatedWithheldCount;
	const enclaveIsolationNotice =
		enclaveId !== null
			? `Scoped to regulated enclave "${enclaveId}". Commercial workspaces excluded.`
			: regulatedWithheld > 0
				? `Regulated enclave efforts (${regulatedWithheld}) withheld from commercial yearbook.`
				: workspaceScope === 'all'
					? 'All commercial workspaces included; regulated enclaves isolated.'
					: null;

	const scope: CrewAnalyticsScopeMeta = {
		workspaceScope,
		workspaceHash: sanitized ? null : workspaceHash,
		enclaveId,
		enclaveIsolationNotice,
		regulatedRowsWithheldCount: regulatedWithheld,
		poisonedRowsRejectedCount: currRes.scopedLedger.poisonedRejectedCount,
		horizon,
		windowMode,
		windowStartMs: currStartMs,
		windowEndMs: currEndMs,
	};

	const watermark = sanitized
		? enclaveId !== null
			? `REDACTION VERIFIED - SANITIZED · ENCLAVE (${currRes.scopedLedger.enclavePostureLabel ?? enclaveId})`
			: YEARBOOK_REDACTION_WATERMARK
		: null;

	const baseCard: Omit<CrewYearbookCard, 'renderedContent'> = {
		scope,
		horizon,
		windowLabel: formatHorizonLabel(horizon, windowMode, currEndMs),
		format,
		sanitized,
		dlpRedactorVersion: YEARBOOK_DLP_REDACTOR_VERSION,
		watermark,
		svgThemePolarity,
		headline: {
			verifiedEfforts: currRes.aggregate.verifiedEfforts,
			auditedVv: currRes.aggregate.totalAuditedVv,
			totalCostUsd: currRes.aggregate.totalCostUsd,
			firstPassGateRatePct: currRes.aggregate.firstPassGateRatePct,
			vvPerDollar: currRes.aggregate.vvPerDollar,
			yieldVvPer1mBillableTokens: currRes.aggregate.yieldVvPer1mBillableTokens,
			totalBillableTokens: currRes.aggregate.totalBillableTokens,
		},
		periodDeltas,
		hallOfFame,
		watercoolerAwards: {
			included: includeBlooper,
			badge: YEARBOOK_WATERCOOLER_BADGE,
			blooperAward,
		},
		generatedAtMs: nowMs,
	};

	const scrubbedCard = redactCrewPayload(baseCard, {
		sanitized,
		workspaceHashSeed: workspaceHash ?? undefined,
		nowMs,
	}).data;

	let renderedContent: string;
	if (format === 'json') {
		renderedContent = JSON.stringify(scrubbedCard, null, 2);
	} else if (format === 'svg') {
		renderedContent = renderYearbookSvg(scrubbedCard);
	} else {
		renderedContent = redactCrewText(renderYearbookMarkdown(scrubbedCard), {
			preserveNewlines: true,
		}).text;
	}

	return {
		...scrubbedCard,
		renderedContent,
	};
}
