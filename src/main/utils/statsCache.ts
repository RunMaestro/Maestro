/**
 * statsCache.ts - Claude session statistics caching utilities
 *
 * Provides caching for Claude Code session statistics to improve performance
 * when browsing session history. Supports both per-project and global stats.
 *
 * Cache invalidation is handled via version numbers - bump the version constants
 * to force cache refresh when the data structure changes.
 */

import { app } from 'electron';
import path from 'path';
import fs from 'fs/promises';
import { createHash } from 'crypto';
import { logger } from './logger';
import { encodeClaudeProjectPath } from '../../shared/pathUtils';
import { captureException } from './sentry';
import { atomicWriteFile } from './atomic-json-store';

// Re-export so existing consumers don't need import changes
export { encodeClaudeProjectPath };

// ============================================================================
// Per-Project Stats Cache
// ============================================================================

/**
 * Per-session stats stored in the per-project cache.
 *
 * IMPORTANT: Archive Preservation Pattern
 * ----------------------------------------
 * When a JSONL session file is deleted from disk (e.g., by Claude Code cleanup),
 * the session is marked as `archived: true` rather than being removed from cache.
 * This ensures lifetime statistics (costs, messages, tokens, oldest timestamp)
 * survive file cleanup.
 *
 * This pattern mirrors the global stats cache behavior in agentSessions.ts.
 * Both caches MUST use the same archive-preservation approach to maintain
 * consistency between the Sessions Browser and About modal statistics.
 *
 * If you modify this behavior, you MUST also update:
 * - agentSessions.ts: getGlobalStats handler (global cache archive logic)
 * - claude.ts: getProjectStats handler (per-project cache archive logic)
 * - statsCache.test.ts: Archive preservation test cases
 */
export interface PerProjectSessionStats {
	messages: number;
	costUsd: number;
	sizeBytes: number;
	/** Every token the session was billed for: input, output, cache reads and cache writes. */
	tokens: number;
	/**
	 * `tokens` by kind. Absent on sessions archived before the split was stored:
	 * their transcript is gone, so only the rescaled total survives.
	 */
	tokenSplit?: ProjectTokenSplit;
	oldestTimestamp: string | null;
	/** File modification time to detect external changes */
	fileMtimeMs: number;
	/**
	 * Whether the source JSONL file has been deleted.
	 * Archived sessions are preserved in cache so lifetime stats survive file cleanup.
	 * If the file reappears, this flag is set back to false and the session is re-parsed.
	 */
	archived?: boolean;
	/**
	 * `STATS_CACHE_VERSION` this entry's numbers were derived under. Absent means
	 * the cache file's own `version`. Per entry so an upgrade can be saved part
	 * way and resumed - see `isDerivationStale`.
	 */
	derivedVersion?: number;
	/**
	 * Per-field version reached when an archived entry was only partially
	 * rescaled (e.g. a carried stage applied without a later-stage sample).
	 */
	fieldVersions?: Record<string, number>;
}

/** A token total by kind, as the session browser's hover breakdown shows it. */
export interface ProjectTokenSplit {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
}

/**
 * Per-project session statistics cache structure.
 * Stores stats for all Claude Code sessions within a specific project directory.
 *
 * IMPORTANT: This cache preserves session metadata even after JSONL files are deleted.
 * See PerProjectSessionStats for the archive preservation pattern documentation.
 */
export interface SessionStatsCache {
	/** Per-session stats keyed by session ID */
	sessions: Record<string, PerProjectSessionStats>;
	/** Aggregate totals computed from all sessions */
	totals: {
		totalSessions: number;
		totalMessages: number;
		totalCostUsd: number;
		totalSizeBytes: number;
		totalTokens: number;
		oldestTimestamp: string | null;
	};
	/** Unix timestamp when cache was last updated */
	lastUpdated: number;
	/** Cache version - bump to invalidate old caches */
	version: number;
	/** Present while a derivation upgrade is part way done - see `DerivationUpgrade`. */
	upgrade?: DerivationUpgrade;
}

