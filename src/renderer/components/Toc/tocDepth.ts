/**
 * How deep a table of contents goes.
 *
 * The depth is one remembered preference, but documents differ in which heading
 * levels they use, so the stored value is always resolved against the levels
 * actually present. That is what keeps an "H1 only" preference from emptying
 * the list of a document that starts at H2.
 */

import { safeStorageGet, safeStorageSet } from '../../utils/safeLocalStorage';
import type { TocEntry } from './types';

const STORAGE_KEY = 'toc.maxDepth';

/** Deepest heading level to list, or `null` for every level. */
export type TocDepth = number | null;

export function loadTocDepth(): TocDepth {
	const stored = Number(safeStorageGet(STORAGE_KEY));
	return Number.isInteger(stored) && stored >= 1 && stored <= 6 ? stored : null;
}

export function saveTocDepth(depth: TocDepth): void {
	safeStorageSet(STORAGE_KEY, depth === null ? 'all' : String(depth));
}

/** Distinct heading levels in the document, shallowest first. */
export function tocLevels(entries: TocEntry[]): number[] {
	return [...new Set(entries.map((entry) => entry.level))].sort((a, b) => a - b);
}

/**
 * The preference as it applies to a document with these levels: the deepest
 * present level it allows, the shallowest when it allows none, and `null` when
 * it hides nothing.
 */
export function resolveTocDepth(levels: number[], preferred: TocDepth): TocDepth {
	if (preferred === null || levels.length < 2) return null;
	if (preferred >= levels[levels.length - 1]) return null;
	return levels.filter((level) => level <= preferred).pop() ?? levels[0];
}

/** Next stop when the control is clicked: one level shallower, then back to all. */
export function nextTocDepth(levels: number[], current: TocDepth): TocDepth {
	const position = current === null ? levels.length - 1 : levels.indexOf(current);
	return position > 0 ? levels[position - 1] : null;
}

export function filterTocByDepth(entries: TocEntry[], depth: TocDepth): TocEntry[] {
	return depth === null ? entries : entries.filter((entry) => entry.level <= depth);
}

/** Deepest heading level the list shows right now; `0` for no headings. */
export function deepestListedLevel(levels: number[], depth: TocDepth): number {
	return depth ?? levels[levels.length - 1] ?? 0;
}

/**
 * Where a row of the full list sits in the filtered one. A hidden heading maps
 * to the nearest listed heading above it, which is the section it belongs to;
 * `-1` when there is none.
 */
export function visibleTocIndex(entries: TocEntry[], depth: TocDepth, index: number): number {
	return filterTocByDepth(entries.slice(0, index + 1), depth).length - 1;
}

/** Header text: `98 headings`, or `H1-H3 · 53/98` while levels are hidden. */
export function describeTocDepth(
	levels: number[],
	depth: TocDepth,
	shown: number,
	total: number
): string {
	if (depth === null) return `${total} headings`;
	const range = depth === levels[0] ? `H${depth}` : `H${levels[0]}-H${depth}`;
	return `${range} · ${shown}/${total}`;
}
