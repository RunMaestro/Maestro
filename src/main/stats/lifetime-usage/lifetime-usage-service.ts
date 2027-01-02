/**
 * Lifetime usage: the one place lifetime totals come from (Global Statistics,
 * the share image, the Usage Dashboard header, `maestro-cli stats-lifetime`).
 *
 * The lifetime cache (`stats-cache/global-stats.json`) is a ledger: one entry
 * per conversation, kept when its transcript is deleted, its agent removed, or
 * its computer offline, so a lifetime total never goes down. It is filled by:
 * - a scan of every transcript on this computer (Claude Code and Codex in every
 *   account's pool, Codex rollouts compressed to `.jsonl.zst` included, Grok and
 *   Antigravity through their storages), parsed on the transcript worker pool by
 *   the SAME folds the session list and the Usage Dashboard read them with, so a
 *   conversation is priced identically on every surface;
 * - the conversations the Usage Dashboard counts (`token-usage-events.ts`):
 *   agents on other computers, and providers the scan does not read itself;
 * - once, the sessions an older cache version lost, recovered from the
 *   per-project caches (`claude-history-backfill.ts`);
 * - Claude Code's own daily usage counters (`claude-usage-counters.ts`), kept as
 *   read, an ESTIMATE of the Claude usage whose transcripts were pruned, counted
 *   only above what the conversations hold for the same months.
 * Claude and Codex entries keep their per-model split, so their cost is derived
 * at today's rate table; an archived one parsed before the split was kept holds
 * the price it was parsed at.
 * Totals are summed by `summarizeLifetimeUsage`, which counts a conversation
 * once across accounts and computers and leaves out what predates the first use
 * of Maestro here (`first-used.ts`); the dashboard starts its ranges at that same
 * date, so no range can exceed the lifetime total.
 *
 * A cache derived by an older parser is upgraded in place and resumably (each
 * entry is stamped with the version it was derived under, progress is
 * checkpointed), and the file is copied aside before the first rewrite.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { getSessionStorage } from '../../agents';
import type { AgentSessionInfo } from '../../agents';
import { getProviderAccountDirs } from '../../agents/provider-account-dirs';
import { getSessionsStore, getSettingsStore } from '../../stores/getters';
import { isInitialized as storesInitialized } from '../../stores/instances';
import { getHistoryManager } from '../../history-manager';
import { getStatsDB } from '../singleton';
import { withStatsIndexing } from '../stats-indexing';
import type { ProviderTokenTotals } from '../../../shared/leaderboardActivity';
import {
	getRemoteCountStatus,
	onTokenUsageObserved,
	requestTokenUsageRefresh,
	type TokenUsageOrigin,
} from '../token-usage/token-usage-events';
import {
	backupGlobalStatsCache,
	beginDerivationUpgrade,
	finishDerivationUpgrade,
	GLOBAL_STATS_CACHE_VERSION,
	GLOBAL_STATS_DERIVATION_VERSIONS,
	GLOBAL_STATS_TOKEN_DERIVATION_VERSIONS,
	isDerivationStale,
	isUnchangedPricingSample,
	loadGlobalStatsCache,
	qualifiedGlobalStatsSessionKey,
	readGlobalStatsCacheVersion,
	readProjectStatsCacheFiles,
	recordUpgradeBaseline,
	saveGlobalStatsCache,
	type CachedSessionIdentity,
	type CachedSessionStats,
	type GlobalStatsCache,
	type ObservedSessionStats,
} from '../../utils/statsCache';
import { createCacheCheckpointer } from '../../utils/cache-checkpointer';
import { runTranscriptParse } from '../../transcript-parse/transcript-parse-pool';
import { getAppUserDataDir } from '../../utils/app-user-data';
import {
	readFirstJsonlLine,
	uniqueTranscriptFiles,
	transcriptFileStem,
} from '../../utils/jsonl-stream';
import {
	listConversationStores as listAntigravityConversationStores,
	readConversation as readAntigravityConversation,
	type AntigravityConversationStore,
} from '../../storage/antigravity-session-storage';
import {
	mapWithConcurrency,
	LOCAL_SESSION_READ_CONCURRENCY,
	LOCAL_SESSION_PARSE_CONCURRENCY,
	yieldToEventLoop,
} from '../../utils/concurrency';
import { isExpectedSessionReadError } from '../../utils/session-read-errors';
import { captureException } from '../../utils/sentry';
import { logger } from '../../utils/logger';
import { usageCostUsd } from '../../../shared/maestro-lib/streaming/usage-totals';
import { CACHE_READ_INSIDE_INPUT_AGENTS } from '../../../shared/modelPricing';
import { repriceableSplits } from '../../../shared/modelUsage';
import type { SessionTokenBreakdown } from '../../../shared/tokenUsage';
import type { GlobalAgentStats, LifetimeUncounted } from '../../../shared/types';
import {
	isLegacyCodexEntry,
	mergeObservedSessions,
	sumConversationTokens,
	summarizeLifetimeUsage,
	upgradeLegacyCodexEntry,
} from './lifetime-summary';
import { backfillClaudeHistory } from './claude-history-backfill';
import { claudeCounterFileDays, mergeClaudeCounterDays } from './claude-usage-counters';
import { loadFirstUsedMs, recordFirstUsedCandidates } from './first-used';

const LOG_CONTEXT = '[LifetimeUsage]';

/**
 * Claude fields a derivation upgrade rescales on archived sessions, whose
 * transcripts are gone and cannot be re-parsed.
 */
const GLOBAL_STATS_UPGRADE_FIELDS = [
	'inputTokens',
	'outputTokens',
	'cacheReadTokens',
	'cacheCreationTokens',
	'costUsd',
	'messages',
] as const;

/**
 * Providers whose local conversations the scan reads itself under keys the
 * dashboard's cannot be matched to (scoped IDs), so a local dashboard reading of
 * them is not kept: the scan already holds it.
 */
const SCANNED_UNDER_OWN_KEYS = new Set(['grok', 'antigravity']);

/** How many History files are read for their oldest entry. */
const FIRST_USE_HISTORY_FILES_MAX = 2000;

// ============================================================================
// The ledger: one owner of the cache file
// ============================================================================

