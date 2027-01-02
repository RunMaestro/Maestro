/**
 * Director's Notes IPC Handlers
 *
 * Provides IPC handlers for the Director's Notes feature:
 * - Unified history aggregation across all sessions
 * - AI synopsis generation via batch-mode agent (groomContext)
 *
 * Synopsis generation passes history file paths to the agent rather than
 * embedding data inline, allowing the agent to read files directly and
 * drill into fullResponse details as needed.
 */

import { ipcMain, type BrowserWindow } from 'electron';
import { logger } from '../../utils/logger';
import { createSafeSend } from '../../utils/safe-send';
import { HistoryEntry } from '../../../shared/types';
import {
	createHistorySearchMatcher,
	paginateEntries,
	resolveHistoryEntryLimit,
} from '../../../shared/history';
import type { PaginatedResult, GraphBucket } from '../../../shared/history';
import { getHistoryManager } from '../../history-manager';
import { getSessionsStore, getSettingsStore } from '../../stores';
import { isAgentDormant } from '../../../shared/agentVisibility';
import {
	withIpcErrorLogging,
	requireDependency,
	CreateHandlerOptions,
} from '../../utils/ipcHandler';
import { requireEncoreFeature } from '../../../shared/encoreFeatureDefaults';
import {
	generateDirectorNotesSynopsis,
	readConfiguredIdealEndState,
	readSynopsisDigests,
} from '../../utils/director-notes-synopsis';
import { isRemoteBridgeInvokeEvent } from '../../web-server/handlers/bridgeHandlers';
import type {
	OffsetForTimestampOptions,
	RichAgentStat,
	RichOverviewStats,
	RichOverviewStatsOptions,
	RichTimelineBucket,
	SynopsisOptions,
	SynopsisResult,
	SynopsisStats,
	UnifiedHistoryEntry,
	UnifiedHistoryFilter,
	UnifiedHistoryOptions,
	UnifiedHistoryStats,
} from '../../../shared/directorNotesTypes';
import type { ProcessManager } from '../../process-manager';
import type { AgentDetector } from '../../agents';
import type Store from 'electron-store';
import type { AgentConfigsData } from '../../stores/types';
import {
	getHistoryBucketCache,
	multiFileFingerprint,
	HISTORY_BUCKET_CACHE_VERSION,
} from '../../utils/history-bucket-cache';
import { buildBucketAggregate } from '../../utils/history-bucket-builder';
import {
	cueScopeAgentsFromRecords,
	dropCueRowsAlreadyInJsonl,
	mergeEntriesById,
	readCueEntries,
	readCueGraphBuckets,
	readCueGraphFingerprint,
	sessionField,
	type CueHistoryBucketsQuery,
	type CueHistoryEntriesQuery,
	type CueHistoryFingerprintQuery,
} from '../../utils/cue-history-merge';
import {
	collectSharedHistoryEntries,
	hasSharedHistorySources,
	sharedEntryAgentKey,
	sharedEntryAgentName,
	type SharedHistoryCollection,
} from '../../utils/director-notes-shared-history';
import { collectHostedHistory, hasHostedAgents } from '../../utils/director-notes-hosted-history';
import type { HistoryGraphData } from './history';

export type {
	RichAgentStat,
	RichOverviewStats,
	RichOverviewStatsOptions,
	RichTimelineBucket,
	SynopsisOptions,
	SynopsisResult,
	SynopsisStats,
	UnifiedHistoryEntry,
	UnifiedHistoryOptions,
	UnifiedHistoryStats,
};

/** Corpus with no foreign-host contribution - the all-local case. */
const NO_SHARED_HISTORY: SharedHistoryCollection = { entries: [], hosts: [], scopeCount: 0 };

const LOG_CONTEXT = '[DirectorNotes]';

/** Whether an entry's type passes the given filter. */
function entryPassesFilter(type: HistoryEntry['type'], filter: UnifiedHistoryFilter): boolean {
	if (filter == null) return true;
	if (Array.isArray(filter)) return filter.includes(type);
	return type === filter;
}

// Helper to create handler options with consistent context
const handlerOpts = (operation: string): Pick<CreateHandlerOptions, 'context' | 'operation'> => ({
	context: LOG_CONTEXT,
	operation,
});

/**
 * One agent's worth of history in the aggregated corpus.
 *
 * Local agents come from `userData/history/`; foreign agents are assembled from
 * the shared JSONL files another Maestro instance mirrored into the project
 * directory. Every Director's Notes surface reads this same shape so the list,
 * the graph, Rich Mode, and the click-to-offset lookup can never disagree about
 * which runs exist.
 */
