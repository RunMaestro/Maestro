import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent as ReactMouseEvent, RefObject } from 'react';
import { useSettingsStore } from '../../stores/settingsStore';
import type { ModalResizeKey, ModalSize } from '../../utils/modalSizing';
import { clampModalSize, resolveModalSize } from '../../utils/modalSizing';
import { useEventListener } from '../utils/useEventListener';

export type ModalResizeDirection = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw';

/**
 * Which point of the surface stays put while it resizes.
 *
 * `center` is a modal: it is centered in the viewport, so growing it pushes
 * both edges outward and a dragged corner only keeps up with the cursor if the
 * box grows by twice the cursor delta.
 *
 * `top-left` is a surface pinned by its top-left corner - a dropdown under its
 * trigger, a popover. There the dragged corner moves 1:1 with the cursor. Such
 * a surface should expose only the `s`, `e` and `se` handles: dragging `n` or
 * `w` would have to move the anchor, which this hook does not do.
 * `bottom-left` pins a menu above its trigger and exposes `n`, `e` and `ne`.
 * `bottom-right` pins a menu above a right-aligned trigger (it opens leftward,
 * toward the space it has) and exposes `n`, `w` and `nw`.
 */
export type ModalResizeAnchor = 'center' | 'top-left' | 'bottom-left' | 'bottom-right';

export interface UseResizableModalOptions {
	resizeKey: ModalResizeKey;
	defaultSize: ModalSize;
	minSize?: Partial<ModalSize>;
	maxSize?: Partial<ModalSize>;
	enabled?: boolean;
	/** Let content set the height until a manual resize; resetting restores automatic growth. */
	autoHeight?: boolean;
	viewportPadding?: number;
	externalRef?: RefObject<HTMLDivElement>;
	/**
	 * How the frame grows under a drag.
	 *
	 * `center` (default) is for a centered dialog: it stays centered while it
	 * grows, so each edge only moves half of what the pointer does and the delta
	 * is doubled to keep the edge under the cursor.
	 *
	 * `top-left` is for a free-positioned window pinned by its top-left corner.
	 * Its origin does not move, so the delta applies 1:1 - doubling it there
	 * would make the frame race away from the pointer at twice its speed.
	 * `bottom-left` uses the same 1:1 deltas for a menu above its trigger;
	 * expose only `n`, `e` and `ne` handles so its bottom-left stays pinned.
	 * `bottom-right` is its mirror: `n`, `w` and `nw` keep the bottom-right pinned.
	 */
	anchor?: ModalResizeAnchor;
	/**
	 * Size the height to the content instead of filling a fixed box. The
	 * resolved height (the saved one, else the default, clamped to the viewport)
	 * becomes the most the surface may take: shorter content leaves no empty
	 * band under it, and taller content scrolls inside it. A drag sets that cap,
	 * so dragging past the content's height changes nothing on screen until the
	 * content grows into it. Width behaves as usual.
	 */
	fitContentHeight?: boolean;
}

export interface UseResizableModalReturn {
	modalRef: RefObject<HTMLDivElement>;
	size: ModalSize;
	isResizing: boolean;
	onResizeStart: (direction: ModalResizeDirection, event: ReactMouseEvent) => void;
	/** Forget this modal's remembered size and snap back to its declared default. */
	onResetSize: () => void;
	/** True when a size is actually remembered, so a reset would change something. */
	canReset: boolean;
	style: CSSProperties;
}

function nextSizeForDirection({
	direction,
	startSize,
	deltaX,
	deltaY,
	edgeScale,
}: {
	direction: ModalResizeDirection;
	startSize: ModalSize;
	deltaX: number;
	deltaY: number;
	/** 2 for a centered dialog (both edges move), 1 for a top-left-anchored one. */
	edgeScale: number;
}): ModalSize {
	// A centered surface moves both of its edges, so it has to grow by twice the
	// cursor delta to keep the dragged corner under the pointer. A top-left
	// anchored one only moves the dragged edge, so it tracks the cursor 1:1.
	let width = startSize.width;
	let height = startSize.height;

	if (direction.includes('e')) width += deltaX * edgeScale;
	if (direction.includes('w')) width -= deltaX * edgeScale;
	if (direction.includes('s')) height += deltaY * edgeScale;
	if (direction.includes('n')) height -= deltaY * edgeScale;

	return { width, height };
}

