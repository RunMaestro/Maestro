/**
 * Modal sizes, textarea heights and the Concerto stage position are per client,
 * like the side panel widths: the desktop keeps them in the shared settings, a
 * web-desktop browser in its own localStorage. A modal resized on the iPad must
 * not resize on the desktop, and the reverse.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useSettingsStore, loadAllSettings } from '../../../renderer/stores/settingsStore';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';
import { webClientViewSettingStorageKey } from '../../../renderer/utils/clientViewSettings';
import { installLocalStorageMock } from '../../helpers/mockLocalStorage';

vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
	isElectronDesktop: vi.fn(() => true),
}));

const asWebDesktop = (value: boolean) => vi.mocked(isWebDesktop).mockReturnValue(value);
const LAYOUT_KEYS = ['modalSizes', 'textareaHeights', 'concertoStagePosition'];
const layoutWrites = () =>
	vi.mocked(window.maestro.settings.set).mock.calls.filter(([key]) => LAYOUT_KEYS.includes(key));
const stored = (key: Parameters<typeof webClientViewSettingStorageKey>[0]) => {
	const raw = localStorage.getItem(webClientViewSettingStorageKey(key));
	return raw === null ? null : JSON.parse(raw);
};

const DESKTOP_LAYOUT = {
	modalSizes: { 'agent-switcher': { width: 1400, height: 1000 } },
	textareaHeights: { 'agent-nudge': 300 },
	concertoStagePosition: { x: 900, y: 600 },
};

describe('settingsStore per-client layout settings', () => {
	beforeEach(() => {
		installLocalStorageMock();
		asWebDesktop(false);
		vi.mocked(window.maestro.settings.set).mockClear();
		useSettingsStore.setState({
			modalSizes: {},
			textareaHeights: {},
			concertoStagePosition: null,
		});
	});

	describe('on the desktop', () => {
		it('loads the shared values', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue(DESKTOP_LAYOUT);
			await loadAllSettings();
			const state = useSettingsStore.getState();
			expect(state.modalSizes).toEqual(DESKTOP_LAYOUT.modalSizes);
			expect(state.textareaHeights).toEqual(DESKTOP_LAYOUT.textareaHeights);
			expect(state.concertoStagePosition).toEqual(DESKTOP_LAYOUT.concertoStagePosition);
		});

		it('saves to the shared settings and nothing to localStorage', () => {
			const store = useSettingsStore.getState();
			store.setModalSize('agent-switcher', { width: 700, height: 500 });
			store.setTextareaHeight('agent-nudge', 120);
			store.setConcertoStagePosition({ x: 10, y: 20 });
			expect(layoutWrites()).toEqual([
				['modalSizes', { 'agent-switcher': { width: 700, height: 500 } }],
				['textareaHeights', { 'agent-nudge': 120 }],
				['concertoStagePosition', { x: 10, y: 20 }],
			]);
			expect(stored('modalSizes')).toBeNull();
			expect(stored('textareaHeights')).toBeNull();
			expect(stored('concertoStagePosition')).toBeNull();
		});
	});

	describe('in web-desktop', () => {
		beforeEach(() => asWebDesktop(true));

		it('ignores the desktop values on load', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue(DESKTOP_LAYOUT);
			await loadAllSettings();
			const state = useSettingsStore.getState();
			expect(state.modalSizes).toEqual({});
			expect(state.textareaHeights).toEqual({});
			expect(state.concertoStagePosition).toBeNull();
		});

		it('keeps a resize in this browser and writes nothing to the shared settings', () => {
			const store = useSettingsStore.getState();
			store.setModalSize('agent-switcher', { width: 700, height: 500 });
			store.setTextareaHeight('agent-nudge', 120);
			store.setConcertoStagePosition({ x: 10, y: 20 });
			expect(layoutWrites()).toEqual([]);
			expect(stored('modalSizes')).toEqual({ 'agent-switcher': { width: 700, height: 500 } });
			expect(stored('textareaHeights')).toEqual({ 'agent-nudge': 120 });
			expect(stored('concertoStagePosition')).toEqual({ x: 10, y: 20 });
		});

		it('resets only this browser', () => {
			const store = useSettingsStore.getState();
			store.setModalSize('agent-switcher', { width: 700, height: 500 });
			store.resetModalSize('agent-switcher');
			store.setModalSize('settings', { width: 800, height: 600 });
			useSettingsStore.getState().resetModalSizes();
			expect(layoutWrites()).toEqual([]);
			expect(stored('modalSizes')).toEqual({});
		});

		it("a desktop change reloading the settings does not resize this browser's modals", async () => {
			useSettingsStore.getState().setModalSize('agent-switcher', { width: 700, height: 500 });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue(DESKTOP_LAYOUT);
			await loadAllSettings();
			expect(useSettingsStore.getState().modalSizes).toEqual({
				'agent-switcher': { width: 700, height: 500 },
			});
		});

		it('sanitizes what it reads back from localStorage', async () => {
			localStorage.setItem(
				webClientViewSettingStorageKey('modalSizes'),
				JSON.stringify({ good: { width: 600, height: 400 }, bad: { width: -1, height: 'x' } })
			);
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({});
			await loadAllSettings();
			expect(useSettingsStore.getState().modalSizes).toEqual({ good: { width: 600, height: 400 } });
		});
	});
});