interface CorpusAgent {
	/** Key reported as `sourceSessionId`. Host-namespaced for foreign agents. */
	sourceSessionId: string;
	/** Left Bar name for local agents; host-qualified label for foreign ones. */
	agentName?: string;
	entries: HistoryEntry[];
	/**
	 * Whether a full file could have been trimmed by per-agent retention.
	 * False for foreign agents: their entries are a merged read across hosts,
	 * so entry count says nothing about any one file hitting the cap.
	 */
	canBeTruncated: boolean;
}

/**
 * The user's per-agent entry cap (`maxLogBuffer`).
 *
 * Every Director's Notes read is bounded by this one number: it is what the
 * history file is trimmed to, so it is also how many Cue rows are worth
 * fetching for an agent and the count at which an agent reads as full. A
 * second, fixed cap here made an agent look truncated at 10,000 entries on a
 * machine configured to keep 25,000.
 */
function historyEntryLimit(): number {
	return resolveHistoryEntryLimit(getSettingsStore().get('maxLogBuffer'));
}

/**
 * How a corpus read picks up Cue runs, which no longer reach the JSONL files.
 *
 * Omitting `query` means "JSONL only" - the right call for the activity-graph
 * handler, which counts Cue from the database instead of materializing rows.
 */
interface CueCorpusOptions {
	/** Cue runs as history rows; see `getCueHistoryEntries()`. */
	query?: CueHistoryEntriesQuery;
	/** Inclusive lower bound on run time. Unbounded when omitted. */
	since?: number;
}

/**
 * Fold `cue_events` runs into the corpus, one agent at a time.
 *
 * Cue stopped writing to the agent's history file in CUE-HISTORY-02, so without
 * this every Director's Notes surface - the list, the CUE pill, the stats
 * header, Rich Mode - would report zero Cue activity on a fleet doing thousands
 * of runs a day.
 *
 * Two wrinkles the History panel's version also has to handle:
 *
 * - Runs recorded BEFORE the writes were removed are still in the JSONL file
 *   and stay there (past the Cue retention window they are the only record), so
 *   a DB row the file already carries is dropped rather than rendered twice.
 * - An agent whose only activity is Cue has no history file at all, so it is
 *   absent from `listSessionsWithHistory()` and has to be added here.
 */
function foldCueRunsIntoCorpus(
	corpus: CorpusAgent[],
	cue: CueCorpusOptions,
	only?: ReadonlySet<string>
): CorpusAgent[] {
	const scopes = cueScopeAgentsFromRecords(readSessionRecords()).filter(
		(scope) => !only || only.has(scope.id)
	);
	// An agent deleted from the Left Bar keeps its history file, so the corpus
	// can name agents the store no longer does. Keep their runs in scope.
	const known = new Set(scopes.map((scope) => scope.id));
	for (const agent of corpus) {
		if (known.has(agent.sourceSessionId)) continue;
		scopes.push({ id: agent.sourceSessionId, name: agent.agentName });
	}

	const limit = historyEntryLimit();
	const byId = new Map(corpus.map((agent) => [agent.sourceSessionId, agent]));
	for (const scope of scopes) {
		const rows = readCueEntries(cue.query, [scope], {
			since: cue.since,
			limit,
		});
		if (rows.length === 0) continue;

		const existing = byId.get(scope.id);
		if (existing) {
			existing.entries = mergeEntriesById(
				existing.entries,
				dropCueRowsAlreadyInJsonl(existing.entries, rows)
			);
			continue;
		}
		const agent: CorpusAgent = {
			sourceSessionId: scope.id,
			agentName: scope.name,
			entries: mergeEntriesById([], rows),
			// The row cap, not file retention, is what could have trimmed this
			// one - but the effect on the count is the same: it is a floor.
			canBeTruncated: rows.length >= limit,
		};
		byId.set(scope.id, agent);
		corpus.push(agent);
	}
	return corpus;
}

/**
 * Load every agent's history - local JSONL store, what a hosted agent's host
 * recorded since the move, Cue runs from `cue_events`, plus foreign-host shared
 * entries.
 *
 * `shared` is passed in rather than fetched here so callers that can prove
 * there is nothing shared (or that must not pay for an SSH round trip) can hand
 * over an empty collection.
 *
 * `only` narrows the corpus to those local agents before anything is read.
 * Foreign-host agents sit in no local group, so a narrowed corpus has none.
 */
