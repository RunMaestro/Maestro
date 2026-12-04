/**
 * Electron-free stateful runtime runaway, rate, budget, circuit-breaker, and
 * file-watcher self-edit guards for Maestro Cue (`F-05`, `PM-08`, PR-2B).
 *
 * Shared by the desktop CueEngine and the standalone headless runner.
 */

import * as path from 'node:path';
import type { CueRunStatus } from '../../../shared/cue/contracts';

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const CHAIN_COUNTER_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CHAIN_COUNTERS = 10_000;

export const DEFAULT_MAX_CHAIN_RUNS = 25;
export const DEFAULT_MAX_RUNS_PER_HOUR = 60;
export const DEFAULT_CIRCUIT_BREAKER_FAILURES = 5;
export const DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS = 15 * 60 * 1000;
export const DEFAULT_SELF_EDIT_COOLDOWN_MS = 2_000;

export interface CueRuntimeGuardDecision {
	allowed: boolean;
	reason?: string;
	code?:
		| 'MAX_GLOBAL_CONCURRENT'
		| 'MAX_CHAIN_RUNS'
		| 'RATE_LIMIT_EXCEEDED'
		| 'CIRCUIT_BREAKER_OPEN'
		| 'DAILY_COST_CAP_EXCEEDED'
		| 'DAILY_TOKEN_CAP_EXCEEDED';
	cooldownUntil?: number;
	consecutiveFailures?: number;
}

export interface CircuitBreakerState {
	consecutiveFailures: number;
	openUntil: number | null;
	lastFailureAt: number | null;
}

export interface CueUsageBudgetSample {
	costUsd: number | null;
	totalTokens: number;
	timestamp?: number;
}

export interface CueDailyBudgetLimits {
	maxCostUsdPerDay?: number | null;
	maxTokensPerDay?: number | null;
	now?: number;
}

export interface CueDailyUsageTotals {
	totalCostUsd: number;
	totalTokens: number;
	samplesWithoutUsd: number;
	sampleCount: number;
}

export interface CueCircuitBreakerConfig {
	failureThreshold?: number;
	cooldownMs?: number;
	now?: number;
}

function normalizeRootKey(projectRoot: string): string {
	return path.resolve(projectRoot);
}

export class CueRuntimeGuards {
	private readonly chainRuns = new Map<string, { count: number; updatedAt: number }>();
	private readonly chainRunBonus = new Map<string, number>();
	private readonly hourlyStarts = new Map<string, number[]>();
	private readonly rateLimitBonus = new Map<string, { extra: number; expiresAt: number }>();
	private readonly circuitBreakers = new Map<string, CircuitBreakerState>();
	private readonly dailyUsage: Array<{
		timestamp: number;
		costUsd: number | null;
		totalTokens: number;
	}> = [];
	private dailyCostBumpUsd = 0;
	private dailyCostBumpExpiresAt = 0;
	private dailyTokenBump = 0;
	private dailyTokenBumpExpiresAt = 0;
	private readonly activeRunsByRoot = new Map<string, number>();
	private readonly lastRunEndedByRoot = new Map<string, number>();

	/** Check whether admitting a new run would exceed the global concurrency cap. */
	checkGlobalConcurrency(
		activeGlobalRuns: number,
		maxGlobalConcurrent?: number
	): CueRuntimeGuardDecision {
		if (
			typeof maxGlobalConcurrent !== 'number' ||
			!Number.isFinite(maxGlobalConcurrent) ||
			maxGlobalConcurrent <= 0
		) {
			return { allowed: true };
		}
		if (activeGlobalRuns >= maxGlobalConcurrent) {
			return {
				allowed: false,
				code: 'MAX_GLOBAL_CONCURRENT',
				reason: `Global Cue concurrency cap (${maxGlobalConcurrent}) reached (${activeGlobalRuns} active)`,
			};
		}
		return { allowed: true };
	}