export function useResizableModal({
	resizeKey,
	defaultSize,
	minSize,
	maxSize,
	enabled = true,
	autoHeight = false,
	viewportPadding,
	externalRef,
	anchor = 'center',
	fitContentHeight = false,
}: UseResizableModalOptions): UseResizableModalReturn {
	const edgeScale = anchor === 'center' ? 2 : 1;
	const internalRef = useRef<HTMLDivElement>(null) as React.RefObject<HTMLDivElement>;
	const modalRef = externalRef ?? internalRef;
	const savedSize = useSettingsStore((state) => state.modalSizes[resizeKey]);
	const usesAutoHeight = autoHeight && savedSize === undefined;
	const setModalSize = useSettingsStore((state) => state.setModalSize);
	const resetModalSize = useSettingsStore((state) => state.resetModalSize);
	const [size, setSize] = useState<ModalSize>(() =>
		resolveModalSize({ savedSize, defaultSize, minSize, maxSize, viewportPadding })
	);
	const [isResizing, setIsResizing] = useState(false);
	const cleanupRef = useRef<(() => void) | null>(null);
	const defaultWidth = defaultSize.width;
	const defaultHeight = defaultSize.height;
	const minWidth = minSize?.width;
	const minHeight = minSize?.height;
	const maxWidth = maxSize?.width;
	const maxHeight = maxSize?.height;

	const clamp = useCallback(
		(next: ModalSize) =>
			clampModalSize(next, {
				minSize: { width: minWidth, height: minHeight },
				maxSize: { width: maxWidth, height: maxHeight },
				viewportPadding,
			}),
		[minWidth, minHeight, maxWidth, maxHeight, viewportPadding]
	);

	const applySize = useCallback(
		(next: ModalSize, fitHeight = false) => {
			const element = modalRef.current;
			if (!element) return;
			element.style.width = `${next.width}px`;
			if (fitContentHeight) {
				element.style.height = '';
				element.style.maxHeight = `${next.height}px`;
			} else {
				element.style.height = fitHeight ? 'auto' : `${next.height}px`;
			}
		},
		[modalRef, fitContentHeight]
	);

	// The size to show for the current viewport: the user's saved size (or the
	// default), clamped to what fits. Always derived from those two, never from
	// the size on screen, so a window that shrank and grew back restores it.
	const resolveForViewport = useCallback(
		() =>
			resolveModalSize({
				savedSize,
				defaultSize: { width: defaultWidth, height: defaultHeight },
				minSize: { width: minWidth, height: minHeight },
				maxSize: { width: maxWidth, height: maxHeight },
				viewportPadding,
			}),
		[
			defaultWidth,
			defaultHeight,
			maxWidth,
			maxHeight,
			minWidth,
			minHeight,
			savedSize,
			viewportPadding,
		]
	);

	useEffect(() => {
		if (!enabled) return;
		const next = resolveForViewport();
		setSize(next);
		applySize(next, usesAutoHeight);
	}, [applySize, enabled, resolveForViewport, usesAutoHeight]);

	// A viewport resize only re-fits the surface. It never writes settings: only
	// a drag is the user choosing a size. Persisting the clamped size here would
	// ratchet every modal down to the smallest window it was ever open in.
	useEventListener(
		'resize',
		() => {
			// Mid-drag the drag owns the size; it clamps on its own next move.
			if (!enabled || cleanupRef.current) return;
			const next = resolveForViewport();
			setSize(next);
			applySize(next, usesAutoHeight);
		},
		{ enabled }
	);

	useEffect(() => {
		return () => {
			cleanupRef.current?.();
		};
	}, []);

	const onResizeStart = useCallback(
		(direction: ModalResizeDirection, event: React.MouseEvent) => {
			if (!enabled) return;
			event.preventDefault();
			event.stopPropagation();

			// A previous drag may still have listeners attached if it never received
			// a mouseup (e.g. focus was lost mid-drag). Tear those down before wiring
			// up a new drag so they aren't orphaned for the life of the page.
			cleanupRef.current?.();

			const startX = event.clientX;
			const startY = event.clientY;
			// A content-fitted surface may sit shorter than its cap: start from the
			// height on screen, or a drag inward would first have to eat the gap.
			const shownHeight = modalRef.current?.offsetHeight ?? 0;
			// An auto-height surface has no fixed size yet: start from the box on
			// screen, so the first drag does not jump to the resolved default.
			const rect = usesAutoHeight ? modalRef.current?.getBoundingClientRect() : undefined;
			const startSize = clamp(
				rect
					? { width: rect.width || size.width, height: rect.height || size.height }
					: fitContentHeight && shownHeight > 0
						? { width: size.width, height: Math.min(size.height, shownHeight) }
						: size
			);
			setSize(startSize);
			setIsResizing(true);
			let currentSize = startSize;

			const commit = () => {
				setIsResizing(false);
				setSize(currentSize);
				setModalSize(resizeKey, currentSize);
				document.removeEventListener('mousemove', handleMouseMove);
				document.removeEventListener('mouseup', handleMouseUp);
				window.removeEventListener('blur', handleWindowBlur);
				cleanupRef.current = null;
			};

			const handleMouseMove = (moveEvent: MouseEvent) => {
				currentSize = clamp(
					nextSizeForDirection({
						direction,
						startSize,
						deltaX: moveEvent.clientX - startX,
						deltaY: moveEvent.clientY - startY,
						edgeScale,
					})
				);
				applySize(currentSize);
			};

			const handleMouseUp = () => {
				// Growing a modal means the cursor frequently ends up past its
				// pre-drag bounds by the time the button is released - i.e. over the
				// backdrop. Left alone, the browser then synthesizes a click there,
				// and since most modals close on a backdrop click, finishing a
				// resize would look identical to clicking outside and close the
				// modal the instant the drag ends. Swallow exactly that one click,
				// in the capture phase so it never reaches whatever is under the
				// cursor. The timeout is a safety net for the rare case no click
				// follows at all - `once` already removes it the moment one does.
				const suppressNextClick = (clickEvent: MouseEvent) => {
					clickEvent.stopPropagation();
					clickEvent.preventDefault();
				};
				document.addEventListener('click', suppressNextClick, { capture: true, once: true });
				setTimeout(() => document.removeEventListener('click', suppressNextClick, true), 0);
				commit();
			};

			// Safety net: if the window loses focus mid-drag (e.g. an alt-tab or a
			// native dialog stealing focus), the mouseup may never reach us. Commit
			// the in-progress size and tear down listeners instead of leaving the
			// drag "stuck".
			const handleWindowBlur = () => {
				commit();
			};

			cleanupRef.current = () => {
				document.removeEventListener('mousemove', handleMouseMove);
				document.removeEventListener('mouseup', handleMouseUp);
				window.removeEventListener('blur', handleWindowBlur);
			};

			document.addEventListener('mousemove', handleMouseMove);
			document.addEventListener('mouseup', handleMouseUp);
			window.addEventListener('blur', handleWindowBlur);
		},
		[
			applySize,
			clamp,
			edgeScale,
			enabled,
			fitContentHeight,
			modalRef,
			resizeKey,
			setModalSize,
			size,
			usesAutoHeight,
		]
	);

	// Clearing the saved size re-runs the resolve effect above, which recomputes
	// from defaultSize and rewrites the inline width/height - so this only has to
	// drop the stored entry.
	const onResetSize = useCallback(() => {
		if (!enabled) return;
		resetModalSize(resizeKey);
	}, [enabled, resetModalSize, resizeKey]);

	return {
		modalRef,
		size,
		isResizing,
		onResizeStart,
		onResetSize,
		canReset: enabled && savedSize !== undefined,
		style: fitContentHeight
			? { width: `${size.width}px`, maxWidth: '90vw', maxHeight: `${size.height}px` }
			: {
					width: `${size.width}px`,
					height: usesAutoHeight && !isResizing ? 'auto' : `${size.height}px`,
					maxWidth: '90vw',
					maxHeight: '90vh',
				},
	};
}
