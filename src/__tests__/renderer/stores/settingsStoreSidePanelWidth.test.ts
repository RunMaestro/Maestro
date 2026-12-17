/**
 * The settings store keeps side panel widths per client: the desktop in the
 * shared settings, a web-desktop browser in its own localStorage. Neither one
 * moves the other's panels.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useSettingsStore, loadAllSettings } from '../../../renderer/stores/settingsStore';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';
import { webSidePanelWidthStorageKey } from '../../../renderer/utils/sidePanelWidth';
import { installLocalStorageMock } from '../../helpers/mockLocalStorage';

vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
	isElectronDesktop: vi.fn(() => true),
}));

const asWebDesktop = (value: boolean) => vi.mocked(isWebDesktop).mockReturnValue(value);
const widthWrites = () =>
	vi
		.mocked(window.maestro.settings.set)
		.mock.calls.filter(([key]) => key === 'leftSidebarWidth' || key === 'rightPanelWidth');

describe('settingsStore side panel widths', () => {
	beforeEach(() => {
		installLocalStorageMock();
		asWebDesktop(false);
		vi.mocked(window.maestro.settings.set).mockClear();
		useSettingsStore.setState({ leftSidebarWidth: 256, rightPanelWidth: 384 });
	});

	describe('on the desktop', () => {
		it('loads the shared widths', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				leftSidebarWidth: 500,
				rightPanelWidth: 700,
			});
			await loadAllSettings();
			expect(useSettingsStore.getState().leftSidebarWidth).toBe(500);
			expect(useSettingsStore.getState().rightPanelWidth).toBe(700);
		});

		it('saves a resize to the shared settings', () => {
			useSettingsStore.getState().setRightPanelWidth(520);
			expect(widthWrites()).toEqual([['rightPanelWidth', 520]]);
			expect(localStorage.getItem(webSidePanelWidthStorageKey('rightPanelWidth'))).toBeNull();
		});
	});

	describe('in web-desktop', () => {
		beforeEach(() => asWebDesktop(true));

		it('ignores the desktop widths on load', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				leftSidebarWidth: 500,
				rightPanelWidth: 700,
			});
			await loadAllSettings();
			expect(useSettingsStore.getState().leftSidebarWidth).toBe(256);
			expect(useSettingsStore.getState().rightPanelWidth).toBe(384);
		});

		it('loads the widths this browser saved, clamped', async () => {
			localStorage.setItem(webSidePanelWidthStorageKey('leftSidebarWidth'), '320');
			localStorage.setItem(webSidePanelWidthStorageKey('rightPanelWidth'), '5000');
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				leftSidebarWidth: 500,
				rightPanelWidth: 700,
			});
			await loadAllSettings();
			expect(useSettingsStore.getState().leftSidebarWidth).toBe(320);
			expect(useSettingsStore.getState().rightPanelWidth).toBe(800);
		});

		it('keeps a resize in this browser and writes nothing to the shared settings', () => {
			useSettingsStore.getState().setLeftSidebarWidth(340);
			useSettingsStore.getState().setRightPanelWidth(520);
			expect(widthWrites()).toEqual([]);
			expect(localStorage.getItem(webSidePanelWidthStorageKey('leftSidebarWidth'))).toBe('340');
			expect(localStorage.getItem(webSidePanelWidthStorageKey('rightPanelWidth'))).toBe('520');
		});

		it("a desktop change reloading the settings does not move this browser's panels", async () => {
			useSettingsStore.getState().setRightPanelWidth(520);
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ rightPanelWidth: 760 });
			await loadAllSettings();
			expect(useSettingsStore.getState().rightPanelWidth).toBe(520);
		});
	});
});
