/**
 * useWindowSettingsSync - the settings side effects a secondary window (Quick
 * Chat) needs without running useSettings. Before it existed that window
 * loaded settings once and never applied them: its text stayed in the
 * store-default monospace face whatever typography the user picked, and a
 * change made in the main window never reached it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useWindowSettingsSync } from '../../../renderer/hooks/settings/useWindowSettingsSync';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';
import { headingFontVar, headingSizeVar } from '../../../shared/typography';

vi.mock('../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/utils/runtimeContext')>()),
	isWebDesktop: vi.fn(() => false),
}));

const SANS = 'Inter, sans-serif';

describe('useWindowSettingsSync', () => {
	let originalFontSize: string;

	beforeEach(() => {
		useSettingsStore.setState({
			settingsLoaded: false,
			fontFamily: 'Roboto Mono, Menlo, "Courier New", monospace',
			fontSize: 14,
			fontZoom: 1,
			headingTypography: {},
		});
		vi.clearAllMocks();
		vi.mocked(isWebDesktop).mockReturnValue(false);
		originalFontSize = document.documentElement.style.fontSize;
		vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ fontFamily: SANS, fontSize: 16 });
		vi.mocked(window.maestro.settings.get).mockResolvedValue(undefined);
		vi.mocked(window.maestro.settings.onExternalChange).mockReturnValue(() => {});
	});

	afterEach(() => {
		document.documentElement.style.fontSize = originalFontSize;
		document.documentElement.style.removeProperty('--maestro-font-interface');
		document.documentElement.style.removeProperty(headingFontVar('h2'));
		document.documentElement.style.removeProperty(headingSizeVar('h2'));
	});

	// Issue #2257: headings saved in Settings or by `maestro-cli display heading`
	// never reached the document root, so rendered headings kept the defaults.
	it('publishes saved heading typography and follows a change after load', async () => {
		vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
			fontFamily: SANS,
			fontSize: 16,
			headingTypography: { h2: { fontFamily: 'Georgia', fontSize: 30 } },
		});
		const root = document.documentElement.style;

		renderHook(() => useWindowSettingsSync());

		await waitFor(() => expect(root.getPropertyValue(headingSizeVar('h2'))).toBe('30px'));
		expect(root.getPropertyValue(headingFontVar('h2'))).toContain('Georgia');

		act(() => {
			useSettingsStore.setState({ headingTypography: {} });
		});

		expect(root.getPropertyValue(headingSizeVar('h2'))).toBe('');
		expect(root.getPropertyValue(headingFontVar('h2'))).toBe('');
	});

	it('loads settings and publishes the saved typography on the document root', async () => {
		renderHook(() => useWindowSettingsSync());

		await waitFor(() => expect(useSettingsStore.getState().settingsLoaded).toBe(true));
		await waitFor(() => expect(document.documentElement.style.fontSize).toBe('16px'));
		expect(document.documentElement.style.getPropertyValue('--maestro-font-interface')).toContain(
			'Inter'
		);
	});

	it('follows a typography change made after load', async () => {
		renderHook(() => useWindowSettingsSync());
		await waitFor(() => expect(document.documentElement.style.fontSize).toBe('16px'));

		act(() => {
			useSettingsStore.setState({ fontSize: 18 });
		});

		expect(document.documentElement.style.fontSize).toBe('18px');
	});

	it('reloads settings when another window or the CLI changes them without a key payload', async () => {
		let notify: ((change?: { key: string; value: unknown }) => void) | undefined;
		vi.mocked(window.maestro.settings.onExternalChange).mockImplementation(
			(handler: (change?: { key: string; value: unknown }) => void) => {
				notify = handler;
				return () => {};
			}
		);

		renderHook(() => useWindowSettingsSync());
		await waitFor(() => expect(document.documentElement.style.fontSize).toBe('16px'));
		expect(notify).toBeTypeOf('function');

		vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ fontFamily: SANS, fontSize: 20 });
		act(() => notify?.());

		await waitFor(() => expect(document.documentElement.style.fontSize).toBe('20px'));
	});

	it('applies a single changed key in O(1) without calling settings:getAll when payload is provided', async () => {
		let notify: ((change?: { key: string; value: unknown }) => void) | undefined;
		vi.mocked(window.maestro.settings.onExternalChange).mockImplementation(
			(handler: (change?: { key: string; value: unknown }) => void) => {
				notify = handler;
				return () => {};
			}
		);

		renderHook(() => useWindowSettingsSync());
		await waitFor(() => expect(document.documentElement.style.fontSize).toBe('16px'));
		vi.mocked(window.maestro.settings.getAll).mockClear();

		act(() => notify?.({ key: 'fontSize', value: 22 }));

		expect(useSettingsStore.getState().fontSize).toBe(22);
		expect(document.documentElement.style.fontSize).toBe('22px');
		expect(window.maestro.settings.getAll).not.toHaveBeenCalled();
	});

	// Main pushes every settings write to every client. A browser keeps its own
	// layout values, so the desktop's sidebar drag must not move the browser's.
	it.each([
		['a browser keeps its own', true, 300],
		['a desktop window follows', false, 512],
	])('%s panel width when another client changes one', async (_label, web, expected) => {
		vi.mocked(isWebDesktop).mockReturnValue(web);
		let notify: ((change?: { key: string; value: unknown }) => void) | undefined;
		vi.mocked(window.maestro.settings.onExternalChange).mockImplementation(
			(handler: (change?: { key: string; value: unknown }) => void) => {
				notify = handler;
				return () => {};
			}
		);

		renderHook(() => useWindowSettingsSync());
		await waitFor(() => expect(useSettingsStore.getState().settingsLoaded).toBe(true));
		vi.mocked(window.maestro.settings.getAll).mockClear();
		act(() => useSettingsStore.setState({ leftSidebarWidth: 300 }));

		act(() => notify?.({ key: 'leftSidebarWidth', value: 512 }));

		expect(useSettingsStore.getState().leftSidebarWidth).toBe(expected);
		expect(window.maestro.settings.getAll).not.toHaveBeenCalled();
	});

	it.each([
		['maxOutputLines', null],
		['pianolaAutoFixEnabled', true],
		['pianolaAutoWatchNewAgents', true],
	])('routes %s through loadAllSettings instead of raw setState fast path', async (key, value) => {
		let notify: ((change?: { key: string; value: unknown }) => void) | undefined;
		vi.mocked(window.maestro.settings.onExternalChange).mockImplementation(
			(handler: (change?: { key: string; value: unknown }) => void) => {
				notify = handler;
				return () => {};
			}
		);

		renderHook(() => useWindowSettingsSync());
		await waitFor(() => expect(useSettingsStore.getState().settingsLoaded).toBe(true));
		vi.mocked(window.maestro.settings.getAll).mockClear();
		vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
			fontFamily: SANS,
			fontSize: 16,
			[key]: value,
		});

		act(() => notify?.({ key, value }));

		await waitFor(() => expect(window.maestro.settings.getAll).toHaveBeenCalledTimes(1));
		if (key === 'maxOutputLines') {
			expect(useSettingsStore.getState().maxOutputLines).toBe(Infinity);
		}
	});

	it('queues deltas arriving before initial hydration and applies them in arrival order after load', async () => {
		let notify: ((change?: { key: string; value: unknown }) => void) | undefined;
		vi.mocked(window.maestro.settings.onExternalChange).mockImplementation(
			(handler: (change?: { key: string; value: unknown }) => void) => {
				notify = handler;
				return () => {};
			}
		);
		let resolveGetAll!: (val: Record<string, unknown>) => void;
		vi.mocked(window.maestro.settings.getAll).mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveGetAll = resolve;
				})
		);

		renderHook(() => useWindowSettingsSync());
		expect(useSettingsStore.getState().settingsLoaded).toBe(false);

		// Deltas arrive while initial settings:getAll is still in flight
		act(() => {
			notify?.({ key: 'fontSize', value: 20 });
			notify?.({ key: 'fontSize', value: 24 });
		});
		// Must not apply fast path before initial hydration completes
		expect(useSettingsStore.getState().fontSize).toBe(14);

		// Complete initial hydration with older snapshot (fontSize: 16)
		await act(async () => {
			resolveGetAll({ fontFamily: SANS, fontSize: 16 });
			await Promise.resolve();
		});

		await waitFor(() => expect(useSettingsStore.getState().settingsLoaded).toBe(true));
		expect(useSettingsStore.getState().fontSize).toBe(24);
		expect(document.documentElement.style.fontSize).toBe('24px');
		expect(window.maestro.settings.getAll).toHaveBeenCalledTimes(1);
	});
});