/** The cache a running scan holds; writes while it runs go into it. */
let liveCache: GlobalStatsCache | null = null;
/** Writes made while no scan runs, one after another. */
let writeChain: Promise<void> = Promise.resolve();
/** The scan in flight, shared by every caller. */
let scanInFlight: Promise<GlobalAgentStats> | null = null;
/** Where progressive results go (the renderer's `agentSessions:globalStatsUpdate`). */
let updateSink: ((stats: GlobalAgentStats) => void) | null = null;
/** The first-use candidates are gathered once per run. */
let firstUseGathered: Promise<number | undefined> | null = null;
let observing: (() => void) | null = null;

/** Where progressive lifetime results are sent. Set by the IPC registration. */
export function setLifetimeUsageUpdateSink(sink: ((stats: GlobalAgentStats) => void) | null): void {
	updateSink = sink;
}

/**
 * Keep what the Usage Dashboard counts in the lifetime totals. Idempotent; the
 * IPC registration calls it.
 */
export function startLifetimeUsageObservation(): void {
	if (observing) return;
	observing = onTokenUsageObserved((breakdowns, origin, remoteIds) => {
		void recordObservedBreakdowns(breakdowns, origin, remoteIds);
	});
}

/** Test seam: forget module state. */
export function resetLifetimeUsageForTests(): void {
	liveCache = null;
	writeChain = Promise.resolve();
	scanInFlight = null;
	updateSink = null;
	firstUseGathered = null;
	observing?.();
	observing = null;
}

/** An empty cache at the current version. */
function emptyCache(): GlobalStatsCache {
	return { version: GLOBAL_STATS_CACHE_VERSION, lastUpdated: Date.now(), providers: {} };
}

/**
 * Copy the file aside before the first rewrite of a cache in an older (or
 * unreadable) shape. A no-op once the file is current.
 */
async function backupBeforeRewrite(): Promise<void> {
	const onDisk = await readGlobalStatsCacheVersion();
	if (onDisk === null || onDisk === GLOBAL_STATS_CACHE_VERSION) return;
	try {
		await backupGlobalStatsCache(onDisk);
	} catch (error) {
		// Without the copy the upgrade still runs: it never deletes an entry.
		void captureException(error, { operation: 'lifetimeUsage:backup' });
		logger.warn('Could not copy the global stats cache aside before upgrading it', LOG_CONTEXT, {
			error,
		});
	}
}

/**
 * Apply `mutate` to the cache: in place while a scan holds it (its next save
 * writes it), else loaded, changed, and saved, one write at a time. `mutate`
 * returns whether it changed anything. A file that exists but cannot be used
 * (damaged, unknown version) is never replaced by a write from here.
 */
function withLedger(mutate: (cache: GlobalStatsCache) => boolean): Promise<void> {
	if (liveCache) {
		mutate(liveCache);
		return Promise.resolve();
	}
	const run = writeChain.then(async () => {
		if (liveCache) {
			mutate(liveCache);
			return;
		}
		let cache = await loadGlobalStatsCache();
		if (!cache) {
			if ((await readGlobalStatsCacheVersion()) !== null) return;
			cache = emptyCache();
		}
		if (!mutate(cache)) return;
		await backupBeforeRewrite();
		await saveGlobalStatsCache(cache);
		emit(cache, scanInFlight === null);
	});
	writeChain = run.catch((error: unknown) => {
		void captureException(error, { operation: 'lifetimeUsage:write' });
	});
	return run;
}

/** Every write queued so far, done. */
function settleWrites(): Promise<void> {
	return writeChain;
}

// ============================================================================
// Observed conversations (from the Usage Dashboard)
// ============================================================================

/** One dashboard breakdown as a lifetime record, or null when it holds nothing to keep. */
function observedFrom(
	breakdown: SessionTokenBreakdown,
	origin: TokenUsageOrigin,
	remoteId: string | undefined,
	now: number
): ObservedSessionStats | null {
	if (origin === 'local' && SCANNED_UNDER_OWN_KEYS.has(breakdown.agentType)) return null;
	const tokens =
		breakdown.inputTokens +
		breakdown.outputTokens +
		breakdown.cacheReadTokens +
		breakdown.cacheCreationTokens;
	if (tokens <= 0 && breakdown.costUsd <= 0) return null;
	const byModel = breakdown.accounting
		? undefined
		: repriceableSplits(breakdown.byModel, CACHE_READ_INSIDE_INPUT_AGENTS.has(breakdown.agentType));
	return {
		provider: breakdown.agentType,
		sessionId: breakdown.sessionId,
		origin,
		...(origin === 'remote' && remoteId ? { remoteId } : {}),
		projectPath: breakdown.projectPath,
		accountKey: breakdown.accountKey,
		inputTokens: breakdown.inputTokens,
		outputTokens: breakdown.outputTokens,
		cacheReadTokens: breakdown.cacheReadTokens,
		cacheCreationTokens: breakdown.cacheCreationTokens,
		costUsd: breakdown.costUsd,
		...(byModel ? { byModel } : {}),
		...(breakdown.accounting ? { cost: structuredClone(breakdown.accounting.cost) } : {}),
		...(breakdown.agentType === 'copilot-cli' ? { freshInput: true as const } : {}),
		lastActiveMs: breakdown.timestampMs > 0 ? breakdown.timestampMs : 0,
		observedAt: now,
	};
}

/** Keep the conversations one dashboard collection counted. Never rejects. */
export function recordObservedBreakdowns(
	breakdowns: readonly SessionTokenBreakdown[],
	origin: TokenUsageOrigin,
	remoteIds?: readonly string[]
): Promise<void> {
	const now = Date.now();
	const records: ObservedSessionStats[] = [];
	breakdowns.forEach((breakdown, index) => {
		const record = observedFrom(breakdown, origin, remoteIds?.[index], now);
		if (record) records.push(record);
	});
	if (records.length === 0) return Promise.resolve();
	return withLedger((cache) => mergeObservedSessions(cache, records)).catch(() => undefined);
}

// ============================================================================
// Summary
// ============================================================================

