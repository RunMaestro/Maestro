/**
 * useHistoryFeedView - Shared virtualization, keyboard navigation, scroll
 * pagination + activity-graph viewport tracking, graph bar click-to-jump,
 * Cue Encore filter sync, and coalesced rAF graph refresh for both
 * `HistoryPanel` and `DirectorNotes/UnifiedHistoryTab`.
 */

import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { HistoryEntry, HistoryEntryType } from '../../types';
import { useThrottledCallback } from '../../hooks/utils/useThrottle';
import { useListNavigation } from '../../hooks/keyboard/useListNavigation';
import { logger } from '../../utils/logger';
import {
	ESTIMATED_ROW_HEIGHT,
	LOOKBACK_OPTIONS,
	estimateHistoryRowHeight,
} from './historyConstants';

/** Page size shared by both history feeds. */
export const HISTORY_FEED_PAGE_SIZE = 100;

/** Distance from bottom (px) at which to trigger loading the next page. */
export const HISTORY_SCROLL_LOAD_THRESHOLD = 500;

/**
 * Resolve the activity-graph bucket count for a given lookback selection. Each
 * lookback option carries its own preferred resolution (24 for short windows,
 * 28 for "1 week", 30 for "1 month", etc.); unknown windows fall back to 24.
 */
export function bucketCountForLookback(hours: number | null): number {
	const config = LOOKBACK_OPTIONS.find((o) => o.hours === hours);
	return config?.bucketCount ?? 24;
}

export interface UseHistoryFeedViewOptions<T extends HistoryEntry> {
	/** Filtered entries currently rendered in the virtualized list. */
	entries: T[];
	/** Scroll container element ref. */
	listRef: React.RefObject<HTMLDivElement | null>;
	/** Whether the initial page is loading (suppresses pagination on scroll). */
	isLoading: boolean;
	/** Load the next older page when scrolling near the bottom. */
	loadMoreOlder: () => Promise<void> | void;
	/** Jump the pagination window to a server-computed offset. */
	jumpToOffset: (offset: number) => Promise<void>;
	/** Resolve the server offset for a timestamp when clicking an unloaded graph bucket. */
	getOffsetForTimestamp: (timestampMs: number) => Promise<number>;
	/** Called when the user selects an entry via Enter. */
	onSelectEntry: (entry: T) => void;
	/** Optional Cmd/Ctrl+Enter alternate action (e.g. jump to agent session). */
	onSelectAlternate?: (entry: T) => void;
	/** Optional callback invoked with `scrollTop` on each throttled scroll tick. */
	onScrollTopChange?: (scrollTop: number) => void;
	/** Current Maestro Cue Encore feature flag; synced into `activeFilters` via `setActiveFilters`. */
	maestroCueEnabled: boolean;
	/** Setter for the active entry-type filter set. */
	setActiveFilters: React.Dispatch<React.SetStateAction<Set<HistoryEntryType>>>;
	/** Async graph data fetcher invoked by `scheduleGraphRefresh`. */
	refreshGraphData: () => Promise<void> | void;
	/**
	 * Optional height a row adds beyond its own estimate (e.g. a semantic match
	 * line drawn inside its card). Must be an upper bound, like the estimate itself.
	 */
	extraRowHeight?: (entry: T) => number;
	/**
	 * Stop paging older entries on scroll. Set while the list shows a short,
	 * self-contained set (semantic hits), where every scroll reads as "near
	 * the bottom" and would page through history nobody is looking at.
	 */
	pauseOlderPageLoads?: boolean;
}

