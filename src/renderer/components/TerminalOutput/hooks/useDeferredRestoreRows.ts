import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { DEFAULT_BACKFILL_CHUNK } from '../../../hooks/utils/useProgressiveRenderWindow';
import { cancelIdle, scheduleIdle } from '../../../utils/idleSchedule';

/** Rows drawn with the first commit, above and below the row the reader was on. */
const EAGER_ROWS_ABOVE = 4;
const EAGER_ROWS_BELOW = 16;

/** The up to `count` rows still waiting that sit closest to `center`. */
export function nearestPendingRows(
	rowIds: readonly string[],
	pending: ReadonlySet<string>,
	center: number,
	count: number
): string[] {
	const found: string[] = [];
	for (let distance = 0; distance < rowIds.length && found.length < count; distance++) {
		const below = rowIds[center + distance];
		if (below !== undefined && pending.has(below)) found.push(below);
		const above = distance > 0 ? rowIds[center - distance] : undefined;
		if (above !== undefined && found.length < count && pending.has(above)) found.push(above);
	}
	return found;
}

/** The rows a reopened transcript leaves for later, or null when it is short enough to draw. */
export function planDeferredRows(
	rowIds: readonly string[],
	anchorId: string | undefined
): Set<string> | null {
	if (rowIds.length <= EAGER_ROWS_ABOVE + EAGER_ROWS_BELOW + 1) return null;
	const anchor = anchorId === undefined ? -1 : rowIds.indexOf(anchorId);
	const center = anchor >= 0 ? anchor : rowIds.length - 1;
	return new Set(
		rowIds.filter(
			(_, index) => index < center - EAGER_ROWS_ABOVE || index > center + EAGER_ROWS_BELOW
		)
	);
}

/**
 * The rows still an empty box within one viewport height of the screen. The extra
 * height covers a row that turns out shorter than its box, and the next scroll.
 */
function pendingRowsNearViewport(container: HTMLElement): { ids: string[]; onScreen: boolean } {
	const viewport = container.getBoundingClientRect();
	const ids: string[] = [];
	let onScreen = false;
	for (const row of container.querySelectorAll<HTMLElement>('[data-deferred-row]')) {
		const rect = row.getBoundingClientRect();
		if (rect.height <= 0 || rect.bottom <= viewport.top - viewport.height) continue;
		// Chromium gives a row in a closed fold a full box, laid over the rows after
		// the fold, so it says nothing about where the list is.
		if (row.closest('details:not([open])')) continue;
		if (rect.top >= viewport.bottom + viewport.height) break;
		const logId = row.getAttribute('data-log-id');
		if (!logId) continue;
		ids.push(logId);
		if (rect.bottom > viewport.top && rect.top < viewport.bottom) onScreen = true;
	}
	return { ids, onScreen };
}

interface DeferredRowsState {
	key: string;
	rowIds: readonly string[];
	/** Null once every row is drawn, or before the transcript has been planned. */
	pending: ReadonlySet<string> | null;
	planned: boolean;
}

interface UseDeferredRestoreRowsOptions {
	/** Identity of the conversation. A new one is planned afresh. */
	conversationKey: string;
	/**
	 * The rows the restored window mounts, or null when this open restores nothing
	 * or its transcript is not here yet. Read once per conversation.
	 */
	getRestoredRowIds: (() => string[]) | null;
	/** The row the reader was on. */
	anchorId: string | undefined;
	/** The row at the top of the viewport now, so the fill follows the reader. */
	getViewportRowId: () => string | undefined;
	/** Draw every row: Find reads them from the DOM. */
	drawAll: boolean;
}

/**
 * Keep the first commit of a restored transcript short (issue #2500).
 *
 * A conversation left scrolled up must mount its rows down to the saved one, and
 * after a scroll-up that is the whole transcript. Drawing them all at once froze
 * the window. This names the rows that may stay an empty box of their estimated
 * height, then lets them through a few at a time on idle ticks, nearest to the
 * reader first, and at once when a scroll or a toggled fold brings them on
 * screen. Rows are tracked by id, so messages that arrive or are paged in
 * meanwhile are never held back.
 */
export function useDeferredRestoreRows({
	conversationKey,
	getRestoredRowIds,
	anchorId,
	getViewportRowId,
	drawAll,
}: UseDeferredRestoreRowsOptions) {
	const [stored, setState] = useState<DeferredRowsState | null>(null);
	let state = stored;
	// Adjusted during render, like the render window: an effect would run after
	// the very commit this hook exists to shorten.
	if (state?.key !== conversationKey || (!state.planned && getRestoredRowIds)) {
		const rowIds = getRestoredRowIds?.() ?? [];
		state = {
			key: conversationKey,
			rowIds,
			pending: drawAll ? null : planDeferredRows(rowIds, anchorId),
			planned: getRestoredRowIds !== null,
		};
		setState(state);
	} else if (drawAll && state.pending) {
		state = { ...state, pending: null };
		setState(state);
	}

	const getViewportRowIdRef = useRef(getViewportRowId);
	getViewportRowIdRef.current = getViewportRowId;

	const drawAround = useCallback((rowId: string | undefined, count = DEFAULT_BACKFILL_CHUNK) => {
		setState((prev) => {
			if (!prev?.pending) return prev;
			const at = rowId === undefined ? -1 : prev.rowIds.indexOf(rowId);
			const center = at >= 0 ? at : prev.rowIds.length - 1;
			const pending = new Set(prev.pending);
			for (const id of nearestPendingRows(prev.rowIds, pending, center, count)) pending.delete(id);
			return { ...prev, pending: pending.size > 0 ? pending : null };
		});
	}, []);

	const pending = state.pending;

	const drawRows = useCallback((rowIds: readonly string[]) => {
		setState((prev) => {
			if (!prev?.pending || !rowIds.some((id) => prev.pending?.has(id))) return prev;
			const next = new Set(prev.pending);
			for (const id of rowIds) next.delete(id);
			return { ...prev, pending: next.size > 0 ? next : null };
		});
	}, []);

	// For the scroll handler, and for a fold that opens or closes, which does not
	// scroll. A jump, a scrollbar drag, and a restore by offset all land outside the
	// rows drawn so far, and all of them end in a scroll event, which runs before the
	// browser paints where a scripted scroll landed. Flushed here so that paint has
	// the rows in it, not the empty boxes. Drawn rows shorter than their box pull
	// others onto the screen, so it measures again until no empty box is left there.
	const drawInView = useCallback(
		(container: HTMLElement) => {
			if (!pending) return;
			let near = pendingRowsNearViewport(container);
			const asked = new Set<string>();
			// A box already asked for cannot be drawn by asking again: stop, do not spin.
			while (near.ids.some((id) => !asked.has(id))) {
				const { ids } = near;
				for (const id of ids) asked.add(id);
				flushSync(() => drawRows(ids));
				near = pendingRowsNearViewport(container);
				if (!near.onScreen) return;
			}
		},
		[pending, drawRows]
	);

	useEffect(() => {
		if (!pending) return;
		const handle = scheduleIdle(() => drawAround(getViewportRowIdRef.current()));
		return () => cancelIdle(handle);
	}, [pending, drawAround]);

	return { pendingRowIds: pending, drawAround, drawInView, drawRows };
}