async function loadUnifiedCorpus(
	historyManager: ReturnType<typeof getHistoryManager>,
	sessionNameMap: Map<string, string>,
	shared: SharedHistoryCollection,
	cue: CueCorpusOptions = {},
	only?: ReadonlySet<string>
): Promise<CorpusAgent[]> {
	const [liveIds, hostedAgents] = await Promise.all([
		listLiveSessionsWithHistory(historyManager),
		collectHostedHistory(readSessionRecords()),
	]);
	const sessionIds = only ? liveIds.filter((sid) => only.has(sid)) : liveIds;
	const hosted = only ? hostedAgents.filter(({ agentId }) => only.has(agentId)) : hostedAgents;
	// Parallel reads - independent files.
	const sessionEntries = await Promise.all(sessionIds.map((sid) => historyManager.getEntries(sid)));

	let corpus: CorpusAgent[] = sessionIds.map((sid, i) => ({
		sourceSessionId: sid,
		agentName: sessionNameMap.get(sid),
		entries: sessionEntries[i],
		canBeTruncated: true,
	}));

	// The host's copy wins over one kept here: it is the one Validate edits.
	for (const { agentId, agentName, entries } of hosted) {
		const local = corpus.find((agent) => agent.sourceSessionId === agentId);
		if (local) local.entries = mergeEntriesById(entries, local.entries);
		else corpus.push({ sourceSessionId: agentId, agentName, entries, canBeTruncated: true });
	}

	if (cue.query) corpus = foldCueRunsIntoCorpus(corpus, cue, only);
	if (only) return corpus;

	const foreignEntries = mergeEntriesById(
		shared.entries,
		hosted.flatMap((agent) => agent.shared)
	);
	if (foreignEntries.length === 0) return corpus;

	// A run we already hold locally can also appear in a peer's mirror; entry
	// ids are stable across hosts, so they settle it.
	const localIds = new Set<string>();
	for (const agent of corpus) {
		for (const entry of agent.entries) localIds.add(entry.id);
	}

	const foreignByAgent = new Map<string, CorpusAgent>();
	for (const entry of foreignEntries) {
		if (localIds.has(entry.id)) continue;
		const key = sharedEntryAgentKey(entry);
		let agent = foreignByAgent.get(key);
		if (!agent) {
			agent = {
				sourceSessionId: key,
				agentName: sharedEntryAgentName(entry),
				entries: [],
				canBeTruncated: false,
			};
			foreignByAgent.set(key, agent);
		}
		agent.entries.push(entry);
	}

	return [...corpus, ...foreignByAgent.values()];
}

/**
 * Count distinct agents and provider sessions across the corpus.
 * Cheap (no bucketing) but unavoidable on a bucket-cache hit, because the
 * cache schema only stores per-type counts.
 */
function countAgentsAndSessions(corpus: CorpusAgent[]): {
	agentCount: number;
	sessionCount: number;
} {
	let agentCount = 0;
	const providerSessionSet = new Set<string>();
	for (const agent of corpus) {
		if (agent.entries.length === 0) continue;
		agentCount++;
		for (const e of agent.entries) {
			if (e.agentSessionId) providerSessionSet.add(e.agentSessionId);
		}
	}
	return { agentCount, sessionCount: providerSessionSet.size };
}

/**
 * Every stored session record that is not dormant, loosely typed.
 *
 * Both the display-name map and the Cue scope read the same list: an agent's
 * name and its directory live here and nowhere else, and a `cue_events` row
 * knows neither. A dormant Pianola (flag off) is left out, so its runs never
 * reach the notes.
 */
function readSessionRecords(): Array<Record<string, unknown>> {
	const stored = getSessionsStore().get('sessions', []) as unknown as Array<
		Record<string, unknown>
	>;
	const encoreFeatures = getSettingsStore().get('encoreFeatures');
	return stored.filter(
		(s) => typeof s === 'object' && s !== null && !isAgentDormant(s, encoreFeatures)
	);
}

/** Ids of agents that are stored but dormant (a Pianola whose flag is off). */
function dormantAgentIds(): Set<string> {
	const stored = getSessionsStore().get('sessions', []) as unknown as Array<
		Record<string, unknown>
	>;
	const encoreFeatures = getSettingsStore().get('encoreFeatures');
	const ids = new Set<string>();
	for (const record of stored) {
		if (!record || !isAgentDormant(record, encoreFeatures)) continue;
		const id = sessionField(record, 'id');
		if (id) ids.add(id);
	}
	return ids;
}

/**
 * Every agent with a history file, minus dormant ones. A dormant agent's file
 * is kept on disk (turning the flag back on restores it) but contributes
 * nothing to Director's Notes while it sleeps.
 */
async function listLiveSessionsWithHistory(
	historyManager: ReturnType<typeof getHistoryManager>
): Promise<string[]> {
	const sessionIds = await historyManager.listSessionsWithHistory();
	const dormant = dormantAgentIds();
	return dormant.size === 0 ? sessionIds : sessionIds.filter((sid) => !dormant.has(sid));
}

/**
 * Build a map of Maestro session ID -> session name from the sessions store.
 * Used to resolve the display name shown in the left bar for each session.
 */
function buildSessionNameMap(): Map<string, string> {
	const map = new Map<string, string>();
	for (const record of readSessionRecords()) {
		const id = sessionField(record, 'id');
		const name = sessionField(record, 'name');
		if (id && name) map.set(id, name);
	}
	return map;
}

/**
 * Dependencies required for Director's Notes handler registration
 */
