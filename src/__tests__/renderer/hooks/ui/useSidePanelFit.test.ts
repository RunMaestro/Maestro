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
		useSettingsStore.setState({ leftSidebarWidth: 256 });
		useUIStore.setState({ leftSidebarOpen: true, leftSidebarHidden: false, rightPanelOpen: false });
	});

	afterEach(() => setViewport(originalInnerWidth));

	describe('on a screen too small for both (upright iPad Air, 820pt)', () => {
		beforeEach(() => setViewport(820));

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

	describe('on a screen with room (iPad mini on its side, 1133pt)', () => {
		beforeEach(() => setViewport(1133));

		it('keeps both panels open', () => {
			renderHook(() => useSidePanelFit(false));
			act(() => useUIStore.getState().setRightPanelOpen(true));
			expect(panels()).toEqual({ left: true, right: true });
		});

		it('closes the Right Bar when the device rotates and the room goes away', () => {
			useUIStore.setState({ rightPanelOpen: true });
			renderHook(() => useSidePanelFit(false));
			expect(panels()).toEqual({ left: true, right: true });
			setViewport(820, true);
			expect(panels()).toEqual({ left: true, right: false });
		});

		it('closes the Right Bar when the Left Bar is dragged too wide for both', () => {
			useUIStore.setState({ rightPanelOpen: true });
			renderHook(() => useSidePanelFit(false));
			act(() => useSettingsStore.setState({ leftSidebarWidth: 600 }));
			expect(panels()).toEqual({ left: true, right: false });
		});
	});

	describe('where the rule does not apply', () => {
		beforeEach(() => {
			setViewport(820);
			useUIStore.setState({ rightPanelOpen: true });
		});

		it('does nothing in the desktop app', () => {
			vi.mocked(isWebDesktop).mockReturnValue(false);
			renderHook(() => useSidePanelFit(false));
			expect(panels()).toEqual({ left: true, right: true });
		});

		it('does nothing at drawer widths, which have their own exclusion', () => {
			renderHook(() => useSidePanelFit(true));
			expect(panels()).toEqual({ left: true, right: true });
		});
	});
});
