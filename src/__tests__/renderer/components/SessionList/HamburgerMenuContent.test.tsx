/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import {
	HamburgerMenuContent,
	sortFeatureEntries,
} from '../../../../renderer/components/SessionList/HamburgerMenuContent';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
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

/** Row labels in render order. */
function rowLabels(): string[] {
	return screen
		.getAllByRole('button')
		.map((button) => button.querySelector('.text-sm')?.textContent ?? '');
}

describe('HamburgerMenuContent', () => {
	const initialSettings = useSettingsStore.getState();
	const initialSessions = useSessionStore.getState();

	beforeEach(() => {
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
		ownsSession = undefined;
	});

	it('keeps menu labels and descriptions readable on the dropdown and hovered row', () => {
		const setMenuOpen = vi.fn();
		const { rerender } = render(
			<HamburgerMenuContent theme={THEMES.dracula} setMenuOpen={setMenuOpen} />
		);
		for (const theme of Object.values(THEMES)) {
			rerender(<HamburgerMenuContent theme={theme} setMenuOpen={setMenuOpen} />);
			const { background } = getElevatedSurfaceColors(theme.colors);
			for (const text of ['Command Palette', 'Quick actions and navigation']) {
				const ink = cssColorToHex(getComputedStyle(screen.getByText(text)).color);
				if (!ink) throw new Error(`Missing ${text} color in ${theme.id}`);
				for (const fill of [background, theme.colors.bgSidebar]) {
					expect(contrastRatio(ink, fill), `${theme.id} ${text} on ${fill}`).toBeGreaterThanOrEqual(
						AA_CONTRAST
					);
				}
			}
		}
	});

	it('keeps the app rows alphabetical: Process Monitor, Search, Settings, Sign in Everywhere, System Logs', () => {
		render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={vi.fn()} />);
		const labels = rowLabels();
		const settings = labels.indexOf('Settings');
		expect(settings).toBeGreaterThan(-1);
		expect(labels.slice(settings - 2, settings + 3)).toEqual([
			'Process Monitor',
			'Search',
			'Settings',
			'Sign in Everywhere',
			'System Logs',
		]);
	});

	it('shows Search with every Encore Feature off: it is built in', () => {
		useSettingsStore.setState((prev) => ({
			encoreFeatures: Object.fromEntries(
				Object.keys(prev.encoreFeatures).map((key) => [key, false])
			) as typeof prev.encoreFeatures,
		}));
		render(<HamburgerMenuContent theme={mockTheme} setMenuOpen={vi.fn()} />);
		expect(rowLabels()).toContain('Search');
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
		const end = labels.indexOf('Maestro Website');
		const featureRows = labels.slice(start, end);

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
