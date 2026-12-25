/**
 * LightboxImage - the pan/zoom image stage of a full-screen lightbox.
 *
 * Shared by LightboxModal (chat, group chat, wizard, and queued-message images)
 * and AutoRunLightbox. Their thumbnails show a zoom-in cursor, so the image they
 * open has to zoom like the file preview and the ZoomViewer do: wheel or pinch
 * about the cursor, `+` `-` `0`, the buttons, and drag to pan once zoomed.
 *
 * Render it FIRST in the lightbox root: it fills the root, and everything after
 * it draws on top. It is a component rather than a hook because `usePanZoom`
 * binds its wheel listener on mount, and AutoRunLightbox stays mounted while it
 * is closed and has no element to bind.
 */

import { useRef } from 'react';
import type React from 'react';
import { Maximize, ZoomIn, ZoomOut } from 'lucide-react';
import { usePanZoom } from '../../hooks/ui/usePanZoom';
import { useIsTopLayer } from '../../hooks/ui/useIsTopLayer';
import { useScaleShortcuts } from '../../hooks/ui/useScaleShortcuts';
import { useEventListener } from '../../hooks/utils/useEventListener';

/** Pointer travel, in pixels, past which a press is a drag and not a click. */
const DRAG_THRESHOLD = 4;

const CONTROL_CLASS =
	'text-white rounded-full p-2 hover:bg-white/20 transition-colors disabled:opacity-40';

interface LightboxImageProps {
	src: string;
	alt: string;
	/** The owning lightbox's `MODAL_PRIORITIES` entry: zoom keys stop while a layer is above it. */
	layerPriority: number;
}

export function LightboxImage({ src, alt, layerPriority }: LightboxImageProps) {
	const panZoom = usePanZoom({ resetKey: src });
	const { containerRef, zoom, fitted, dragging, transform, zoomIn, zoomOut, fitToView } = panZoom;
	// One press, from mousedown to mouseup: where it started, whether the view was
	// zoomed when it started, and whether the pointer ever travelled past the threshold.
	const pressRef = useRef({ x: 0, y: 0, pressing: false, wasZoomed: false, moved: false });
	// Set when a pan ends, so the click the browser fires on the common ancestor
	// (the lightbox root, which closes on click) is swallowed. Cleared on the next tick.
	const suppressClickRef = useRef(false);
	const zoomed = !fitted;

	useScaleShortcuts(
		{
			scale: zoom,
			adjustScale: (direction) => (direction > 0 ? zoomIn() : zoomOut()),
			resetScale: fitToView,
			canDecrease: panZoom.canZoomOut,
			canIncrease: panZoom.canZoomIn,
		},
		{ enabled: useIsTopLayer(layerPriority) }
	);

	const handlePress = (e: React.MouseEvent) => {
		// Only the primary button pans. Another button pressed during a pan must not
		// restart the press, or the pan's own click would close the lightbox.
		if (e.button !== 0) return;
		pressRef.current = {
			x: e.clientX,
			y: e.clientY,
			pressing: true,
			wasZoomed: zoomed,
			moved: false,
		};
		// At the fitted size there is nothing to pan, so the browser's own
		// drag-the-image-out gesture keeps working.
		if (zoomed) panZoom.onMouseDown(e);
	};

	// Watch the whole press on window, so a pan that wanders off the stage and
	// comes back still counts as a drag.
	useEventListener('mousemove', (event) => {
		const press = pressRef.current;
		if (!press.pressing || press.moved) return;
		const e = event as MouseEvent;
		if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > DRAG_THRESHOLD) press.moved = true;
	});

	useEventListener('mouseup', (event) => {
		if ((event as MouseEvent).button !== 0) return;
		const press = pressRef.current;
		if (!press.pressing) return;
		press.pressing = false;
		if (press.wasZoomed && press.moved) {
			suppressClickRef.current = true;
			// If no click follows (the release landed outside the window), drop the flag.
			setTimeout(() => {
				suppressClickRef.current = false;
			}, 0);
		}
	});

	// A pan that ends on the image, the toolbar, a nav button or the backdrop is
	// delivered as a click to a common ancestor, which would close the lightbox.
	// Capture on window so the click is stopped before any of them sees it.
	useEventListener(
		'click',
		(event) => {
			if (!suppressClickRef.current) return;
			suppressClickRef.current = false;
			event.stopPropagation();
			event.preventDefault();
		},
		{ capture: true }
	);

	return (
		<>
			<div
				ref={containerRef}
				className="absolute inset-0 overflow-hidden"
				style={{ cursor: dragging ? 'grabbing' : zoomed ? 'grab' : undefined }}
				onMouseDown={handlePress}
				data-testid="lightbox-stage"
			>
				<div
					className="absolute inset-0 flex items-center justify-center"
					style={{ transform, transformOrigin: 'center center' }}
				>
					<img
						src={src}
						alt={alt}
						className="max-w-[90%] max-h-[90%] rounded shadow-2xl"
						draggable={!zoomed}
						onMouseDown={(e) => {
							e.stopPropagation();
							handlePress(e);
						}}
						onClick={(e) => e.stopPropagation()}
						onDoubleClick={fitToView}
					/>
				</div>
			</div>

			<div
				className="absolute bottom-24 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1 rounded-full bg-black/60 px-2 py-1 backdrop-blur-sm select-none"
				onClick={(e) => e.stopPropagation()}
			>
				<button
					type="button"
					onClick={zoomOut}
					disabled={!panZoom.canZoomOut}
					className={CONTROL_CLASS}
					title="Zoom out (-)"
					aria-label="Zoom out"
				>
					<ZoomOut className="w-4 h-4" />
				</button>
				<span className="w-12 text-center font-mono text-xs text-white">
					{Math.round(zoom * 100)}%
				</span>
				<button
					type="button"
					onClick={zoomIn}
					disabled={!panZoom.canZoomIn}
					className={CONTROL_CLASS}
					title="Zoom in (+)"
					aria-label="Zoom in"
				>
					<ZoomIn className="w-4 h-4" />
				</button>
				<button
					type="button"
					onClick={fitToView}
					className={CONTROL_CLASS}
					title="Fit to window (0)"
					aria-label="Fit to window"
				>
					<Maximize className="w-4 h-4" />
				</button>
			</div>
		</>
	);
}
