/**
 * Phase 7B: Electron-Free Evidence-Grounded Trophy Case Evaluator
 * (`src/main/crew/trophy-evaluator.ts`).
 *
 * Computes strictly the 5 canonical receipt-backed personal records/milestones
 * (`expansion-board.md` Post #17 & #18, Floor #12, `metrics-expansion-spec.md` Section 4):
 * 1. `clean_sweep_streak`: >= 10 consecutive first-pass verified gates (retry churn breaks streak).
 * 2. `cache_whisperer`: >= 85% cache hit over >= 20 runs with >= $25 verified savings,
 *    requiring `accepted_by != null` and `checker != persona`, excluding synthetic/zero-cost turns.
 * 3. `shield_wall`: >= 10 verified critical attack vectors blocked.
 * 4. `bloat_slayer`: >= $10,000 verified scope bloat cut.
 * 5. `personal_best_yield`: highest single-run `VV / 1M billable tokens` with `effective_vv >= 5.0`
 *    and `billableTokens >= 1_000`, linked to the winning `canonicalId`.
 *
 * Evidence sources:
 * - Maestro's own FlashMob run cache (`crew-cache.sqlite`, Tier B rows synced from
 *   `wave-telemetry.sqlite` and verified `board.md` posts). Those rows carry gate outcomes,
 *   retries, acceptance, tokens, and verified value, so `clean_sweep_streak` and
 *   `personal_best_yield` are computed from them.
 * - An injected in-memory `CrewLedgerSnapshot`. Maestro never reads Crew Desktop's `ledger.db`,
 *   so in the app this snapshot is empty. `cache_whisperer`, `shield_wall`, and `bloat_slayer`
 *   need measures only that ledger records (cache savings in USD, blocked attack vectors, scope
 *   cut in USD), so they are reported only when a connected snapshot is supplied; otherwise the
 *   case lists just the trophies that can actually unlock.
 *
 * Hard Invariants:
 * - Zero XP, zero participation trophies, zero banter/kudos inputs (`INV-CREW-FUN-01`).
 * - Strictly Tier A audited VV (`INV-14`): Go Fast, Tier C, unaccepted, failed gates,
 *   self-certified runs, and retry churn NEVER unlock or advance trophies.
 * - `proofIds` strictly capped at `<= 25` (`TROPHY_MAX_PROOF_IDS`).
 * - Shared poison filter (`!isFinite`, `< 0`, `ts > nowMs + 300_000`) & enclave compartment wall.
 * - Basename-only `projectNames` (`INV-13`) and DLP scrubbing via `redactCrewPayload`.
 */

