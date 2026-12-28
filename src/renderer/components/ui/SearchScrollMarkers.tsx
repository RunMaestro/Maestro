/**
 * SearchScrollMarkers - find hits drawn as ticks on a scroller's scrollbar.
 *
 * Every in-content find in the app mounts this beside its scroller while the
 * find bar is open. Each hit gets a tick on the scrollbar track at the height
 * the thumb reaches when that hit is on screen, the current hit in the accent
 * color on top, so the user sees at a glance how many hits there are and where
 * they cluster. Clicking a tick makes its hit the current one, which runs the
 * surface's own jump-to-match (the same code the Up/Down buttons run).
 *
 * Render it as a SIBLING of the scroller, never inside it: anything inside a
 * scroller scrolls with the content. It positions itself over the scroller's
 * scrollbar from measured geometry, so the only requirement is a positioned
 * ancestor (any `relative` wrapper around the scroller):
 *
 * ```tsx
 * <div className="relative">
 *   <div ref={scrollRef} className="overflow-y-auto">...</div>
 *   {searchOpen && (
 *     <SearchScrollMarkers
 *       scrollRef={scrollRef}
 *       matchCount={total}
 *       currentIndex={current}
 *       revision={matchesRevision}
 *       measure={(scroller) => rectScrollFractions(rangesRef.current, scroller)}
 *       onSelect={goToMatch}
 *       matchColor={theme.colors.warning}
 *       currentColor={theme.colors.accent}
 *     />
 *   )}
 * </div>
 * ```
 *
 * `measure` is called only when the hits change (`revision`, `matchCount`) or
 * the scroller's content height or width changes, never per scroll frame: a
 * long find can hold thousands of hits and each one costs a rect read.
 *
 * A tick swallows its own mousedown so a click leaves keyboard focus in the find
 * field, where the user keeps typing or presses Enter for the next hit.
 */

import { memo, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useScrollMeasure } from '../../hooks/ui/useScrollMeasure';
import { useStableCallback } from '../../hooks/utils/useStableCallback';
import {
	SEARCH_MARKER_TICK_PX,
	bucketSearchMarkers,
	describeSearchMarker,
	searchMarkerTop,
} from '../../utils/searchScrollMarkers';

/** Width used when the scroller draws no scrollbar of its own (overlay or hidden). */
const FALLBACK_RULER_WIDTH_PX = 6;

/** Extra clickable height above and below a 2px tick. */
const TICK_HIT_PAD_PX = 2;

/** The current hit is drawn a little taller so it reads over the resting ticks. */
const CURRENT_TICK_PX = 3;

/** Absorbs fractional layout, so content that fits exactly draws no ruler. */
const OVERFLOW_SLACK_PX = 1;

export interface SearchScrollMarkersProps {
	/** The scroller whose scrollbar carries the ticks. */
	scrollRef: RefObject<HTMLElement | null>;
	/** Number of hits the find bar counts. Nothing is drawn at 0. */
	matchCount: number;
	/** 0-based index of the current hit, or -1 for none. */
	currentIndex: number;
	/**
	 * Each hit's place as a fraction (0-1) of the scroller's content height,
	 * index-aligned with the find bar's counter. See `rectScrollFractions()` and
	 * `offsetLineFractions()` in `utils/searchScrollMarkers.ts`.
	 */
	measure: (scroller: HTMLElement) => readonly number[];
	/** Any value that changes when the hits do (a new query, new content). */
	revision?: unknown;
	/** Make this hit the current one (and jump to it). */
	onSelect: (index: number) => void;
	/** Resting tick color. Use the same color the hits are highlighted in. */
	matchColor: string;
	/** Current hit tick color. */
	currentColor: string;
	/**
	 * For a scroller this document cannot measure (a browser tab's guest page):
	 * whether its content overflows. Omit for a DOM scroller, which is measured.
	 */
	contentOverflows?: boolean;
	/** Ruler width in px, for the same case. Omit to match the scroller's own scrollbar. */
	rulerWidth?: number;
}

interface RulerLayout {
	top: number;
	left: number;
	width: number;
	height: number;
}

function sameLayout(a: RulerLayout | null, b: RulerLayout | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height;
}

