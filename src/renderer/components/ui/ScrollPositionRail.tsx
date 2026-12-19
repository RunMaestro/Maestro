/**
 * ScrollPositionRail - a thin line on the bottom edge of a horizontally
 * scrolling strip that shows which part of the strip is on screen.
 *
 * It is the quiet answer to "is there more past this edge?": the line spans the
 * visible share of the strip and sits where the view sits, so a gap at either
 * end of it means items are hidden on that side. It is drawn only while the
 * strip overflows, takes no pointer events, and is hidden from assistive tech
 * (it repeats what the scroll position already says).
 *
 * Render it as the LAST child of the scroll container, which must be a flex row:
 *
 * ```tsx
 * <div ref={stripRef} className="flex overflow-x-auto">
 *   <div ref={pinnedStartRef} className="sticky left-0">...</div>
 *   {items}
 *   <div ref={pinnedEndRef} className="sticky right-0">...</div>
 *   <ScrollPositionRail
 *     scrollRef={stripRef}
 *     insetStartRef={pinnedStartRef}
 *     insetEndRef={pinnedEndRef}
 *     color={theme.colors.accent}
 *   />
 * </div>
 * ```
 *
 * It anchors itself with a zero-width `sticky` box instead of asking for a
 * positioned wrapper around the scroller, for two reasons. The strip keeps its
 * own root element, and the rail lands in the strip's own paint order: above
 * the resting items, below anything the strip raises (an active tab, a pinned
 * control), so it never draws a line across the item the user is on.
 */

import { memo, useState, type RefObject } from 'react';
import { useScrollMeasure } from '../../hooks/ui/useScrollMeasure';

/** Height of the rail. */
const RAIL_THICKNESS_PX = 2;

/** The rail never gets shorter than this, however long the strip grows. */
const MIN_RAIL_LENGTH_PX = 24;

/** Resting opacity. Below full so an accent-colored rail reads as chrome, not as a selection. */
const RAIL_OPACITY = 0.8;

/**
 * Each end of the rail fades out over this length. A hard-ended accent line the
 * width of one item is exactly how a selected tab is underlined, and the rail
 * shrinks to about that width once a strip holds many items; tapered ends keep
 * it reading as a position, not as a selection.
 */
const RAIL_TAPER_PX = 24;

/** Absorbs fractional layout, so a strip that fits exactly does not draw a rail. */
const OVERFLOW_SLACK_PX = 1;

export interface ScrollRailAxis {
	/** Current scroll offset (`scrollLeft`). */
	scroll: number;
	/** Visible size of the container (`clientWidth`). */
	viewport: number;
	/** Total scrollable size (`scrollWidth`). */
	content: number;
	/** Width pinned over the leading edge (a sticky control), which hides content. */
	insetStart?: number;
	/** Width pinned over the trailing edge. */
	insetEnd?: number;
}

export interface ScrollRailGeometry {
	/** Gap from the viewport's leading edge to the rail's leading edge. */
	start: number;
	/** Length of the rail. */
	size: number;
	/** Gap from the rail's trailing edge to the viewport's trailing edge. */
	end: number;
}

/**
 * Where the rail sits, in viewport pixels, or `null` when nothing is hidden.
 *
 * The track is the part of the viewport NOT covered by pinned controls, because
 * that is the only part items can be seen through. Measuring against the whole
 * viewport would park the rail's ends underneath those controls, where the first
 * hidden item at either end moves it without anything on screen changing.
 */
export function computeScrollRail(axis: ScrollRailAxis): ScrollRailGeometry | null {
	const { scroll, viewport, content, insetStart = 0, insetEnd = 0 } = axis;
	const maxScroll = content - viewport;
	const track = viewport - insetStart - insetEnd;
	// Written as "not at least", so an unmeasured (NaN) container reads as no rail.
	if (!(maxScroll >= OVERFLOW_SLACK_PX) || !(track > 0)) return null;

	// The content that passes through the track is `track + maxScroll` long, and
	// `track` of it shows at a time.
	const size = Math.min(track, Math.max(MIN_RAIL_LENGTH_PX, (track * track) / (track + maxScroll)));
	const progress = Math.min(1, Math.max(0, scroll / maxScroll));
	const start = insetStart + (track - size) * progress;
	return { start, size, end: viewport - start - size };
}

/** The rail's fill: `color` along its length, fading to nothing at both ends. */
function railGradient(color: string, size: number): string {
	// A short rail keeps a solid middle third instead of becoming two fades.
	const taper = Math.min(RAIL_TAPER_PX, size / 3);
	return `linear-gradient(90deg, transparent, ${color} ${taper}px, ${color} calc(100% - ${taper}px), transparent)`;
}

interface RailState extends ScrollRailGeometry {
	/** False once the strip stops overflowing; the last geometry is kept so the rail fades out in place. */
	visible: boolean;
}

export interface ScrollPositionRailProps {
	/** The scroll container the rail is rendered inside. */
	scrollRef: RefObject<HTMLElement | null>;
	/** A control pinned over the strip's leading edge, if any. */
	insetStartRef?: RefObject<HTMLElement | null>;
	/** A control pinned over the strip's trailing edge, if any. */
	insetEndRef?: RefObject<HTMLElement | null>;
	color: string;
	/**
	 * Extra classes for the anchor. A strip that spaces its children with `gap`
	 * passes the matching negative margin, so the zero-width anchor does not add
	 * one more gap to the end of the row.
	 */
	className?: string;
}

export const ScrollPositionRail = memo(function ScrollPositionRail({
	scrollRef,
	insetStartRef,
	insetEndRef,
	color,
	className = '',
}: ScrollPositionRailProps) {
	const [rail, setRail] = useState<RailState | null>(null);

	useScrollMeasure(scrollRef, (element) => {
		const next = computeScrollRail({
			scroll: element.scrollLeft,
			viewport: element.clientWidth,
			content: element.scrollWidth,
			insetStart: insetStartRef?.current?.offsetWidth,
			insetEnd: insetEndRef?.current?.offsetWidth,
		});
		setRail((previous) => {
			if (!next) return previous?.visible ? { ...previous, visible: false } : previous;
			const unchanged =
				previous?.visible && previous.size === next.size && previous.end === next.end;
			return unchanged ? previous : { ...next, visible: true };
		});
	});

	return (
		// z-[2]: the rail runs through the strip's items, including an active
		// item that raises itself to z-index 1 (the active tab chip), and stays
		// under the controls pinned over the edges (z-index 5).
		<div
			aria-hidden="true"
			data-scroll-rail-anchor
			className={`sticky right-0 z-[2] w-0 shrink-0 self-stretch pointer-events-none ${className}`}
		>
			{rail && (
				<div
					data-scroll-rail={rail.visible ? 'shown' : 'hidden'}
					className="absolute bottom-0 right-0 transition-opacity duration-150"
					style={{
						height: RAIL_THICKNESS_PX,
						width: rail.size,
						// A transform, not `right`: scrolling moves the rail every frame, and
						// a transform does that without a layout.
						transform: `translateX(${-rail.end}px)`,
						backgroundImage: railGradient(color, rail.size),
						opacity: rail.visible ? RAIL_OPACITY : 0,
					}}
				/>
			)}
		</div>
	);
});
