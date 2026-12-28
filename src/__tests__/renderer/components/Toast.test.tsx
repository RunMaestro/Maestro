/**
 * Tests for Toast.tsx action buttons: each labeled button runs its action and
 * leaves the toast up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ToastContainer } from '../../../renderer/components/Toast';
import { THEMES } from '../../../renderer/constants/themes';
import { AA_CONTRAST, contrastRatio, cssColorToHex } from '../../../shared/colorContrast';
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

	it('keeps toast context and actions readable across all palettes', () => {
		setStoreToasts([
			createMockToast({
				group: 'Reports',
				tabName: 'Summary',
				actionLabel: 'Open report',
				actionUrl: 'https://example.com/report',
				actions: [{ label: 'Copy path', action: { kind: 'copy-text', text: 'report.csv' } }],
			}),
		]);
		const { rerender } = render(<ToastContainer theme={THEMES.dracula} />, {
			wrapper: LayerStackProvider,
		});
		for (const theme of Object.values(THEMES)) {
			rerender(<ToastContainer theme={theme} />);
			const link = screen.getByText('Open report').closest('button')!;
			const ink = cssColorToHex(getComputedStyle(link).color);
			if (!ink) throw new Error(`Missing link color in ${theme.id}`);
			expect(contrastRatio(ink, theme.colors.bgSidebar), theme.id).toBeGreaterThanOrEqual(
				AA_CONTRAST
			);
			for (const label of ['Reports', 'Summary', 'Copy path']) {
				const style = getComputedStyle(screen.getByText(label));
				const text = cssColorToHex(style.color);
				const fill = cssColorToHex(style.backgroundColor);
				if (!text || !fill) throw new Error(`Expected opaque ${label} colors in ${theme.id}`);
				expect(contrastRatio(text, fill), `${theme.id} ${label}`).toBeGreaterThanOrEqual(
					AA_CONTRAST
				);
			}
		}
	});

	it('exposes full labels when the group, link and action need to truncate', () => {
		const group = 'Monthly Activity and Release Reports for the Engineering Team';
		const actionUrl = 'https://example.com/report/2026/12/monthly-report-for-all-projects';
		const label = 'Reveal the full report in the output directory';
		setStoreToasts([
			createMockToast({
				group,
				actionUrl,
				actions: [{ label, action: { kind: 'reveal-path', path: 'report.csv' } }],
			}),
		]);
		render(<ToastContainer theme={mockTheme} />, { wrapper: LayerStackProvider });
		expect(screen.getByText(group)).toHaveAttribute('title', group);
		for (const name of [actionUrl, label]) {
			expect(screen.getByRole('button', { name })).toHaveAttribute('title', name);
		}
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
