/**
 * usePagedConvergingQuery - Shared paged-window loader + background converging
 * count loop for large tabular viewers (SQLite tables/views and Parquet files).
 *
 * Encapsulates:
 * - Generation token tracking so slow replies for abandoned filters/sorts/projections
 *   are silently discarded.
 * - Serialized page fetching (`inFlight` ref + `busy` state) so a background count
 *   pass never races a foreground page load.
 * - Reset + offset-0 fetch on query identity change, plus explicit `reload()`.
 * - Auto-capped background converging count loop that pauses while a page fetch is
 *   in flight and lifts its pass cap when `countAll` is true.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useStableCallback } from '../utils/useStableCallback';

/** Default polling interval (ms) while background counting waits for a page read. */
export const DEFAULT_CONVERGING_COUNT_WAIT_MS = 120;

/** Default maximum automatic count passes before waiting for an explicit "Count all". */
export const DEFAULT_MAX_AUTO_COUNT_PASSES = 40;

export interface UsePagedConvergingQueryOptions<TPage> {
	/** When false, no fetches or background count passes run. */
	enabled: boolean;
	/** Serialized identity key for the active query (handle, filter, sort, projection, etc.). */
	queryKey: string;
	/** Fetch a page starting at `offset`. */
	fetchPage: (offset: number, mode: 'replace' | 'append') => Promise<TPage>;
	/** Apply a freshly loaded page that belongs to the current generation. */
	onPage: (page: TPage, offset: number, mode: 'replace' | 'append') => void;
	/** Called when a page fetch throws for the current generation. */
	onError?: (error: unknown) => void;
	/** Called synchronously when the query resets (before kicking off the offset-0 fetch). */
	onReset?: () => void;
	/** Whether the background converging count loop should run. */
	countEnabled: boolean;
	/** Serialized identity key for restarting the background count loop. */
	countKey: string;
	/** Lift the auto-pass cap when true (e.g. user clicked "Count all"). */
	countAll?: boolean;
	/** Maximum automatic passes when `countAll` is false. Defaults to 40. */
	maxAutoPasses?: number;
	/** Delay (ms) when yielding to an in-flight page fetch. Defaults to 120. */
	countWaitMs?: number;
	/**
	 * Optional hook invoked right before starting a count loop.
	 * Return `false` to skip starting the loop (e.g. already complete).
	 */
	onCountStart?: () => boolean | void;
	/**
	 * Perform one background count pass. Return `true` when counting is finished
	 * (complete or stopped early), or `false` to continue to the next pass.
	 */
	stepCount: (ctx: { isStale: () => boolean }) => Promise<boolean>;
	/** Called if a background count pass throws. */
	onCountError?: (error: unknown) => void;
}

export interface UsePagedConvergingQueryReturn {
	/** True while a foreground page fetch is in flight. */
	busy: boolean;
	/** True while the background converging count loop is actively stepping. */
	counting: boolean;
	/** Load another page (no-ops if a fetch is already in flight or disabled). */
	loadPage: (offset: number, mode: 'replace' | 'append') => Promise<void>;
	/** Bump generation, run `onReset`, and fetch offset 0. */
	reload: () => void;
	/** Live ref holding whether a foreground page fetch is currently in flight. */
	isFetchingRef: React.RefObject<boolean>;
	/** Monotonic generation counter bumped on every reset/query change, for guarding out-of-band writes. */
	generationRef: React.RefObject<number>;
}

export function usePagedConvergingQuery<TPage>({
	enabled,
	queryKey,
	fetchPage,
	onPage,
	onError,
	onReset,
	countEnabled,
	countKey,
	countAll = false,
	maxAutoPasses = DEFAULT_MAX_AUTO_COUNT_PASSES,
	countWaitMs = DEFAULT_CONVERGING_COUNT_WAIT_MS,
	onCountStart,
	stepCount,
	onCountError,
}: UsePagedConvergingQueryOptions<TPage>): UsePagedConvergingQueryReturn {
	const [busy, setBusy] = useState(false);
	const [counting, setCounting] = useState(false);

	const generationRef = useRef(0);
	const inFlightTokenRef = useRef<number | null>(null);
	const isFetchingRef = useRef(false);

	const fetchPageStable = useStableCallback(fetchPage);
	const onPageStable = useStableCallback(onPage);
	const onErrorStable = useStableCallback((err: unknown) => onError?.(err));
	const onResetStable = useStableCallback(() => onReset?.());
	const onCountStartStable = useStableCallback(() => onCountStart?.());
	const stepCountStable = useStableCallback(stepCount);
	const onCountErrorStable = useStableCallback((err: unknown) => onCountError?.(err));

	const loadPage = useCallback(
		async (offset: number, mode: 'replace' | 'append') => {
			if (!enabled) return;
			// Only block overlapping appends; a 'replace' for a bumped generation may proceed.
			if (mode === 'append' && inFlightTokenRef.current !== null) return;

			const token = generationRef.current;
			inFlightTokenRef.current = token;
			isFetchingRef.current = true;
			setBusy(true);
			try {
				const page = await fetchPageStable(offset, mode);
				if (token !== generationRef.current) return;
				onPageStable(page, offset, mode);
			} catch (failure) {
				if (token === generationRef.current) {
					onErrorStable(failure);
				}
			} finally {
				if (inFlightTokenRef.current === token) {
					inFlightTokenRef.current = null;
					isFetchingRef.current = false;
					setBusy(false);
				}
			}
		},
		[enabled, fetchPageStable, onPageStable, onErrorStable]
	);

	const reload = useCallback(() => {
		if (!enabled) return;
		generationRef.current++;
		onResetStable();
		void loadPage(0, 'replace');
	}, [enabled, onResetStable, loadPage]);

	// Reset and load page 0 whenever the query identity changes.
	useEffect(() => {
		if (!enabled) return;
		generationRef.current++;
		onResetStable();
		void loadPage(0, 'replace');
	}, [enabled, queryKey, onResetStable, loadPage]);

	// Background converging count loop.
	useEffect(() => {
		if (!enabled || !countEnabled) return;
		if (onCountStartStable() === false) return;

		let cancelled = false;
		let passes = 0;

		const isStale = () => cancelled;

		const run = async () => {
			while (!isStale()) {
				if (!countAll && passes >= maxAutoPasses) return;
				if (inFlightTokenRef.current !== null) {
					await new Promise((resolve) => window.setTimeout(resolve, countWaitMs));
					continue;
				}
				passes++;
				const done = await stepCountStable({ isStale });
				if (done || isStale()) return;
			}
		};

		setCounting(true);
		run()
			.catch((failure: unknown) => {
				if (!cancelled) onCountErrorStable(failure);
			})
			.finally(() => {
				if (!cancelled) setCounting(false);
			});

		return () => {
			cancelled = true;
		};
	}, [
		enabled,
		countEnabled,
		countKey,
		countAll,
		maxAutoPasses,
		countWaitMs,
		onCountStartStable,
		stepCountStable,
		onCountErrorStable,
	]);

	return {
		busy,
		counting,
		loadPage,
		reload,
		isFetchingRef,
		generationRef,
	};
}
