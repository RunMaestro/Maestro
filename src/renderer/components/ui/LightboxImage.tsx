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
	const { containerRef, zoom, dragging, transform, zoomIn, zoomOut, fitToView } = panZoom;
	const pressRef = useRef({ x: 0, y: 0 });
	const zoomed = zoom !== 1;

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
		pressRef.current = { x: e.clientX, y: e.clientY };
		// At the fitted size there is nothing to pan, so the browser's own
		// drag-the-image-out gesture keeps working.
		if (zoomed) panZoom.onMouseDown(e);
	};

	// A backdrop click closes the lightbox, and a pan that ends off the image
	// also arrives as a click here. Only a press that stayed put may close it.
	const handleStageClick = (e: React.MouseEvent) => {
		const moved = Math.hypot(e.clientX - pressRef.current.x, e.clientY - pressRef.current.y);
		if (zoomed && moved > DRAG_THRESHOLD) e.stopPropagation();
	};

	return (
		<>
			<div
				ref={containerRef}
				className="absolute inset-0 overflow-hidden"
				style={{ cursor: dragging ? 'grabbing' : zoomed ? 'grab' : undefined }}
				onMouseDown={handlePress}
				onClick={handleStageClick}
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
