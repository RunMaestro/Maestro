/**
 * Tests for the pure placement math behind <SearchScrollMarkers>: how hits
 * become fractions of a scroller's height, and how those fold into ticks.
 */
import { describe, it, expect } from 'vitest';
import {
	SEARCH_MARKER_MIN_SPACING_PX,
	bucketSearchMarkers,
	describeSearchMarker,
	editorScrollFractions,
	markScrollFractions,
	offsetLineFractions,
	offsetLineIndices,
	rectScrollFractions,
	searchMarkerTop,
	searchMatchMarkSelector,
} from '../../../renderer/utils/searchScrollMarkers';

/** A box whose viewport top is `top`. */
const box = (top: number) => ({ getBoundingClientRect: () => ({ top }) as DOMRect });

/** A scroller `scrollHeight` tall, scrolled to `scrollTop`, whose own top is at `top`. */
function scroller(scrollHeight: number, scrollTop = 0, top = 0): HTMLElement {
	return {
		scrollHeight,
		scrollTop,
		getBoundingClientRect: () => ({ top }) as DOMRect,
	} as unknown as HTMLElement;
}

describe('bucketSearchMarkers', () => {
	it('gives each well-spaced hit its own tick, in counter order', () => {
		const ticks = bucketSearchMarkers([0, 0.5, 1], 102);
		expect(ticks).toEqual([
			{ top: 0, firstIndex: 0, lastIndex: 0 },
			{ top: 50, firstIndex: 1, lastIndex: 1 },
			{ top: 100, firstIndex: 2, lastIndex: 2 },
		]);
	});

	it('folds hits that land within the minimum spacing into one tick', () => {
		// 0.1 and 0.11 are 1px apart on a 102px track; 0.5 is far away.
		const ticks = bucketSearchMarkers([0.1, 0.11, 0.5], 102);
		expect(ticks).toHaveLength(2);
		expect(ticks[0]).toEqual({ top: 10, firstIndex: 0, lastIndex: 1 });
		expect(ticks[1].firstIndex).toBe(2);
	});

	it('starts a new tick for a hit placed above the previous one', () => {
		// A virtualized list can report an unmeasured row out of order.
		const ticks = bucketSearchMarkers([0.5, 0.49], 1000);
		expect(ticks.map((t) => t.firstIndex)).toEqual([0, 1]);
	});

	it('clamps out-of-range and non-finite fractions onto the track', () => {
		const ticks = bucketSearchMarkers([-1, 2, Number.NaN], 1000, SEARCH_MARKER_MIN_SPACING_PX);
		expect(ticks.map((t) => t.top)).toEqual([0, 998, 0]);
	});

	it('draws nothing without hits or without a track', () => {
		expect(bucketSearchMarkers([], 500)).toEqual([]);
		expect(bucketSearchMarkers([0.5], 0)).toEqual([]);
	});
});

describe('searchMarkerTop', () => {
	it('keeps a taller tick inside the track at the bottom', () => {
		expect(searchMarkerTop(1, 100, 3)).toBe(97);
		expect(searchMarkerTop(0, 100, 3)).toBe(0);
	});
});

describe('describeSearchMarker', () => {
	it('names a lone hit and a folded run, 1-based', () => {
		expect(describeSearchMarker({ top: 0, firstIndex: 2, lastIndex: 2 }, 37)).toBe('Match 3 of 37');
		expect(describeSearchMarker({ top: 0, firstIndex: 2, lastIndex: 4 }, 37)).toBe(
			'Matches 3-5 of 37'
		);
	});
});

describe('rectScrollFractions', () => {
	it('places a hit by its content offset, not its on-screen offset', () => {
		// Scrolled 300px into a 1000px document; a hit drawn 100px below the
		// scroller's top edge sits 400px into the content.
		const fractions = rectScrollFractions([box(150)], scroller(1000, 300, 50));
		expect(fractions).toEqual([0.4]);
	});

	it('returns nothing for an empty scroller', () => {
		expect(rectScrollFractions([box(10)], scroller(0))).toEqual([]);
	});
});

describe('offsetLineIndices / offsetLineFractions', () => {
	const text = 'a\nbb\nccc\ndddd';

	it('maps ascending offsets to 0-based lines in one pass', () => {
		expect(offsetLineIndices(text, [0, 2, 5, 9])).toEqual({ lines: [0, 1, 2, 3], totalLines: 4 });
	});

	it('turns lines into shares of the line count', () => {
		expect(offsetLineFractions(text, [0, 5, 9])).toEqual([0, 0.5, 0.75]);
	});

	it('places everything at the top of a one-line text', () => {
		expect(offsetLineFractions('one line', [3])).toEqual([0]);
	});
});

describe('editorScrollFractions', () => {
	it('uses the height map, offset by where the document starts in the scroller', () => {
		const view = {
			state: { doc: { length: 100 } },
			scrollDOM: scroller(1000, 200, 40),
			// The document starts 10px below the scroller's content top (padding).
			documentTop: 40 - 200 + 10,
			lineBlockAt: (pos: number) => ({ top: pos * 4 }),
		};
		expect(editorScrollFractions(view, [0, 50, 500])).toEqual([0.01, 0.21, 0.41]);
	});
});

describe('markScrollFractions', () => {
	it('reads the search marks in data-match-index order', () => {
		const root = document.createElement('div');
		const make = (index: number, top: number) => {
			const mark = document.createElement('mark');
			mark.className = 'search-match';
			mark.dataset.matchIndex = String(index);
			mark.getBoundingClientRect = () => ({ top }) as DOMRect;
			return mark;
		};
		// Inserted out of order: the counter's order is the attribute, not the DOM.
		root.append(make(1, 500), make(0, 100));
		expect(markScrollFractions(root, scroller(1000))).toEqual([0.1, 0.5]);
	});

	it('selects every mark or the one at an index', () => {
		expect(searchMatchMarkSelector()).toBe('mark.search-match[data-match-index]');
		expect(searchMatchMarkSelector(4)).toBe('mark.search-match[data-match-index="4"]');
	});
});
