/**
 * Tests for the hamburger menu's phone layout.
 *
 * A phone has no keyboard and no room for a guided tour's anchored callouts,
 * so the two entries that exist only for those are not offered there, and
 * every chord badge beside the remaining rows carries `data-shortcut-hint` so
 * the phone stylesheet can retire them together.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { HamburgerMenuContent } from '../../../../renderer/components/SessionList/HamburgerMenuContent';
import { usePhoneLayout } from '../../../../renderer/hooks/ui/useViewportBreakpoint';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { selectModalOpen, useModalStore } from '../../../../renderer/stores/modalStore';
import { mockTheme } from '../../../helpers/mockTheme';
import { getChord } from '../../../helpers/shortcutChord';

vi.mock('../../../../renderer/hooks/ui/useViewportBreakpoint', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/hooks/ui/useViewportBreakpoint')>()),
	usePhoneLayout: vi.fn(() => false),
}));
const mockedUsePhoneLayout = vi.mocked(usePhoneLayout);

function renderMenu(setMenuOpen = vi.fn()) {
	return render(
		<HamburgerMenuContent
			theme={mockTheme}
			onNewAgentSession={vi.fn()}
			openWizard={vi.fn()}
			startTour={vi.fn()}
			setMenuOpen={setMenuOpen}
		/>
	);
}

afterEach(() => {
	mockedUsePhoneLayout.mockReturnValue(false);
});

describe('HamburgerMenuContent on a phone', () => {
	it.each([false, true])('opens notification history without a header on phone=%s', (phone) => {
		mockedUsePhoneLayout.mockReturnValue(phone);
		useNotificationStore.getState().setNotificationCenterOpen(false);
		const closeMenu = vi.fn();
		renderMenu(closeMenu);
		fireEvent.click(screen.getByRole('button', { name: /Notification Center/ }));
		expect(useNotificationStore.getState().notificationCenterOpen).toBe(true);
		expect(closeMenu).toHaveBeenCalledWith(false);
		useNotificationStore.getState().setNotificationCenterOpen(false);
	});

	it('offers the keyboard-only entries on desktop', () => {
		mockedUsePhoneLayout.mockReturnValue(false);
		renderMenu();
		expect(screen.getByText('Keyboard Shortcuts')).toBeInTheDocument();
		expect(screen.getByText('Introductory Tour')).toBeInTheDocument();
	});

	it('drops Keyboard Shortcuts and the tour on a phone, keeping everything else', () => {
		mockedUsePhoneLayout.mockReturnValue(true);
		renderMenu();
		expect(screen.queryByText('Keyboard Shortcuts')).not.toBeInTheDocument();
		expect(screen.queryByText('Introductory Tour')).not.toBeInTheDocument();
		expect(screen.getByText('New Agent')).toBeInTheDocument();
		expect(screen.getByText('Command Palette')).toBeInTheDocument();
		expect(screen.getByText('Settings')).toBeInTheDocument();
		expect(screen.getByText('Usage Dashboard')).toBeInTheDocument();
	});

	it('draws one cap per key, not the chord as one string', () => {
		mockedUsePhoneLayout.mockReturnValue(false);
		const { container } = renderMenu();
		const { keys } = useSettingsStore.getState().shortcuts.settings;
		expect(getChord(keys, container).querySelectorAll('kbd')).toHaveLength(keys.length);
	});

	it('tags every chord badge so the phone stylesheet can hide them', () => {
		mockedUsePhoneLayout.mockReturnValue(false);
		const { container } = renderMenu();
		const keys = container.querySelectorAll('kbd');
		expect(keys.length).toBeGreaterThan(0);
		for (const key of keys) {
			expect(key.closest('[data-shortcut-hint]')).not.toBeNull();
		}
	});
});

describe('HamburgerMenuContent sections', () => {
	it('keeps the feature section between the two dividers in alphabetical order', () => {
		const original = useSettingsStore.getState().encoreFeatures;
		const allOn = { ...original };
		for (const key of Object.keys(allOn) as (keyof typeof allOn)[]) allOn[key] = true;
		useSettingsStore.setState({ encoreFeatures: allOn });
		const { container } = renderMenu();
		const rows = Array.from(container.firstElementChild!.children);
		const dividers = rows.flatMap((row, i) => (row.classList.contains('border-t') ? [i] : []));
		expect(dividers).toHaveLength(2);

		const labelOf = (row: Element) => row.querySelector('.text-sm.font-medium')?.textContent ?? '';
		const features = rows.slice(dividers[0] + 1, dividers[1]).map(labelOf);
		expect(features.length).toBeGreaterThan(1);
		expect(features).toEqual([...features].sort((a, b) => a.localeCompare(b)));
		// The app-level entries all sit above the first divider.
		expect(rows.slice(0, dividers[0]).map(labelOf)).toContain('Process Monitor');
		useSettingsStore.setState({ encoreFeatures: original });
	});
});

describe('HamburgerMenuContent update entries', () => {
	it('has one Check for Updates or Rollback entry, which opens the window', () => {
		useModalStore.getState().closeModal('updateCheck');
		const closeMenu = vi.fn();
		renderMenu(closeMenu);

		expect(screen.queryByText(/Roll Back Version/)).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /Check for Updates or Rollback/ }));

		expect(selectModalOpen('updateCheck')(useModalStore.getState())).toBe(true);
		expect(closeMenu).toHaveBeenCalledWith(false);
		useModalStore.getState().closeModal('updateCheck');
	});
});