	/**
	 * Check and atomically increment the per-chain run counter for `chainRootId`.
	 * Prevents multiplicative fan-out x chain-depth explosions (e.g. 3^10 = 59,049).
	 */
	tryConsumeChainRun(
		chainRootId: string | undefined,
		maxChainRuns: number = DEFAULT_MAX_CHAIN_RUNS,
		now: number = Date.now()
	): CueRuntimeGuardDecision {
		if (!chainRootId || !Number.isFinite(maxChainRuns) || maxChainRuns <= 0) {
			return { allowed: true };
		}
		this.pruneStaleChains(now);
		const entry = this.chainRuns.get(chainRootId);
		const current = entry ? entry.count : 0;
		const effectiveMax = maxChainRuns + (this.chainRunBonus.get(chainRootId) ?? 0);
		if (current >= effectiveMax) {
			return {
				allowed: false,
				code: 'MAX_CHAIN_RUNS',
				reason: `Chain "${chainRootId}" reached max_chain_runs (${effectiveMax}) - pausing further dispatches`,
			};
		}
		this.chainRuns.set(chainRootId, { count: current + 1, updatedAt: now });
		return { allowed: true };
	}

	/** Grant additional chain runs to `chainRootId` after an approved escalation (e.g. +25 runs). */
	grantExtraChainRuns(chainRootId: string, extraRuns: number): void {
		if (!chainRootId || !Number.isFinite(extraRuns) || extraRuns <= 0) return;
		const prev = this.chainRunBonus.get(chainRootId) ?? 0;
		this.chainRunBonus.set(chainRootId, prev + Math.floor(extraRuns));
	}

	getChainRunCount(chainRootId: string): number {
		return this.chainRuns.get(chainRootId)?.count ?? 0;
	}

	private pruneStaleChains(now: number): void {
		if (this.chainRuns.size < MAX_CHAIN_COUNTERS) return;
		const cutoff = now - CHAIN_COUNTER_TTL_MS;
		for (const [key, entry] of this.chainRuns) {
			if (entry.updatedAt < cutoff) {
				this.chainRuns.delete(key);
			}
		}
		// Hard bound fallback: drop oldest entries if still over limit.
		while (this.chainRuns.size >= MAX_CHAIN_COUNTERS) {
			const oldestKey = this.chainRuns.keys().next().value;
			if (oldestKey === undefined) break;
			this.chainRuns.delete(oldestKey);
		}
	}

	/**
	 * Sliding-window per-subscription firing rate limit (`max_runs_per_hour`).
	 * Checks without mutating; call `recordSubscriptionRunStart` when admitted.
	 */
	checkRateLimit(
		subKey: string,
		maxRunsPerHour?: number,
		now: number = Date.now()
	): CueRuntimeGuardDecision {
		if (
			typeof maxRunsPerHour !== 'number' ||
			!Number.isFinite(maxRunsPerHour) ||
			maxRunsPerHour <= 0
		) {
			return { allowed: true };
		}
		const cutoff = now - ONE_HOUR_MS;
		const recent = (this.hourlyStarts.get(subKey) ?? []).filter((ts) => ts > cutoff);
		if (recent.length === 0) {
			this.hourlyStarts.delete(subKey);
		} else {
			this.hourlyStarts.set(subKey, recent);
		}
		const bonus = this.rateLimitBonus.get(subKey);
		const extraRuns = bonus && bonus.expiresAt > now ? bonus.extra : 0;
		if (bonus && bonus.expiresAt <= now) {
			this.rateLimitBonus.delete(subKey);
		}
		const effectiveLimit = maxRunsPerHour + extraRuns;
		if (recent.length >= effectiveLimit) {
			return {
				allowed: false,
				code: 'RATE_LIMIT_EXCEEDED',
				reason: `Subscription rate limit exceeded (${recent.length}/${effectiveLimit} runs in the last hour)`,
			};
		}
		return { allowed: true };
	}

	/** Grant temporary extra hourly runs to `subKey` after an approved escalation. */
	grantRateLimitBump(
		subKey: string,
		extraRuns: number,
		ttlMs: number = ONE_HOUR_MS,
		now: number = Date.now()
	): void {
		if (!subKey || !Number.isFinite(extraRuns) || extraRuns <= 0) return;
		const prev = this.rateLimitBonus.get(subKey);
		const activePrev = prev && prev.expiresAt > now ? prev.extra : 0;
		this.rateLimitBonus.set(subKey, {
			extra: activePrev + Math.floor(extraRuns),
			expiresAt: Math.max(prev?.expiresAt ?? 0, now + Math.max(60_000, ttlMs)),
		});
	}

	recordSubscriptionRunStart(subKey: string, now: number = Date.now()): void {
		const cutoff = now - ONE_HOUR_MS;
		const recent = (this.hourlyStarts.get(subKey) ?? []).filter((ts) => ts > cutoff);
		recent.push(now);
		this.hourlyStarts.set(subKey, recent);
	}

