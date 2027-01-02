/**
 * Shared IPC and domain type contracts for Director's Notes.
 *
 * Used across main IPC handlers, preload bridge, web server callbacks, and
 * renderer components so every boundary names the exact same shapes.
 */

import type { HistoryEntry, HistoryEntryType, ToolType } from './types';
import type { GraphBucket, PaginatedResult } from './history';
import type { DirectorNotesNarrative } from './directorNotesNarrative';
import type { SynopsisProviderChoice } from './directorNotesProvider';

/**
 * Filter accepted by the unified-history IPCs: a single type, an array of
 * types to include, or null/undefined for "all types". An empty array means
 * "no types selected" and therefore matches nothing.
 */
export type UnifiedHistoryFilter = HistoryEntryType | HistoryEntryType[] | null;

/** Options for fetching unified history across all sessions. */
export interface UnifiedHistoryOptions {
	lookbackDays: number;
	filter?: UnifiedHistoryFilter;
	/** Number of entries to return per page (default: 100) */
	limit?: number;
	/** Number of entries to skip for pagination (default: 0) */
	offset?: number;
	/** Number of buckets for the activity graph (passed from frontend lookback config) */
	graphBucketCount?: number;
	/**
	 * Text search, applied BEFORE pagination so it covers the whole lookback
	 * window. Blank or omitted means no search. `stats` stay unsearched (window totals).
	 */
	search?: string;
	/**
	 * Only these agents' history (the Left Bar group filter, resolved by
	 * `agentIdsInGroups`). Unlike `search` this narrows `stats` too. Omitted
	 * means every agent; an empty array matches nothing.
	 */
	agentIds?: string[];
}

/** A history entry augmented with source session info. */
export interface UnifiedHistoryEntry extends HistoryEntry {
	/** The Maestro session name for display */
	agentName?: string;
	/** Which session this entry came from */
	sourceSessionId: string;
}

/** Aggregate stats returned alongside unified history (computed from the full unfiltered set). */
export interface UnifiedHistoryStats {
	/** Distinct Maestro agents with history */
	agentCount: number;
	/** Distinct provider sessions across all agents */
	sessionCount: number;
	/** Total AUTO entries */
	autoCount: number;
	/** Total USER entries */
	userCount: number;
	/** Total CUE entries */
	cueCount: number;
	/**
	 * Total AGENT entries (messages proxied in from another agent). Named
	 * `agentEntryCount`, not `agentCount`, because `agentCount` above already
	 * means "distinct Maestro agents" on this interface.
	 */
	agentEntryCount: number;
	/** Total entries (sum of the four type counts) */
	totalCount: number;
}

/** Paginated unified history response with aggregate stats and optional graph buckets. */
export interface PaginatedUnifiedHistoryResult extends PaginatedResult<UnifiedHistoryEntry> {
	stats: UnifiedHistoryStats;
	graphBuckets?: GraphBucket[];
}

/** All-time or windowed activity graph data aggregated across every session. */
export interface UnifiedGraphData {
	buckets: GraphBucket[];
	bucketCount: number;
	earliestTimestamp: number;
	latestTimestamp: number;
	totalCount: number;
	autoCount: number;
	userCount: number;
	cueCount: number;
	agentCount: number;
	relayCount: number;
	hostCounts?: Record<string, number>;
	cached: boolean;
	stats: UnifiedHistoryStats;
}

/** Options for resolving the newest-first offset of a timestamp. */
export interface OffsetForTimestampOptions {
	lookbackDays?: number;
	filter?: UnifiedHistoryFilter;
	/** Must match the list's own `agentIds`, or the offset points at another row. */
	agentIds?: string[];
}

/** Options for the deterministic Rich Overview stats IPC. */
export interface RichOverviewStatsOptions {
	/** Lookback window in days; <= 0 means "all time" (mirrors getUnifiedHistory). */
	lookbackDays: number;
	/** Number of timeline buckets to compute (default 24). */
	bucketCount?: number;
}

/** One activity time-slice in the Rich Overview timeline, with its start time. */
export interface RichTimelineBucket {
	startTime: number;
	auto: number;
	user: number;
	cue: number;
	agent: number;
}

/** Per-agent activity rollup for the Rich Overview, sorted by entryCount desc. */
export interface RichAgentStat {
	sessionId: string;
	agentName: string;
	entryCount: number;
	successCount: number;
	failureCount: number;
	/**
	 * True when retention capped this count rather than the lookback window, so
	 * the real total is larger and unknown. Optional on the wire: a cached
	 * payload from before this field existed simply reads as "not truncated".
	 */
	truncated?: boolean;
}

/**
 * Fully deterministic stats for Director's Notes Rich Mode. Every field is
 * computed in the main process from history entries so the Rich widgets never
 * depend on the AI synopsis for a number.
 */
export interface RichOverviewStats {
	totalEntries: number;
	/** Distinct Maestro agents with entries in the window */
	agentCount: number;
	/** Distinct provider sessions across all agents */
	sessionCount: number;
	autoCount: number;
	userCount: number;
	cueCount: number;
	/** Total AGENT entries; `agentCount` above already means "distinct agents". */
	agentEntryCount: number;
	/** Entries with success === true */
	successCount: number;
	/** Entries with success === false (missing success is neither) */
	failureCount: number;
	/** successCount / (successCount + failureCount); 0 when no outcomes */
	successRate: number;
	/** Summed entry elapsedTimeMs across the window */
	totalElapsedMs: number;
	/** totalElapsedMs / entries-with-timing; 0 when none */
	avgElapsedMs: number;
	timelineBuckets: RichTimelineBucket[];
	perAgent: RichAgentStat[];
	lookbackDays: number;
	/** Unix ms timestamp of computation */
	generatedAt: number;
}

/** Options for AI synopsis generation. */
export interface SynopsisOptions {
	lookbackDays: number;
	/**
	 * The agent to spawn, `'auto'` to use the first installed supported
	 * provider (see `resolveSynopsisProvider`), or `'local-model'` for the model
	 * assigned to the `directors-notes` Local Models task.
	 */
	provider: SynopsisProviderChoice;
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
}

/** Stats about an AI synopsis generation run. */
export interface SynopsisStats {
	/** Maestro agents with history in the lookback window */
	agentCount: number;
	/** Total history entries in the lookback window */
	entryCount: number;
	/** Computer History digests handed to the synopsis; absent when it read none */
	digestCount?: number;
	/** Time taken for AI generation */
	durationMs: number;
}

/** Streaming progress payload for synopsis generation. */
export interface SynopsisProgressUpdate {
	chunkCount: number;
	bytesReceived: number;
	elapsedMs: number;
}

/** Result of AI synopsis generation. */
export interface SynopsisResult {
	success: boolean;
	synopsis: string;
	/** Unix ms timestamp of when the synopsis was generated */
	generatedAt?: number;
	stats?: SynopsisStats;
	error?: string;
	/**
	 * Parsed structured narrative. Present on a clean parse AND on a successful
	 * salvage (see `narrativeRecovery`).
	 */
	narrative?: DirectorNotesNarrative;
	/** Set when JSON-shaped output yielded no usable narrative. */
	narrativeError?: string;
	/** Set when `narrative` was salvaged; explains what was recovered. */
	narrativeRecovery?: string;
	/** The provider that actually ran (the resolved one under auto-selection). */
	provider?: ToolType;
	/**
	 * Who wrote it, as a person calls it: the provider's display name, or a
	 * local model's name on its server (`localModelAssignmentSourceLabel`).
	 */
	writtenBy?: string;
}
