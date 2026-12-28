import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BridgeTransportError } from '../../../shared/bridgeError';

vi.unmock('../../../renderer/utils/sentry');

import {
	captureException,
	captureMessage,
	initRendererSentry,
	setSentrySdk,
} from '../../../renderer/utils/sentry';

describe('renderer sentry wrapper (lazy SDK binding)', () => {
	beforeEach(() => {
		setSentrySdk(null);
	});

	afterEach(() => {
		setSentrySdk(null);
	});

	it('is a safe no-op before setSentrySdk wires the SDK', () => {
		expect(() => captureException(new Error('pre-init'))).not.toThrow();
		expect(() => captureMessage('pre-init message')).not.toThrow();
	});

	it('forwards non-bridge errors and messages once SDK is wired', () => {
		const sdk = {
			captureException: vi.fn(),
			captureMessage: vi.fn(),
		};
		setSentrySdk(sdk);

		const err = new Error('boom');
		captureException(err, { extra: { op: 'test' } });
		expect(sdk.captureException).toHaveBeenCalledWith(err, { extra: { op: 'test' } });

		captureMessage('warn msg', { level: 'warning' });
		expect(sdk.captureMessage).toHaveBeenCalledWith('warn msg', { level: 'warning' });
	});

	it('drops expected BridgeTransportError even when SDK is wired', () => {
		const sdk = {
			captureException: vi.fn(),
			captureMessage: vi.fn(),
		};
		setSentrySdk(sdk);

		captureException(new BridgeTransportError('disconnected', 'offline'));
		expect(sdk.captureException).not.toHaveBeenCalled();
	});

	it('wires the browser Sentry shim in web-desktop independently of crashReportingBuild', async () => {
		const shim = {
			init: vi.fn(),
			setTag: vi.fn(),
			captureException: vi.fn(),
			captureMessage: vi.fn(),
		};
		const loadSdk = vi.fn(async () => shim);

		const wired = await initRendererSentry({
			isWebDesktop: true,
			isDevelopment: true,
			crashReportingBuild: false,
			appVersion: '0.22.0-RC1',
			loadSdk,
			buildDesktopInitOptions: vi.fn(() => ({})),
		});

		expect(wired).toBe(true);
		expect(loadSdk).toHaveBeenCalledTimes(1);
		expect(shim.init).not.toHaveBeenCalled();
		expect(shim.setTag).toHaveBeenCalledWith('channel', 'rc');

		const err = new Error('web-desktop error');
		captureException(err, { extra: { source: 'web' } });
		expect(shim.captureException).toHaveBeenCalledWith(err, { extra: { source: 'web' } });
	});

	it('skips loading the Electron SDK in unprovisioned desktop builds', async () => {
		const loadSdk = vi.fn();

		const wired = await initRendererSentry({
			isWebDesktop: false,
			isDevelopment: false,
			crashReportingBuild: false,
			appVersion: '0.22.0',
			getSetting: vi.fn(async () => true),
			loadSdk,
			buildDesktopInitOptions: vi.fn(() => ({})),
		});

		expect(wired).toBe(false);
		expect(loadSdk).not.toHaveBeenCalled();
	});

	it('loads and initializes the Electron SDK in provisioned production desktop builds', async () => {
		const sdk = {
			init: vi.fn(),
			setTag: vi.fn(),
			captureException: vi.fn(),
			captureMessage: vi.fn(),
		};
		const loadSdk = vi.fn(async () => sdk);
		const buildDesktopInitOptions = vi.fn((installationId?: string) => ({
			release: '0.22.0',
			installationId,
		}));

		const wired = await initRendererSentry({
			isWebDesktop: false,
			isDevelopment: false,
			crashReportingBuild: true,
			appVersion: '0.22.0',
			getSetting: vi.fn(async (key: string) =>
				key === 'crashReportingEnabled' ? true : 'install-guid-1'
			),
			loadSdk,
			buildDesktopInitOptions,
		});

		expect(wired).toBe(true);
		expect(loadSdk).toHaveBeenCalledTimes(1);
		expect(buildDesktopInitOptions).toHaveBeenCalledWith('install-guid-1');
		expect(sdk.init).toHaveBeenCalledWith({
			release: '0.22.0',
			installationId: 'install-guid-1',
		});
		expect(sdk.setTag).toHaveBeenCalledWith('channel', 'stable');
	});
});