export interface DirectorNotesHandlerDependencies {
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	agentConfigsStore: Store<AgentConfigsData>;
	/**
	 * Returns the current main window (or null). Used to route synopsis
	 * progress events through safeSend so web-desktop bridge clients receive
	 * them alongside the desktop renderer.
	 */
	getMainWindow: () => BrowserWindow | null;
	/**
	 * Cue runs for one agent, already shaped as `HistoryEntry` - see
	 * `getCueHistoryEntries()` in `src/main/cue/stats/cue-stats-query.ts`.
	 *
	 * Injected rather than imported so this module keeps no static edge to the
	 * Cue SQLite layer (`better-sqlite3` is a native binding built for Electron's
	 * ABI). Omitted means Director's Notes reports zero Cue activity.
	 */
	getCueHistoryEntries?: CueHistoryEntriesQuery;
	/**
	 * Per-minute Cue run counts for the activity graph. Asked fleet-wide (no
	 * `sessionId`), because this graph aggregates every agent at once and one
	 * GROUP BY beats one query per agent.
	 */
	getCueHistoryBuckets?: CueHistoryBucketsQuery;
	/**
	 * Change-detector mixed into the activity-graph cache key. Without it the key
	 * covers only the JSONL files, which no longer move when a Cue run lands, and
	 * the CUE bars freeze at whatever was first computed.
	 */
	getCueHistoryFingerprint?: CueHistoryFingerprintQuery;
}

/**
 * Register all Director's Notes IPC handlers.
 *
 * These handlers provide:
 * - Unified history aggregation across all sessions
 * - AI synopsis generation via batch-mode agent
 */
