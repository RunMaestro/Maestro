/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { HOVER_POPOVER_OPEN_DELAY_MS } from '../../../../renderer/hooks/ui/useHoverPopover';
import { SearchPopover } from '../../../../renderer/components/TabBar/SearchPopover';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { usePhoneLayout } from '../../../../renderer/hooks/ui/useViewportBreakpoint';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('../../../../renderer/hooks/ui/useViewportBreakpoint', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/hooks/ui/useViewportBreakpoint')>()),
	usePhoneLayout: vi.fn(() => false),
}));
const mockedUsePhoneLayout = vi.mocked(usePhoneLayout);

function setup(overrides: Record<string, unknown> = {}) {
	const props = {
		theme: mockTheme,
		onSearchTabs: vi.fn(),
		onSearchMessages: vi.fn(),
		tabSwitcherKeys: ['Meta', 'p'],
		searchOutputKeys: ['Meta', 'f'],
		openTabCount: 7,
		onShowSnoozedTabs: vi.fn(),
		...overrides,
	};
	return { ...props, ...render(<SearchPopover {...(props as any)} />) };
}

describe('SearchPopover on a phone', () => {
	beforeEach(() => {
		useSettingsStore.setState({ showTabCountBadge: true });
		mockedUsePhoneLayout.mockReturnValue(true);
	});

	afterEach(() => {
		mockedUsePhoneLayout.mockReturnValue(false);
	});

	// The four-item menu is keyboard chords a phone cannot press and modals that
	// do not fit a 390px screen. The magnifier IS the tab list there.
	it('opens the tab switcher directly instead of the menu', () => {
		const { onSearchTabs, onSearchMessages } = setup();
		fireEvent.click(screen.getByTitle('Switch tab (7 open tabs)'));
		expect(onSearchTabs).toHaveBeenCalledTimes(1);
		expect(onSearchMessages).not.toHaveBeenCalled();
		expect(screen.queryByText('Search Tabs')).not.toBeInTheDocument();
		expect(screen.queryByText('See All Snoozed Tabs')).not.toBeInTheDocument();
	});

	it('does not peek the desktop menu on hover', () => {
		vi.useFakeTimers();
		try {
			setup();
			fireEvent.pointerEnter(screen.getByTitle('Switch tab (7 open tabs)'), {
				pointerType: 'mouse',
			});
			act(() => {
				vi.advanceTimersByTime(HOVER_POPOVER_OPEN_DELAY_MS);
			});
			expect(screen.queryByText('Search Tabs')).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps the open-tab count on the magnifier', () => {
		setup();
		expect(screen.getByLabelText('7 open tabs')).toBeInTheDocument();
	});
});

describe('SearchPopover on desktop', () => {
	beforeEach(() => {
		useSettingsStore.setState({ showTabCountBadge: true });
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('peeks the menu on mouse hover without a click', () => {
		const { onSearchTabs } = setup();
		fireEvent.pointerEnter(screen.getByTitle('Search… (7 open tabs)'), { pointerType: 'mouse' });
		act(() => {
			vi.advanceTimersByTime(HOVER_POPOVER_OPEN_DELAY_MS);
		});
		expect(screen.getByText('Search Tabs')).toBeInTheDocument();
		expect(onSearchTabs).not.toHaveBeenCalled();
	});

	// On a tablet the tap is the gesture: pointerenter from a finger is ignored.
	it('needs a press on touch', () => {
		setup();
		const button = screen.getByTitle('Search… (7 open tabs)');
		fireEvent.pointerEnter(button, { pointerType: 'touch' });
		act(() => {
			vi.advanceTimersByTime(HOVER_POPOVER_OPEN_DELAY_MS);
		});
		expect(screen.queryByText('Search Tabs')).not.toBeInTheDocument();
		fireEvent.click(button);
		expect(screen.getByText('Search Tabs')).toBeInTheDocument();
	});
});

describe('SearchPopover tab count', () => {
	beforeEach(() => {
		useSettingsStore.setState({ showTabCountBadge: true });
	});

	it('rides the magnifier when the badge setting is on', () => {
		setup();
		expect(screen.getByLabelText('7 open tabs')).toBeInTheDocument();
		expect(screen.getByTitle('Search… (7 open tabs)')).toBeInTheDocument();
	});

	it('enlarges the badge while the magnifier is hovered', () => {
		setup();
		expect(screen.getByTitle('Search… (7 open tabs)')).toHaveClass('group/search');
		expect(screen.getByLabelText('7 open tabs')).toHaveClass('group-hover/search:scale-150');
	});

	it('keeps the badge enlarged while the menu is open', () => {
		setup();
		const button = screen.getByTitle('Search… (7 open tabs)');
		const badge = screen.getByLabelText('7 open tabs');
		expect(badge).not.toHaveClass('scale-150');

		fireEvent.click(button);
		expect(badge).toHaveClass('scale-150');

		fireEvent.click(button);
		expect(badge).not.toHaveClass('scale-150');
	});

	// The count lives in exactly one place. Two copies of the same number on
	// screen at once read as two different counts.
	it('drops the popover pill while the badge is on', () => {
		setup();
		fireEvent.click(screen.getByTitle('Search… (7 open tabs)'));
		expect(screen.getAllByLabelText('7 open tabs')).toHaveLength(1);
	});

	it('falls back to the popover pill when the badge setting is off', () => {
		useSettingsStore.setState({ showTabCountBadge: false });
		setup();

		// Nothing on the button itself, and no count in its tooltip.
		expect(screen.queryByLabelText('7 open tabs')).not.toBeInTheDocument();
		const button = screen.getByTitle('Search…');

		fireEvent.click(button);
		expect(screen.getByLabelText('7 open tabs')).toBeInTheDocument();
	});

	it('shows no count anywhere when the caller supplies none', () => {
		setup({ openTabCount: undefined });
		expect(screen.getByTitle('Search…')).toBeInTheDocument();
		expect(screen.queryByLabelText(/open tabs/)).not.toBeInTheDocument();
	});

	it('caps the badge at 99+ so a huge count cannot widen the tab bar', () => {
		setup({ openTabCount: 143 });
		expect(screen.getByLabelText('143 open tabs')).toHaveTextContent('99+');
	});
});
