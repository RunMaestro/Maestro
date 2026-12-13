/**
 * Pure `$0` Local Model Efficacy Analytics Engine (`src/main/crew/model-efficacy-engine.ts`).
 *
 * 100% Electron-free, deterministic, and side-effect free (injectable `nowMs`) so
 * Electron main (`CrewService`), `maestro-cli crew models`, and Vitest compute
 * identical capability profiles, matrices, Pareto frontiers, and tuning diffs.
 *
 * Data-Honesty & Statistical Invariants (`model-efficacy-contract.md` Section 3):
 * - Verified Pass Default: `outcome === 'passed' && !timedOut`, never raw `score`.
 * - Unpriced `$0` Honesty: only runs with `pricingKnown && costUsd > 0` enter
 *   `avgCostPriced`, `costPerPass`, and `vvuPerDollar`; unpriced and 0-pass models
 *   are quarantined into the explicit `bench` tray.
 * - Small-Sample Visual Grammar: `none` (n=0), `early` (n=1..2), `developing` (n=3..4),
 *   `ranked` (n>=5) + Wilson 95% CI.
 * - Honest Tuning Recommendations: a 0%-pass or timed-out cell NEVER wins over a passing cell.
 * - Open-string Work Domains & Model IDs supported cleanly alongside the 7 canonical domains.
 */

import { formatDurationHuman } from '../../shared/duration';
import {
	ANALYTICS_FUTURE_CLOCK_SKEW_MS,
	CHEMISTRY_ECHO_CHAMBER_MAX_REJECTION_PCT,
	CHEMISTRY_RUBBER_STAMP_MIN_APPROVED_SLICES,
	CREW_TASK_SHAPES,
	CREW_UNCLASSIFIED_WORK_DOMAIN,
	CREW_WORK_DOMAINS,
	type CrewWorkDomainMeta,
} from '../../shared/crew/constants';
import type {
	CrewAnalyticsHorizon,
	CrewModelBenchEntry,
	CrewModelConfidenceTier,
	CrewModelEfficacyLens,
	CrewModelEfficacyReport,
	CrewModelParetoPoint,
	CrewModelParetoSeries,
	CrewModelParetoXAxis,
	CrewModelPersonaLane,
	CrewModelProfileConfig,
	CrewModelRunRecord,
	CrewModelSessionFootprint,
	CrewModelSliceDegradation,
	CrewModelStrengthWeakness,
	CrewModelSummary,
	CrewModelTopologyComparison,
	CrewModelTuningRecommendation,
	CrewModelVerifierPair,
	CrewModelVersionBreakdown,
	CrewModelWorkCell,
	CrewModelWorkTrackEntry,
	CrewModelWorkTrackRow,
	CrewWorkspaceScope,
} from '../../shared/crew/types';
import { percentileOfSorted } from '../../shared/percentiles';
import { round2, round4, wilson95Ci } from './crew-math-utils';
import { resolveTrustedRunWorkspaceHash16 } from './ingestors/live-model-efficacy-synthesizer';
import type { CrewRawSessionRecord } from './ingestors/model-efficacy-reader';
import type { CrewWaveTelemetryEvent } from './ingestors/wave-telemetry-reader';

// ---------------------------------------------------------------------------
// Constants & Input Contract
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const MAX_RECEIPTS_PER_CELL = 25;
const VERBATIM_ALL_WORKSPACES_ENCLAVE_NOTICE =
	'All Workspaces (commercial compartment only; regulated enclaves excluded)';

const HORIZON_DAYS: Readonly<Record<CrewAnalyticsHorizon, number | null>> = {
	'1w': 7,
	'1m': 30,
	'1q': 90,
	'1y': 365,
	all: null,
};

const CANONICAL_DOMAIN_MAP: ReadonlyMap<string, CrewWorkDomainMeta> = new Map(
	CREW_WORK_DOMAINS.map((d) => [d.id, d])
);

const CANONICAL_TASK_SHAPE_MAP: ReadonlyMap<string, CrewWorkDomainMeta> = new Map(
	CREW_TASK_SHAPES.map((t) => [
		t.id,
		{
			id: t.id,
			label: t.label,
			short: t.short,
			tiny: t.tiny,
			personas: '',
			isCustom: t.isCustom,
		},
	])
);

const CANONICAL_FAMILY_ROOTS: ReadonlyArray<{ family: string; re: RegExp }> = [
	{ family: 'claude', re: /^(?:claude|anthropic)/i },
	{ family: 'openai', re: /^(?:gpt|o1|o3|o4|codex|openai|chatgpt|astra)/i },
	{ family: 'gemini', re: /^(?:gemini|google|antigravity)/i },
	{ family: 'grok', re: /^(?:grok|xai)/i },
	{ family: 'local', re: /^(?:ollama|mlx|vllm|llama|qwen|mistral|deepseek|local)/i },
];

export interface ComputeModelEfficacyInput {
	runs: readonly CrewModelRunRecord[];
	waveTelemetry?: readonly CrewWaveTelemetryEvent[];
	sessionFootprint?: readonly CrewModelSessionFootprint[];
	/** Optional raw per-session telemetry scoped by workspace/horizon/enclave BEFORE aggregation. */
	rawSessions?: readonly CrewRawSessionRecord[];
	/** Optional active workspace hash when `workspaceScope === 'current'` or explicitly scoped. */
	workspaceHash?: string | null;
	/** Optional allowlist of compartment-authorized 16-char workspace hashes for session footprint scoping. */
	allowedWorkspaceHashes?: ReadonlySet<string> | readonly string[];
	/** Optional enclave compartment ID; when set, omits sessions lacking trusted compartment assignment. */
	enclaveId?: string | null;
	userProfiles?: Readonly<Record<string, CrewModelProfileConfig>>;
	horizon?: CrewAnalyticsHorizon;
	lens?: CrewModelEfficacyLens;
	groupVersions?: boolean;
	workspaceScope?: CrewWorkspaceScope;
	dataSource?: 'sqlite' | 'json' | 'empty';
	nowMs?: number;
}

// ---------------------------------------------------------------------------
// Exported Pure Statistical Helpers
// ---------------------------------------------------------------------------

function medianOf(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return percentileOfSorted(sorted, 50) ?? 0;
}

function formatDurationShort(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return '--';
	return formatDurationHuman(ms);
}

/**
 * Wilson 95% confidence interval expressed in integer percentage points `[0..100]`.
 * Reuses `wilson95Ci()` from `src/main/crew/unifier.ts`.
 */
export function wilsonCI(passes: number, n: number): [number, number] {
	const raw = wilson95Ci(passes, n);
	if (!raw) return [0, 0];
	return [
		Math.max(0, Math.min(100, Math.round(raw[0] * 100))),
		Math.max(0, Math.min(100, Math.round(raw[1] * 100))),
	];
}

/**
 * Small-sample visual grammar confidence tier:
 * - `none`: n = 0
 * - `early`: n = 1..2
 * - `developing`: n = 3..4
 * - `ranked`: n >= 5
 */
export function classifyModelConfidenceTier(n: number): CrewModelConfidenceTier {
	if (!Number.isFinite(n) || n <= 0) return 'none';
	if (n <= 2) return 'early';
	if (n <= 4) return 'developing';
	return 'ranked';
}

function isInProgressRun(run: CrewModelRunRecord): boolean {
	return run.outcome === 'in_progress';
}

function isVerifiedPass(run: CrewModelRunRecord): boolean {
	if (
		run.timedOut ||
		run.outcome === 'timeout' ||
		run.outcome === 'error' ||
		run.outcome === 'in_progress'
	) {
		return false;
	}
	if (run.outcome === 'passed') return true;
	if (run.outcome === 'failed') return false;
	return Boolean(run.success);
}

function isTimedOutRun(run: CrewModelRunRecord): boolean {
	return Boolean(run.timedOut || run.outcome === 'timeout');
}

function isPricedRun(run: CrewModelRunRecord): boolean {
	if (!Number.isFinite(run.costUsd) || run.costUsd <= 0) return false;
	return run.pricingKnown !== false;
}

function formatWeaknessReason(cell: CrewModelWorkCell): string {
	if (cell.timeouts > 0) {
		return `${cell.timeouts} timeout${cell.timeouts > 1 ? 's' : ''}`;
	}
	if (cell.passes === 0) {
		return `0/${cell.n} pass`;
	}
	if (cell.avgRetries >= 0.6) {
		return `${cell.avgRetries.toFixed(1)} ret/run`;
	}
	if (cell.avgRejections >= 0.8) {
		return `${cell.avgRejections.toFixed(1)} rej/run`;
	}
	if (cell.medianMs >= 240_000) {
		return `Slow (${formatDurationShort(cell.medianMs)})`;
	}
	return `${Math.round(cell.passRate)}% pass`;
}