import * as crypto from 'crypto';
import {
	TROPHY_BLOAT_SLAYER_TARGET_USD,
	TROPHY_CACHE_WHISPERER_MIN_HIT_PCT,
	TROPHY_CACHE_WHISPERER_MIN_RUNS,
	TROPHY_CACHE_WHISPERER_MIN_SAVINGS_USD,
	TROPHY_CLEAN_SWEEP_TARGET,
	TROPHY_MAX_PROOF_IDS,
	TROPHY_PERSONAL_BEST_MIN_BILLABLE_TOKENS,
	TROPHY_PERSONAL_BEST_MIN_VV,
	TROPHY_SHIELD_WALL_TARGET,
} from '../../shared/crew/constants';
import type {
	CrewAnalyticsScopeMeta,
	CrewTrophyCase,
	CrewTrophyRecord,
	CrewWorkspaceScope,
} from '../../shared/crew/types';
import {
	isCompartmentAllowed,
	isPoisonedMetric,
	isPoisonedTimestamp,
	type AnalyticsWorkspaceInput,
} from './analytics-engine';
import type { CrewLocalPersonaRunRow } from './crew-cache-db';
import { normalizePersonaToken } from './diff-attribution';
import { redactCrewPayload } from './dlp-redactor';
import type {
	CrewLedgerEffortRow,
	CrewLedgerPersonaStatRow,
	CrewLedgerRunRow,
	CrewLedgerSnapshot,
	CrewLedgerTeamRow,
} from './crew-ledger-types';
import { computeEffectiveVerifiedValue } from './unifier';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EvaluateTrophyCaseInput {
	personaId: string;
	ledger?: CrewLedgerSnapshot | null;
	/**
	 * Maestro's cached persona runs (`crew-cache.sqlite`). Only FlashMob (`sourceTier: 'B'`) rows
	 * are read: Tier A rows mirror the ledger snapshot and Tier C rows never pass a gate.
	 */
	localRuns?: readonly CrewLocalPersonaRunRow[];
	/** Optional workspace wave telemetry used to detect self-certification (`checker === persona`). */
	workspaces?: readonly AnalyticsWorkspaceInput[];
	workspaceHash?: string | null;
	workspaceScope?: CrewWorkspaceScope;
	allWorkspaces?: boolean;
	enclaveId?: string | null;
	sanitized?: boolean;
	nowMs?: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clampPct(n: number): number {
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.min(100, Math.round(n * 100) / 100));
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

function round4(n: number): number {
	return Math.round(n * 10_000) / 10_000;
}

function computeProofHash(ids: readonly string[]): string | null {
	if (ids.length === 0) return null;
	return crypto.createHash('sha256').update(ids.join('|')).digest('hex').slice(0, 16);
}

function isStatPoisonedForTrophy(stat: CrewLedgerPersonaStatRow, nowMs: number): boolean {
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
	return false;
}

function buildSelfCheckedSliceKeys(
	personaId: string,
	workspaces: readonly AnalyticsWorkspaceInput[],
	stats: readonly CrewLedgerPersonaStatRow[],
	effortsById: ReadonlyMap<string, CrewLedgerEffortRow>,
	runsById: ReadonlyMap<string, CrewLedgerRunRow>
): Set<string> {
	const selfChecked = new Set<string>();

	// 1. From Tier B wave_events where checker_handle resolves to the same persona
	for (const ws of workspaces) {
		const handleMap = new Map<string, string>();
		for (const board of ws.boards ?? []) {
			for (const [handle, brief] of Object.entries(board.briefs)) {
				const p = normalizePersonaToken(brief.personaName) ?? normalizePersonaToken(handle);
				if (p) handleMap.set(`${board.slug}::${handle}`, p);
			}
		}
		for (const ev of ws.waveTelemetry ?? []) {
			const w = normalizePersonaToken(ev.personaId);
			if (w !== personaId) continue;
			const c = ev.checkerHandle
				? (handleMap.get(`${ev.flashmobSlug}::${ev.checkerHandle}`) ??
					normalizePersonaToken(ev.checkerHandle))
				: null;
			if (c === personaId && ev.sliceId) {
				selfChecked.add(`${ws.workspaceHash}::${ev.sliceId}`);
			}
		}
	}

	// 2. From Tier A self-verification where the same persona logged both writer work and
	//    `slicesVerified > 0` on the same `(effortId, sliceId)` with no distinct verifier present.
	const verifiersByEffortSlice = new Map<string, Set<string>>();
	for (const stat of stats) {
		if (stat.slicesVerified <= 0) continue;
		const linkedRun = stat.runId ? runsById.get(stat.runId) : undefined;
		const sliceId = stat.sliceId ?? linkedRun?.sliceId ?? null;
		const p = normalizePersonaToken(stat.personaId);
		if (!sliceId || !p) continue;
		const k = `${stat.effortId}::${sliceId}`;
		const set = verifiersByEffortSlice.get(k) ?? new Set<string>();
		set.add(p);
		verifiersByEffortSlice.set(k, set);
	}
	for (const [effortSliceKey, verifiers] of verifiersByEffortSlice.entries()) {
		if (verifiers.size === 1 && verifiers.has(personaId)) {
			const [effortId, sliceId] = effortSliceKey.split('::');
			const effort = effortsById.get(effortId);
			if (effort && sliceId) {
				selfChecked.add(`${effort.workspaceHash}::${sliceId}`);
			}
		}
	}

	return selfChecked;
}

// ---------------------------------------------------------------------------
// Main Evaluator
// ---------------------------------------------------------------------------

/**
 * Evaluate the evidence-grounded personal records/milestones for a persona: all 5 with a
 * connected ledger snapshot, otherwise the 2 that FlashMob run data can unlock.
 */
export function evaluatePersonaTrophyCase(input: EvaluateTrophyCaseInput): CrewTrophyCase {
	const nowMs = input.nowMs ?? Date.now();
	const sanitized = input.sanitized === true;
	const targetPersona =
		normalizePersonaToken(input.personaId) ?? input.personaId.trim().toLowerCase();
	const workspaceScope: CrewWorkspaceScope =
		input.allWorkspaces === true
			? 'all'
			: (input.workspaceScope ?? (input.workspaceHash ? 'current' : 'all'));
	const workspaceHash = input.workspaceHash ?? null;
	const enclaveId = input.enclaveId?.trim() || null;

	let regulatedRowsWithheldCount = input.ledger?.regulatedEffortsWithheldCount ?? 0;
	let poisonedRowsRejectedCount = 0;

	const allowedEffortIds = new Set<string>();
	const effortsById = new Map<string, CrewLedgerEffortRow>();
	const runsById = new Map<string, CrewLedgerRunRow>();
	const allAllowedStats: CrewLedgerPersonaStatRow[] = [];
	const personaStats: CrewLedgerPersonaStatRow[] = [];

	if (input.ledger && input.ledger.ledgerStatus === 'connected') {
		const teamsById = new Map<string, CrewLedgerTeamRow>();
		for (const t of input.ledger.teams) {
			teamsById.set(t.teamId, t);
		}

		for (const effort of input.ledger.efforts) {
			const team = effort.teamId ? teamsById.get(effort.teamId) : undefined;
			const effectiveEnclave = effort.enclaveId ?? team?.enclaveId ?? null;
			const effectivePosture = team?.compliancePosture ?? null;

			if (
				!isCompartmentAllowed(
					{ enclaveId: effectiveEnclave, compliancePosture: effectivePosture },
					enclaveId
				)
			) {
				regulatedRowsWithheldCount += 1;
				continue;
			}
			if (
				workspaceScope === 'current' &&
				(!workspaceHash || effort.workspaceHash !== workspaceHash)
			) {
				continue;
			}

			allowedEffortIds.add(effort.effortId);
			effortsById.set(effort.effortId, effort);
		}

		for (const run of input.ledger.runs) {
			if (!allowedEffortIds.has(run.effortId)) continue;
			if (isPoisonedTimestamp(run.startedAtMs, nowMs)) {
				poisonedRowsRejectedCount += 1;
				continue;
			}
			runsById.set(run.runId, run);
		}

		// Deduplicate stat rows by statId (or idempotencyKey) so duplicates never inflate totals
		const seenStatIds = new Set<number>();
		const seenIdemKeys = new Set<string>();

		for (const stat of input.ledger.personaRunStats) {
			if (!allowedEffortIds.has(stat.effortId)) continue;
			if (isStatPoisonedForTrophy(stat, nowMs)) {
				poisonedRowsRejectedCount += 1;
				continue;
			}
			if (seenStatIds.has(stat.statId)) continue;
			if (stat.idempotencyKey && seenIdemKeys.has(stat.idempotencyKey)) continue;
			seenStatIds.add(stat.statId);
			if (stat.idempotencyKey) seenIdemKeys.add(stat.idempotencyKey);

			const linkedRun = stat.runId ? runsById.get(stat.runId) : undefined;
			const effectiveMode =
				stat.workflowMode === 'fast' || linkedRun?.workflowMode === 'fast' ? 'fast' : 'standard';
			// INV-14: Go Fast runs are strictly excluded from ALL 5 trophies!
			if (effectiveMode === 'fast') continue;

			allAllowedStats.push(stat);
			const p = normalizePersonaToken(stat.personaId);
			if (p === targetPersona) {
				personaStats.push(stat);
			}
		}
	}

	// FlashMob runs from Maestro's own cache become stat-shaped rows for this persona. They keep
	// their own workspace and canonical ID, and never feed the ledger-only self-verification
	// check below (their `slicesVerified` counts the writer's passed slice, not a verifier).
	const localRunWorkspaces = new Map<
		CrewLedgerPersonaStatRow,
		{ workspaceHash: string; workspaceLabel: string }
	>();
	const canonicalIds = new Map<CrewLedgerPersonaStatRow, string>();
	const seenLocalRunIds = new Set<string>();
	const ledgerIdemKeys = new Set(
		personaStats.map((stat) => stat.idempotencyKey).filter((key): key is string => !!key)
	);
	let localStatId = 0;
	for (const run of input.localRuns ?? []) {
		if (run.sourceTier !== 'B' || run.workflowMode === 'fast') continue;
		if (run.idempotencyKey && ledgerIdemKeys.has(run.idempotencyKey)) continue;
		if ((run.enclaveId?.trim() || null) !== enclaveId) continue;
		if (workspaceScope === 'current' && (!workspaceHash || run.workspaceHash !== workspaceHash)) {
			continue;
		}
		if (normalizePersonaToken(run.personaId) !== targetPersona) continue;
		if (seenLocalRunIds.has(run.localRunId)) continue;
		seenLocalRunIds.add(run.localRunId);
		localStatId -= 1;
		const stat: CrewLedgerPersonaStatRow = {
			statId: localStatId,
			idempotencyKey: run.idempotencyKey,
			effortId: run.effortId ?? `flashmob:${run.flashmobSlug ?? run.taskId ?? run.localRunId}`,
			runId: null,
			personaId: run.personaId,
			harnessType: 'flashmob',
			milestoneId: null,
			currentFocus: run.summary,
			sliceId: run.sliceId,
			workflowMode: run.workflowMode,
			tokensInput: run.tokensInput,
			tokensOutput: run.tokensOutput,
			tokensCacheRead: run.tokensCacheRead,
			tokensCacheWrite: run.tokensCacheWrite,
			costUsd: run.costUsd,
			cacheSavingsUsd: null,
			durationMs: run.durationMs,
			latencyP95Ms: null,
			rawVerifiedValueVv: run.verifiedValueVv,
			effectiveVerifiedValueVv: run.verifiedValueVv,
			acceptedBy: run.acceptedBy,
			gatePassed: run.gatePassed,
			isRetryChurn: run.isRetryChurn,
			bloatCutUsd: run.bloatCutUsd,
			slicesVerified: run.slicesVerified,
			frictionRemoved: run.frictionRemoved,
			vectorsBlocked: run.vectorsBlocked,
			openCriticalRisks: run.openCriticalRisks,
			createdAtMs: run.createdAtMs,
		};
		if (isStatPoisonedForTrophy(stat, nowMs)) {
			poisonedRowsRejectedCount += 1;
			continue;
		}
		localRunWorkspaces.set(stat, {
			workspaceHash: run.workspaceHash,
			workspaceLabel: run.workspaceLabel,
		});
		canonicalIds.set(stat, `local:${run.localRunId}`);
		personaStats.push(stat);
	}

	const workspaceOfStat = (
		stat: CrewLedgerPersonaStatRow
	): { workspaceHash: string; workspaceLabel: string } | undefined =>
		localRunWorkspaces.get(stat) ?? effortsById.get(stat.effortId);
	const canonicalIdOf = (stat: CrewLedgerPersonaStatRow): string =>
		canonicalIds.get(stat) ?? `ledger:stat:${stat.statId}`;

	const selfCheckedSlices = buildSelfCheckedSliceKeys(
		targetPersona,
		input.workspaces ?? [],
		allAllowedStats,
		effortsById,
		runsById
	);

	// Helper to check if a stat row is self-certified (`checker === persona`)
	const isSelfCertifiedStat = (stat: CrewLedgerPersonaStatRow): boolean => {
		const workspace = workspaceOfStat(stat);
		const linkedRun = stat.runId ? runsById.get(stat.runId) : undefined;
		const sliceId = stat.sliceId ?? linkedRun?.sliceId ?? null;
		if (!workspace || !sliceId) return false;
		return selfCheckedSlices.has(`${workspace.workspaceHash}::${sliceId}`);
	};

	const projectNameForStat = (stat: CrewLedgerPersonaStatRow): string =>
		workspaceOfStat(stat)?.workspaceLabel ?? 'workspace';

	// -----------------------------------------------------------------------
	// Trophy 1: `clean_sweep_streak`
	// Longest consecutive chronological sequence of >= 10 distinct non-Go-Fast
	// verified slices where EVERY slice is first-pass clean (`gatePassed &&
	// !isRetryChurn && acceptedBy != null`, not self-certified). Any failed gate
	// or retry churn resets streak to 0.
	// -----------------------------------------------------------------------
	interface CollapsedSliceForStreak {
		sliceKey: string;
		canonicalId: string;
		timestampMs: number;
		cleanFirstPass: boolean;
		hadFailOrRetry: boolean;
		projectName: string;
	}

	const streakSliceMap = new Map<string, CollapsedSliceForStreak>();
	for (const stat of personaStats) {
		const linkedRun = stat.runId ? runsById.get(stat.runId) : undefined;
		const logicalSlice = stat.sliceId ?? linkedRun?.sliceId ?? `stat:${stat.statId}`;
		const sliceKey = `${workspaceOfStat(stat)?.workspaceHash ?? 'ws'}::${logicalSlice}`;
		const canonicalId = canonicalIdOf(stat);
		const isSelf = isSelfCertifiedStat(stat);
		const isClean = stat.gatePassed && !stat.isRetryChurn && stat.acceptedBy !== null && !isSelf;
		const isBreaker = !stat.gatePassed || stat.isRetryChurn;

		const existing = streakSliceMap.get(sliceKey);
		if (!existing) {
			streakSliceMap.set(sliceKey, {
				sliceKey,
				canonicalId,
				timestampMs: stat.createdAtMs,
				cleanFirstPass: isClean && !isBreaker,
				hadFailOrRetry: isBreaker,
				projectName: projectNameForStat(stat),
			});
		} else {
			existing.timestampMs = Math.min(existing.timestampMs, stat.createdAtMs);
			if (isBreaker) {
				existing.hadFailOrRetry = true;
				existing.cleanFirstPass = false;
			} else if (!existing.hadFailOrRetry && isClean) {
				existing.cleanFirstPass = true;
			}
		}
	}

	const chronologicalSlices = Array.from(streakSliceMap.values()).sort(
		(a, b) => a.timestampMs - b.timestampMs || a.canonicalId.localeCompare(b.canonicalId)
	);

	let bestStreak: CollapsedSliceForStreak[] = [];
	let currentStreak: CollapsedSliceForStreak[] = [];
	let unlockedAtStreakMs: number | null = null;

	for (const slice of chronologicalSlices) {
		if (slice.cleanFirstPass) {
			currentStreak.push(slice);
			if (unlockedAtStreakMs === null && currentStreak.length >= TROPHY_CLEAN_SWEEP_TARGET) {
				unlockedAtStreakMs = slice.timestampMs;
			}
			if (currentStreak.length > bestStreak.length) {
				bestStreak = [...currentStreak];
			}
		} else {
			currentStreak = [];
		}
	}

	const cleanSweepUnlocked = bestStreak.length >= TROPHY_CLEAN_SWEEP_TARGET;
	const cleanSweepProofIds = bestStreak.slice(0, TROPHY_MAX_PROOF_IDS).map((s) => s.canonicalId);
	const cleanSweepProjects = Array.from(new Set(bestStreak.map((s) => s.projectName))).slice(0, 10);

	const cleanSweepTrophy: CrewTrophyRecord = {
		trophyId: 'clean_sweep_streak',
		title: 'Clean Sweep Streak',
		description: '10+ consecutive first-pass verified gates without retry churn',
		unlocked: cleanSweepUnlocked,
		unlockedAtMs: cleanSweepUnlocked ? unlockedAtStreakMs : null,
		currentValue: bestStreak.length,
		targetValue: TROPHY_CLEAN_SWEEP_TARGET,
		unit: 'slices',
		progressPct: clampPct((bestStreak.length / TROPHY_CLEAN_SWEEP_TARGET) * 100),
		proofIds: cleanSweepProofIds,
		totalQualifyingReceipts: bestStreak.length,
		proofHash: computeProofHash(bestStreak.map((s) => s.canonicalId)),
		projectNames: cleanSweepProjects,
		summaryLine: cleanSweepUnlocked
			? `${bestStreak.length} consecutive 1st-pass verified gates`
			: `${bestStreak.length}/${TROPHY_CLEAN_SWEEP_TARGET} consecutive 1st-pass gates`,
		winningCanonicalId:
			cleanSweepUnlocked && bestStreak.length > 0
				? bestStreak[bestStreak.length - 1].canonicalId
				: null,
	};

	// -----------------------------------------------------------------------
	// Trophy 2: `cache_whisperer`
	// >= 85% cache hit over >= 20 qualifying verified priced runs with >= $25
	// verified savings, requiring `acceptedBy != null` and `checker != persona`,
	// strictly excluding synthetic/zero-cost turns (`costUsd <= 0`).
	// -----------------------------------------------------------------------
	const cacheQualifying = personaStats
		.filter((stat) => {
			if (!stat.gatePassed || stat.isRetryChurn) return false;
			if (stat.acceptedBy === null) return false;
			if (isSelfCertifiedStat(stat)) return false;
			// Strictly exclude synthetic / zero-cost / unpriced turns
			if (stat.costUsd === null || stat.costUsd <= 0) return false;
			const denom = stat.tokensInput + stat.tokensCacheRead + stat.tokensCacheWrite;
			return denom > 0;
		})
		.sort((a, b) => a.createdAtMs - b.createdAtMs || a.statId - b.statId);

	let totalCacheRead = 0;
	let totalCacheDenom = 0;
	let totalCacheSavingsUsd = 0;
	let cacheUnlockedAtMs: number | null = null;

	for (let i = 0; i < cacheQualifying.length; i++) {
		const stat = cacheQualifying[i];
		totalCacheRead += stat.tokensCacheRead;
		totalCacheDenom += stat.tokensInput + stat.tokensCacheRead + stat.tokensCacheWrite;
		totalCacheSavingsUsd += stat.cacheSavingsUsd ?? 0;

		const runningCount = i + 1;
		const runningHitPct = totalCacheDenom > 0 ? (totalCacheRead / totalCacheDenom) * 100 : 0;
		if (
			cacheUnlockedAtMs === null &&
			runningCount >= TROPHY_CACHE_WHISPERER_MIN_RUNS &&
			runningHitPct >= TROPHY_CACHE_WHISPERER_MIN_HIT_PCT &&
			totalCacheSavingsUsd >= TROPHY_CACHE_WHISPERER_MIN_SAVINGS_USD
		) {
			cacheUnlockedAtMs = stat.createdAtMs;
		}
	}

	const cacheHitPct = totalCacheDenom > 0 ? round2((totalCacheRead / totalCacheDenom) * 100) : 0;
	const cacheSavingsRounded = round2(totalCacheSavingsUsd);
	const cacheUnlocked =
		cacheQualifying.length >= TROPHY_CACHE_WHISPERER_MIN_RUNS &&
		cacheHitPct >= TROPHY_CACHE_WHISPERER_MIN_HIT_PCT &&
		totalCacheSavingsUsd >= TROPHY_CACHE_WHISPERER_MIN_SAVINGS_USD;

	// Top <= 25 highest-savings qualifying receipts
	const topCacheReceipts = [...cacheQualifying]
		.sort((a, b) => (b.cacheSavingsUsd ?? 0) - (a.cacheSavingsUsd ?? 0) || b.statId - a.statId)
		.slice(0, TROPHY_MAX_PROOF_IDS);
	const cacheProofIds = topCacheReceipts.map(canonicalIdOf);
	const cacheProjects = Array.from(new Set(topCacheReceipts.map(projectNameForStat))).slice(0, 10);

	const cacheRunProgress = Math.min(1, cacheQualifying.length / TROPHY_CACHE_WHISPERER_MIN_RUNS);
	const cacheHitProgress = Math.min(1, cacheHitPct / TROPHY_CACHE_WHISPERER_MIN_HIT_PCT);
	const cacheSaveProgress = Math.min(
		1,
		totalCacheSavingsUsd / TROPHY_CACHE_WHISPERER_MIN_SAVINGS_USD
	);
	const cacheOverallProgress = clampPct(
		((cacheRunProgress + cacheHitProgress + cacheSaveProgress) / 3) * 100
	);

	const cacheWhispererTrophy: CrewTrophyRecord = {
		trophyId: 'cache_whisperer',
		title: 'Cache Whisperer',
		description: '>= 85% prompt cache hit across >= 20 verified priced runs with >= $25 saved',
		unlocked: cacheUnlocked,
		unlockedAtMs: cacheUnlocked ? cacheUnlockedAtMs : null,
		currentValue: cacheHitPct,
		targetValue: TROPHY_CACHE_WHISPERER_MIN_HIT_PCT,
		unit: 'pct_and_usd',
		progressPct: cacheUnlocked ? 100 : cacheOverallProgress,
		proofIds: cacheProofIds,
		totalQualifyingReceipts: cacheQualifying.length,
		proofHash: computeProofHash(cacheQualifying.map(canonicalIdOf)),
		projectNames: cacheProjects,
		summaryLine: `${cacheHitPct}% cache hit over ${cacheQualifying.length} runs ($${cacheSavingsRounded.toFixed(2)} saved)`,
		winningCanonicalId: cacheUnlocked && cacheProofIds.length > 0 ? cacheProofIds[0] : null,
	};

	// -----------------------------------------------------------------------
	// Trophy 3: `shield_wall`
	// SUM(vectorsBlocked) >= 10 across deduplicated Tier A accepted clean runs.
	// -----------------------------------------------------------------------
	const shieldQualifying = personaStats
		.filter(
			(stat) =>
				stat.gatePassed &&
				!stat.isRetryChurn &&
				stat.acceptedBy !== null &&
				!isSelfCertifiedStat(stat) &&
				stat.vectorsBlocked > 0
		)
		.sort((a, b) => a.createdAtMs - b.createdAtMs || a.statId - b.statId);

	let totalVectorsBlocked = 0;
	let shieldUnlockedAtMs: number | null = null;
	for (const stat of shieldQualifying) {
		totalVectorsBlocked += stat.vectorsBlocked;
		if (shieldUnlockedAtMs === null && totalVectorsBlocked >= TROPHY_SHIELD_WALL_TARGET) {
			shieldUnlockedAtMs = stat.createdAtMs;
		}
	}

	const shieldUnlocked = totalVectorsBlocked >= TROPHY_SHIELD_WALL_TARGET;
	const shieldRecent = [...shieldQualifying]
		.sort((a, b) => b.createdAtMs - a.createdAtMs || b.statId - a.statId)
		.slice(0, TROPHY_MAX_PROOF_IDS);
	const shieldProofIds = shieldRecent.map(canonicalIdOf);

	const shieldWallTrophy: CrewTrophyRecord = {
		trophyId: 'shield_wall',
		title: 'Shield Wall',
		description: '>= 10 verified critical attack vectors blocked with accepted sign-off',
		unlocked: shieldUnlocked,
		unlockedAtMs: shieldUnlocked ? shieldUnlockedAtMs : null,
		currentValue: totalVectorsBlocked,
		targetValue: TROPHY_SHIELD_WALL_TARGET,
		unit: 'vectors',
		progressPct: clampPct((totalVectorsBlocked / TROPHY_SHIELD_WALL_TARGET) * 100),
		proofIds: shieldProofIds,
		totalQualifyingReceipts: shieldQualifying.length,
		proofHash: computeProofHash(shieldQualifying.map(canonicalIdOf)),
		projectNames: Array.from(new Set(shieldRecent.map(projectNameForStat))).slice(0, 10),
		summaryLine: `${totalVectorsBlocked} verified critical attack vectors blocked`,
		winningCanonicalId: shieldUnlocked && shieldProofIds.length > 0 ? shieldProofIds[0] : null,
	};

	// -----------------------------------------------------------------------
	// Trophy 4: `bloat_slayer`
	// SUM(bloatCutUsd) >= $10,000 across deduplicated Tier A accepted clean runs.
	// -----------------------------------------------------------------------
	const bloatQualifying = personaStats
		.filter(
			(stat) =>
				stat.gatePassed &&
				!stat.isRetryChurn &&
				stat.acceptedBy !== null &&
				!isSelfCertifiedStat(stat) &&
				stat.bloatCutUsd > 0 &&
				Number.isFinite(stat.bloatCutUsd)
		)
		.sort((a, b) => a.createdAtMs - b.createdAtMs || a.statId - b.statId);

	let totalBloatCutUsd = 0;
	let bloatUnlockedAtMs: number | null = null;
	for (const stat of bloatQualifying) {
		totalBloatCutUsd += stat.bloatCutUsd;
		if (bloatUnlockedAtMs === null && totalBloatCutUsd >= TROPHY_BLOAT_SLAYER_TARGET_USD) {
			bloatUnlockedAtMs = stat.createdAtMs;
		}
	}

	const bloatUnlocked = totalBloatCutUsd >= TROPHY_BLOAT_SLAYER_TARGET_USD;
	const bloatRecent = [...bloatQualifying]
		.sort((a, b) => b.createdAtMs - a.createdAtMs || b.statId - a.statId)
		.slice(0, TROPHY_MAX_PROOF_IDS);
	const bloatProofIds = bloatRecent.map(canonicalIdOf);

	const bloatSlayerTrophy: CrewTrophyRecord = {
		trophyId: 'bloat_slayer',
		title: 'Bloat Slayer',
		description: '>= $10,000 verified scope bloat cut with accepted sign-off',
		unlocked: bloatUnlocked,
		unlockedAtMs: bloatUnlocked ? bloatUnlockedAtMs : null,
		currentValue: round2(totalBloatCutUsd),
		targetValue: TROPHY_BLOAT_SLAYER_TARGET_USD,
		unit: 'usd',
		progressPct: clampPct((totalBloatCutUsd / TROPHY_BLOAT_SLAYER_TARGET_USD) * 100),
		proofIds: bloatProofIds,
		totalQualifyingReceipts: bloatQualifying.length,
		proofHash: computeProofHash(bloatQualifying.map(canonicalIdOf)),
		projectNames: Array.from(new Set(bloatRecent.map(projectNameForStat))).slice(0, 10),
		summaryLine: `$${round2(totalBloatCutUsd).toLocaleString('en-US')} verified scope bloat cut`,
		winningCanonicalId: bloatUnlocked && bloatProofIds.length > 0 ? bloatProofIds[0] : null,
	};

	// -----------------------------------------------------------------------
	// Trophy 5: `personal_best_yield`
	// Highest single-run `VV / 1M billable tokens` with `effective_vv >= 5.0`
	// AND `billableTokens >= 1_000`, linked to winning `canonicalId`.
	// -----------------------------------------------------------------------
	interface YieldCandidate {
		canonicalId: string;
		effectiveVv: number;
		billableTokens: number;
		yieldPer1m: number;
		timestampMs: number;
		projectName: string;
	}

	const yieldCandidates: YieldCandidate[] = [];
	for (const stat of personaStats) {
		if (!stat.gatePassed || stat.isRetryChurn || stat.acceptedBy === null) continue;
		if (isSelfCertifiedStat(stat)) continue;

		const effectiveVv = computeEffectiveVerifiedValue({
			valueScore: stat.effectiveVerifiedValueVv,
			gatePassed: stat.gatePassed,
			acceptedBy: stat.acceptedBy,
			isRetryChurn: stat.isRetryChurn,
			workflowMode: stat.workflowMode,
		});
		const billableTokens = stat.tokensInput + stat.tokensOutput + stat.tokensCacheWrite;
		if (
			effectiveVv < TROPHY_PERSONAL_BEST_MIN_VV ||
			billableTokens < TROPHY_PERSONAL_BEST_MIN_BILLABLE_TOKENS
		) {
			continue;
		}

		yieldCandidates.push({
			canonicalId: canonicalIdOf(stat),
			effectiveVv,
			billableTokens,
			yieldPer1m: round4(effectiveVv / (billableTokens / 1_000_000)),
			timestampMs: stat.createdAtMs,
			projectName: projectNameForStat(stat),
		});
	}

	yieldCandidates.sort(
		(a, b) =>
			b.yieldPer1m - a.yieldPer1m ||
			b.effectiveVv - a.effectiveVv ||
			a.billableTokens - b.billableTokens ||
			b.timestampMs - a.timestampMs ||
			a.canonicalId.localeCompare(b.canonicalId)
	);

	const bestYield = yieldCandidates[0] ?? null;
	const bestYieldUnlocked = bestYield !== null;

	const personalBestTrophy: CrewTrophyRecord = {
		trophyId: 'personal_best_yield',
		title: 'Personal Best Yield',
		description:
			'Highest single-run VV per 1M billable tokens (effective VV >= 5.0, >= 1,000 billable tokens)',
		unlocked: bestYieldUnlocked,
		unlockedAtMs: bestYield?.timestampMs ?? null,
		currentValue: bestYield ? round2(bestYield.yieldPer1m) : null,
		targetValue: TROPHY_PERSONAL_BEST_MIN_VV,
		unit: 'vv_per_1m_billable_tokens',
		progressPct: bestYieldUnlocked ? 100 : 0,
		proofIds: bestYield ? [bestYield.canonicalId] : [],
		totalQualifyingReceipts: yieldCandidates.length,
		proofHash: bestYield ? computeProofHash([bestYield.canonicalId]) : null,
		projectNames: bestYield ? [bestYield.projectName] : [],
		summaryLine: bestYield
			? `${round2(bestYield.yieldPer1m)} VV / 1M billable tokens (+${round2(bestYield.effectiveVv)} VV)`
			: 'No qualifying single-run yield receipt yet (requires effective VV >= 5.0)',
		winningCanonicalId: bestYield?.canonicalId ?? null,
	};

	// Cache savings, blocked vectors, and scope cut exist only in a connected ledger snapshot; a
	// trophy that has no data source is left out rather than shown locked forever.
	const ledgerConnected = input.ledger?.ledgerStatus === 'connected';
	const trophies: CrewTrophyRecord[] = ledgerConnected
		? [
				cleanSweepTrophy,
				cacheWhispererTrophy,
				shieldWallTrophy,
				bloatSlayerTrophy,
				personalBestTrophy,
			]
		: [cleanSweepTrophy, personalBestTrophy];

	const scopeMeta: CrewAnalyticsScopeMeta = {
		workspaceScope,
		workspaceHash: workspaceScope === 'current' ? workspaceHash : null,
		enclaveId,
		enclaveIsolationNotice:
			workspaceScope === 'all'
				? enclaveId
					? `All Workspaces (enclave compartment: ${enclaveId} only)`
					: 'All Workspaces (commercial compartment only; regulated enclaves excluded)'
				: null,
		regulatedRowsWithheldCount,
		poisonedRowsRejectedCount,
		horizon: 'all',
		windowMode: 'rolling',
		windowStartMs: null,
		windowEndMs: nowMs,
	};

	const rawCase: CrewTrophyCase = {
		personaId: targetPersona,
		scope: scopeMeta,
		trophies,
		unlockedCount: trophies.filter((t) => t.unlocked).length,
		totalCount: trophies.length,
		sanitized,
		generatedAtMs: nowMs,
	};

	return redactCrewPayload(rawCase, {
		sanitized,
		workspaceHashSeed: workspaceHash ?? 'fleet',
		nowMs,
	}).data;
}