	/** Check whether the consecutive-failure circuit breaker currently pauses `subKey`. */
	checkCircuitBreaker(subKey: string, now: number = Date.now()): CueRuntimeGuardDecision {
		const state = this.circuitBreakers.get(subKey);
		if (!state || state.openUntil === null) {
			return { allowed: true };
		}
		if (now < state.openUntil) {
			return {
				allowed: false,
				code: 'CIRCUIT_BREAKER_OPEN',
				consecutiveFailures: state.consecutiveFailures,
				cooldownUntil: state.openUntil,
				reason: `Subscription auto-paused by circuit breaker after ${state.consecutiveFailures} consecutive failures (cooldown until ${new Date(state.openUntil).toISOString()})`,
			};
		}
		// Cooldown elapsed: allow half-open probe.
		return { allowed: true };
	}

	/**
	 * Record a terminal run status for `subKey`.
	 * Returns `{ tripped: true, ... }` on the failure that trips (or re-trips) the breaker.
	 */
	recordRunOutcome(
		subKey: string,
		status: CueRunStatus,
		config: CueCircuitBreakerConfig = {}
	): { tripped: boolean; consecutiveFailures: number; cooldownUntil: number | null } {
		const threshold =
			typeof config.failureThreshold === 'number' &&
			Number.isFinite(config.failureThreshold) &&
			config.failureThreshold >= 1
				? Math.floor(config.failureThreshold)
				: DEFAULT_CIRCUIT_BREAKER_FAILURES;
		const cooldownMs =
			typeof config.cooldownMs === 'number' &&
			Number.isFinite(config.cooldownMs) &&
			config.cooldownMs >= 0
				? config.cooldownMs
				: DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS;
		const now = config.now ?? Date.now();

		if (status === 'completed') {
			this.circuitBreakers.delete(subKey);
			return { tripped: false, consecutiveFailures: 0, cooldownUntil: null };
		}
		if (status !== 'failed' && status !== 'timeout') {
			const existing = this.circuitBreakers.get(subKey);
			return {
				tripped: false,
				consecutiveFailures: existing?.consecutiveFailures ?? 0,
				cooldownUntil: existing?.openUntil ?? null,
			};
		}

		const prev = this.circuitBreakers.get(subKey) ?? {
			consecutiveFailures: 0,
			openUntil: null,
			lastFailureAt: null,
		};
		const consecutiveFailures = prev.consecutiveFailures + 1;
		const shouldTrip = consecutiveFailures >= threshold;
		const openUntil = shouldTrip ? now + cooldownMs : prev.openUntil;
		this.circuitBreakers.set(subKey, {
			consecutiveFailures,
			openUntil,
			lastFailureAt: now,
		});
		return {
			tripped: shouldTrip,
			consecutiveFailures,
			cooldownUntil: openUntil,
		};
	}

	getCircuitBreakerState(subKey: string): CircuitBreakerState | null {
		const state = this.circuitBreakers.get(subKey);
		return state ? { ...state } : null;
	}

	resetCircuitBreaker(subKey: string): void {
		this.circuitBreakers.delete(subKey);
	}

	/** Record usage from a completed run into the rolling 24h budget ledger. */
	recordUsage(sample: CueUsageBudgetSample, now: number = Date.now()): void {
		const ts = sample.timestamp ?? now;
		this.pruneOldUsage(now);
		const costUsd =
			typeof sample.costUsd === 'number' && Number.isFinite(sample.costUsd) && sample.costUsd >= 0
				? sample.costUsd
				: null;
		const totalTokens =
			typeof sample.totalTokens === 'number' &&
			Number.isFinite(sample.totalTokens) &&
			sample.totalTokens > 0
				? Math.floor(sample.totalTokens)
				: 0;
		if (costUsd === null && totalTokens === 0) return;
		this.dailyUsage.push({ timestamp: ts, costUsd, totalTokens });
	}

	getDailyUsageTotals(now: number = Date.now()): CueDailyUsageTotals {
		this.pruneOldUsage(now);
		let totalCostUsd = 0;
		let totalTokens = 0;
		let samplesWithoutUsd = 0;
		for (const item of this.dailyUsage) {
			if (item.costUsd !== null) totalCostUsd += item.costUsd;
			else samplesWithoutUsd++;
			totalTokens += item.totalTokens;
		}
		return {
			totalCostUsd,
			totalTokens,
			samplesWithoutUsd,
			sampleCount: this.dailyUsage.length,
		};
	}