function formatStrengthReason(cell: CrewModelWorkCell): string {
	const passText = `${Math.round(cell.passRate)}% pass`;
	if (cell.medianMs > 0) {
		return `${passText} · ${formatDurationShort(cell.medianMs)}`;
	}
	return passText;
}

function humanizeSlug(slug: string): { label: string; short: string; tiny: string } {
	const words = slug
		.split(/[-_./]+/)
		.map((w) => w.trim())
		.filter(Boolean)
		.map((w) => w.charAt(0).toUpperCase() + w.slice(1));
	const label = words.length > 0 ? words.join(' ') : slug;
	const short = label.length <= 16 ? label : `${label.slice(0, 15)}...`;
	const tiny =
		words.length > 0
			? words[0].slice(0, Math.min(4, words[0].length))
			: slug.slice(0, Math.min(4, slug.length));
	return { label, short, tiny };
}

function normalizeFamilyRoot(rawFamily: string | null | undefined): string {
	if (!rawFamily) return '';
	const cleaned = rawFamily.trim().toLowerCase();
	if (!cleaned || cleaned === 'unknown' || cleaned === 'none' || cleaned === 'null') return '';
	for (const entry of CANONICAL_FAMILY_ROOTS) {
		if (entry.re.test(cleaned)) return entry.family;
	}
	return cleaned;
}

// ---------------------------------------------------------------------------
// Core Cell Aggregator
// ---------------------------------------------------------------------------

/**
 * Aggregate a list of normalized `CrewModelRunRecord` entries into a single
 * `CrewModelWorkCell` enforcing Verified Pass default, `$0` unpriced honesty,
 * Wilson 95% CI, Retry Tax, and Composite Efficacy Index.
 */
export function summarizeModelWorkCell(
	modelKey: string,
	bucketId: string,
	runs: readonly CrewModelRunRecord[]
): CrewModelWorkCell | null {
	if (runs.length === 0) return null;

	const settledRuns: CrewModelRunRecord[] = [];
	const inProgressRuns: CrewModelRunRecord[] = [];
	for (const r of runs) {
		if (isInProgressRun(r)) {
			inProgressRuns.push(r);
		} else {
			settledRuns.push(r);
		}
	}

	const n = settledRuns.length;
	const inProgressCount = inProgressRuns.length;
	const recentRuns = [...runs]
		.sort((a, b) => b.recordedAtMs - a.recordedAtMs || a.runId.localeCompare(b.runId))
		.slice(0, MAX_RECEIPTS_PER_CELL);

	// Accumulate observed usage across active (`in_progress`) runs once so both active-only and
	// mixed (settled + active) cells report consistent totalCostUsd, totalTokens, and priced counts
	// while keeping efficacy metrics (passRate, costPerPass, vvuPerDollar, vvuPerMtok) settled-only.
	let activePricedCount = 0;
	let activeCostUsd = 0;
	let activeTokens = 0;
	const activeLatencies: number[] = [];
	for (const r of inProgressRuns) {
		if (Number.isFinite(r.wallClockMs) && r.wallClockMs > 0) {
			activeLatencies.push(r.wallClockMs);
		}
		const ioTokens =
			(Number.isFinite(r.inputTokens) && r.inputTokens > 0 ? r.inputTokens : 0) +
			(Number.isFinite(r.outputTokens) && r.outputTokens > 0 ? r.outputTokens : 0);
		if (ioTokens > 0) activeTokens += ioTokens;
		if (isPricedRun(r)) {
			activePricedCount += 1;
			activeCostUsd += r.costUsd;
		}
	}

	// In-progress-only cell: surface active telemetry honestly without fabricating 0% failures
	if (n === 0) {
		return {
			modelKey,
			bucketId,
			n: 0,
			inProgressCount,
			passes: 0,
			firstPasses: 0,
			passedWithRetries: 0,
			failedOrTimeout: 0,
			timeouts: 0,
			errors: 0,
			hasTimeoutOrFail: false,
			passRate: 0,
			firstPassRate: 0,
			avgScore: 0,
			totalVvu: 0,
			avgVvu: 0,
			avgRetries: 0,
			avgRejections: 0,
			medianMs: Math.round(medianOf(activeLatencies)),
			retryTaxMs: null,
			pricedCount: activePricedCount,
			unpricedCount: inProgressCount - activePricedCount,
			totalCostUsd: round4(activeCostUsd),
			avgCostPriced: activePricedCount > 0 ? round4(activeCostUsd / activePricedCount) : null,
			costPerPass: null,
			vvuPerDollar: null,
			totalTokens: activeTokens,
			vvuPerMtok: null,
			wilson95Ci: [0, 0],
			confidenceTier: 'none',
			speedScore: 0,
			valueScore: 0,
			composite: 0,
			runs: recentRuns,
		};
	}

	let passes = 0;
	let firstPasses = 0;
	let timeouts = 0;
	let errors = 0;
	let totalScore = 0;
	let totalVvu = 0;
	let pricedVvu = 0;
	let totalRetries = 0;
	let totalRejections = 0;
	let settledPricedCount = 0;
	let passPricedCount = 0;
	let settledCostUsd = 0;
	let settledTokens = 0;

	const allLatencies: number[] = [];
	const cleanFirstPassLatencies: number[] = [];
	const retriedPassLatencies: number[] = [];

	for (const r of settledRuns) {
		const passed = isVerifiedPass(r);
		const timedOut = isTimedOutRun(r);
		if (passed) {
			passes += 1;
			if (r.firstPass) {
				firstPasses += 1;
			}
		}
		if (timedOut) {
			timeouts += 1;
		} else if (r.outcome === 'error') {
			errors += 1;
		}

		const safeScore = Number.isFinite(r.score) && r.score >= 0 ? Math.min(100, r.score) : 0;
		const safeVvu = passed && Number.isFinite(r.vvu) && r.vvu > 0 ? r.vvu : 0;
		const safeRetries = Number.isFinite(r.retries) && r.retries > 0 ? r.retries : 0;
		const safeRejections = Number.isFinite(r.rejections) && r.rejections > 0 ? r.rejections : 0;

		totalScore += safeScore;
		totalVvu += safeVvu;
		totalRetries += safeRetries;
		totalRejections += safeRejections;

		if (Number.isFinite(r.wallClockMs) && r.wallClockMs > 0) {
			allLatencies.push(r.wallClockMs);
			if (passed) {
				if (r.firstPass && safeRetries === 0) {
					cleanFirstPassLatencies.push(r.wallClockMs);
				} else if (!r.firstPass || safeRetries > 0) {
					retriedPassLatencies.push(r.wallClockMs);
				}
			}
		}

		const ioTokens =
			(Number.isFinite(r.inputTokens) && r.inputTokens > 0 ? r.inputTokens : 0) +
			(Number.isFinite(r.outputTokens) && r.outputTokens > 0 ? r.outputTokens : 0);
		if (ioTokens > 0) {
			settledTokens += ioTokens;
		}

		if (isPricedRun(r)) {
			settledPricedCount += 1;
			settledCostUsd += r.costUsd;
			if (passed) {
				passPricedCount += 1;
				pricedVvu += safeVvu;
			}
		}
	}

	const passRate = round2((passes / n) * 100);
	const firstPassRate = round2((firstPasses / n) * 100);
	const avgScore = round2(totalScore / n);
	const medianMs = Math.round(medianOf(allLatencies));

	let retryTaxMs: number | null = null;
	if (cleanFirstPassLatencies.length > 0 && retriedPassLatencies.length > 0) {
		retryTaxMs = Math.max(
			0,
			Math.round(medianOf(retriedPassLatencies) - medianOf(cleanFirstPassLatencies))
		);
	}

	const pricedCount = settledPricedCount + activePricedCount;
	const unpricedCount = n + inProgressCount - pricedCount;
	const totalCostUsd = settledCostUsd + activeCostUsd;
	const totalTokens = settledTokens + activeTokens;

	const roundedCost = round4(totalCostUsd);
	const avgCostPriced = pricedCount > 0 ? round4(totalCostUsd / pricedCount) : null;
	// Keep efficacy ratios strictly on settled runs so in-progress runs never distort pass/cost efficacy.
	const costPerPass = passPricedCount > 0 ? round4(settledCostUsd / passPricedCount) : null;
	const vvuPerDollar =
		settledCostUsd > 0 && pricedVvu > 0 ? round2(pricedVvu / settledCostUsd) : null;
	const vvuPerMtok =
		settledTokens > 0 && totalVvu > 0 ? round2(totalVvu / (settledTokens / 1_000_000)) : null;

	// Composite Efficacy Index (`model-efficacy-contract.md` Section 3.4)
	const rawSpeed =
		medianMs > 0
			? Math.max(10, Math.min(100, Math.round(100 - ((medianMs - 45_000) / 315_000) * 85)))
			: 0;
	const speedScore = passes > 0 ? rawSpeed : Math.round(rawSpeed * 0.25);
	const valueScore =
		passes === 0
			? 0
			: vvuPerDollar !== null
				? Math.max(15, Math.min(100, Math.round((vvuPerDollar / 12) * 100)))
				: Math.round(passRate * 0.85);
	const composite =
		passes === 0
			? Math.round(Math.min(25, avgScore * 0.2))
			: Math.round(passRate * 0.55 + firstPassRate * 0.25 + speedScore * 0.2);

	return {
		modelKey,
		bucketId,
		n,
		inProgressCount,
		passes,
		firstPasses,
		passedWithRetries: Math.max(0, passes - firstPasses),
		failedOrTimeout: n - passes,
		timeouts,
		errors,
		hasTimeoutOrFail: n - passes > 0 || timeouts > 0,
		passRate,
		firstPassRate,
		avgScore,
		totalVvu: round2(totalVvu),
		avgVvu: round2(totalVvu / n),
		avgRetries: round2(totalRetries / n),
		avgRejections: round2(totalRejections / n),
		medianMs,
		retryTaxMs,
		pricedCount,
		unpricedCount,
		totalCostUsd: roundedCost,
		avgCostPriced,
		costPerPass,
		vvuPerDollar,
		totalTokens,
		vvuPerMtok,
		wilson95Ci: wilsonCI(passes, n),
		confidenceTier: classifyModelConfidenceTier(n),
		speedScore,
		valueScore,
		composite,
		runs: recentRuns,
	};
}