export function registerDirectorNotesHandlers(deps: DirectorNotesHandlerDependencies): void {
	const { getProcessManager, getAgentDetector, agentConfigsStore, getMainWindow } = deps;
	const safeSend = createSafeSend(getMainWindow);
	const historyManager = getHistoryManager();

	/** Cue read options for a corpus load bounded by `cutoffTime` (0 = all time). */
	const cueSince = (cutoffTime: number): CueCorpusOptions => ({
		query: deps.getCueHistoryEntries,
		since: cutoffTime > 0 ? cutoffTime : undefined,
	});

	// Aggregate history from all sessions with pagination support
	ipcMain.handle(
		'director-notes:getUnifiedHistory',
		withIpcErrorLogging(
			handlerOpts('getUnifiedHistory'),
			async (
				options: UnifiedHistoryOptions
			): Promise<
				PaginatedResult<UnifiedHistoryEntry> & {
					stats: UnifiedHistoryStats;
					graphBuckets?: GraphBucket[];
				}
			> => {
				const { lookbackDays, filter, limit, offset, graphBucketCount, search, agentIds } = options;
				const matchesSearch = createHistorySearchMatcher(search);
				const now = Date.now();
				// lookbackDays <= 0 means "all time" - no cutoff
				const cutoffTime = lookbackDays > 0 ? now - lookbackDays * 24 * 60 * 60 * 1000 : 0;

				// Local history plus anything a peer Maestro mirrored into the
				// shared project files. Names come from the left bar for local
				// agents, host-qualified for foreign ones.
				const corpus = await loadUnifiedCorpus(
					historyManager,
					buildSessionNameMap(),
					agentIds ? NO_SHARED_HISTORY : await collectSharedHistoryEntries(),
					cueSince(cutoffTime),
					agentIds && new Set(agentIds)
				);

				// Collect all entries within time range (unfiltered by type for stats)
				const allEntries: UnifiedHistoryEntry[] = [];
				const agentsWithEntries = new Set<string>(); // track agents that have qualifying entries
				const uniqueAgentSessions = new Set<string>(); // track unique provider sessions
				let autoCount = 0;
				let userCount = 0;
				let cueCount = 0;
				let agentEntryCount = 0;

				// Pre-compute graph bucketing parameters if requested
				// For "all time" (cutoffTime=0), we do a two-pass: first find earliest, then bucket
				let graphBuckets: GraphBucket[] | undefined;
				let bucketStartTime = cutoffTime > 0 ? cutoffTime : 0;
				const bucketEndTime = now;
				const bucketCount = graphBucketCount || 0;
				let msPerBucket = 0;
				let earliestTimestamp = Infinity;

				if (bucketCount > 0 && cutoffTime > 0) {
					msPerBucket = (bucketEndTime - bucketStartTime) / bucketCount;
					graphBuckets = Array.from({ length: bucketCount }, () => ({
						auto: 0,
						user: 0,
						cue: 0,
						agent: 0,
					}));
				}

				for (const agent of corpus) {
					for (const entry of agent.entries) {
						if (cutoffTime > 0 && entry.timestamp < cutoffTime) continue;

						// Track stats from all entries (before type filter)
						agentsWithEntries.add(agent.sourceSessionId);
						if (entry.type === 'AUTO') autoCount++;
						else if (entry.type === 'USER') userCount++;
						else if (entry.type === 'CUE') cueCount++;
						else if (entry.type === 'AGENT') agentEntryCount++;
						if (entry.agentSessionId) uniqueAgentSessions.add(entry.agentSessionId);

						// Track earliest for "all time" bucketing
						if (bucketCount > 0 && cutoffTime === 0 && entry.timestamp < earliestTimestamp) {
							earliestTimestamp = entry.timestamp;
						}

						// Bucket for graph (fixed-window mode, not "all time")
						if (graphBuckets && msPerBucket > 0) {
							const idx = Math.min(
								bucketCount - 1,
								Math.floor((entry.timestamp - bucketStartTime) / msPerBucket)
							);
							if (idx >= 0 && idx < bucketCount) {
								if (entry.type === 'AUTO') graphBuckets[idx].auto++;
								else if (entry.type === 'USER') graphBuckets[idx].user++;
								else if (entry.type === 'CUE') graphBuckets[idx].cue++;
								else if (entry.type === 'AGENT') graphBuckets[idx].agent++;
							}
						}

						// Apply type filter for the result set
						if (!entryPassesFilter(entry.type, filter ?? null)) continue;

						const unified: UnifiedHistoryEntry = {
							...entry,
							sourceSessionId: agent.sourceSessionId,
							agentName: agent.agentName,
						};
						if (matchesSearch && !matchesSearch(unified)) continue;
						allEntries.push(unified);
					}
				}

				// For "all time" mode, do a second pass to bucket now that we know the earliest timestamp
				if (bucketCount > 0 && cutoffTime === 0) {
					if (earliestTimestamp === Infinity) earliestTimestamp = now - 24 * 60 * 60 * 1000;
					bucketStartTime = earliestTimestamp;
					msPerBucket = (bucketEndTime - bucketStartTime) / bucketCount;
					graphBuckets = Array.from({ length: bucketCount }, () => ({
						auto: 0,
						user: 0,
						cue: 0,
						agent: 0,
					}));

					if (msPerBucket > 0) {
						for (const entry of allEntries) {
							const idx = Math.min(
								bucketCount - 1,
								Math.floor((entry.timestamp - bucketStartTime) / msPerBucket)
							);
							if (idx >= 0 && idx < bucketCount) {
								if (entry.type === 'AUTO') graphBuckets[idx].auto++;
								else if (entry.type === 'USER') graphBuckets[idx].user++;
								else if (entry.type === 'CUE') graphBuckets[idx].cue++;
								else if (entry.type === 'AGENT') graphBuckets[idx].agent++;
							}
						}
					}
				}

				// Sort by timestamp (newest first)
				allEntries.sort((a, b) => b.timestamp - a.timestamp);

				// Apply pagination
				const result = paginateEntries(allEntries, { limit, offset });

				// Build stats from unfiltered data
				const stats: UnifiedHistoryStats = {
					agentCount: agentsWithEntries.size,
					sessionCount: uniqueAgentSessions.size,
					autoCount,
					userCount,
					cueCount,
					agentEntryCount,
					totalCount: autoCount + userCount + cueCount + agentEntryCount,
				};

				logger.debug(
					`Unified history: ${result.entries.length}/${result.total} entries from ${corpus.length} sessions (offset=${result.offset}, hasMore=${result.hasMore})`,
					LOG_CONTEXT
				);

				return { ...result, stats, graphBuckets };
			}
		)
	);

	// Graph data aggregated across every session with history. Cached on
	// disk keyed by (bucketCount, lookbackHours, composite mtime+size of
	// all source files). Each lookback window the user picks gets its own
	// cached aggregate; any source-file change invalidates them all.
	ipcMain.handle(
		'director-notes:getGraphData',
		withIpcErrorLogging(
			handlerOpts('getGraphData'),
			async (
				bucketCount: number,
				lookbackHours: number | null,
				agentIds?: string[]
			): Promise<HistoryGraphData & { stats: UnifiedHistoryStats }> => {
				const safeBucketCount = Math.max(1, bucketCount | 0);
				const lookbackMs =
					lookbackHours !== null && lookbackHours > 0 ? lookbackHours * 60 * 60 * 1000 : null;
				// One `now` for the whole call, so the window the Cue query is asked
				// for is exactly the window the aggregate buckets.
				const now = Date.now();
				const cueSinceMs = lookbackMs !== null ? now - lookbackMs : undefined;
				const sessionIds = await listLiveSessionsWithHistory(historyManager);
				const filePathsRaw = await Promise.all(
					sessionIds.map((sid) => historyManager.getHistoryFilePath(sid))
				);
				const filePaths = filePathsRaw.filter((p): p is string => Boolean(p));

				const cache = getHistoryBucketCache();
				const lookbackKey = lookbackHours === null ? 'all' : String(lookbackHours);
				const cacheKey = `unified:bc=${safeBucketCount}:lb=${lookbackKey}`;
				// The JSONL half of the key stopped moving for Cue when those writes
				// were removed, so the database contributes its own change-detector or
				// the CUE bars freeze at whatever was first computed.
				const fp = `${multiFileFingerprint(filePaths)}|cue=${readCueGraphFingerprint(
					deps.getCueHistoryFingerprint
				)}`;

				// The fingerprint covers LOCAL history files only, so a cached
				// aggregate cannot see foreign-host entries. Skip the cache
				// whenever shared history could contribute - the probe is a
				// directory listing, not a network call, so an all-local setup
				// still takes the cached path. Mirrors `history:getGraphData`.
				// A hosted agent's turns are on its host, which the fingerprint
				// cannot see either.
				const mayHaveSharedHistory = hasSharedHistorySources();
				// A group selection is not cached either: the key would have to name
				// every agent in it, and each combination would leave its own file.
				const cacheable =
					!agentIds && !mayHaveSharedHistory && !hasHostedAgents(readSessionRecords());

				// Stats need session/agent counts that aren't part of the bucket
				// aggregate. Compute them once per cache miss; on hit, derive
				// what we can from the cached aggregate and re-walk only when
				// stats are stale (rare - they invalidate with the buckets).
				const hit = cacheable ? await cache.get(cacheKey, fp) : null;
				if (hit) {
					// agent/session counts aren't in the cache schema - re-walk
					// once. Cheap relative to bucketing.
					const { agentCount, sessionCount } = countAgentsAndSessions(
						await loadUnifiedCorpus(historyManager, buildSessionNameMap(), NO_SHARED_HISTORY)
					);
					return {
						buckets: hit.buckets,
						bucketCount: hit.bucketCount,
						earliestTimestamp: hit.earliestTimestamp,
						latestTimestamp: hit.latestTimestamp,
						totalCount: hit.totalCount,
						autoCount: hit.autoCount,
						userCount: hit.userCount,
						cueCount: hit.cueCount,
						agentCount: hit.agentCount,
						relayCount: hit.relayCount,
						hostCounts: hit.hostCounts,
						cached: true,
						stats: {
							agentCount,
							sessionCount,
							autoCount: hit.autoCount,
							userCount: hit.userCount,
							cueCount: hit.cueCount,
							agentEntryCount: hit.agentCount,
							totalCount: hit.autoCount + hit.userCount + hit.cueCount + hit.agentCount,
						},
					};
				}

				const corpus = await loadUnifiedCorpus(
					historyManager,
					buildSessionNameMap(),
					mayHaveSharedHistory && !agentIds
						? await collectSharedHistoryEntries()
						: NO_SHARED_HISTORY,
					{},
					agentIds && new Set(agentIds)
				);
				const allEntries = corpus.flatMap((agent) => agent.entries);
				const { agentCount, sessionCount } = countAgentsAndSessions(corpus);

				// Counts, not rows: this graph spans every agent, and an all-time read
				// would otherwise drag every run's stored output through memory just to
				// increment a bar. The corpus above is deliberately loaded WITHOUT Cue
				// rows for the same reason - which does mean `agentCount` misses an
				// agent whose only activity is Cue, unlike `getUnifiedHistory`'s stats.
				const agg = buildBucketAggregate(allEntries, safeBucketCount, {
					lookbackMs,
					endTime: now,
					cueCounts: agentIds
						? agentIds.flatMap((sessionId) =>
								readCueGraphBuckets(deps.getCueHistoryBuckets, { sessionId, since: cueSinceMs })
							)
						: readCueGraphBuckets(deps.getCueHistoryBuckets, { since: cueSinceMs }),
				});
				// Fire-and-forget the disk write - the renderer doesn't need to
				// wait for it; the in-memory cache layer was already updated.
				// Skipped when shared or hosted history is in play: the fingerprint
				// would claim local files alone produced this aggregate, poisoning
				// the cache for the next all-local read.
				if (cacheable) {
					void cache.set({
						version: HISTORY_BUCKET_CACHE_VERSION,
						cacheKey,
						sourceFingerprint: fp,
						bucketCount: safeBucketCount,
						buckets: agg.buckets,
						earliestTimestamp: agg.earliestTimestamp,
						latestTimestamp: agg.latestTimestamp,
						totalCount: agg.totalCount,
						autoCount: agg.autoCount,
						userCount: agg.userCount,
						cueCount: agg.cueCount,
						agentCount: agg.agentCount,
						relayCount: agg.relayCount,
						hostCounts: agg.hostCounts,
						computedAt: Date.now(),
					});
				}

				return {
					buckets: agg.buckets,
					bucketCount: safeBucketCount,
					earliestTimestamp: agg.earliestTimestamp,
					latestTimestamp: agg.latestTimestamp,
					totalCount: agg.totalCount,
					autoCount: agg.autoCount,
					userCount: agg.userCount,
					cueCount: agg.cueCount,
					agentCount: agg.agentCount,
					relayCount: agg.relayCount,
					hostCounts: agg.hostCounts,
					cached: false,
					stats: {
						agentCount,
						sessionCount,
						autoCount: agg.autoCount,
						userCount: agg.userCount,
						cueCount: agg.cueCount,
						agentEntryCount: agg.agentCount,
						totalCount: agg.autoCount + agg.userCount + agg.cueCount + agg.agentCount,
					},
				};
			}
		)
	);

	// Find the offset (in newest-first sorted order) of the first unified
	// entry whose timestamp is <= the given timestamp. Used by the activity
	// graph's click handler to jump the paginated list to a bucket the user
	// hasn't scrolled into yet.
	ipcMain.handle(
		'director-notes:getOffsetForTimestamp',
		withIpcErrorLogging(
			handlerOpts('getOffsetForTimestamp'),
			async (timestamp: number, options?: OffsetForTimestampOptions): Promise<number> => {
				const lookback = options?.lookbackDays ?? 0;
				const filter = options?.filter ?? null;
				const agentIds = options?.agentIds;
				const cutoff = lookback > 0 ? Date.now() - lookback * 24 * 60 * 60 * 1000 : 0;

				// Must aggregate exactly what `getUnifiedHistory` does, shared
				// entries included - this offset indexes into that list, so a
				// narrower corpus here scrolls the user to the wrong row.
				const corpus = await loadUnifiedCorpus(
					historyManager,
					buildSessionNameMap(),
					agentIds ? NO_SHARED_HISTORY : await collectSharedHistoryEntries(),
					cueSince(cutoff),
					agentIds && new Set(agentIds)
				);

				const all: HistoryEntry[] = [];
				for (const agent of corpus) {
					for (const e of agent.entries) {
						if (cutoff > 0 && e.timestamp < cutoff) continue;
						if (!entryPassesFilter(e.type, filter)) continue;
						all.push(e);
					}
				}
				all.sort((a, b) => b.timestamp - a.timestamp);

				let offset = 0;
				for (const entry of all) {
					if (entry.timestamp <= timestamp) return offset;
					offset++;
				}
				return Math.max(0, all.length - 1);
			}
		)
	);

	// Deterministic Rich Mode stats: every number the Rich widgets render is
	// computed here over the raw history entries, never inferred by the AI
	// synopsis. Mirrors getUnifiedHistory's lookback cutoff and reuses
	// buildBucketAggregate for the timeline so there is a single bucketer.
	ipcMain.handle(
		'director-notes:getRichOverviewStats',
		withIpcErrorLogging(
			handlerOpts('getRichOverviewStats'),
			async (options: RichOverviewStatsOptions): Promise<RichOverviewStats> => {
				const { lookbackDays } = options;
				const bucketCount = Math.max(1, (options.bucketCount ?? 24) | 0);
				const now = Date.now();
				// lookbackDays <= 0 means "all time" - no cutoff (matches getUnifiedHistory).
				const cutoffTime = lookbackDays > 0 ? now - lookbackDays * 24 * 60 * 60 * 1000 : 0;
				const lookbackMs = lookbackDays > 0 ? lookbackDays * 24 * 60 * 60 * 1000 : null;

				const corpus = await loadUnifiedCorpus(
					historyManager,
					buildSessionNameMap(),
					await collectSharedHistoryEntries(),
					cueSince(cutoffTime)
				);

				const windowEntries: HistoryEntry[] = [];
				const agentSet = new Set<string>();
				const providerSessionSet = new Set<string>();
				let autoCount = 0;
				let userCount = 0;
				let cueCount = 0;
				let agentEntryCount = 0;
				let successCount = 0;
				let failureCount = 0;
				let totalElapsedMs = 0;
				let elapsedSampleCount = 0;
				const perAgentMap = new Map<string, RichAgentStat>();
				const entryLimit = historyEntryLimit();

				for (const agent of corpus) {
					const sid = agent.sourceSessionId;
					const entries = agent.entries;
					for (const entry of entries) {
						if (cutoffTime > 0 && entry.timestamp < cutoffTime) continue;

						windowEntries.push(entry);
						agentSet.add(sid);
						if (entry.agentSessionId) providerSessionSet.add(entry.agentSessionId);

						if (entry.type === 'AUTO') autoCount++;
						else if (entry.type === 'USER') userCount++;
						else if (entry.type === 'CUE') cueCount++;
						else if (entry.type === 'AGENT') agentEntryCount++;

						// Only explicit booleans count; a missing success is neither.
						if (entry.success === true) successCount++;
						else if (entry.success === false) failureCount++;

						if (typeof entry.elapsedTimeMs === 'number') {
							totalElapsedMs += entry.elapsedTimeMs;
							elapsedSampleCount++;
						}

						let agentStat = perAgentMap.get(sid);
						if (!agentStat) {
							agentStat = {
								sessionId: sid,
								agentName: agent.agentName ?? sid,
								entryCount: 0,
								successCount: 0,
								failureCount: 0,
								truncated: false,
							};
							perAgentMap.set(sid, agentStat);
						}
						agentStat.entryCount++;
						if (entry.success === true) agentStat.successCount++;
						else if (entry.success === false) agentStat.failureCount++;
					}

					// Retention already evicted this agent's older runs if the file is
					// full AND its oldest survivor is still inside the window - nothing
					// was dropped by the cutoff, so the cap is what bounded the count.
					// A file at the cap whose tail predates the window is fine: the
					// window did the trimming and the number is exact.
					const agentStat = agent.canBeTruncated ? perAgentMap.get(sid) : undefined;
					if (agentStat && entries.length >= entryLimit) {
						const oldest = entries.reduce(
							(min, e) => Math.min(min, e.timestamp),
							Number.POSITIVE_INFINITY
						);
						if (oldest >= cutoffTime) agentStat.truncated = true;
					}
				}

				// Reuse the shared bucketer for the timeline; derive each bucket's
				// startTime from the aggregate window endpoints. With lookbackMs set,
				// the window is [now - lookbackMs, now]; for "all time" it spans the
				// entries' [earliest, latest].
				const agg = buildBucketAggregate(windowEntries, bucketCount, {
					lookbackMs,
					endTime: now,
				});
				const bucketSpan = (agg.latestTimestamp - agg.earliestTimestamp) / bucketCount;
				const timelineBuckets: RichTimelineBucket[] = agg.buckets.map((b, i) => ({
					startTime: Math.round(agg.earliestTimestamp + i * bucketSpan),
					auto: b.auto,
					user: b.user,
					cue: b.cue,
					agent: b.agent,
				}));

				const perAgent = Array.from(perAgentMap.values()).sort(
					(a, b) => b.entryCount - a.entryCount
				);

				const outcomeTotal = successCount + failureCount;
				const successRate = outcomeTotal > 0 ? successCount / outcomeTotal : 0;
				const avgElapsedMs = elapsedSampleCount > 0 ? totalElapsedMs / elapsedSampleCount : 0;

				logger.debug(
					`Rich overview stats: ${windowEntries.length} entries across ${agentSet.size} agents (lookback=${lookbackDays}d)`,
					LOG_CONTEXT
				);

				return {
					totalEntries: windowEntries.length,
					agentCount: agentSet.size,
					sessionCount: providerSessionSet.size,
					autoCount,
					userCount,
					cueCount,
					agentEntryCount,
					successCount,
					failureCount,
					successRate,
					totalElapsedMs,
					avgElapsedMs,
					timelineBuckets,
					perAgent,
					lookbackDays,
					generatedAt: now,
				};
			}
		)
	);

	// Generate AI synopsis via batch-mode agent
	const generateSynopsis = withIpcErrorLogging(
		handlerOpts('generateSynopsis'),
		async (options: SynopsisOptions, remoteCaller: boolean): Promise<SynopsisResult> => {
			// Spawns a batch agent, so it is refused outright while Director's
			// Notes is off (the CLI's WS path checks the same flag).
			requireEncoreFeature(getSettingsStore(), 'directorNotes', 'DirectorNotesDisabled');
			logger.info(
				`Synopsis generation requested for ${options.lookbackDays} days via ${options.provider}`,
				LOG_CONTEXT
			);

			const processManager = requireDependency(getProcessManager, 'Process manager');
			const agentDetector = requireDependency(getAgentDetector, 'Agent detector');

			return generateDirectorNotesSynopsis({
				lookbackDays: options.lookbackDays,
				provider: options.provider,
				customPath: options.customPath,
				customArgs: options.customArgs,
				customEnvVars: options.customEnvVars,
				processManager,
				agentDetector,
				agentConfigsStore,
				historyManager,
				sessionNameMap: buildSessionNameMap(),
				excludeSessionIds: dormantAgentIds(),
				idealEndState: readConfiguredIdealEndState(getSettingsStore()),
				computerHistoryDigests: await readSynopsisDigests({
					settingsStore: getSettingsStore(),
					lookbackDays: options.lookbackDays,
					remoteCaller,
				}),
				onProgress: (update) => {
					safeSend('director-notes:synopsisProgress', update);
				},
				parseNarrative: true,
				emptyResponseError:
					'Agent returned an empty response. Try again or use a different provider.',
				log: true,
			});
		}
	);
	// The event says who asked, which the logging wrapper strips.
	ipcMain.handle('director-notes:generateSynopsis', (event, options: SynopsisOptions) =>
		generateSynopsis(event, options, isRemoteBridgeInvokeEvent(event))
	);
}
