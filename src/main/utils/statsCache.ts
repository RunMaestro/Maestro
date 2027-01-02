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
import { constants as fsConstants } from 'fs';
import { createHash } from 'crypto';
import { logger } from './logger';
import { encodeClaudeProjectPath } from '../../shared/pathUtils';
import { mergeUsageCost, usageCostUsd } from '../../shared/maestro-lib/streaming/usage-totals';
import type { StatsCostCoverage, UsageAccounting, UsageCost } from '../../shared/types';
import type { ModelTokenSplit } from '../../shared/modelPricing';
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
	 * Ignored when `byModel` is present: it is only what the split cost when parsed.
	 */
	costUsd?: number;
	/**
	 * Per model, the tokens as the provider reported them (with the 1-hour share of
	 * cache writes). When present the cost is DERIVED from it at today's rate table
	 * (`priceModelSplits`), so a price correction reaches the entry without a
	 * re-parse. Absent on entries derived before it was kept (v9) and on archived
	 * ones whose transcript was gone by then: those keep the price they were parsed at.
	 */
	byModel?: ModelTokenSplit[];
	/**
	 * The session's own cost observation, copied from its stored usage ledger
	 * (`UsageAccounting.cost`, e.g. Grok's `usage.json`). When present it GOVERNS:
	 * the entry is never priced from its token counts, and `costUsd` is only its
	 * display projection (absent when the cost is unknown). Absent on entries
	 * whose cost is derived by the legacy per-provider rule (Claude, Codex).
	 */
	cost?: UsageCost;
	/** Provenance of the stored usage ledger (`UsageAccounting.source`); `none` when unreadable. */
	usageSource?: UsageAccounting['source'];
	/** Token completeness of the stored usage ledger; absent means unspecified, never complete. */
	usageCompleteness?: UsageAccounting['completeness'];
	/** Qualified identity, for providers whose native session ID is not globally unique. */
	identity?: CachedSessionIdentity;
	/** File modification time to detect external changes */
	fileMtimeMs: number;
	/**
	 * Whether the source JSONL file has been deleted.
	 * Archived sessions are preserved in cache so lifetime costs survive file cleanup.
	 */
	archived?: boolean;
	/**
	 * `GLOBAL_STATS_CACHE_VERSION` this entry was derived under. Absent means the
	 * cache file's own `version`. Claude and Codex entries; see `isDerivationStale`
	 * and `GLOBAL_STATS_DERIVATION_VERSIONS`.
	 */
	derivedVersion?: number;
	/**
	 * Recovered from a per-project stats cache (`stats-cache/<project>.json`) for a
	 * session this cache had lost, after its transcript was gone. Its numbers are
	 * that cache's, rescaled to the current derivation when it was older.
	 */
	backfilled?: boolean;
}

/**
 * One conversation the Usage Dashboard counted, kept so lifetime totals hold it
 * after its source goes away (a removed agent, a computer that is offline, a
 * provider this cache does not scan itself). Field for field the dashboard's
 * `SessionTokenBreakdown` totals: input is fresh input, cost as the dashboard
 * priced it.
 */
export interface ObservedSessionStats {
	provider: string;
	/** The provider's own session ID. */
	sessionId: string;
	/** Counted on this computer, or on another one (an SSH or hosted agent's). */
	origin: 'local' | 'remote';
	/** The SSH remote the conversation is on, for `origin: 'remote'`. */
	remoteId?: string;
	projectPath: string;
	accountKey: string;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	/** As the dashboard priced it; with `byModel`, only that split's price when last seen. */
	costUsd: number;
	/**
	 * The dashboard's per-model split, with input as the provider reported it, when
	 * every bucket's cost was the rate table's and could be derived again: the
	 * lifetime cost of the record is then derived from it at today's table.
	 */
	byModel?: ModelTokenSplit[];
	/** The session's own cost observation, when its provider keeps one (Grok). */
	cost?: UsageCost;
	/**
	 * Copilot only: `inputTokens` holds neither cache reads nor writes. Absent on a
	 * reading from before they were taken out (`upgradeCopilotSighting`).
	 */
	freshInput?: true;
	/**
	 * Copilot only: `costUsd` counts cache tokens twice, and no reading since has
	 * held every token it was the cost of. The first one that does replaces it.
	 */
	legacyCost?: true;
	/** The conversation's last activity (the dashboard's `timestampMs`); 0 when unknown. */
	lastActiveMs: number;
	/** When this computer last saw these numbers. */
	observedAt: number;
}

/**
 * Who a cached session belongs to. A native session ID alone is not unique for
 * Grok: two accounts (or an SSH host and this machine) can hold the same ID
 * under the same project path, and must stay two sessions, never one.
 */