// ---------------------------------------------------------------------------
// Pareto Frontier & Unpriced Bench
// ---------------------------------------------------------------------------

function computeParetoSeries(
	models: readonly CrewModelSummary[],
	xAxis: CrewModelParetoXAxis
): CrewModelParetoSeries {
	const lowerXBetter = xAxis === 'costPerPass' || xAxis === 'medianSpeed';
	const points: CrewModelParetoPoint[] = [];
	const bench: CrewModelBenchEntry[] = [];

	for (const m of models) {
		const s = m.overall;
		let xVal: number | null = null;
		let reason: string | null = null;

		if (s.n === 0 && (s.inProgressCount ?? 0) > 0) {
			reason = `In progress (${s.inProgressCount} active)`;
		} else if (xAxis === 'costPerPass') {
			if (s.passes === 0) {
				reason = `No verified pass (0/${s.n})`;
			} else if (s.costPerPass === null) {
				reason = 'Unpriced harness ($0)';
			} else {
				xVal = s.costPerPass;
			}
		} else if (xAxis === 'vvuPerDollar') {
			if (s.totalCostUsd <= 0) {
				reason = 'Unpriced harness ($0)';
			} else if (s.vvuPerDollar === null) {
				reason = '0 VVU recorded';
			} else {
				xVal = s.vvuPerDollar;
			}
		} else if (xAxis === 'medianSpeed') {
			if (s.medianMs <= 0) {
				reason = 'No latency data';
			} else {
				xVal = round2(s.medianMs / 1000);
			}
		} else {
			if (s.totalTokens <= 0) {
				reason = 'No token telemetry';
			} else if (s.vvuPerMtok === null) {
				reason = '0 VVU recorded';
			} else {
				xVal = s.vvuPerMtok;
			}
		}

		if (reason !== null || xVal === null) {
			bench.push({
				modelKey: m.key,
				modelId: m.modelId,
				provider: m.provider,
				n: s.n,
				passes: s.passes,
				passRate: s.passRate,
				confidenceTier: s.confidenceTier,
				reason: reason ?? 'Insufficient telemetry',
			});
		} else {
			points.push({
				modelKey: m.key,
				modelId: m.modelId,
				provider: m.provider,
				x: xVal,
				yPassRate: s.passRate,
				yFirstPassRate: s.firstPassRate,
				n: s.n,
				passes: s.passes,
				confidenceTier: s.confidenceTier,
				onFrontierPassRate: false,
				onFrontierFirstPass: false,
			});
		}
	}

	const isDominated = (
		p: CrewModelParetoPoint,
		getY: (pt: CrewModelParetoPoint) => number
	): boolean => {
		const py = getY(p);
		return points.some((q) => {
			if (q === p) return false;
			const qy = getY(q);
			const weakX = lowerXBetter ? q.x <= p.x : q.x >= p.x;
			const strictX = lowerXBetter ? q.x < p.x : q.x > p.x;
			return weakX && qy >= py && (strictX || qy > py);
		});
	};

	const frontierPass: CrewModelParetoPoint[] = [];
	const frontierFirstPass: CrewModelParetoPoint[] = [];

	for (const p of points) {
		if (!isDominated(p, (pt) => pt.yPassRate)) {
			p.onFrontierPassRate = true;
			frontierPass.push(p);
		}
		if (!isDominated(p, (pt) => pt.yFirstPassRate)) {
			p.onFrontierFirstPass = true;
			frontierFirstPass.push(p);
		}
	}

	frontierPass.sort((a, b) => a.x - b.x || b.yPassRate - a.yPassRate);
	frontierFirstPass.sort((a, b) => a.x - b.x || b.yFirstPassRate - a.yFirstPassRate);

	return {
		xAxis,
		lowerXBetter,
		points,
		frontierModelKeysPassRate: frontierPass.map((p) => p.modelKey),
		frontierModelKeysFirstPass: frontierFirstPass.map((p) => p.modelKey),
		bench,
	};
}

// ---------------------------------------------------------------------------
// Wave Pairings (Cross-Family Verifiers & Persona Lanes)
// ---------------------------------------------------------------------------

function computeVerifierPairings(waveTelemetry: readonly CrewWaveTelemetryEvent[]): {
	families: string[];
	pairs: CrewModelVerifierPair[];
	crossFamilyLift: CrewModelEfficacyReport['crossFamilyLift'];
} {
	const familySet = new Set<string>();
	const pairMap = new Map<
		string,
		{
			workerFamily: string;
			verifierFamily: string;
			slices: number;
			approvedSlices: number;
			rejectedSlices: number;
			errorSlices: number;
			costSum: number;
			pricedCount: number;
		}
	>();

	for (const ev of waveTelemetry) {
		const wf = normalizeFamilyRoot(ev.workerModelFamily);
		const vf = normalizeFamilyRoot(ev.checkerModelFamily);
		if (!wf || !vf) continue;
		familySet.add(wf);
		familySet.add(vf);

		const key = `${wf}||${vf}`;
		let bucket = pairMap.get(key);
		if (!bucket) {
			bucket = {
				workerFamily: wf,
				verifierFamily: vf,
				slices: 0,
				approvedSlices: 0,
				rejectedSlices: 0,
				errorSlices: 0,
				costSum: 0,
				pricedCount: 0,
			};
			pairMap.set(key, bucket);
		}

		if (
			ev.checkerVerdict !== 'pass' &&
			ev.checkerVerdict !== 'reject' &&
			ev.checkerVerdict !== 'error'
		) {
			continue;
		}
		bucket.slices += 1;
		if (ev.checkerVerdict === 'pass') bucket.approvedSlices += 1;
		else if (ev.checkerVerdict === 'reject') bucket.rejectedSlices += 1;
		else if (ev.checkerVerdict === 'error') bucket.errorSlices += 1;

		if (
			typeof ev.estimatedCostUsd === 'number' &&
			Number.isFinite(ev.estimatedCostUsd) &&
			ev.estimatedCostUsd > 0
		) {
			bucket.costSum += ev.estimatedCostUsd;
			bucket.pricedCount += 1;
		}
	}

	const pairs: CrewModelVerifierPair[] = [];
	let crossSlices = 0;
	let crossCaughtOrVerified = 0;
	let sameSlices = 0;
	let sameCaughtOrVerified = 0;

	for (const b of pairMap.values()) {
		const isSameFamily = b.workerFamily === b.verifierFamily;
		const rejectionRatePct = b.slices > 0 ? round2((b.rejectedSlices / b.slices) * 100) : 0;
		const nonErrorSlices = Math.max(0, b.slices - b.errorSlices);
		// Effective catch / rigor rate: non-error verification coverage penalized on zero-rejection rubber stamps
		const zeroRejectionAtScale =
			b.approvedSlices >= CHEMISTRY_RUBBER_STAMP_MIN_APPROVED_SLICES && b.rejectedSlices === 0;
		const sameFamilyEcho =
			isSameFamily && b.slices >= 5 && rejectionRatePct < CHEMISTRY_ECHO_CHAMBER_MAX_REJECTION_PCT;
		const rubberStamp = zeroRejectionAtScale || sameFamilyEcho;

		let rubberStampReason: string | null = null;
		if (zeroRejectionAtScale) {
			rubberStampReason = `0% rejection across ${b.approvedSlices} approved slices`;
		} else if (sameFamilyEcho) {
			rubberStampReason = `Same-family verifier with ${rejectionRatePct}% rejection (echo-chamber risk)`;
		}

		const defectRelevant = b.rejectedSlices + b.errorSlices;
		const catchRatePct =
			defectRelevant > 0
				? round2((b.rejectedSlices / defectRelevant) * 100)
				: rubberStamp
					? 0
					: b.slices > 0
						? round2((nonErrorSlices / b.slices) * 100)
						: 0;

		if (isSameFamily) {
			sameSlices += b.slices;
			sameCaughtOrVerified += (catchRatePct / 100) * b.slices;
		} else {
			crossSlices += b.slices;
			crossCaughtOrVerified += (catchRatePct / 100) * b.slices;
		}

		pairs.push({
			workerFamily: b.workerFamily,
			verifierFamily: b.verifierFamily,
			isSameFamily,
			slices: b.slices,
			approvedSlices: b.approvedSlices,
			rejectedSlices: b.rejectedSlices,
			errorSlices: b.errorSlices,
			catchRatePct,
			rejectionRatePct,
			avgCostUsd: b.pricedCount > 0 ? round4(b.costSum / b.pricedCount) : null,
			confidenceTier: classifyModelConfidenceTier(b.slices),
			rubberStamp,
			rubberStampReason,
		});
	}

	pairs.sort(
		(a, b) =>
			a.workerFamily.localeCompare(b.workerFamily) ||
			a.verifierFamily.localeCompare(b.verifierFamily)
	);

	return {
		families: Array.from(familySet).sort(),
		pairs,
		crossFamilyLift: {
			crossFamilyCatchRatePct:
				crossSlices > 0 ? round2((crossCaughtOrVerified / crossSlices) * 100) : null,
			sameFamilyCatchRatePct:
				sameSlices > 0 ? round2((sameCaughtOrVerified / sameSlices) * 100) : null,
			crossFamilySlices: crossSlices,
			sameFamilySlices: sameSlices,
		},
	};
}

