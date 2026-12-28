/**
 * useProgressiveRenderWindow - render the tail of a long list first, then
 * backfill the older head during idle time.
 *
 * Motivation (issue #1342): switching to an agent with a long transcript mounted
 * every log entry in a single synchronous React commit. Each entry runs the full
 * remark/rehype markdown pipeline, so the commit scaled linearly with transcript
 * size and blocked the main thread for seconds - the UI stayed frozen on the
 * PREVIOUS agent's view until it finished.
 *
 * This hook returns a `startIndex` into the list. Callers render
 * `items.slice(startIndex)`, which is the newest slice - the part the user is
 * actually looking at. The index then walks back toward 0 a chunk at a time on
 * `requestIdleCallback`, so the remaining history hydrates across many short
 * tasks that yield to input between them instead of one long blocking task.
 *
 * Invariants that make this safe for a live, streaming transcript:
 * - `startIndex` only ever DECREASES for a given conversation, except via the
 *   explicit `absorbPrepend` escape hatch. New items are appended at the tail,
 *   so they fall inside the window automatically and an already-rendered entry
 *   never disappears mid-session. Items prepended at the HEAD (scroll-to-top
 *   history backfill, issue #1407) are the one case that grows the index again,
 *   and only by exactly the number added, so nothing already on screen is hidden.
 * - The returned index is clamped so at least `initial` items stay visible, which
 *   keeps the view populated when entries are deleted and the list shrinks.
 * - `onBeforeExpand` fires synchronously before each expansion so the caller can
 *   snapshot scroll position; prepending content above the viewport would
 *   otherwise shift what the user is reading.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

/** Entries rendered in the first commit after a conversation switch. */
export const DEFAULT_INITIAL_RENDER_COUNT = 12;

/**
 * Entries added per idle tick. Deliberately small: each markdown entry can cost
 * several ms to render, so a large chunk would recreate the long-task jank this
 * hook exists to avoid.
 */
export const DEFAULT_BACKFILL_CHUNK = 6;

export interface UseProgressiveRenderWindowOptions {
	/** Steady-state initial / minimum entries rendered. Default {@link DEFAULT_INITIAL_RENDER_COUNT}. */
	initial?: number;
	/**
	 * Optional one-time initial window size for mount / `resetKey` changes (e.g.
	 * restoring a saved scrolled-up transcript). Unlike `initial`, this does NOT
	 * raise the steady-state minimum or block `recollapseTailCount` from shedding
	 * restored rows once the user returns to the bottom.
	 */
	restoreInitial?: number;
	/** Entries added per expansion step. Default {@link DEFAULT_BACKFILL_CHUNK}. */
	chunk?: number;
	/** Called synchronously before each expansion (snapshot scroll position here). */
	onBeforeExpand?: () => void;
	/**
	 * When true (default), automatically backfills older items on idle ticks.
	 * When false, stays at the newest slice until the caller triggers `expand()`
	 * (e.g. on scroll-near-top) or `revealTo(index)` (e.g. on search/jump).
	 */
	autoExpand?: boolean;
	/**
	 * Opt-in: when true alongside `recollapseTailCount`, schedules a re-collapse
	 * back to the last `recollapseTailCount` items after `recollapseDelayMs` ms
	 * so scrolling up once in a long transcript does not permanently pin hundreds
	 * of off-screen rows in DOM/React memory. Default false.
	 */
	canRecollapse?: boolean;
	/** Tail window size to collapse back to when `canRecollapse` is enabled. */
	recollapseTailCount?: number;
	/** Idle delay in ms before re-collapsing back to the tail window. Default 2000ms. */
	recollapseDelayMs?: number;
}

type IdleHandle = { kind: 'idle' | 'timeout'; id: number };

/** requestIdleCallback where available, timeout fallback otherwise (jsdom, older WebKit). */
function scheduleIdle(callback: () => void): IdleHandle {
	const ric = (
		window as unknown as {
			requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
		}
	).requestIdleCallback;
	if (typeof ric === 'function') {
		// The timeout bounds worst-case latency on a busy thread while still giving
		// rapid agent switches / UI interactions priority over off-screen backfill.
		return { kind: 'idle', id: ric(callback, { timeout: 800 }) };
	}
	return { kind: 'timeout', id: window.setTimeout(callback, 16) };
}

function cancelIdle(handle: IdleHandle): void {
	if (handle.kind === 'idle') {
		const cic = (window as unknown as { cancelIdleCallback?: (id: number) => void })
			.cancelIdleCallback;
		if (typeof cic === 'function') {
			cic(handle.id);
			return;
		}
	}
	window.clearTimeout(handle.id);
}

export interface ProgressiveRenderWindow {
	/** The index to slice from: render `items.slice(startIndex)`. */
	startIndex: number;
	/** Reveal one more chunk of older items (e.g. when scrolling near the top). */
	expand: () => void;
	/**
	 * Pull an item into the window right now, skipping the idle schedule. For
	 * jump-to-item affordances that must reach history the backfill has not
	 * reached yet - waiting for it would blow their timeout. Pass 0 to reveal all.
	 */
	revealTo: (index: number) => void;
	/**
	 * Account for `count` items just prepended at the HEAD of the list. Shifts
	 * the window by exactly that many so the visible slice is unchanged, then
	 * lets the normal idle loop walk back through the new history. Without this
	 * a scroll-to-top backfill would mount a whole page in one commit - the long
	 * task this hook exists to avoid. Call it in the same tick as the state
	 * update that grew the list so both land in one React commit.
	 */
	absorbPrepend: (count: number) => void;
	/**
	 * Opt-in escape hatch to shed off-screen head items and collapse back to the
	 * newest `tailCount` items (defaults to `recollapseTailCount ?? initial`).
	 */
	collapseToTail: (tailCount?: number) => void;
}

