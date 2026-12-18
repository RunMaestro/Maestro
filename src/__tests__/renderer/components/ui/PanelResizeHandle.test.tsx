/**
 * PanelResizeHandle: the drag strip on a pane's edge. It hands the
 * pointer-down to `useResizablePanel()`, resets on double-click when asked,
 * shows the theme accent while hovered or dragging, and keeps the
 * `.resize-handle` class the stylesheet (the coarse-pointer hit area, the
 * phone drawer rule) keys on.
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PanelResizeHandle } from '../../../../renderer/components/ui/PanelResizeHandle';
import { mockTheme } from '../../../helpers/mockTheme';

describe('PanelResizeHandle', () => {
	it('starts a resize on pointer down from the left edge', () => {
		const onResizeStart = vi.fn();
		render(
			<PanelResizeHandle
				theme={mockTheme}
				edge="left"
				isResizing={false}
				onResizeStart={onResizeStart}
				label="Resize the panel"
			/>
		);
		const handle = screen.getByRole('separator', { name: 'Resize the panel' });
		expect(handle).toHaveClass('resize-handle', 'cursor-col-resize', 'left-0', 'border-l-4');
		expect(handle).toHaveAttribute('aria-orientation', 'vertical');
		expect(handle).toHaveAttribute('title', 'Drag to resize.');

		fireEvent.pointerDown(handle);
		expect(onResizeStart).toHaveBeenCalledTimes(1);
	});

	it('resets on double-click when given onReset, and says so', () => {
		const onReset = vi.fn();
		render(
			<PanelResizeHandle
				theme={mockTheme}
				edge="right"
				isResizing={false}
				onResizeStart={vi.fn()}
				onReset={onReset}
				label="Resize the panel"
			/>
		);
		const handle = screen.getByRole('separator');
		expect(handle).toHaveClass('right-0', 'border-r-4');
		expect(handle).toHaveAttribute('title', 'Drag to resize. Double-click to reset.');

		fireEvent.doubleClick(handle);
		expect(onReset).toHaveBeenCalledTimes(1);
	});

	it('draws the accent line while a drag runs', () => {
		render(
			<PanelResizeHandle
				theme={mockTheme}
				edge="left"
				isResizing
				onResizeStart={vi.fn()}
				label="Resize the panel"
			/>
		);
		expect(screen.getByRole('separator')).toHaveStyle({
			borderColor: mockTheme.colors.accent,
		});
	});
});