function computePersonaLanes(
	waveTelemetry: readonly CrewWaveTelemetryEvent[],
	runs: readonly CrewModelRunRecord[]
): CrewModelPersonaLane[] {
	const groups = new Map<
		string,
		{
			personaId: string;
			lane: string;
			modelFamily: string;
			slices: number;
			firstPasses: number;
			retries: number;
			latencies: number[];
			costSum: number;
			pricedCount: number;
		}
	>();

	if (waveTelemetry.length > 0) {
		for (const ev of waveTelemetry) {
			const personaId = (ev.personaId || '').trim().toLowerCase();
			if (!personaId) continue;
			const lane = (ev.lane || 'general').trim().toLowerCase() || 'general';
			const modelFamily = (ev.workerModelFamily || 'unknown').trim().toLowerCase() || 'unknown';
			const key = `${personaId}||${lane}||${modelFamily}`;
			let grp = groups.get(key);
			if (!grp) {
				grp = {
					personaId,
					lane,
					modelFamily,
					slices: 0,
					firstPasses: 0,
					retries: 0,
					latencies: [],
					costSum: 0,
					pricedCount: 0,
				};
				groups.set(key, grp);
			}
			grp.slices += 1;
			if (ev.checkerVerdict === 'pass' && ev.retryCount === 0) {
				grp.firstPasses += 1;
			}
			grp.retries += Math.max(0, ev.retryCount);
			if (ev.latencyMs > 0) grp.latencies.push(ev.latencyMs);
			if (
				typeof ev.estimatedCostUsd === 'number' &&
				Number.isFinite(ev.estimatedCostUsd) &&
				ev.estimatedCostUsd > 0
			) {
				grp.costSum += ev.estimatedCostUsd;
				grp.pricedCount += 1;
			}
		}
	} else {
		for (const r of runs) {
			if (isInProgressRun(r)) continue;
			const personaId = (r.personaId || '').trim().toLowerCase();
			if (!personaId) continue;
			const lane = (r.lane || r.workDomain || 'general').trim().toLowerCase() || 'general';
			const modelFamily = (r.modelFamily || r.modelId || 'unknown').trim().toLowerCase();
			const key = `${personaId}||${lane}||${modelFamily}`;
			let grp = groups.get(key);
			if (!grp) {
				grp = {
					personaId,
					lane,
					modelFamily,
					slices: 0,
					firstPasses: 0,
					retries: 0,
					latencies: [],
					costSum: 0,
					pricedCount: 0,
				};
				groups.set(key, grp);
			}
			grp.slices += 1;
			if (isVerifiedPass(r) && r.firstPass) grp.firstPasses += 1;
			grp.retries += Math.max(0, r.retries);
			if (r.wallClockMs > 0) grp.latencies.push(r.wallClockMs);
			if (isPricedRun(r)) {
				grp.costSum += r.costUsd;
				grp.pricedCount += 1;
			}
		}
	}

	return Array.from(groups.values())
		.map((g) => ({
			personaId: g.personaId,
			lane: g.lane,
			modelFamily: g.modelFamily,
			slices: g.slices,
			firstPassRatePct: g.slices > 0 ? round2((g.firstPasses / g.slices) * 100) : 0,
			avgRetries: g.slices > 0 ? round2(g.retries / g.slices) : 0,
			medianLatencyMs: Math.round(medianOf(g.latencies)),
			avgCostUsd: g.pricedCount > 0 ? round4(g.costSum / g.pricedCount) : null,
		}))
		.sort(
			(a, b) =>
				b.slices - a.slices ||
				b.firstPassRatePct - a.firstPassRatePct ||
				a.personaId.localeCompare(b.personaId)
		);
}

// ---------------------------------------------------------------------------
// Honest Tuning Recommendations (0%-Pass & Timeout Guardrail)
// ---------------------------------------------------------------------------

function isEligibleWinnerCell(cell: CrewModelWorkCell | null): cell is CrewModelWorkCell {
	return cell !== null && cell.n > 0 && cell.passes > 0 && cell.passRate > 0;
}

function resolveEffectiveUserProfile(
	userProfiles: Readonly<Record<string, CrewModelProfileConfig>>,
	modelId: string,
	modelFamily?: string
): CrewModelProfileConfig | null {
	const base = userProfiles.default;
	const fam = modelFamily ? userProfiles[modelFamily] : undefined;
	const exact = userProfiles[modelId];
	if (!base && !fam && !exact) return null;
	return {
		...(base ?? {}),
		...(fam ?? {}),
		...(exact ?? {}),
	};
}

function patchHasDiff(
	patch: Partial<Omit<CrewModelProfileConfig, 'updatedAt'>>,
	current: CrewModelProfileConfig | null
): boolean {
	if (!current) return true;
	for (const [k, v] of Object.entries(patch)) {
		if ((current as Record<string, unknown>)[k] !== v) {
			return true;
		}
	}
	return false;
}

/**
 * Derive evidence-backed harness tuning recommendations diffed against `userProfiles`.
 *
 * Guardrails:
 * - A `0%`-pass or all-timeout cell is NEVER recommended as a winner over a passing cell.
 * - Diagnostic `tuning-needed` recommendations are emitted for struggling cells (`n >= 2`,
 *   timeout rate >= 50% or retries >= 0.5/run).
 */
