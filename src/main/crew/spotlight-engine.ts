/**
 * Phase 2B: 5-Horizon Monotonic `CIS` Contribution Spotlight Engine (`spotlight-engine.ts`).
 *
 * 100% Electron-free (`src/main/crew/`) implementing board.md Post #17 & #18:
 * - Supports all 5 horizons (`day`, `week`, `month`, `quarter`, `year`) in both
 *   `rolling` (`1d/7d/30d/90d/365d`) and local-timezone `calendar` modes (`src/shared/localDay.ts`).
 * - Explicit honest empty states (`no_activity` / `unverified_activity_only`); never fabricates highlights.
 * - Strictly monotonic bounded `CIS` (`0..100`):
 *   - `standard_delivery`: `w_vv=0.45, w_effort=0.20, w_leverage=0.20, w_efficiency=0.15`
 *   - `gate_specialist`: `w_vv=0.0, w_effort=0.30, w_leverage=0.50, w_efficiency=0.20`
 *   - `CIS(c) = Math.max(CIS_standard(c), CIS_gate(c))` with profile-aligned efficiency medians
 *     (`deliveryYieldMedian` vs `leverageYieldMedian`) so `+0.1 VV` NEVER decreases CIS.
 *   - Saturating anti-farming leverage (`1 - exp(-x/k)` combined via noisy-OR).
 *   - Neutral `baseEff = 0.50` when `billableTokens <= 0` (board-only Tier B slices never get fake `1.00`).
 *   - Deterministic 7-level tie-breaking.
 *   - Returns Top #1 + `runnersUp` (`#2`, `#3`) + `pinHighlight` user override (non-VV-altering).
 * - Stage 1 (Default, `$0` tokens): Deterministic executive summary from winning INV-13 receipt.
 * - Stage 2 (Opt-in cached AI polish): Single-flight deduped, cached in `crew_highlight_cache`,
 *   fail-closed zero-tool `groomContext` (`os.tmpdir()`, `disableTools: true`, `requireDisabledTools: true`,
 *   refuses unless `agent.noToolsArgs?.length > 0`), `<untrusted_event_data>` XML fencing + closing-tag
 *   escape, numeric fidelity verification against Stage 1 receipt numbers, receipt-ID allowlist check,
 *   Markdown-image stripping, and `dlp-redactor.ts`.
 */

import * as crypto from 'crypto';
import { canonicalJson } from '../../shared/canonicalJson';
import {
	CREW_CIS_WEIGHT_PROFILES,
	CREW_CONTRIBUTION_HORIZONS,
	CREW_HORIZON_ROLLING_DAYS,
} from '../../shared/crew/constants';
import type {
	CrewCisWeightProfile,
	CrewContributionHighlight,
	CrewContributionHorizon,
	CrewContributionReceipt,
	CrewContributionRunnerUp,
	CrewContributionScoreBreakdown,
	CrewWindowMode,
} from '../../shared/crew/types';
import { formatCost, formatTokensCompact } from '../../shared/formatters';
import { startOfLocalDay, toLocalYmd } from '../../shared/localDay';
import { percentileOfSorted } from '../../shared/percentiles';
import { isRecord } from '../../shared/typeGuards';
import {
	fenceUntrustedEventData,
	invokeFailClosedZeroToolSynthesis,
	sanitizeBanterReply,
	type ZeroToolSynthesizer,
} from './banter-engine';
import type { CrewCacheDB } from './crew-cache-db';
import { round2, round4 } from './crew-math-utils';
import { redactCrewPayload } from './dlp-redactor';
import type { UnifiedContributionCandidate, UnifiedPersonaResult } from './unifier';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const SPOTLIGHT_RUBRIC_VERSION = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const TRAILING_90D_MS = 90 * DAY_MS;
const MIN_TRAILING_MEDIAN_SAMPLES = 5;
const CIS_TIE_EPSILON = 0.0001;

// ---------------------------------------------------------------------------
// Exported Types
// ---------------------------------------------------------------------------

export interface HorizonWindowBounds {
	horizon: CrewContributionHorizon;
	windowMode: CrewWindowMode;
	windowStartMs: number;
	windowEndMs: number;
	windowKey: string;
	timezone: string;
}

export interface TrailingYieldBaselines {
	deliverySampleCount: number;
	deliveryYieldMedian: number;
	leverageSampleCount: number;
	leverageYieldMedian: number;
}

export interface ScoredCandidate {
	candidate: UnifiedContributionCandidate;
	cisRaw: number;
	cisRounded: number;
	weightProfile: CrewCisWeightProfile;
	sVv: number;
	sEffort: number;
	sLeverage: number;
	sEfficiency: number;
	baseEffDelivery: number;
	baseEffLeverage: number;
	cisStandard: number;
	cisGate: number;
}

export interface ComputeSpotlightOptions {
	personaId: string;
	horizon: CrewContributionHorizon;
	windowMode?: CrewWindowMode;
	workspaceScopeKey?: string;
	sanitized?: boolean;
	allowAiPolish?: boolean;
	forceRefreshAi?: boolean;
	nowMs?: number;
	timezone?: string;
}

export interface SpotlightEngineOptions {
	cacheDb: CrewCacheDB;
	synthesizer?: ZeroToolSynthesizer | null;
}

// ---------------------------------------------------------------------------
// Window Resolution (Rolling & Local Calendar)
// ---------------------------------------------------------------------------

/**
 * Resolve `[windowStartMs, windowEndMs]` and deterministic `windowKey` for any
 * horizon (`day | week | month | quarter | year`) in `'rolling'` or local `'calendar'` mode.
 */
