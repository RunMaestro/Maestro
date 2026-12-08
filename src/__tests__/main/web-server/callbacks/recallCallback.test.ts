// The Recall callback picks which window answers: a search spans every agent
// and goes to the main window, an open goes to the window that owns the agent.

import { describe, it, expect, vi, beforeEach } from 'vitest';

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

const requestFromRenderer = vi.fn();
vi.mock('../../../../main/web-server/callbacks/remoteRequest', () => ({
	requestFromRenderer: (...args: unknown[]) => requestFromRenderer(...args),
}));

import { registerTabCallbacks } from '../../../../main/web-server/callbacks/tabCallbacks';
import type { RecallCommandRequest, RecallCommandResult } from '../../../../shared/recallCommands';

type RecallCallback = (request: RecallCommandRequest) => Promise<RecallCommandResult>;

const mainWindow = { name: 'main' };
const secondWindow = { name: 'second' };

function setup(): RecallCallback {
	let recallCallback: RecallCallback | undefined;
	const server = new Proxy(
		{},
		{
			get: (_target, prop: string) =>
				prop === 'setRecallCommandCallback'
					? (callback: RecallCallback) => {
							recallCallback = callback;
						}
					: () => {},
		}
	);
	registerTabCallbacks(server as never, {
		getMainWindow: () => mainWindow as never,
		getWindowForSession: (sessionId: string) =>
			(sessionId === 'agent-2' ? secondWindow : null) as never,
	});
	return recallCallback!;
}

describe('recall callback', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		isWebContentsAvailable.mockReturnValue(true);
		requestFromRenderer.mockResolvedValue({ success: true, hits: [] });
	});

	it('sends a search to the main window over remote:recallCommand', async () => {
		const callback = setup();
		const request: RecallCommandRequest = { action: 'search', query: 'x' };
		await expect(callback(request)).resolves.toEqual({ success: true, hits: [] });

		expect(requestFromRenderer).toHaveBeenCalledWith(
			mainWindow,
			'remote:recallCommand',
			expect.objectContaining({ args: [request], timeoutMs: 15_000 })
		);
	});

	it("sends an open to the agent's owning window", async () => {
		const callback = setup();
		const request: RecallCommandRequest = {
			action: 'open',
			agentId: 'agent-2',
			tabId: 't',
			logId: 'l',
		};
		await callback(request);
		expect(requestFromRenderer.mock.calls[0][0]).toBe(secondWindow);
	});

	it('answers without asking when no window can take the request', async () => {
		isWebContentsAvailable.mockReturnValue(false);
		const callback = setup();
		await expect(callback({ action: 'search', query: 'x' })).resolves.toEqual({
			success: false,
			error: 'Maestro window is not available',
		});
		expect(requestFromRenderer).not.toHaveBeenCalled();
	});
});