/**
 * Current per-project stats cache version. Bump to force cache invalidation.
 *
 * Version history:
 * - v1: Initial version (sessions dropped when JSONL files deleted - BUG)
 * - v2: Added archived flag to preserve session stats when JSONL files are deleted
 * - v3: Claude usage counted once per API response instead of once per JSONL line
 *       (each content block repeats the response's usage). Derivation-only, so a
 *       v2 cache is upgraded in place rather than dropped - see
 *       `rescaleArchivedEntries`.
 * - v4: Subagent transcripts (`<sessionId>/subagents/*.jsonl`) priced into their
 *       session. Derivation-only, upgraded in place like v3.
 * - v5: Messages counted as prompts and model responses
 *       (`countClaudeTranscriptMessages`), not transcript lines. Upgraded in place.
 * - v6: `tokens` counts cache reads and writes too (it was input + output only,
 *       about 1% of what a session is billed for), and `tokenSplit` is stored.
 *       Upgraded in place; archived sessions keep a rescaled total, no split.
 * - v7: Claude 1-hour cache writes (`cache_creation.ephemeral_1h_input_tokens`)
 *       billed at 2x input and model pricing updated. Upgraded in place.
 */
export const STATS_CACHE_VERSION = 7;

/**
 * Oldest per-project cache version with the CURRENT shape. Anything from here up
 * to `STATS_CACHE_VERSION` differs only in how its numbers were derived, so it is
 * loaded and upgraded instead of discarded: discarding it would erase every
 * archived session, whose transcript no longer exists to rebuild it from.
 */
export const STATS_CACHE_MIN_UPGRADABLE_VERSION = 2;

/**
 * Get the cache file path for a project's stats.
 * @param projectPath - The project directory path
 * @returns Absolute path to the cache JSON file
 */
function getStatsCachePath(projectPath: string, scope?: string): string {
	const encodedPath = encodeClaudeProjectPath(projectPath);
	const suffix = scope ? `--${createHash('sha1').update(scope).digest('hex').slice(0, 12)}` : '';
	return path.join(app.getPath('userData'), 'stats-cache', `${encodedPath}${suffix}.json`);
}

/**
 * The cache scope for a project read from `projectDir`, or `undefined` when it
 * is the default account's pool.
 *
 * Two accounts with separate transcript pools must not share one cache file, or
 * each would archive the other's sessions as deleted. Accounts that share a pool
 * through a symlinked `projects/` resolve to the same directory and keep the
 * unscoped file, so moving an agent to an explicit `CLAUDE_CONFIG_DIR` over the
 * same pool never orphans the archived sessions already cached for it.
 */
export async function statsCacheScope(
	projectDir: string,
	defaultProjectDir: string
): Promise<string | undefined> {
	const real = (dir: string) => fs.realpath(dir).catch(() => path.resolve(dir));
	const [actual, fallback] = await Promise.all([real(projectDir), real(defaultProjectDir)]);
	return actual === fallback ? undefined : actual;
}

/**
 * Load stats cache for a project.
 * Returns null if cache doesn't exist, is corrupted, or has an unusable version.
 * A cache older than `STATS_CACHE_VERSION` but at least
 * `STATS_CACHE_MIN_UPGRADABLE_VERSION` is returned as-is; the caller must
 * re-parse every live session and `rescaleArchivedEntries` the rest.
 * @param projectPath - The project directory path
 */
export async function loadStatsCache(
	projectPath: string,
	scope?: string
): Promise<SessionStatsCache | null> {
	try {
		const cachePath = getStatsCachePath(projectPath, scope);
		const content = await fs.readFile(cachePath, 'utf-8');
		const cache = JSON.parse(content) as SessionStatsCache;
		if (cache.version < STATS_CACHE_MIN_UPGRADABLE_VERSION || cache.version > STATS_CACHE_VERSION) {
			return null;
		}
		return cache;
	} catch {
		return null;
	}
}

/**
 * Save stats cache for a project.
 * Creates the cache directory if it doesn't exist.
 * @param projectPath - The project directory path
 * @param cache - The cache object to save
 */
