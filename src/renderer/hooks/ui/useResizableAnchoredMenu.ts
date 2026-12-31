/**
 * useResizableAnchoredMenu - a portaled dropdown the user resizes, remembered
 * across restarts, that grows away from its trigger in whichever direction it
 * opened.
 *
 * The drag, the clamping and the memory are `useResizableModal`; the placement
 * is `pinMenu`. Height is a cap (`fitContentHeight`): a short list leaves no
 * empty band, and a long one scrolls. Give the scrolling child `min-h-0` and no
 * max height of its own, or the drag cannot reveal more of it.
 *
 *   const menu = useResizableAnchoredMenu(anchorRef, { resizeKey, defaultSize, ... });
 *   createPortal(
 *     <div ref={menu.menuRef} className="fixed flex flex-col overflow-hidden" style={menu.style}>
 *       ...
 *       <ResizeHandles contained {...menu.handleProps} />
 *       <ModalResizeGrip theme={theme} {...menu.gripProps} />
 *     </div>,
 *     document.body
 *   );
 */

import {
	useLayoutEffect,
	useState,
	type CSSProperties,
	type MouseEvent,
	type RefObject,
} from 'react';
import { useEventListener } from '../utils/useEventListener';
import { measureAnchor, type AnchorRect } from './useAnchoredMenuPosition';
import {
	useResizableModal,
	type ModalResizeCorner,
	type ModalResizeDirection,
	type UseResizableModalReturn,
} from './useResizableModal';
import { getViewportSize, type ModalResizeKey, type ModalSize } from '../../utils/modalSizing';
import { PINNED_MENU_MARGIN, pinMenu } from '../../utils/pinnedMenu';

export interface UseResizableAnchoredMenuOptions {
	/** Stable key the size is remembered under. */
	resizeKey: ModalResizeKey;
	defaultSize: ModalSize;
	minSize: ModalSize;
	placement: 'above' | 'below';
	align: 'start' | 'end';
	gap?: number;
	/** A selector for a container of the anchor the menu must not cover. */
	clearOf?: string;
}

export interface UseResizableAnchoredMenuReturn {
	menuRef: RefObject<HTMLDivElement>;
	style: CSSProperties;
	/** The two free edges. Spread onto `<ResizeHandles contained />`. */
	handleProps: Pick<UseResizableModalReturn, 'onResizeStart' | 'onResetSize' | 'canReset'> & {
		directions: readonly ModalResizeDirection[];
	};
	/**
	 * The free corner. Spread onto `<ModalResizeGrip />`: the edge handles only
	 * show on hover, so the grip is what tells the user the menu can be sized.
	 */
	gripProps: {
		corner: ModalResizeCorner;
		onResizeStart: (event: MouseEvent) => void;
		onReset: () => void;
		canReset: boolean;
	};
}

/** Stands in until the anchor is measured; the menu is transparent meanwhile. */
const UNMEASURED: AnchorRect = { left: 0, right: 0, top: 0, bottom: 0 };

export function useResizableAnchoredMenu(
	anchorRef: RefObject<HTMLElement | null>,
	{
		resizeKey,
		defaultSize,
		minSize,
		placement,
		align,
		gap = 6,
		clearOf,
	}: UseResizableAnchoredMenuOptions
): UseResizableAnchoredMenuReturn {
	const [viewport, setViewport] = useState(getViewportSize);
	useEventListener('resize', () => setViewport(getViewportSize()));

	const [anchor, setAnchor] = useState<AnchorRect | null>(() => measureAnchor(anchorRef, clearOf));
	// Again after layout: the anchor may mount in the same commit as the menu,
	// and it moves when the window is resized.
	useLayoutEffect(() => {
		setAnchor(measureAnchor(anchorRef, clearOf));
	}, [anchorRef, clearOf, viewport]);

	const pin = pinMenu({
		anchor: anchor ?? UNMEASURED,
		viewport,
		placement,
		align,
		gap,
		reserve: defaultSize,
		keepClear: !!clearOf,
	});
	const resize = useResizableModal({
		resizeKey,
		defaultSize,
		minSize,
		maxSize: anchor ? pin.room : undefined,
		viewportPadding: PINNED_MENU_MARGIN,
		anchor: pin.corner,
		fitContentHeight: true,
	});

	const [vertical, horizontal, corner] = pin.directions;

	return {
		menuRef: resize.modalRef,
		style: { ...resize.style, ...pin.style, opacity: anchor ? 1 : 0 },
		handleProps: {
			directions: [vertical, horizontal],
			onResizeStart: resize.onResizeStart,
			onResetSize: resize.onResetSize,
			canReset: resize.canReset,
		},
		gripProps: {
			corner,
			onResizeStart: (event) => resize.onResizeStart(corner, event),
			onReset: resize.onResetSize,
			canReset: resize.canReset,
		},
	};
}
