/**
 * Phase 6 Electron-Free Token Burn Anomaly & `INV-LLM-07` Watchdog (`src/main/crew/anomaly-watchdog.ts`).
 *
 * Reconciled against `expansion-board.md` Post #18 (Sections 2-3, Floor #12) and
 * `metrics-expansion-spec.md` Section 3:
 * - Rolling 30-day per-persona baseline over bounded `LIMIT <= 1000` snapshot reads
 *   using `src/shared/percentiles.ts`.
 * - Rejects non-finite (`NaN`/`Infinity`), negative, or future (`ts > nowMs + 300_000`)
 *   poisoned inputs before any percentile or meter math runs.
 * - Enforces enclave/workspace compartment isolation so regulated enclave baselines
 *   never contaminate commercial baselines.
 * - Gates statistical burn alerts (`p50 + 3 * effectiveIqr` where
 *   `effectiveIqr = max(iqr, 0.25 * p50, 5000)`, plus `> 2.5 * p95`) STRICTLY at `n >= 20`
 *   turns with Turn-1 cold-start guard (`5 * effectiveIqr`, `50k` floor).
 * - Excludes 0-token turns when evaluating `pricingStatus`.
 * - Fires hard `INV-LLM-07` churn alerts at `n >= 0` whenever `attemptCount > 3`
 *   (0-indexed `retryCount >= 3`) or an active slice stalls `> 20m` with `0.0 VV`.
 * - Enforces cooldown: at most 1 alert per persona per `15 minutes` AND `>= 3 turns`
 *   (persisted via `CrewCacheDB.crew_watchdog_cooldowns` when available, else in-memory).
 * - Computes live `[crew-meter]` cost burn projection returning `estimatedCostUsd: null`
 *   (and `null` on all USD fields) whenever model pricing is unpriced - never fake `$0.00`.
 * - Strictly non-blocking: NEVER kills or injects prompts into running agents.
 */

import { generateUUID } from '../../shared/uuid';
import {
	MAX_ACTIVE_TURN_GAP_MS,
	WATCHDOG_BASELINE_WINDOW_DAYS,
	WATCHDOG_COOLDOWN_MIN_TURNS,
	WATCHDOG_COOLDOWN_MS,
	WATCHDOG_FUTURE_CLOCK_SKEW_MS,
	WATCHDOG_INV_LLM_07_MAX_ATTEMPTS,
	WATCHDOG_IQR_ABSOLUTE_FLOOR_TOKENS,
	WATCHDOG_IQR_MIN_RATIO_OF_P50,
	WATCHDOG_MAX_BASELINE_ROWS,
	WATCHDOG_METER_COST_WARMUP_MS,
	WATCHDOG_METER_TOKEN_WARMUP_MS,
	WATCHDOG_MIN_ANOMALY_BILLABLE_TOKENS,
	WATCHDOG_MIN_BASELINE_TURNS,
	WATCHDOG_STALL_THRESHOLD_MS,
	WATCHDOG_TURN1_MIN_ANOMALY_BILLABLE_TOKENS,
} from '../../shared/crew/constants';
import type {
	CrewBurnAnomalyAlert,
	CrewLiveMeter,
	CrewMeterPricingStatus,
	CrewWatchdogRuleId,
} from '../../shared/crew/types';
import { percentileOfSorted, percentilesFromSorted } from '../../shared/percentiles';
import type { CrewCacheDB, CrewWatchdogCooldownRow } from './crew-cache-db';
import { round2, round4, round6 } from './crew-math-utils';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WatchdogBaselineSample {
	personaId: string;
	workspaceId: string;
	/** Enclave ID (`null` / `undefined` = commercial compartment). */
	enclaveId?: string | null;
	compliancePosture?: string | null;
	billableTokens: number;
	timestampMs: number;
}

export interface WatchdogBaselineStats {
	count: number;
	p25: number | null;
	p50: number | null;
	p75: number | null;
	iqr: number | null;
	p95: number | null;
	effectiveIqr: number | null;
	iqrThreshold: number | null;
	p95Threshold: number | null;
	baselineStatus: 'ready' | 'insufficient_baseline';
}

export interface WatchdogLiveTurnSample {
	billableTokens: number;
	costUsd: number | null;
	timestampMs: number;
	/** Explicit marker for local/custom/unknown unpriced models. */
	modelUnpriced?: boolean;
}

export interface WatchdogEvaluateTurnInput {
	runOrSliceKey: string;
	personaId: string;
	workspaceId: string;
	enclaveId?: string | null;
	compliancePosture?: string | null;
	/** 1-indexed turn position inside the active run (Turn 1 gets cold-start guard). */
	turnIndexInRun: number;
	/** Current turn's billable tokens (`input + output + cacheWrite`, excluding `cacheRead`). */
	observedTurnBillable: number;
	/** Cumulative 1-indexed attempt count on the active slice (`attemptCount > 3` = `retryCount >= 3`). */
	attemptCount?: number;
	/** Alternative 0-indexed retry counter (converted as `retryCount + 1`). */
	retryCount?: number;
	/** Duration (ms) active slice has been stalled with zero verified value. */
	stallDurationMs?: number | null;
	/** Verified value produced by this slice so far (stall only fires when `=== 0`). */
	verifiedValueVv?: number;
	/** Consecutive outlier turns already observed in this run. */
	consecutiveOutlierTurns?: number;
	/** Ordered turns observed so far in this run (used for `[crew-meter]` computation). */
	runTurns: readonly WatchdogLiveTurnSample[];
	/** Optional explicit elapsed active ms override (otherwise derived from `runTurns`). */
	elapsedActiveMs?: number;
	/** Rolling 30-day baseline samples for this persona (bounded to `<= 1000`). */
	baselineSamples: readonly WatchdogBaselineSample[];
	nowMs?: number;
}