export async function saveStatsCache(
	projectPath: string,
	cache: SessionStatsCache,
	scope?: string
): Promise<void> {
	try {
		const cachePath = getStatsCachePath(projectPath, scope);
		const cacheDir = path.dirname(cachePath);
		await fs.mkdir(cacheDir, { recursive: true });
		await atomicWriteFile(cachePath, JSON.stringify(cache));
	} catch (error) {
		void captureException(error);
		logger.warn('Failed to save stats cache', 'ClaudeSessions', { projectPath, error });
	}
}

// ============================================================================
// Global Stats Cache
// ============================================================================

/**
 * Per-session cached stats
 */
export interface CachedSessionStats {
	messages: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	cachedInputTokens: number;
	sizeBytes: number;
	/**
	 * Per-model cost (USD) computed at parse time. Optional for backward
	 * compatibility with cache entries written before per-model pricing; absent
	 * entries fall back to flat-rate pricing derived from the token counts.
	 */
	costUsd?: number;
	/** File modification time to detect external changes */
	fileMtimeMs: number;
	/**
	 * Whether the source JSONL file has been deleted.
	 * Archived sessions are preserved in cache so lifetime costs survive file cleanup.
	 */
	archived?: boolean;
	/**
	 * `GLOBAL_STATS_CACHE_VERSION` this entry was derived under. Absent means the
	 * cache file's own `version`. Claude entries only; see `isDerivationStale`.
	 */
	derivedVersion?: number;
	/**
	 * Per-field version reached when an archived entry was only partially
	 * rescaled (e.g. a carried stage applied without a later-stage sample).
	 */
	fieldVersions?: Record<string, number>;
}

/**
 * Global statistics cache structure (for About modal).
 * Aggregates stats across all agent sessions from all projects.
 */
export interface GlobalStatsCache {
	/** Per-provider session stats, keyed by provider then "projectDir/sessionId" or "date/sessionId" */
	providers: Record<
		string,
		{
			sessions: Record<string, CachedSessionStats>;
		}
	>;
	/** Unix timestamp when cache was last updated */
	lastUpdated: number;
	/** Cache version - bump to invalidate old caches */
	version: number;
	/** Present while a Claude derivation upgrade is part way done - see `DerivationUpgrade`. */
	upgrade?: DerivationUpgrade;
}

/**
 * Current global stats cache version. Bump to force cache invalidation, including
 * when only the DERIVATION changes - entries are fingerprinted on a transcript's
 * mtime, so a parsing fix (v4: Codex's cumulative `total_token_usage` was being
 * summed) is invisible to the fingerprint and would keep serving old numbers.
 * v5: Claude usage counted once per API response instead of once per JSONL line.
 * v6: Claude subagent transcripts priced into their parent session.
 * v7: Claude messages counted as prompts and responses, not transcript lines.
 * v8: Claude 1-hour cache writes billed at 2x input and model pricing updated.
 */
export const GLOBAL_STATS_CACHE_VERSION = 8;

/**
 * Oldest global cache version with the current shape whose CLAUDE entries can be
 * upgraded in place (see `STATS_CACHE_MIN_UPGRADABLE_VERSION`). Codex entries in
 * such a cache were derived by the current Codex parser and are kept as they are.
 */
export const GLOBAL_STATS_CACHE_MIN_UPGRADABLE_VERSION = 4;

/**
 * Get the cache file path for global stats.
 * @returns Absolute path to the global stats cache JSON file
 */
function getGlobalStatsCachePath(): string {
	return path.join(app.getPath('userData'), 'stats-cache', 'global-stats.json');
}

/**
 * Load global stats cache.
 * Returns null if cache doesn't exist, is corrupted, or has version mismatch.
 */
export async function loadGlobalStatsCache(): Promise<GlobalStatsCache | null> {
	try {
		const cachePath = getGlobalStatsCachePath();
		const content = await fs.readFile(cachePath, 'utf-8');
		const cache = JSON.parse(content) as GlobalStatsCache;
		if (
			cache.version < GLOBAL_STATS_CACHE_MIN_UPGRADABLE_VERSION ||
			cache.version > GLOBAL_STATS_CACHE_VERSION
		) {
			return null;
		}
		return cache;
	} catch {
		return null;
	}
}