export interface CachedSessionIdentity {
	/** Opaque account/host scope (a canonical account directory or remote ref); never a credential. */
	accountScope: string;
	/** Project working directory the session was recorded under. */
	projectPath: string;
	/** The provider's own session ID. */
	nativeSessionId: string;
}

/**
 * Cache key for a session with a qualified identity. Each part is
 * percent-encoded, so `/` inside a path or scope cannot make two identities
 * collide on one key, and the same identity always lands on the same key
 * (incremental reuse and archiving key on it).
 */
export function qualifiedGlobalStatsSessionKey(identity: CachedSessionIdentity): string {
	return [identity.accountScope, identity.projectPath, identity.nativeSessionId]
		.map(encodeURIComponent)
		.join('/');
}

/**
 * Lifetime cost of the cached sessions that carry their own `cost`, merged
 * through the canonical `mergeUsageCost` (no pricing: an unknown cost stays
 * unknown, a partial one keeps the total partial, exact ticks are summed
 * exactly). Archived entries count, as they do for every lifetime total.
 * Entries without `cost` are skipped: the caller derives those by its legacy
 * rule. Returns null when no entry carries a cost.
 */
export function summarizeCachedSessionCost(sessions: Record<string, CachedSessionStats>): {
	cost: UsageCost;
	costUsd: number;
	costUsdTicks?: string;
	coverage: StatsCostCoverage;
} | null {
	let merged: UsageCost | null = null;
	for (const stats of Object.values(sessions)) {
		if (!stats.cost) continue;
		merged = merged ? mergeUsageCost(merged, stats.cost) : { ...stats.cost };
	}
	if (!merged) return null;
	const costUsd = usageCostUsd(merged);
	const ticks =
		merged.status !== 'unknown' && 'costUsdTicks' in merged ? merged.costUsdTicks : undefined;
	return {
		cost: merged,
		costUsd: costUsd ?? 0,
		...(ticks !== undefined ? { costUsdTicks: ticks } : {}),
		coverage:
			merged.status === 'exact' ? 'complete' : costUsd === undefined ? 'unknown' : 'partial',
	};
}

/**
 * Combine per-provider coverage into one. Providers without coverage (legacy
 * derivation) are left out; `undefined` when none reports one.
 */
export function mergeStatsCostCoverage(
	values: ReadonlyArray<StatsCostCoverage | undefined>
): StatsCostCoverage | undefined {
	const present = values.filter((value): value is StatsCostCoverage => value !== undefined);
	if (present.length === 0) return undefined;
	if (present.every((value) => value === 'complete')) return 'complete';
	if (present.every((value) => value === 'unknown')) return 'unknown';
	return 'partial';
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
	/**
	 * The conversations the Usage Dashboard counted, by `observedSessionKey`, so a
	 * lifetime total never drops what a range once showed. See `ObservedSessionStats`.
	 */
	observed?: Record<string, ObservedSessionStats>;
	/**
	 * `GLOBAL_STATS_CACHE_VERSION` under which the per-project caches were read for
	 * the Claude sessions this cache had lost (`backfillClaudeHistory`). Absent: not yet.
	 */
	projectCachesBackfilledAt?: number;
	/**
	 * Claude Code's own daily usage counters (`<config dir>/stats-cache.json`), per
	 * local calendar day, the larger reading of every copy ever read. Kept here
	 * because Claude Code rewrites (and may stop writing) that file, while it is the
	 * only record of usage whose transcripts were pruned. See `claude-usage-counters.ts`.
	 */
	claudeCounters?: Record<string, ClaudeCounterDay>;
}

/**
 * One day of Claude Code's own usage counters. The file keeps each model's
 * lifetime token split and, per day, only its input plus output; a day's split is
 * the model's lifetime split in that day's share of its input plus output.
 */
export interface ClaudeCounterDay {
	/** Per model that day; priced at today's table like every other split. */
	byModel: ModelTokenSplit[];
	/** Sessions Claude Code counted that day. */
	sessions: number;
}

/**
 * Current global stats cache version. Bump to force cache invalidation, including
 * when only the DERIVATION changes - entries are fingerprinted on a transcript's
 * mtime, so a parsing fix (v4: Codex's cumulative `total_token_usage` was being
 * summed) is invisible to the fingerprint and would keep serving old numbers.
 * v5: Claude usage counted once per API response instead of once per JSONL line.
 * v6: Claude subagent transcripts priced into their parent session.
 * v7: Claude messages counted as prompts and responses, not transcript lines.
 * v9: Claude and Codex entries keep their per-model split (`byModel`), so their
 *     cost is derived at today's rate table. The tokens are counted as before.
 *     main's v8 (1-hour cache writes billed at 2x input) moved only prices, so
 *     this read-time pricing covers it.
 * v10: Codex cache writes counted in `cacheCreationTokens` and billed at their
 *     own rate; they were counted as ordinary input.
 *
 * The optional `cost`, `usageSource`, `usageCompleteness` and `identity` entry
 * fields (and any new provider key such as `grok`) are additive, not a bump: no
 * existing entry's derivation changed, a v4-v7 cache simply has none of them,
 * and a reader that predates them ignores both the fields and the provider.
 */