export interface WatchdogEvaluationResult {
	meter: CrewLiveMeter;
	baseline: WatchdogBaselineStats;
	alert: CrewBurnAnomalyAlert | null;
	suppressedByCooldown: boolean;
	suppressedByAck: boolean;
	rejectedPoisonInput: boolean;
}

export interface ParsedCrewMeterLine {
	tokens: number;
	costUsd: number | null;
	sliceId: string | null;
	round: number | null;
}

// ---------------------------------------------------------------------------
// Helpers & Input Poison Guards
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const CREW_METER_LINE_RE = /\[crew-meter\s+([^\]]{1,240})\]/i;
const DEFAULT_MAX_MEMORY_COOLDOWNS = 2_000;
const DEFAULT_MAX_LIVE_METERS = 500;
const STALE_LIVE_METER_TTL_MS = 24 * 60 * 60 * 1000;
const STALE_MEMORY_COOLDOWN_TTL_MS = 7 * DAY_MS;

function isFiniteNonNegative(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidTimestamp(ts: unknown, nowMs: number): ts is number {
	return (
		typeof ts === 'number' &&
		Number.isFinite(ts) &&
		ts > 0 &&
		ts <= nowMs + WATCHDOG_FUTURE_CLOCK_SKEW_MS
	);
}

function normalizeCompartmentKey(
	enclaveId?: string | null,
	compliancePosture?: string | null
): string {
	const enc = (enclaveId ?? '').trim().toLowerCase();
	const posture = (compliancePosture ?? 'commercial').trim().toLowerCase() || 'commercial';
	return `${posture}::${enc}`;
}

/**
 * Parse a structured `[crew-meter tokens=<n> cost=<usd> slice=<id> round=<r>]` line
 * emitted in live output streams. Rejects non-finite or negative values.
 */
export function parseCrewMeterLine(line: string): ParsedCrewMeterLine | null {
	const match = CREW_METER_LINE_RE.exec(line);
	if (!match) return null;

	const pairs = match[1].trim().split(/\s+/);
	let tokens: number | null = null;
	let costUsd: number | null = null;
	let sliceId: string | null = null;
	let round: number | null = null;

	for (const pair of pairs) {
		const eqIdx = pair.indexOf('=');
		if (eqIdx <= 0) continue;
		const key = pair.slice(0, eqIdx).toLowerCase();
		const rawVal = pair.slice(eqIdx + 1);
		if (key === 'tokens') {
			const parsed = Number(rawVal);
			if (isFiniteNonNegative(parsed)) tokens = parsed;
		} else if (key === 'cost') {
			if (rawVal.toLowerCase() === 'null' || rawVal.toLowerCase() === 'unpriced') {
				costUsd = null;
			} else {
				const parsed = Number(rawVal);
				if (isFiniteNonNegative(parsed) && parsed > 0) costUsd = parsed;
			}
		} else if (key === 'slice' && /^[A-Za-z0-9._:-]{1,64}$/.test(rawVal)) {
			sliceId = rawVal;
		} else if (key === 'round') {
			const parsed = Number(rawVal);
			if (Number.isInteger(parsed) && parsed >= 0) round = parsed;
		}
	}

	if (tokens === null) return null;
	return { tokens, costUsd, sliceId, round };
}

// ---------------------------------------------------------------------------
// Baseline & Threshold Calculation (Strict n >= 20 Gate + IQR=0 Floor)
// ---------------------------------------------------------------------------

/**
 * Build a rolling 30-day per-persona baseline from bounded (`LIMIT <= 1000`) samples,
 * rejecting poisoned (`NaN`/`Infinity`/`< 0`/future `ts > nowMs + 300_000`) rows and
 * isolating regulated enclave compartments.
 */
export function computeWatchdogBaseline(
	samples: readonly WatchdogBaselineSample[],
	options: {
		personaId: string;
		workspaceId?: string;
		enclaveId?: string | null;
		compliancePosture?: string | null;
		turnIndexInRun: number;
		nowMs: number;
	}
): WatchdogBaselineStats {
	const windowStartMs = options.nowMs - WATCHDOG_BASELINE_WINDOW_DAYS * DAY_MS;
	const targetCompartment = normalizeCompartmentKey(options.enclaveId, options.compliancePosture);

	// Filter valid, non-poisoned, positive-token turns in window and compartment
	const valid: Array<{ billableTokens: number; timestampMs: number }> = [];
	for (const s of samples) {
		if (!s || s.personaId !== options.personaId) continue;
		if (options.workspaceId && s.workspaceId !== options.workspaceId) continue;
		if (normalizeCompartmentKey(s.enclaveId, s.compliancePosture) !== targetCompartment) continue;
		if (!isValidTimestamp(s.timestampMs, options.nowMs)) continue;
		if (s.timestampMs < windowStartMs) continue;
		if (!isFiniteNonNegative(s.billableTokens) || s.billableTokens <= 0) continue;
		valid.push({ billableTokens: s.billableTokens, timestampMs: s.timestampMs });
	}

	// Enforce bounded snapshot cap (most recent LIMIT <= 1000 rows)
	const bounded =
		valid.length > WATCHDOG_MAX_BASELINE_ROWS
			? valid.sort((a, b) => b.timestampMs - a.timestampMs).slice(0, WATCHDOG_MAX_BASELINE_ROWS)
			: valid;

	const count = bounded.length;
	if (count === 0) {
		return {
			count: 0,
			p25: null,
			p50: null,
			p75: null,
			iqr: null,
			p95: null,
			effectiveIqr: null,
			iqrThreshold: null,
			p95Threshold: null,
			baselineStatus: 'insufficient_baseline',
		};
	}

	const sorted = bounded.map((r) => r.billableTokens).sort((a, b) => a - b);
	const dist = percentilesFromSorted(sorted);
	const p25 = percentileOfSorted(sorted, 25);
	const p50 = dist.p50;
	const p75 = dist.p75;
	const iqr = Math.max(0, p75 - p25);
	const p95 = count >= WATCHDOG_MIN_BASELINE_TURNS ? dist.p95 : null;

	// Reconciled Post #18 lock: statistical burn alerts strictly gated at n >= 20 turns
	if (count < WATCHDOG_MIN_BASELINE_TURNS) {
		return {
			count,
			p25,
			p50,
			p75,
			iqr,
			p95: null,
			effectiveIqr: null,
			iqrThreshold: null,
			p95Threshold: null,
			baselineStatus: 'insufficient_baseline',
		};
	}

	const effectiveIqr = Math.max(
		iqr,
		WATCHDOG_IQR_MIN_RATIO_OF_P50 * p50,
		WATCHDOG_IQR_ABSOLUTE_FLOOR_TOKENS
	);
	const isColdStartTurn = options.turnIndexInRun === 1;
	const iqrMultiplier = isColdStartTurn ? 5.0 : 3.0;
	const absFloor = isColdStartTurn
		? WATCHDOG_TURN1_MIN_ANOMALY_BILLABLE_TOKENS
		: WATCHDOG_MIN_ANOMALY_BILLABLE_TOKENS;

	const iqrThreshold = Math.max(p50 + iqrMultiplier * effectiveIqr, absFloor);
	const p95Threshold = p95 !== null ? Math.max(2.5 * p95, absFloor) : null;

	return {
		count,
		p25,
		p50,
		p75,
		iqr,
		p95,
		effectiveIqr,
		iqrThreshold,
		p95Threshold,
		baselineStatus: 'ready',
	};
}

// ---------------------------------------------------------------------------
// Live `[crew-meter]` Projection (Strict `null` USD on Unpriced Models)
// ---------------------------------------------------------------------------

export function computeLiveCrewMeter(options: {
	runOrSliceKey: string;
	personaId: string;
	workspaceId: string;
	turns: readonly WatchdogLiveTurnSample[];
	elapsedActiveMs?: number;
	nowMs: number;
}): CrewLiveMeter {
	const validTurns: WatchdogLiveTurnSample[] = [];
	for (const t of options.turns) {
		if (!t) continue;
		if (!isFiniteNonNegative(t.billableTokens)) continue;
		if (!isValidTimestamp(t.timestampMs, options.nowMs)) continue;
		if (t.costUsd !== null && !isFiniteNonNegative(t.costUsd)) continue;
		validTurns.push(t);
	}

	const kTurns = validTurns.length;
	const observedBillableTokens = validTurns.reduce((sum, t) => sum + t.billableTokens, 0);

	// Derive elapsed active ms with inter-turn gap cap (25m) unless explicitly provided
	let elapsedActiveMs = 0;
	if (isFiniteNonNegative(options.elapsedActiveMs)) {
		elapsedActiveMs = options.elapsedActiveMs;
	} else if (kTurns >= 2) {
		const ordered = [...validTurns].sort((a, b) => a.timestampMs - b.timestampMs);
		for (let i = 1; i < ordered.length; i += 1) {
			const gap = Math.max(0, ordered[i].timestampMs - ordered[i - 1].timestampMs);
			elapsedActiveMs += Math.min(gap, MAX_ACTIVE_TURN_GAP_MS);
		}
	} else if (kTurns === 1) {
		elapsedActiveMs = Math.min(
			Math.max(0, options.nowMs - validTurns[0].timestampMs),
			MAX_ACTIVE_TURN_GAP_MS
		);
	}

	const recent3 = validTurns.slice(-3);
	const recent3MeanBillable =
		recent3.length > 0 ? recent3.reduce((sum, t) => sum + t.billableTokens, 0) / recent3.length : 0;
	const projectedNext3TurnsBillable = Math.round(observedBillableTokens + 3 * recent3MeanBillable);
	const billableTokensPerMin =
		elapsedActiveMs < WATCHDOG_METER_TOKEN_WARMUP_MS
			? null
			: round2(observedBillableTokens / (elapsedActiveMs / 60_000));

	// MeasureUp Auditor #17 Fix #5: Exclude 0-token turns when determining `pricingStatus`
	const nonZeroTokenTurns = validTurns.filter((t) => t.billableTokens > 0);
	const allNonZeroPriced =
		nonZeroTokenTurns.length > 0 &&
		nonZeroTokenTurns.every(
			(t) =>
				t.modelUnpriced !== true &&
				typeof t.costUsd === 'number' &&
				Number.isFinite(t.costUsd) &&
				t.costUsd > 0
		);

	const pricingStatus: CrewMeterPricingStatus = allNonZeroPriced ? 'priced' : 'unpriced_model';

	if (pricingStatus === 'unpriced_model') {
		return {
			runOrSliceKey: options.runOrSliceKey,
			personaId: options.personaId,
			workspaceId: options.workspaceId,
			kTurns,
			elapsedActiveMs,
			observedBillableTokens,
			billableTokensPerMin,
			projectedNext3TurnsBillable,
			pricingStatus: 'unpriced_model',
			estimatedCostUsd: null,
			observedCostUsd: null,
			costBurnRateUsdPerHr: null,
			projectedNext3TurnsCostUsd: null,
			updatedAtMs: options.nowMs,
		};
	}

	const observedCostUsd = round6(nonZeroTokenTurns.reduce((sum, t) => sum + (t.costUsd ?? 0), 0));
	const recent3Priced = nonZeroTokenTurns.slice(-3);
	const meanLast3CostUsd =
		recent3Priced.length > 0
			? recent3Priced.reduce((sum, t) => sum + (t.costUsd ?? 0), 0) / recent3Priced.length
			: 0;
	const projectedNext3TurnsCostUsd = round6(observedCostUsd + 3 * meanLast3CostUsd);
	const costBurnRateUsdPerHr =
		elapsedActiveMs < WATCHDOG_METER_COST_WARMUP_MS
			? null
			: round4(observedCostUsd / (elapsedActiveMs / 3_600_000));

	return {
		runOrSliceKey: options.runOrSliceKey,
		personaId: options.personaId,
		workspaceId: options.workspaceId,
		kTurns,
		elapsedActiveMs,
		observedBillableTokens,
		billableTokensPerMin,
		projectedNext3TurnsBillable,
		pricingStatus: 'priced',
		estimatedCostUsd: projectedNext3TurnsCostUsd,
		observedCostUsd,
		costBurnRateUsdPerHr,
		projectedNext3TurnsCostUsd,
		updatedAtMs: options.nowMs,
	};
}

// ---------------------------------------------------------------------------
// CrewAnomalyWatchdog Service
// ---------------------------------------------------------------------------

export interface CrewAnomalyWatchdogOptions {
	cacheDb?: CrewCacheDB;
	now?: () => number;
	maxRetainedAlerts?: number;
	/** Optional cap on retained in-memory cooldown rows (defaults to 2,000). */
	maxMemoryCooldowns?: number;
	/** Optional cap on retained in-memory live meters (defaults to 500). */
	maxLiveMeters?: number;
	/** Optional stall threshold override in ms (defaults to WATCHDOG_STALL_THRESHOLD_MS = 20m). */
	stallThresholdMs?: number;
	/** Optional callback invoked when an active-slice stall timer fires asynchronously. */
	onAlert?: (alert: CrewBurnAnomalyAlert) => void;
}

interface ActiveSliceStallTracker {
	runOrSliceKey: string;
	personaId: string;
	workspaceId: string;
	enclaveId: string | null;
	compliancePosture: string | null;
	lastActivityAtMs: number;
	lastWallClockAtMs: number;
	verifiedValueVv: number;
	attemptCount: number;
	observedTurnBillable: number;
	baseline: WatchdogBaselineStats;
	meter: CrewLiveMeter;
	stallTimer: ReturnType<typeof setTimeout> | null;
	stallAlertEmitted: boolean;
}

export class CrewAnomalyWatchdog {
	private readonly cacheDb?: CrewCacheDB;
	private readonly now: () => number;
	private readonly maxRetainedAlerts: number;
	private readonly maxMemoryCooldowns: number;
	private readonly maxLiveMeters: number;
	private readonly stallThresholdMs: number;
	private readonly onAlert?: (alert: CrewBurnAnomalyAlert) => void;
	private readonly memoryCooldowns = new Map<string, CrewWatchdogCooldownRow>();
	private readonly liveMeters = new Map<string, CrewLiveMeter>();
	private readonly activeSlices = new Map<string, ActiveSliceStallTracker>();
	private readonly alerts: CrewBurnAnomalyAlert[] = [];

	constructor(options: CrewAnomalyWatchdogOptions = {}) {
		this.cacheDb = options.cacheDb;
		this.now = options.now ?? (() => Date.now());
		this.maxRetainedAlerts = Math.max(10, Math.min(options.maxRetainedAlerts ?? 200, 500));
		this.maxMemoryCooldowns = Math.max(
			16,
			Math.min(options.maxMemoryCooldowns ?? DEFAULT_MAX_MEMORY_COOLDOWNS, 10_000)
		);
		this.maxLiveMeters = Math.max(
			16,
			Math.min(options.maxLiveMeters ?? DEFAULT_MAX_LIVE_METERS, 5_000)
		);
		this.stallThresholdMs =
			typeof options.stallThresholdMs === 'number' &&
			Number.isFinite(options.stallThresholdMs) &&
			options.stallThresholdMs > 0
				? options.stallThresholdMs
				: WATCHDOG_STALL_THRESHOLD_MS;
		this.onAlert = options.onAlert;
	}

	/**
	 * Evaluate a completed/live turn for statistical burn anomalies (`n >= 20`) and
	 * hard `INV-LLM-07` churn (`n >= 0`), enforcing the `15m AND >= 3 turns` cooldown.
	 */
	evaluateTurn(input: WatchdogEvaluateTurnInput): WatchdogEvaluationResult {
		const nowMs = input.nowMs ?? this.now();

		const meter = computeLiveCrewMeter({
			runOrSliceKey: input.runOrSliceKey,
			personaId: input.personaId,
			workspaceId: input.workspaceId,
			turns: input.runTurns,
			elapsedActiveMs: input.elapsedActiveMs,
			nowMs,
		});
		this.recordLiveMeter(
			this.meterKey(input.workspaceId, input.personaId, input.runOrSliceKey),
			meter,
			nowMs
		);

		const baseline = computeWatchdogBaseline(input.baselineSamples, {
			personaId: input.personaId,
			workspaceId: input.workspaceId,
			enclaveId: input.enclaveId,
			compliancePosture: input.compliancePosture,
			turnIndexInRun: input.turnIndexInRun,
			nowMs,
		});

		// Reject poisoned current-turn token count
		if (!isFiniteNonNegative(input.observedTurnBillable)) {
			return {
				meter,
				baseline,
				alert: null,
				suppressedByCooldown: false,
				suppressedByAck: false,
				rejectedPoisonInput: true,
			};
		}

		// Record turn advancement against any existing persona cooldown before checking triggers
		const cooldownBefore = this.getCooldown(input.personaId, input.workspaceId);
		const turnsSinceLastAlert = cooldownBefore ? cooldownBefore.turnsSinceAlert + 1 : 0;
		if (cooldownBefore) {
			this.saveCooldown({
				...cooldownBefore,
				turnsSinceAlert: turnsSinceLastAlert,
			});
		}

		// Evaluate triggers
		const triggeredRules: CrewWatchdogRuleId[] = [];
		let severity: 'warning' | 'critical' = 'warning';
		const invLlm07Reasons: string[] = [];

		// 1. Statistical burn triggers (strictly gated at n >= 20)
		if (
			baseline.baselineStatus === 'ready' &&
			baseline.iqrThreshold !== null &&
			baseline.p50 !== null &&
			baseline.effectiveIqr !== null
		) {
			if (input.observedTurnBillable > baseline.iqrThreshold) {
				triggeredRules.push('iqr_outlier');
				if (
					input.observedTurnBillable > baseline.p50 + 6 * baseline.effectiveIqr ||
					(input.consecutiveOutlierTurns ?? 0) >= 2
				) {
					severity = 'critical';
				}
			}
			if (baseline.p95Threshold !== null && input.observedTurnBillable > baseline.p95Threshold) {
				triggeredRules.push('p95_tail_spike');
				severity = 'critical';
			}
		}

		// 2. Hard INV-LLM-07 churn triggers (active at n >= 0)
		const derivedAttemptCount =
			typeof input.attemptCount === 'number' && Number.isFinite(input.attemptCount)
				? Math.max(0, Math.floor(input.attemptCount))
				: typeof input.retryCount === 'number' && Number.isFinite(input.retryCount)
					? Math.max(0, Math.floor(input.retryCount) + 1)
					: 1;

		if (derivedAttemptCount > WATCHDOG_INV_LLM_07_MAX_ATTEMPTS) {
			triggeredRules.push('inv_llm_07_retry_loop');
			severity = 'critical';
			invLlm07Reasons.push(
				`INV-LLM-07 retry loop: attempt ${derivedAttemptCount} exceeded max ${WATCHDOG_INV_LLM_07_MAX_ATTEMPTS} attempts with 0.0 VV`
			);
		}

		const sliceKey = this.meterKey(input.workspaceId, input.personaId, input.runOrSliceKey);
		const priorTracker = this.activeSlices.get(sliceKey);
		const vvProduced = isFiniteNonNegative(input.verifiedValueVv) ? input.verifiedValueVv : 0;

		const explicitStallMs =
			input.stallDurationMs !== null &&
			input.stallDurationMs !== undefined &&
			isFiniteNonNegative(input.stallDurationMs)
				? input.stallDurationMs
				: null;
		const derivedElapsedStallMs =
			explicitStallMs === null && vvProduced === 0 && priorTracker !== undefined
				? Math.max(0, nowMs - priorTracker.lastActivityAtMs)
				: null;
		const validStallMs = explicitStallMs ?? derivedElapsedStallMs;

		if (validStallMs !== null && validStallMs > this.stallThresholdMs && vvProduced === 0) {
			triggeredRules.push('inv_llm_07_slice_stall');
			severity = 'critical';
			const mins = Math.round(validStallMs / 60_000);
			invLlm07Reasons.push(
				`INV-LLM-07 slice stall: active slice stalled ${mins}m (> 20m) with 0.0 VV`
			);
		}

		// Update active-slice stall tracker: cancel when verified value is produced, otherwise
		// schedule an unref'd timer so silent 0-VV slices alert without waiting for another turn.
		this.updateActiveSliceTracker(sliceKey, {
			runOrSliceKey: input.runOrSliceKey,
			personaId: input.personaId,
			workspaceId: input.workspaceId,
			enclaveId: input.enclaveId?.trim() || null,
			compliancePosture: input.compliancePosture?.trim() || null,
			eventNowMs: nowMs,
			wallNowMs: this.now(),
			verifiedValueVv: vvProduced,
			attemptCount: derivedAttemptCount,
			observedTurnBillable: input.observedTurnBillable,
			baseline,
			meter,
			alreadyAlertedStall: triggeredRules.includes('inv_llm_07_slice_stall'),
		});

		if (triggeredRules.length === 0) {
			return {
				meter,
				baseline,
				alert: null,
				suppressedByCooldown: false,
				suppressedByAck: false,
				rejectedPoisonInput: false,
			};
		}

		// Check user ack mute for this run
		if (cooldownBefore?.acknowledgedRunKey === input.runOrSliceKey) {
			return {
				meter,
				baseline,
				alert: null,
				suppressedByCooldown: false,
				suppressedByAck: true,
				rejectedPoisonInput: false,
			};
		}

		// Enforce reconciled cooldown: 15 minutes AND >= 3 turns per persona (unless warning -> critical escalation)
		if (cooldownBefore) {
			const elapsedMs = nowMs - cooldownBefore.lastAlertMs;
			const isEscalation = cooldownBefore.lastSeverity === 'warning' && severity === 'critical';
			const cooldownSatisfied =
				elapsedMs >= WATCHDOG_COOLDOWN_MS && turnsSinceLastAlert >= WATCHDOG_COOLDOWN_MIN_TURNS;

			if (!cooldownSatisfied && !isEscalation) {
				return {
					meter,
					baseline,
					alert: null,
					suppressedByCooldown: true,
					suppressedByAck: false,
					rejectedPoisonInput: false,
				};
			}
		}

		const alert: CrewBurnAnomalyAlert = {
			alertId: `wd_${generateUUID()}`,
			runOrSliceKey: input.runOrSliceKey,
			personaId: input.personaId,
			workspaceId: input.workspaceId,
			severity,
			triggeredRules,
			invLlm07Reason: invLlm07Reasons.length > 0 ? invLlm07Reasons.join('; ') : null,
			baselineN: baseline.count,
			baselineP50Billable: baseline.p50,
			baselineEffectiveIqr: baseline.effectiveIqr,
			iqrThresholdBillable: baseline.iqrThreshold,
			p95ThresholdBillable: baseline.p95Threshold,
			observedTurnBillable: input.observedTurnBillable,
			attemptCount: derivedAttemptCount,
			stallDurationMs: validStallMs,
			meter,
			acknowledged: false,
			...(input.enclaveId?.trim() ? { enclaveId: input.enclaveId.trim() } : {}),
			emittedAtMs: nowMs,
		};

		this.saveCooldown({
			personaId: input.personaId,
			workspaceId: input.workspaceId,
			lastAlertMs: nowMs,
			turnsSinceAlert: 0,
			lastRuleId: triggeredRules[0] ?? null,
			lastSeverity: severity,
			acknowledgedRunKey: null,
		});

		this.alerts.unshift(alert);
		if (this.alerts.length > this.maxRetainedAlerts) {
			this.alerts.length = this.maxRetainedAlerts;
		}

		return {
			meter,
			baseline,
			alert,
			suppressedByCooldown: false,
			suppressedByAck: false,
			rejectedPoisonInput: false,
		};
	}

	/** Acknowledge / snooze an alert for the remainder of its active run. */
	acknowledgeAlert(
		alertId: string,
		fallback?: { runOrSliceKey?: string; personaId?: string; workspaceId?: string }
	): boolean {
		const target = this.alerts.find((a) => a.alertId === alertId);
		const personaId = target?.personaId ?? fallback?.personaId;
		const workspaceId = target?.workspaceId ?? fallback?.workspaceId;
		const runOrSliceKey = target?.runOrSliceKey ?? fallback?.runOrSliceKey;

		if (target) {
			target.acknowledged = true;
		}

		if (personaId && workspaceId && runOrSliceKey) {
			const existing = this.getCooldown(personaId, workspaceId);
			this.saveCooldown({
				personaId,
				workspaceId,
				lastAlertMs: existing?.lastAlertMs ?? this.now(),
				turnsSinceAlert: existing?.turnsSinceAlert ?? 0,
				lastRuleId: existing?.lastRuleId ?? target?.triggeredRules[0] ?? null,
				lastSeverity: existing?.lastSeverity ?? target?.severity ?? null,
				acknowledgedRunKey: runOrSliceKey,
			});
			return true;
		}

		return Boolean(target);
	}

	/** Return active live meters filtered by workspace/persona. */
	getMeters(filter: { workspaceId?: string; personaId?: string } = {}): CrewLiveMeter[] {
		const out: CrewLiveMeter[] = [];
		for (const meter of this.liveMeters.values()) {
			if (filter.workspaceId && meter.workspaceId !== filter.workspaceId) continue;
			if (filter.personaId && meter.personaId !== filter.personaId) continue;
			out.push(meter);
		}
		return out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
	}

	/** Return watchdog alerts filtered by workspace/persona/acknowledgement. */
	getAlerts(
		filter: { workspaceId?: string; personaId?: string; includeAcknowledged?: boolean } = {}
	): CrewBurnAnomalyAlert[] {
		return this.alerts.filter((a) => {
			if (filter.workspaceId && a.workspaceId !== filter.workspaceId) return false;
			if (filter.personaId && a.personaId !== filter.personaId) return false;
			if (!filter.includeAcknowledged && a.acknowledged) return false;
			return true;
		});
	}

	/**
	 * Cancel active-slice stall tracking when a slice progresses, completes, or its session ends.
	 */
	cancelSlice(filter: {
		workspaceId?: string;
		personaId?: string;
		runOrSliceKey?: string;
		runOrSliceKeyPrefix?: string;
	}): number {
		let cancelled = 0;
		for (const [key, tracker] of this.activeSlices.entries()) {
			if (filter.workspaceId && tracker.workspaceId !== filter.workspaceId) continue;
			if (filter.personaId && tracker.personaId !== filter.personaId) continue;
			if (filter.runOrSliceKey && tracker.runOrSliceKey !== filter.runOrSliceKey) continue;
			if (
				filter.runOrSliceKeyPrefix &&
				tracker.runOrSliceKey !== filter.runOrSliceKeyPrefix &&
				!tracker.runOrSliceKey.startsWith(filter.runOrSliceKeyPrefix)
			) {
				continue;
			}
			if (tracker.stallTimer !== null) {
				clearTimeout(tracker.stallTimer);
				tracker.stallTimer = null;
			}
			this.activeSlices.delete(key);
			cancelled += 1;
		}
		return cancelled;
	}

	/**
	 * Synchronously evaluate elapsed silence on all tracked 0-VV active slices at `nowMs`.
	 * Useful for deterministic tests and periodic refreshes without waiting for another turn.
	 */
	evaluateStalls(nowMs: number = this.now()): CrewBurnAnomalyAlert[] {
		const emitted: CrewBurnAnomalyAlert[] = [];
		for (const sliceKey of [...this.activeSlices.keys()]) {
			const alert = this.checkSliceStall(sliceKey, nowMs, false);
			if (alert) {
				emitted.push(alert);
			}
		}
		return emitted;
	}

	/** Dispose all active-slice stall timers without throwing. */
	dispose(): void {
		for (const tracker of this.activeSlices.values()) {
			if (tracker.stallTimer !== null) {
				clearTimeout(tracker.stallTimer);
				tracker.stallTimer = null;
			}
		}
		this.activeSlices.clear();
	}

	clearRuntimeState(): void {
		this.dispose();
		this.liveMeters.clear();
		this.alerts.length = 0;
		this.memoryCooldowns.clear();
	}

	private updateActiveSliceTracker(
		sliceKey: string,
		params: {
			runOrSliceKey: string;
			personaId: string;
			workspaceId: string;
			enclaveId: string | null;
			compliancePosture: string | null;
			eventNowMs: number;
			wallNowMs: number;
			verifiedValueVv: number;
			attemptCount: number;
			observedTurnBillable: number;
			baseline: WatchdogBaselineStats;
			meter: CrewLiveMeter;
			alreadyAlertedStall: boolean;
		}
	): void {
		const existing = this.activeSlices.get(sliceKey);
		if (existing?.stallTimer !== null && existing?.stallTimer !== undefined) {
			clearTimeout(existing.stallTimer);
			existing.stallTimer = null;
		}
		if (params.verifiedValueVv > 0) {
			// Slice produced verified value: clear stall tracking.
			this.activeSlices.delete(sliceKey);
			return;
		}
		const tracker: ActiveSliceStallTracker = {
			runOrSliceKey: params.runOrSliceKey,
			personaId: params.personaId,
			workspaceId: params.workspaceId,
			enclaveId: params.enclaveId,
			compliancePosture: params.compliancePosture,
			lastActivityAtMs: params.eventNowMs,
			lastWallClockAtMs: params.wallNowMs,
			verifiedValueVv: params.verifiedValueVv,
			attemptCount: params.attemptCount,
			observedTurnBillable: params.observedTurnBillable,
			baseline: params.baseline,
			meter: params.meter,
			stallTimer: null,
			stallAlertEmitted: params.alreadyAlertedStall,
		};
		this.activeSlices.set(sliceKey, tracker);
		if (!tracker.stallAlertEmitted) {
			this.scheduleSliceStallTimer(sliceKey, tracker, this.stallThresholdMs + 1);
		}
	}

	private scheduleSliceStallTimer(
		sliceKey: string,
		tracker: ActiveSliceStallTracker,
		delayMs: number
	): void {
		if (tracker.stallTimer !== null) {
			clearTimeout(tracker.stallTimer);
			tracker.stallTimer = null;
		}
		const clampedDelay = Math.max(1, Math.min(delayMs, 2_147_483_647));
		const timer = setTimeout(() => {
			tracker.stallTimer = null;
			this.checkSliceStall(sliceKey, this.now(), true);
		}, clampedDelay);
		timer.unref?.();
		tracker.stallTimer = timer;
	}

	private checkSliceStall(
		sliceKey: string,
		nowMs: number,
		fromTimer: boolean
	): CrewBurnAnomalyAlert | null {
		const tracker = this.activeSlices.get(sliceKey);
		if (!tracker || tracker.verifiedValueVv > 0 || tracker.stallAlertEmitted) {
			return null;
		}
		const elapsedStallMs = Math.max(0, nowMs - tracker.lastWallClockAtMs);
		if (elapsedStallMs <= this.stallThresholdMs) {
			if (fromTimer) {
				const remainingMs = this.stallThresholdMs + 1 - elapsedStallMs;
				this.scheduleSliceStallTimer(sliceKey, tracker, remainingMs);
			}
			return null;
		}

		const cooldownBefore = this.getCooldown(tracker.personaId, tracker.workspaceId);
		if (cooldownBefore?.acknowledgedRunKey === tracker.runOrSliceKey) {
			tracker.stallAlertEmitted = true;
			return null;
		}

		const severity: 'warning' | 'critical' = 'critical';
		if (cooldownBefore) {
			const elapsedCooldownMs = nowMs - cooldownBefore.lastAlertMs;
			const isEscalation = cooldownBefore.lastSeverity === 'warning';
			const cooldownSatisfied =
				elapsedCooldownMs >= WATCHDOG_COOLDOWN_MS &&
				cooldownBefore.turnsSinceAlert >= WATCHDOG_COOLDOWN_MIN_TURNS;
			if (!cooldownSatisfied && !isEscalation) {
				return null;
			}
		}

		const mins = Math.round(elapsedStallMs / 60_000);
		const triggeredRules: CrewWatchdogRuleId[] = ['inv_llm_07_slice_stall'];
		const alert: CrewBurnAnomalyAlert = {
			alertId: `wd_${generateUUID()}`,
			runOrSliceKey: tracker.runOrSliceKey,
			personaId: tracker.personaId,
			workspaceId: tracker.workspaceId,
			severity,
			triggeredRules,
			invLlm07Reason: `INV-LLM-07 slice stall: active slice stalled ${mins}m (> 20m) with 0.0 VV`,
			baselineN: tracker.baseline.count,
			baselineP50Billable: tracker.baseline.p50,
			baselineEffectiveIqr: tracker.baseline.effectiveIqr,
			iqrThresholdBillable: tracker.baseline.iqrThreshold,
			p95ThresholdBillable: tracker.baseline.p95Threshold,
			observedTurnBillable: tracker.observedTurnBillable,
			attemptCount: tracker.attemptCount,
			stallDurationMs: elapsedStallMs,
			meter: tracker.meter,
			acknowledged: false,
			...(tracker.enclaveId ? { enclaveId: tracker.enclaveId } : {}),
			emittedAtMs: nowMs,
		};

		this.saveCooldown({
			personaId: tracker.personaId,
			workspaceId: tracker.workspaceId,
			lastAlertMs: nowMs,
			turnsSinceAlert: 0,
			lastRuleId: 'inv_llm_07_slice_stall',
			lastSeverity: severity,
			acknowledgedRunKey: null,
		});

		this.alerts.unshift(alert);
		if (this.alerts.length > this.maxRetainedAlerts) {
			this.alerts.length = this.maxRetainedAlerts;
		}

		tracker.stallAlertEmitted = true;
		if (tracker.stallTimer !== null) {
			clearTimeout(tracker.stallTimer);
			tracker.stallTimer = null;
		}
		this.onAlert?.(alert);
		return alert;
	}

	private cooldownKey(personaId: string, workspaceId: string): string {
		return `${workspaceId}::${personaId}`;
	}

	private meterKey(workspaceId: string, personaId: string, runOrSliceKey: string): string {
		return `${workspaceId}::${personaId}::${runOrSliceKey}`;
	}

	private recordLiveMeter(key: string, meter: CrewLiveMeter, nowMs: number): void {
		// Refresh insertion order for LRU eviction
		this.liveMeters.delete(key);
		this.liveMeters.set(key, meter);

		if (this.liveMeters.size > this.maxLiveMeters) {
			const staleCutoff = nowMs - STALE_LIVE_METER_TTL_MS;
			for (const [k, existing] of this.liveMeters.entries()) {
				if (k !== key && existing.updatedAtMs < staleCutoff) {
					this.liveMeters.delete(k);
				}
			}
			while (this.liveMeters.size > this.maxLiveMeters) {
				const oldestKey = this.liveMeters.keys().next().value;
				if (oldestKey === undefined) break;
				this.liveMeters.delete(oldestKey);
			}
		}
	}

	private getCooldown(personaId: string, workspaceId: string): CrewWatchdogCooldownRow | null {
		if (this.cacheDb?.isOpen()) {
			return this.cacheDb.getWatchdogCooldown(personaId, workspaceId);
		}
		const key = this.cooldownKey(personaId, workspaceId);
		const row = this.memoryCooldowns.get(key);
		if (!row) return null;
		// Refresh LRU recency on hit
		this.memoryCooldowns.delete(key);
		this.memoryCooldowns.set(key, row);
		return row;
	}

	private saveCooldown(row: CrewWatchdogCooldownRow): void {
		if (this.cacheDb?.isOpen()) {
			this.cacheDb.upsertWatchdogCooldown(row);
			return;
		}
		const key = this.cooldownKey(row.personaId, row.workspaceId);
		this.memoryCooldowns.delete(key);
		this.memoryCooldowns.set(key, row);

		if (this.memoryCooldowns.size > this.maxMemoryCooldowns) {
			const nowMs = Math.max(this.now(), row.lastAlertMs);
			const staleCutoff = nowMs - STALE_MEMORY_COOLDOWN_TTL_MS;
			for (const [k, existing] of this.memoryCooldowns.entries()) {
				if (k !== key && existing.lastAlertMs < staleCutoff) {
					this.memoryCooldowns.delete(k);
				}
			}
			while (this.memoryCooldowns.size > this.maxMemoryCooldowns) {
				const oldestKey = this.memoryCooldowns.keys().next().value;
				if (oldestKey === undefined) break;
				this.memoryCooldowns.delete(oldestKey);
			}
		}
	}
}