export function deriveModelTuningRecommendations(
	runs: readonly CrewModelRunRecord[],
	userProfiles: Readonly<Record<string, CrewModelProfileConfig>> = {}
): CrewModelTuningRecommendation[] {
	const byModelTask = new Map<
		string,
		{
			modelId: string;
			modelFamily: string;
			taskType: string;
			byTopo: Map<string, CrewModelRunRecord[]>;
		}
	>();

	for (const r of runs) {
		if (isInProgressRun(r)) continue;
		const key = `${r.modelId}||${r.taskType}`;
		let grp = byModelTask.get(key);
		if (!grp) {
			grp = {
				modelId: r.modelId,
				modelFamily: r.modelFamily,
				taskType: r.taskType,
				byTopo: new Map(),
			};
			byModelTask.set(key, grp);
		}
		const list = grp.byTopo.get(r.topology) ?? [];
		list.push(r);
		grp.byTopo.set(r.topology, list);
	}

	const recs: CrewModelTuningRecommendation[] = [];

	for (const grp of byModelTask.values()) {
		const single = summarizeModelWorkCell(
			grp.modelId,
			grp.taskType,
			grp.byTopo.get('single-freehand') ?? []
		);
		const fmLean = summarizeModelWorkCell(
			grp.modelId,
			grp.taskType,
			grp.byTopo.get('flashmob-lean') ?? []
		);
		const fmGuided = summarizeModelWorkCell(
			grp.modelId,
			grp.taskType,
			grp.byTopo.get('flashmob-guided') ?? []
		);
		const currentProfile = resolveEffectiveUserProfile(userProfiles, grp.modelId, grp.modelFamily);

		const singleEligible = isEligibleWinnerCell(single);
		const challengers: Array<{ name: string; cell: CrewModelWorkCell }> = [];
		if (fmGuided) challengers.push({ name: 'flashmob-guided', cell: fmGuided });
		if (fmLean) challengers.push({ name: 'flashmob-lean', cell: fmLean });

		if (single) {
			for (const ch of challengers) {
				const chEligible = isEligibleWinnerCell(ch.cell);
				if (!singleEligible && !chEligible) continue;

				const speedRatio =
					single.medianMs > 0 && ch.cell.medianMs > 0
						? round2(ch.cell.medianMs / single.medianMs)
						: 1;
				const costRatio =
					single.avgCostPriced !== null &&
					ch.cell.avgCostPriced !== null &&
					single.avgCostPriced > 0 &&
					ch.cell.avgCostPriced > single.avgCostPriced * 1.2
						? round2(ch.cell.avgCostPriced / single.avgCostPriced)
						: null;
				const costNote = costRatio !== null ? `, ${costRatio}x cheaper` : '';

				const singleBeatsChallenger =
					singleEligible &&
					(!chEligible ||
						(single.passRate >= ch.cell.passRate - 5 &&
							(single.medianMs < ch.cell.medianMs || single.passRate > ch.cell.passRate)));

				const challengerBeatsSingle =
					chEligible &&
					(!singleEligible ||
						(ch.cell.passRate >= single.passRate &&
							(ch.cell.passRate > single.passRate + 10 || ch.cell.avgScore > single.avgScore + 5)));

				if (singleBeatsChallenger) {
					const patch: Partial<Omit<CrewModelProfileConfig, 'updatedAt'>> = {
						promptWeight: 'lean',
						preferSingleBelowSlices: grp.taskType.startsWith('single-slice') ? 3 : 2,
						boardCeremony: 'minimal',
					};
					const sampleN = single.n + ch.cell.n;
					recs.push({
						id: `${grp.modelId}:${grp.taskType}:single-vs-${ch.name}`,
						modelId: grp.modelId,
						taskType: grp.taskType,
						winner: 'single-freehand',
						loser: ch.name,
						sampleN,
						confidenceTier: classifyModelConfidenceTier(sampleN),
						patch,
						currentProfile,
						hasDiff: patchHasDiff(patch, currentProfile),
						evidence: `single-freehand verified ${Math.round(single.passRate)}% pass in ${formatDurationShort(single.medianMs)} vs ${ch.name} ${Math.round(ch.cell.passRate)}% in ${formatDurationShort(ch.cell.medianMs)} (${speedRatio}x faster${costNote}).`,
					});
				} else if (challengerBeatsSingle) {
					const patch: Partial<Omit<CrewModelProfileConfig, 'updatedAt'>> = {
						promptWeight: ch.name === 'flashmob-lean' ? 'lean' : 'guided',
						preferSingleBelowSlices: 2,
						boardCeremony: ch.name === 'flashmob-lean' ? 'minimal' : 'full',
					};
					const sampleN = single.n + ch.cell.n;
					recs.push({
						id: `${grp.modelId}:${grp.taskType}:${ch.name}-vs-single`,
						modelId: grp.modelId,
						taskType: grp.taskType,
						winner: ch.name,
						loser: 'single-freehand',
						sampleN,
						confidenceTier: classifyModelConfidenceTier(sampleN),
						patch,
						currentProfile,
						hasDiff: patchHasDiff(patch, currentProfile),
						evidence: `${ch.name} verified ${Math.round(ch.cell.passRate)}% pass vs single-freehand ${Math.round(single.passRate)}% on ${grp.taskType}.`,
					});
				}
			}
		}

		// Lean vs Guided FlashMob shootout
		if (fmLean && fmGuided) {
			const leanEligible = isEligibleWinnerCell(fmLean);
			const guidedEligible = isEligibleWinnerCell(fmGuided);
			if (
				leanEligible &&
				(!guidedEligible ||
					(fmLean.passRate >= fmGuided.passRate - 5 && fmLean.medianMs <= fmGuided.medianMs))
			) {
				const patch: Partial<Omit<CrewModelProfileConfig, 'updatedAt'>> = {
					promptWeight: 'lean',
					boardCeremony: 'minimal',
				};
				const sampleN = fmLean.n + fmGuided.n;
				recs.push({
					id: `${grp.modelId}:${grp.taskType}:fmlean-vs-fmguided`,
					modelId: grp.modelId,
					taskType: grp.taskType,
					winner: 'flashmob-lean',
					loser: 'flashmob-guided',
					sampleN,
					confidenceTier: classifyModelConfidenceTier(sampleN),
					patch,
					currentProfile,
					hasDiff: patchHasDiff(patch, currentProfile),
					evidence: `flashmob-lean matched/beat flashmob-guided (${Math.round(fmLean.passRate)}% in ${formatDurationShort(fmLean.medianMs)} vs ${Math.round(fmGuided.passRate)}% in ${formatDurationShort(fmGuided.medianMs)}) with lower prompt overhead.`,
				});
			}
		}

		// Struggling cell diagnostic warning
		for (const [topo, topoRuns] of grp.byTopo.entries()) {
			const cell = summarizeModelWorkCell(grp.modelId, grp.taskType, topoRuns);
			if (!cell || cell.n < 2) continue;
			const timeoutRatePct = round2((cell.timeouts / cell.n) * 100);
			if (timeoutRatePct >= 50 || cell.avgRetries >= 0.5) {
				const rawWeight = topoRuns[0]?.promptWeight;
				const dominantWeight =
					rawWeight === 'guided' || rawWeight === 'strict' ? rawWeight : 'lean';
				const suggestedWeight = dominantWeight === 'lean' ? 'guided' : 'lean';
				const patch: Partial<Omit<CrewModelProfileConfig, 'updatedAt'>> = {
					promptWeight: suggestedWeight,
				};
				const reason =
					timeoutRatePct >= 50
						? `High timeout rate (${Math.round(timeoutRatePct)}% across ${cell.n} runs, ${Math.round(cell.passRate)}% pass)`
						: `High retry churn (${cell.avgRetries.toFixed(1)} retries/run across ${cell.n} runs)`;
				recs.push({
					id: `${grp.modelId}:${grp.taskType}:diag-${topo}`,
					modelId: grp.modelId,
					taskType: grp.taskType,
					winner: 'tuning-needed',
					loser: topo,
					sampleN: cell.n,
					confidenceTier: classifyModelConfidenceTier(cell.n),
					patch,
					currentProfile,
					hasDiff: patchHasDiff(patch, currentProfile),
					evidence: `${reason} under ${topo}/${dominantWeight}; test switching promptWeight to ${suggestedWeight}.`,
				});
			}
		}
	}

	// Deduplicate by (modelId, winner, taskType) and sort actionable winners before diagnostics
	const seen = new Set<string>();
	const deduped = recs.filter((r) => {
		const dk = `${r.modelId}|${r.winner}|${r.taskType}`;
		if (seen.has(dk)) return false;
		seen.add(dk);
		return true;
	});

	deduped.sort((a, b) => {
		const aDiag = a.winner === 'tuning-needed' ? 1 : 0;
		const bDiag = b.winner === 'tuning-needed' ? 1 : 0;
		return (
			aDiag - bDiag ||
			b.sampleN - a.sampleN ||
			a.modelId.localeCompare(b.modelId) ||
			a.taskType.localeCompare(b.taskType)
		);
	});

	return deduped;
}

// ---------------------------------------------------------------------------
// Main Report Builder
// ---------------------------------------------------------------------------

function pickCanonicalVersion(runs: readonly CrewModelRunRecord[]): string {
	const counts = new Map<string, number>();
	for (const r of runs) {
		const v = r.modelVersion || 'default';
		counts.set(v, (counts.get(v) ?? 0) + 1);
	}
	let best = 'default';
	let bestCount = -1;
	for (const [v, c] of counts.entries()) {
		if (c > bestCount || (c === bestCount && v !== 'default' && best === 'default')) {
			best = v;
			bestCount = c;
		}
	}
	return best;
}

function resolveRunBucket(run: CrewModelRunRecord, lens: CrewModelEfficacyLens): string {
	if (lens === 'taskShape') {
		const t = (run.taskType || '').trim().toLowerCase();
		return t || 'custom';
	}
	const d = (run.workDomain || '').trim().toLowerCase();
	if (!d || d === 'custom' || d === 'unclassified') return 'unclassified';
	return d;
}