export const GLOBAL_STATS_CACHE_VERSION = 10;

/**
 * The version each provider's entries were last re-derived at. An entry is stale
 * only when its provider's derivation moved past it, so a bump for one provider
 * never re-parses every transcript of another.
 * v8: Codex priced per model (it was counted at $0) and its input made fresh
 *     input, the cached part moved to `cacheReadTokens` (it was counted twice).
 *     Also added, not derivation changes: `observed`, the backfill
 *     from the per-project caches, every account's transcript pool, and Codex
 *     rollouts Codex compressed to `.jsonl.zst`.
 * v9: Claude and Codex keep their per-model split, priced at read time. Only the
 *     COST moved: see `GLOBAL_STATS_TOKEN_DERIVATION_VERSIONS`.
 * v10: Codex cache writes moved out of its input into `cacheCreationTokens`.
 */
export const GLOBAL_STATS_DERIVATION_VERSIONS = {
	'claude-code': 9,
	codex: 10,
} as const;

/**
 * The version each provider's TOKEN counting last changed. An entry derived at or
 * after it has the right tokens and needs no rescale or reshape, only a re-parse
 * for its split when its transcript still exists: an archived one keeps the cost
 * it was parsed at (no model is known to price it by), and a derivation upgrade
 * that moved only prices must never rescale it by a ratio of other sessions'
 * prices, since those ran other models.
 * Codex stays at 8 although v10 moved its cache writes: its total did not change,
 * and an archived entry holds no write count to move, so it is kept as it is.
 */
export const GLOBAL_STATS_TOKEN_DERIVATION_VERSIONS = {
	'claude-code': 7,
	codex: 8,
} as const;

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
 * Copy `global-stats.json` aside, once per older version, before the first
 * rewrite that would replace it: an upgrade changes entries whose transcripts are
 * gone, so the file as it was is the only way back. A copy already there is kept.
 */
export async function backupGlobalStatsCache(fromVersion: number): Promise<string | null> {
	const cachePath = getGlobalStatsCachePath();
	const backupPath = path.join(
		path.dirname(cachePath),
		`global-stats.v${Number.isFinite(fromVersion) ? fromVersion : 'unknown'}.backup.json`
	);
	try {
		await fs.copyFile(cachePath, backupPath, fsConstants.COPYFILE_EXCL);
		logger.info('Copied the global stats cache aside before upgrading it', 'ClaudeSessions', {
			backupPath,
		});
		return backupPath;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		// No file yet (nothing to keep), or a copy already kept.
		if (code === 'ENOENT' || code === 'EEXIST') return null;
		throw error;
	}
}

/** The version recorded in `global-stats.json`, or null when there is no readable file. */
export async function readGlobalStatsCacheVersion(): Promise<number | null> {
	try {
		const parsed = JSON.parse(await fs.readFile(getGlobalStatsCachePath(), 'utf-8')) as {
			version?: unknown;
		};
		return typeof parsed.version === 'number' ? parsed.version : Number.NaN;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : Number.NaN;
	}
}

/** One per-project stats cache file, read raw for the history backfill. */
export interface ProjectStatsCacheFile {
	/** File name without `.json`: the Claude project folder, plus `--<scope>` for another pool. */
	stem: string;
	version: number;
	sessions: Record<string, Partial<PerProjectSessionStats>>;
}

/**
 * Every per-project stats cache file, at ANY version, including the ones
 * `loadStatsCache` refuses (v1): the backfill reads them on purpose, as the only
 * record left of sessions whose transcripts are gone. Unreadable files are skipped.
 */