export function resolveHorizonWindow(
	horizon: CrewContributionHorizon,
	windowMode: CrewWindowMode = 'rolling',
	nowMs = Date.now(),
	timezone?: string
): HorizonWindowBounds {
	const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
	const ymd = toLocalYmd(nowMs);

	if (windowMode === 'rolling') {
		const days = CREW_HORIZON_ROLLING_DAYS[horizon];
		return {
			horizon,
			windowMode,
			windowStartMs: nowMs - days * DAY_MS,
			windowEndMs: nowMs,
			windowKey: `rolling:${horizon}:${ymd}`,
			timezone: tz,
		};
	}

	// Local-timezone calendar boundaries
	const d = new Date(nowMs);
	let startMs: number;
	let calKey: string;

	if (horizon === 'day') {
		startMs = startOfLocalDay(d);
		calKey = `cal:day:${ymd}`;
	} else if (horizon === 'week') {
		// ISO week starts on local Monday 00:00:00
		const localDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());
		const dayOfWeek = localDay.getDay(); // 0=Sun, 1=Mon, ...
		const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
		localDay.setDate(localDay.getDate() + diffToMonday);
		startMs = localDay.getTime();
		calKey = `cal:week:${toLocalYmd(localDay)}`;
	} else if (horizon === 'month') {
		const firstOfMonth = new Date(d.getFullYear(), d.getMonth(), 1);
		startMs = firstOfMonth.getTime();
		calKey = `cal:month:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
	} else if (horizon === 'quarter') {
		const quarterIndex = Math.floor(d.getMonth() / 3);
		const firstOfQuarter = new Date(d.getFullYear(), quarterIndex * 3, 1);
		startMs = firstOfQuarter.getTime();
		calKey = `cal:quarter:${d.getFullYear()}-Q${quarterIndex + 1}`;
	} else {
		const firstOfYear = new Date(d.getFullYear(), 0, 1);
		startMs = firstOfYear.getTime();
		calKey = `cal:year:${d.getFullYear()}`;
	}

	return {
		horizon,
		windowMode,
		windowStartMs: startMs,
		windowEndMs: nowMs,
		windowKey: calKey,
		timezone: tz,
	};
}

// ---------------------------------------------------------------------------
// Monotonic Bounded CIS Scoring Math (Post #18)
// ---------------------------------------------------------------------------

function sat(x: number, k: number): number {
	if (!Number.isFinite(x) || x <= 0 || k <= 0) return 0;
	return 1 - Math.exp(-x / k);
}

/**
 * Compute saturating anti-farming role leverage sub-score `S_leverage(c)` in `[0, 1]`
 * using `1 - exp(-x/k)` combined via noisy-OR.
 */
export function computeCandidateLeverageSubScore(
	signals: UnifiedContributionCandidate['domainSignals']
): number {
	const values: number[] = [];
	if (signals.vectorsBlocked && signals.vectorsBlocked > 0) {
		values.push(sat(signals.vectorsBlocked, 2.0));
	}
	if (signals.bloatCutUsd && signals.bloatCutUsd > 0) {
		values.push(sat(signals.bloatCutUsd, 2500.0));
	}
	if (signals.frictionRemoved && signals.frictionRemoved > 0) {
		values.push(sat(signals.frictionRemoved, 3.0));
	}
	if (signals.slicesVerified && signals.slicesVerified > 0) {
		values.push(sat(signals.slicesVerified, 4.0));
	}
	const archSignals = (signals.invariantsLocked ?? 0) + (signals.rootCausesResolved ?? 0);
	if (archSignals > 0) {
		values.push(sat(archSignals, 2.0));
	}
	if (signals.liveGlassProofs && signals.liveGlassProofs > 0) {
		values.push(sat(signals.liveGlassProofs, 3.0));
	}
	if (values.length === 0) return 0;
	const noisyOr = 1 - values.reduce((prod, s) => prod * (1 - s), 1);
	return Math.max(0, Math.min(1, noisyOr));
}

/**
 * Compute split trailing 90-day medians: `deliveryYieldMedian` (for `effectiveVv > 0` runs)
 * and `leverageYieldMedian` (for leverage-bearing runs), excluding `billableTokens <= 0`.
 */
export function computeTrailing90dYieldBaselines(
	allCandidates: readonly UnifiedContributionCandidate[],
	nowMs: number
): TrailingYieldBaselines {
	const cutoff = nowMs - TRAILING_90D_MS;
	const deliveryYields: number[] = [];
	const leverageYields: number[] = [];

	for (const c of allCandidates) {
		if (c.timestampMs < cutoff || c.timestampMs > nowMs) continue;
		if (c.billableTokens <= 0) continue;
		const billableM = Math.max(c.billableTokens, 1_000) / 1_000_000;
		if (c.effectiveVv > 0) {
			deliveryYields.push(c.effectiveVv / billableM);
		}
		const lev = computeCandidateLeverageSubScore(c.domainSignals);
		if (lev > 0) {
			leverageYields.push((lev * 10.0) / billableM);
		}
	}

	deliveryYields.sort((a, b) => a - b);
	leverageYields.sort((a, b) => a - b);

	return {
		deliverySampleCount: deliveryYields.length,
		deliveryYieldMedian:
			deliveryYields.length >= MIN_TRAILING_MEDIAN_SAMPLES
				? percentileOfSorted(deliveryYields, 50)
				: 0,
		leverageSampleCount: leverageYields.length,
		leverageYieldMedian:
			leverageYields.length >= MIN_TRAILING_MEDIAN_SAMPLES
				? percentileOfSorted(leverageYields, 50)
				: 0,
	};
}

/**
 * Compute strictly monotonic bounded `CIS(c) = Math.max(CIS_standard(c), CIS_gate(c))` in `[0, 100]`.
 *
 * Monotonicity proof:
 * - `CIS_standard` uses `sVv` and `baseEffDelivery` (both monotonically non-decreasing in `effectiveVv`).
 * - `CIS_gate` uses `w_vv = 0.0` and `baseEffLeverage` (completely independent of `effectiveVv`).
 * - Therefore `Math.max(CIS_standard, CIS_gate)` can NEVER decrease when `effectiveVv` increases.
 * - When `billableTokens <= 0`, BOTH `baseEffDelivery` and `baseEffLeverage` stay strictly neutral `0.50`.
 */
export function scoreContributionCandidate(
	c: UnifiedContributionCandidate,
	maxEffectiveVvInWindow: number,
	baselines: TrailingYieldBaselines
): ScoredCandidate {
	// 1. S_vv
	const vvNormAnchor = Math.max(10.0, maxEffectiveVvInWindow);
	const sVv =
		c.effectiveVv <= 0 ? 0.0 : Math.min(1.0, Math.log1p(c.effectiveVv) / Math.log1p(vvNormAnchor));

	// 2. S_effort
	let rawEffort = 0;
	if (c.hasVerifiedRelease) rawEffort += 0.4;
	if (c.hasCanonOrTeamLink) rawEffort += 0.3;
	if (c.isMultiPersonaEffort || c.milestoneId !== null) rawEffort += 0.2;
	if (c.isActiveOnTrackOrApproved) rawEffort += 0.1;
	const sEffort = Math.min(1.0, rawEffort);

	// 3. S_leverage
	const sLeverage = computeCandidateLeverageSubScore(c.domainSignals);

	// 4. S_efficiency (neutral 0.50 when billableTokens <= 0; split medians per profile)
	const retryFactor = 1.0 / (1.0 + 0.35 * Math.max(0, c.retryCount));

	let baseEffDelivery = 0.5;
	let baseEffLeverage = 0.5;

	if (c.billableTokens > 0) {
		const billableM = Math.max(c.billableTokens, 1_000) / 1_000_000;
		if (c.effectiveVv <= 0) {
			// Paid zero-VV contributions have zero delivery efficiency regardless of sample count,
			// preserving strict monotonicity when a candidate transitions from 0 VV to >0 VV and
			// activates the 5-sample delivery baseline (leverage work is scored by CIS_gate).
			baseEffDelivery = 0;
		} else if (
			baselines.deliverySampleCount >= MIN_TRAILING_MEDIAN_SAMPLES &&
			baselines.deliveryYieldMedian > 0
		) {
			const candDeliveryYield = c.effectiveVv / billableM;
			baseEffDelivery = Math.max(
				0,
				Math.min(1, candDeliveryYield / baselines.deliveryYieldMedian / 2.0)
			);
		}
		if (sLeverage <= 0) {
			baseEffLeverage = 0;
		} else if (
			baselines.leverageSampleCount >= MIN_TRAILING_MEDIAN_SAMPLES &&
			baselines.leverageYieldMedian > 0
		) {
			const candLeverageYield = (sLeverage * 10.0) / billableM;
			baseEffLeverage = Math.max(
				0,
				Math.min(1, candLeverageYield / baselines.leverageYieldMedian / 2.0)
			);
		}
	}

	const sEffDelivery = baseEffDelivery * retryFactor;
	const sEffLeverage = baseEffLeverage * retryFactor;

	const stdW = CREW_CIS_WEIGHT_PROFILES.standard_delivery;
	const gateW = CREW_CIS_WEIGHT_PROFILES.gate_specialist;

	const cisStandard =
		100.0 *
		(stdW.vv * sVv +
			stdW.effort * sEffort +
			stdW.leverage * sLeverage +
			stdW.efficiency * sEffDelivery);
	const cisGate =
		100.0 *
		(gateW.vv * sVv +
			gateW.effort * sEffort +
			gateW.leverage * sLeverage +
			gateW.efficiency * sEffLeverage);

	const useStandard = cisStandard >= cisGate;
	const cisRaw = Math.max(0, Math.min(100, useStandard ? cisStandard : cisGate));

	return {
		candidate: c,
		cisRaw,
		cisRounded: round4(cisRaw),
		weightProfile: useStandard ? 'standard_delivery' : 'gate_specialist',
		sVv: round4(sVv),
		sEffort: round4(sEffort),
		sLeverage: round4(sLeverage),
		sEfficiency: round4(useStandard ? sEffDelivery : sEffLeverage),
		baseEffDelivery: round4(baseEffDelivery),
		baseEffLeverage: round4(baseEffLeverage),
		cisStandard: round4(cisStandard),
		cisGate: round4(cisGate),
	};
}

/**
 * Deterministic 7-level strict total order comparator for scored candidates.
 * Returns `{ cmp, tieBreaker }` so the winning receipt can disclose any tie-breaker used.
 */
export function compareScoredCandidates(
	a: ScoredCandidate,
	b: ScoredCandidate
): { cmp: number; tieBreaker: string | null } {
	// 1. Higher round4(CIS)
	if (Math.abs(a.cisRounded - b.cisRounded) > CIS_TIE_EPSILON) {
		return { cmp: b.cisRounded - a.cisRounded, tieBreaker: null };
	}
	// 2. Higher effectiveVv
	if (a.candidate.effectiveVv !== b.candidate.effectiveVv) {
		return { cmp: b.candidate.effectiveVv - a.candidate.effectiveVv, tieBreaker: 'effective_vv' };
	}
	// 3. Verified release linkage
	if (a.candidate.hasVerifiedRelease !== b.candidate.hasVerifiedRelease) {
		return {
			cmp: a.candidate.hasVerifiedRelease ? -1 : 1,
			tieBreaker: 'verified_release',
		};
	}
	// 4. Lower retryCount
	if (a.candidate.retryCount !== b.candidate.retryCount) {
		return {
			cmp: a.candidate.retryCount - b.candidate.retryCount,
			tieBreaker: 'lower_retry_count',
		};
	}
	// 5. Lower billableTokens
	if (a.candidate.billableTokens !== b.candidate.billableTokens) {
		return {
			cmp: a.candidate.billableTokens - b.candidate.billableTokens,
			tieBreaker: 'lower_billable_tokens',
		};
	}
	// 6. More recent timestampMs
	if (a.candidate.timestampMs !== b.candidate.timestampMs) {
		return { cmp: b.candidate.timestampMs - a.candidate.timestampMs, tieBreaker: 'more_recent' };
	}
	// 7. Lexicographically ascending candidateId
	return {
		cmp: a.candidate.candidateId.localeCompare(b.candidate.candidateId),
		tieBreaker: 'canonical_id',
	};
}

// ---------------------------------------------------------------------------
// Receipt & Stage 1 Deterministic Copy Helpers
// ---------------------------------------------------------------------------

function buildReceipt(c: UnifiedContributionCandidate): CrewContributionReceipt {
	return {
		receiptId: c.candidateId,
		sourceTier: c.sourceTier,
		sourceKind: c.sourceKind,
		effortId: c.effortId,
		effortTitle: c.effortTitle,
		projectName: c.workspaceLabel,
		runId: c.runId,
		statId: c.statId,
		flashmobSlug: c.flashmobSlug,
		postNumber: c.postNumber,
		sliceId: c.sliceId,
		milestoneId: c.milestoneId,
		releaseVersion: c.releaseVersion,
		commitSha: c.commitSha,
		vvAwarded: round4(c.effectiveVv),
		vvTier: c.vvTier,
		tokensUsed: {
			input: c.tokensInput,
			output: c.tokensOutput,
			cacheRead: c.tokensCacheRead,
			cacheWrite: c.tokensCacheWrite,
			billable: c.billableTokens,
		},
		costUsd: c.costUsd !== null ? round4(c.costUsd) : null,
		retryCount: c.retryCount,
		gatePassed: c.gatePassed,
		acceptedBy: c.acceptedBy,
		checkerHandle: c.checkerHandle,
		vibesSealVerified: c.vibesSealVerified,
		domainSignals: { ...c.domainSignals },
		timestampMs: c.timestampMs,
		evidenceSnippet: c.evidenceSnippet,
	};
}

function buildDeterministicCopy(scored: ScoredCandidate): {
	title: string;
	summary: string;
	whyItMattered: string;
} {
	const c = scored.candidate;
	const sig = c.domainSignals;
	const leverageParts: string[] = [];
	if (sig.vectorsBlocked) leverageParts.push(`blocked ${sig.vectorsBlocked} attack vectors`);
	if (sig.bloatCutUsd) leverageParts.push(`cut $${Math.round(sig.bloatCutUsd)} bloat`);
	if (sig.frictionRemoved) leverageParts.push(`removed ${sig.frictionRemoved} UX friction items`);
	if (sig.slicesVerified) leverageParts.push(`verified ${sig.slicesVerified} slices`);
	if (sig.invariantsLocked) leverageParts.push(`locked ${sig.invariantsLocked} invariants`);
	if (sig.rootCausesResolved) leverageParts.push(`resolved ${sig.rootCausesResolved} root causes`);
	if (sig.liveGlassProofs) leverageParts.push(`shipped ${sig.liveGlassProofs} live glass proofs`);

	const tokenText =
		c.billableTokens > 0
			? `${formatTokensCompact(c.billableTokens)} billable tokens`
			: 'board-only receipt';
	const costText = c.costUsd !== null ? ` (${formatCost(c.costUsd)})` : '';
	const releasePart = c.releaseVersion ? ` via release ${c.releaseVersion}` : '';
	const scopeTag = c.sliceId ? ` (${c.sliceId})` : c.milestoneId ? ` (${c.milestoneId})` : '';

	if (scored.weightProfile === 'gate_specialist' && leverageParts.length > 0) {
		const lead = leverageParts.join(' and ');
		const title = `${lead[0].toUpperCase()}${lead.slice(1)} on ${c.effortTitle}`;
		const summary = `${title}${scopeTag} with ${c.retryCount} retries, ${tokenText}${costText}.`;
		const whyItMattered = `Gate specialist impact (CIS ${round2(scored.cisRaw)}) backed by verified receipt ${c.candidateId}.`;
		return { title, summary, whyItMattered };
	}

	const vvPart = c.effectiveVv > 0 ? `+${c.effectiveVv.toFixed(1)} VV` : 'Board-approved slice';
	const title = `${vvPart} on ${c.effortTitle}${scopeTag}`;
	const summary = `Delivered ${vvPart} on '${c.effortTitle}'${releasePart} with ${c.retryCount === 0 ? 'clean first-pass gate' : `${c.retryCount} retries`}, ${tokenText}${costText}.`;
	const whyItMattered =
		leverageParts.length > 0
			? `Combined delivery value with ${leverageParts.join(', ')} (CIS ${round2(scored.cisRaw)}).`
			: `Top-ranked verified contribution in window (CIS ${round2(scored.cisRaw)}, receipt ${c.candidateId}).`;

	return { title, summary, whyItMattered };
}

// ---------------------------------------------------------------------------
// Stage 2 Numeric Fidelity & Receipt-ID Allowlist Verification
// ---------------------------------------------------------------------------

/**
 * Extract all allowed numeric values from a winning `CrewContributionReceipt` + `CIS` score
 * so Stage 2 AI prose can be checked for zero hallucinated/drifted numbers.
 */
function buildAllowedNumericSet(receipt: CrewContributionReceipt, cisScore: number): Set<number> {
	const allowed = new Set<number>([0, 1, 2, 3]); // structural ordinals/zero allowed
	const addNum = (n: number | null | undefined): void => {
		if (typeof n !== 'number' || !Number.isFinite(n)) return;
		allowed.add(n);
		allowed.add(Math.round(n));
		allowed.add(round2(n));
		allowed.add(Number(n.toFixed(1)));
	};

	addNum(receipt.vvAwarded);
	addNum(receipt.costUsd);
	addNum(receipt.retryCount);
	addNum(receipt.postNumber);
	addNum(receipt.statId);
	addNum(cisScore);
	addNum(receipt.tokensUsed.input);
	addNum(receipt.tokensUsed.output);
	addNum(receipt.tokensUsed.cacheRead);
	addNum(receipt.tokensUsed.cacheWrite);
	addNum(receipt.tokensUsed.billable);
	if (receipt.tokensUsed.billable >= 1_000) {
		addNum(Math.round(receipt.tokensUsed.billable / 1_000));
		addNum(Number((receipt.tokensUsed.billable / 1_000).toFixed(1)));
	}
	if (receipt.tokensUsed.billable >= 1_000_000) {
		addNum(Number((receipt.tokensUsed.billable / 1_000_000).toFixed(1)));
	}
	for (const val of Object.values(receipt.domainSignals)) {
		addNum(val);
	}
	// Numbers inside releaseVersion or sliceId (e.g. v0.9.0, P2-A)
	for (const tag of [receipt.releaseVersion, receipt.sliceId, receipt.milestoneId]) {
		if (!tag) continue;
		for (const m of tag.matchAll(/\d+(?:\.\d+)?/g)) {
			addNum(Number(m[0]));
		}
	}

	return allowed;
}

function matchesExpectedNumeric(
	observed: number,
	expected: number | null | undefined,
	tolerance = 0.05
): boolean {
	if (typeof expected !== 'number' || !Number.isFinite(expected)) return false;
	const candidates = [
		expected,
		Math.round(expected),
		round2(expected),
		Number(expected.toFixed(1)),
	];
	return candidates.some((c) => Math.abs(c - observed) <= tolerance);
}

function matchesExpectedTokenCount(
	observed: number,
	unitSuffix: string | undefined,
	candidates: ReadonlyArray<number>
): boolean {
	const suffix = (unitSuffix ?? '').toLowerCase();
	for (const rawTok of candidates) {
		if (!Number.isFinite(rawTok) || rawTok < 0) continue;
		if (!suffix) {
			if (Math.abs(rawTok - observed) <= 0.05) return true;
			continue;
		}
		const divisor = suffix === 'k' ? 1_000 : suffix === 'm' ? 1_000_000 : 1_000_000_000;
		const scaled = rawTok / divisor;
		if (
			Math.abs(scaled - observed) <= 0.05 ||
			Math.abs(Math.round(scaled) - observed) <= 0.05 ||
			Math.abs(Number(scaled.toFixed(1)) - observed) <= 0.05
		) {
			return true;
		}
	}
	return false;
}

function parseFormattedNumberToken(raw: string): number {
	return Number(raw.replace(/,/g, ''));
}

/**
 * Verify every numeric literal in AI prose matches a number grounded in the Stage 1 receipt,
 * AND validate each metric-tagged claim (VV, `$`/USD cost, CIS, tokens, retries, turns/tasks,
 * domain signals, post numbers) against its OWN receipt metric so swapped numbers like
 * `1.25 VV` and `$14.5` when the receipt has `14.5 VV` and `$1.25` are rejected.
 */
export function verifyStage2NumericFidelity(
	aiTexts: readonly string[],
	receipt: CrewContributionReceipt,
	cisScore: number
): boolean {
	const allowed = buildAllowedNumericSet(receipt, cisScore);
	const allowedList = Array.from(allowed);
	const numPat = '(\\d+(?:,\\d{3})*(?:\\.\\d+)?)';

	const vvSuffixRe = new RegExp(`(?:[+-]\\s*)?${numPat}\\s*(?:vvu|vv)\\b`, 'gi');
	const vvPrefixRe = new RegExp(`\\b(?:vvu|vv)\\s*[:=]?\\s*(?:[+-]\\s*)?${numPat}\\b`, 'gi');
	const dollarRe = new RegExp(`\\$\\s*${numPat}(?:\\s*(?:usd|dollars?))?\\b`, 'gi');
	const usdSuffixRe = new RegExp(`\\b${numPat}\\s*(?:usd|dollars?)\\b`, 'gi');
	const costPrefixRe = new RegExp(`\\b(?:usd|cost)\\s*[:=]?\\s*\\$?\\s*${numPat}\\b`, 'gi');
	const cisPrefixRe = new RegExp(`\\bcis(?:\\s+score)?(?:\\s+of)?\\s*[:=]?\\s*${numPat}\\b`, 'gi');
	const cisSuffixRe = new RegExp(`\\b${numPat}\\s*cis\\b`, 'gi');
	const tokenRe = new RegExp(
		`\\b${numPat}\\s*([kKmMbB])?\\s*(billable|input|output|cache\\s+read|cache\\s+write|cached?)?\\s*(?:tokens?|toks?)\\b`,
		'gi'
	);
	const retrySuffixRe = new RegExp(`\\b${numPat}\\s*retr(?:y|ies)\\b`, 'gi');
	const retryPrefixRe = new RegExp(`\\bretr(?:y|ies)\\s*[:=]?\\s*${numPat}\\b`, 'gi');
	const turnRe = new RegExp(`\\b${numPat}\\s*turns?\\b|\\bturn\\s*#?\\s*${numPat}\\b`, 'gi');
	const taskRe = new RegExp(`\\b${numPat}\\s*(?:tasks?|runs?)\\b`, 'gi');
	const postRe = new RegExp(`\\bpost\\s*#?\\s*${numPat}\\b`, 'gi');
	const vectorsRe = new RegExp(`\\b${numPat}\\s*(?:attack\\s+)?vectors?\\b`, 'gi');
	const slicesRe = new RegExp(`\\b${numPat}\\s*slices?\\b`, 'gi');
	const invariantsRe = new RegExp(`\\b${numPat}\\s*invariants?\\b`, 'gi');
	const rootCausesRe = new RegExp(`\\b${numPat}\\s*root\\s+causes?\\b`, 'gi');
	const frictionRe = new RegExp(`\\b${numPat}\\s*(?:ux\\s+)?friction\\b`, 'gi');
	const proofsRe = new RegExp(`\\b${numPat}\\s*(?:live\\s+glass\\s+)?proofs?\\b`, 'gi');
	const bareNumberRe = /\b\d+(?:,\d{3})*(?:\.\d+)?\b/g;

	const checkMoneyMatch = (
		text: string,
		rawVal: string,
		matchIdx: number,
		matchLen: number
	): boolean => {
		const val = parseFormattedNumberToken(rawVal);
		if (!Number.isFinite(val)) return false;
		const contextWindow = text
			.slice(Math.max(0, matchIdx - 24), Math.min(text.length, matchIdx + matchLen + 24))
			.toLowerCase();
		if (/\bbloat\b/.test(contextWindow)) {
			return matchesExpectedNumeric(val, receipt.domainSignals.bloatCutUsd);
		}
		if (
			/\b(?:cut|saved?|savings?)\b/.test(contextWindow) &&
			typeof receipt.domainSignals.bloatCutUsd === 'number' &&
			receipt.domainSignals.bloatCutUsd > 0 &&
			matchesExpectedNumeric(val, receipt.domainSignals.bloatCutUsd)
		) {
			return true;
		}
		return matchesExpectedNumeric(val, receipt.costUsd);
	};

	for (const text of aiTexts) {
		// 1. VV claims must match receipt.vvAwarded
		for (const re of [vvSuffixRe, vvPrefixRe]) {
			re.lastIndex = 0;
			for (const m of text.matchAll(re)) {
				const val = parseFormattedNumberToken(m[1]);
				if (!matchesExpectedNumeric(val, receipt.vvAwarded)) return false;
			}
		}

		// 2. Cost / currency claims must match receipt.costUsd (or bloatCutUsd when explicitly bloat/savings)
		for (const re of [dollarRe, usdSuffixRe, costPrefixRe]) {
			re.lastIndex = 0;
			for (const m of text.matchAll(re)) {
				if (!checkMoneyMatch(text, m[1], m.index ?? 0, m[0].length)) return false;
			}
		}

		// 3. CIS score claims must match cisScore
		for (const re of [cisPrefixRe, cisSuffixRe]) {
			re.lastIndex = 0;
			for (const m of text.matchAll(re)) {
				const val = parseFormattedNumberToken(m[1]);
				if (!matchesExpectedNumeric(val, cisScore)) return false;
			}
		}

		// 4. Token claims must match their corresponding token bucket
		tokenRe.lastIndex = 0;
		for (const m of text.matchAll(tokenRe)) {
			const val = parseFormattedNumberToken(m[1]);
			const unit = m[2];
			const qualifier = (m[3] ?? '').trim().toLowerCase();
			let bucketCandidates: number[];
			if (qualifier === 'billable') {
				bucketCandidates = [receipt.tokensUsed.billable];
			} else if (qualifier === 'input') {
				bucketCandidates = [receipt.tokensUsed.input];
			} else if (qualifier === 'output') {
				bucketCandidates = [receipt.tokensUsed.output];
			} else if (qualifier === 'cache read') {
				bucketCandidates = [receipt.tokensUsed.cacheRead];
			} else if (qualifier === 'cache write') {
				bucketCandidates = [receipt.tokensUsed.cacheWrite];
			} else if (qualifier.startsWith('cache')) {
				bucketCandidates = [receipt.tokensUsed.cacheRead, receipt.tokensUsed.cacheWrite];
			} else {
				bucketCandidates = [
					receipt.tokensUsed.billable,
					receipt.tokensUsed.input,
					receipt.tokensUsed.output,
					receipt.tokensUsed.cacheRead,
					receipt.tokensUsed.cacheWrite,
				];
			}
			if (!matchesExpectedTokenCount(val, unit, bucketCandidates)) return false;
		}

		// 5. Retry claims must match receipt.retryCount
		for (const re of [retrySuffixRe, retryPrefixRe]) {
			re.lastIndex = 0;
			for (const m of text.matchAll(re)) {
				const val = parseFormattedNumberToken(m[1]);
				if (!matchesExpectedNumeric(val, receipt.retryCount)) return false;
			}
		}

		// 6. Turns / tasks claims: receipt has no turn count and represents a single receipt (1 task/run)
		turnRe.lastIndex = 0;
		if (turnRe.test(text)) {
			return false;
		}
		taskRe.lastIndex = 0;
		for (const m of text.matchAll(taskRe)) {
			const val = parseFormattedNumberToken(m[1]);
			if (Math.abs(val - 1) > 0.001) return false;
		}

		// 7. Post number & domain signal claims must match their own fields
		postRe.lastIndex = 0;
		for (const m of text.matchAll(postRe)) {
			const val = parseFormattedNumberToken(m[1]);
			if (!matchesExpectedNumeric(val, receipt.postNumber)) return false;
		}
		const signalChecks: Array<[RegExp, number | undefined]> = [
			[vectorsRe, receipt.domainSignals.vectorsBlocked],
			[slicesRe, receipt.domainSignals.slicesVerified],
			[invariantsRe, receipt.domainSignals.invariantsLocked],
			[rootCausesRe, receipt.domainSignals.rootCausesResolved],
			[frictionRe, receipt.domainSignals.frictionRemoved],
			[proofsRe, receipt.domainSignals.liveGlassProofs],
		];
		for (const [re, expected] of signalChecks) {
			re.lastIndex = 0;
			for (const m of text.matchAll(re)) {
				const val = parseFormattedNumberToken(m[1]);
				if (!matchesExpectedNumeric(val, expected)) return false;
			}
		}

		// 8. Global bare-number fidelity check (zero ungrounded numbers anywhere)
		bareNumberRe.lastIndex = 0;
		for (const match of text.matchAll(bareNumberRe)) {
			const val = parseFormattedNumberToken(match[0]);
			if (!Number.isFinite(val)) return false;
			const matched = allowedList.some((a) => Math.abs(a - val) <= 0.05);
			if (!matched) {
				return false;
			}
		}
	}
	return true;
}