	/**
	 * Enforce rolling 24h USD spend cap (`max_cost_usd_per_day`) AND deterministic
	 * token fallback (`max_tokens_per_day`, `PM-08`) when provider usage omits
	 * `totalCostUsd` (e.g. local models, Codex, Claude TUI, SSH streams).
	 */
	checkDailyBudget(limits: CueDailyBudgetLimits): CueRuntimeGuardDecision {
		const now = limits.now ?? Date.now();
		const totals = this.getDailyUsageTotals(now);

		const costBump = this.dailyCostBumpExpiresAt > now ? this.dailyCostBumpUsd : 0;
		const tokenBump = this.dailyTokenBumpExpiresAt > now ? this.dailyTokenBump : 0;

		if (
			typeof limits.maxCostUsdPerDay === 'number' &&
			Number.isFinite(limits.maxCostUsdPerDay) &&
			limits.maxCostUsdPerDay > 0 &&
			totals.totalCostUsd >= limits.maxCostUsdPerDay + costBump
		) {
			const effectiveUsd = limits.maxCostUsdPerDay + costBump;
			return {
				allowed: false,
				code: 'DAILY_COST_CAP_EXCEEDED',
				reason: `Daily Cue spend cap reached ($${totals.totalCostUsd.toFixed(2)} / $${effectiveUsd.toFixed(2)})`,
			};
		}

		if (
			typeof limits.maxTokensPerDay === 'number' &&
			Number.isFinite(limits.maxTokensPerDay) &&
			limits.maxTokensPerDay > 0 &&
			totals.totalTokens >= limits.maxTokensPerDay + tokenBump
		) {
			const effectiveTokens = limits.maxTokensPerDay + tokenBump;
			return {
				allowed: false,
				code: 'DAILY_TOKEN_CAP_EXCEEDED',
				reason: `Daily Cue token budget cap reached (${totals.totalTokens.toLocaleString()} / ${effectiveTokens.toLocaleString()} tokens)`,
			};
		}

		return { allowed: true };
	}

	/** Grant a temporary rolling-24h USD and/or token budget bump after an approved escalation. */
	grantDailyBudgetBump(
		bump: { extraCostUsd?: number; extraTokens?: number; ttlMs?: number },
		now: number = Date.now()
	): void {
		const ttl = Math.max(60_000, bump.ttlMs ?? ONE_DAY_MS);
		if (
			typeof bump.extraCostUsd === 'number' &&
			Number.isFinite(bump.extraCostUsd) &&
			bump.extraCostUsd > 0
		) {
			const active = this.dailyCostBumpExpiresAt > now ? this.dailyCostBumpUsd : 0;
			this.dailyCostBumpUsd = active + bump.extraCostUsd;
			this.dailyCostBumpExpiresAt = Math.max(this.dailyCostBumpExpiresAt, now + ttl);
		}
		if (
			typeof bump.extraTokens === 'number' &&
			Number.isFinite(bump.extraTokens) &&
			bump.extraTokens > 0
		) {
			const active = this.dailyTokenBumpExpiresAt > now ? this.dailyTokenBump : 0;
			this.dailyTokenBump = active + Math.floor(bump.extraTokens);
			this.dailyTokenBumpExpiresAt = Math.max(this.dailyTokenBumpExpiresAt, now + ttl);
		}
	}

	private pruneOldUsage(now: number): void {
		const cutoff = now - ONE_DAY_MS;
		while (this.dailyUsage.length > 0 && this.dailyUsage[0].timestamp < cutoff) {
			this.dailyUsage.shift();
		}
	}

	/** Track active runs per `projectRoot` for file-watcher self-edit loop suppression. */
	markRunStartedInRoot(projectRoot: string): void {
		const key = normalizeRootKey(projectRoot);
		this.activeRunsByRoot.set(key, (this.activeRunsByRoot.get(key) ?? 0) + 1);
	}

	markRunEndedInRoot(projectRoot: string, now: number = Date.now()): void {
		const key = normalizeRootKey(projectRoot);
		const next = Math.max(0, (this.activeRunsByRoot.get(key) ?? 0) - 1);
		if (next === 0) {
			this.activeRunsByRoot.delete(key);
		} else {
			this.activeRunsByRoot.set(key, next);
		}
		this.lastRunEndedByRoot.set(key, now);
	}

