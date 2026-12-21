/**
 * Tests for useSidePanelFit: on a web-desktop screen too small for both side
 * panels beside the main panel, only one stays open.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useSidePanelFit } from '../../../../renderer/hooks/ui/useSidePanelFit';
import { useUIStore } from '../../../../renderer/stores/uiStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { isWebDesktop } from '../../../../renderer/utils/runtimeContext';

vi.mock('../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => true),
	isElectronDesktop: vi.fn(() => false),
}));

const originalInnerWidth = window.innerWidth;
function setViewport(width: number, notify = false) {
	Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
	if (notify) act(() => void window.dispatchEvent(new Event('resize')));
}
const panels = () => {
	const s = useUIStore.getState();
	return { left: s.leftSidebarOpen, right: s.rightPanelOpen };
};

describe('useSidePanelFit', () => {
	beforeEach(() => {
		vi.mocked(isWebDesktop).mockReturnValue(true);
		useSettingsStore.setState({ leftSidebarWidth: 600 });
		useUIStore.setState({ leftSidebarOpen: true, leftSidebarHidden: false, rightPanelOpen: false });
	});

	afterEach(() => setViewport(originalInnerWidth));

	// Both panels are columns only at 1200px and up (below that the Right Bar is
	// a drawer). A 600px Left Bar, the 300px main floor and the 360px Right Bar
	// need 1260px.
	describe('on a screen too small for both columns (1200px, a 600px Left Bar)', () => {
		beforeEach(() => setViewport(1200));

		it('folds the Left Bar when the Right Bar opens', () => {
			renderHook(() => useSidePanelFit(false));
			act(() => useUIStore.getState().setRightPanelOpen(true));
			expect(panels()).toEqual({ left: false, right: true });
		});

		it('closes the Right Bar when the Left Bar opens', () => {
			useUIStore.setState({ leftSidebarOpen: false, rightPanelOpen: true });
			renderHook(() => useSidePanelFit(false));
			act(() => useUIStore.getState().setLeftSidebarOpen(true));
			expect(panels()).toEqual({ left: true, right: false });
		});

		it('closes the Right Bar when the page loads with both open', () => {
			useUIStore.setState({ rightPanelOpen: true });
			renderHook(() => useSidePanelFit(false));
			expect(panels()).toEqual({ left: true, right: false });
		});

		it('leaves a hidden Left Bar and an open Right Bar alone', () => {
			useUIStore.setState({ leftSidebarHidden: true, rightPanelOpen: true });
			renderHook(() => useSidePanelFit(false));
			expect(useUIStore.getState().rightPanelOpen).toBe(true);
		});
	});

	describe('on a screen with room (1440px)', () => {
		beforeEach(() => setViewport(1440));

		it('keeps both panels open', () => {
			renderHook(() => useSidePanelFit(false));
			act(() => useUIStore.getState().setRightPanelOpen(true));
			expect(panels()).toEqual({ left: true, right: true });
		});

		it('closes the Right Bar when the window narrows and the room goes away', () => {
			useUIStore.setState({ rightPanelOpen: true });
			renderHook(() => useSidePanelFit(false));
			expect(panels()).toEqual({ left: true, right: true });
			setViewport(1200, true);
			expect(panels()).toEqual({ left: true, right: false });
		});

		it('closes the Right Bar when the Left Bar is dragged too wide for both', () => {
			useUIStore.setState({ rightPanelOpen: true });
			renderHook(() => useSidePanelFit(false));
			act(() => useSettingsStore.setState({ leftSidebarWidth: 800 }));
			expect(panels()).toEqual({ left: true, right: false });
		});
	});

	describe('where the rule does not apply', () => {
		it('does nothing in the desktop app', () => {
			setViewport(1200);
			useUIStore.setState({ rightPanelOpen: true });
			vi.mocked(isWebDesktop).mockReturnValue(false);
			renderHook(() => useSidePanelFit(false));
			expect(panels()).toEqual({ left: true, right: true });
		});

		it('keeps the Left Bar column open while the Right Bar is a drawer (iPad, 820pt and 1133pt)', () => {
			// The drawer floats over the main panel, so it takes no room from the
			// row. Folding the Left Bar here lost it every time the drawer opened.
			useSettingsStore.setState({ leftSidebarWidth: 256 });
			for (const width of [820, 1133]) {
				setViewport(width);
				useUIStore.setState({ leftSidebarOpen: true, rightPanelOpen: false });
				const { unmount } = renderHook(() => useSidePanelFit(true));
				act(() => useUIStore.getState().setRightPanelOpen(true));
				expect(panels()).toEqual({ left: true, right: true });
				unmount();
			}
		});
	});
});
