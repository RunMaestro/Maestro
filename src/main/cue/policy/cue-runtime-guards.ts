/**
 * Electron-free stateful runtime runaway, rate, budget, circuit-breaker, and
 * file-watcher self-edit guards for Maestro Cue (`F-05`, `PM-08`, PR-2B).
 *
 * Shared by the desktop CueEngine and the standalone headless runner.
 */

import * as path from 'node:path';
import type { CueRunStatus } from '../../../shared/cue/contracts';
import { CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS } from '../../../shared/cue/policy-registry';

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const CHAIN_COUNTER_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CHAIN_COUNTERS = 10_000;
const MAX_RATE_LIMIT_BONUS_KEYS = 10_000;

/** How often one chain has run, and the cap it was last checked against. */
interface ChainRunCounter {
	count: number;
	updatedAt: number;
	max: number;
}

export const DEFAULT_MAX_CHAIN_RUNS = 25;
export const DEFAULT_MAX_RUNS_PER_HOUR = 120;
export const DEFAULT_CIRCUIT_BREAKER_FAILURES = 5;
export const DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS =
	CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS.defaultValue * 60 * 1000;
/**
 * How long after a Cue run ends in a project its `file.changed` watchers ignore
 * changes there. Also the policy threshold: a subscription that sets
 * `self_edit_cooldown_ms` below this needs approval (`cue.risk.file-watcher-broad-glob`).
 */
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
	retryAfterMs?: number;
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

/** Runtime guards a `cue.risk.cost-or-rate-cap-bypass` waiver can lift. */
export type CueLiftableGuardKind = 'cost_cap' | 'rate_limit';

export interface CueDailyBudgetLimits {
	maxCostUsdPerDay?: number | null;
	maxTokensPerDay?: number | null;
	/**
	 * Fallback 24h token cap applied strictly to unpriced runs (`costUsd === null`)
	 * when the active boundary preset provides a token safety net alongside a USD cap.
	 */
	maxUnpricedTokensPerDay?: number | null;
	now?: number;
}

export interface CueDailyUsageTotals {
	totalCostUsd: number;
	totalTokens: number;
	unpricedTokens: number;
	samplesWithoutUsd: number;
	sampleCount: number;
}

export interface CueCircuitBreakerConfig {
	failureThreshold?: number;
	cooldownMs?: number;
	now?: number;
}

export interface CueRuntimeGuardHydrationData {
	usageSamples?: CueUsageBudgetSample[];
	firingTimestamps?: Array<{ subKey: string; timestamp: number }>;
}

export interface CueRuntimeGuardsOptions {
	/**
	 * Optional synchronous predicate validating whether a waiver backing a timed
	 * runtime-guard grant is still active (unrevoked, unexpired). When provided
	 * and returning `false` for a grant's `waiverId`, the grant is excluded from
	 * effective runtime limits immediately.
	 */
	isWaiverActive?: (waiverId: string) => boolean;
}

function normalizeRootKey(projectRoot: string): string {
	return path.resolve(projectRoot);
}

interface StoredDailyUsageSample {
	timestamp: number;
	costUsd: number | null;
	totalTokens: number;
}

interface TimedGrant {
	amount: number;
	expiresAt: number;
	waiverId?: string;
}

function guardLiftKey(
	guardKind: CueLiftableGuardKind,
	subKey: string,
	pipelineName: string | undefined
): string {
	return `${guardKind}\u0000${subKey}\u0000${pipelineName ?? ''}`;
}

function normalizeWaiverId(waiverId?: string): string | undefined {
	return typeof waiverId === 'string' && waiverId.length > 0 ? waiverId : undefined;
}

function pruneAndSumTimedGrants(
	grants: TimedGrant[],
	now: number,
	isWaiverActive?: (waiverId: string) => boolean
): number {
	let writeIdx = 0;
	let total = 0;
	for (let i = 0; i < grants.length; i++) {
		const grant = grants[i];
		if (grant.expiresAt > now) {
			grants[writeIdx++] = grant;
			if (grant.waiverId && isWaiverActive) {
				let active = false;
				try {
					active = isWaiverActive(grant.waiverId);
				} catch {
					active = false;
				}
				if (!active) {
					continue;
				}
			}
			total += grant.amount;
		}
	}
	grants.length = writeIdx;
	return total;
}