export async function readProjectStatsCacheFiles(): Promise<ProjectStatsCacheFile[]> {
	const dir = path.dirname(getGlobalStatsCachePath());
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch {
		return [];
	}
	const files: ProjectStatsCacheFile[] = [];
	for (const name of names) {
		if (!name.endsWith('.json') || name.startsWith('global-stats')) continue;
		try {
			const parsed = JSON.parse(await fs.readFile(path.join(dir, name), 'utf-8')) as {
				version?: unknown;
				sessions?: unknown;
			};
			if (typeof parsed.version !== 'number' || !parsed.sessions) continue;
			if (typeof parsed.sessions !== 'object') continue;
			files.push({
				stem: name.slice(0, -'.json'.length),
				version: parsed.version,
				sessions: parsed.sessions as ProjectStatsCacheFile['sessions'],
			});
		} catch {
			// A damaged or partly written file holds nothing this can trust.
		}
	}
	return files;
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
 * is stale (or once `MAX_DEFERRED_UPGRADE_SCANS` scans have waited on a live
 * entry that keeps failing to parse).
 */
export interface DerivationUpgrade {
	toVersion: number;
	baselines: Record<number, DerivationUpgradeBaseline>;
	carried?: CarriedUpgradeStage[];
	/**
	 * Number of scans of this upgrade that deferred finalization because at least
	 * one discovered live entry failed to parse and stayed stale. Capped at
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
 * Whether a re-parsed transcript stayed unchanged from the cached entry through
 * the end of the parse, making its old -> new delta safe to use as a pricing
 * sample for archived sessions.
 */
export async function isUnchangedPricingSample({
	filePath,
	cachedMtimeMs,
	mtimeMs,
	sizeBytes,
}: {
	filePath: string;
	cachedMtimeMs: number;
	mtimeMs: number;
	sizeBytes: number;
}): Promise<boolean> {
	if (cachedMtimeMs !== mtimeMs) return false;
	try {
		const postParseStat = await fs.stat(filePath);
		return postParseStat.mtimeMs === mtimeMs && postParseStat.size === sizeBytes;
	} catch {
		// The parse result is already valid and kept; a failed stat only drops this entry as a pricing sample.
		return false;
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
 * Resolve the scaling ratio for `field` from `startVersion` to current.
 * Prefers the direct `baselines[startVersion]` sums; if absent, follows the
 * carried stages from `startVersion`. A path measured all the way to current
 * wins over one that stops short; only when none does is the first partial path
 * used, its unmeasured rest left unscaled.
 */
function resolveUpgradeRatio(
	startVersion: number,
	field: string,
	baselines: Record<number, DerivationUpgradeBaseline>,
	carried: readonly CarriedUpgradeStage[],
	path: ReadonlySet<number> = new Set()
): { ratio: number; complete: boolean } | undefined {
	if (path.has(startVersion)) return undefined;

	const direct = baselines[startVersion]?.[field];
	if (direct && direct.oldSum > 0) {
		return { ratio: direct.newSum / direct.oldSum, complete: true };
	}

	const next = new Set(path).add(startVersion);
	let partial: { ratio: number; complete: boolean } | undefined;
	for (const stage of carried) {
		if (stage.fromVersion !== startVersion) continue;
		const sums = stage.baseline[field];
		if (!sums || sums.oldSum <= 0) continue;
		const stageRatio = sums.newSum / sums.oldSum;
		const rest = resolveUpgradeRatio(stage.toVersion, field, baselines, carried, next);
		if (rest?.complete) return { ratio: stageRatio * rest.ratio, complete: true };
		// No later sample: the upgrade only finishes once every live entry has been
		// re-parsed (or the deferral cap is hit), so none can arrive afterwards.
		// Keep the measured part and leave the rest unscaled, the same "no
		// baseline, no guess" rule as a field with no sums at all.
		partial ??= { ratio: stageRatio * (rest?.ratio ?? 1), complete: false };
	}

	return partial;
}

/**
 * Scale every archived entry still derived before `currentVersion` by the
 * baseline for its own starting version (composing carried stages when needed),
 * then stamp it so it is never scaled twice.
 *
 * A live entry still stale here failed to parse. It keeps the version it was
 * really derived at, and one with no stamp gets `cacheVersion`, since without
 * one it would read as current once the file's version moves and never be
 * retried.
 */
export function finishDerivationUpgrade<T extends { archived?: boolean; derivedVersion?: number }>(
	entries: Record<string, T>,
	cacheVersion: number,
	currentVersion: number,
	upgrade: DerivationUpgrade,
	fields: readonly NumericKeys<T>[],
	fractional: readonly NumericKeys<T>[] = []
): void {
	for (const entry of Object.values(entries)) {
		if (!entry.archived && isDerivationStale(entry, cacheVersion, currentVersion)) {
			entry.derivedVersion ??= cacheVersion;
		}
	}
	const stale = Object.values(entries).filter(
		(entry) => entry.archived && isDerivationStale(entry, cacheVersion, currentVersion)
	);
	const { baselines } = upgrade;
	const carried: readonly CarriedUpgradeStage[] = upgrade.carried ?? [];

	for (const entry of stale) {
		const startVersion = entry.derivedVersion ?? cacheVersion;
		for (const field of fields) {
			const value = entry[field] as number | undefined;
			if (typeof value !== 'number') continue;
			const resolved = resolveUpgradeRatio(startVersion, field as string, baselines, carried);
			if (resolved === undefined) continue;
			const scaled = value * resolved.ratio;
			entry[field] = (
				fractional.includes(field) ? scaled : Math.round(scaled)
			) as T[NumericKeys<T>];
		}
		entry.derivedVersion = currentVersion;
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
