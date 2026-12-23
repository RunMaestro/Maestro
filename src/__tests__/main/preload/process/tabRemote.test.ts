/**
 * Tests for process/tabRemote preload API
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockOn = vi.fn();
const mockRemoveListener = vi.fn();
const mockSend = vi.fn();

vi.mock('electron', () => ({
	ipcRenderer: {
		on: (...args: unknown[]) => mockOn(...args),
		removeListener: (...args: unknown[]) => mockRemoveListener(...args),
		send: (...args: unknown[]) => mockSend(...args),
	},
}));

import { createTabRemoteApi } from '../../../../main/preload/process/tabRemote';

describe('Process TabRemote Preload API', () => {
	let api: ReturnType<typeof createTabRemoteApi>;

	beforeEach(() => {
		vi.clearAllMocks();
		api = createTabRemoteApi();
	});

	it('forwards the optional desktop tab inventory with remote selection events', () => {
		const callback = vi.fn();
		const tabs = [
			{
				id: 'tab-1',
				agentSessionId: null,
				name: 'New tab',
				starred: false,
				inputValue: '',
				createdAt: 1700000000000,
				state: 'idle' as const,
			},
		];

		api.onRemoteSelectTab(callback);
		const handler = mockOn.mock.calls.find(([channel]) => channel === 'remote:selectTab')?.[1];
		handler({}, 'session-1', 'tab-1', tabs);

		expect(callback).toHaveBeenCalledWith('session-1', 'tab-1', tabs);
	});

	describe('sendRemoteNewTabResponse', () => {
		it('should send response via ipcRenderer.send', () => {
			api.sendRemoteNewTabResponse('response-channel', { tabId: 'tab-123' });

			expect(mockSend).toHaveBeenCalledWith('response-channel', { tabId: 'tab-123' });
		});

		it('should send null result', () => {
			api.sendRemoteNewTabResponse('response-channel', null);

			expect(mockSend).toHaveBeenCalledWith('response-channel', null);
		});
	});

	it('round-trips close confirmation on the per-request response channel', () => {
		const callback = vi.fn();
		const unsubscribe = api.onRemoteCloseTab(callback);
		const handler = mockOn.mock.calls.find(([channel]) => channel === 'remote:closeTab')?.[1];
		handler({}, 'session-1', 'tab-1', 'close-response');
		expect(callback).toHaveBeenCalledWith('session-1', 'tab-1', 'close-response');
		api.sendRemoteCloseTabResponse('close-response', false);
		expect(mockSend).toHaveBeenCalledWith('close-response', false);
		unsubscribe();
		expect(mockRemoveListener).toHaveBeenCalledWith('remote:closeTab', handler);
	});

	it('round-trips the canonical reopen id', () => {
		const callback = vi.fn();
		api.onRemoteReopenTab(callback);
		const handler = mockOn.mock.calls.find(([channel]) => channel === 'remote:reopenTab')?.[1];
		handler({}, 'session-1', 'tab-1', 'reopen-response');
		expect(callback).toHaveBeenCalledWith('session-1', 'tab-1', 'reopen-response');
		api.sendRemoteReopenTabResponse('reopen-response', { tabId: 'restored' });
		expect(mockSend).toHaveBeenCalledWith('reopen-response', { tabId: 'restored' });
	});

	describe('remote rename tab', () => {
		it('forwards responseChannel with rename events', () => {
			const callback = vi.fn();

			api.onRemoteRenameTab(callback);
			const handler = mockOn.mock.calls.find(([channel]) => channel === 'remote:renameTab')?.[1];
			handler({}, 'session-1', 'tab-1', 'New name', 'rename-response');

			expect(callback).toHaveBeenCalledWith('session-1', 'tab-1', 'New name', 'rename-response');
		});

		it('sends rename response via ipcRenderer.send', () => {
			api.sendRemoteRenameTabResponse('rename-response', { success: false, error: 'No tab' });

			expect(mockSend).toHaveBeenCalledWith('rename-response', {
				success: false,
				error: 'No tab',
			});
		});
	});

	describe('remote reorder tab', () => {
		it('forwards responseChannel and sends the answer back on it', () => {
			const callback = vi.fn();

			api.onRemoteReorderTab(callback);
			const handler = mockOn.mock.calls.find(([channel]) => channel === 'remote:reorderTab')?.[1];
			handler({}, 'session-1', 'tab-1', 2, 'move-response');
			expect(callback).toHaveBeenCalledWith('session-1', 'tab-1', 2, 'move-response');

			const result = { success: true, fromIndex: 0, toIndex: 2 };
			api.sendRemoteReorderTabResponse('move-response', result);
			expect(mockSend).toHaveBeenCalledWith('move-response', result);
		});
	});

	describe('remote star tab', () => {
		it('forwards responseChannel with star events', () => {
			const callback = vi.fn();

			api.onRemoteStarTab(callback);
			const handler = mockOn.mock.calls.find(([channel]) => channel === 'remote:starTab')?.[1];
			handler({}, 'session-1', 'tab-1', true, 'star-response');

			expect(callback).toHaveBeenCalledWith('session-1', 'tab-1', true, 'star-response');
		});

		it('sends star response via ipcRenderer.send', () => {
			api.sendRemoteStarTabResponse('star-response', { success: false, error: 'No session' });

			expect(mockSend).toHaveBeenCalledWith('star-response', {
				success: false,
				error: 'No session',
			});
		});
	});
});
