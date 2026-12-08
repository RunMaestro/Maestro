/**
 * Tests for Encore-gated entries in the Left Bar hamburger menu.
 *
 * An entry for a switched-off Encore Feature must leave no trace, and an entry
 * for a switched-on one must do what its hotkey does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { HamburgerMenuContent } from '../../../../renderer/components/SessionList/HamburgerMenuContent';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useThroughputGaugeStore } from '../../../../renderer/stores/throughputGaugeStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { mockTheme } from '../../../helpers/mockTheme';
import { AGENT_MODES, createModeSession } from '../../../helpers/mockSession';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';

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

function setGaugeFlag(on: boolean) {
	useSettingsStore.setState((s) => ({
		encoreFeatures: { ...s.encoreFeatures, throughputGauge: on },
	}));
}

describe('HamburgerMenuContent - Throughput Gauge', () => {
	const initialEncore = useSettingsStore.getState().encoreFeatures;

	beforeEach(() => {
		useThroughputGaugeStore.setState({ visible: false });
	});

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: initialEncore });
	});

	it('leaves the item out while the Encore Feature is off', () => {
		setGaugeFlag(false);
		renderMenu();
		expect(screen.queryByText('Throughput Gauge')).not.toBeInTheDocument();
	});

	it('toggles the gauge and closes the menu while the Encore Feature is on', () => {
		setGaugeFlag(true);
		const closeMenu = vi.fn();
		renderMenu(closeMenu);

		fireEvent.click(screen.getByRole('button', { name: /Throughput Gauge/ }));
		expect(useThroughputGaugeStore.getState().visible).toBe(true);
		expect(closeMenu).toHaveBeenCalledWith(false);

		fireEvent.click(screen.getByRole('button', { name: /Throughput Gauge/ }));
		expect(useThroughputGaugeStore.getState().visible).toBe(false);
	});
});

describe('HamburgerMenuContent - mode parity (local, SSH, hosted)', () => {
	afterEach(() => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	});

	it('draws the same menu whichever mode the active agent is in', () => {
		const menus = AGENT_MODES.map((mode) => {
			useSessionStore.setState({
				sessions: [createModeSession(mode, { id: 'a1' })],
				activeSessionId: 'a1',
			});
			const { container, unmount } = renderMenu();
			const html = container.innerHTML;
			unmount();
			return html;
		});
		expect(menus[0]).not.toBe('');
		expect(menus[1]).toBe(menus[0]);
		expect(menus[2]).toBe(menus[0]);
	});
});

describe('HamburgerMenuContent - discovery', () => {
	it('opens a tip and closes the menu', () => {
		const closeMenu = vi.fn();
		renderMenu(closeMenu);
		fireEvent.click(screen.getByRole('button', { name: /Did You Know/ }));
		expect(useModalStore.getState().isOpen('didYouKnow')).toBe(true);
		expect(useModalStore.getState().getData('didYouKnow')).toMatchObject({
			startTipId: expect.any(String),
		});
		expect(closeMenu).toHaveBeenCalledWith(false);
		useModalStore.getState().closeModal('didYouKnow');
	});
});

describe('HamburgerMenuContent - Maestro Cue', () => {
	const initialEncore = useSettingsStore.getState().encoreFeatures;

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: initialEncore });
	});

	it('renders a single Maestro Cue entry without a separate Maestro Cue Safety item', () => {
		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, maestroCue: true },
		}));
		renderMenu();
		expect(screen.getByRole('button', { name: /Maestro Cue/i })).toBeInTheDocument();
		expect(screen.queryByText('Maestro Cue Safety')).not.toBeInTheDocument();
	});
});
