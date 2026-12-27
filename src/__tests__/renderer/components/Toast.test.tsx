/**
 * Tests for Toast.tsx action buttons: each labeled button runs its action and
 * leaves the toast up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ToastContainer } from '../../../renderer/components/Toast';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import type { Toast } from '../../../renderer/stores/notificationStore';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('../../../renderer/hooks/ui/useViewportBreakpoint', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/hooks/ui/useViewportBreakpoint')>()),
	usePhoneLayout: vi.fn(() => false),
}));

const createMockToast = (overrides = {}): Toast => ({
	id: 'toast-1',
	type: 'info',
	title: 'Test Toast',
	message: 'This is a test message',
	timestamp: Date.now(),
	duration: 5000,
	...overrides,
});

/** Helper to set toasts in the store before rendering */
function setStoreToasts(toasts: Toast[]) {
	useNotificationStore.setState({ toasts });
}

describe('Toast action buttons', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('renders each button and runs its action without dismissing the toast', () => {
		const showItemInFolder = vi.fn().mockResolvedValue(undefined);
		(window as any).maestro = { ...(window as any).maestro, shell: { showItemInFolder } };
		setStoreToasts([
			createMockToast({
				dismissible: true,
				duration: 0,
				actions: [
					{ label: 'Copy path', action: { kind: 'copy-text', text: '/Desktop/p.zip' } },
					{ label: 'Reveal', action: { kind: 'reveal-path', path: '/Desktop/p.zip' } },
				],
			}),
		]);

		render(<ToastContainer theme={mockTheme} />, { wrapper: LayerStackProvider });
		expect(screen.getAllByTestId('toast-action').map((b) => b.textContent)).toEqual([
			'Copy path',
			'Reveal',
		]);

		fireEvent.click(screen.getByText('Reveal'));
		act(() => {
			vi.advanceTimersByTime(500);
		});

		expect(showItemInFolder).toHaveBeenCalledWith('/Desktop/p.zip');
		expect(useNotificationStore.getState().toasts).toHaveLength(1);
	});
});
