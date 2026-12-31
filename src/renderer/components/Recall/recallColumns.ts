/**
 * Recall's three columns: the facet rail and the preview are sized by the user,
 * the results list takes what is left.
 *
 * Until the user drags a column, it takes a share of the modal's width:
 * the filters the narrowest, the results wider, the preview the widest.
 *
 * The stored widths have fixed bounds. The widths on screen are clamped again
 * against the modal's current width, so a width picked in a large modal cannot
 * squeeze the results list out of a small one, and it comes back when the modal
 * grows again.
 */

export const RECALL_FACET_WIDTH_KEY = 'maestro:recall:facetWidth';
export const RECALL_PREVIEW_WIDTH_KEY = 'maestro:recall:previewWidth';

export const RECALL_FACET_BOUNDS = { defaultWidth: 224, minWidth: 160, maxWidth: 420 } as const;
export const RECALL_PREVIEW_BOUNDS = { defaultWidth: 420, minWidth: 260, maxWidth: 1400 } as const;

/** Share of the modal's width each column takes until the user drags it. */
export const RECALL_FACET_SHARE = 0.2;
export const RECALL_PREVIEW_SHARE = 0.48;

/** The results list never gets narrower than this. */
export const RECALL_RESULTS_MIN_WIDTH = 280;

/** Minimum modal, search-bar, and timeline widths to place the time strip beside the search box. */
export const RECALL_INLINE_TIMELINE_MIN_BODY = 980;
export const RECALL_INLINE_TIMELINE_MIN_SEARCH = 420;
export const RECALL_INLINE_TIMELINE_MIN_TIMELINE = 360;

/**
 * Place the time strip beside the search box (aligned over the preview column)
 * when the modal, search side, and timeline side all have enough room.
 * Otherwise stack the strip full-width below the search box.
 */
export function shouldInlineRecallTimeline(bodyWidth: number, previewWidth: number): boolean {
	return (
		bodyWidth >= RECALL_INLINE_TIMELINE_MIN_BODY &&
		previewWidth >= RECALL_INLINE_TIMELINE_MIN_TIMELINE &&
		bodyWidth - previewWidth >= RECALL_INLINE_TIMELINE_MIN_SEARCH
	);
}

export interface RecallColumnLayout {
	/** Widths to render. */
	facetWidth: number;
	previewWidth: number;
	/** Upper bounds for a drag that starts now. */
	facetMaxWidth: number;
	previewMaxWidth: number;
}

const clamp = (room: number, bounds: { minWidth: number; maxWidth: number }) =>
	Math.max(bounds.minWidth, Math.min(bounds.maxWidth, room));

/**
 * Fit the column widths into `bodyWidth`. A column with no stored width (null)
 * takes its share of `bodyWidth`. The facet rail is fitted first and the
 * preview takes the rest, so the preview gives way before the filters do.
 * `bodyWidth` is 0 before the first measure; stored widths then apply as is,
 * and unstored ones use the bounds' fixed default.
 */
export function layoutRecallColumns(
	bodyWidth: number,
	storedFacetWidth: number | null,
	storedPreviewWidth: number | null
): RecallColumnLayout {
	if (bodyWidth <= 0) {
		return {
			facetWidth: storedFacetWidth ?? RECALL_FACET_BOUNDS.defaultWidth,
			previewWidth: storedPreviewWidth ?? RECALL_PREVIEW_BOUNDS.defaultWidth,
			facetMaxWidth: RECALL_FACET_BOUNDS.maxWidth,
			previewMaxWidth: RECALL_PREVIEW_BOUNDS.maxWidth,
		};
	}
	const wantedFacet =
		storedFacetWidth ?? clamp(Math.round(bodyWidth * RECALL_FACET_SHARE), RECALL_FACET_BOUNDS);
	const wantedPreview =
		storedPreviewWidth ??
		clamp(Math.round(bodyWidth * RECALL_PREVIEW_SHARE), RECALL_PREVIEW_BOUNDS);
	const free = bodyWidth - RECALL_RESULTS_MIN_WIDTH;
	const facetWidth = Math.min(
		wantedFacet,
		clamp(free - RECALL_PREVIEW_BOUNDS.minWidth, RECALL_FACET_BOUNDS)
	);
	const previewMaxWidth = clamp(free - facetWidth, RECALL_PREVIEW_BOUNDS);
	const previewWidth = Math.min(wantedPreview, previewMaxWidth);
	return {
		facetWidth,
		previewWidth,
		facetMaxWidth: clamp(free - previewWidth, RECALL_FACET_BOUNDS),
		previewMaxWidth,
	};
}
