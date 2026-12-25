/**
 * Tests for CallbackRegistry
 *
 * The CallbackRegistry centralizes all callback storage for the WebServer.
 * It provides bulk registration (`registerCallbacks`), typed dispatch (`call`),
 * message-handler projection (`toMessageHandlerCallbacks`), and safe fallback
 * defaults when callbacks are not registered.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CallbackRegistry } from '../../../../main/web-server/managers/CallbackRegistry';
import { interruptTurnFailure, type InterruptTurnResult } from '../../../../shared/turnInterrupt';
import type {
	SessionData,
	SessionDetail,
	CustomAICommand,
	Theme,
} from '../../../../main/web-server/types';
import type { HistoryEntry } from '../../../../shared/types';

describe('CallbackRegistry', () => {
	let registry: CallbackRegistry;

	beforeEach(() => {
		registry = new CallbackRegistry();
	});

	describe('initial state (safe defaults)', () => {
		it('returns safe sync defaults when no callbacks are registered', () => {
			expect(registry.call('getSessions')).toEqual([]);
			expect(registry.call('getSessionDetail', 'session-1')).toBeNull();
			expect(registry.call('getSessionDetail', 'session-1', 'tab-1')).toBeNull();
			expect(registry.call('getTheme')).toBeNull();
			expect(registry.call('getCustomCommands')).toEqual([]);
			expect(registry.call('writeToSession', 'session-1', 'data')).toBe(false);
			expect(registry.call('getHistory')).toEqual([]);
			expect(registry.call('getHistory', '/project', 'session-1')).toEqual([]);
			expect(registry.call('getDebugPackageDeps')).toBeNull();
			expect(registry.getSettings()).toMatchObject({ theme: 'dracula', shortcuts: {} });
		});

		it('returns safe async defaults when no callbacks are registered', async () => {
			expect(await registry.executeCommand('session-1', 'ls')).toEqual({
				accepted: false,
				reason: 'not-configured',
			});
			expect(await registry.interruptSession('session-1', 'tab-1')).toMatchObject({
				success: false,
				code: 'RENDERER_UNAVAILABLE',
				sessionId: 'session-1',
				tabId: 'tab-1',
				wasBusy: false,
			});
			expect(await registry.call('switchMode', 'session-1', 'terminal')).toBe(false);
			expect(await registry.call('selectSession', 'session-1')).toBe(false);
			expect(await registry.call('selectSession', 'session-1', 'tab-1')).toBe(false);
			expect(await registry.call('selectTab', 'session-1', 'tab-1')).toBe(false);
			expect(await registry.newTab('session-1')).toBeNull();
			expect(await registry.call('closeTab', 'session-1', 'tab-1')).toBe(false);
			expect(await registry.call('renameTab', 'session-1', 'tab-1', 'New Name')).toBe(false);
			expect(await registry.call('triggerCueSubscription', 'my-sub')).toEqual({ success: false });
			await expect(
				registry.call('browserViewport', { sessionId: 'session-1', tab: 'tab-1' })
			).resolves.toEqual({ success: false, error: 'Browser viewport not configured' });
			await expect(
				registry.call('designPickCommand', { action: 'list', sessionId: 'session-1' })
			).resolves.toEqual({ success: false, error: 'Browser Design Mode not configured' });
			expect(await registry.call('steerGroupChat', 'chat-1', { message: 'hi' })).toMatchObject({
				outcome: 'unavailable',
			});
			await expect(registry.editGroupChatQueuedItem('chat-1', 'item-1', 'hi')).rejects.toThrow(
				'Group chat queue editing is not configured'
			);
			await expect(
				registry.cueParityAction('cue_settings_get', {}, { cli: true, clientId: 'c1' })
			).rejects.toThrow('Cue parity actions are not available');
			await expect(
				registry.interactMovementDesigner('m1', { kind: 'click', selector: '#ok' })
			).resolves.toMatchObject({ ok: false, action: 'click', selector: '#ok' });
		});
	});

	describe('hasCallback()', () => {
		const callbackNames = [
			'getSessions',
			'getSessionDetail',
			'getTheme',
			'getCustomCommands',
			'writeToSession',
			'executeCommand',
			'interruptSession',
			'switchMode',
			'selectSession',
			'selectTab',
			'newTab',
			'closeTab',
			'renameTab',
			'getHistory',
		] as const;

		it('returns false for all callback names before any are set', () => {
			for (const name of callbackNames) {
				expect(registry.hasCallback(name)).toBe(false);
			}
		});

		it('returns true for registered callbacks without affecting others', () => {
			registry.registerCallbacks({ getSessions: () => [] });
			expect(registry.hasCallback('getSessions')).toBe(true);
			expect(registry.hasCallback('getSessionDetail')).toBe(false);
			expect(registry.hasCallback('executeCommand')).toBe(false);
			expect(registry.hasCallback('getHistory')).toBe(false);

			registry.registerCallbacks({
				getSessionDetail: () => null,
				getTheme: () => null,
				getCustomCommands: () => [],
				writeToSession: () => false,
				executeCommand: async () => ({ accepted: false }),
				interruptSession: async () => interruptTurnFailure('session-1', null, 'SIGNAL_FAILED', 'x'),
				switchMode: async () => false,
				selectSession: async () => false,
				selectTab: async () => false,
				newTab: async () => null,
				closeTab: async () => false,
				renameTab: async () => false,
				getHistory: () => [],
			});
			for (const name of callbackNames) {
				expect(registry.hasCallback(name)).toBe(true);
			}
		});
	});

	describe('sync callback dispatch', () => {
		it('forwards getSessions and calls it on every invocation', () => {
			const sessions: SessionData[] = [
				{
					id: 'session-1',
					name: 'Test Session',
					toolType: 'claude-code',
					state: 'idle',
					inputMode: 'ai',
					cwd: '/home/user/project',
					groupId: null,
					groupName: null,
					groupEmoji: null,
				},
			];
			const callback = vi.fn().mockReturnValue(sessions);
			registry.registerCallbacks({ getSessions: callback });
			expect(registry.call('getSessions')).toEqual(sessions);
			registry.call('getSessions');
			expect(callback).toHaveBeenCalledTimes(2);
		});

		it('forwards getSessionDetail with optional tabId', () => {
			const detail: SessionDetail = {
				id: 'session-1',
				name: 'Test Session',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/home/user/project',
				aiLogs: [{ timestamp: Date.now(), content: 'Hello', type: 'ai' }],
				shellLogs: [],
			};
			const callback = vi.fn().mockReturnValue(detail);
			registry.registerCallbacks({ getSessionDetail: callback });
			expect(registry.call('getSessionDetail', 'session-42')).toEqual(detail);
			expect(callback).toHaveBeenLastCalledWith('session-42');
			registry.call('getSessionDetail', 'session-42', 'tab-7');
			expect(callback).toHaveBeenLastCalledWith('session-42', 'tab-7');
		});

		it('forwards getTheme, getCustomCommands, writeToSession, getHistory, and getDebugPackageDeps', () => {
			const theme = { name: 'dark', background: '#000' } as unknown as Theme;
			const commands: CustomAICommand[] = [
				{ id: 'cmd-1', command: '/test', description: 'Run tests', prompt: 'Run the test suite' },
			];
			const history = [
				{ id: 'h1', title: 'Session 1', timestamp: Date.now(), projectPath: '/project' },
			] as unknown as HistoryEntry[];
			const writeCb = vi.fn().mockReturnValue(true);
			const historyCb = vi.fn().mockReturnValue(history);
			const deps = { getAgentDetector: () => null } as any;

			registry.registerCallbacks({
				getTheme: () => theme,
				getCustomCommands: () => commands,
				writeToSession: writeCb,
				getHistory: historyCb,
				getDebugPackageDeps: () => deps,
			});

			expect(registry.call('getTheme')).toEqual(theme);
			expect(registry.call('getCustomCommands')).toEqual(commands);
			expect(registry.call('writeToSession', 'session-99', 'test-data')).toBe(true);
			expect(writeCb).toHaveBeenCalledWith('session-99', 'test-data');
			expect(registry.call('getHistory', '/home/user/project', 'session-20')).toEqual(history);
			expect(historyCb).toHaveBeenCalledWith('/home/user/project', 'session-20');
			expect(registry.call('getDebugPackageDeps')).toBe(deps);
		});
	});

	describe('async and custom callback dispatch', () => {
		it('executeCommand preserves positional args and trims absent trailing receipt/dispatch args', async () => {
			const callback = vi.fn().mockResolvedValue({ accepted: true });
			registry.registerCallbacks({ executeCommand: callback });

			expect(await registry.executeCommand('session-5', 'npm test')).toEqual({ accepted: true });
			expect(callback).toHaveBeenLastCalledWith(
				'session-5',
				'npm test',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined
			);

			const images = ['data:image/png;base64,abc'];
			await registry.executeCommand('session-5', 'look', 'ai', 'tab-xyz', true, images);
			expect(callback).toHaveBeenLastCalledWith(
				'session-5',
				'look',
				'ai',
				'tab-xyz',
				true,
				images,
				undefined,
				undefined,
				undefined
			);

			await registry.executeCommand(
				'session-5',
				'guarded',
				'ai',
				'tab-1',
				false,
				undefined,
				true,
				undefined,
				undefined,
				true,
				'dispatch-1'
			);
			expect(callback).toHaveBeenLastCalledWith(
				'session-5',
				'guarded',
				'ai',
				'tab-1',
				false,
				undefined,
				true,
				undefined,
				undefined,
				true,
				'dispatch-1'
			);

			await registry.executeCommand(
				'session-5',
				'answer',
				'ai',
				'tab-1',
				false,
				undefined,
				true,
				undefined,
				undefined,
				undefined,
				'log-9'
			);
			expect(callback).toHaveBeenLastCalledWith(
				'session-5',
				'answer',
				'ai',
				'tab-1',
				false,
				undefined,
				true,
				undefined,
				undefined,
				undefined,
				'log-9'
			);
		});

		it('passes the consult chain so `dispatch` keeps spending one budget across the boundary', async () => {
			const callback = vi.fn().mockResolvedValue(true);
			registry.registerCallbacks({ executeCommand: callback });

			const consultChain = { chainId: 'chain-1', depth: 2 };
			await registry.executeCommand(
				'session-5',
				'follow up',
				'ai',
				undefined,
				undefined,
				undefined,
				undefined,
				consultChain
			);

			expect(callback).toHaveBeenCalledWith(
				'session-5',
				'follow up',
				'ai',
				undefined,
				undefined,
				undefined,
				undefined,
				consultChain,
				undefined
			);
		});

		it('interruptSession forwards sessionId and optional tabId', async () => {
			const stopped: InterruptTurnResult = {
				success: true,
				sessionId: 'session-1',
				tabId: null,
				wasBusy: true,
				interrupted: true,
				stoppedTabIds: ['tab-1'],
				exited: true,
			};
			const callback = vi.fn().mockResolvedValue(stopped);
			registry.registerCallbacks({ interruptSession: callback });

			expect(await registry.interruptSession('session-77')).toBe(stopped);
			expect(callback).toHaveBeenLastCalledWith('session-77', undefined);
			await registry.interruptSession('session-77', 'tab-9');
			expect(callback).toHaveBeenLastCalledWith('session-77', 'tab-9');
		});

		it('forwards tab, browser, group-chat, and cue callbacks cleanly', async () => {
			const switchMode = vi.fn().mockResolvedValue(true);
			const selectSession = vi.fn().mockResolvedValue(true);
			const selectTab = vi.fn().mockResolvedValue(true);
			const newTab = vi.fn().mockResolvedValue({ tabId: 'tab-new' });
			const closeTab = vi.fn().mockResolvedValue(true);
			const renameTab = vi.fn().mockResolvedValue(true);
			const viewportAnswer = { success: true, tabId: 'tab-1', preset: 'phone', previous: 'fit' };
			const browserViewport = vi.fn().mockResolvedValue(viewportAnswer);
			const designAnswer = { success: true, aiTabId: 'ai-1', picks: [] };
			const designPickCommand = vi.fn().mockResolvedValue(designAnswer);
			const steerAnswer = { outcome: 'delivered' as const, targets: ['Moderator'] };
			const steerGroupChat = vi.fn().mockResolvedValue(steerAnswer);
			const triggerAnswer = { success: true };
			const triggerCueSubscription = vi.fn().mockResolvedValue(triggerAnswer);

			registry.registerCallbacks({
				switchMode,
				selectSession,
				selectTab,
				newTab,
				closeTab,
				renameTab,
				browserViewport,
				designPickCommand,
				steerGroupChat,
				triggerCueSubscription,
			});

			expect(await registry.call('switchMode', 'session-3', 'terminal')).toBe(true);
			expect(switchMode).toHaveBeenCalledWith('session-3', 'terminal');

			expect(await registry.call('selectSession', 'session-10', 'tab-2')).toBe(true);
			expect(selectSession).toHaveBeenCalledWith('session-10', 'tab-2');

			expect(await registry.call('selectTab', 'session-8', 'tab-4')).toBe(true);
			expect(selectTab).toHaveBeenCalledWith('session-8', 'tab-4');

			expect(await registry.newTab('session-15')).toEqual({ tabId: 'tab-new' });
			expect(newTab).toHaveBeenCalledWith('session-15', undefined);

			expect(await registry.call('closeTab', 'session-6', 'tab-3')).toBe(true);
			expect(closeTab).toHaveBeenCalledWith('session-6', 'tab-3');

			expect(await registry.call('renameTab', 'session-2', 'tab-5', 'My Renamed Tab')).toBe(true);
			expect(renameTab).toHaveBeenCalledWith('session-2', 'tab-5', 'My Renamed Tab');

			const vpReq = { sessionId: 'session-1', tab: 'tab-1', preset: 'phone' as const };
			expect(await registry.call('browserViewport', vpReq)).toBe(viewportAnswer);
			expect(browserViewport).toHaveBeenCalledWith(vpReq);

			const dpReq = { action: 'remove' as const, sessionId: 'session-1', pickId: 'pick-1' };
			expect(await registry.call('designPickCommand', dpReq)).toBe(designAnswer);
			expect(designPickCommand).toHaveBeenCalledWith(dpReq);

			expect(await registry.call('steerGroupChat', 'chat-1', { itemId: 'item-1' })).toBe(
				steerAnswer
			);
			expect(steerGroupChat).toHaveBeenCalledWith('chat-1', { itemId: 'item-1' });

			expect(await registry.call('triggerCueSubscription', 'my-sub', 'prompt', 'agent-xyz')).toBe(
				triggerAnswer
			);
			expect(triggerCueSubscription).toHaveBeenCalledWith('my-sub', 'prompt', 'agent-xyz');
		});
	});

	describe('replacement and toMessageHandlerCallbacks()', () => {
		it('replaces previously registered callbacks and reflects updates through the message-handler view', async () => {
			const view = registry.toMessageHandlerCallbacks();
			const first = vi.fn().mockReturnValue([{ id: 'first' }]);
			const second = vi.fn().mockReturnValue([{ id: 'second' }]);

			registry.registerCallbacks({ getSessions: first as any });
			expect(view.getSessions()).toEqual([{ id: 'first' }]);

			registry.registerCallbacks({ getSessions: second as any });
			expect(view.getSessions()).toEqual([{ id: 'second' }]);
			expect(first).toHaveBeenCalledTimes(1);

			const firstExec = vi.fn().mockResolvedValue({ accepted: true });
			const secondExec = vi.fn().mockResolvedValue({ accepted: false, reason: 'busy' });
			registry.registerCallbacks({ executeCommand: firstExec });
			expect(await view.executeCommand('s1', 'cmd1')).toEqual({ accepted: true });
			registry.registerCallbacks({ executeCommand: secondExec });
			expect(await view.executeCommand('s1', 'cmd2')).toEqual({ accepted: false, reason: 'busy' });
			expect(firstExec).toHaveBeenCalledTimes(1);
			expect(secondExec).toHaveBeenCalledTimes(1);
		});
	});
});