// ---------------------------------------------------------------------------
// CrewSpotlightEngine
// ---------------------------------------------------------------------------

export class CrewSpotlightEngine {
	private readonly cacheDb: CrewCacheDB;
	private readonly synthesizer: ZeroToolSynthesizer | null;
	private readonly inflightAi = new Map<
		string,
		Promise<{ highlight: CrewContributionHighlight; stale: boolean }>
	>();

	constructor(options: SpotlightEngineOptions) {
		this.cacheDb = options.cacheDb;
		this.synthesizer = options.synthesizer ?? null;
	}

	/**
	 * Pin or clear a specific verified candidate for `(personaId, horizon)` in `crew_highlight_cache`.
	 * Strictly non-VV-altering.
	 */
	pinHighlight(
		personaId: string,
		horizon: CrewContributionHorizon,
		candidateId: string | null,
		options: {
			windowMode?: CrewWindowMode;
			workspaceScopeKey?: string;
			nowMs?: number;
		} = {}
	): void {
		const windowMode = options.windowMode ?? 'rolling';
		const workspaceScope = options.workspaceScopeKey?.trim() || 'all';
		const nowMs = options.nowMs ?? Date.now();
		const bounds = resolveHorizonWindow(horizon, windowMode, nowMs);
		const existing = this.cacheDb.getHighlightCache({
			personaId,
			horizon,
			windowMode,
			workspaceScope,
			windowKey: bounds.windowKey,
		});

		this.cacheDb.upsertHighlightCache({
			personaId,
			horizon,
			windowMode,
			workspaceScope,
			windowKey: bounds.windowKey,
			fingerprintHash: existing?.fingerprintHash ?? 'pinned-override',
			rubricVersion: SPOTLIGHT_RUBRIC_VERSION,
			deterministicPayloadJson: existing?.deterministicPayloadJson ?? '{}',
			aiNarrativeJson: existing?.aiNarrativeJson ?? null,
			aiModelUsed: existing?.aiModelUsed ?? null,
			pinned: candidateId !== null && candidateId.trim().length > 0,
			pinnedCandidateId: candidateId?.trim() || null,
			computedAtMs: nowMs,
		});
	}

