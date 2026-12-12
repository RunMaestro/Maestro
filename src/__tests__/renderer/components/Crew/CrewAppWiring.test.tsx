/**
 * @vitest-environment jsdom
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';
import { DEFAULT_SHORTCUTS } from '../../../../renderer/constants/shortcuts';
import {
	availableShortcuts,
	isShortcutAvailable,
} from '../../../../renderer/utils/encoreShortcuts';
import { useKeyboardShortcutHelpers } from '../../../../renderer/hooks/keyboard/useKeyboardShortcutHelpers';
import { buildCrewCommands } from '../../../../renderer/components/QuickActionsModal/commands/crewCommands';
import { openUiSurface } from '../../../../renderer/utils/openUiSurface';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { HamburgerMenuContent } from '../../../../renderer/components/SessionList/HamburgerMenuContent';
import { SidebarActions } from '../../../../renderer/components/SessionList/SidebarActions';
import { ENCORE_SECTIONS } from '../../../../renderer/components/Settings/tabs/EncoreTab/sections';

describe('Crew Three-Ways-In / Two-Ways-Out & Encore Gating (CP-05-04)', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('crewHq');
		useSettingsStore.setState((prev) => ({
			encoreFeatures: { ...prev.encoreFeatures, crew: false },
		}));
		useCrewStore.setState({
			activeTab: 'stage',
			selectedPersonaId: null,
			floating: false,
		});
	});

	it('registers CREW_HQ (548) and CREW_DOSSIER_DETAIL (549) with child > parent ordering', () => {
		expect(MODAL_PRIORITIES.CREW_HQ).toBe(548);
		expect(MODAL_PRIORITIES.CREW_DOSSIER_DETAIL).toBe(549);
		expect(MODAL_PRIORITIES.CREW_DOSSIER_DETAIL).toBeGreaterThan(MODAL_PRIORITIES.CREW_HQ);
	});

	it('matches openCrew (Control+Meta+c) strictly via isPaneShortcut and NEVER intercepts Cmd+C or Ctrl+C', () => {
		expect(DEFAULT_SHORTCUTS.openCrew.keys).toEqual(['Control', 'Meta', 'c']);

		const { result } = renderHook(() =>
			useKeyboardShortcutHelpers({
				shortcuts: DEFAULT_SHORTCUTS,
				tabShortcuts: {},
			})
		);

		const cmdC = new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', metaKey: true });
		const ctrlC = new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true });
		const ctrlCmdC = new KeyboardEvent('keydown', {
			key: 'c',
			code: 'KeyC',
			ctrlKey: true,
			metaKey: true,
		});

		expect(result.current.isPaneShortcut(cmdC, 'openCrew')).toBe(false);
		expect(result.current.isPaneShortcut(ctrlC, 'openCrew')).toBe(false);
		expect(result.current.isPaneShortcut(ctrlCmdC, 'openCrew')).toBe(true);
	});

	it('gates Crew shortcuts on encoreFeatures.crew', () => {
		expect(isShortcutAvailable('openCrew', { crew: false })).toBe(false);
		expect(isShortcutAvailable('openCrewDossiers', { crew: false })).toBe(false);
		expect(isShortcutAvailable('toggleCrewFloating', { crew: false })).toBe(false);

		const disabledMap = availableShortcuts(DEFAULT_SHORTCUTS, { crew: false });
		expect(disabledMap.openCrew).toBeUndefined();

		expect(isShortcutAvailable('openCrew', { crew: true })).toBe(true);
		const enabledMap = availableShortcuts(DEFAULT_SHORTCUTS, { crew: true });
		expect(enabledMap.openCrew?.keys).toEqual(['Control', 'Meta', 'c']);
	});

	it('exposes the contiguous Crew: Command Palette family only when encoreFeatures.crew is enabled', () => {
		const openCrewHq = vi.fn();
		const toggleCrewFloating = vi.fn();
		const runCrewChaosDrill = vi.fn();
		const setQuickActionOpen = vi.fn();

		const offCommands = buildCrewCommands({
			crewEnabled: false,
			crewFloating: false,
			openCrewHq,
			toggleCrewFloating,
			runCrewChaosDrill,
			setQuickActionOpen,
			shortcuts: { openCrew: DEFAULT_SHORTCUTS.openCrew },
		});
		expect(offCommands).toEqual([]);

		const onCommands = buildCrewCommands({
			crewEnabled: true,
			crewFloating: false,
			openCrewHq,
			toggleCrewFloating,
			runCrewChaosDrill,
			setQuickActionOpen,
			shortcuts: {
				openCrew: DEFAULT_SHORTCUTS.openCrew,
				openCrewDossiers: DEFAULT_SHORTCUTS.openCrewDossiers,
				toggleCrewFloating: DEFAULT_SHORTCUTS.toggleCrewFloating,
			},
		});

		expect(onCommands.map((c) => c.label)).toEqual([
			'Crew: Open Crew HQ',
			'Crew: Live Stage',
			'Crew: Team Roster & Dossiers',
			'Crew: Watercooler',
			'Crew: Shift Handoff Standup',
			'Crew: Executive Review & Yearbook',
			'Crew: Toggle Floating Stage',
			'Crew: Run Chaos Drill',
		]);

		onCommands[2].action();
		expect(openCrewHq).toHaveBeenCalledWith('roster');
		expect(setQuickActionOpen).toHaveBeenCalledWith(false);

		onCommands[7].action();
		expect(runCrewChaosDrill).toHaveBeenCalledTimes(1);
	});

	it('deep-links openUiSurface("crew", tab, { persona }) when enabled and refuses while off', () => {
		const refused = openUiSurface('crew', 'roster', { persona: 'hipster' });
		expect(refused.ok).toBe(false);
		expect(useModalStore.getState().modals.get('crewHq')?.open).not.toBe(true);

		act(() => {
			useSettingsStore.setState((prev) => ({
				encoreFeatures: { ...prev.encoreFeatures, crew: true },
			}));
		});

		const opened = openUiSurface('crew', 'roster', { persona: 'hipster' });
		expect(opened.ok).toBe(true);
		expect(useModalStore.getState().modals.get('crewHq')?.open).toBe(true);
		expect(useCrewStore.getState().activeTab).toBe('roster');
		expect(useCrewStore.getState().selectedPersonaId).toBe('hipster');
	});

	it('hides Hamburger menu & Left Bar footer triggers when crew is off and opens Crew HQ when enabled', () => {
		const setMenuOpen = vi.fn();

		const { rerender } = render(
			<>
				<HamburgerMenuContent theme={mockTheme} setMenuOpen={setMenuOpen} />
				<SidebarActions
					theme={mockTheme}
					leftSidebarOpen={true}
					hasNoSessions={false}
					shortcuts={DEFAULT_SHORTCUTS}
					showUnreadAgentsOnly={false}
					hasUnreadAgents={false}
					sidebarWidth={340}
					addNewSession={vi.fn()}
					toggleShowUnreadAgentsOnly={vi.fn()}
				/>
			</>
		);

		expect(screen.queryByTestId('hamburger-crew-hq')).toBeNull();
		expect(screen.queryByTestId('sidebar-footer-crew-trigger')).toBeNull();

		act(() => {
			useSettingsStore.setState((prev) => ({
				encoreFeatures: { ...prev.encoreFeatures, crew: true },
			}));
		});

		rerender(
			<>
				<HamburgerMenuContent theme={mockTheme} setMenuOpen={setMenuOpen} />
				<SidebarActions
					theme={mockTheme}
					leftSidebarOpen={true}
					hasNoSessions={false}
					shortcuts={DEFAULT_SHORTCUTS}
					showUnreadAgentsOnly={false}
					hasUnreadAgents={false}
					sidebarWidth={340}
					addNewSession={vi.fn()}
					toggleShowUnreadAgentsOnly={vi.fn()}
				/>
			</>
		);

		const menuBtn = screen.getByTestId('hamburger-crew-hq');
		const footerBtn = screen.getByTestId('sidebar-footer-crew-trigger');
		expect(menuBtn).toBeTruthy();
		expect(footerBtn).toBeTruthy();

		fireEvent.click(menuBtn);
		expect(useModalStore.getState().modals.get('crewHq')?.open).toBe(true);
		expect(setMenuOpen).toHaveBeenCalledWith(false);
	});

	it('registers Crew settings section in EncoreTab ENCORE_SECTIONS', () => {
		const crewSection = ENCORE_SECTIONS.find((s) => s.flag === 'crew');
		expect(crewSection).toBeDefined();
		expect(crewSection?.settingIds).toContain('encore-crew');
		expect(crewSection?.settingIds).toContain('encore-crew-setup');
		expect(crewSection?.settingIds).toContain('encore-crew-chaos-drill');
	});

	it('bootstraps Crew settings, status, and meter once on startup in SidebarActions when crew is enabled', async () => {
		const origLoadSettings = useCrewStore.getInitialState().loadSettings;
		const origLoadStatus = useCrewStore.getInitialState().loadStatus;
		const origLoadMeter = useCrewStore.getInitialState().loadMeter;

		const loadSettingsMock = vi.fn().mockImplementation(async () => {
			useCrewStore.setState({
				settings: {
					configDirOverride: null,
					workspaceScope: 'current',
					defaultBanterLevel: 'playful',
					defaultWindowMode: 'rolling',
					spotlightAiPolishEnabled: false,
					spotlightProvider: 'auto',
					showLiveStatusBarChip: true,
					powerUserMode: false,
					customDraftDirectiveTemplate: null,
					localInference: {
						enabled: false,
						protocol: 'ollama',
						endpoint: 'http://127.0.0.1:11434',
						model: '',
					},
				},
			});
		});
		const loadStatusMock = vi.fn().mockResolvedValue(null);
		const loadMeterMock = vi.fn().mockResolvedValue(null);

		try {
			useCrewStore.setState({
				settings: null,
				status: null,
				meterSnapshot: null,
				loadSettings: loadSettingsMock,
				loadStatus: loadStatusMock,
				loadMeter: loadMeterMock,
			});
			useSettingsStore.setState((prev) => ({
				encoreFeatures: { ...prev.encoreFeatures, crew: true },
			}));

			render(
				<SidebarActions
					theme={mockTheme}
					leftSidebarOpen={true}
					hasNoSessions={false}
					shortcuts={DEFAULT_SHORTCUTS}
					showUnreadAgentsOnly={false}
					hasUnreadAgents={false}
					sidebarWidth={340}
					addNewSession={vi.fn()}
					toggleShowUnreadAgentsOnly={vi.fn()}
				/>
			);

			await waitFor(() => {
				expect(loadSettingsMock).toHaveBeenCalledTimes(1);
				expect(loadStatusMock).toHaveBeenCalledTimes(1);
				expect(loadMeterMock).toHaveBeenCalledTimes(1);
			});
		} finally {
			useCrewStore.setState({
				loadSettings: origLoadSettings,
				loadStatus: origLoadStatus,
				loadMeter: origLoadMeter,
			});
		}
	});
});
