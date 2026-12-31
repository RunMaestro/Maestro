/**
 * Where a RESIZABLE dropdown hangs, as a corner that never moves.
 *
 * `useAnchoredMenuPosition` places a menu by its top-left corner, computed from
 * its measured size. That is wrong for a menu the user drags bigger while it
 * opens upward: every pixel of new height would have to move `top` as well. So
 * this pins the corner nearest the trigger with the matching CSS edges
 * (`bottom`/`right` where needed) and the browser grows the menu away from it.
 */

import type {
	ModalResizeAnchor,
	ModalResizeCorner,
	ModalResizeDirection,
} from '../hooks/ui/useResizableModal';
import type { ModalSize, ModalViewport } from './modalSizing';

/** Gap kept between the menu and the window's edges. */
export const PINNED_MENU_MARGIN = 8;

/** With a container to keep clear of, the least height the menu is given anyway. */
const MIN_CLEAR_HEIGHT = 120;

export interface PinnedMenuInput {
	anchor: { left: number; right: number; top: number; bottom: number };
	viewport: ModalViewport;
	placement: 'above' | 'below';
	align: 'start' | 'end';
	gap: number;
	/** Room the menu needs. The corner slides along the window's edge to make it. */
	reserve: ModalSize;
	/** Never slide over the anchor vertically: a short menu beats a covered one. */
	keepClear?: boolean;
}

export interface PinnedMenu {
	corner: Exclude<ModalResizeAnchor, 'center'>;
	/** The two CSS edges that hold the corner in place. */
	style: { left?: number; right?: number; top?: number; bottom?: number };
	/** The most the menu may grow to from that corner. */
	room: ModalSize;
	/** The handles that move away from the pinned corner: its two edges, then the free corner. */
	directions: readonly [ModalResizeDirection, ModalResizeDirection, ModalResizeCorner];
}

/**
 * Room on one axis from a pinned edge to the far side of the window, less the
 * margins. `offset` is the distance from the window's edge the menu grows away
 * from; it gives way until `reserve` fits, and never goes under the margin.
 */
function pinEdge(offset: number, span: number, reserve: number): { offset: number; room: number } {
	const furthest = span - PINNED_MENU_MARGIN - reserve;
	const pinned = Math.max(PINNED_MENU_MARGIN, Math.min(offset, furthest));
	return { offset: pinned, room: Math.max(0, span - PINNED_MENU_MARGIN - pinned) };
}

export function pinMenu({
	anchor,
	viewport,
	placement,
	align,
	gap,
	reserve,
	keepClear = false,
}: PinnedMenuInput): PinnedMenu {
	const above = placement === 'above';
	const fromLeft = align === 'start';

	const x = pinEdge(
		fromLeft ? anchor.left : viewport.width - anchor.right,
		viewport.width,
		reserve.width
	);
	const y = pinEdge(
		above ? viewport.height - anchor.top + gap : anchor.bottom + gap,
		viewport.height,
		keepClear ? MIN_CLEAR_HEIGHT : reserve.height
	);

	const vertical = above ? 'n' : 's';
	const horizontal = fromLeft ? 'e' : 'w';
	return {
		corner: `${above ? 'bottom' : 'top'}-${fromLeft ? 'left' : 'right'}`,
		style: {
			[fromLeft ? 'left' : 'right']: x.offset,
			[above ? 'bottom' : 'top']: y.offset,
		},
		room: { width: x.room, height: y.room },
		directions: [vertical, horizontal, `${vertical}${horizontal}`],
	};
}