function buildActiveBuckets(
	runs: readonly CrewModelRunRecord[],
	lens: CrewModelEfficacyLens
): CrewWorkDomainMeta[] {
	if (lens === 'taskShape') {
		const primary = CREW_TASK_SHAPES.filter((t) => !t.isCustom).map((t) => ({
			id: t.id,
			label: t.label,
			short: t.short,
			tiny: t.tiny,
			personas: '',
			isCustom: false,
		}));
		const tail = CANONICAL_TASK_SHAPE_MAP.get('custom')!;
		const extras = new Set<string>();
		for (const r of runs) {
			const b = resolveRunBucket(r, 'taskShape');
			if (!CANONICAL_TASK_SHAPE_MAP.has(b)) extras.add(b);
		}
		const customExtras: CrewWorkDomainMeta[] = Array.from(extras)
			.sort()
			.map((id) => {
				const h = humanizeSlug(id);
				return {
					id,
					label: h.label,
					short: h.short,
					tiny: h.tiny,
					personas: 'Custom',
					isCustom: true,
				};
			});
		return [...primary, ...customExtras, tail];
	}

	const primary = [...CREW_WORK_DOMAINS];
	const extras = new Set<string>();
	for (const r of runs) {
		const b = resolveRunBucket(r, 'domain');
		if (b !== 'unclassified' && !CANONICAL_DOMAIN_MAP.has(b)) {
			extras.add(b);
		}
	}
	const customExtras: CrewWorkDomainMeta[] = Array.from(extras)
		.sort()
		.map((id) => {
			const h = humanizeSlug(id);
			return {
				id,
				label: h.label,
				short: h.short,
				tiny: h.tiny,
				personas: 'Custom',
				isCustom: true,
			};
		});
	return [...primary, ...customExtras, CREW_UNCLASSIFIED_WORK_DOMAIN];
}

function aggregateScopedSessionFootprint(input: {
	rawSessions?: readonly CrewRawSessionRecord[];
	sessionFootprint?: readonly CrewModelSessionFootprint[];
	workspaceScope: CrewWorkspaceScope;
	workspaceHash?: string | null;
	allowedWorkspaceHashes?: ReadonlySet<string> | readonly string[];
	enclaveId?: string | null;
	cutoffMs: number | null;
	nowMs: number;
}): CrewModelSessionFootprint[] {
	const activeWs16 = (input.workspaceHash ?? '').trim().toLowerCase().slice(0, 16);
	// Fail closed: never leak multi-workspace session totals under Current Workspace when unresolved.
	if (input.workspaceScope === 'current' && !activeWs16) {
		return [];
	}
	const hasExplicitAllowlist = input.allowedWorkspaceHashes !== undefined;
	const allowedSet = new Set<string>();
	if (input.allowedWorkspaceHashes) {
		for (const h of input.allowedWorkspaceHashes) {
			const norm = h.trim().toLowerCase().slice(0, 16);
			if (norm) allowedSet.add(norm);
		}
	}
	const isCompartmentOrWorkspaceScoped =
		Boolean(input.enclaveId) || Boolean(activeWs16) || hasExplicitAllowlist;

	if (input.rawSessions) {
		const acc = new Map<string, CrewModelSessionFootprint>();
		for (const s of input.rawSessions) {
			const sessionTs = Math.max(
				Number.isFinite(s.endedAtMs) ? s.endedAtMs : 0,
				Number.isFinite(s.mtimeMs) ? s.mtimeMs : 0,
				Number.isFinite(s.startedAtMs) ? s.startedAtMs : 0
			);
			if (sessionTs > input.nowMs + ANALYTICS_FUTURE_CLOCK_SKEW_MS) continue;
			if (input.cutoffMs !== null && (sessionTs <= 0 || sessionTs < input.cutoffMs)) continue;

			const sessionWs16 = (s.workspaceHash ?? '').trim().toLowerCase().slice(0, 16);
			if (hasExplicitAllowlist) {
				if (!sessionWs16 || !allowedSet.has(sessionWs16)) continue;
			}
			if (input.workspaceScope === 'current' && activeWs16) {
				if (!sessionWs16 || sessionWs16 !== activeWs16) continue;
			} else if (activeWs16 && !hasExplicitAllowlist) {
				if (!sessionWs16 || sessionWs16 !== activeWs16) continue;
			}
			if (input.enclaveId && !hasExplicitAllowlist && !activeWs16) {
				// Enclave-scoped query with no authorized workspace hashes: omit untrusted sessions
				continue;
			}

			const harness = (s.harness || 'unknown').trim().toLowerCase() || 'unknown';
			const model = (s.model || `${harness}-default`).trim().toLowerCase() || `${harness}-default`;
			const key = `${harness}||${model}`;
			let entry = acc.get(key);
			if (!entry) {
				entry = {
					harness,
					model,
					sessions: 0,
					turns: 0,
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					costUsd: 0,
					cacheSavingsUsd: 0,
					agentComputeMs: 0,
				};
				acc.set(key, entry);
			}
			entry.sessions += 1;
			entry.turns += Number.isFinite(s.turns) && s.turns > 0 ? Math.floor(s.turns) : 0;
			entry.inputTokens +=
				Number.isFinite(s.inputTokens) && s.inputTokens > 0 ? Math.floor(s.inputTokens) : 0;
			entry.outputTokens +=
				Number.isFinite(s.outputTokens) && s.outputTokens > 0 ? Math.floor(s.outputTokens) : 0;
			entry.cacheReadTokens +=
				Number.isFinite(s.cacheReadTokens) && s.cacheReadTokens > 0
					? Math.floor(s.cacheReadTokens)
					: 0;
			entry.costUsd = round4(
				entry.costUsd + (Number.isFinite(s.costUsd) && s.costUsd > 0 ? s.costUsd : 0)
			);
			entry.cacheSavingsUsd = round4(
				entry.cacheSavingsUsd +
					(typeof s.cacheSavingsUsd === 'number' &&
					Number.isFinite(s.cacheSavingsUsd) &&
					s.cacheSavingsUsd > 0
						? s.cacheSavingsUsd
						: 0)
			);
			entry.agentComputeMs +=
				Number.isFinite(s.agentComputeMs) && s.agentComputeMs > 0
					? Math.floor(s.agentComputeMs)
					: 0;
		}
		return Array.from(acc.values()).sort(
			(a, b) =>
				b.costUsd - a.costUsd ||
				b.turns - a.turns ||
				b.sessions - a.sessions ||
				a.harness.localeCompare(b.harness) ||
				a.model.localeCompare(b.model)
		);
	}

	// Pre-aggregated sessionFootprint carries no per-session workspace/horizon provenance:
	// omit it when compartment/workspace/horizon scoping is explicitly requested.
	if (isCompartmentOrWorkspaceScoped || input.cutoffMs !== null) {
		return [];
	}

	return input.sessionFootprint ? [...input.sessionFootprint] : [];
}

/**
 * Pure `$0` aggregator producing the complete `CrewModelEfficacyReport` consumed by
 * `CrewModelEfficacyView`, `CrewService`, and `maestro-cli crew models`.
 */
