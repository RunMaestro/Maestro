// Covers the set_setting WebSocket command. Switching Web Login is account
// administration and the desktop is the administrator, so a browser socket may
// not change `encoreFeatures.webLogin`, while `maestro-cli encore` (a CLI
// socket) still can.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const settingsGet = vi.fn();
vi.mock('../../../../main/stores/getters', () => ({
	getSettingsStore: () => ({ get: settingsGet }),
}));

import { handleSetSetting } from '../../../../main/web-server/handlers/messageHandlers/settings';
import type {
	MessageHandlerContext,
	WebClient,
} from '../../../../main/web-server/handlers/messageHandlers/types';

function createContext() {
	const setSetting = vi.fn().mockResolvedValue(true);
	const ctx = {
		callbacks: { setSetting },
		send: vi.fn(),
		sendError: vi.fn(),
	} as unknown as MessageHandlerContext;
	return { ctx, setSetting };
}

function createClient(cli: boolean): WebClient {
	return {
		socket: { send: vi.fn() } as unknown as WebClient['socket'],
		id: 'client-1',
		connectedAt: 0,
		cli,
	};
}

describe('set_setting handler', () => {
	beforeEach(() => {
		settingsGet.mockReset();
		settingsGet.mockImplementation((key: string) =>
			key === 'encoreFeatures' ? { webLogin: true, directorNotes: false } : undefined
		);
	});

	it('refuses encoreFeatures writes from a browser socket', () => {
		const { ctx, setSetting } = createContext();
		handleSetSetting(ctx, createClient(false), {
			type: 'set_setting',
			key: 'encoreFeatures',
			value: { webLogin: false, directorNotes: true },
		});

		expect(setSetting).not.toHaveBeenCalled();
		expect(ctx.sendError).toHaveBeenCalledWith(
			expect.anything(),
			"Setting key 'encoreFeatures' is not modifiable from the web interface"
		);
	});

	it('lets maestro-cli switch webLogin', () => {
		const { ctx, setSetting } = createContext();
		handleSetSetting(ctx, createClient(true), {
			type: 'set_setting',
			key: 'encoreFeatures',
			value: { webLogin: false },
		});

		expect(setSetting).toHaveBeenCalledWith('encoreFeatures', { webLogin: false });
		expect(settingsGet).not.toHaveBeenCalled();
	});

	it('passes other settings from a browser through unchanged', () => {
		const { ctx, setSetting } = createContext();
		handleSetSetting(ctx, createClient(false), {
			type: 'set_setting',
			key: 'activeThemeId',
			value: 'dracula',
		});

		expect(setSetting).toHaveBeenCalledWith('activeThemeId', 'dracula');
		expect(settingsGet).not.toHaveBeenCalled();
	});
});
