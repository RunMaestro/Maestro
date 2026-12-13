/**
 * Canonical Electron-free Crew math, formatting, timestamp, XML, and scoped-ledger helpers.
 *
 * Shared across `src/main/crew/` modules to eliminate duplicated rounding, Wilson 95% CI,
 * XML escaping, timestamp parsing, poison filtering, enclave compartment checks, and
 * scoped ledger filtering.
 */

import { ANALYTICS_FUTURE_CLOCK_SKEW_MS } from '../../shared/crew/constants';
import type { CrewWorkspaceScope } from '../../shared/crew/types';
import {
	REGULATED_COMPLIANCE_POSTURES,
	type CrewLedgerEffortRow,
	type CrewLedgerPersonaStatRow,
	type CrewLedgerReleaseRow,
	type CrewLedgerRunRow,
	type CrewLedgerSnapshot,
	type CrewLedgerTeamRow,
} from './ingestors/crew-ledger-reader';

// ---------------------------------------------------------------------------
// Rounding & Statistical Helpers
// ---------------------------------------------------------------------------

const WILSON_Z_95 = 1.959963984540054;
const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;

export function round2(n: number): number {
	return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

export function round4(n: number): number {
	return Number.isFinite(n) ? Math.round(n * 10_000) / 10_000 : 0;
}

export function round6(n: number): number {
	return Number.isFinite(n) ? Math.round(n * 1_000_000) / 1_000_000 : 0;
}

/**
 * 95% Wilson Score confidence interval for binomial proportions (`[0..1]`).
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
 * 95% Wilson Score confidence interval expressed in percentage points (`[0..100]`, 2 decimals).
 * Returns `null` when `total <= 0`.
 */
export function wilson95Pct(successes: number, total: number): [number, number] | null {
	if (!Number.isFinite(total) || total <= 0) return null;
	const clampedSuccesses = Math.max(0, Math.min(successes, total));
	const z2 = WILSON_Z_95 * WILSON_Z_95;
	const p = clampedSuccesses / total;
	const denom = 1 + z2 / total;
	const center = (p + z2 / (2 * total)) / denom;
	const half = (WILSON_Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
	return [
		round2(Math.max(0, Math.min(100, (center - half) * 100))),
		round2(Math.max(0, Math.min(100, (center + half) * 100))),
	];
}

// ---------------------------------------------------------------------------
// XML Escaping & Timestamp Parsing
// ---------------------------------------------------------------------------

/** Escape XML/SVG special characters (`&`, `<`, `>`, `"`, `'`). */
export function escapeXml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/**
 * Parse a finite epoch-ms timestamp from a number, numeric string, or ISO date string.
 * Returns `0` when missing, non-finite, `<= 0`, or outside valid JS Date bounds.
 */
export function parseTimestampMs(raw: unknown): number {
	if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= MAX_VALID_EPOCH_MS) {
		return Math.round(raw);
	}
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (trimmed.length === 0) return 0;
		const asNum = Number(trimmed);
		if (Number.isFinite(asNum) && asNum > 0 && asNum <= MAX_VALID_EPOCH_MS) {
			return Math.round(asNum);
		}
		const parsed = Date.parse(trimmed);
		if (Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_VALID_EPOCH_MS) {
			return Math.round(parsed);
		}
	}
	return 0;
}

// ---------------------------------------------------------------------------
// Shared Poison Filtering, Enclave Wall & Scoped Ledger Filtering
// ---------------------------------------------------------------------------

