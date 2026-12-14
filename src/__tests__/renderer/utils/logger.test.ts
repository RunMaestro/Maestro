import { describe, it, expect, vi, beforeEach } from 'vitest';

// Unmock the default renderer logger stub so we test the real RendererLogger.
vi.unmock('../../../renderer/utils/logger');

let mockWebDesktop = false;
vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: () => mockWebDesktop,
}));

const serializeSpy = vi.fn((data: unknown) => data);
vi.mock('../../../shared/serializeError', () => ({
	toLoggableData: (data: unknown) => serializeSpy(data),
}));

import { logger } from '../../../renderer/utils/logger';
import { WEB_BRIDGE_STATE_EVENT } from '../../../shared/bridgeError';

describe('RendererLogger minLevel caching', () => {
	let logMock: ReturnType<typeof vi.fn>;
	let levelChangeHandler: ((level: string) => void) | null;

	beforeEach(() => {
		mockWebDesktop = false;
		serializeSpy.mockClear();
		logMock = vi.fn();
		levelChangeHandler = null;
	});

	function installLoggerBridge(initialLevel: string) {
		(window as any).maestro = {
			...(window as any).maestro,
			logger: {
				log: logMock,
				getLogLevel: vi.fn().mockResolvedValue(initialLevel),
				onLogLevelChanged: vi.fn((cb: (level: string) => void) => {
					levelChangeHandler = cb;
					return () => {
						levelChangeHandler = null;
					};
				}),
			},
		};
	}

	it('short-circuits logger.debug in O(1) before toLoggableData and IPC when minLevel is info', async () => {
		installLoggerBridge('info');

		// First call triggers async seeding from getLogLevel()
		logger.info('boot', 'App');
		await Promise.resolve();
		await Promise.resolve();

		logMock.mockClear();
		serializeSpy.mockClear();

		// Debug calls must skip both toLoggableData and IPC
		logger.debug('noisy debug', 'HotLoop', { huge: true });
		expect(serializeSpy).not.toHaveBeenCalled();
		expect(logMock).not.toHaveBeenCalled();

		// Info and higher still forward normally
		logger.info('important', 'App', { ok: true });
		expect(serializeSpy).toHaveBeenCalledTimes(1);
		expect(logMock).toHaveBeenCalledWith('info', 'important', 'App', { ok: true });
	});

	it('updates cached minLevel immediately when onLogLevelChanged fires', async () => {
		installLoggerBridge('info');

		logger.info('init', 'App');
		await Promise.resolve();
		await Promise.resolve();

		logMock.mockClear();
		logger.debug('suppressed', 'App');
		expect(logMock).not.toHaveBeenCalled();

		// Switching level to debug enables debug immediately
		levelChangeHandler?.('debug');
		logger.debug('now visible', 'App', { detail: 1 });
		expect(logMock).toHaveBeenCalledWith('debug', 'now visible', 'App', { detail: 1 });

		// Switching level to error suppresses info and warn
		logMock.mockClear();
		levelChangeHandler?.('error');
		logger.info('suppressed info', 'App');
		logger.warn('suppressed warn', 'App');
		expect(logMock).not.toHaveBeenCalled();
		logger.error('visible error', 'App');
		expect(logMock).toHaveBeenCalledWith('error', 'visible error', 'App', undefined);
	});

	it('filters below-threshold logs on web-desktop too and reacts to live logger:levelChanged', async () => {
		mockWebDesktop = true;
		installLoggerBridge('warn');

		logger.warn('boot warning', 'WebApp');
		await Promise.resolve();
		await Promise.resolve();

		logMock.mockClear();
		serializeSpy.mockClear();

		// Debug and info calls must be suppressed locally before crossing WS
		logger.debug('web debug', 'WebApp', { ok: true });
		logger.info('web info', 'WebApp', { ok: true });
		expect(serializeSpy).not.toHaveBeenCalled();
		expect(logMock).not.toHaveBeenCalled();

		// Live host log level change to debug immediately re-enables debug forwarding
		levelChangeHandler?.('debug');
		logger.debug('web debug enabled', 'WebApp', { ok: true });
		expect(logMock).toHaveBeenCalledWith('debug', 'web debug enabled', 'WebApp', { ok: true });
	});

	it('re-fetches log level when web-desktop bridge transitions to connected and ignores stale replies superseded by logger:levelChanged', async () => {
		mockWebDesktop = true;
		let currentLevel = 'warn';
		let resolvePendingRead: ((level: string) => void) | null = null;
		const getLogLevel = vi.fn(() => {
			if (resolvePendingRead === null) {
				return Promise.resolve(currentLevel);
			}
			return new Promise<string>((resolve) => {
				resolvePendingRead = resolve;
			});
		});

		(window as any).__MAESTRO_BRIDGE_STATE__ = 'connected';
		(window as any).maestro = {
			...(window as any).maestro,
			logger: {
				log: logMock,
				getLogLevel,
				onLogLevelChanged: vi.fn((cb: (level: string) => void) => {
					levelChangeHandler = cb;
					return () => {
						levelChangeHandler = null;
					};
				}),
			},
		};

		try {
			// Initial sync fetches 'warn'.
			logger.warn('initial warn', 'WebApp');
			await Promise.resolve();
			await Promise.resolve();
			expect(getLogLevel).toHaveBeenCalledTimes(1);

			logMock.mockClear();
			logger.debug('suppressed at warn', 'WebApp');
			expect(logMock).not.toHaveBeenCalled();

			// Simulate host changing level to 'debug' while disconnected, followed by reconnect recovery -> connected.
			currentLevel = 'debug';
			(window as any).__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_STATE_EVENT, { detail: { state: 'reconnecting' } })
			);
			(window as any).__MAESTRO_BRIDGE_STATE__ = 'connected';
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_STATE_EVENT, { detail: { state: 'connected' } })
			);
			await Promise.resolve();
			await Promise.resolve();
			expect(getLogLevel).toHaveBeenCalledTimes(2);

			logger.debug('re-enabled after reconnect', 'WebApp');
			expect(logMock).toHaveBeenCalledWith(
				'debug',
				're-enabled after reconnect',
				'WebApp',
				undefined
			);

			// Now simulate a slow getLogLevel reply superseded by a newer live logger:levelChanged event.
			logMock.mockClear();
			resolvePendingRead = () => {};
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_STATE_EVENT, { detail: { state: 'connected' } })
			);
			expect(getLogLevel).toHaveBeenCalledTimes(3);

			// Live level change to 'error' arrives while getLogLevel is still in flight.
			levelChangeHandler?.('error');
			// Stale getLogLevel reply ('debug') settles afterward and must be ignored.
			resolvePendingRead('debug');
			await Promise.resolve();
			await Promise.resolve();

			logger.debug('must stay suppressed', 'WebApp');
			logger.warn('must stay suppressed too', 'WebApp');
			expect(logMock).not.toHaveBeenCalled();
			logger.error('error passes', 'WebApp');
			expect(logMock).toHaveBeenCalledWith('error', 'error passes', 'WebApp', undefined);
		} finally {
			delete (window as any).__MAESTRO_BRIDGE_STATE__;
		}
	});
});