export function computeModelEfficacyReport(
	input: ComputeModelEfficacyInput
): CrewModelEfficacyReport {
	const nowMs =
		typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
	const horizon: CrewAnalyticsHorizon = input.horizon ?? 'all';
	const lens: CrewModelEfficacyLens = input.lens ?? 'domain';
	const groupVersions = input.groupVersions ?? true;
	const workspaceScope: CrewWorkspaceScope = input.workspaceScope ?? 'all';
	const userProfiles = input.userProfiles ?? {};
	const waveTelemetry = input.waveTelemetry ?? [];
	const warnings: string[] = [];

	// Horizon & future clock-skew poison filtering
	const horizonDays = HORIZON_DAYS[horizon];
	const cutoffMs = horizonDays !== null ? nowMs - horizonDays * DAY_MS : null;

	const activeWs16 = (input.workspaceHash ?? '').trim().toLowerCase().slice(0, 16);
	const unresolvedCurrentWorkspace = workspaceScope === 'current' && !activeWs16;

	const sessionFootprint = aggregateScopedSessionFootprint({
		rawSessions: input.rawSessions,
		sessionFootprint: input.sessionFootprint,
		workspaceScope,
		workspaceHash: input.workspaceHash,
		allowedWorkspaceHashes: input.allowedWorkspaceHashes,
		enclaveId: input.enclaveId,
		cutoffMs,
		nowMs,
	});

	const filteredRuns: CrewModelRunRecord[] = [];
	if (unresolvedCurrentWorkspace) {
		warnings.push(
			'No active workspace resolved for Current Workspace scope; returning an empty scoped report instead of multi-workspace statistics.'
		);
	} else {
		for (const r of input.runs) {
			if (r.recordedAtMs > nowMs + ANALYTICS_FUTURE_CLOCK_SKEW_MS) {
				continue;
			}
			if (cutoffMs !== null && (r.recordedAtMs <= 0 || r.recordedAtMs < cutoffMs)) {
				continue;
			}
			if (workspaceScope === 'current' && activeWs16) {
				const runWs16 = resolveTrustedRunWorkspaceHash16(r);
				const isGlobalBenchmark = !r.runSource || r.runSource === 'benchmark';
				// Keep hashless historical workspace runs (live_flashmob / live_session / manual)
				// out of workspace-attributed totals; only global benchmarks lack a workspace hash.
				if (runWs16 ? runWs16 !== activeWs16 : !isGlobalBenchmark) {
					continue;
				}
			}
			filteredRuns.push(r);
		}
	}

	const filteredWaveTelemetry = unresolvedCurrentWorkspace
		? []
		: waveTelemetry.filter((ev) => {
				if (ev.recordedAtMs > nowMs + ANALYTICS_FUTURE_CLOCK_SKEW_MS) return false;
				if (cutoffMs !== null && (ev.recordedAtMs <= 0 || ev.recordedAtMs < cutoffMs)) return false;
				return true;
			});

	const buckets = buildActiveBuckets(filteredRuns, lens);
	const bucketMetaMap = new Map<string, CrewWorkDomainMeta>(buckets.map((b) => [b.id, b]));
	const tailBucketId = lens === 'domain' ? 'unclassified' : 'custom';

	// Group runs by modelKey, version, and bucket
	const modelGroups = new Map<
		string,
		{
			key: string;
			modelId: string;
			modelFamily: string;
			provider: string;
			tier: string;
			runs: CrewModelRunRecord[];
			byVersion: Map<string, CrewModelRunRecord[]>;
		}
	>();
	const cellRunsMap = new Map<string, CrewModelRunRecord[]>();
	const bucketRunsMap = new Map<string, CrewModelRunRecord[]>();

	for (const b of buckets) {
		bucketRunsMap.set(b.id, []);
	}

	for (const r of filteredRuns) {
		const bucketId = resolveRunBucket(r, lens);
		const modelKey = groupVersions ? r.modelId : `${r.modelId}@${r.modelVersion || 'default'}`;

		let mGrp = modelGroups.get(modelKey);
		if (!mGrp) {
			mGrp = {
				key: modelKey,
				modelId: r.modelId,
				modelFamily: r.modelFamily,
				provider: r.provider,
				tier: r.tier,
				runs: [],
				byVersion: new Map(),
			};
			modelGroups.set(modelKey, mGrp);
		}
		mGrp.runs.push(r);
		const verKey = r.modelVersion || 'default';
		const vList = mGrp.byVersion.get(verKey) ?? [];
		vList.push(r);
		mGrp.byVersion.set(verKey, vList);

		const ck = `${modelKey}||${bucketId}`;
		const cList = cellRunsMap.get(ck) ?? [];
		cList.push(r);
		cellRunsMap.set(ck, cList);

		const bList = bucketRunsMap.get(bucketId) ?? [];
		bList.push(r);
		bucketRunsMap.set(bucketId, bList);
	}

	// Build cells and fleet stats
	const cells: Record<string, CrewModelWorkCell> = {};
	for (const [ck, cRuns] of cellRunsMap.entries()) {
		const sepIdx = ck.indexOf('||');
		const mKey = ck.slice(0, sepIdx);
		const bId = ck.slice(sepIdx + 2);
		const cell = summarizeModelWorkCell(mKey, bId, cRuns);
		if (cell) cells[ck] = cell;
	}

	const fleetStatsByBucket: Record<string, CrewModelWorkCell | null> = {};
	for (const b of buckets) {
		const bRuns = bucketRunsMap.get(b.id) ?? [];
		fleetStatsByBucket[b.id] = summarizeModelWorkCell('fleet', b.id, bRuns);
	}

	// Build per-model summaries, version breakdowns, strengths & weaknesses
	const primaryBuckets = buckets.filter((b) => b.id !== tailBucketId);
	const byModel: CrewModelSummary[] = [];

	for (const mGrp of modelGroups.values()) {
		const overall = summarizeModelWorkCell(mGrp.key, 'ALL', mGrp.runs);
		if (!overall) continue;

		const versions = Array.from(mGrp.byVersion.keys()).sort();
		const canonicalVersion = pickCanonicalVersion(mGrp.runs);

		const versionBreakdowns: CrewModelVersionBreakdown[] = versions
			.map((ver) => {
				const vRuns = mGrp.byVersion.get(ver) ?? [];
				const vOverall = summarizeModelWorkCell(`${mGrp.modelId}@${ver}`, 'ALL', vRuns);
				if (!vOverall) return null;
				const byBucket: Record<string, CrewModelWorkCell> = {};
				for (const b of buckets) {
					const bRuns = vRuns.filter((r) => resolveRunBucket(r, lens) === b.id);
					const bc = summarizeModelWorkCell(`${mGrp.modelId}@${ver}`, b.id, bRuns);
					if (bc) byBucket[b.id] = bc;
				}
				return {
					modelVersion: ver,
					overall: vOverall,
					byBucket,
				};
			})
			.filter((x): x is CrewModelVersionBreakdown => x !== null);

		// Strengths & weaknesses evaluated across primary buckets (fallback to tail only if exclusively untagged)
		const evalEntries: Array<{
			meta: CrewWorkDomainMeta;
			cell: CrewModelWorkCell;
			score: number;
			fleetScore: number;
			delta: number;
		}> = [];

		for (const b of primaryBuckets) {
			const cell = cells[`${mGrp.key}||${b.id}`];
			if (!cell || cell.n === 0) continue;
			const fleetScore = fleetStatsByBucket[b.id]?.composite ?? 70;
			evalEntries.push({
				meta: b,
				cell,
				score: cell.composite,
				fleetScore,
				delta: cell.composite - fleetScore,
			});
		}

		if (evalEntries.length === 0) {
			const tailCell = cells[`${mGrp.key}||${tailBucketId}`];
			const tailMeta = bucketMetaMap.get(tailBucketId);
			if (tailCell && tailCell.n > 0 && tailMeta) {
				const fleetScore = fleetStatsByBucket[tailBucketId]?.composite ?? 70;
				evalEntries.push({
					meta: tailMeta,
					cell: tailCell,
					score: tailCell.composite,
					fleetScore,
					delta: tailCell.composite - fleetScore,
				});
			}
		}

		const strengths: CrewModelStrengthWeakness[] = evalEntries
			.filter((e) => e.cell.passes > 0 && (e.score >= 78 || e.delta >= 6))
			.sort((a, b) => b.score - a.score || b.delta - a.delta || b.cell.n - a.cell.n)
			.slice(0, 2)
			.map((e) => ({
				bucketId: e.meta.id,
				bucketLabel: e.meta.label,
				bucketShort: e.meta.short,
				score: e.score,
				fleetScore: e.fleetScore,
				deltaVsFleet: e.delta,
				passRate: e.cell.passRate,
				medianMs: e.cell.medianMs,
				n: e.cell.n,
				passes: e.cell.passes,
				timeouts: e.cell.timeouts,
				confidenceTier: e.cell.confidenceTier,
				reason: formatStrengthReason(e.cell),
			}));

		const weaknesses: CrewModelStrengthWeakness[] = evalEntries
			.filter((e) => e.cell.passRate < 65 || e.delta <= -10 || e.cell.timeouts > 0)
			.sort((a, b) => a.score - b.score || a.delta - b.delta || b.cell.timeouts - a.cell.timeouts)
			.slice(0, 2)
			.map((e) => ({
				bucketId: e.meta.id,
				bucketLabel: e.meta.label,
				bucketShort: e.meta.short,
				score: e.score,
				fleetScore: e.fleetScore,
				deltaVsFleet: e.delta,
				passRate: e.cell.passRate,
				medianMs: e.cell.medianMs,
				n: e.cell.n,
				passes: e.cell.passes,
				timeouts: e.cell.timeouts,
				confidenceTier: e.cell.confidenceTier,
				reason: formatWeaknessReason(e.cell),
			}));

		byModel.push({
			key: mGrp.key,
			modelId: mGrp.modelId,
			modelFamily: mGrp.modelFamily,
			canonicalVersion,
			versions,
			provider: mGrp.provider,
			tier: mGrp.tier,
			overall,
			strengths,
			weaknesses,
			versionBreakdowns,
		});
	}

	byModel.sort(
		(a, b) =>
			b.overall.composite - a.overall.composite ||
			b.overall.n - a.overall.n ||
			a.key.localeCompare(b.key)
	);

	// Leaders per bucket and Work Track rows
	const leadersByBucket: Record<string, string | null> = {};
	const workTracks: CrewModelWorkTrackRow[] = [];

	for (const b of buckets) {
		const candidates: Array<{ model: CrewModelSummary; cell: CrewModelWorkCell }> = [];
		const trackEntries: CrewModelWorkTrackEntry[] = [];

		for (const m of byModel) {
			const cell = cells[`${m.key}||${b.id}`];
			if (!cell) continue;
			if (cell.passes > 0) {
				candidates.push({ model: m, cell });
			}
			trackEntries.push({
				modelKey: m.key,
				modelId: m.modelId,
				provider: m.provider,
				score: cell.composite,
				passRate: cell.passRate,
				firstPassRate: cell.firstPassRate,
				speedScore: cell.speedScore,
				valueScore: cell.valueScore,
				composite: cell.composite,
				n: cell.n,
				passes: cell.passes,
				timeouts: cell.timeouts,
				medianMs: cell.medianMs,
				confidenceTier: cell.confidenceTier,
				reason:
					cell.n === 0 && (cell.inProgressCount ?? 0) > 0
						? `${cell.inProgressCount} in progress`
						: cell.passRate < 65 || cell.timeouts > 0
							? formatWeaknessReason(cell)
							: formatStrengthReason(cell),
			});
		}

		let leaderKey: string | null = null;
		if (candidates.length > 0) {
			const ranked = candidates.filter((x) => x.cell.n >= 3);
			const pool = ranked.length > 0 ? ranked : candidates;
			pool.sort(
				(a, b2) =>
					b2.cell.composite - a.cell.composite ||
					b2.cell.passRate - a.cell.passRate ||
					b2.cell.n - a.cell.n ||
					a.model.key.localeCompare(b2.model.key)
			);
			leaderKey = pool[0].model.key;
		}
		leadersByBucket[b.id] = leaderKey;

		trackEntries.sort((a, b2) => b2.score - a.score || b2.passRate - a.passRate || b2.n - a.n);

		const settledTrackEntries = trackEntries.filter((e) => e.n > 0);
		const worst =
			settledTrackEntries.length > 0 ? settledTrackEntries[settledTrackEntries.length - 1] : null;
		const hasCaution =
			worst !== null &&
			worst.modelKey !== leaderKey &&
			(worst.score < 70 || worst.timeouts > 0 || worst.passes === 0);

		workTracks.push({
			bucketId: b.id,
			label: b.label,
			short: b.short,
			tiny: b.tiny,
			personas: b.personas || null,
			isCustom: Boolean(b.isCustom),
			totalRuns: (bucketRunsMap.get(b.id) ?? []).length,
			fleetStats: fleetStatsByBucket[b.id] ?? null,
			leaderModelKey: leaderKey,
			cautionModelKey: hasCaution ? worst.modelKey : null,
			cautionReason: hasCaution ? worst.reason : null,
			entries: trackEntries,
		});
	}

	// Pareto frontier & bench across all 4 X-axis modes
	const paretoByAxis: Record<CrewModelParetoXAxis, CrewModelParetoSeries> = {
		costPerPass: computeParetoSeries(byModel, 'costPerPass'),
		vvuPerDollar: computeParetoSeries(byModel, 'vvuPerDollar'),
		medianSpeed: computeParetoSeries(byModel, 'medianSpeed'),
		vvuPerMtok: computeParetoSeries(byModel, 'vvuPerMtok'),
	};

	// Topology shootout & slice-size degradation
	const topologyComparisons: CrewModelTopologyComparison[] = [];
	const sliceDegradation: CrewModelSliceDegradation[] = [];

	for (const m of byModel) {
		const mRuns = (modelGroups.get(m.key)?.runs ?? []).filter((r) => !isInProgressRun(r));
		const singleRuns = mRuns.filter(
			(r) => r.topology === 'single-freehand' || r.topology === 'solo-guided'
		);
		const fmLeanRuns = mRuns.filter((r) => r.topology === 'flashmob-lean');
		const fmGuidedRuns = mRuns.filter(
			(r) => r.topology === 'flashmob-guided' || r.topology === 'flashmob-audit'
		);
		const leanRuns = mRuns.filter((r) => r.promptWeight === 'lean');
		const guidedRuns = mRuns.filter((r) => r.promptWeight === 'guided');

		topologyComparisons.push({
			modelKey: m.key,
			modelId: m.modelId,
			provider: m.provider,
			singleFreehand: summarizeModelWorkCell(m.key, 'single-freehand', singleRuns),
			flashmobLean: summarizeModelWorkCell(m.key, 'flashmob-lean', fmLeanRuns),
			flashmobGuided: summarizeModelWorkCell(m.key, 'flashmob-guided', fmGuidedRuns),
			promptLean: summarizeModelWorkCell(m.key, 'prompt-lean', leanRuns),
			promptGuided: summarizeModelWorkCell(m.key, 'prompt-guided', guidedRuns),
		});

		const profile = resolveEffectiveUserProfile(userProfiles, m.modelId, m.modelFamily);
		const defaultThresh = m.tier === 'local' ? 1 : m.tier === 'standard' ? 2 : 3;

		sliceDegradation.push({
			modelKey: m.key,
			modelId: m.modelId,
			provider: m.provider,
			preferSingleBelowSlices: profile?.preferSingleBelowSlices ?? defaultThresh,
			bucket1to2: summarizeModelWorkCell(
				m.key,
				'slices-1-2',
				mRuns.filter((r) => r.sliceCount <= 2)
			),
			bucket3to4: summarizeModelWorkCell(
				m.key,
				'slices-3-4',
				mRuns.filter((r) => r.sliceCount >= 3 && r.sliceCount <= 4)
			),
			bucket5Plus: summarizeModelWorkCell(
				m.key,
				'slices-5+',
				mRuns.filter((r) => r.sliceCount >= 5)
			),
		});
	}

	// Wave pairings: cross-family verifiers & persona lanes
	const verifierResult = computeVerifierPairings(filteredWaveTelemetry);
	const personaLanes = computePersonaLanes(filteredWaveTelemetry, filteredRuns);

	// Honest tuning recommendations
	const recommendations = deriveModelTuningRecommendations(filteredRuns, userProfiles);

	// Coverage & sparsity diagnostics
	const totalRuns = filteredRuns.length;
	const inProgressRunCount = filteredRuns.filter((r) => isInProgressRun(r)).length;
	const liveRunCount = filteredRuns.filter(
		(r) => r.runSource === 'live_flashmob' || r.runSource === 'live_session'
	).length;
	const benchmarkRunCount = filteredRuns.filter(
		(r) => r.runSource === 'benchmark' || !r.runSource
	).length;
	const untaggedRunCount = (bucketRunsMap.get(tailBucketId) ?? []).length;
	const untaggedSharePct = totalRuns > 0 ? Math.round((untaggedRunCount / totalRuns) * 100) : 0;
	const populatedBucketCount = primaryBuckets.filter(
		(b) => (bucketRunsMap.get(b.id) ?? []).length > 0
	).length;
	const isSparseCoverage = totalRuns > 0 && (untaggedSharePct >= 25 || populatedBucketCount < 3);

	if (isSparseCoverage) {
		warnings.push(
			`Sparse work-type coverage: ${populatedBucketCount} populated bucket(s), ${untaggedSharePct}% untagged.`
		);
	}

	return {
		generatedAtMs: nowMs,
		horizon,
		lens,
		groupVersions,
		workspaceScope,
		enclaveNotice: workspaceScope === 'all' ? VERBATIM_ALL_WORKSPACES_ENCLAVE_NOTICE : null,
		dataSource: unresolvedCurrentWorkspace
			? 'empty'
			: (input.dataSource ?? (totalRuns > 0 ? 'sqlite' : 'empty')),
		totalRuns,
		liveRunCount,
		benchmarkRunCount,
		inProgressRunCount,
		modelsTracked: byModel.length,
		untaggedRunCount,
		untaggedSharePct,
		populatedBucketCount,
		isSparseCoverage,
		buckets,
		byModel,
		cells,
		fleetStatsByBucket,
		leadersByBucket,
		workTracks,
		paretoByAxis,
		topologyComparisons,
		sliceDegradation,
		verifierFamilies: verifierResult.families,
		verifierPairs: verifierResult.pairs,
		crossFamilyLift: verifierResult.crossFamilyLift,
		personaLanes,
		sessionFootprint,
		userProfiles: { ...userProfiles },
		recommendations,
		warnings,
	};
}