/**
 * Save global stats cache.
 * Creates the cache directory if it doesn't exist.
 * @param cache - The cache object to save
 */
export async function saveGlobalStatsCache(cache: GlobalStatsCache): Promise<void> {
	try {
		const cachePath = getGlobalStatsCachePath();
		const cacheDir = path.dirname(cachePath);
		await fs.mkdir(cacheDir, { recursive: true });
		await atomicWriteFile(cachePath, JSON.stringify(cache));
	} catch (error) {
		void captureException(error);
		logger.warn('Failed to save global stats cache', 'ClaudeSessions', { error });
	}
}

// ============================================================================
// Derivation Upgrades
// ============================================================================

type NumericKeys<T> = {
	[K in keyof T]-?: T[K] extends number | undefined ? K : never;
}[keyof T];

/**
 * Carry ARCHIVED sessions across a fix to how their numbers are derived.
 *
 * Live sessions are simply re-parsed. Archived ones cannot be: their transcript
 * is gone, and that is the whole reason they are kept. So each listed field is
 * scaled by how much the fix moved that same field on the sessions that WERE
 * re-parsed (old cached value vs new parse, summed across the set). It is an
 * estimate, but far closer than the stale number, and the only alternative is
 * erasing those sessions from lifetime totals.
 *
 * `entries` is the upgraded map (re-parsed live entries already in it) and is
 * mutated in place; `before` is the map as loaded from the stale cache. A field
 * with no re-parsed baseline is left unscaled rather than guessed. Scaled values
 * are rounded, since they are counts (tokens, messages); list money fields in
 * `fractional` to keep their cents.
 */
export function rescaleArchivedEntries<T extends { archived?: boolean }>(
	entries: Record<string, T>,
	before: Record<string, T>,
	fields: readonly NumericKeys<T>[],
	fractional: readonly NumericKeys<T>[] = []
): void {
	const baseline: DerivationUpgradeBaseline = {};
	for (const [key, entry] of Object.entries(entries)) {
		const previous = before[key];
		if (entry.archived || !previous || previous === entry) continue;
		accumulateUpgradeBaseline(baseline, previous, entry, fields);
	}
	scaleArchivedByBaseline(Object.values(entries), baseline, fields, fractional);
}

// ============================================================================
// Resumable Derivation Upgrades
// ============================================================================

/** Per field: the old-derivation and new-derivation sums over re-parsed live sessions. */
export type DerivationUpgradeBaseline = Record<string, { oldSum: number; newSum: number }>;

/** Frozen partial sums from an interrupted earlier upgrade (`fromVersion -> toVersion`). */
export interface CarriedUpgradeStage {
	fromVersion: number;
	toVersion: number;
	baseline: DerivationUpgradeBaseline;
}

/** Legacy checkpoint shape written by earlier releases before per-version baselines. */
export interface LegacyDerivationUpgrade {
	toVersion: number;
	baseline: DerivationUpgradeBaseline;
}

/**
 * A derivation upgrade that has not finished yet, saved inside the cache file.
 *
 * `rescaleArchivedEntries` needs the before/after of every re-parsed live
 * session, and an upgrade of gigabytes of history can be killed long before it
 * ends (that is exactly what a user does with an app that looks frozen). So the
 * sums ride along in the checkpoint, keyed by each re-parsed entry's starting
 * version (`baselines[startVersion]`), each live entry is stamped with the
 * version it was derived under, and the next run re-parses only what is still
 * stale. If the app is updated again before an upgrade finishes, the partial
 * sums are frozen in `carried` (`fromVersion -> toVersion`) so archived entries
 * whose starting version has no direct live baseline can compose `from -> to`
 * with `baselines[to]`. Archived sessions are rescaled once, when nothing live
 * is stale.
 */