	/**
	 * Compute all 5 horizons (`day`, `week`, `month`, `quarter`, `year`) for a persona.
	 */
	async computeAllHorizons(
		personaData: UnifiedPersonaResult | null | undefined,
		options: Omit<ComputeSpotlightOptions, 'horizon'>
	): Promise<Record<CrewContributionHorizon, CrewContributionHighlight>> {
		const out = {} as Record<CrewContributionHorizon, CrewContributionHighlight>;
		for (const horizon of CREW_CONTRIBUTION_HORIZONS) {
			out[horizon] = await this.computeHighlight(personaData, { ...options, horizon });
		}
		return out;
	}

	/**
	 * Compute the Most Important Contribution highlight for one horizon using Stage 1
	 * deterministic monotonic CIS and optional cached fail-closed Stage 2 AI polish.
	 */
	async computeHighlight(
		personaData: UnifiedPersonaResult | null | undefined,
		options: ComputeSpotlightOptions
	): Promise<CrewContributionHighlight> {
		return this.computeHighlightInternal(personaData, options, false);
	}

	private async computeHighlightInternal(
		personaData: UnifiedPersonaResult | null | undefined,
		options: ComputeSpotlightOptions,
		skipCacheWrite: boolean
	): Promise<CrewContributionHighlight> {
		const nowMs = options.nowMs ?? Date.now();
		const windowMode = options.windowMode ?? 'rolling';
		const workspaceScope = options.workspaceScopeKey?.trim() || 'all';
		const sanitized = options.sanitized ?? false;
		const bounds = resolveHorizonWindow(options.horizon, windowMode, nowMs, options.timezone);

		const allCandidates = (personaData?.candidates ?? []).filter(
			(c) =>
				c.gatePassed && (c.effectiveVv > 0 || computeCandidateLeverageSubScore(c.domainSignals) > 0)
		);
		const unverifiedAll = personaData?.unverifiedEvents ?? [];

		const inWindowCandidates = allCandidates.filter(
			(c) => c.timestampMs >= bounds.windowStartMs && c.timestampMs <= bounds.windowEndMs
		);
		const inWindowUnverified = unverifiedAll.filter(
			(u) => u.timestampMs >= bounds.windowStartMs && u.timestampMs <= bounds.windowEndMs
		);
		const unverifiedRunsCount = inWindowUnverified.length;
		const unverifiedTokens = inWindowUnverified.reduce((sum, u) => sum + u.tokensTotal, 0);

		// Empty-window honesty: NEVER fabricate highlights
		if (inWindowCandidates.length === 0) {
			const nearestVerifiedHorizon = this.findNearestVerifiedHorizon(
				allCandidates,
				options.horizon,
				windowMode,
				nowMs,
				options.timezone
			);
			const status = unverifiedRunsCount > 0 ? 'unverified_activity_only' : 'no_activity';
			const summary =
				status === 'unverified_activity_only'
					? `No verified contribution in this ${options.horizon} window (${unverifiedRunsCount} unverified runs).${nearestVerifiedHorizon ? ` Latest verified highlight is in the ${nearestVerifiedHorizon} window.` : ''}`
					: `No verified contribution in this ${options.horizon} window.${nearestVerifiedHorizon ? ` Latest verified highlight is in the ${nearestVerifiedHorizon} window.` : ''}`;

			return {
				personaId: options.personaId,
				horizon: options.horizon,
				windowMode,
				windowStartMs: bounds.windowStartMs,
				windowEndMs: bounds.windowEndMs,
				timezone: bounds.timezone,
				status,
				candidateId: null,
				title:
					status === 'unverified_activity_only'
						? 'Unverified Activity Only'
						: 'No Verified Activity',
				effortTitle: null,
				summary,
				whyItMattered: 'Only gate-verified contributions qualify for the Spotlight.',
				cisScore: null,
				weightProfile: null,
				scoreBreakdown: null,
				receipt: null,
				runnersUp: [],
				pinned: false,
				pinnedCandidateId: null,
				narrativeSource: 'deterministic',
				aiModelUsed: null,
				fingerprintHash: null,
				computedAtMs: nowMs,
				unverifiedRunsCount,
				unverifiedTokens,
				nearestVerifiedHorizon,
				sampleNote: null,
			};
		}

		// Stage 1: Deterministic Monotonic CIS scoring
		const baselines = computeTrailing90dYieldBaselines(allCandidates, nowMs);
		const maxVv = inWindowCandidates.reduce((m, c) => Math.max(m, c.effectiveVv), 0);
		const scoredList = inWindowCandidates.map((c) =>
			scoreContributionCandidate(c, maxVv, baselines)
		);
		scoredList.sort((a, b) => compareScoredCandidates(a, b).cmp);

		// Check persisted pin override (non-VV-altering)
		const cachedRow = this.cacheDb.getHighlightCache({
			personaId: options.personaId,
			horizon: options.horizon,
			windowMode,
			workspaceScope,
			windowKey: bounds.windowKey,
		});

		let pinned = false;
		let pinnedCandidateId: string | null = null;
		let hasUnresolvedPersistedPin = false;
		let winner = scoredList[0];
		let remainder = scoredList.slice(1);

		if (cachedRow?.pinned && cachedRow.pinnedCandidateId) {
			const pinnedIdx = scoredList.findIndex(
				(s) => s.candidate.candidateId === cachedRow.pinnedCandidateId
			);
			if (pinnedIdx >= 0) {
				pinned = true;
				pinnedCandidateId = cachedRow.pinnedCandidateId;
				winner = scoredList[pinnedIdx];
				remainder = scoredList.filter((_, idx) => idx !== pinnedIdx);
			} else {
				// Preserve persisted pin state when the caller's candidate snapshot does not contain the newer pin.
				hasUnresolvedPersistedPin = true;
			}
		}

		const tieBreakerUsed =
			remainder.length > 0 ? compareScoredCandidates(winner, remainder[0]).tieBreaker : null;

		const scoreBreakdown: CrewContributionScoreBreakdown = {
			totalCis: round2(winner.cisRaw),
			weightProfile: winner.weightProfile,
			sVv: winner.sVv,
			sEffort: winner.sEffort,
			sLeverage: winner.sLeverage,
			sEfficiency: winner.sEfficiency,
			candidateCountInWindow: scoredList.length,
			tieBreakerUsed,
		};

		const winningReceipt = buildReceipt(winner.candidate);
		const runnersUp: CrewContributionRunnerUp[] = remainder.slice(0, 2).map((s, idx) => ({
			rank: (idx + 2) as 2 | 3,
			candidateId: s.candidate.candidateId,
			title: buildDeterministicCopy(s).title,
			cisScore: round2(s.cisRaw),
			weightProfile: s.weightProfile,
			vvAwarded: round4(s.candidate.effectiveVv),
			receipt: buildReceipt(s.candidate),
		}));

		const deterministicCopy = buildDeterministicCopy(winner);
		const fingerprintHash = crypto
			.createHash('sha256')
			.update(
				canonicalJson({
					rubricVersion: SPOTLIGHT_RUBRIC_VERSION,
					winnerId: winner.candidate.candidateId,
					receiptId: winningReceipt.receiptId,
					title: deterministicCopy.title,
					effortTitle: winningReceipt.effortTitle,
					projectName: winningReceipt.projectName,
					cis: winner.cisRounded,
					vv: winningReceipt.vvAwarded,
					billable: winningReceipt.tokensUsed.billable,
					cost: winningReceipt.costUsd,
					retryCount: winningReceipt.retryCount,
					releaseVersion: winningReceipt.releaseVersion,
					signals: winningReceipt.domainSignals,
					evidenceSnippet: winningReceipt.evidenceSnippet,
					pinnedCandidateId,
				})
			)
			.digest('hex')
			.slice(0, 24);

		const baseHighlight: CrewContributionHighlight = {
			personaId: options.personaId,
			horizon: options.horizon,
			windowMode,
			windowStartMs: bounds.windowStartMs,
			windowEndMs: bounds.windowEndMs,
			timezone: bounds.timezone,
			status: 'verified_highlight',
			candidateId: winner.candidate.candidateId,
			title: deterministicCopy.title,
			effortTitle: winningReceipt.effortTitle,
			summary: deterministicCopy.summary,
			whyItMattered: deterministicCopy.whyItMattered,
			cisScore: round2(winner.cisRaw),
			weightProfile: winner.weightProfile,
			scoreBreakdown,
			receipt: winningReceipt,
			runnersUp,
			pinned,
			pinnedCandidateId,
			narrativeSource: 'deterministic',
			aiModelUsed: null,
			fingerprintHash,
			computedAtMs: nowMs,
			unverifiedRunsCount,
			unverifiedTokens,
			nearestVerifiedHorizon: null,
			sampleNote: scoredList.length === 1 ? 'single_candidate_in_window' : null,
		};

		// Check cache for existing Stage 2 AI polish with matching fingerprintHash
		const canUseCachedAi =
			options.allowAiPolish === true &&
			options.forceRefreshAi !== true &&
			cachedRow !== null &&
			cachedRow.fingerprintHash === fingerprintHash &&
			cachedRow.rubricVersion === SPOTLIGHT_RUBRIC_VERSION &&
			cachedRow.aiNarrativeJson !== null;

		if (canUseCachedAi && cachedRow.aiNarrativeJson) {
			try {
				const rawParsed: unknown = JSON.parse(cachedRow.aiNarrativeJson);
				if (isRecord(rawParsed)) {
					const parsed = rawParsed as {
						title?: unknown;
						summary?: unknown;
						whyItMattered?: unknown;
					};
					if (
						typeof parsed.title === 'string' &&
						parsed.title &&
						typeof parsed.summary === 'string' &&
						parsed.summary &&
						typeof parsed.whyItMattered === 'string' &&
						parsed.whyItMattered
					) {
						return this.finalizeHighlight(
							{
								...baseHighlight,
								title: parsed.title,
								summary: parsed.summary,
								whyItMattered: parsed.whyItMattered,
								narrativeSource: 'ai_cached',
								aiModelUsed: cachedRow.aiModelUsed,
							},
							sanitized,
							winner.candidate.workspaceHash,
							nowMs
						);
					}
				}
			} catch {
				// Fall through to Stage 1 / fresh Stage 2
			}
		}

		// Persist Stage 1 deterministic snapshot unless this is a non-writing stale fallback
		// or a newer persisted pin is absent from this request's candidate snapshot.
		if (!skipCacheWrite && !hasUnresolvedPersistedPin) {
			this.cacheDb.upsertHighlightCache({
				personaId: options.personaId,
				horizon: options.horizon,
				windowMode,
				workspaceScope,
				windowKey: bounds.windowKey,
				fingerprintHash,
				rubricVersion: SPOTLIGHT_RUBRIC_VERSION,
				deterministicPayloadJson: JSON.stringify(deterministicCopy),
				aiNarrativeJson:
					cachedRow?.fingerprintHash === fingerprintHash ? cachedRow.aiNarrativeJson : null,
				aiModelUsed: cachedRow?.fingerprintHash === fingerprintHash ? cachedRow.aiModelUsed : null,
				pinned,
				pinnedCandidateId,
				computedAtMs: nowMs,
			});
		}

		if (options.allowAiPolish !== true || skipCacheWrite || hasUnresolvedPersistedPin) {
			return this.finalizeHighlight(
				baseHighlight,
				sanitized,
				winner.candidate.workspaceHash,
				nowMs
			);
		}

		// Stage 2: Opt-in cached AI polish with single-flight dedup & fail-closed zero-tool synthesis
		const flightKey = `${options.personaId}:${options.horizon}:${windowMode}:${workspaceScope}:${bounds.windowKey}:${fingerprintHash}`;
		const existingFlight = this.inflightAi.get(flightKey);
		if (existingFlight) {
			const shared = await existingFlight;
			if (shared.stale) {
				// Non-writing fallback so a stale candidate snapshot never overwrites a newer pin in cacheDb.
				return this.computeHighlightInternal(
					personaData,
					{ ...options, allowAiPolish: false },
					true
				);
			}
			const mergedShared: CrewContributionHighlight =
				shared.highlight.narrativeSource === 'ai_cached'
					? {
							...baseHighlight,
							title: shared.highlight.title,
							summary: shared.highlight.summary,
							whyItMattered: shared.highlight.whyItMattered,
							narrativeSource: shared.highlight.narrativeSource,
							aiModelUsed: shared.highlight.aiModelUsed,
						}
					: baseHighlight;
			return this.finalizeHighlight(mergedShared, sanitized, winner.candidate.workspaceHash, nowMs);
		}

		const promise = this.runStage2AiPolish(
			baseHighlight,
			winningReceipt,
			bounds.windowKey,
			workspaceScope,
			fingerprintHash,
			pinned,
			pinnedCandidateId,
			nowMs
		);
		this.inflightAi.set(flightKey, promise);
		try {
			const result = await promise;
			if (result.stale) {
				// Non-writing fallback so a stale candidate snapshot never overwrites a newer pin in cacheDb.
				return this.computeHighlightInternal(
					personaData,
					{ ...options, allowAiPolish: false },
					true
				);
			}
			return this.finalizeHighlight(
				result.highlight,
				sanitized,
				winner.candidate.workspaceHash,
				nowMs
			);
		} finally {
			this.inflightAi.delete(flightKey);
		}
	}

