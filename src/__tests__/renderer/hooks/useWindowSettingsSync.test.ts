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
import { loadSettingsStorePrompts, useSettingsStore } from '../../../renderer/stores/settingsStore';

const SANS = 'Inter, sans-serif';

describe('useWindowSettingsSync', () => {
	let originalFontSize: string;

	beforeEach(() => {
		useSettingsStore.setState({
			settingsLoaded: false,
			fontFamily: 'Roboto Mono, Menlo, "Courier New", monospace',
			fontSize: 14,
		});
		vi.clearAllMocks();
		originalFontSize = document.documentElement.style.fontSize;
		vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ fontFamily: SANS, fontSize: 16 });
		vi.mocked(window.maestro.settings.get).mockResolvedValue(undefined);
		vi.mocked(window.maestro.settings.onExternalChange).mockReturnValue(() => {});
	});

	afterEach(() => {
		document.documentElement.style.fontSize = originalFontSize;
		document.documentElement.style.removeProperty('--maestro-font-interface');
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

	it('reloads settings when another window or the CLI changes them', async () => {
		let notify: (() => void) | undefined;
		vi.mocked(window.maestro.settings.onExternalChange).mockImplementation(
			(handler: () => void) => {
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

	it('refreshes the default /commit after a prompt change with no persisted command row', async () => {
		const previous = useSettingsStore.getState().customAICommands;
		let notify: ((refreshCommitPrompt?: boolean) => void) | undefined;
		vi.mocked(window.maestro.settings.onExternalChange).mockImplementation((handler) => {
			notify = handler;
			return () => {};
		});
		useSettingsStore.setState({
			customAICommands: [
				{ id: 'commit', command: '/commit', description: 'Commit', prompt: 'Old default' },
			],
		});
		try {
			renderHook(() => useWindowSettingsSync());
			await waitFor(() => expect(useSettingsStore.getState().settingsLoaded).toBe(true));
			vi.mocked(window.maestro.prompts.get).mockResolvedValueOnce({
				success: true,
				content: 'New default',
			});
			act(() => notify?.(true));
			await waitFor(() =>
				expect(useSettingsStore.getState().customAICommands[0].prompt).toBe('New default')
			);
		} finally {
			useSettingsStore.setState({ customAICommands: previous });
		}
	});

	it.each(['identical default', 'direct override'] as const)(
		'handles an ordinary notification with an %s during a /commit refresh',
		async (kind) => {
			const previous = useSettingsStore.getState().customAICommands;
			const previousPrompt = previous.find(({ id }) => id === 'commit')?.prompt ?? '';
			const settings = Promise.withResolvers<unknown>();
			const readingSettings = Promise.withResolvers<void>();
			let notify: ((refreshCommitPrompt?: boolean) => void) | undefined;
			vi.mocked(window.maestro.settings.onExternalChange).mockImplementation((handler) => {
				notify = handler;
				return () => {};
			});
			const getCommit = () =>
				useSettingsStore.getState().customAICommands.find(({ id }) => id === 'commit');
			try {
				vi.mocked(window.maestro.prompts.get).mockResolvedValueOnce({
					success: true,
					content: 'P1',
				});
				await loadSettingsStorePrompts(true);
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					customAICommands: [],
					fontSize: 16,
				});
				renderHook(() => useWindowSettingsSync());
				await waitFor(() => expect(getCommit()?.prompt).toBe('P1'));
				vi.mocked(window.maestro.prompts.get).mockResolvedValueOnce({
					success: true,
					content: 'P2',
				});
				vi.mocked(window.maestro.settings.get).mockImplementationOnce(() => {
					readingSettings.resolve();
					return settings.promise;
				});
				act(() => notify?.(true));
				await readingSettings.promise;

				const override = kind === 'direct override';
				vi.mocked(window.maestro.settings.getAll).mockResolvedValueOnce({
					customAICommands: override ? [{ ...getCommit()!, prompt: 'Direct override' }] : [],
					fontSize: 20,
				});
				act(() => notify?.());
				await waitFor(() => expect(document.documentElement.style.fontSize).toBe('20px'));
				expect(getCommit()?.prompt).toBe(override ? 'Direct override' : 'P1');

				await act(async () => settings.resolve([]));
				expect(getCommit()?.prompt).toBe(override ? 'Direct override' : 'P2');
			} finally {
				vi.mocked(window.maestro.prompts.get).mockResolvedValueOnce({
					success: true,
					content: previousPrompt,
				});
				await loadSettingsStorePrompts(true);
				useSettingsStore.setState({ customAICommands: previous });
			}
		}
	);
});