export interface DerivationUpgrade {
	toVersion: number;
	baselines: Record<number, DerivationUpgradeBaseline>;
	carried?: CarriedUpgradeStage[];
	/**
	 * Number of consecutive scans that deferred finalization because at least one
	 * discovered live entry failed to parse and stayed stale. Capped at
	 * `MAX_DEFERRED_UPGRADE_SCANS` so a permanently unreadable file cannot block
	 * archived rescaling forever.
	 */
	deferredScans?: number;
}

/**
 * Maximum number of scans an upgrade waits for failing live entries before
 * finalizing anyway. Transient errors (active writes, killed scans) clear in
 * 1-2 scans; a permanently unreadable file (EACCES, oversized RangeError)
 * would otherwise block archived rescaling forever.
 */
export const MAX_DEFERRED_UPGRADE_SCANS = 3;

function copyBaseline(baseline: DerivationUpgradeBaseline): DerivationUpgradeBaseline {
	const copy: DerivationUpgradeBaseline = {};
	for (const [field, sums] of Object.entries(baseline)) {
		copy[field] = { oldSum: sums.oldSum, newSum: sums.newSum };
	}
	return copy;
}

function hasAnySums(baseline: DerivationUpgradeBaseline): boolean {
	return Object.values(baseline).some((s) => s.oldSum > 0 || s.newSum > 0);
}

function isCurrentUpgradeShape(
	u: DerivationUpgrade | LegacyDerivationUpgrade
): u is DerivationUpgrade {
	return 'baselines' in u && u.baselines !== undefined;
}

/**
 * Initialize or resume a derivation upgrade for a loaded cache.
 *
 * Accepts both the current `baselines`/`carried` checkpoint shape and the
 * legacy `{ toVersion, baseline }` shape written by earlier releases.
 * When `toVersion === currentVersion`, resumes the in-progress upgrade (loading
 * a legacy `baseline` into `baselines[cache.version]`). When `toVersion` is an
 * intermediate version (`cache.version < toVersion < currentVersion`), freezes
 * its partial sums into `carried` stages and starts fresh `baselines` for
 * `currentVersion`.
 */
export function beginDerivationUpgrade(
	cache:
		| { version: number; upgrade?: DerivationUpgrade | LegacyDerivationUpgrade }
		| null
		| undefined,
	currentVersion: number
): DerivationUpgrade | undefined {
	if (!cache || cache.version >= currentVersion) return undefined;
	const existing = cache.upgrade;
	if (!existing) return { toVersion: currentVersion, baselines: {} };

	if (existing.toVersion === currentVersion) {
		if (isCurrentUpgradeShape(existing)) {
			const baselines: Record<number, DerivationUpgradeBaseline> = {};
			for (const [ver, b] of Object.entries(existing.baselines)) {
				baselines[Number(ver)] = copyBaseline(b);
			}
			const carried = existing.carried?.map((s) => ({
				fromVersion: s.fromVersion,
				toVersion: s.toVersion,
				baseline: copyBaseline(s.baseline),
			}));
			return {
				toVersion: currentVersion,
				baselines,
				...(carried && carried.length > 0 ? { carried } : {}),
				...(existing.deferredScans ? { deferredScans: existing.deferredScans } : {}),
			};
		}
		return {
			toVersion: currentVersion,
			baselines: { [cache.version]: copyBaseline(existing.baseline) },
		};
	}

	if (existing.toVersion > cache.version && existing.toVersion < currentVersion) {
		const carried: CarriedUpgradeStage[] = [];
		if (isCurrentUpgradeShape(existing)) {
			if (existing.carried) {
				for (const s of existing.carried) {
					carried.push({
						fromVersion: s.fromVersion,
						toVersion: s.toVersion,
						baseline: copyBaseline(s.baseline),
					});
				}
			}
			for (const [ver, b] of Object.entries(existing.baselines)) {
				if (hasAnySums(b)) {
					carried.push({
						fromVersion: Number(ver),
						toVersion: existing.toVersion,
						baseline: copyBaseline(b),
					});
				}
			}
		} else if (hasAnySums(existing.baseline)) {
			carried.push({
				fromVersion: cache.version,
				toVersion: existing.toVersion,
				baseline: copyBaseline(existing.baseline),
			});
		}
		return {
			toVersion: currentVersion,
			baselines: {},
			...(carried.length > 0 ? { carried } : {}),
		};
	}

	return { toVersion: currentVersion, baselines: {} };
}