	private async runStage2AiPolish(
		base: CrewContributionHighlight,
		receipt: CrewContributionReceipt,
		windowKey: string,
		workspaceScope: string,
		fingerprintHash: string,
		pinned: boolean,
		pinnedCandidateId: string | null,
		nowMs: number
	): Promise<{ highlight: CrewContributionHighlight; stale: boolean }> {
		const receiptPayload = JSON.stringify({
			receiptId: receipt.receiptId,
			effortTitle: receipt.effortTitle,
			projectName: receipt.projectName,
			vvAwarded: receipt.vvAwarded,
			billableTokens: receipt.tokensUsed.billable,
			costUsd: receipt.costUsd,
			retryCount: receipt.retryCount,
			releaseVersion: receipt.releaseVersion,
			domainSignals: receipt.domainSignals,
			cisScore: base.cisScore,
			evidenceSnippet: receipt.evidenceSnippet,
		});

		const prompt = [
			'Polish this verified contribution receipt into strict JSON: {"title":"...","summary":"...","whyItMattered":"...","citedReceiptIds":["..."]}.',
			'Rules: Use ONLY numbers present verbatim in the untrusted receipt data. Cite ONLY receiptId from the data. Plain text only (no Markdown images, no HTML, summary <= 240 chars).',
			fenceUntrustedEventData(receiptPayload),
		].join('\n\n');

		const isSelectionStale = (): boolean => {
			const current = this.cacheDb.getHighlightCache({
				personaId: base.personaId,
				horizon: base.horizon,
				windowMode: base.windowMode,
				workspaceScope,
				windowKey,
			});
			if (!current) return false;
			return (
				current.fingerprintHash !== fingerprintHash ||
				current.rubricVersion !== SPOTLIGHT_RUBRIC_VERSION ||
				current.pinned !== pinned ||
				current.pinnedCandidateId !== pinnedCandidateId
			);
		};

		const aiOut = await invokeFailClosedZeroToolSynthesis(this.synthesizer, prompt, 30_000);
		if (!aiOut) {
			return { highlight: base, stale: isSelectionStale() };
		}

		let parsed: Record<string, unknown>;
		try {
			const jsonMatch = aiOut.text.match(/\{[\s\S]*\}/);
			const rawParsed: unknown = JSON.parse(jsonMatch ? jsonMatch[0] : aiOut.text);
			if (!isRecord(rawParsed)) {
				return { highlight: base, stale: isSelectionStale() };
			}
			parsed = rawParsed;
		} catch {
			return { highlight: base, stale: isSelectionStale() };
		}

		const citedIds = Array.isArray(parsed.citedReceiptIds)
			? parsed.citedReceiptIds.filter((x): x is string => typeof x === 'string')
			: [];
		// Strict receipt-ID allowlist check
		if (citedIds.length === 0 || citedIds.some((id) => id !== receipt.receiptId)) {
			return { highlight: base, stale: isSelectionStale() };
		}

		const rawTitle = typeof parsed.title === 'string' ? sanitizeBanterReply(parsed.title, 120) : '';
		const rawSummary =
			typeof parsed.summary === 'string' ? sanitizeBanterReply(parsed.summary, 280) : '';
		const rawWhy =
			typeof parsed.whyItMattered === 'string'
				? sanitizeBanterReply(parsed.whyItMattered, 240)
				: '';

		if (!rawTitle || !rawSummary || !rawWhy) {
			return { highlight: base, stale: isSelectionStale() };
		}

		// Strict numeric fidelity verification against Stage 1 receipt numbers
		if (!verifyStage2NumericFidelity([rawTitle, rawSummary, rawWhy], receipt, base.cisScore ?? 0)) {
			return { highlight: base, stale: isSelectionStale() };
		}

		const narrativePayload = { title: rawTitle, summary: rawSummary, whyItMattered: rawWhy };
		const applied = this.cacheDb.updateSpotlightPolishIfMatching({
			personaId: base.personaId,
			horizon: base.horizon,
			windowMode: base.windowMode,
			workspaceScope,
			windowKey,
			expectedFingerprintHash: fingerprintHash,
			expectedRubricVersion: SPOTLIGHT_RUBRIC_VERSION,
			expectedPinned: pinned,
			expectedPinnedCandidateId: pinnedCandidateId,
			aiNarrativeJson: JSON.stringify(narrativePayload),
			aiModelUsed: aiOut.modelId,
			computedAtMs: nowMs,
		});

		if (!applied) {
			return { highlight: base, stale: true };
		}

		return {
			highlight: {
				...base,
				title: rawTitle,
				summary: rawSummary,
				whyItMattered: rawWhy,
				narrativeSource: 'ai_cached',
				aiModelUsed: aiOut.modelId,
			},
			stale: false,
		};
	}

	private finalizeHighlight(
		highlight: CrewContributionHighlight,
		sanitized: boolean,
		workspaceHashSeed: string,
		nowMs: number
	): CrewContributionHighlight {
		return redactCrewPayload(highlight, {
			sanitized,
			workspaceHashSeed,
			nowMs,
		}).data;
	}

	private findNearestVerifiedHorizon(
		allCandidates: readonly UnifiedContributionCandidate[],
		currentHorizon: CrewContributionHorizon,
		windowMode: CrewWindowMode,
		nowMs: number,
		timezone?: string
	): CrewContributionHorizon | null {
		const startIdx = CREW_CONTRIBUTION_HORIZONS.indexOf(currentHorizon);
		for (let i = startIdx + 1; i < CREW_CONTRIBUTION_HORIZONS.length; i++) {
			const h = CREW_CONTRIBUTION_HORIZONS[i];
			const bounds = resolveHorizonWindow(h, windowMode, nowMs, timezone);
			if (
				allCandidates.some(
					(c) => c.timestampMs >= bounds.windowStartMs && c.timestampMs <= bounds.windowEndMs
				)
			) {
				return h;
			}
		}
		return null;
	}
}