const EXTENDED_REGULATED_POSTURES = new Set([
	...REGULATED_COMPLIANCE_POSTURES,
	'regulated',
	'itar',
	'fedramp',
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

export interface FilterLedgerForScopeOptions {
	workspaceScope: CrewWorkspaceScope;
	workspaceHash: string | null;
	enclaveId: string | null;
	windowStartMs: number | null;
	windowEndMs: number;
	nowMs: number;
	/** When true, deduplicates stats by `statId` and `idempotencyKey` (used by Yearbook). */
	deduplicateStats?: boolean;
	/** When true, checks `slicesVerified` in poison validation (default true). */
	checkSlicesVerified?: boolean;
}

export interface FilteredLedgerScopeResult {
	allowedEffortIds: Set<string>;
	effortsById: Map<string, CrewLedgerEffortRow>;
	runsById: Map<string, CrewLedgerRunRow>;
	releasesByEffort: Map<string, CrewLedgerReleaseRow[]>;
	stats: CrewLedgerPersonaStatRow[];
	allAllowedStats: CrewLedgerPersonaStatRow[];
	regulatedWithheldCount: number;
	poisonedRejectedCount: number;
	enclavePostureLabel: string | null;
	withheldWorkspaceHashes: Set<string>;
	enclavePermittedWorkspaceHashes: Set<string>;
}

function isLedgerStatPoisoned(
	stat: CrewLedgerPersonaStatRow,
	nowMs: number,
	checkSlicesVerified: boolean
): boolean {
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
	if (checkSlicesVerified && isPoisonedMetric(stat.slicesVerified)) return true;
	return false;
}

/**
 * Filter a read-only `CrewLedgerSnapshot` by compartment (enclave wall), workspace scope,
 * poison checks, and time window. Shared canonically by `analytics-engine.ts` and
 * `yearbook-generator.ts`.
 */
export function filterLedgerForScope(
	ledger: CrewLedgerSnapshot | null | undefined,
	options: FilterLedgerForScopeOptions
): FilteredLedgerScopeResult {
	const allowedEffortIds = new Set<string>();
	const effortsById = new Map<string, CrewLedgerEffortRow>();
	const runsById = new Map<string, CrewLedgerRunRow>();
	const releasesByEffort = new Map<string, CrewLedgerReleaseRow[]>();
	const stats: CrewLedgerPersonaStatRow[] = [];
	const allAllowedStats: CrewLedgerPersonaStatRow[] = [];
	const withheldWorkspaceHashes = new Set<string>();
	const enclavePermittedWorkspaceHashes = new Set<string>();
	let regulatedWithheldCount = ledger?.regulatedEffortsWithheldCount ?? 0;
	let poisonedRejectedCount = 0;
	let enclavePostureLabel: string | null = null;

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
			allAllowedStats,
			regulatedWithheldCount,
			poisonedRejectedCount,
			enclavePostureLabel,
			withheldWorkspaceHashes,
			enclavePermittedWorkspaceHashes,
		};
	}

	const teamsById = new Map<string, CrewLedgerTeamRow>();
	for (const t of ledger.teams) {
		teamsById.set(t.teamId, t);
	}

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

		if (options.enclaveId && effectivePosture && !enclavePostureLabel) {
			enclavePostureLabel = effectivePosture;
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

	const deduplicateStats = options.deduplicateStats === true;
	const checkSlicesVerified = options.checkSlicesVerified !== false;
	const seenStatIds = deduplicateStats ? new Set<number>() : null;
	const seenIdemKeys = deduplicateStats ? new Set<string>() : null;

	for (const stat of ledger.personaRunStats) {
		if (!allowedEffortIds.has(stat.effortId)) continue;
		if (isLedgerStatPoisoned(stat, options.nowMs, checkSlicesVerified)) {
			poisonedRejectedCount += 1;
			continue;
		}
		if (seenStatIds && seenIdemKeys) {
			if (seenStatIds.has(stat.statId)) continue;
			if (stat.idempotencyKey && seenIdemKeys.has(stat.idempotencyKey)) continue;
			seenStatIds.add(stat.statId);
			if (stat.idempotencyKey) seenIdemKeys.add(stat.idempotencyKey);
		}

		allAllowedStats.push(stat);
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
		allAllowedStats,
		regulatedWithheldCount,
		poisonedRejectedCount,
		enclavePostureLabel,
		withheldWorkspaceHashes,
		enclavePermittedWorkspaceHashes,
	};
}