function addTimedGrant(
	grants: TimedGrant[],
	amount: number,
	expiresAt: number,
	now: number,
	waiverId?: string
): void {
	let writeIdx = 0;
	let merged = false;
	for (let i = 0; i < grants.length; i++) {
		const grant = grants[i];
		if (grant.expiresAt > now) {
			if (grant.expiresAt === expiresAt && grant.waiverId === waiverId) {
				grant.amount += amount;
				merged = true;
			}
			grants[writeIdx++] = grant;
		}
	}
	grants.length = writeIdx;
	if (!merged) {
		grants.push(waiverId !== undefined ? { amount, expiresAt, waiverId } : { amount, expiresAt });
	}
}

export class CueRuntimeGuards {
	private readonly isWaiverActive?: (waiverId: string) => boolean;
	private readonly chainRuns = new Map<string, ChainRunCounter>();
	private readonly chainRunBonus = new Map<string, number>();
	private readonly hourlyStarts = new Map<string, number[]>();
	private readonly rateLimitBonus = new Map<string, TimedGrant[]>();
	private readonly circuitBreakers = new Map<string, CircuitBreakerState>();
	private readonly dailyUsage: StoredDailyUsageSample[] = [];
	private readonly dailyCostBumps: TimedGrant[] = [];
	private readonly dailyTokenBumps: TimedGrant[] = [];
	/** Waiver-backed windows in which a guard does not apply to one subscription. */
	private readonly guardLifts = new Map<string, TimedGrant[]>();
	/** Times each policy session's lifts were cleared: see `guardLiftEpoch`. */
	private readonly guardLiftClears = new Map<string, number>();
	private guardLiftResets = 0;
	private readonly activeRunsByRoot = new Map<string, number>();
	private readonly lastRunEndedByRoot = new Map<string, number>();

	constructor(options?: CueRuntimeGuardsOptions) {
		this.isWaiverActive = options?.isWaiverActive;
	}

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
		const cutoff = now - CHAIN_COUNTER_TTL_MS;
		const existing = this.chainRuns.get(chainRootId);
		if (existing && existing.updatedAt >= cutoff) {
			const effectiveMax = maxChainRuns + (this.chainRunBonus.get(chainRootId) ?? 0);
			if (existing.count >= effectiveMax) {
				return {
					allowed: false,
					code: 'MAX_CHAIN_RUNS',
					reason: `Chain "${chainRootId}" reached max_chain_runs (${effectiveMax}) - pausing further dispatches`,
				};
			}
			this.chainRuns.set(chainRootId, {
				count: existing.count + 1,
				updatedAt: now,
				max: maxChainRuns,
			});
			return { allowed: true };
		}
		if (existing) {
			this.chainRuns.delete(chainRootId);
		}

