import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain, type BrowserWindow } from 'electron';
import { createQuickChatController } from '../../../main/quick-chat/quick-chat-controller';
import { summonMainWindow } from '../../../main/global-hotkey-manager';
import { requestFromRenderer } from '../../../main/web-server/callbacks/remoteRequest';
import { broadcastBridgeEvent } from '../../../main/web-server/handlers/bridgeHandlers';
import { EMPTY_QUICK_CHAT_SNAPSHOT, type QuickChatCommand } from '../../../shared/quickChat';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() } }));
vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../main/global-hotkey-manager', () => ({
	setNamedGlobalHotkey: vi.fn(() => true),
	summonMainWindow: vi.fn(),
}));
vi.mock('../../../main/utils/safe-send', () => ({ isWebContentsAvailable: () => true }));
vi.mock('../../../main/web-server/callbacks/remoteRequest', () => ({
	requestFromRenderer: vi.fn(),
}));
vi.mock('../../../main/web-server/handlers/bridgeHandlers', () => ({
	broadcastBridgeEvent: vi.fn(),
}));
vi.mock('../../../main/quick-chat/quick-chat-window', () => ({
	getQuickChatWindow: () => null,
}));

describe('Quick Chat controller and browser clients', () => {
	const appWindow = {} as BrowserWindow;
	const controller = createQuickChatController({
		settingsStore: { get: () => undefined, onDidChange: vi.fn() },
		windowDeps: {} as never,
		getMainWindow: () => appWindow,
		getWindowForSession: () => appWindow,
		recentsStore: { get: () => [], set: vi.fn() } as never,
	});
	const changed = ['quickChat:snapshotChanged', [], undefined, 'browser'];

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(requestFromRenderer).mockResolvedValue({
			ok: true,
			snapshot: { ...EMPTY_QUICK_CHAT_SNAPSHOT, chatId: 'c1' },
		});
	});

	it('tells browsers after a command, and never sends them the chat', async () => {
		await controller.runCommand({ type: 'sync' });
		expect(vi.mocked(broadcastBridgeEvent).mock.calls).toEqual([changed]);
	});

	it('tells browsers when the engine reports a streamed reply', () => {
		controller.init();
		const report = vi.mocked(ipcMain.on).mock.calls.find(([c]) => c === 'quickChat:snapshot')![1];
		vi.mocked(broadcastBridgeEvent).mockClear();
		report({} as never, { ...EMPTY_QUICK_CHAT_SNAPSHOT, busy: true });
		expect(vi.mocked(broadcastBridgeEvent).mock.calls).toEqual([changed]);
	});

	it.each([
		['brings Maestro forward', { type: 'reveal' }, 1],
		['leaves the desktop alone', { type: 'reveal', background: true }, 0],
	] as Array<[string, QuickChatCommand, number]>)('%s for %o', async (_name, command, times) => {
		await controller.runCommand(command);
		expect(summonMainWindow).toHaveBeenCalledTimes(times);
	});
});
