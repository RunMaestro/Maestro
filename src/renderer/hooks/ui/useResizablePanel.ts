/**
 * useResizablePanel - Shared drag-to-resize logic for sidebar/panel components.
 *
 * Uses direct DOM manipulation during drag for performance (avoids ~60 re-renders/sec),
 * committing React state and persisting to settings only on pointer up.
 * Disables CSS transitions during drag to prevent animation fighting with DOM updates.
 *
 * Uses Pointer Events (not mouse events) so the drag works with touch and pen as
 * well as a mouse. The handle captures the pointer on down, so the drag keeps
 * tracking even when the pointer leaves the thin handle. Pair the returned
 * `onResizeStart` with `touch-action: none` on the handle so the browser does
 * not hijack the gesture as a scroll/pan on touch.
 */

import { useRef, useState, useCallback, useEffect } from 'react';

export interface UseResizablePanelOptions {
	/** Current width from React state */
	width: number;
	/** Min allowed width in px */
	minWidth: number;
	/** Max allowed width in px */
	maxWidth: number;
	/**
	 * Commits the width on pointer up. It owns persistence too (a store action,
	 * or `usePersistedPanelWidth`); this hook never writes a setting itself.
	 */
	setWidth: (w: number) => void;
	/** 'left' = left sidebar (drag right to widen), 'right' = right panel (drag left to widen) */
	side: 'left' | 'right';
	/** Optional external ref when the container ref is owned by a parent component */
	externalRef?: React.RefObject<HTMLDivElement>;
	/**
	 * A custom property to keep in step with the width during the drag, for a
	 * panel whose `width` the stylesheet owns in some layouts (a side panel as a
	 * drawer: see `SIDE_PANEL_WIDTH_CSS_VAR`). The component sets the same
	 * property from state in its `style`.
	 */
	widthCssVar?: string;
}

export interface UseResizablePanelReturn {
	/** Attach to the resizable container div */
	panelRef: React.RefObject<HTMLDivElement>;
	/** True while actively dragging - use to disable CSS transitions */
	isResizing: boolean;
	/** onPointerDown handler for the resize handle (mouse, touch, and pen) */
	onResizeStart: (e: React.PointerEvent) => void;
	/** CSS class string for width transitions (disabled during drag) */
	transitionClass: string;
}

export function useResizablePanel({
	width,
	minWidth,
	maxWidth,
	setWidth,
	side,
	externalRef,
	widthCssVar,
}: UseResizablePanelOptions): UseResizablePanelReturn {
	const internalRef = useRef<HTMLDivElement>(null) as React.RefObject<HTMLDivElement>;
	const panelRef = externalRef ?? internalRef;
	const [isResizing, setIsResizing] = useState(false);

	// Cleanup listeners on unmount (safety net for mid-drag unmount)
	const cleanupRef = useRef<(() => void) | null>(null);
	useEffect(() => {
		return () => {
			cleanupRef.current?.();
		};
	}, []);

	const onResizeStart = useCallback(
		(e: React.PointerEvent) => {
			e.preventDefault();
			setIsResizing(true);
			const startX = e.clientX;
			// Start from the width the panel HAS, which is less than the stored one
			// whenever the layout is squeezing it (two wide panels on a small
			// screen, a width picked in the other orientation). Starting from the
			// stored number made the grip dead until the finger had travelled the
			// whole difference, and a panel squeezed below its own minimum could
			// not be moved at all.
			const renderedAtStart = panelRef.current?.getBoundingClientRect().width ?? 0;
			const startWidth = renderedAtStart > 0 && renderedAtStart < width ? renderedAtStart : width;
			let currentWidth = startWidth;

			// Capture the pointer on the handle so the drag keeps tracking even when
			// the pointer slides off the thin handle. Captured pointer events are
			// dispatched to this element, so we listen on it rather than document.
			const handle = e.currentTarget as HTMLElement;
			const pointerId = e.pointerId;
			try {
				handle.setPointerCapture(pointerId);
			} catch {
				// setPointerCapture can throw if the pointer is already released; the
				// drag still works via the listeners below, so ignore.
			}

			const handlePointerMove = (moveEvent: PointerEvent) => {
				const delta = side === 'left' ? moveEvent.clientX - startX : startX - moveEvent.clientX;
				currentWidth = Math.round(Math.max(minWidth, Math.min(maxWidth, startWidth + delta)));
				if (panelRef.current) {
					panelRef.current.style.width = `${currentWidth}px`;
					if (widthCssVar) panelRef.current.style.setProperty(widthCssVar, `${currentWidth}px`);
				}
			};

			const cleanup = () => {
				handle.removeEventListener('pointermove', handlePointerMove);
				handle.removeEventListener('pointerup', handlePointerUp);
				handle.removeEventListener('pointercancel', handlePointerUp);
				try {
					handle.releasePointerCapture(pointerId);
				} catch {
					// Already released (e.g. pointercancel); nothing to do.
				}
				cleanupRef.current = null;
			};

			const handlePointerUp = () => {
				setIsResizing(false);
				// Commit what the user SAW, not what the finger asked for. The layout
				// can refuse part of a drag (the main panel's floor squeezes a column,
				// a drawer stops at its viewport cap), and committing the larger
				// number left the next drag starting from a width the panel never
				// had: nothing moved until the finger had crossed the whole gap, which
				// reads as a dead grip. A panel that is not laid out measures 0 and
				// keeps the requested width.
				const rendered = panelRef.current?.getBoundingClientRect().width ?? 0;
				if (rendered > 0 && rendered < currentWidth) {
					currentWidth = Math.max(minWidth, Math.round(rendered));
				}
				setWidth(currentWidth);
				cleanup();
			};

			cleanupRef.current = cleanup;

			handle.addEventListener('pointermove', handlePointerMove);
			handle.addEventListener('pointerup', handlePointerUp);
			handle.addEventListener('pointercancel', handlePointerUp);
		},
		[width, minWidth, maxWidth, setWidth, side, widthCssVar]
	);

	const transitionClass = isResizing ? 'transition-none' : 'transition-[width] duration-150';

	return { panelRef, isResizing, onResizeStart, transitionClass };
}