/** The agents on other computers the totals leave out or hold only in part. */
function uncountedOf(cache: GlobalStatsCache): LifetimeUncounted {
	const status = getRemoteCountStatus();
	const kept = new Set<string>();
	for (const observed of Object.values(cache.observed ?? {})) {
		if (observed.origin !== 'remote' || !observed.remoteId) continue;
		kept.add(`${observed.remoteId}\u0000${observed.provider}\u0000${observed.projectPath}`);
	}
	const hasKept = (agent: { remoteId: string; provider: string; projectPath: string }) =>
		kept.has(`${agent.remoteId}\u0000${agent.provider}\u0000${agent.projectPath}`);
	const names = (agents: Array<{ name: string }>) => [
		...new Set(agents.map((agent) => agent.name)),
	];
	return {
		notCounted: names(status.notCounted.filter((agent) => !hasKept(agent))),
		lastKnown: names(status.notCounted.filter(hasKept)),
		pending: names(status.pending.filter((agent) => !hasKept(agent))),
	};
}

/** Firstuse in force right now (memory, else the small file). */
let firstUsedNow: number | undefined;

/**
 * The user's cost for history before Maestro tracked it, read fresh each time
 * so a `maestro-cli settings set` lands on the next read. Zero when unset, not a
 * number, or the stores are not up yet.
 */
