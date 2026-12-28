import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';

function createDeferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe('useThemeStyles', () => {
	beforeEach(() => {
		vi.resetModules();
		delete document.documentElement.dataset.themeMode;
		delete document.documentElement.dataset.gloss;
		delete document.documentElement.dataset.studio;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.doUnmock('../../../../renderer/studio.css');
		delete document.documentElement.dataset.themeMode;
		delete document.documentElement.dataset.gloss;
		delete document.documentElement.dataset.studio;
	});

	it('publishes themeMode and gloss synchronously and leaves data-studio unset when studio is false', async () => {
		const studioLoader = vi.fn(() => ({}));
		vi.doMock('../../../../renderer/studio.css', studioLoader);
		const { useThemeStyles } = await import('../../../../renderer/hooks/ui/useThemeStyles');

		renderHook(() =>
			useThemeStyles({
				themeColors: mockTheme.colors,
				themeMode: 'dark',
				glossLevel: 'medium',
				studio: false,
			})
		);

		expect(document.documentElement.dataset.themeMode).toBe('dark');
		expect(document.documentElement.dataset.gloss).toBe('medium');
		expect('studio' in document.documentElement.dataset).toBe(false);
		expect(studioLoader).not.toHaveBeenCalled();
	});

	it('lazy-loads studio.css before setting data-studio and caches the load across toggles', async () => {
		const studioLoader = vi.fn(() => ({}));
		vi.doMock('../../../../renderer/studio.css', studioLoader);
		const { useThemeStyles } = await import('../../../../renderer/hooks/ui/useThemeStyles');

		const { rerender } = renderHook(
			({ studio }: { studio: boolean }) =>
				useThemeStyles({
					themeColors: mockTheme.colors,
					themeMode: 'dark',
					glossLevel: 'subtle',
					studio,
				}),
			{ initialProps: { studio: true } }
		);

		expect(document.documentElement.dataset.themeMode).toBe('dark');
		expect(document.documentElement.dataset.gloss).toBe('subtle');
		await waitFor(() => {
			expect(document.documentElement.dataset.studio).toBe('');
		});
		expect(studioLoader).toHaveBeenCalledTimes(1);

		// Turning Studio off removes data-studio synchronously.
		rerender({ studio: false });
		expect('studio' in document.documentElement.dataset).toBe(false);

		// Turning Studio back on reuses the cached promise without reloading.
		rerender({ studio: true });
		await waitFor(() => {
			expect(document.documentElement.dataset.studio).toBe('');
		});
		expect(studioLoader).toHaveBeenCalledTimes(1);
	});

	it('does not set data-studio if studio is turned off before studio.css resolves', async () => {
		const deferred = createDeferred<Record<string, never>>();
		vi.doMock('../../../../renderer/studio.css', () => deferred.promise);
		const { useThemeStyles } = await import('../../../../renderer/hooks/ui/useThemeStyles');

		const { rerender } = renderHook(
			({ studio }: { studio: boolean }) =>
				useThemeStyles({
					themeColors: mockTheme.colors,
					themeMode: 'light',
					glossLevel: 'none',
					studio,
				}),
			{ initialProps: { studio: true } }
		);

		expect('studio' in document.documentElement.dataset).toBe(false);

		// Disable Studio before the dynamic import resolves.
		rerender({ studio: false });
		deferred.resolve({});
		await Promise.resolve();
		await Promise.resolve();

		expect('studio' in document.documentElement.dataset).toBe(false);
	});

	it('fails open and still sets data-studio if loading studio.css rejects', async () => {
		const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.doMock('../../../../renderer/studio.css', () => Promise.reject(new Error('chunk failed')));
		const { useThemeStyles } = await import('../../../../renderer/hooks/ui/useThemeStyles');

		renderHook(() =>
			useThemeStyles({
				themeColors: mockTheme.colors,
				themeMode: 'dark',
				glossLevel: 'none',
				studio: true,
			})
		);

		await waitFor(() => {
			expect(document.documentElement.dataset.studio).toBe('');
		});
		expect(consoleErrorSpy).toHaveBeenCalledWith(
			'[studio] failed to load studio.css',
			expect.any(Error)
		);
	});
});
