/**
 * PanelResizeHandle - the draggable edge of a pane the user can resize.
 *
 * Sits on one edge of a `relative` pane and feeds `useResizablePanel`. It draws
 * nothing until the pointer is over it or a drag is running, then shows a line
 * in the theme accent. Double-click restores the default width when the caller
 * passes `onReset`.
 *
 * Usage:
 * ```tsx
 * const { width, setWidth, reset } = usePersistedPanelWidth(KEY, bounds);
 * const { panelRef, isResizing, onResizeStart } = useResizablePanel({
 *   width, setWidth, side: 'right', minWidth, maxWidth,
 * });
 * <section ref={panelRef} className="relative" style={{ width }}>
 *   <PanelResizeHandle theme={theme} edge="left" isResizing={isResizing}
 *     onResizeStart={onResizeStart} onReset={reset} label="Resize preview" />
 * </section>
 * ```
 */

import { useState } from 'react';
import type { PointerEvent } from 'react';
import type { Theme } from '../../types';

export interface PanelResizeHandleProps {
	theme: Theme;
	/** Which edge of the pane the handle sits on. */
	edge: 'left' | 'right';
	/** True while the drag runs (from `useResizablePanel`). */
	isResizing: boolean;
	/** `onResizeStart` from `useResizablePanel`. */
	onResizeStart: (e: PointerEvent) => void;
	/** Double-click handler that restores the default width. */
	onReset?: () => void;
	/** Accessible name, e.g. "Resize filters". */
	label: string;
	testId?: string;
}

export function PanelResizeHandle({
	theme,
	edge,
	isResizing,
	onResizeStart,
	onReset,
	label,
	testId,
}: PanelResizeHandleProps) {
	const [hovered, setHovered] = useState(false);
	const lineColor = isResizing || hovered ? theme.colors.accent : 'transparent';
	return (
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label={label}
			title={onReset ? 'Drag to resize. Double-click to reset.' : 'Drag to resize.'}
			data-testid={testId}
			// touch-none: without it a touch drag is taken by the browser as a pan.
			// `.resize-handle` (index.css) widens the hit area under a coarse pointer
			// and hides a side panel's handle where that panel is a drawer.
			className={`resize-handle absolute top-0 h-full w-3 cursor-col-resize touch-none z-20 ${
				edge === 'left' ? 'left-0 border-l-4' : 'right-0 border-r-4'
			} ${isResizing ? '' : 'transition-colors'}`}
			style={{ borderColor: lineColor }}
			onPointerDown={onResizeStart}
			onDoubleClick={onReset}
			onMouseEnter={() => setHovered(true)}
			onMouseLeave={() => setHovered(false)}
		/>
	);
}