/**
 * @param totalCount Total number of items in the list.
 * @param resetKey Identity of the list (e.g. `sessionId-tabId`). Changing it
 *   snaps the window back to the tail, for callers that are not remounted.
 */
export function useProgressiveRenderWindow(
	totalCount: number,
	resetKey: string,
	options: UseProgressiveRenderWindowOptions = {}
): ProgressiveRenderWindow {
	const {
		initial = DEFAULT_INITIAL_RENDER_COUNT,
		restoreInitial,
		chunk = DEFAULT_BACKFILL_CHUNK,
		onBeforeExpand,
		autoExpand = true,
		canRecollapse = false,
		recollapseTailCount,
		recollapseDelayMs = 2000,
	} = options;

	// Separate the one-time restore window from the steady-state minimum /
	// re-collapse floor so a restored scrolled-up transcript can later release
	// rows back down to `recollapseTailCount` when the user returns to bottom.
	const steadyMinCount =
		recollapseTailCount !== undefined
			? Math.min(initial, Math.max(1, recollapseTailCount))
			: initial;
	const initialWindowCount = Math.max(initial, restoreInitial ?? initial);

	const [startIndex, setStartIndex] = useState(() => Math.max(0, totalCount - initialWindowCount));

	// Adjusting state during render when a prop changes - the React-documented
	// alternative to a reset useEffect, which would render one wasted full-list
	// frame (the exact frame this hook exists to avoid) before snapping back.
	const prevResetKeyRef = useRef(resetKey);
	const prevTotalCountRef = useRef(totalCount);
	if (prevResetKeyRef.current !== resetKey) {
		prevResetKeyRef.current = resetKey;
		prevTotalCountRef.current = totalCount;
		setStartIndex(Math.max(0, totalCount - initialWindowCount));
	} else if (
		prevTotalCountRef.current === 0 &&
		totalCount > initialWindowCount &&
		startIndex === 0
	) {
		prevTotalCountRef.current = totalCount;
		setStartIndex(Math.max(0, totalCount - initialWindowCount));
	} else {
		prevTotalCountRef.current = totalCount;
	}

	// Keep the callback and visible upper bound in refs so `expand()` always steps
	// back from the clamped visible index even after the list shrinks (e.g. tool
	// rows hidden) without re-creating the callback or resetting idle ticks.
	const onBeforeExpandRef = useRef(onBeforeExpand);
	onBeforeExpandRef.current = onBeforeExpand;
	const maxStartIndexRef = useRef(Math.max(0, totalCount - steadyMinCount));
	maxStartIndexRef.current = Math.max(0, totalCount - steadyMinCount);
	const totalCountRef = useRef(totalCount);
	totalCountRef.current = totalCount;

	const expand = useCallback(() => {
		onBeforeExpandRef.current?.();
		setStartIndex((prev) => Math.max(0, Math.min(prev, maxStartIndexRef.current) - chunk));
	}, [chunk]);

	const revealTo = useCallback((index: number) => {
		// Monotonic like the idle path: only ever widens the window.
		setStartIndex((prev) => Math.min(prev, Math.max(0, index)));
	}, []);

	const absorbPrepend = useCallback((count: number) => {
		if (count <= 0) return;
		setStartIndex((prev) => prev + count);
	}, []);

	const collapseToTail = useCallback(
		(tailCount?: number) => {
			const targetTail = Math.max(
				steadyMinCount,
				tailCount ?? recollapseTailCount ?? steadyMinCount
			);
			const targetStart = Math.max(0, totalCountRef.current - targetTail);
			setStartIndex((prev) => (targetStart > prev ? targetStart : prev));
		},
		[steadyMinCount, recollapseTailCount]
	);

	useEffect(() => {
		if (!autoExpand || startIndex <= 0) return;
		const handle = scheduleIdle(expand);
		return () => cancelIdle(handle);
	}, [autoExpand, startIndex, expand]);

	// Clamp downward only: never re-hide an entry that has already been rendered,
	// but do reveal more when the list shrinks below the steady-state minimum.
	const effectiveStartIndex = Math.min(startIndex, Math.max(0, totalCount - steadyMinCount));
	const effectiveTailLimit =
		recollapseTailCount !== undefined ? Math.max(steadyMinCount, recollapseTailCount) : undefined;
	const isWindowOverRecollapseTail =
		effectiveTailLimit !== undefined && totalCount - effectiveStartIndex > effectiveTailLimit;

	useEffect(() => {
		if (!canRecollapse || autoExpand || !isWindowOverRecollapseTail || !effectiveTailLimit) {
			return;
		}
		const timer = window.setTimeout(() => {
			collapseToTail(effectiveTailLimit);
		}, recollapseDelayMs);
		return () => window.clearTimeout(timer);
	}, [
		canRecollapse,
		autoExpand,
		isWindowOverRecollapseTail,
		effectiveTailLimit,
		recollapseDelayMs,
		collapseToTail,
	]);

	return {
		startIndex: effectiveStartIndex,
		expand,
		revealTo,
		absorbPrepend,
		collapseToTail,
	};
}
