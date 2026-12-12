/**
 * Preload API for Director's Notes operations
 *
 * Provides the window.maestro.directorNotes namespace for:
 * - Unified history aggregation across all sessions
 * - AI synopsis generation
 */

import { ipcRenderer } from 'electron';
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

/**
 * Creates the Director's Notes API object for preload exposure
 */
export function createDirectorNotesApi() {
	return {
		// Get unified history across all sessions with pagination
		getUnifiedHistory: (options: UnifiedHistoryOptions): Promise<PaginatedUnifiedHistoryResult> =>
			ipcRenderer.invoke('director-notes:getUnifiedHistory', options),

		// Cached graph buckets aggregated across every session. The
		// lookback parameter controls the window - `null` for "all time",
		// or hours back from "now". Each (bucketCount, lookback) pair gets
		// its own cached aggregate keyed by composite source fingerprint.
		getGraphData: (bucketCount: number, lookbackHours: number | null): Promise<UnifiedGraphData> =>
			ipcRenderer.invoke('director-notes:getGraphData', bucketCount, lookbackHours),

		// Deterministic Rich Mode stats computed in the main process over history
		// entries: success/failure ratios, per-agent activity, timeline buckets,
		// time-spent. The single source of quantitative truth for Rich Mode.
		getRichOverviewStats: (options: RichOverviewStatsOptions): Promise<RichOverviewStats> =>
			ipcRenderer.invoke('director-notes:getRichOverviewStats', options),

		// Resolve the offset (newest-first sorted across all sessions) of
		// the first entry whose timestamp is <= the given timestamp. Powers
		// the activity graph's click-to-jump behavior in the unified view.
		getOffsetForTimestamp: (
			timestamp: number,
			options?: OffsetForTimestampOptions
		): Promise<number> =>
			ipcRenderer.invoke('director-notes:getOffsetForTimestamp', timestamp, options),

		// Generate AI synopsis
		generateSynopsis: (options: SynopsisOptions): Promise<SynopsisResult> =>
			ipcRenderer.invoke('director-notes:generateSynopsis', options),

		/**
		 * Subscribe to synopsis generation progress updates.
		 * Returns a cleanup function to unsubscribe.
		 */
		onSynopsisProgress: (callback: (update: SynopsisProgressUpdate) => void): (() => void) => {
			const handler = (_event: unknown, update: SynopsisProgressUpdate) => {
				callback(update);
			};
			ipcRenderer.on('director-notes:synopsisProgress', handler);
			return () => {
				ipcRenderer.removeListener('director-notes:synopsisProgress', handler);
			};
		},

		/**
		 * Subscribe to new history entries as they are added in real-time.
		 * Returns a cleanup function to unsubscribe.
		 */
		onHistoryEntryAdded: (
			callback: (entry: HistoryEntry, sourceSessionId: string) => void
		): (() => void) => {
			const handler = (_event: unknown, entry: HistoryEntry, sessionId: string) => {
				callback(entry, sessionId);
			};
			ipcRenderer.on('history:entryAdded', handler);
			return () => {
				ipcRenderer.removeListener('history:entryAdded', handler);
			};
		},
	};
}

export type DirectorNotesApi = ReturnType<typeof createDirectorNotesApi>;