export function useHistoryFeedView<T extends HistoryEntry>({
	entries,
	listRef,
	isLoading,
	loadMoreOlder,
	jumpToOffset,
	getOffsetForTimestamp,
	onSelectEntry,
	onSelectAlternate,
	onScrollTopChange,
	maestroCueEnabled,
	setActiveFilters,
	refreshGraphData,
	extraRowHeight,
	pauseOlderPageLoads = false,
}: UseHistoryFeedViewOptions<T>) {
	const [graphViewportRange, setGraphViewportRange] = useState<
		{ start: number; end: number } | undefined
	>(undefined);
	const graphRefreshScheduledRef = useRef(false);
	const refreshGraphDataRef = useRef(refreshGraphData);
	refreshGraphDataRef.current = refreshGraphData;

	// Sync activeFilters when the Cue Encore feature is toggled. Only a
	// genuine off->on transition auto-enables the CUE filter so a persisted
	// "CUE deselected" choice is never clobbered on mount.
	const prevCueEnabledRef = useRef(maestroCueEnabled);
	useEffect(() => {
		const wasEnabled = prevCueEnabledRef.current;
		prevCueEnabledRef.current = maestroCueEnabled;
		setActiveFilters((prev) => {
			if (!maestroCueEnabled && prev.has('CUE')) {
				const next = new Set(prev);
				next.delete('CUE');
				return next;
			}
			if (maestroCueEnabled && !wasEnabled && !prev.has('CUE')) {
				return new Set([...prev, 'CUE']);
			}
			return prev;
		});
	}, [maestroCueEnabled, setActiveFilters]);

	const toggleFilter = useCallback(
		(type: HistoryEntryType) => {
			setActiveFilters((prev) => {
				const next = new Set(prev);
				if (next.has(type)) next.delete(type);
				else next.add(type);
				return next;
			});
		},
		[setActiveFilters]
	);

	// Coalesce bursts of live entries into a single rAF graph refresh.
	const scheduleGraphRefresh = useCallback(() => {
		if (graphRefreshScheduledRef.current) return;
		graphRefreshScheduledRef.current = true;
		requestAnimationFrame(() => {
			graphRefreshScheduledRef.current = false;
			void refreshGraphDataRef.current();
		});
	}, []);

	// Virtualization with worst-case-aware estimates and stable entry-id keys.
	const estimateSize = useCallback(
		(index: number) => {
			const entry = entries[index];
			if (!entry) return ESTIMATED_ROW_HEIGHT;
			return estimateHistoryRowHeight(entry) + (extraRowHeight?.(entry) ?? 0);
		},
		[entries, extraRowHeight]
	);

	const virtualizer = useVirtualizer({
		count: entries.length,
		getScrollElement: () => listRef.current,
		estimateSize,
		getItemKey: (index) => entries[index]?.id ?? index,
		overscan: 5,
		gap: 12,
		initialRect: { width: 300, height: 600 },
	});

	const handleSelectByIndex = useCallback(
		(index: number) => {
			if (index >= 0 && index < entries.length) {
				onSelectEntry(entries[index]);
			}
		},
		[entries, onSelectEntry]
	);

	const handleSelectAlternateByIndex = useCallback(
		(index: number) => {
			if (!onSelectAlternate) return;
			const entry = entries[index];
			if (entry) onSelectAlternate(entry);
		},
		[entries, onSelectAlternate]
	);

	const {
		selectedIndex,
		setSelectedIndex,
		handleKeyDown: listNavHandleKeyDown,
	} = useListNavigation({
		listLength: entries.length,
		onSelect: handleSelectByIndex,
		onSelectAlternate: onSelectAlternate ? handleSelectAlternateByIndex : undefined,
		initialIndex: -1,
	});

	// Scroll selected item into view on keyboard navigation.
	useEffect(() => {
		if (selectedIndex >= 0 && selectedIndex < entries.length) {
			virtualizer.scrollToIndex(selectedIndex, { align: 'auto' });
		}
	}, [selectedIndex, entries.length, virtualizer]);

	// 4ms-throttled scroll handler: pagination + graph viewport indicator.
	const scrollTargetRef = useRef<HTMLDivElement | null>(null);
	const handleScrollInner = useCallback(() => {
		const el = scrollTargetRef.current || listRef.current;
		if (!el) return;

		onScrollTopChange?.(el.scrollTop);

		if (!isLoading && !pauseOlderPageLoads) {
			const nearBottom =
				el.scrollHeight - el.scrollTop - el.clientHeight < HISTORY_SCROLL_LOAD_THRESHOLD;
			if (nearBottom) {
				void loadMoreOlder();
			}
		}

		const visibleItems = virtualizer.getVirtualItems();
		if (visibleItems.length === 0) {
			setGraphViewportRange(undefined);
			return;
		}

		const firstIdx = visibleItems[0]?.index ?? 0;
		const lastIdx = visibleItems[visibleItems.length - 1]?.index ?? 0;
		if (el.scrollTop < 10 && lastIdx >= entries.length - 1) {
			setGraphViewportRange(undefined);
		} else {
			const topEntry = entries[firstIdx];
			const bottomEntry = entries[lastIdx];
			if (topEntry && bottomEntry) {
				setGraphViewportRange({
					start: bottomEntry.timestamp,
					end: topEntry.timestamp,
				});
			}
		}
	}, [
		listRef,
		onScrollTopChange,
		isLoading,
		pauseOlderPageLoads,
		loadMoreOlder,
		virtualizer,
		entries,
	]);

	const throttledScrollHandler = useThrottledCallback(handleScrollInner, 4);

	const handleScroll = useCallback(
		(e: React.UIEvent<HTMLDivElement>) => {
			scrollTargetRef.current = e.currentTarget;
			throttledScrollHandler();
		},
		[throttledScrollHandler]
	);

	// Click-to-jump on the activity graph: fast path in loaded window, slow path via offset.
	const handleGraphBarClick = useCallback(
		async (bucketStart: number, bucketEnd: number) => {
			const idx = entries.findIndex((e) => e.timestamp >= bucketStart && e.timestamp < bucketEnd);
			if (idx >= 0) {
				setSelectedIndex(idx);
				virtualizer.scrollToIndex(idx, { align: 'center', behavior: 'smooth' });
				return;
			}

			try {
				const targetOffset = await getOffsetForTimestamp(bucketEnd - 1);
				await jumpToOffset(targetOffset);
				requestAnimationFrame(() => {
					virtualizer.scrollToIndex(0, { align: 'start', behavior: 'auto' });
				});
			} catch (error) {
				logger.error('Failed to jump to graph bucket:', undefined, error);
			}
		},
		[entries, getOffsetForTimestamp, jumpToOffset, setSelectedIndex, virtualizer]
	);

	return {
		virtualizer,
		selectedIndex,
		setSelectedIndex,
		listNavHandleKeyDown,
		graphViewportRange,
		setGraphViewportRange,
		handleScroll,
		handleGraphBarClick,
		toggleFilter,
		scheduleGraphRefresh,
	};
}