function lifetimeCostAdjustmentUsd(): number {
	if (!storesInitialized()) return 0;
	const value = getSettingsStore().get('lifetimeCostAdjustmentUsd');
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function summarize(cache: GlobalStatsCache, isComplete: boolean): GlobalAgentStats {
	return summarizeLifetimeUsage(cache, {
		isComplete,
		firstUsedMs: firstUsedNow,
		uncounted: uncountedOf(cache),
		costAdjustmentUsd: lifetimeCostAdjustmentUsd(),
	});
}

function emit(cache: GlobalStatsCache, isComplete: boolean): void {
	updateSink?.(summarize(cache, isComplete));
}

// ============================================================================
// First use
// ============================================================================

/** The oldest entry time of each History file (oldest first in JSONL). */
async function historyFirstEntryTimes(): Promise<number[]> {
	const manager = getHistoryManager();
	const dir = manager?.getHistoryDir?.();
	if (!dir) return [];
	const names = (await fs.readdir(dir).catch(() => [] as string[]))
		.filter((name) => name.endsWith('.jsonl'))
		.slice(0, FIRST_USE_HISTORY_FILES_MAX);
	const times = await mapWithConcurrency(names, LOCAL_SESSION_READ_CONCURRENCY, async (name) => {
		try {
			const line = await readFirstJsonlLine(path.join(dir, name), { maxBytes: 256 * 1024 });
			const timestamp = line ? (JSON.parse(line) as { timestamp?: unknown }).timestamp : undefined;
			return typeof timestamp === 'number' ? timestamp : null;
		} catch {
			return null;
		}
	});
	return times.filter((time): time is number => time !== null);
}

/** Every sign of the first use of Maestro here; each source fails on its own. */
async function gatherFirstUseCandidates(): Promise<number[]> {
	const candidates: number[] = [];
	const attempt = async (source: string, read: () => Promise<Array<number | null | undefined>>) => {
		try {
			for (const value of await read()) if (typeof value === 'number') candidates.push(value);
		} catch (error) {
			logger.debug(`First-use source unavailable: ${source}`, LOG_CONTEXT, { error });
		}
	};
	await Promise.all([
		attempt('data directory', async () => [(await fs.stat(getAppUserDataDir())).birthtimeMs]),
		attempt('agents', async () => {
			if (!storesInitialized()) return [];
			const records = getSessionsStore().get('sessions', []) as Array<{ createdAt?: unknown }>;
			return records.map((record) =>
				typeof record?.createdAt === 'number' ? record.createdAt : null
			);
		}),
		attempt('history', historyFirstEntryTimes),
		attempt('stats database', async () => {
			const db = getStatsDB();
			return db.isReady() ? [db.getEarliestActivityMs()] : [];
		}),
	]);
	return candidates;
}

/** Gather the first-use candidates once per run and record them. Never rejects. */
function refreshFirstUse(): Promise<number | undefined> {
	firstUseGathered ??= gatherFirstUseCandidates()
		.then((candidates) => recordFirstUsedCandidates(candidates))
		.catch((error: unknown) => {
			void captureException(error, { operation: 'lifetimeUsage:firstUse' });
			return loadFirstUsedMs();
		});
	return firstUseGathered.then((value) => {
		firstUsedNow = value;
		return value;
	});
}

// ============================================================================
// Discovery
// ============================================================================

/** One transcript file, fingerprinted for the incremental scan. */
export interface SessionFileInfo {
	filePath: string;
	sessionKey: string;
	mtimeMs: number;
	sizeBytes: number;
}

/**
 * Read a directory's entry names, or nothing when it is missing or not a
 * directory (readdir on a file throws ENOTDIR, which replaces a separate stat).
 */
async function readdirOrEmpty(dir: string): Promise<string[]> {
	try {
		return await fs.readdir(dir);
	} catch {
		return [];
	}
}

/**
 * Stat every candidate transcript in parallel, bounded, and keep the non-empty
 * ones. Discovery stats every transcript on disk before the first number can
 * reach the renderer; one at a time that was ~3.8s for 30k Claude sessions,
 * bounded-parallel it is ~0.5s. Two pools holding one key (a copied
 * conversation) keep the newest copy.
 */
async function statSessionFiles(
	candidates: Array<{ filePath: string; sessionKey: string }>
): Promise<SessionFileInfo[]> {
	const stats = await mapWithConcurrency(candidates, LOCAL_SESSION_READ_CONCURRENCY, async (c) => {
		try {
			const fileStat = await fs.stat(c.filePath);
			// Skip 0-byte sessions (created but abandoned before any content was written)
			if (fileStat.size === 0) return null;
			return { ...c, mtimeMs: fileStat.mtimeMs, sizeBytes: fileStat.size };
		} catch {
			// Skip files we can't stat
			return null;
		}
	});
	const byKey = new Map<string, SessionFileInfo>();
	for (const info of stats) {
		if (!info) continue;
		const previous = byKey.get(info.sessionKey);
		if (!previous || info.mtimeMs > previous.mtimeMs) byKey.set(info.sessionKey, info);
	}
	return [...byKey.values()];
}

/** The account dirs of a provider, the default one first (`getProviderAccountDirs`). */
async function providerAccountDirs(provider: 'claude-code' | 'codex'): Promise<string[]> {
	let accountDirs: string[] = [];
	try {
		accountDirs = await getProviderAccountDirs(provider);
	} catch (error) {
		void captureException(error, { operation: 'lifetimeUsage:accountDirs', provider });
	}
	const defaultDir = path.join(os.homedir(), provider === 'claude-code' ? '.claude' : '.codex');
	return [defaultDir, ...accountDirs];
}

/**
 * Whether `name` is a transcript pool folder of an account dir: the pool itself
 * (`projects`, `sessions`), a copy kept beside it under the same name and a
 * suffix (`projects-pre`, `sessions-pre-20261011`: what a person sets aside when
 * moving or pruning the pool), and Codex's own archive (`archived_sessions`,
 * rollouts flat in one folder).
 */
export function isTranscriptPoolFolder(provider: 'claude-code' | 'codex', name: string): boolean {
	const pool = provider === 'claude-code' ? 'projects' : 'sessions';
	if (name === pool || name.startsWith(`${pool}-`)) return true;
	return provider === 'codex' && name === 'archived_sessions';
}

/**
 * The transcript roots of every account of a provider, one per distinct pool:
 * account dirs whose pool is a symlink to another's are the same files, so they
 * are deduped by real path. A conversation found in two roots (a copy set aside)
 * is one conversation: discovery keys it the same in both and keeps the newest.
 */
async function transcriptRoots(provider: 'claude-code' | 'codex'): Promise<string[]> {
	const roots = new Map<string, string>();
	for (const accountDir of await providerAccountDirs(provider)) {
		const names = (await readdirOrEmpty(accountDir))
			.filter((name) => isTranscriptPoolFolder(provider, name))
			.sort();
		for (const name of names) {
			const root = path.join(accountDir, name);
			const real = await fs.realpath(root).catch(() => null);
			if (!real || roots.has(real)) continue;
			const stat = await fs.stat(real).catch(() => null);
			if (stat?.isDirectory()) roots.set(real, root);
		}
	}
	return [...roots.values()];
}

/**
 * Claude Code transcripts in every pool: `<pool>/<project folder>/<id>.jsonl`,
 * keyed `<project folder>/<id>` (the same key in every pool, so a session copied
 * between pools is one session).
 */
async function discoverClaudeSessionFiles(roots: readonly string[]): Promise<SessionFileInfo[]> {
	const candidates: Array<{ filePath: string; sessionKey: string }> = [];
	for (const root of roots) {
		const projectDirs = await readdirOrEmpty(root);
		const listings = await mapWithConcurrency(
			projectDirs,
			LOCAL_SESSION_READ_CONCURRENCY,
			async (projectDir) => {
				const projectPath = path.join(root, projectDir);
				return (await readdirOrEmpty(projectPath))
					.filter((f) => f.endsWith('.jsonl'))
					.map((filename) => ({
						filePath: path.join(projectPath, filename),
						sessionKey: `${projectDir}/${filename.slice(0, -'.jsonl'.length)}`,
					}));
			}
		);
		candidates.push(...listings.flat());
	}
	return statSessionFiles(candidates);
}

/** Every Claude Code transcript on this machine, all accounts, without subagents' own files. */
export async function listClaudeTranscripts(): Promise<SessionFileInfo[]> {
	return discoverClaudeSessionFiles(await transcriptRoots('claude-code'));
}

/**
 * Codex rollouts in every pool: `<pool>/YYYY/MM/DD/<rollout>.jsonl`, and the ones
 * Codex compressed (`.jsonl.zst`), keyed `YYYY/MM/DD/<rollout>`. A rollout keeps
 * its key when it is compressed, so its entry is the same entry.
 */
async function discoverCodexSessionFiles(roots: readonly string[]): Promise<SessionFileInfo[]> {
	// Walk down to the day directories. The year and month levels are small, so
	// only the day listings and the per-file stats are worth running in parallel.
	const dayDirs: Array<{ dir: string; prefix: string }> = [];
	const flat: Array<{ filePath: string; sessionKey: string }> = [];
	for (const root of roots) {
		const entries = await readdirOrEmpty(root);
		// Codex's archive keeps rollouts flat; each is keyed by the day its name
		// starts on, the key it had in the day folders, so it stays one entry.
		for (const file of uniqueTranscriptFiles(entries)) {
			const day = /^rollout-(\d{4})-(\d{2})-(\d{2})T/.exec(file);
			if (!day) continue;
			flat.push({
				filePath: path.join(root, file),
				sessionKey: `${day[1]}/${day[2]}/${day[3]}/${transcriptFileStem(file)}`,
			});
		}
		for (const year of entries) {
			if (!/^\d{4}$/.test(year)) continue;
			const yearDir = path.join(root, year);
			for (const month of await readdirOrEmpty(yearDir)) {
				if (!/^\d{2}$/.test(month)) continue;
				const monthDir = path.join(yearDir, month);
				for (const day of await readdirOrEmpty(monthDir)) {
					if (!/^\d{2}$/.test(day)) continue;
					dayDirs.push({ dir: path.join(monthDir, day), prefix: `${year}/${month}/${day}` });
				}
			}
		}
	}

	const listings = await mapWithConcurrency(
		dayDirs,
		LOCAL_SESSION_READ_CONCURRENCY,
		async ({ dir, prefix }) =>
			uniqueTranscriptFiles(await readdirOrEmpty(dir)).map((file) => ({
				filePath: path.join(dir, file),
				sessionKey: `${prefix}/${transcriptFileStem(file)}`,
			}))
	);

	return statSessionFiles([...listings.flat(), ...flat]);
}

/** One native Grok session directory, fingerprinted without opening any file. */
interface GrokSessionDirInfo {
	/** Account dir handed to the registered storage reader. */
	accountDir: string;
	/** Raw cwd folder name, and the cwd the storage decodes it to. */
	cwd: string;
	key: string;
	identity: CachedSessionIdentity;
	/** Newest mtime of the files the storage reads: summary, transcript, usage ledger. */
	mtimeMs: number;
}

/** Files of a Grok session directory whose change invalidates its cached stats. */
const GROK_SESSION_STAT_FILES = ['chat_history.jsonl', 'usage.json', 'summary.json'] as const;

/**
 * Discover local Grok session directories in every account pool
 * (`getProviderAccountDirs`, already deduped by the real sessions directory).
 * The account scope is that real directory, so the same pool keeps the same
 * keys whichever alias selected it, and two pools never share a key. Only
 * stats are taken here; contents are read by the registered storage.
 */
async function discoverGrokSessionDirs(): Promise<GrokSessionDirInfo[]> {
	const accountDirs = await getProviderAccountDirs('grok');
	const candidates: Array<Omit<GrokSessionDirInfo, 'mtimeMs'> & { dir: string }> = [];
	for (const accountDir of accountDirs) {
		const sessionsDir = path.join(accountDir, 'sessions');
		const accountScope = await fs.realpath(sessionsDir).catch(() => path.resolve(sessionsDir));
		const folders = await readdirOrEmpty(sessionsDir);
		const listings = await mapWithConcurrency(
			folders,
			LOCAL_SESSION_READ_CONCURRENCY,
			async (folder) => {
				let cwd: string;
				try {
					cwd = decodeURIComponent(folder);
				} catch {
					return [];
				}
				const folderDir = path.join(sessionsDir, folder);
				return (await readdirOrEmpty(folderDir)).map((nativeSessionId) => {
					const identity = { accountScope, projectPath: cwd, nativeSessionId };
					return {
						accountDir,
						cwd,
						identity,
						key: qualifiedGlobalStatsSessionKey(identity),
						dir: path.join(folderDir, nativeSessionId),
					};
				});
			}
		);
		candidates.push(...listings.flat());
	}
	const stats = await mapWithConcurrency(
		candidates,
		LOCAL_SESSION_READ_CONCURRENCY,
		async ({ dir, ...candidate }) => {
			let mtimeMs = -1;
			for (const name of GROK_SESSION_STAT_FILES) {
				try {
					const fileStat = await fs.stat(path.join(dir, name));
					if (name === 'chat_history.jsonl' && fileStat.size === 0) return null;
					mtimeMs = Math.max(mtimeMs, fileStat.mtimeMs);
				} catch {
					// No transcript: not a session the storage lists. Others are optional.
					if (name === 'chat_history.jsonl') return null;
				}
			}
			return { ...candidate, mtimeMs };
		}
	);
	return stats.filter((info): info is GrokSessionDirInfo => info !== null);
}

/**
 * Project one session from the registered Grok storage into the global cache
 * entry. Tokens and cost are the storage's own reading of `usage.json` (no
 * second parser, no pricing): the stored `cost` governs and an absent ledger
 * stays unknown, never free.
 */
function grokCachedSessionStats(
	session: AgentSessionInfo,
	info: GrokSessionDirInfo
): CachedSessionStats {
	const cost = session.accounting?.cost ?? { status: 'unknown' as const };
	const costUsd = usageCostUsd(cost);
	return {
		messages: session.messageCount,
		inputTokens: session.inputTokens,
		outputTokens: session.outputTokens,
		cacheReadTokens: session.cacheReadTokens,
		cacheCreationTokens: session.cacheCreationTokens,
		cachedInputTokens: 0,
		sizeBytes: session.sizeBytes,
		cost,
		...(costUsd !== undefined ? { costUsd } : {}),
		usageSource: session.accounting?.source ?? 'none',
		...(session.accounting?.completeness
			? { usageCompleteness: session.accounting.completeness }
			: {}),
		identity: info.identity,
		fileMtimeMs: info.mtimeMs,
		archived: false,
	};
}

/** The native parent a Grok fork or subagent session names in its summary, if any. */
function grokParentSessionId(session: AgentSessionInfo): string | undefined {
	const parent = session.nativeMetadata?.summary?.parent_session_id;
	return typeof parent === 'string' && parent.length > 0 && parent !== session.sessionId
		? parent
		: undefined;
}

/**
 * A fork copies its parent's ledger and a parent folds its finished children
 * into its own, so a session whose parent is counted in the same pool would
 * attribute that usage twice. It keeps its session and messages but none of the
 * shared tokens or amount, and its cost reads partial: the total stays a floor
 * (its own post-fork delta is not separable), never an overcount.
 */
function withoutParentAttributedUsage(stats: CachedSessionStats): CachedSessionStats {
	const { costUsd: _costUsd, ...rest } = stats;
	return {
		...rest,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		cost: { status: 'partial', reason: 'usage attributed to its native parent session' },
	};
}

/**
 * Read Claude Code's own usage counters (`<config dir>/stats-cache.json`) in
 * every account dir into the cache, per day the larger reading of every copy
 * (account dirs can hold copies of one history: never summed). What was kept
 * stays when a file is rewritten or deleted. Never rejects: a file that cannot be
 * read leaves the kept days as they are.
 */
async function refreshClaudeCounters(cache: GlobalStatsCache): Promise<void> {
	const kept = (cache.claudeCounters ??= {});
	const seen = new Set<string>();
	for (const accountDir of await providerAccountDirs('claude-code')) {
		const real = await fs.realpath(path.join(accountDir, 'stats-cache.json')).catch(() => null);
		if (!real || seen.has(real)) continue;
		seen.add(real);
		try {
			const { days, undatedModels } = claudeCounterFileDays(
				JSON.parse(await fs.readFile(real, 'utf-8'))
			);
			mergeClaudeCounterDays(kept, days);
			if (undatedModels.length > 0) {
				logger.info('Claude Code counters name usage on no day; left out', LOG_CONTEXT, {
					file: real,
					models: undatedModels,
				});
			}
		} catch (error) {
			// Claude Code may be rewriting it; the days kept from an earlier read stand.
			logger.warn('Could not read Claude Code usage counters', LOG_CONTEXT, { file: real, error });
		}
	}
	if (Object.keys(kept).length === 0) delete cache.claudeCounters;
}

/** Mark entries whose source is gone as archived (kept for lifetime totals), and back as live. */
function markArchived(sessions: Record<string, CachedSessionStats>, present: Set<string>): void {
	for (const [key, session] of Object.entries(sessions)) {
		session.archived = !present.has(key);
	}
}

// ============================================================================
// The scan
// ============================================================================

export interface LifetimeUsageReadOptions {
	/**
	 * Wait for the agents on other computers to be counted before answering (a
	 * script: `maestro-cli stats-lifetime`). The desktop never waits: it paints
	 * the kept numbers and updates when they land.
	 */
	waitForRemote?: boolean;
}

/**
 * The lifetime totals, after a scan of what changed since the last one. Cached
 * numbers reach the update sink at once; progressive ones follow. One scan at a
 * time: a second caller joins the one in flight.
 */
export async function getLifetimeUsage(
	options: LifetimeUsageReadOptions = {}
): Promise<GlobalAgentStats> {
	if (options.waitForRemote) return summarize(await loadRefreshedLedger(), true);
	void requestTokenUsageRefresh();
	return runScan();
}

/**
 * The tokens and cost of the Claude Code and Codex conversations named in
 * `sessionIds` (lowercase), per provider, after a scan of what changed and a
 * count of the agents on other computers.
 */
export async function getConversationTokens(
	sessionIds: ReadonlySet<string>
): Promise<ProviderTokenTotals[]> {
	return sumConversationTokens(await loadRefreshedLedger(), sessionIds);
}

/** Scan what changed since the last time; a second caller joins the scan in flight. */
function runScan(): Promise<GlobalAgentStats> {
	scanInFlight ??= scanLifetimeUsage().finally(() => {
		scanInFlight = null;
	});
	return scanInFlight;
}

/** The ledger once a scan is done and the agents on other computers were counted. */
async function loadRefreshedLedger(): Promise<GlobalStatsCache> {
	const remote = requestTokenUsageRefresh(true);
	await runScan();
	await remote;
	await settleWrites();
	return (await loadGlobalStatsCache()) ?? emptyCache();
}

async function scanLifetimeUsage(): Promise<GlobalAgentStats> {
	firstUsedNow = await loadFirstUsedMs().catch(() => undefined);

	// Load existing cache or create new one. An older-but-compatible cache
	// holds entries from an earlier parser: every live one is re-parsed and the
	// archived ones carried forward once that is done. The upgrade is resumable -
	// see `DerivationUpgrade`. The load takes its turn on the write queue: a
	// write queued before it lands first, and one queued after it finds the
	// scan holding the cache and writes into it.
	const loaded = writeChain.then(() => loadGlobalStatsCache());
	writeChain = loaded.then(
		() => undefined,
		() => undefined
	);
	const cache: GlobalStatsCache = (await loaded) ?? emptyCache();
	liveCache = cache;
	try {
		return await scanInto(cache);
	} finally {
		liveCache = null;
	}
}

async function scanInto(cache: GlobalStatsCache): Promise<GlobalAgentStats> {
	// Paint the kept numbers before any file is touched.
	emit(cache, false);
	const firstUse = refreshFirstUse();
	await backupBeforeRewrite();

	for (const provider of ['claude-code', 'codex', 'grok', 'antigravity']) {
		cache.providers[provider] ??= { sessions: {} };
	}
	const claudeSessions = cache.providers['claude-code'].sessions;
	const codexSessions = cache.providers['codex'].sessions;
	const grokCache = cache.providers['grok'].sessions;
	const antigravityCache = cache.providers['antigravity'].sessions;

	// Discover all session files
	logger.info('Discovering session files for lifetime usage', LOG_CONTEXT);
	const [claudeRoots, codexRoots] = await Promise.all([
		transcriptRoots('claude-code'),
		transcriptRoots('codex'),
	]);
	const [claudeFiles, codexFiles, discoveredGrokDirs, discoveredAntigravity] = await Promise.all([
		discoverClaudeSessionFiles(claudeRoots),
		discoverCodexSessionFiles(codexRoots),
		// A failed account discovery must not archive every Grok session as
		// deleted: keep the cached entries as they are for this run.
		discoverGrokSessionDirs().catch((error: unknown) => {
			void captureException(error, { operation: 'agentSessions:discoverGrokSessionDirs' });
			logger.warn('Grok session discovery failed; cached Grok stats kept', LOG_CONTEXT, {
				error,
			});
			return null;
		}),
		// Same rule for Antigravity. No ~/.gemini/antigravity-cli (or no
		// index) is simply an empty list.
		Promise.resolve()
			.then((): AntigravityConversationStore[] => listAntigravityConversationStores())
			.catch((error: unknown) => {
				void captureException(error, {
					operation: 'agentSessions:discoverAntigravityConversations',
				});
				logger.warn(
					'Antigravity conversation discovery failed; cached Antigravity stats kept',
					LOG_CONTEXT,
					{ error }
				);
				return null;
			}),
	]);
	const antigravityStores = discoveredAntigravity ?? [];
	if (discoveredAntigravity) {
		markArchived(
			antigravityCache,
			new Set(discoveredAntigravity.map((store) => store.conversationId))
		);
	}
	const grokDirs = discoveredGrokDirs ?? [];
	if (discoveredGrokDirs) {
		markArchived(grokCache, new Set(discoveredGrokDirs.map((info) => info.key)));
	}
	// Deleted sessions are marked archived (their stats are kept for lifetime
	// totals); one whose file reappeared is live again and re-parsed below.
	markArchived(claudeSessions, new Set(claudeFiles.map((f) => f.sessionKey)));
	markArchived(codexSessions, new Set(codexFiles.map((f) => f.sessionKey)));

	// An entry derived by an earlier parser is re-parsed even though its
	// transcript is unchanged. Staleness is per entry and per provider, so a
	// checkpoint saved part way through still knows what is left, and a bump for
	// one provider re-parses nothing of another.
	const loadedVersion = cache.version;
	const claudeTarget = GLOBAL_STATS_DERIVATION_VERSIONS['claude-code'];
	const codexTarget = GLOBAL_STATS_DERIVATION_VERSIONS.codex;
	const claudeTokenTarget = GLOBAL_STATS_TOKEN_DERIVATION_VERSIONS['claude-code'];
	const isClaudeStale = (entry: CachedSessionStats) =>
		isDerivationStale(entry, loadedVersion, claudeTarget);
	const isClaudeTokenStale = (entry: CachedSessionStats) =>
		isDerivationStale(entry, loadedVersion, claudeTokenTarget);
	const isCodexStale = (entry: CachedSessionStats) =>
		isDerivationStale(entry, loadedVersion, codexTarget);
	// Archived Claude sessions are rescaled only across a change to how TOKENS are
	// counted. A derivation that moved only the cost (v9 keeps the split) leaves
	// them as they are: a ratio of other sessions' prices would price them by
	// models they never ran.
	const upgrade = beginDerivationUpgrade(cache, claudeTokenTarget);
	cache.upgrade = upgrade;
	const upgrading = loadedVersion < GLOBAL_STATS_CACHE_VERSION;

	// Find sessions that need processing (new, modified, or derived by an older parser)
	const claudeToProcess = claudeFiles.filter((f) => {
		const cached = claudeSessions[f.sessionKey];
		return !cached || cached.fileMtimeMs < f.mtimeMs || isClaudeStale(cached);
	});
	const codexToProcess = codexFiles.filter((f) => {
		const cached = codexSessions[f.sessionKey];
		return !cached || cached.fileMtimeMs < f.mtimeMs || isCodexStale(cached);
	});
	const grokToProcess = grokDirs.filter((info) => {
		const cached = grokCache[info.key];
		return !cached || cached.fileMtimeMs < info.mtimeMs;
	});
	const antigravityToProcess = antigravityStores.filter((store) => {
		const cached = antigravityCache[store.conversationId];
		return !cached || cached.fileMtimeMs < store.mtimeMs;
	});

	const totalToProcess =
		claudeToProcess.length +
		codexToProcess.length +
		grokToProcess.length +
		antigravityToProcess.length;
	const cachedCount =
		claudeFiles.length +
		codexFiles.length +
		grokDirs.length +
		antigravityStores.length -
		totalToProcess;

	logger.info(
		`Lifetime usage: ${totalToProcess} to process (${claudeToProcess.length} Claude, ${codexToProcess.length} Codex, ${grokToProcess.length} Grok, ${antigravityToProcess.length} Antigravity), ${cachedCount} cached, pools ${claudeRoots.length} Claude / ${codexRoots.length} Codex`,
		LOG_CONTEXT
	);

	firstUsedNow = await firstUse;
	// Send initial update with cached data
	emit(cache, totalToProcess === 0);

	// Parse new and modified transcripts on the worker pool, bounded so at
	// most a few whole transcripts (some run to hundreds of MB) are in
	// memory at once. Progress is checkpointed, so a scan the user kills
	// resumes where it stopped instead of starting over.
	const toProcess = [
		...claudeToProcess.map((file) => ({ file, provider: 'claude-code' as const })),
		...codexToProcess.map((file) => ({ file, provider: 'codex' as const })),
	];
	const checkpoint = createCacheCheckpointer(() => {
		cache.lastUpdated = Date.now();
		return saveGlobalStatsCache(cache);
	});
	let processedCount = 0;
	await withStatsIndexing(
		{
			id: 'global-stats',
			label: 'Usage totals',
			reason: upgrading || upgrade ? 'upgrade' : 'index',
		},
		async (progress) => {
			progress.addWork(
				toProcess.length,
				toProcess.reduce((sum, { file }) => sum + file.sizeBytes, 0)
			);
			await mapWithConcurrency(
				toProcess,
				LOCAL_SESSION_PARSE_CONCURRENCY,
				async ({ file, provider }) => {
					try {
						await parseFile(file, provider);
						processedCount++;
						// Stream an update every 10 sessions; the final one is sent below
						if (processedCount % 10 === 0) emit(cache, false);
					} finally {
						// A failed file counts as done: it is not retried in this run.
						progress.advance(1, file.sizeBytes);
						checkpoint.maybe();
					}
				}
			);
		}
	);
	await checkpoint.settle();

	// Grok sessions are read by the registered storage, one cwd folder of
	// one account per call (it reads that folder's sessions with its own
	// bounded concurrency), one folder at a time. Its results for
	// descendant folders are left to their own folder.
	const grokStorage = grokToProcess.length > 0 ? getSessionStorage('grok') : null;
	const grokParents = new Map<string, string>();
	if (grokStorage) {
		const groups = new Map<string, GrokSessionDirInfo[]>();
		for (const info of grokToProcess) {
			const groupKey = `${info.accountDir}\0${info.cwd}`;
			groups.set(groupKey, [...(groups.get(groupKey) ?? []), info]);
		}
		await mapWithConcurrency([...groups.values()], 1, async (infos) => {
			const { accountDir, cwd } = infos[0];
			const wanted = new Map(infos.map((info) => [info.identity.nativeSessionId, info]));
			try {
				const sessions = await grokStorage.listSessions(cwd, undefined, accountDir);
				for (const session of sessions) {
					const info = session.projectPath === cwd ? wanted.get(session.sessionId) : undefined;
					if (!info) continue;
					grokCache[info.key] = grokCachedSessionStats(session, info);
					const parent = grokParentSessionId(session);
					if (parent) grokParents.set(info.key, parent);
					processedCount++;
					if (processedCount % 10 === 0) emit(cache, false);
				}
			} catch (error) {
				void captureException(error, { operation: 'agentSessions:grokGlobalStats' });
				logger.warn('Failed to read Grok sessions for global stats', LOG_CONTEXT, { error });
			}
		});
	} else if (grokToProcess.length > 0) {
		logger.warn('Grok session storage is not registered; Grok stats not refreshed', LOG_CONTEXT);
	}
	// Decided when the child is read, against every cached session of its
	// pool (archived parents included, as lifetime totals include them).
	if (grokParents.size > 0) {
		const present = new Set(
			Object.values(grokCache).flatMap((entry) =>
				entry.identity ? [`${entry.identity.accountScope}\0${entry.identity.nativeSessionId}`] : []
			)
		);
		for (const [key, parent] of grokParents) {
			const entry = grokCache[key];
			if (entry?.identity && present.has(`${entry.identity.accountScope}\0${parent}`)) {
				grokCache[key] = withoutParentAttributedUsage(entry);
			}
		}
	}

	// Antigravity conversations are read one store at a time by the storage's
	// own reader: synchronous SQLite on the main process, so yield between
	// stores. A store that cannot be read (or holds no message) keeps its
	// previous entry, if any, and is retried on the next scan.
	for (const store of antigravityToProcess) {
		await yieldToEventLoop();
		try {
			const parsed = readAntigravityConversation(store.conversationId);
			if (!parsed || parsed.messages.length === 0) continue;
			antigravityCache[store.conversationId] = {
				messages: parsed.messages.length,
				inputTokens: parsed.inputTokens,
				outputTokens: parsed.outputTokens,
				cacheReadTokens: parsed.cacheReadTokens,
				cacheCreationTokens: 0,
				cachedInputTokens: 0,
				sizeBytes: store.sizeBytes,
				fileMtimeMs: store.mtimeMs,
				archived: false,
			};
			processedCount++;
			if (processedCount % 10 === 0) emit(cache, false);
		} catch (error) {
			void captureException(error, { operation: 'agentSessions:antigravityGlobalStats' });
			logger.warn('Failed to read an Antigravity conversation for global stats', LOG_CONTEXT, {
				error,
				conversationId: store.conversationId,
			});
		}
	}

	// Live entries that failed to parse keep their old stamp, so the next scan
	// retries them rather than treating them as upgraded.
	for (const entry of Object.values(claudeSessions)) {
		if (!entry.archived && isClaudeStale(entry)) {
			entry.derivedVersion = Math.min(loadedVersion, entry.derivedVersion ?? loadedVersion);
		}
	}
	if (upgrade) {
		finishDerivationUpgrade(
			claudeSessions,
			loadedVersion,
			claudeTokenTarget,
			upgrade,
			GLOBAL_STATS_UPGRADE_FIELDS,
			['costUsd']
		);
		delete cache.upgrade;
	}
	// An archived session whose tokens are current but whose split was never kept
	// (its transcript was gone before v9) keeps the price it was parsed at.
	for (const entry of Object.values(claudeSessions)) {
		if (entry.archived && isClaudeStale(entry) && !isClaudeTokenStale(entry)) {
			entry.derivedVersion = claudeTarget;
		}
	}

	// Codex: a rollout that is gone is carried into the current derivation from
	// its stored numbers; a live one that failed to parse keeps its old stamp so
	// it is retried, and is read in the old shape until then.
	// A gone rollout already in the v8 shape has the right tokens and keeps the
	// price it was parsed at (no split to price it by).
	for (const [key, entry] of Object.entries(codexSessions)) {
		if (!isCodexStale(entry)) continue;
		if (!entry.archived) {
			entry.derivedVersion = Math.min(loadedVersion, entry.derivedVersion ?? loadedVersion);
		} else if (isLegacyCodexEntry(entry, loadedVersion)) {
			codexSessions[key] = { ...upgradeLegacyCodexEntry(entry), archived: true };
		} else {
			entry.derivedVersion = codexTarget;
		}
	}

	// Once: the sessions an older cache version lost, from the per-project caches.
	if (!cache.projectCachesBackfilledAt) {
		try {
			const report = backfillClaudeHistory(claudeSessions, await readProjectStatsCacheFiles());
			cache.projectCachesBackfilledAt = GLOBAL_STATS_CACHE_VERSION;
			logger.info(
				`Lifetime usage: recovered ${report.added} Claude sessions from the per-project caches`,
				LOG_CONTEXT,
				{ byVersion: report.byVersion }
			);
		} catch (error) {
			void captureException(error, { operation: 'lifetimeUsage:backfill' });
			logger.warn('Could not recover Claude history from the per-project caches', LOG_CONTEXT, {
				error,
			});
		}
	}

	// Claude Code's own counters: the Claude usage whose transcripts are gone.
	await refreshClaudeCounters(cache);

	// Update cache timestamp and save. The save goes through the write queue,
	// and the scan lets go of the cache first: a write that arrives meanwhile
	// queues behind this save and loads what it wrote.
	cache.version = GLOBAL_STATS_CACHE_VERSION;
	cache.lastUpdated = Date.now();
	const save = writeChain.then(() => saveGlobalStatsCache(cache));
	writeChain = save.catch(() => undefined);
	liveCache = null;
	await save;

	const result = summarize(cache, true);
	logger.info(
		`Lifetime usage complete: ${result.totalSessions} sessions, ${result.totalMessages} messages, $${result.totalCostUsd.toFixed(2)} (${totalToProcess} processed, ${cachedCount} cached)`,
		LOG_CONTEXT
	);
	updateSink?.(result);
	return result;

	async function parseFile(
		file: SessionFileInfo,
		provider: 'claude-code' | 'codex'
	): Promise<void> {
		const label = provider === 'claude-code' ? 'Claude' : 'Codex';
		try {
			const stats = await runTranscriptParse({
				kind: provider === 'claude-code' ? 'claude-usage-stats' : 'codex-usage-stats',
				filePath: file.filePath,
				sizeBytes: file.sizeBytes,
			});
			const sessions = cache.providers[provider].sessions;
			const previous = sessions[file.sessionKey];
			const next: CachedSessionStats = {
				...stats,
				fileMtimeMs: file.mtimeMs,
				archived: false,
				derivedVersion: GLOBAL_STATS_DERIVATION_VERSIONS[provider],
			};
			// Only an unchanged transcript is a pricing sample: one whose mtime differs
			// from the cache or whose mtime/size moved during the parse mixes new spend
			// into the ratio.
			if (
				provider === 'claude-code' &&
				upgrade &&
				previous &&
				isClaudeTokenStale(previous) &&
				(await isUnchangedPricingSample({
					filePath: file.filePath,
					cachedMtimeMs: previous.fileMtimeMs,
					mtimeMs: file.mtimeMs,
					sizeBytes: file.sizeBytes,
				}))
			) {
				recordUpgradeBaseline(upgrade, previous, next, loadedVersion, GLOBAL_STATS_UPGRADE_FIELDS);
			}
			sessions[file.sessionKey] = next;
		} catch (error) {
			// A session file too large to read into a single V8 string throws
			// `RangeError: Invalid string length` (MAESTRO-M9). That's an expected
			// boundary for huge sessions, not a bug - skip it and keep aggregating
			// the rest. Mirrors the storage-layer carve-out in
			// claude-/codex-session-storage.ts.
			if (error instanceof RangeError) {
				logger.warn(`${label} session file too large to parse: ${file.sessionKey}`, LOG_CONTEXT);
			} else if (isExpectedSessionReadError(error)) {
				// Unreadable or vanished transcript - environmental, see
				// EXPECTED_SESSION_READ_ERROR_CODES (MAESTRO-W9).
				logger.warn(`${label} session file not readable: ${file.sessionKey}`, LOG_CONTEXT, {
					error,
				});
			} else {
				void captureException(error);
				logger.warn(`Failed to parse ${label} session: ${file.sessionKey}`, LOG_CONTEXT, {
					error,
				});
			}
		}
	}
}