/**
 * Whether an entry's numbers predate `currentVersion`. An entry without its own
 * stamp was derived under the cache file's version.
 */
export function isDerivationStale(
	entry: { derivedVersion?: number },
	cacheVersion: number,
	currentVersion: number
): boolean {
	return (entry.derivedVersion ?? cacheVersion) < currentVersion;
}

/** Add one re-parsed session's old and new numbers to the running sums. */
export function accumulateUpgradeBaseline<T>(
	baseline: DerivationUpgradeBaseline,
	previous: T,
	next: T,
	fields: readonly NumericKeys<T>[]
): void {
	for (const field of fields) {
		const sums = (baseline[field as string] ??= { oldSum: 0, newSum: 0 });
		sums.oldSum += (previous[field] as number | undefined) ?? 0;
		sums.newSum += (next[field] as number | undefined) ?? 0;
	}
}

/**
 * Record one re-parsed live session's `previous -> next` sums into the baseline
 * for its own starting version (`previous.derivedVersion ?? cacheVersion`).
 */
export function recordUpgradeBaseline<T extends { derivedVersion?: number }>(
	upgrade: DerivationUpgrade,
	previous: T,
	next: T,
	cacheVersion: number,
	fields: readonly NumericKeys<T>[]
): void {
	const startVersion = previous.derivedVersion ?? cacheVersion;
	const baseline = (upgrade.baselines[startVersion] ??= {});
	accumulateUpgradeBaseline(baseline, previous, next, fields);
}

/**
 * Decide whether an in-progress derivation upgrade is ready to finalize after
 * the scan's live-parse pass.
 *
 * Returns `true` when no non-archived entry is still stale, or once
 * `MAX_DEFERRED_UPGRADE_SCANS` has been reached so a permanently unreadable
 * file cannot block archived rescaling forever. When returning `false`,
 * increments `upgrade.deferredScans` so the caller keeps `upgrade` and the
 * loaded cache `version` for the next scan.
 */
export function shouldFinalizeDerivationUpgrade<
	T extends { archived?: boolean; derivedVersion?: number },
>(
	entries: Record<string, T>,
	cacheVersion: number,
	currentVersion: number,
	upgrade: DerivationUpgrade
): boolean {
	const hasStaleLive = Object.values(entries).some(
		(entry) => !entry.archived && isDerivationStale(entry, cacheVersion, currentVersion)
	);
	if (!hasStaleLive) return true;
	const deferred = (upgrade.deferredScans ?? 0) + 1;
	upgrade.deferredScans = deferred;
	return deferred >= MAX_DEFERRED_UPGRADE_SCANS;
}

/**
 * Resolve the scaling ratio for `field` from `startVersion` toward
 * `currentVersion`. Prefers the direct `baselines[startVersion]` sums; if
 * absent, applies a carried `startVersion -> toVersion` stage and composes it
 * with any later stage from `toVersion` when available (returning the
 * intermediate `reachedVersion` when no later sample exists).
 */
function resolveUpgradeRatio(
	startVersion: number,
	field: string,
	baselines: Record<number, DerivationUpgradeBaseline>,
	carried: readonly CarriedUpgradeStage[],
	currentVersion: number,
	visited = new Set<number>()
): { ratio: number; reachedVersion: number } | undefined {
	if (visited.has(startVersion)) return undefined;
	visited.add(startVersion);

	const direct = baselines[startVersion]?.[field];
	if (direct && direct.oldSum > 0) {
		return { ratio: direct.newSum / direct.oldSum, reachedVersion: currentVersion };
	}

	for (const stage of carried) {
		if (stage.fromVersion !== startVersion) continue;
		const sums = stage.baseline[field];
		if (!sums || sums.oldSum <= 0) continue;
		const stageRatio = sums.newSum / sums.oldSum;
		const rest = resolveUpgradeRatio(
			stage.toVersion,
			field,
			baselines,
			carried,
			currentVersion,
			visited
		);
		if (rest !== undefined) {
			return { ratio: stageRatio * rest.ratio, reachedVersion: rest.reachedVersion };
		}
		return { ratio: stageRatio, reachedVersion: stage.toVersion };
	}

	return undefined;
}

