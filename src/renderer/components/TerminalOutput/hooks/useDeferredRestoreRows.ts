import { useCallback, useEffect, useRef, useState } from 'react';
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
 * reader first. Rows are tracked by id, so messages that arrive or are paged in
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
	useEffect(() => {
		if (!pending) return;
		const handle = scheduleIdle(() => drawAround(getViewportRowIdRef.current()));
		return () => cancelIdle(handle);
	}, [pending, drawAround]);

	return { pendingRowIds: pending, drawAround };
}
