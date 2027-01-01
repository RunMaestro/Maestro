import { describe, it, expect, beforeEach } from 'vitest';
import {
	deepestListedLevel,
	describeTocDepth,
	filterTocByDepth,
	loadTocDepth,
	nextTocDepth,
	resolveTocDepth,
	saveTocDepth,
	tocLevels,
	visibleTocIndex,
} from '../../../../renderer/components/Toc/tocDepth';
import type { TocEntry } from '../../../../renderer/components/Toc/types';
import { installLocalStorageMock } from '../../../helpers/mockLocalStorage';

const entry = (level: number, text: string): TocEntry => ({
	level,
	text,
	slug: text.toLowerCase(),
});

// H1 A, H2 A.1, H3 A.1.a, H2 B, H3 B.a
const doc: TocEntry[] = [
	entry(1, 'A'),
	entry(2, 'A1'),
	entry(3, 'A1a'),
	entry(2, 'B'),
	entry(3, 'Ba'),
];

describe('tocDepth', () => {
	beforeEach(() => {
		installLocalStorageMock();
	});

	describe('tocLevels', () => {
		it('returns the distinct levels present, shallowest first', () => {
			expect(tocLevels(doc)).toEqual([1, 2, 3]);
			expect(tocLevels([entry(4, 'x'), entry(2, 'y'), entry(4, 'z')])).toEqual([2, 4]);
			expect(tocLevels([])).toEqual([]);
		});
	});

	describe('deepestListedLevel', () => {
		it("is the document's deepest level while nothing is hidden", () => {
			expect(deepestListedLevel([1, 2, 4], null)).toBe(4);
		});

		it('is the chosen depth while levels are hidden', () => {
			expect(deepestListedLevel([1, 2, 4], 2)).toBe(2);
		});

		it('is zero for a document with no headings', () => {
			expect(deepestListedLevel([], null)).toBe(0);
		});
	});

	describe('resolveTocDepth', () => {
		it('shows everything when no depth is preferred', () => {
			expect(resolveTocDepth([1, 2, 3], null)).toBeNull();
		});

		it('shows everything when the document has a single level', () => {
			expect(resolveTocDepth([2], 1)).toBeNull();
		});

		it('shows everything when the preference is at or below the deepest level', () => {
			expect(resolveTocDepth([1, 2, 3], 3)).toBeNull();
			expect(resolveTocDepth([1, 2, 3], 6)).toBeNull();
		});

		it('snaps to the deepest present level the preference allows', () => {
			expect(resolveTocDepth([1, 3, 4], 2)).toBe(1);
			expect(resolveTocDepth([1, 3, 4], 3)).toBe(3);
		});

		it('falls back to the shallowest level when the document starts below the preference', () => {
			expect(resolveTocDepth([2, 4], 1)).toBe(2);
		});
	});

	describe('nextTocDepth', () => {
		it('steps one level shallower on each click, then returns to all', () => {
			const levels = [1, 2, 3];
			expect(nextTocDepth(levels, null)).toBe(2);
			expect(nextTocDepth(levels, 2)).toBe(1);
			expect(nextTocDepth(levels, 1)).toBeNull();
		});

		it('returns to all straight away when only one level is listed', () => {
			expect(nextTocDepth([2], null)).toBeNull();
		});
	});

	describe('filterTocByDepth', () => {
		it('keeps every entry for a null depth', () => {
			expect(filterTocByDepth(doc, null)).toHaveLength(5);
		});

		it('keeps only entries at or above the depth', () => {
			expect(filterTocByDepth(doc, 2).map((e) => e.text)).toEqual(['A', 'A1', 'B']);
		});
	});

	describe('visibleTocIndex', () => {
		it('maps a visible row to its position in the filtered list', () => {
			expect(visibleTocIndex(doc, 2, 3)).toBe(2);
		});

		it('maps a hidden heading to the visible section it belongs to', () => {
			// Index 2 is H3 "A1a", hidden at depth 2; its section is "A1" (filtered index 1).
			expect(visibleTocIndex(doc, 2, 2)).toBe(1);
			expect(visibleTocIndex(doc, 1, 4)).toBe(0);
		});

		it('returns -1 when no listed heading sits above the index', () => {
			const starts = [entry(3, 'x'), entry(1, 'y')];
			expect(visibleTocIndex(starts, 1, 0)).toBe(-1);
		});

		it('returns -1 for the reader being above the first heading', () => {
			expect(visibleTocIndex(doc, 2, -1)).toBe(-1);
		});

		it('passes indexes through unchanged when nothing is hidden', () => {
			expect(visibleTocIndex(doc, null, 4)).toBe(4);
		});
	});

	describe('describeTocDepth', () => {
		it('shows the total when nothing is hidden', () => {
			expect(describeTocDepth([1, 2, 3], null, 5, 5)).toBe('5 headings');
		});

		it('shows the level range and the shown count while levels are hidden', () => {
			expect(describeTocDepth([1, 2, 3], 2, 3, 5)).toBe('H1-H2 · 3/5');
		});

		it('shows a single level when the shallowest level is the limit', () => {
			expect(describeTocDepth([1, 2, 3], 1, 1, 5)).toBe('H1 · 1/5');
		});
	});

	describe('persistence', () => {
		it('round-trips a saved depth', () => {
			saveTocDepth(2);
			expect(loadTocDepth()).toBe(2);
		});

		it('stores and loads "all" as no limit', () => {
			saveTocDepth(3);
			saveTocDepth(null);
			expect(localStorage.getItem('toc.maxDepth')).toBe('all');
			expect(loadTocDepth()).toBeNull();
		});

		it('ignores stored values that are not a heading level', () => {
			for (const bad of ['0', '7', '2.5', 'abc', '']) {
				localStorage.setItem('toc.maxDepth', bad);
				expect(loadTocDepth()).toBeNull();
			}
		});
	});
});
