/**
 * ModalResizeGrip - an always-visible corner grip for a free-floating resizable
 * surface, bottom-right unless `corner` says otherwise. Double-click clears the
 * remembered size and snaps back to the declared default.
 *
 * NOT the primitive for modals: `Modal` resizes through `ResizeHandles`, which
 * offers all eight edges/corners. This grip exists for surfaces whose resize
 * math is corner-only - `FloatingMediaPlayer`, which grows from the
 * bottom-right, and dropdowns pinned by one corner (`PipelineSelector`, and the
 * model menu, which adds the two free edges). They would mis-resize if given the
 * other handles.
 * Reach for `ResizeHandles` unless you are in that situation.
 */

import type { ModalResizeCorner } from '../../hooks/ui/useResizableModal';
import type { Theme } from '../../types';

interface ModalResizeGripProps {
	/** Omit on surfaces that render without a theme; the grip falls back to a dim white. */
	theme?: Theme;
	/** Start a mouse-driven resize (the surface tracks window `mousemove`). */
	onResizeStart?: (e: React.MouseEvent) => void;
	/**
	 * Start a pointer-driven resize instead, for surfaces that drag through
	 * `usePointerDrag` (which needs the pointer id to capture). Takes precedence
	 * over `onResizeStart`.
	 */
	onResizePointerDown?: (e: React.PointerEvent<HTMLDivElement>) => void;
	onReset: () => void;
	/** True once the surface carries a user-chosen size, so reset does something */
	canReset: boolean;
	/** Accessible name, for surfaces that are not modals. */
	label?: string;
	/** The corner that moves, opposite the pinned one. */
	corner?: ModalResizeCorner;
}

/** The glyph is drawn for `se` and turned to face the other corners. */
const CORNER_STYLES: Record<ModalResizeCorner, { position: string; glyph: string }> = {
	se: { position: 'bottom-0 right-0 cursor-nwse-resize', glyph: '' },
	sw: { position: 'bottom-0 left-0 cursor-nesw-resize', glyph: 'rotate-90' },
	nw: { position: 'top-0 left-0 cursor-nwse-resize', glyph: 'rotate-180' },
	ne: { position: 'top-0 right-0 cursor-nesw-resize', glyph: '-rotate-90' },
};

export function ModalResizeGrip({
	theme,
	onResizeStart,
	onResizePointerDown,
	onReset,
	canReset,
	label = 'Resize modal',
	corner = 'se',
}: ModalResizeGripProps) {
	const { position, glyph } = CORNER_STYLES[corner];
	return (
		<div
			role="separator"
			aria-label={label}
			aria-orientation="horizontal"
			title={canReset ? 'Drag to resize, double-click to reset' : 'Drag to resize'}
			onMouseDown={onResizePointerDown ? undefined : onResizeStart}
			onPointerDown={onResizePointerDown}
			onDoubleClick={onReset}
			className={`absolute w-4 h-4 z-10 opacity-40 hover:opacity-100 transition-opacity ${position}`}
			data-testid="modal-resize-grip"
		>
			<svg viewBox="0 0 16 16" className={`w-4 h-4 ${glyph}`} aria-hidden="true">
				<path
					d="M15 6 L6 15 M15 11 L11 15"
					stroke={theme?.colors.textDim ?? 'rgba(255,255,255,0.5)'}
					strokeWidth="1.5"
					strokeLinecap="round"
					fill="none"
				/>
			</svg>
		</div>
	);
}

export default ModalResizeGrip;