	/**
	 * Returns true while a Cue run is active in `projectRoot` OR within
	 * `cooldownMs` (default 2000ms) after the last run ended in `projectRoot`.
	 */
	isSelfEditSuppressed(
		projectRoot: string,
		cooldownMs: number = DEFAULT_SELF_EDIT_COOLDOWN_MS,
		now: number = Date.now()
	): boolean {
		const key = normalizeRootKey(projectRoot);
		if ((this.activeRunsByRoot.get(key) ?? 0) > 0) return true;
		const endedAt = this.lastRunEndedByRoot.get(key);
		if (endedAt !== undefined && now - endedAt < Math.max(0, cooldownMs)) {
			return true;
		}
		return false;
	}

	reset(): void {
		this.chainRuns.clear();
		this.chainRunBonus.clear();
		this.hourlyStarts.clear();
		this.rateLimitBonus.clear();
		this.circuitBreakers.clear();
		this.dailyUsage.length = 0;
		this.dailyCostBumpUsd = 0;
		this.dailyCostBumpExpiresAt = 0;
		this.dailyTokenBump = 0;
		this.dailyTokenBumpExpiresAt = 0;
		this.activeRunsByRoot.clear();
		this.lastRunEndedByRoot.clear();
	}
}

/**
 * Deterministic daily-budget contribution extracted from either live
 * `UsageStats` (from `CueRunResult.usage`) or a `SessionTokenSummary`.
 *
 * When a provider omits `totalCostUsd` (local models, Codex, Claude TUI, SSH
 * streams without USD), `costUsd` is `null` and `totalTokens` still feeds the
 * deterministic `max_tokens_per_day` fallback cap (`PM-08`).
 *
 * Lives in this Electron-free module (re-exported by `cue-token-accessor.ts`)
 * so `cue-run-manager.ts` never drags `stats-db.ts` / `electron` into
 * plain-Node bundles.
 */
export interface CueRunBudgetContribution {
	costUsd: number | null;
	totalTokens: number;
}

export interface CueBudgetUsageLike {
	totalCostUsd?: number | null;
	costUsd?: number | null;
	inputTokens?: number | null;
	outputTokens?: number | null;
	cacheReadInputTokens?: number | null;
	cacheReadTokens?: number | null;
	cacheCreationInputTokens?: number | null;
	cacheCreationTokens?: number | null;
}

export function extractRunBudgetContribution(
	usage: CueBudgetUsageLike | null | undefined
): CueRunBudgetContribution {
	if (!usage) {
		return { costUsd: null, totalTokens: 0 };
	}

	const rawCost =
		'totalCostUsd' in usage ? usage.totalCostUsd : 'costUsd' in usage ? usage.costUsd : undefined;
	const costUsd =
		typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;

	const inputTokens =
		typeof usage.inputTokens === 'number' &&
		Number.isFinite(usage.inputTokens) &&
		usage.inputTokens > 0
			? usage.inputTokens
			: 0;
	const outputTokens =
		typeof usage.outputTokens === 'number' &&
		Number.isFinite(usage.outputTokens) &&
		usage.outputTokens > 0
			? usage.outputTokens
			: 0;
	const cacheRead =
		'cacheReadInputTokens' in usage &&
		typeof usage.cacheReadInputTokens === 'number' &&
		Number.isFinite(usage.cacheReadInputTokens) &&
		usage.cacheReadInputTokens > 0
			? usage.cacheReadInputTokens
			: 'cacheReadTokens' in usage &&
				  typeof usage.cacheReadTokens === 'number' &&
				  Number.isFinite(usage.cacheReadTokens) &&
				  usage.cacheReadTokens > 0
				? usage.cacheReadTokens
				: 0;
	const cacheCreation =
		'cacheCreationInputTokens' in usage &&
		typeof usage.cacheCreationInputTokens === 'number' &&
		Number.isFinite(usage.cacheCreationInputTokens) &&
		usage.cacheCreationInputTokens > 0
			? usage.cacheCreationInputTokens
			: 'cacheCreationTokens' in usage &&
				  typeof usage.cacheCreationTokens === 'number' &&
				  Number.isFinite(usage.cacheCreationTokens) &&
				  usage.cacheCreationTokens > 0
				? usage.cacheCreationTokens
				: 0;

	return {
		costUsd,
		totalTokens: Math.floor(inputTokens + outputTokens + cacheRead + cacheCreation),
	};
}
