/**
 * Preload API for Director's Notes operations
 *
 * Provides the window.maestro.directorNotes namespace for:
 * - Unified history aggregation across all sessions
 * - AI synopsis generation
 */

import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type { HistoryEntry } from '../../shared/types';
import type {
	OffsetForTimestampOptions,
	PaginatedUnifiedHistoryResult,
	RichAgentStat,
	RichOverviewStats,
	RichOverviewStatsOptions,
	RichTimelineBucket,
	SynopsisOptions,
	SynopsisProgressUpdate,
	SynopsisResult,
	SynopsisStats,
	UnifiedGraphData,
	UnifiedHistoryEntry,
	UnifiedHistoryOptions,
	UnifiedHistoryStats,
} from '../../shared/directorNotesTypes';

export type {
	OffsetForTimestampOptions,
	PaginatedUnifiedHistoryResult,
	RichAgentStat,
	RichOverviewStats,
	RichOverviewStatsOptions,
	RichTimelineBucket,
	SynopsisOptions,
	SynopsisProgressUpdate,
	SynopsisResult,
	SynopsisStats,
	UnifiedGraphData,
	UnifiedHistoryEntry,
	UnifiedHistoryOptions,
	UnifiedHistoryStats,
};

const invoke = bindInvoke('director-notes');

/**
 * Creates the Director's Notes API object for preload exposure
 */
export function createDirectorNotesApi() {
	return {
		// Get unified history across all sessions with pagination
		getUnifiedHistory: invoke<[options: UnifiedHistoryOptions], PaginatedUnifiedHistoryResult>(
			'getUnifiedHistory'
		),

		// Cached graph buckets aggregated across every session. The
		// lookback parameter controls the window - `null` for "all time",
		// or hours back from "now". Each (bucketCount, lookback) pair gets
		// its own cached aggregate keyed by composite source fingerprint.
		// `agentIds` narrows the graph to those agents (uncached).
		getGraphData: invoke<
			[bucketCount: number, lookbackHours: number | null, agentIds?: string[]],
			UnifiedGraphData
		>('getGraphData'),

		// Deterministic Rich Mode stats computed in the main process over history
		// entries: success/failure ratios, per-agent activity, timeline buckets,
		// time-spent. The single source of quantitative truth for Rich Mode.
		getRichOverviewStats: invoke<[options: RichOverviewStatsOptions], RichOverviewStats>(
			'getRichOverviewStats'
		),

		// Resolve the offset (newest-first sorted across all sessions) of
		// the first entry whose timestamp is <= the given timestamp. Powers
		// the activity graph's click-to-jump behavior in the unified view.
		getOffsetForTimestamp: invoke<[timestamp: number, options?: OffsetForTimestampOptions], number>(
			'getOffsetForTimestamp'
		),

		// Generate AI synopsis
		generateSynopsis: invoke<[options: SynopsisOptions], SynopsisResult>('generateSynopsis'),

		/**
		 * Subscribe to synopsis generation progress updates.
		 * Returns a cleanup function to unsubscribe.
		 */
		onSynopsisProgress: (callback: (update: SynopsisProgressUpdate) => void): (() => void) =>
			subscribeIpc('director-notes:synopsisProgress', callback),

		/**
		 * Subscribe to new history entries as they are added in real-time.
		 * Returns a cleanup function to unsubscribe.
		 */
		onHistoryEntryAdded: (
			callback: (entry: HistoryEntry, sourceSessionId: string) => void
		): (() => void) => subscribeIpc('history:entryAdded', callback),
	};
}

export type DirectorNotesApi = ReturnType<typeof createDirectorNotesApi>;
