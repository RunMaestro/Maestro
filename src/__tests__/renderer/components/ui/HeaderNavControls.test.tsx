import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { HeaderNavControls } from '../../../../renderer/components/ui/HeaderNavControls';
import { useNavHistoryStore } from '../../../../renderer/stores/navHistoryStore';
import type { Theme } from '../../../../renderer/types';

const mockTheme = {
	id: 'test-dark',
	name: 'Test Dark',
	mode: 'dark',
	colors: {
		bgMain: '#0b0b0f',
		bgSidebar: '#121218',
		bgActivity: '#1a1a22',
		textMain: '#f4f4f6',
		textDim: '#9a9aa6',
		accent: '#8b5cf6',
		accentDim: '#6d28d9',
		accentText: '#c4b5fd',
		accentForeground: '#ffffff',
		border: '#2a2a35',
		success: '#22c55e',
		warning: '#f59e0b',
		error: '#ef4444',
	},
} as Theme;

describe('HeaderNavControls', () => {
	beforeEach(() => {
		useNavHistoryStore.setState({
			canGoBack: false,
			canGoForward: false,
			onNavBack: null,
			onNavForward: null,
		});
	});

	it('disables Back and Forward when navigation history is empty', () => {
		render(<HeaderNavControls theme={mockTheme} />);

		expect(screen.getByTestId('header-nav-back')).toBeDisabled();
		expect(screen.getByTestId('header-nav-forward')).toBeDisabled();
	});

	it('enables buttons reactively and invokes registered navigation handlers', () => {
		const onBack = vi.fn();
		const onForward = vi.fn();

		render(<HeaderNavControls theme={mockTheme} />);

		act(() => {
			useNavHistoryStore.getState().registerHandlers(onBack, onForward);
			useNavHistoryStore.getState().syncState(true, false);
		});

		const backBtn = screen.getByTestId('header-nav-back');
		const forwardBtn = screen.getByTestId('header-nav-forward');
		expect(backBtn).toBeEnabled();
		expect(forwardBtn).toBeDisabled();

		fireEvent.click(backBtn);
		expect(onBack).toHaveBeenCalledTimes(1);
		expect(onForward).not.toHaveBeenCalled();

		act(() => {
			useNavHistoryStore.getState().syncState(false, true);
		});

		expect(backBtn).toBeDisabled();
		expect(forwardBtn).toBeEnabled();

		fireEvent.click(forwardBtn);
		expect(onForward).toHaveBeenCalledTimes(1);
	});
});
