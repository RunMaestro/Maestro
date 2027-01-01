/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import {
	HamburgerMenuContent,
	sortFeatureEntries,
} from '../../../../renderer/components/SessionList/HamburgerMenuContent';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { THEMES } from '../../../../renderer/constants/themes';
import { getElevatedSurfaceColors } from '../../../../renderer/utils/elevatedSurface';
import { AA_CONTRAST, contrastRatio, cssColorToHex } from '../../../../shared/colorContrast';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';

let ownsSession: ((id: string) => boolean) | undefined;
vi.mock('../../../../renderer/contexts/WindowContext', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/contexts/WindowContext')>()),
	useWindowContextOptional: () => (ownsSession ? { ownsSession } : null),
}));

/** Row labels in render order. The gear and the footer controls are not rows. */
function rowLabels(): string[] {
	return screen
		.getAllByRole('button')
		.map((button) => button.querySelector('.text-sm')?.textContent ?? '')
		.filter(Boolean);
}

describe('HamburgerMenuContent', () => {
	const initialSettings = useSettingsStore.getState();
	const initialSessions = useSessionStore.getState();

	beforeEach(() => {
		// The footer prints the version, a build-time constant.
		vi.stubGlobal('__APP_VERSION__', '1.0.0');
		useSettingsStore.setState((prev) => ({
			encoreFeatures: {
				...prev.encoreFeatures,
				usageStats: true,
				maestroCue: true,
				directorNotes: true,
				symphony: true,
				throughputGauge: true,
				ompWorkbench: true,
				concerto: true,
			},
		}));
	});

	afterEach(() => {
		useSettingsStore.setState(initialSettings, true);
		useSessionStore.setState(initialSessions, true);
		useModalStore.getState().closeModal('settings');
		ownsSession = undefined;
	});

	it('keeps menu text readable on the surface under it and on a hovered row', () => {
		const setMenuOpen = vi.fn();
		const { rerender } = render(
			<HamburgerMenuContent theme={THEMES.dracula} setMenuOpen={setMenuOpen} />
		);
		for (const theme of Object.values(THEMES)) {
			rerender(<HamburgerMenuContent theme={theme} setMenuOpen={setMenuOpen} />);
			const menu = getElevatedSurfaceColors(theme.colors).background;
			for (const [text, surface] of [
				['NAVIGATE', menu],
				['Command Palette', menu],
				['Docs', theme.colors.bgActivity],
				[/^v1\.0\.0/, theme.colors.bgActivity],
			] as const) {
				const ink = cssColorToHex(getComputedStyle(screen.getByText(text)).color);
				if (!ink) throw new Error(`Missing ${text} color in ${theme.id}`);
				for (const fill of [surface, theme.colors.bgSidebar]) {
					expect(contrastRatio(ink, fill), `${theme.id} ${text} on ${fill}`).toBeGreaterThanOrEqual(
						AA_CONTRAST
					);
				}
			}
		}
	});

	const turnEveryFeatureOff = () =>
		useSettingsStore.setState((prev) => ({
			encoreFeatures: Object.fromEntries(
				Object.keys(prev.encoreFeatures).map((key) => [key, false])
			) as typeof prev.encoreFeatures,
		}));

	it('offers Browse Plugins in place of the feature rows when every feature is off', () => {
		turnEveryFeatureOff();
		render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={vi.fn()} />);
		const labels = rowLabels();
		expect(labels).toContain('Search');
		expect(labels.slice(labels.indexOf('System Logs') + 1)).toEqual(['Browse Plugins']);
	});

	it('drops Browse Plugins once a feature is on', () => {
		render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={vi.fn()} />);
		expect(rowLabels()).not.toContain('Browse Plugins');
	});

	it('opens Settings on the Plugins tab from the gear, and closes the menu', () => {
		const setMenuOpen = vi.fn();
		render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={setMenuOpen} />);
		fireEvent.click(screen.getByRole('button', { name: 'Plugin settings' }));
		const settings = useModalStore.getState().modals.get('settings');
		expect(settings?.open).toBe(true);
		expect(settings?.data).toMatchObject({ tab: 'encore' });
		expect(setMenuOpen).toHaveBeenCalledWith(false);
	});

	it('shows Tasks only while the Dataview Encore Feature is on', () => {
		const setDataview = (on: boolean) =>
			useSettingsStore.setState((prev) => ({
				encoreFeatures: { ...prev.encoreFeatures, dataview: on },
			}));
		setDataview(false);
		const { unmount } = render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={vi.fn()} />);
		expect(rowLabels()).not.toContain('Tasks');
		unmount();
		setDataview(true);
		render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={vi.fn()} />);
		expect(rowLabels()).toContain('Tasks');
	});

	it('opens Remote Control from the first section', () => {
		const setMenuOpen = vi.fn();
		render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={setMenuOpen} />);
		const labels = rowLabels();
		expect(labels.indexOf('Remote Control')).toBeLessThan(labels.indexOf('Command Palette'));
		fireEvent.click(screen.getByText('Remote Control'));
		expect(useModalStore.getState().isOpen('remoteControl')).toBe(true);
		expect(setMenuOpen).toHaveBeenCalledWith(false);
		useModalStore.getState().closeModal('remoteControl');
	});

	it('offers Season in Review only from December 1 to January 15', () => {
		vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 0, 15) });
		try {
			const { unmount } = render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={vi.fn()} />);
			expect(rowLabels()).toContain('Season in Review');
			unmount();
			vi.setSystemTime(new Date(2027, 0, 16));
			render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={vi.fn()} />);
			expect(rowLabels()).not.toContain('Season in Review');
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows Draft Messages only while this window's agents hold drafts, with their count", () => {
		const agentWithDraft = (id: string, inputValue: string) =>
			createMockSession({
				id,
				aiTabs: [createMockAITab({ id: `${id}-tab`, inputValue, stagedImages: [] })],
				activeTabId: `${id}-tab`,
			});
		const renderMenu = () =>
			render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={vi.fn()} />);

		useSessionStore.setState({ sessions: [agentWithDraft('s1', '')] });
		const empty = renderMenu();
		expect(rowLabels()).not.toContain('Draft Messages');
		empty.unmount();

		useSessionStore.setState({
			sessions: [agentWithDraft('s1', 'first'), agentWithDraft('s2', 'second')],
		});
		const both = renderMenu();
		expect(rowLabels()).toContain('Draft Messages');
		expect(screen.getByTestId('hamburger-draft-count').textContent).toBe('2');
		both.unmount();

		// The review skips agents another window owns, so the count does too.
		ownsSession = (id) => id === 's1';
		renderMenu();
		expect(screen.getByTestId('hamburger-draft-count').textContent).toBe('1');
	});

	it('sorts the enabled feature rows alphabetically, whichever are on', () => {
		render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={vi.fn()} />);
		const labels = rowLabels();
		const start = labels.indexOf('System Logs') + 1;
		const featureRows = labels.slice(start);

		expect(featureRows).toEqual(
			expect.arrayContaining([
				'Background Jobs & Workers',
				'Concerto',
				"Director's Notes",
				'Maestro Cue',
				'Maestro Symphony',
				'New Scratchpad Thread',
				'Roles, Modes & Agents',
				'Session Tree',
				'Throughput Gauge',
				'Usage Dashboard',
			])
		);
		expect(featureRows).toEqual(
			[...featureRows].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
		);
	});

	it('sortFeatureEntries orders case-insensitively without mutating its input', () => {
		const input = [{ label: 'symphony' }, { label: 'Concerto' }, { label: 'Background Jobs' }];
		expect(sortFeatureEntries(input).map((e) => e.label)).toEqual([
			'Background Jobs',
			'Concerto',
			'symphony',
		]);
		expect(input[0].label).toBe('symphony');
	});
});
