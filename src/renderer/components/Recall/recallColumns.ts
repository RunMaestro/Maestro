/**
 * Recall's three columns: the facet rail and the preview are sized by the user,
 * the results list takes what is left.
 *
 * The stored widths have fixed bounds. The widths on screen are clamped again
 * against the modal's current width, so a width picked in a large modal cannot
 * squeeze the results list out of a small one, and it comes back when the modal
 * grows again.
 */

export const RECALL_FACET_WIDTH_KEY = 'maestro:recall:facetWidth';
export const RECALL_PREVIEW_WIDTH_KEY = 'maestro:recall:previewWidth';

export const RECALL_FACET_BOUNDS = { defaultWidth: 224, minWidth: 160, maxWidth: 420 } as const;
export const RECALL_PREVIEW_BOUNDS = { defaultWidth: 420, minWidth: 260, maxWidth: 900 } as const;

/** The results list never gets narrower than this. */
export const RECALL_RESULTS_MIN_WIDTH = 280;

export interface RecallColumnLayout {
	/** Widths to render. */
	facetWidth: number;
	previewWidth: number;
	/** Upper bounds for a drag that starts now. */
	facetMaxWidth: number;
	previewMaxWidth: number;
}

/**
 * Fit the stored widths into `bodyWidth`. The facet rail is fitted first and the
 * preview takes the rest, so the preview gives way before the filters do.
 * `bodyWidth` is 0 before the first measure; the stored widths then apply as is.
 */
export function layoutRecallColumns(
	bodyWidth: number,
	storedFacetWidth: number,
	storedPreviewWidth: number
): RecallColumnLayout {
	if (bodyWidth <= 0) {
		return {
			facetWidth: storedFacetWidth,
			previewWidth: storedPreviewWidth,
			facetMaxWidth: RECALL_FACET_BOUNDS.maxWidth,
			previewMaxWidth: RECALL_PREVIEW_BOUNDS.maxWidth,
		};
	}
	const clamp = (room: number, bounds: { minWidth: number; maxWidth: number }) =>
		Math.max(bounds.minWidth, Math.min(bounds.maxWidth, room));
	const free = bodyWidth - RECALL_RESULTS_MIN_WIDTH;
	const facetWidth = Math.min(
		storedFacetWidth,
		clamp(free - RECALL_PREVIEW_BOUNDS.minWidth, RECALL_FACET_BOUNDS)
	);
	const previewMaxWidth = clamp(free - facetWidth, RECALL_PREVIEW_BOUNDS);
	const previewWidth = Math.min(storedPreviewWidth, previewMaxWidth);
	return {
		facetWidth,
		previewWidth,
		facetMaxWidth: clamp(free - previewWidth, RECALL_FACET_BOUNDS),
		previewMaxWidth,
	};
}
