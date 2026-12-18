/**
 * Search scroll markers - where each find hit sits along a scroller's
 * scrollbar, as a fraction of the content height, and how those hits fold into
 * the ticks the scrollbar can actually draw.
 *
 * Every in-content find in the app (AI output, group chat, File Preview in all
 * its tiers, Auto Run, the CodeMirror editors, the browser tab) reports its hits
 * in one of three shapes: DOM `Range`s, rendered elements, or offsets into the
 * source text. The helpers here turn each shape into the same thing, a list of
 * fractions index-aligned with the find bar's `N of M` counter, which is all
 * `<SearchScrollMarkers>` needs to draw the ruler.
 *
 * A fraction is `contentTop / scrollHeight`: the point the scrollbar thumb's top
 * edge reaches when that hit is scrolled to the top of the view. That is how
 * browser and editor overview rulers place their ticks, so a tick lines up with
 * the thumb at the moment its hit is on screen.
 */

/** One drawn tick: the hits that share a pixel band on the track. */
export interface SearchMarkerTick {
	/** Top of the tick, in track pixels. */
	top: number;
	/** First hit (0-based, counter order) in this band; what a click goes to. */
	firstIndex: number;
	/** Last hit in this band. Equal to `firstIndex` for a lone hit. */
	lastIndex: number;
}

/** Ticks closer than this (in track pixels) are drawn as one. */
export const SEARCH_MARKER_MIN_SPACING_PX = 3;

/** Height of a resting tick. */
export const SEARCH_MARKER_TICK_PX = 2;

function clampFraction(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.min(1, Math.max(0, value));
}

/**
 * Fold per-hit fractions into drawable ticks.
 *
 * Hits are kept in counter order (a click must land on the hit the counter
 * would name), and a hit starts a new tick only when it sits at least
 * `minSpacingPx` below the tick before it. Out-of-order fractions (a virtualized
 * list that has not measured a row yet) still bucket correctly: a band is only
 * ever extended downward, and an earlier position opens a new band.
 */
export function bucketSearchMarkers(
	fractions: readonly number[],
	trackPx: number,
	minSpacingPx: number = SEARCH_MARKER_MIN_SPACING_PX,
	tickPx: number = SEARCH_MARKER_TICK_PX
): SearchMarkerTick[] {
	if (fractions.length === 0 || !(trackPx > 0)) return [];
	const usable = Math.max(0, trackPx - tickPx);
	const ticks: SearchMarkerTick[] = [];
	let last: SearchMarkerTick | null = null;
	for (let i = 0; i < fractions.length; i++) {
		const top = Math.round(clampFraction(fractions[i]) * usable);
		if (last && top >= last.top && top - last.top < minSpacingPx) {
			last.lastIndex = i;
			continue;
		}
		last = { top, firstIndex: i, lastIndex: i };
		ticks.push(last);
	}
	return ticks;
}

/** Where one hit's tick sits, in track pixels (for drawing the current hit on top). */
export function searchMarkerTop(
	fraction: number,
	trackPx: number,
	tickPx: number = SEARCH_MARKER_TICK_PX
): number {
	return Math.round(clampFraction(fraction) * Math.max(0, trackPx - tickPx));
}

/** Label for a tick's tooltip: `Match 3 of 37` or `Matches 3-5 of 37`. */
export function describeSearchMarker(tick: SearchMarkerTick, total: number): string {
	if (tick.firstIndex === tick.lastIndex) return `Match ${tick.firstIndex + 1} of ${total}`;
	return `Matches ${tick.firstIndex + 1}-${tick.lastIndex + 1} of ${total}`;
}

/**
 * Fractions for rendered boxes (a `Range` or an element) inside a DOM scroller.
 * Reads one rect per hit plus one for the scroller; callers measure on geometry
 * change, never per scroll frame.
 */
export function rectScrollFractions(
	targets: ReadonlyArray<{ getBoundingClientRect(): DOMRect }>,
	scroller: HTMLElement
): number[] {
	const height = scroller.scrollHeight;
	if (targets.length === 0 || !(height > 0)) return [];
	const originTop = scroller.getBoundingClientRect().top - scroller.scrollTop;
	return targets.map((target) =>
		clampFraction((target.getBoundingClientRect().top - originTop) / height)
	);
}

/**
 * 0-based line of each character offset in `text`, plus the text's line count.
 * `offsets` must be ascending, which is how every find reports them; one pass
 * over the text serves every hit.
 */
export function offsetLineIndices(
	text: string,
	offsets: readonly number[]
): { lines: number[]; totalLines: number } {
	let totalLines = 1;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) totalLines++;
	const lines: number[] = [];
	let line = 0;
	let cursor = 0;
	for (const offset of offsets) {
		const end = Math.min(Math.max(offset, cursor), text.length);
		for (; cursor < end; cursor++) if (text.charCodeAt(cursor) === 10) line++;
		lines.push(line);
	}
	return { lines, totalLines };
}

/**
 * Fractions for hits given as character offsets into a source text, by line.
 * For a surface that only mounts part of its content (a virtualized preview),
 * the line share is the best estimate of the hit's place in the full document.
 */
export function offsetLineFractions(text: string, offsets: readonly number[]): number[] {
	if (offsets.length === 0) return [];
	const { lines, totalLines } = offsetLineIndices(text, offsets);
	return lines.map((line) => (totalLines <= 1 ? 0 : line / totalLines));
}

/** The slice of a CodeMirror `EditorView` that `editorScrollFractions` reads. */
export interface ScrollFractionEditorView {
	state: { doc: { length: number } };
	scrollDOM: HTMLElement;
	documentTop: number;
	lineBlockAt(pos: number): { top: number };
}

/**
 * Fractions for hits given as document offsets in a CodeMirror 6 editor. CM6
 * only renders its viewport, but its height map knows (or estimates) where every
 * line sits, wrapped lines included, so this places off-screen hits without
 * reading the DOM per hit.
 */
export function editorScrollFractions(
	view: ScrollFractionEditorView,
	positions: readonly number[]
): number[] {
	const scroller = view.scrollDOM;
	const height = scroller.scrollHeight;
	if (positions.length === 0 || !(height > 0)) return [];
	// Where the document's top edge sits inside the scroller's content box.
	const docOffset = view.documentTop - scroller.getBoundingClientRect().top + scroller.scrollTop;
	const max = view.state.doc.length;
	return positions.map((pos) =>
		clampFraction((view.lineBlockAt(Math.min(Math.max(0, pos), max)).top + docOffset) / height)
	);
}

/**
 * Selector for the `<mark>` the markdown `searchHighlight` option wraps each hit
 * in (`utils/markdownConfig.ts`): every hit, or the one at `index`.
 */
export function searchMatchMarkSelector(index?: number): string {
	return index === undefined
		? 'mark.search-match[data-match-index]'
		: `mark.search-match[data-match-index="${index}"]`;
}

/**
 * Fractions for the hits a rendered markdown preview marked with `<mark
 * class="search-match">`, in `data-match-index` order (which is the counter's
 * order). Elements are read under `root`, measured against `scroller`.
 */
export function markScrollFractions(root: ParentNode, scroller: HTMLElement): number[] {
	const marks = Array.from(root.querySelectorAll<HTMLElement>(searchMatchMarkSelector()));
	marks.sort((a, b) => Number(a.dataset.matchIndex ?? 0) - Number(b.dataset.matchIndex ?? 0));
	return rectScrollFractions(marks, scroller);
}
