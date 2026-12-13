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

	it('keeps web-desktop pass-through without applying local minLevel filtering', async () => {
		mockWebDesktop = true;
		const getLogLevelMock = vi.fn().mockResolvedValue('error');
		(window as any).maestro = {
			...(window as any).maestro,
			logger: {
				log: logMock,
				getLogLevel: getLogLevelMock,
				onLogLevelChanged: vi.fn(() => () => {}),
			},
		};

		logger.debug('web debug', 'WebApp', { ok: true });
		await Promise.resolve();

		expect(getLogLevelMock).not.toHaveBeenCalled();
		expect(logMock).toHaveBeenCalledWith('debug', 'web debug', 'WebApp', { ok: true });
	});
});
