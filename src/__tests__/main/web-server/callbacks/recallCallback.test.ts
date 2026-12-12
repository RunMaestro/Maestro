// The Recall callback picks which window answers: a search spans every agent
// and goes to the main window, an open goes to the window that owns the agent.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ipcMain } from 'electron';

vi.mock('electron', () => ({
	ipcMain: { on: vi.fn(), once: vi.fn(), removeListener: vi.fn() },
}));

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const isWebContentsAvailable = vi.fn((_window: unknown) => true);
vi.mock('../../../../main/utils/safe-send', () => ({
	isWebContentsAvailable: (window: unknown) => isWebContentsAvailable(window),
}));

import { registerTabCallbacks } from '../../../../main/web-server/callbacks/tabCallbacks';
import type { RecallCommandRequest, RecallCommandResult } from '../../../../shared/recallCommands';

type RecallCallback = (request: RecallCommandRequest) => Promise<RecallCommandResult>;

function createMockWindow(
	name: string,
	replyValue: RecallCommandResult = { success: true, hits: [] }
) {
	const webContents = {
		name,
		send: vi.fn((...args: unknown[]) => {
			const responseChannel = args.at(-1);
			const listener = vi.mocked(ipcMain.on).mock.calls.find(([ch]) => ch === responseChannel)?.[1];
			listener?.({ sender: webContents } as never, replyValue);
		}),
	};
	return { name, webContents };
}

function setup() {
	const mainWindow = createMockWindow('main');
	const secondWindow = createMockWindow('second');
	let recallCallback: RecallCallback | undefined;
	const server = {
		registerCallbacks: (partial: { recallCommand?: RecallCallback }) => {
			if (partial.recallCommand) recallCallback = partial.recallCommand;
		},
	};
	registerTabCallbacks(server as never, {
		getMainWindow: () => mainWindow as never,
		getWindowForSession: (sessionId: string) =>
			(sessionId === 'agent-2' ? secondWindow : null) as never,
	});
	return { callback: recallCallback!, mainWindow, secondWindow };
}

describe('recall callback', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		isWebContentsAvailable.mockReturnValue(true);
	});

	it('sends a search to the main window over remote:recallCommand', async () => {
		const { callback, mainWindow, secondWindow } = setup();
		const request: RecallCommandRequest = { action: 'search', query: 'x' };
		await expect(callback(request)).resolves.toEqual({ success: true, hits: [] });

		expect(mainWindow.webContents.send).toHaveBeenCalledWith(
			'remote:recallCommand',
			request,
			expect.stringMatching(/^remote:recallCommand:response:/)
		);
		expect(secondWindow.webContents.send).not.toHaveBeenCalled();
	});

	it("sends an open to the agent's owning window", async () => {
		const { callback, mainWindow, secondWindow } = setup();
		const request: RecallCommandRequest = {
			action: 'open',
			agentId: 'agent-2',
			tabId: 't',
			logId: 'l',
		};
		await callback(request);
		expect(secondWindow.webContents.send).toHaveBeenCalledWith(
			'remote:recallCommand',
			request,
			expect.stringMatching(/^remote:recallCommand:response:/)
		);
		expect(mainWindow.webContents.send).not.toHaveBeenCalled();
	});

	it('answers without asking when no window can take the request', async () => {
		isWebContentsAvailable.mockReturnValue(false);
		const { callback, mainWindow, secondWindow } = setup();
		await expect(callback({ action: 'search', query: 'x' })).resolves.toEqual({
			success: false,
			error: 'Maestro window is not available',
		});
		expect(mainWindow.webContents.send).not.toHaveBeenCalled();
		expect(secondWindow.webContents.send).not.toHaveBeenCalled();
	});
});