		// New chain: make room by dropping expired counters, then the oldest chain
		// that ran once. A busy fleet starts more than 10,000 one-run chains a day
		// (every heartbeat is one), and those must not refuse new work. A chain that
		// ran again, or that is at its cap, is never dropped.
		if (this.chainRuns.size >= MAX_CHAIN_COUNTERS) {
			this.pruneExpiredChains(now);
			if (this.chainRuns.size >= MAX_CHAIN_COUNTERS && !this.evictOldestSingleRunChain()) {
				return {
					allowed: false,
					code: 'MAX_CHAIN_RUNS',
					reason: `Active chain counter capacity (${MAX_CHAIN_COUNTERS}) reached - refusing new chain "${chainRootId}" until live counters expire`,
				};
			}
		}
		this.chainRuns.set(chainRootId, { count: 1, updatedAt: now, max: maxChainRuns });
		return { allowed: true };
	}

	/** Release a previously reserved chain-run slot when admission rejects or drops queued work without executing it. */
	releaseChainRun(chainRootId: string | undefined): void {
		if (!chainRootId) return;
		const existing = this.chainRuns.get(chainRootId);
		if (!existing) return;
		if (existing.count <= 1) {
			this.chainRuns.delete(chainRootId);
		} else {
			this.chainRuns.set(chainRootId, { ...existing, count: existing.count - 1 });
		}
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

	/**
	 * Drop the oldest chain that ran once and is below its cap. If that chain runs
	 * again it is counted from 1, so the cap is late by one run at most. Returns
	 * false when every counter belongs to a chain that ran more than once.
	 */
	private evictOldestSingleRunChain(): boolean {
		for (const [key, entry] of this.chainRuns) {
			if (entry.count === 1 && entry.max > 1) {
				this.chainRuns.delete(key);
				this.chainRunBonus.delete(key);
				return true;
			}
		}
		return false;
	}

	private pruneExpiredChains(now: number): void {
		const cutoff = now - CHAIN_COUNTER_TTL_MS;
		for (const [key, entry] of this.chainRuns) {
			if (entry.updatedAt < cutoff) {
				this.chainRuns.delete(key);
			}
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
		const extraRuns = this.getActiveRateLimitBonus(subKey, now);
		const effectiveLimit = maxRunsPerHour + extraRuns;
		if (recent.length >= effectiveLimit) {
			let oldestTs = recent[0];
			for (let i = 1; i < recent.length; i++) {
				if (recent[i] < oldestTs) oldestTs = recent[i];
			}
			const cooldownUntil = oldestTs + ONE_HOUR_MS;
			const retryAfterMs = Math.max(1, cooldownUntil - now);
			return {
				allowed: false,
				code: 'RATE_LIMIT_EXCEEDED',
				cooldownUntil,
				retryAfterMs,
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
		now: number = Date.now(),
		expiresAtOverride?: number,
		waiverId?: string
	): void {
		if (!subKey || !Number.isFinite(extraRuns) || extraRuns <= 0) return;
		const flooredExtra = Math.floor(extraRuns);
		if (flooredExtra <= 0) return;
		const targetExpiry =
			typeof expiresAtOverride === 'number' && Number.isFinite(expiresAtOverride)
				? expiresAtOverride
				: now + Math.max(60_000, ttlMs);
		if (!Number.isFinite(targetExpiry) || targetExpiry <= now) return;
		if (!this.rateLimitBonus.has(subKey) && this.rateLimitBonus.size >= MAX_RATE_LIMIT_BONUS_KEYS) {
			this.pruneExpiredRateLimitBonuses(now);
		}
		const grants = this.rateLimitBonus.get(subKey) ?? [];
		addTimedGrant(grants, flooredExtra, targetExpiry, now, normalizeWaiverId(waiverId));
		this.rateLimitBonus.set(subKey, grants);
	}

	private getActiveRateLimitBonus(subKey: string, now: number): number {
		const grants = this.rateLimitBonus.get(subKey);
		if (!grants) return 0;
		const total = pruneAndSumTimedGrants(grants, now, this.isWaiverActive);
		if (grants.length === 0) {
			this.rateLimitBonus.delete(subKey);
		}
		return total;
	}

	private pruneExpiredRateLimitBonuses(now: number): void {
		for (const [key, grants] of this.rateLimitBonus) {
			pruneAndSumTimedGrants(grants, now);
			if (grants.length === 0) {
				this.rateLimitBonus.delete(key);
			}
		}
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
				retryAfterMs: Math.max(1, state.openUntil - now),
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
		let unpricedTokens = 0;
		let samplesWithoutUsd = 0;
		for (const item of this.dailyUsage) {
			if (item.costUsd !== null) {
				totalCostUsd += item.costUsd;
			} else {
				samplesWithoutUsd++;
				unpricedTokens += item.totalTokens;
			}
			totalTokens += item.totalTokens;
		}
		return {
			totalCostUsd,
			totalTokens,
			unpricedTokens,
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

		const costBump = pruneAndSumTimedGrants(this.dailyCostBumps, now, this.isWaiverActive);
		const tokenBump = pruneAndSumTimedGrants(this.dailyTokenBumps, now, this.isWaiverActive);

		if (
			typeof limits.maxCostUsdPerDay === 'number' &&
			Number.isFinite(limits.maxCostUsdPerDay) &&
			limits.maxCostUsdPerDay > 0 &&
			totals.totalCostUsd >= limits.maxCostUsdPerDay + costBump
		) {
			const effectiveUsd = limits.maxCostUsdPerDay + costBump;
			const oldestCostTs = this.findOldestUsageTimestamp(
				(item) => item.costUsd !== null && item.costUsd > 0
			);
			const retryInfo =
				oldestCostTs !== undefined
					? {
							cooldownUntil: oldestCostTs + ONE_DAY_MS,
							retryAfterMs: Math.max(1, oldestCostTs + ONE_DAY_MS - now),
						}
					: {};
			return {
				allowed: false,
				code: 'DAILY_COST_CAP_EXCEEDED',
				...retryInfo,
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
			const oldestTokenTs = this.findOldestUsageTimestamp((item) => item.totalTokens > 0);
			const retryInfo =
				oldestTokenTs !== undefined
					? {
							cooldownUntil: oldestTokenTs + ONE_DAY_MS,
							retryAfterMs: Math.max(1, oldestTokenTs + ONE_DAY_MS - now),
						}
					: {};
			return {
				allowed: false,
				code: 'DAILY_TOKEN_CAP_EXCEEDED',
				...retryInfo,
				reason: `Daily Cue token budget cap reached (${totals.totalTokens.toLocaleString()} / ${effectiveTokens.toLocaleString()} tokens)`,
			};
		}

		if (
			typeof limits.maxUnpricedTokensPerDay === 'number' &&
			Number.isFinite(limits.maxUnpricedTokensPerDay) &&
			limits.maxUnpricedTokensPerDay > 0 &&
			totals.unpricedTokens >= limits.maxUnpricedTokensPerDay + tokenBump
		) {
			const effectiveTokens = limits.maxUnpricedTokensPerDay + tokenBump;
			const oldestUnpricedTokenTs = this.findOldestUsageTimestamp(
				(item) => item.costUsd === null && item.totalTokens > 0
			);
			const retryInfo =
				oldestUnpricedTokenTs !== undefined
					? {
							cooldownUntil: oldestUnpricedTokenTs + ONE_DAY_MS,
							retryAfterMs: Math.max(1, oldestUnpricedTokenTs + ONE_DAY_MS - now),
						}
					: {};
			return {
				allowed: false,
				code: 'DAILY_TOKEN_CAP_EXCEEDED',
				...retryInfo,
				reason: `Daily Cue token budget cap reached (${totals.unpricedTokens.toLocaleString()} / ${effectiveTokens.toLocaleString()} unpriced tokens)`,
			};
		}

		return { allowed: true };
	}

	/** Grant a temporary rolling-24h USD and/or token budget bump after an approved escalation. */
	grantDailyBudgetBump(
		bump: {
			extraCostUsd?: number;
			extraTokens?: number;
			ttlMs?: number;
			expiresAt?: number;
			waiverId?: string;
		},
		now: number = Date.now()
	): void {
		const targetExpiry =
			typeof bump.expiresAt === 'number' && Number.isFinite(bump.expiresAt)
				? bump.expiresAt
				: now + Math.max(60_000, bump.ttlMs ?? ONE_DAY_MS);
		if (!Number.isFinite(targetExpiry) || targetExpiry <= now) return;
		const normalizedWaiverId = normalizeWaiverId(bump.waiverId);
		if (
			typeof bump.extraCostUsd === 'number' &&
			Number.isFinite(bump.extraCostUsd) &&
			bump.extraCostUsd > 0
		) {
			addTimedGrant(this.dailyCostBumps, bump.extraCostUsd, targetExpiry, now, normalizedWaiverId);
		}
		if (
			typeof bump.extraTokens === 'number' &&
			Number.isFinite(bump.extraTokens) &&
			bump.extraTokens > 0
		) {
			const flooredTokens = Math.floor(bump.extraTokens);
			if (flooredTokens > 0) {
				addTimedGrant(this.dailyTokenBumps, flooredTokens, targetExpiry, now, normalizedWaiverId);
			}
		}
	}

	/**
	 * Lift a guard (`cost_cap` or `rate_limit`) for one subscription until
	 * `expiresAt`, backed by a granted `cue.risk.cost-or-rate-cap-bypass` waiver.
	 * Revoking the waiver ends the lift at once (checked through `isWaiverActive`).
	 * The lift is bound to the pipeline the waiver was matched in: the same
	 * subscription in another pipeline is not lifted.
	 */
	liftGuard(
		guardKind: CueLiftableGuardKind,
		subKey: string,
		lift: { expiresAt: number; waiverId: string; pipelineName?: string; epoch?: string },
		now: number = Date.now()
	): boolean {
		const waiverId = normalizeWaiverId(lift.waiverId);
		if (!subKey || !waiverId || !Number.isFinite(lift.expiresAt) || lift.expiresAt <= now) {
			return false;
		}
		// The waiver was matched against the config as it was when the lookup
		// began. A reload since then may have changed the subscription, so the
		// answer no longer says anything about the one that is loaded now.
		if (
			lift.epoch !== undefined &&
			lift.epoch !== this.guardLiftEpoch(subKey.split('\u0000')[0] ?? '')
		) {
			return false;
		}
		const key = guardLiftKey(guardKind, subKey, lift.pipelineName);
		if (!this.guardLifts.has(key) && this.guardLifts.size >= MAX_RATE_LIMIT_BONUS_KEYS) {
			for (const [k, grants] of this.guardLifts) {
				pruneAndSumTimedGrants(grants, now);
				if (grants.length === 0) this.guardLifts.delete(k);
			}
		}
		const grants = this.guardLifts.get(key) ?? [];
		addTimedGrant(grants, 1, lift.expiresAt, now, waiverId);
		this.guardLifts.set(key, grants);
		return true;
	}

	/**
	 * A token that changes whenever this policy session's lifts are cleared
	 * (config reload, removal, reset). Read it before an async waiver lookup and
	 * hand it to `liftGuard`, which then refuses a lift the lookup matched
	 * against a config that has since been replaced.
	 */
	guardLiftEpoch(sessionId: string): string {
		return `${this.guardLiftResets}:${this.guardLiftClears.get(sessionId) ?? 0}`;
	}

	/**
	 * Drop every waiver-backed lift held for one policy session. A lift records
	 * only the waiver and its expiry, not the subscription hashes the waiver
	 * matched, so a reloaded config must not keep it: the next guard hit looks
	 * the waiver up again against the saved subscription, and an unchanged one
	 * is lifted again while an edited one is not.
	 */
	clearGuardLiftsForSession(sessionId: string): void {
		if (!sessionId) return;
		this.guardLiftClears.set(sessionId, (this.guardLiftClears.get(sessionId) ?? 0) + 1);
		for (const key of this.guardLifts.keys()) {
			if (key.split('\u0000')[1] === sessionId) this.guardLifts.delete(key);
		}
	}

	/** Whether a waiver-backed lift of `guardKind` is live for this subscription in this pipeline. */
	isGuardLifted(
		guardKind: CueLiftableGuardKind,
		subKey: string,
		pipelineName: string | undefined,
		now: number = Date.now()
	): boolean {
		const key = guardLiftKey(guardKind, subKey, pipelineName);
		const grants = this.guardLifts.get(key);
		if (!grants) return false;
		const live = pruneAndSumTimedGrants(grants, now, this.isWaiverActive) > 0;
		if (grants.length === 0) this.guardLifts.delete(key);
		return live;
	}

	private findOldestUsageTimestamp(
		predicate: (item: StoredDailyUsageSample) => boolean
	): number | undefined {
		let oldestMatching: number | undefined;
		let oldestAny: number | undefined;
		for (const item of this.dailyUsage) {
			if (oldestAny === undefined || item.timestamp < oldestAny) {
				oldestAny = item.timestamp;
			}
			if (predicate(item) && (oldestMatching === undefined || item.timestamp < oldestMatching)) {
				oldestMatching = item.timestamp;
			}
		}
		return oldestMatching ?? oldestAny;
	}

	private pruneOldUsage(now: number): void {
		const cutoff = now - ONE_DAY_MS;
		if (this.dailyUsage.length === 0) return;
		let writeIdx = 0;
		for (let i = 0; i < this.dailyUsage.length; i++) {
			const item = this.dailyUsage[i];
			if (item.timestamp > cutoff) {
				this.dailyUsage[writeIdx++] = item;
			}
		}
		this.dailyUsage.length = writeIdx;
	}

	/**
	 * Reload rolling 24h usage totals and rolling 1h per-subscription firing
	 * timestamps from persisted `cue_events` history on engine startup so
	 * restarts never clear active spending or rate windows.
	 */
	hydrateFromHistory(data: CueRuntimeGuardHydrationData, now: number = Date.now()): void {
		const usageCutoff = now - ONE_DAY_MS;
		this.dailyUsage.length = 0;
		if (Array.isArray(data.usageSamples)) {
			for (const sample of data.usageSamples) {
				const ts = sample.timestamp ?? now;
				if (!Number.isFinite(ts) || ts <= usageCutoff) continue;
				const costUsd =
					typeof sample.costUsd === 'number' &&
					Number.isFinite(sample.costUsd) &&
					sample.costUsd >= 0
						? sample.costUsd
						: null;
				const totalTokens =
					typeof sample.totalTokens === 'number' &&
					Number.isFinite(sample.totalTokens) &&
					sample.totalTokens > 0
						? Math.floor(sample.totalTokens)
						: 0;
				if (costUsd === null && totalTokens === 0) continue;
				this.dailyUsage.push({ timestamp: ts, costUsd, totalTokens });
			}
		}

		const hourlyCutoff = now - ONE_HOUR_MS;
		this.hourlyStarts.clear();
		if (Array.isArray(data.firingTimestamps)) {
			for (const entry of data.firingTimestamps) {
				if (!entry.subKey || !Number.isFinite(entry.timestamp) || entry.timestamp <= hourlyCutoff) {
					continue;
				}
				const list = this.hourlyStarts.get(entry.subKey);
				if (list) {
					list.push(entry.timestamp);
				} else {
					this.hourlyStarts.set(entry.subKey, [entry.timestamp]);
				}
			}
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
		this.dailyCostBumps.length = 0;
		this.dailyTokenBumps.length = 0;
		this.guardLifts.clear();
		this.guardLiftClears.clear();
		this.guardLiftResets++;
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