/**
 * Scale every archived entry still derived before `currentVersion` by the
 * baseline for its own starting version (composing carried stages when needed,
 * or applying carried-only stages while recording the intermediate
 * `fieldVersions` reached so no stage is ever applied twice), then stamp it.
 */
export function finishDerivationUpgrade<
	T extends { archived?: boolean; derivedVersion?: number; fieldVersions?: Record<string, number> },
>(
	entries: Record<string, T>,
	cacheVersion: number,
	currentVersion: number,
	upgrade: DerivationUpgrade,
	fields: readonly NumericKeys<T>[],
	fractional: readonly NumericKeys<T>[] = []
): void {
	const stale = Object.values(entries).filter(
		(entry) => entry.archived && isDerivationStale(entry, cacheVersion, currentVersion)
	);
	const { baselines } = upgrade;
	const carried: readonly CarriedUpgradeStage[] = upgrade.carried ?? [];

	for (const entry of stale) {
		const entryStart = entry.derivedVersion ?? cacheVersion;
		const reachedByField: Record<string, number> = {};
		let minReached = currentVersion;

		for (const field of fields) {
			const fieldKey = field as string;
			const fieldStart = entry.fieldVersions?.[fieldKey] ?? entryStart;
			if (fieldStart >= currentVersion) {
				reachedByField[fieldKey] = fieldStart;
				continue;
			}
			const value = entry[field] as number | undefined;
			if (typeof value !== 'number') {
				reachedByField[fieldKey] = currentVersion;
				continue;
			}
			const resolved = resolveUpgradeRatio(
				fieldStart,
				fieldKey,
				baselines,
				carried,
				currentVersion
			);
			if (resolved === undefined) {
				// Preserve an intermediate version already recorded on this field so a
				// repeated finish cannot promote an unresolved gap to currentVersion;
				// otherwise mark it current ("no baseline, no guess").
				const hasRecordedGap =
					entry.fieldVersions?.[fieldKey] !== undefined &&
					entry.fieldVersions[fieldKey] < currentVersion;
				const kept = hasRecordedGap ? fieldStart : currentVersion;
				reachedByField[fieldKey] = kept;
				minReached = Math.min(minReached, kept);
				continue;
			}
			const scaled = value * resolved.ratio;
			entry[field] = (
				fractional.includes(field) ? scaled : Math.round(scaled)
			) as T[NumericKeys<T>];
			reachedByField[fieldKey] = resolved.reachedVersion;
			minReached = Math.min(minReached, resolved.reachedVersion);
		}

		if (minReached >= currentVersion) {
			entry.derivedVersion = currentVersion;
			delete entry.fieldVersions;
		} else {
			entry.derivedVersion = minReached;
			entry.fieldVersions = reachedByField;
		}
	}
}

function scaleArchivedByBaseline<T extends { archived?: boolean }>(
	entries: readonly T[],
	baseline: DerivationUpgradeBaseline,
	fields: readonly NumericKeys<T>[],
	fractional: readonly NumericKeys<T>[]
): void {
	for (const field of fields) {
		const sums = baseline[field as string];
		// A field with no re-parsed baseline is left unscaled rather than guessed.
		if (!sums || sums.oldSum <= 0) continue;
		const ratio = sums.newSum / sums.oldSum;
		for (const entry of entries) {
			const value = entry[field] as number | undefined;
			if (!entry.archived || typeof value !== 'number') continue;
			const scaled = value * ratio;
			entry[field] = (
				fractional.includes(field) ? scaled : Math.round(scaled)
			) as T[NumericKeys<T>];
		}
	}
}
