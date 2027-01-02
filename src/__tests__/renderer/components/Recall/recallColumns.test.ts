/**
 * Tests for Recall's column fitting: the user's stored widths against the
 * modal's width right now.
 */
import { describe, expect, it } from 'vitest';
import {
	RECALL_FACET_BOUNDS,
	RECALL_FACET_SHARE,
	RECALL_INLINE_TIMELINE_MIN_BODY,
	RECALL_INLINE_TIMELINE_MIN_SEARCH,
	RECALL_INLINE_TIMELINE_MIN_TIMELINE,
	RECALL_PREVIEW_BOUNDS,
	RECALL_PREVIEW_SHARE,
	RECALL_RESULTS_MIN_WIDTH,
	layoutRecallColumns,
	shouldInlineRecallTimeline,
} from '../../../../renderer/components/Recall/recallColumns';

describe('layoutRecallColumns', () => {
	it('applies the stored widths as they are when there is room', () => {
		const layout = layoutRecallColumns(1600, 300, 600);
		expect(layout.facetWidth).toBe(300);
		expect(layout.previewWidth).toBe(600);
	});

	it('applies the stored widths before the first measure', () => {
		const layout = layoutRecallColumns(0, 300, 600);
		expect(layout.facetWidth).toBe(300);
		expect(layout.previewWidth).toBe(600);
	});

	it('gives unstored columns their share of the modal: filters narrowest, preview widest', () => {
		const bodyWidth = 1300;
		const layout = layoutRecallColumns(bodyWidth, null, null);
		expect(layout.facetWidth).toBe(Math.round(bodyWidth * RECALL_FACET_SHARE));
		expect(layout.previewWidth).toBe(Math.round(bodyWidth * RECALL_PREVIEW_SHARE));
		const resultsWidth = bodyWidth - layout.facetWidth - layout.previewWidth;
		expect(layout.facetWidth).toBeLessThan(resultsWidth);
		expect(resultsWidth).toBeLessThan(layout.previewWidth);
	});

	it('mixes a stored width with the share of an unstored column', () => {
		const layout = layoutRecallColumns(1300, 300, null);
		expect(layout.facetWidth).toBe(300);
		expect(layout.previewWidth).toBe(Math.round(1300 * RECALL_PREVIEW_SHARE));
	});

	it('uses the fixed defaults for unstored columns before the first measure', () => {
		const layout = layoutRecallColumns(0, null, null);
		expect(layout.facetWidth).toBe(RECALL_FACET_BOUNDS.defaultWidth);
		expect(layout.previewWidth).toBe(RECALL_PREVIEW_BOUNDS.defaultWidth);
	});

	it('shrinks the preview before the filters when the modal is narrow', () => {
		const layout = layoutRecallColumns(1000, 300, 800);
		expect(layout.facetWidth).toBe(300);
		expect(layout.previewWidth).toBe(1000 - RECALL_RESULTS_MIN_WIDTH - 300);
	});

	it('keeps the results list at its minimum at any modal width the modal allows', () => {
		// 720 is the modal's minimum width.
		for (const bodyWidth of [720, 900, 1200, 2400]) {
			for (const layout of [
				layoutRecallColumns(
					bodyWidth,
					RECALL_FACET_BOUNDS.maxWidth,
					RECALL_PREVIEW_BOUNDS.maxWidth
				),
				layoutRecallColumns(bodyWidth, null, null),
			]) {
				expect(bodyWidth - layout.facetWidth - layout.previewWidth).toBeGreaterThanOrEqual(
					RECALL_RESULTS_MIN_WIDTH
				);
				expect(layout.facetWidth).toBeGreaterThanOrEqual(RECALL_FACET_BOUNDS.minWidth);
				expect(layout.previewWidth).toBeGreaterThanOrEqual(RECALL_PREVIEW_BOUNDS.minWidth);
			}
		}
	});

	it('caps a drag at the room the other column leaves', () => {
		const layout = layoutRecallColumns(1200, 224, 420);
		expect(layout.facetMaxWidth).toBe(
			Math.min(RECALL_FACET_BOUNDS.maxWidth, 1200 - RECALL_RESULTS_MIN_WIDTH - 420)
		);
		expect(layout.previewMaxWidth).toBe(1200 - RECALL_RESULTS_MIN_WIDTH - 224);
		// The width on screen never exceeds the bound a drag would start with.
		expect(layout.facetWidth).toBeLessThanOrEqual(layout.facetMaxWidth);
		expect(layout.previewWidth).toBeLessThanOrEqual(layout.previewMaxWidth);
	});
});

describe('shouldInlineRecallTimeline', () => {
	it('places the time strip beside the search box when all width floors are met', () => {
		const layout = layoutRecallColumns(1000, null, null);
		expect(shouldInlineRecallTimeline(1000, layout.previewWidth)).toBe(true);
		expect(
			shouldInlineRecallTimeline(
				RECALL_INLINE_TIMELINE_MIN_BODY,
				RECALL_INLINE_TIMELINE_MIN_TIMELINE
			)
		).toBe(true);
	});

	it('stacks the time strip when the modal is narrow or unmeasured', () => {
		expect(shouldInlineRecallTimeline(0, RECALL_PREVIEW_BOUNDS.defaultWidth)).toBe(false);
		expect(shouldInlineRecallTimeline(RECALL_INLINE_TIMELINE_MIN_BODY - 1, 460)).toBe(false);
	});

	it('stacks the time strip when the preview or search side would be squeezed', () => {
		expect(shouldInlineRecallTimeline(1200, RECALL_INLINE_TIMELINE_MIN_TIMELINE - 1)).toBe(false);
		expect(shouldInlineRecallTimeline(1000, 1000 - RECALL_INLINE_TIMELINE_MIN_SEARCH + 1)).toBe(
			false
		);
	});
});
