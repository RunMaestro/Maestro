/**
 * Tests for the tab lifecycle IPC handler (tabs:aiTabClosed).
 *
 * This is the WIRING layer W1 was missing: `cancelForTab` existed and was unit
 * tested, but nothing ever called it, so a dispatch callback armed against a tab
 * the user closed stayed armed until its timeout.
 *
 * Contracts defended:
 * - The channel is registered as a fire-and-forget `ipcMain.on` listener.
 * - A well-formed notification cancels callbacks for that exact agent+tab pair.
 * - Malformed payloads are ignored rather than reaching the registry.
 * - A missing registry (dispatch callbacks not wired yet) is a no-op, not a throw.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import { registerTabsHandlers } from '../../../../main/ipc/handlers/tabs';
import { warmAcpSessionManager } from '../../../../main/process-manager/spawners/WarmAcpSessionManager';
import {
	isRemoteEventAllowed,
	isRemoteMethodAllowed,
} from '../../../../main/web-server/handlers/bridgeDenyList';
import { getDispatchCallbackRegistry } from '../../../../main/dispatch-callbacks';
import {
	isAiTabRetryPending,
	resetAiTabRetryStateForTests,
} from '../../../../main/utils/ai-tab-retry-state';
import {
	appendUsageCapture,
	getUsageCaptures,
	__resetUsageCaptureLogForTests,
} from '../../../../main/process-listeners/context-timeline-log';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

vi.mock('../../../../main/dispatch-callbacks', () => ({
	getDispatchCallbackRegistry: vi.fn(),
}));

type TabClosedListener = (event: unknown, agentId: unknown, tabId: unknown) => void;

const ipc = createIpcMainHarness(ipcMain);
const safeSend = vi.fn();

describe('tabs IPC handlers', () => {
	let listener: TabClosedListener;
	let cancelForTab: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();

		cancelForTab = vi.fn(() => 1);
		vi.mocked(getDispatchCallbackRegistry).mockReturnValue({
			cancelForTab,
			// Structural stand-in: the handler only ever calls cancelForTab.
		} as unknown as ReturnType<typeof getDispatchCallbackRegistry>);

		registerTabsHandlers({ safeSend });

		expect(ipc.has('tabs:aiTabClosed')).toBe(true);
		listener = ipc.get('tabs:aiTabClosed') as unknown as TabClosedListener;
	});

	it('cancels armed dispatch callbacks for the closed tab', () => {
		listener({}, 'agent-1', 'tab-7');
		expect(cancelForTab).toHaveBeenCalledTimes(1);
		expect(cancelForTab).toHaveBeenCalledWith('agent-1', 'tab-7');
	});

	it('ignores malformed notifications', () => {
		const malformed: Array<[unknown, unknown]> = [
			['agent-1', ''],
			['', 'tab-7'],
			[undefined, 'tab-7'],
			['agent-1', 42],
			[{ id: 'agent-1' }, 'tab-7'],
		];
		for (const [agentId, tabId] of malformed) {
			listener({}, agentId, tabId);
		}
		expect(cancelForTab).not.toHaveBeenCalled();
	});

	it('tells every client when an ACP tab goes to another mode', () => {
		const change = { agentId: 'agent-1', tabId: 'tab-7', modeId: 'plan' };
		warmAcpSessionManager.onTabMode?.(change);
		expect(safeSend).toHaveBeenCalledWith('tabs:acpModeChanged', change);
		// A browser gets the event, and may read and set the mode.
		expect(isRemoteEventAllowed('tabs:acpModeChanged')).toBe(true);
		for (const channel of ['tabs:getAcpMode', 'tabs:setAcpMode']) {
			expect(ipc.has(channel)).toBe(true);
			expect(isRemoteMethodAllowed(channel)).toBe(true);
		}
	});

	it('is a no-op when dispatch callbacks are not wired', () => {
		vi.mocked(getDispatchCallbackRegistry).mockReturnValue(null);
		expect(() => listener({}, 'agent-1', 'tab-7')).not.toThrow();
	});

	it('retains context-timeline captures for closed AI tabs so new windows see the same agent history', () => {
		__resetUsageCaptureLogForTests();
		const sampleUsage = {
			inputTokens: 10,
			outputTokens: 5,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			totalCostUsd: 0,
			contextWindow: 200000,
		};
		appendUsageCapture('agent-1-ai-tab-7', { ...sampleUsage, inputTokens: 10 });
		appendUsageCapture('agent-1-ai-tab-8', { ...sampleUsage, inputTokens: 20 });

		listener({}, 'agent-1', 'tab-7');

		expect(getUsageCaptures('agent-1').captures.map((c) => c.usageStats.inputTokens)).toEqual([
			10, 20,
		]);
	});
});

// Agent Resilience tells main when it holds a tab's failed turn for a resend, so
// a dispatch callback armed on that tab waits for the resend instead of
// reporting the first refusal.
describe('tabs:aiTabRetryState', () => {
	type RetryStateListener = (
		event: unknown,
		agentId: unknown,
		tabId: unknown,
		pending: unknown
	) => void;
	let listener: RetryStateListener;
	let noteRetryState: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();
		noteRetryState = vi.fn();
		vi.mocked(getDispatchCallbackRegistry).mockReturnValue({
			noteRetryState,
		} as unknown as ReturnType<typeof getDispatchCallbackRegistry>);
		registerTabsHandlers({ safeSend });
		expect(ipc.has('tabs:aiTabRetryState')).toBe(true);
		listener = ipc.get('tabs:aiTabRetryState') as unknown as RetryStateListener;
	});

	it('passes the retry state for that exact agent and tab to the registry', () => {
		listener({}, 'agent-1', 'tab-7', true);
		listener({}, 'agent-1', 'tab-7', false);
		expect(noteRetryState.mock.calls).toEqual([
			['agent-1', 'tab-7', true],
			['agent-1', 'tab-7', false],
		]);
	});

	// Parity R41: a Federation client's resend of a message this desktop's own retry holds is
	// refused, read from the same notification.
	it("records the tab's retry state for main to read, and a closed tab forgets it", () => {
		resetAiTabRetryStateForTests();
		listener({}, 'agent-1', 'tab-7', true);
		expect(isAiTabRetryPending('agent-1', 'tab-7')).toBe(true);
		expect(isAiTabRetryPending('agent-1', 'tab-8')).toBe(false);
		listener({}, 'agent-1', 'tab-7', false);
		expect(isAiTabRetryPending('agent-1', 'tab-7')).toBe(false);
		listener({}, 'agent-1', 'tab-7', true);
		const closed = ipc.get('tabs:aiTabClosed') as unknown as (
			event: unknown,
			agentId: unknown,
			tabId: unknown
		) => void;
		vi.mocked(getDispatchCallbackRegistry).mockReturnValue({
			noteRetryState,
			cancelForTab: vi.fn(() => 0),
		} as unknown as ReturnType<typeof getDispatchCallbackRegistry>);
		closed({}, 'agent-1', 'tab-7');
		expect(isAiTabRetryPending('agent-1', 'tab-7')).toBe(false);
	});

	it('ignores a malformed notification', () => {
		listener({}, 'agent-1', 'tab-7', 'yes');
		listener({}, '', 'tab-7', true);
		listener({}, 'agent-1', 42, true);
		expect(noteRetryState).not.toHaveBeenCalled();
	});

	it('is a no-op when dispatch callbacks are not wired yet', () => {
		vi.mocked(getDispatchCallbackRegistry).mockReturnValue(null);
		expect(() => listener({}, 'agent-1', 'tab-7', true)).not.toThrow();
	});
});
