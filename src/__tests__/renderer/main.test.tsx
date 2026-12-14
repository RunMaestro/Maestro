import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, waitFor } from '@testing-library/react';

describe('renderer main.tsx window mode bootstrapping', () => {
	const originalSearch = window.location.search;
	const originalHref = window.location.href;

	beforeEach(() => {
		vi.resetModules();
		vi.stubGlobal('__CRASH_REPORTING_BUILD__', false);
		vi.stubGlobal('__APP_VERSION__', '1.0.0');
		document.body.innerHTML = '<div id="initial-splash"></div><div id="root"></div>';
		document.documentElement.className = '';
		document.body.className = '';
	});

	afterEach(() => {
		window.history.replaceState({}, '', originalHref || '/' + originalSearch);
		vi.doUnmock('react-dom/client');
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('defers MainAppRoot import to React.lazy instead of eagerly loading during module eval', async () => {
		const mainAppFactory = vi.fn(() => ({
			MainAppRoot: () => <div data-testid="main-app-root" />,
		}));
		const renderSpy = vi.fn();

		vi.doMock('react-dom/client', () => ({
			default: {
				createRoot: vi.fn(() => ({ render: renderSpy })),
			},
		}));
		vi.doMock('../../renderer/wdyr', () => ({}));
		vi.doMock('../../renderer/index.css', () => ({}));
		vi.doMock('../../renderer/MainAppRoot', mainAppFactory);
		vi.doMock('../../renderer/utils/motionPause', () => ({ installMotionPause: vi.fn() }));
		vi.doMock('../../renderer/utils/sentry', () => ({
			captureException: vi.fn(),
			initRendererSentry: vi.fn().mockResolvedValue(undefined),
		}));

		window.history.replaceState({}, '', '/');
		await import('../../renderer/main');
		await Promise.resolve();

		// With React render stubbed out so React.lazy never runs, main.tsx must not
		// eagerly fetch MainAppRoot during initial module evaluation (which delays
		// DOMContentLoaded and first paint).
		expect(renderSpy).toHaveBeenCalledTimes(1);
		expect(mainAppFactory).not.toHaveBeenCalled();
	});

	it('lazily loads and mounts MainAppRoot on primary app windows', async () => {
		const mainAppFactory = vi.fn(() => ({
			MainAppRoot: () => <div data-testid="main-app-root" />,
		}));
		const installMotionPause = vi.fn();

		vi.doMock('../../renderer/wdyr', () => ({}));
		vi.doMock('../../renderer/index.css', () => ({}));
		vi.doMock('../../renderer/MainAppRoot', mainAppFactory);
		vi.doMock('../../renderer/utils/motionPause', () => ({ installMotionPause }));
		vi.doMock('../../renderer/utils/sentry', () => ({
			captureException: vi.fn(),
			initRendererSentry: vi.fn().mockResolvedValue(undefined),
		}));

		window.history.replaceState({}, '', '/');
		await act(async () => {
			await import('../../renderer/main');
		});

		await waitFor(() => {
			expect(document.querySelector('[data-testid="main-app-root"]')).not.toBeNull();
		});
		expect(mainAppFactory).toHaveBeenCalledTimes(1);
		expect(installMotionPause).toHaveBeenCalledTimes(1);
	});

	it.each([
		['?quickChat', 'quick-chat-window', '../../renderer/quickChat/QuickChatRoot', 'QuickChatRoot'],
		['?cadenzaHud', 'cadenza-hud', '../../renderer/cadenzaHud', 'CadenzaHudRoot'],
		[
			'?floatingWidget=gauge',
			'floating-widget-window',
			'../../renderer/floatingWidget/FloatingWidgetRoot',
			'FloatingWidgetRoot',
		],
	])(
		'does not load MainAppRoot for secondary window mode %s',
		async (query, expectedClass, targetModule, exportName) => {
			const mainAppFactory = vi.fn(() => ({
				MainAppRoot: () => <div data-testid="main-app-root" />,
			}));

			vi.doMock('../../renderer/wdyr', () => ({}));
			vi.doMock('../../renderer/index.css', () => ({}));
			vi.doMock('../../renderer/MainAppRoot', mainAppFactory);
			vi.doMock(targetModule, () => ({
				[exportName]: () => <div data-testid="secondary-root" />,
			}));
			vi.doMock('../../renderer/utils/motionPause', () => ({ installMotionPause: vi.fn() }));
			vi.doMock('../../renderer/utils/sentry', () => ({
				captureException: vi.fn(),
				initRendererSentry: vi.fn().mockResolvedValue(undefined),
			}));

			window.history.replaceState({}, '', `/${query}`);
			await act(async () => {
				await import('../../renderer/main');
			});

			await waitFor(() => {
				expect(document.querySelector('[data-testid="secondary-root"]')).not.toBeNull();
			});
			expect(document.documentElement.classList.contains(expectedClass)).toBe(true);
			expect(mainAppFactory).not.toHaveBeenCalled();
		}
	);
});