export const SearchScrollMarkers = memo(function SearchScrollMarkers({
	scrollRef,
	matchCount,
	currentIndex,
	measure,
	revision,
	onSelect,
	matchColor,
	currentColor,
	contentOverflows,
	rulerWidth,
}: SearchScrollMarkersProps) {
	const rulerRef = useRef<HTMLDivElement>(null);
	const [layout, setLayout] = useState<RulerLayout | null>(null);
	const [fractions, setFractions] = useState<readonly number[]>([]);
	// What the last `measure` call saw. Hits are re-measured only when one of
	// these moves, so a scroll (which moves none of them) stays one cheap read.
	const measuredKeyRef = useRef('');

	// Stable identity that always reads the newest props, so the effect below
	// re-measures on the values it lists and not on every render.
	const runMeasure = useStableCallback((scroller: HTMLElement) => {
		const ruler = rulerRef.current;
		const parent = ruler?.offsetParent as HTMLElement | null | undefined;
		if (
			matchCount <= 0 ||
			!ruler ||
			!parent ||
			!(contentOverflows ?? scroller.scrollHeight > scroller.clientHeight + OVERFLOW_SLACK_PX)
		) {
			setLayout((prev) => (prev === null ? prev : null));
			return;
		}

		const key = `${matchCount}|${scroller.scrollHeight}|${scroller.clientWidth}`;
		if (key !== measuredKeyRef.current) {
			measuredKeyRef.current = key;
			setFractions(measure(scroller));
		}

		const style = getComputedStyle(scroller);
		const borderTop = parseFloat(style.borderTopWidth) || 0;
		const borderRight = parseFloat(style.borderRightWidth) || 0;
		const borderLeft = parseFloat(style.borderLeftWidth) || 0;
		const scrollbar = scroller.offsetWidth - scroller.clientWidth - borderLeft - borderRight;
		const width =
			rulerWidth && rulerWidth > 0
				? Math.round(rulerWidth)
				: scrollbar > 0
					? scrollbar
					: FALLBACK_RULER_WIDTH_PX;

		const box = scroller.getBoundingClientRect();
		const origin = parent.getBoundingClientRect();
		const next: RulerLayout = {
			top: Math.round(box.top - origin.top - parent.clientTop + parent.scrollTop + borderTop),
			left: Math.round(
				box.right - origin.left - parent.clientLeft + parent.scrollLeft - borderRight - width
			),
			width,
			height: scroller.clientHeight,
		};
		setLayout((prev) => (sameLayout(prev, next) ? prev : next));
	});

	const scroller = useScrollMeasure(scrollRef, runMeasure);

	// New hits (or new content under the same count) re-measure now, without
	// waiting for the scroller's box to move.
	useEffect(() => {
		measuredKeyRef.current = '';
		if (scroller) runMeasure(scroller);
	}, [scroller, runMeasure, revision, matchCount, contentOverflows, rulerWidth]);

	const ticks = useMemo(
		() => (layout ? bucketSearchMarkers(fractions, layout.height) : []),
		[fractions, layout]
	);

	const currentTop =
		layout && currentIndex >= 0 && currentIndex < fractions.length
			? searchMarkerTop(fractions[currentIndex], layout.height, CURRENT_TICK_PX)
			: null;

	return (
		<div
			ref={rulerRef}
			data-testid="search-scroll-markers"
			aria-hidden="true"
			className="pointer-events-none"
			style={{
				position: 'absolute',
				zIndex: 5,
				top: layout?.top ?? 0,
				left: layout?.left ?? 0,
				width: layout?.width ?? 0,
				height: layout?.height ?? 0,
				visibility: layout ? 'visible' : 'hidden',
			}}
		>
			{ticks.map((tick) => (
				<div
					key={tick.firstIndex}
					data-testid="search-scroll-marker"
					data-match-index={tick.firstIndex}
					title={describeSearchMarker(tick, matchCount)}
					className="pointer-events-auto cursor-pointer"
					onMouseDown={(e) => {
						e.preventDefault();
						e.stopPropagation();
					}}
					onClick={(e) => {
						e.stopPropagation();
						onSelect(tick.firstIndex);
					}}
					style={{
						position: 'absolute',
						left: 0,
						right: 0,
						top: tick.top - TICK_HIT_PAD_PX,
						height: SEARCH_MARKER_TICK_PX + TICK_HIT_PAD_PX * 2,
						padding: `${TICK_HIT_PAD_PX}px 1px`,
						backgroundClip: 'content-box',
						backgroundColor: matchColor,
						opacity: 0.85,
					}}
				/>
			))}
			{currentTop !== null && (
				<div
					data-testid="search-scroll-marker-current"
					style={{
						position: 'absolute',
						left: 0,
						right: 0,
						top: currentTop,
						height: CURRENT_TICK_PX,
						backgroundColor: currentColor,
						borderRadius: 1,
					}}
				/>
			)}
		</div>
	);
});
