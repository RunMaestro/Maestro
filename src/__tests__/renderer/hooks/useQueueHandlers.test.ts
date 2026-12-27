/**
 * Tests for useQueueHandlers hook
 *
 * Tests:
 *   - handleRemoveQueueItem: removes item from queue, no-op for missing item, only affects target session
 *   - handleSwitchQueueSession: sets active session ID, reopens the queued item's tab when closed
 *   - handleReorderQueueItems: move item up, move item down, first to last, last to first, only affects target session, empty queue edge case
 *   - handleForceSendQueueItem: out-of-turn dispatch, busy-tab guard, forceParallel stamping, failure re-queue
 *   - handleSteerQueueItem: verdict handling (delivered drops, refused keeps, unknown pauses), stale-card and non-Claude guards
 *   - Return type completeness
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resetStore } from '../../helpers/resetStores';
import { renderHook, act, cleanup } from '@testing-library/react';
import type { Session, QueuedItem } from '../../../renderer/types';

// A hosted agent's queue actions go to its host; the test reads which one went.
const removeMirrorQueuedItem = vi.fn(async () => undefined);
const moveMirrorQueuedItem = vi.fn(async () => undefined);
vi.mock('../../../renderer/services/peerMirror', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/peerMirror')>()),
	removeMirrorQueuedItem: (...args: unknown[]) => removeMirrorQueuedItem(...(args as [])),
	moveMirrorQueuedItem: (...args: unknown[]) => moveMirrorQueuedItem(...(args as [])),
}));

// ============================================================================
// Imports (after mocks)
// ============================================================================

import { useQueueHandlers } from '../../../renderer/hooks/agent/useQueueHandlers';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

// ============================================================================
// Helpers
// ============================================================================

function createQueuedItem(overrides: Partial<QueuedItem> = {}): QueuedItem {
	return {
		id: 'item-1',
		timestamp: Date.now(),
		tabId: 'tab-1',
		type: 'message',
		text: 'Test message',
		...overrides,
	};
}

function createSession(overrides: Partial<Session> = {}): Session {
	return createMockSession({
		id: 'sess-1',
		port: 3001,
		fileTreeAutoRefreshInterval: 180,
		shellCwd: '/test/project',
		aiCommandHistory: [],
		shellCommandHistory: [],
		aiTabs: [createMockAITab({ saveToHistory: false, showThinking: false })],
		activeTabId: 'tab-1',
		unifiedTabOrder: [{ type: 'ai' as const, id: 'tab-1' }],
		autoRunFolderPath: '/test/project/.maestro/playbooks',
		...overrides,
	});
}

// ============================================================================
// Setup / Teardown
// ============================================================================

// Stable across renders so the hook's useCallback identities stay stable too.
const processQueuedItem = vi.fn((_sessionId: string, _item: QueuedItem) => Promise.resolve());

beforeEach(() => {
	vi.clearAllMocks();
	processQueuedItem.mockResolvedValue();

	resetStore(useSessionStore);
});

afterEach(() => {
	cleanup();
});

// ============================================================================
// Tests
// ============================================================================

describe('useQueueHandlers', () => {
	// ========================================================================
	// handleRemoveQueueItem
	// ========================================================================
	// ========================================================================
	// handleEditQueueItem - per-message model/effort override
	// ========================================================================
	describe('handleEditQueueItem', () => {
		it('persists the model/effort override onto the queued item', () => {
			const item = createQueuedItem({ id: 'item-a' });
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1', executionQueue: [item] })],
			});

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));
			act(() => {
				result.current.handleEditQueueItem('sess-1', 'item-a', {
					text: 'edited',
					images: [],
					turnSettings: { model: 'opus', effort: 'ultrathink' },
				});
			});

			const saved = useSessionStore.getState().sessions[0].executionQueue[0];
			expect(saved.text).toBe('edited');
			expect(saved.turnSettings).toEqual({ model: 'opus', effort: 'ultrathink' });
		});

		it('does not change the agent default model/effort', () => {
			const item = createQueuedItem({ id: 'item-a' });
			useSessionStore.setState({
				sessions: [
					createSession({
						id: 'sess-1',
						executionQueue: [item],
						customModel: 'sonnet',
						customEffort: 'think',
					}),
				],
			});

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));
			act(() => {
				result.current.handleEditQueueItem('sess-1', 'item-a', {
					text: 'edited',
					images: [],
					turnSettings: { model: 'opus', effort: 'ultrathink' },
				});
			});

			// The override is per-message. The agent keeps its own settings.
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.customModel).toBe('sonnet');
			expect(updated.customEffort).toBe('think');
		});

		it('clears a stored override rather than merging the old value forward', () => {
			const item = createQueuedItem({
				id: 'item-a',
				turnSettings: { model: 'opus', effort: 'ultrathink' },
			});
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1', executionQueue: [item] })],
			});

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));
			act(() => {
				result.current.handleEditQueueItem('sess-1', 'item-a', {
					text: 'edited',
					images: [],
					turnSettings: { effort: 'ultrathink' },
				});
			});

			const saved = useSessionStore.getState().sessions[0].executionQueue[0];
			expect(saved.turnSettings).toEqual({ effort: 'ultrathink' });
			expect(saved.turnSettings?.model).toBeUndefined();
		});

		it('only edits the target session queue', () => {
			useSessionStore.setState({
				sessions: [
					createSession({ id: 'sess-1', executionQueue: [createQueuedItem({ id: 'item-a' })] }),
					createSession({ id: 'sess-2', executionQueue: [createQueuedItem({ id: 'item-a' })] }),
				],
			});

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));
			act(() => {
				result.current.handleEditQueueItem('sess-1', 'item-a', {
					text: 'edited',
					images: [],
					turnSettings: { model: 'opus' },
				});
			});

			const [a, b] = useSessionStore.getState().sessions;
			expect(a.executionQueue[0].turnSettings).toEqual({ model: 'opus' });
			expect(b.executionQueue[0].turnSettings).toBeUndefined();
			expect(b.executionQueue[0].text).toBe('Test message');
		});
	});

	describe("a hosted agent's Execution Queue", () => {
		afterEach(() => useSettingsStore.setState({ federationHostedAgents: false }));

		it('removes and reorders on the host, as the inline card does', () => {
			useSettingsStore.setState({ federationHostedAgents: true });
			const queue = [
				createQueuedItem({ id: 'h1', hostQueued: true }),
				createQueuedItem({ id: 'h2', hostQueued: true }),
			];
			useSessionStore.setState({
				sessions: [
					createSession({
						id: 'sess-1',
						liftedTo: { peer: 'box', agentId: 'host-agent', at: 1 },
						executionQueue: queue,
					} as Partial<Session>),
				],
			});
			removeMirrorQueuedItem.mockClear();
			moveMirrorQueuedItem.mockClear();
			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleRemoveQueueItem('sess-1', 'h1');
				result.current.handleReorderQueueItems('sess-1', 1, 0);
			});

			expect(removeMirrorQueuedItem).toHaveBeenCalledWith('box', 'host-agent', 'h1');
			expect(moveMirrorQueuedItem).toHaveBeenCalledWith('box', 'host-agent', 'h2', 0, undefined);
			// The host's queue update redraws the list; this copy is not edited first.
			expect(useSessionStore.getState().sessions[0].executionQueue).toEqual(queue);
		});
	});

	describe('handleRemoveQueueItem', () => {
		it('removes the specified item from the session execution queue', () => {
			const item = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const session = createSession({ id: 'sess-1', executionQueue: [item] });
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleRemoveQueueItem('sess-1', 'item-a');
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.executionQueue).toHaveLength(0);
		});

		it('removes only the matching item when multiple items exist', () => {
			const item1 = createQueuedItem({ id: 'item-a', tabId: 'tab-1', text: 'First' });
			const item2 = createQueuedItem({ id: 'item-b', tabId: 'tab-1', text: 'Second' });
			const item3 = createQueuedItem({ id: 'item-c', tabId: 'tab-1', text: 'Third' });
			const session = createSession({
				id: 'sess-1',
				executionQueue: [item1, item2, item3],
			});
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleRemoveQueueItem('sess-1', 'item-b');
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.executionQueue).toHaveLength(2);
			expect(updated.executionQueue[0].id).toBe('item-a');
			expect(updated.executionQueue[1].id).toBe('item-c');
		});

		it('is a no-op when the item ID does not exist in the queue', () => {
			const item = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const session = createSession({ id: 'sess-1', executionQueue: [item] });
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleRemoveQueueItem('sess-1', 'nonexistent-item');
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.executionQueue).toHaveLength(1);
			expect(updated.executionQueue[0].id).toBe('item-a');
		});

		it('is a no-op when the session ID does not match any session', () => {
			const item = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const session = createSession({ id: 'sess-1', executionQueue: [item] });
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleRemoveQueueItem('nonexistent-session', 'item-a');
			});

			// Original session should be untouched
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.executionQueue).toHaveLength(1);
			expect(updated.executionQueue[0].id).toBe('item-a');
		});

		it('handles an empty queue without throwing', () => {
			const session = createSession({ id: 'sess-1', executionQueue: [] });
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			expect(() => {
				act(() => {
					result.current.handleRemoveQueueItem('sess-1', 'item-a');
				});
			}).not.toThrow();

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.executionQueue).toHaveLength(0);
		});

		it('only affects the target session when multiple sessions exist', () => {
			const item1 = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const item2 = createQueuedItem({ id: 'item-b', tabId: 'tab-1' });
			const session1 = createSession({ id: 'sess-1', executionQueue: [item1] });
			const session2 = createSession({ id: 'sess-2', executionQueue: [item2] });
			useSessionStore.setState({ sessions: [session1, session2] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleRemoveQueueItem('sess-1', 'item-a');
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].executionQueue).toHaveLength(0); // target - item removed
			expect(sessions[1].executionQueue).toHaveLength(1); // other - unchanged
			expect(sessions[1].executionQueue[0].id).toBe('item-b');
		});
	});

	// ========================================================================
	// handleSwitchQueueSession
	// ========================================================================
	describe('handleSwitchQueueSession', () => {
		it('sets the active session ID to the given session', () => {
			const session1 = createSession({ id: 'sess-1' });
			const session2 = createSession({ id: 'sess-2' });
			useSessionStore.setState({
				sessions: [session1, session2],
				activeSessionId: 'sess-1',
			});

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleSwitchQueueSession('sess-2');
			});

			expect(useSessionStore.getState().activeSessionId).toBe('sess-2');
		});

		it('can switch to the already active session (idempotent)', () => {
			const session = createSession({ id: 'sess-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'sess-1' });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleSwitchQueueSession('sess-1');
			});

			expect(useSessionStore.getState().activeSessionId).toBe('sess-1');
		});

		it('activates the specified tab when tabId is provided', () => {
			const session = createSession({
				id: 'sess-1',
				aiTabs: [
					{
						id: 'tab-1',
						agentSessionId: null,
						name: null,
						starred: false,
						logs: [],
						inputValue: '',
						stagedImages: [],
						createdAt: Date.now(),
						state: 'idle',
						saveToHistory: false,
						showThinking: false,
					},
					{
						id: 'tab-2',
						agentSessionId: null,
						name: null,
						starred: false,
						logs: [],
						inputValue: '',
						stagedImages: [],
						createdAt: Date.now(),
						state: 'idle',
						saveToHistory: false,
						showThinking: false,
					},
				],
				activeTabId: 'tab-1',
				inputMode: 'terminal',
				activeFileTabId: 'file-1',
				activeTerminalTabId: 'term-1',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: '' });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleSwitchQueueSession('sess-1', 'tab-2');
			});

			expect(useSessionStore.getState().activeSessionId).toBe('sess-1');
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.activeTabId).toBe('tab-2');
			expect(updated.inputMode).toBe('ai');
			expect(updated.activeFileTabId).toBeNull();
			expect(updated.activeTerminalTabId).toBeNull();
		});

		it('does not change activeTabId when tabId is not in aiTabs', () => {
			const session = createSession({
				id: 'sess-1',
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: '' });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleSwitchQueueSession('sess-1', 'nonexistent-tab');
			});

			expect(useSessionStore.getState().activeSessionId).toBe('sess-1');
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.activeTabId).toBe('tab-1'); // unchanged
		});

		describe('when the queued tab is closed', () => {
			const switchTo = (session: Session, tabId: string) => {
				useSessionStore.setState({ sessions: [session], activeSessionId: 'sess-1' });
				const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));
				act(() => result.current.handleSwitchQueueSession('sess-1', tabId));
				return useSessionStore.getState().sessions[0];
			};
			const tab = (id: string, name: string | null = null) => ({
				...createSession().aiTabs[0],
				id,
				name,
			});
			const held = (id: string, tabName?: string) =>
				createQueuedItem({ id, tabId: 'closed', tabName, paused: true });

			it('reopens a parked tab under its own id', () => {
				const updated = switchTo(
					createSession({
						orphanedThinkingTabs: [tab('closed', 'Guardrail')],
						executionQueue: [held('q1', 'Guardrail')],
					}),
					'closed'
				);
				expect(updated.activeTabId).toBe('closed');
				expect(updated.aiTabs.map((t) => t.id)).toContain('closed');
				expect(updated.unifiedTabOrder).toContainEqual({ type: 'ai', id: 'closed' });
				expect(updated.orphanedThinkingTabs).toBeUndefined();
				expect(updated.executionQueue[0].tabId).toBe('closed');
			});

			it('moves the items onto the new id when the tab comes back from closed history', () => {
				const updated = switchTo(
					createSession({
						unifiedClosedTabHistory: [
							{ type: 'ai', tab: tab('closed', 'Guardrail'), unifiedIndex: 1, closedAt: 1 },
						],
						executionQueue: [held('q1', 'Guardrail'), createQueuedItem({ id: 'q2' })],
					}),
					'closed'
				);
				expect(updated.activeTabId).not.toBe('tab-1');
				expect(updated.executionQueue[0]).toMatchObject({
					tabId: updated.activeTabId,
					paused: true,
				});
				expect(updated.executionQueue[1].tabId).toBe('tab-1');
			});

			it('moves the items onto the one open tab with the recorded name', () => {
				const updated = switchTo(
					createSession({
						aiTabs: [tab('tab-1'), tab('reopened', 'Guardrail')],
						executionQueue: [held('q1', 'Guardrail')],
					}),
					'closed'
				);
				expect(updated.activeTabId).toBe('reopened');
				expect(updated.executionQueue[0].tabId).toBe('reopened');
				expect(updated.aiTabs).toHaveLength(2);
			});

			it('opens a tab for the message rather than guess between two namesakes', () => {
				const updated = switchTo(
					createSession({
						aiTabs: [tab('a', 'Guardrail'), tab('b', 'Guardrail')],
						executionQueue: [held('q1', 'Guardrail')],
					}),
					'closed'
				);
				expect(updated.activeTabId).toBe('closed');
				expect(updated.aiTabs.find((t) => t.id === 'closed')?.name).toBe('Guardrail');
				expect(updated.executionQueue[0].tabId).toBe('closed');
			});

			it('leaves the replacement unnamed when the recorded label was the "New" placeholder', () => {
				const updated = switchTo(createSession({ executionQueue: [held('q1', 'New')] }), 'closed');
				expect(updated.aiTabs.find((t) => t.id === 'closed')?.name).toBeNull();
			});
		});

		it('only switches session when tabId is omitted', () => {
			const session = createSession({
				id: 'sess-1',
				activeTabId: 'tab-1',
				inputMode: 'terminal',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: '' });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleSwitchQueueSession('sess-1');
			});

			expect(useSessionStore.getState().activeSessionId).toBe('sess-1');
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.activeTabId).toBe('tab-1'); // unchanged
			expect(updated.inputMode).toBe('terminal'); // unchanged
		});

		it('sets active session ID even for an unknown session ID', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: '' });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleSwitchQueueSession('nonexistent');
			});

			// The store accepts any ID - validation is the caller's responsibility
			expect(useSessionStore.getState().activeSessionId).toBe('nonexistent');
		});
	});

	// ========================================================================
	// handleReorderQueueItems
	// ========================================================================
	describe('handleReorderQueueItems', () => {
		it('moves an item up (from higher index to lower index)', () => {
			const item1 = createQueuedItem({ id: 'item-a', tabId: 'tab-1', text: 'First' });
			const item2 = createQueuedItem({ id: 'item-b', tabId: 'tab-1', text: 'Second' });
			const item3 = createQueuedItem({ id: 'item-c', tabId: 'tab-1', text: 'Third' });
			const session = createSession({
				id: 'sess-1',
				executionQueue: [item1, item2, item3],
			});
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			// Move item at index 2 to index 0
			act(() => {
				result.current.handleReorderQueueItems('sess-1', 2, 0);
			});

			const queue = useSessionStore.getState().sessions[0].executionQueue;
			expect(queue[0].id).toBe('item-c');
			expect(queue[1].id).toBe('item-a');
			expect(queue[2].id).toBe('item-b');
		});

		it('moves an item down (from lower index to higher index)', () => {
			const item1 = createQueuedItem({ id: 'item-a', tabId: 'tab-1', text: 'First' });
			const item2 = createQueuedItem({ id: 'item-b', tabId: 'tab-1', text: 'Second' });
			const item3 = createQueuedItem({ id: 'item-c', tabId: 'tab-1', text: 'Third' });
			const session = createSession({
				id: 'sess-1',
				executionQueue: [item1, item2, item3],
			});
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			// Move item at index 0 to index 2
			act(() => {
				result.current.handleReorderQueueItems('sess-1', 0, 2);
			});

			const queue = useSessionStore.getState().sessions[0].executionQueue;
			expect(queue[0].id).toBe('item-b');
			expect(queue[1].id).toBe('item-c');
			expect(queue[2].id).toBe('item-a');
		});

		it('moves first item to last position', () => {
			const item1 = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const item2 = createQueuedItem({ id: 'item-b', tabId: 'tab-1' });
			const item3 = createQueuedItem({ id: 'item-c', tabId: 'tab-1' });
			const item4 = createQueuedItem({ id: 'item-d', tabId: 'tab-1' });
			const session = createSession({
				id: 'sess-1',
				executionQueue: [item1, item2, item3, item4],
			});
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleReorderQueueItems('sess-1', 0, 3);
			});

			const queue = useSessionStore.getState().sessions[0].executionQueue;
			expect(queue.map((i: QueuedItem) => i.id)).toEqual(['item-b', 'item-c', 'item-d', 'item-a']);
		});

		it('moves last item to first position', () => {
			const item1 = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const item2 = createQueuedItem({ id: 'item-b', tabId: 'tab-1' });
			const item3 = createQueuedItem({ id: 'item-c', tabId: 'tab-1' });
			const item4 = createQueuedItem({ id: 'item-d', tabId: 'tab-1' });
			const session = createSession({
				id: 'sess-1',
				executionQueue: [item1, item2, item3, item4],
			});
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleReorderQueueItems('sess-1', 3, 0);
			});

			const queue = useSessionStore.getState().sessions[0].executionQueue;
			expect(queue.map((i: QueuedItem) => i.id)).toEqual(['item-d', 'item-a', 'item-b', 'item-c']);
		});

		it('swaps two adjacent items', () => {
			const item1 = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const item2 = createQueuedItem({ id: 'item-b', tabId: 'tab-1' });
			const session = createSession({
				id: 'sess-1',
				executionQueue: [item1, item2],
			});
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleReorderQueueItems('sess-1', 0, 1);
			});

			const queue = useSessionStore.getState().sessions[0].executionQueue;
			expect(queue[0].id).toBe('item-b');
			expect(queue[1].id).toBe('item-a');
		});

		it('reordering same index is effectively a no-op', () => {
			const item1 = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const item2 = createQueuedItem({ id: 'item-b', tabId: 'tab-1' });
			const session = createSession({
				id: 'sess-1',
				executionQueue: [item1, item2],
			});
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleReorderQueueItems('sess-1', 1, 1);
			});

			const queue = useSessionStore.getState().sessions[0].executionQueue;
			expect(queue[0].id).toBe('item-a');
			expect(queue[1].id).toBe('item-b');
		});

		it('is a no-op for sessions that do not match the given session ID', () => {
			const item1 = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const item2 = createQueuedItem({ id: 'item-b', tabId: 'tab-1' });
			const session = createSession({
				id: 'sess-1',
				executionQueue: [item1, item2],
			});
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleReorderQueueItems('nonexistent-session', 0, 1);
			});

			const queue = useSessionStore.getState().sessions[0].executionQueue;
			expect(queue[0].id).toBe('item-a');
			expect(queue[1].id).toBe('item-b');
		});

		it('only affects the target session when multiple sessions exist', () => {
			const itemA1 = createQueuedItem({ id: 'item-a1', tabId: 'tab-1', text: 'A first' });
			const itemA2 = createQueuedItem({ id: 'item-a2', tabId: 'tab-1', text: 'A second' });
			const itemB1 = createQueuedItem({ id: 'item-b1', tabId: 'tab-1', text: 'B first' });
			const itemB2 = createQueuedItem({ id: 'item-b2', tabId: 'tab-1', text: 'B second' });
			const session1 = createSession({ id: 'sess-1', executionQueue: [itemA1, itemA2] });
			const session2 = createSession({ id: 'sess-2', executionQueue: [itemB1, itemB2] });
			useSessionStore.setState({ sessions: [session1, session2] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleReorderQueueItems('sess-1', 0, 1);
			});

			const sessions = useSessionStore.getState().sessions;
			// sess-1 queue should be reordered
			expect(sessions[0].executionQueue[0].id).toBe('item-a2');
			expect(sessions[0].executionQueue[1].id).toBe('item-a1');
			// sess-2 queue should be untouched
			expect(sessions[1].executionQueue[0].id).toBe('item-b1');
			expect(sessions[1].executionQueue[1].id).toBe('item-b2');
		});

		it('preserves all item data after reorder', () => {
			const item1 = createQueuedItem({
				id: 'item-a',
				tabId: 'tab-42',
				type: 'command',
				text: 'special command',
				timestamp: 1000,
			});
			const item2 = createQueuedItem({
				id: 'item-b',
				tabId: 'tab-99',
				type: 'message',
				text: 'hello world',
				timestamp: 2000,
			});
			const session = createSession({ id: 'sess-1', executionQueue: [item1, item2] });
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleReorderQueueItems('sess-1', 0, 1);
			});

			const queue = useSessionStore.getState().sessions[0].executionQueue;
			// item-b is now first
			expect(queue[0]).toMatchObject({
				id: 'item-b',
				tabId: 'tab-99',
				type: 'message',
				text: 'hello world',
				timestamp: 2000,
			});
			// item-a is now second
			expect(queue[1]).toMatchObject({
				id: 'item-a',
				tabId: 'tab-42',
				type: 'command',
				text: 'special command',
				timestamp: 1000,
			});
		});
	});

	// ========================================================================
	// handleEditQueueItem
	// ========================================================================
	describe('handleEditQueueItem', () => {
		// The consult for a queued `@mention` fires when the item dispatches, so the
		// item's pending-consult flag has to track whatever the user last edited the
		// text to - not what they originally typed.
		it('sets the pending consult when an edit adds an @mention', () => {
			const target = createSession({ id: 'sess-2', name: 'Backend' });
			const session = createSession({
				executionQueue: [createQueuedItem({ id: 'item-1', text: 'ship it' })],
			});
			useSessionStore.setState({ sessions: [session, target] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));
			act(() => {
				result.current.handleEditQueueItem('sess-1', 'item-1', {
					text: 'ship it, then ask @Backend to review',
					images: [],
				});
			});

			const item = useSessionStore.getState().sessions[0].executionQueue[0];
			expect(item.text).toBe('ship it, then ask @Backend to review');
			expect(item.crossAgentMention).toBe(true);
		});

		it('clears the pending consult when an edit removes the @mention', () => {
			const target = createSession({ id: 'sess-2', name: 'Backend' });
			const session = createSession({
				executionQueue: [
					createQueuedItem({ id: 'item-1', text: 'ask @Backend', crossAgentMention: true }),
				],
			});
			useSessionStore.setState({ sessions: [session, target] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));
			act(() => {
				result.current.handleEditQueueItem('sess-1', 'item-1', {
					text: 'never mind, do it yourself',
					images: [],
				});
			});

			expect(useSessionStore.getState().sessions[0].executionQueue[0].crossAgentMention).toBe(
				false
			);
		});

		// Where the mention sits decides whether THIS agent answers at all, and an
		// edit can move it. Re-deriving only `crossAgentMention` left the stale
		// `crossAgentOnly` in charge of that half of the decision.
		it('clears crossAgentOnly when an edit moves the mention off the front', () => {
			const target = createSession({ id: 'sess-2', name: 'Backend' });
			const session = createSession({
				executionQueue: [
					createQueuedItem({
						id: 'item-1',
						text: '@Backend review this',
						crossAgentMention: true,
						crossAgentOnly: true,
					}),
				],
			});
			useSessionStore.setState({ sessions: [session, target] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));
			act(() => {
				result.current.handleEditQueueItem('sess-1', 'item-1', {
					text: 'review this, and ask @Backend too',
					images: [],
				});
			});

			const item = useSessionStore.getState().sessions[0].executionQueue[0];
			expect(item.crossAgentMention).toBe(true);
			expect(item.crossAgentOnly).toBe(false);
		});

		it('sets crossAgentOnly when an edit moves the mention to the front', () => {
			const target = createSession({ id: 'sess-2', name: 'Backend' });
			const session = createSession({
				executionQueue: [
					createQueuedItem({
						id: 'item-1',
						text: 'review this, and ask @Backend too',
						crossAgentMention: true,
					}),
				],
			});
			useSessionStore.setState({ sessions: [session, target] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));
			act(() => {
				result.current.handleEditQueueItem('sess-1', 'item-1', {
					text: '@Backend review this',
					images: [],
				});
			});

			const item = useSessionStore.getState().sessions[0].executionQueue[0];
			expect(item.crossAgentMention).toBe(true);
			expect(item.crossAgentOnly).toBe(true);
		});
	});

	// ========================================================================
	// handleForceSendQueueItem
	// ========================================================================
	describe('handleForceSendQueueItem', () => {
		function twoTabSession(overrides: Partial<Session> = {}): Session {
			const base = createSession(overrides);
			return {
				...base,
				aiTabs: [
					base.aiTabs[0],
					{ ...base.aiTabs[0], id: 'tab-2', state: 'idle' as const, logs: [] },
				],
				unifiedTabOrder: [
					{ type: 'ai' as const, id: 'tab-1' },
					{ type: 'ai' as const, id: 'tab-2' },
				],
			} as Session;
		}

		it('dequeues the item, marks its tab busy, and dispatches it', () => {
			const first = createQueuedItem({ id: 'item-a', tabId: 'tab-1', text: 'First' });
			const second = createQueuedItem({ id: 'item-b', tabId: 'tab-1', text: 'Second' });
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1', executionQueue: [first, second] })],
			});

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleForceSendQueueItem('sess-1', 'item-b');
			});

			const updated = useSessionStore.getState().sessions[0];
			// The out-of-turn item leaves the queue; the one ahead of it stays put.
			expect(updated.executionQueue.map((i) => i.id)).toEqual(['item-a']);
			expect(updated.state).toBe('busy');
			expect(updated.aiTabs[0].state).toBe('busy');
			const lastLog = updated.aiTabs[0].logs[updated.aiTabs[0].logs.length - 1];
			expect(lastLog).toMatchObject({ source: 'user', text: 'Second' });
			expect(processQueuedItem).toHaveBeenCalledWith(
				'sess-1',
				expect.objectContaining({ id: 'item-b' })
			);
		});

		it('releases a held item without resuming it first', () => {
			const held = createQueuedItem({ id: 'item-a', tabId: 'tab-1', paused: true });
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1', executionQueue: [held] })],
			});

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleForceSendQueueItem('sess-1', 'item-a');
			});

			expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(0);
			expect(processQueuedItem).toHaveBeenCalledTimes(1);
		});

		it('refuses to send when the target tab is already working', () => {
			const item = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const session = createSession({ id: 'sess-1', executionQueue: [item] });
			session.aiTabs[0].state = 'busy';
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleForceSendQueueItem('sess-1', 'item-a');
			});

			expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(1);
			expect(processQueuedItem).not.toHaveBeenCalled();
		});

		it('stamps forceParallel when another tab of the agent is working', () => {
			const item = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			const session = twoTabSession({ id: 'sess-1', executionQueue: [item] });
			session.aiTabs[1].state = 'busy';
			useSessionStore.setState({ sessions: [session] });

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleForceSendQueueItem('sess-1', 'item-a');
			});

			expect(processQueuedItem).toHaveBeenCalledWith(
				'sess-1',
				expect.objectContaining({ id: 'item-a', forceParallel: true })
			);
			// The badge has to reach the chat log too, not just the spawn payload.
			const tabLogs = useSessionStore.getState().sessions[0].aiTabs[0].logs;
			expect(tabLogs[tabLogs.length - 1]).toMatchObject({ forceParallel: true });
		});

		it('does not stamp forceParallel when nothing else is running', () => {
			const item = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1', executionQueue: [item] })],
			});

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleForceSendQueueItem('sess-1', 'item-a');
			});

			expect(processQueuedItem).toHaveBeenCalledWith(
				'sess-1',
				expect.not.objectContaining({ forceParallel: true })
			);
		});

		it('is a no-op for an unknown session or item', () => {
			const item = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1', executionQueue: [item] })],
			});

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleForceSendQueueItem('sess-1', 'missing');
				result.current.handleForceSendQueueItem('missing', 'item-a');
			});

			expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(1);
			expect(processQueuedItem).not.toHaveBeenCalled();
		});

		// Recovery moved to `agentStore.processQueuedItem`, which is the only place
		// that can tell a transient spawn collision from a real failure. Force Send
		// must own the REJECTION (an unhandled one is a crash report) but must not
		// re-queue on its own, or the prompt would come back twice.
		it('owns the rejection without re-queueing when the dispatch fails', async () => {
			processQueuedItem.mockRejectedValueOnce(new Error('spawn failed'));
			const item = createQueuedItem({ id: 'item-a', tabId: 'tab-1' });
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1', executionQueue: [item] })],
			});

			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			let threw = false;
			await act(async () => {
				try {
					result.current.handleForceSendQueueItem('sess-1', 'item-a');
				} catch {
					threw = true;
				}
			});

			expect(threw).toBe(false);
			// The dispatch transition ran; the store is left exactly as agentStore's
			// recovery (mocked out here) would find it, with no second re-queue.
			expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
		});
	});

	// ========================================================================
	// handleSteerQueueItem - chat steering
	// ========================================================================
	describe('handleSteerQueueItem', () => {
		const steer = vi.fn();
		const maestroProcess = (window as unknown as { maestro: { process: Record<string, unknown> } })
			.maestro.process;

		beforeEach(() => {
			steer.mockReset();
			maestroProcess.steer = steer;
		});
		afterEach(() => {
			delete maestroProcess.steer;
		});

		// A Claude interactive turn in flight on tab-1: the only shape that can steer.
		function steerableSession(queue: QueuedItem[]): Session {
			const base = createSession({ executionQueue: queue });
			return {
				...base,
				aiTabs: [{ ...base.aiTabs[0], state: 'busy' as const }],
				claudeInteractive: { mode: 'interactive', modeReason: 'auto' },
			} as Session;
		}

		async function steerItem(itemId: string): Promise<Session> {
			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));
			await act(async () => {
				await result.current.handleSteerQueueItem('sess-1', itemId);
			});
			return useSessionStore.getState().sessions[0];
		}

		// The full verdict lifecycle (absorbed / queued / dropped / exit) is covered
		// in services/chatSteering.test.ts; these pin that the hook reaches it.
		it('sends to the tab process key and drops the item once delivered', async () => {
			// Claude has the text; keeping it queued would send it a second time.
			steer.mockResolvedValue({ type: 'steering', id: 'x', verdict: 'delivered' });
			const item = createQueuedItem({ id: 'item-a', text: 'go left instead' });
			useSessionStore.setState({ sessions: [steerableSession([item])] });

			const updated = await steerItem('item-a');

			expect(steer).toHaveBeenCalledWith('sess-1-ai-tab-1', 'go left instead');
			expect(updated.executionQueue).toEqual([]);
		});

		it('keeps a refused item queued with a newer recovery generation', async () => {
			// Nothing was typed, so the message is still ours and sends normally later.
			steer.mockResolvedValue({
				type: 'steering',
				id: 'x',
				verdict: 'refused',
				refusal: 'blocking-dialog',
				detail: 'a permission prompt',
			});
			const item = createQueuedItem({ id: 'item-a', text: 'go left' });
			useSessionStore.setState({ sessions: [steerableSession([item])] });

			const updated = await steerItem('item-a');

			expect(updated.executionQueue).toEqual([{ ...item, dispatchRecoveryGeneration: 1 }]);
		});

		it('pauses an item whose outcome is unknown rather than dropping or resending it', async () => {
			steer.mockResolvedValue({ type: 'steering', id: 'x', verdict: 'unknown' });
			const item = createQueuedItem({ id: 'item-a', text: 'go left' });
			useSessionStore.setState({ sessions: [steerableSession([item])] });

			const updated = await steerItem('item-a');

			expect(updated.executionQueue).toEqual([
				{ ...item, paused: true, dispatchRecoveryGeneration: 1 },
			]);
		});

		it('does not steer an item the live state says is not steerable', async () => {
			// The card can be stale by the click: here the item became a consult hold.
			const item = createQueuedItem({
				id: 'item-a',
				text: 'Waiting',
				awaitingConsult: {
					pending: [{ targetSessionId: 's-b', targetAgentName: 'Backend' }],
					replies: [],
				},
			});
			useSessionStore.setState({ sessions: [steerableSession([item])] });

			const updated = await steerItem('item-a');

			expect(steer).not.toHaveBeenCalled();
			expect(updated.executionQueue).toEqual([item]);
			// The card was drawn as steerable, so the click says why it did nothing.
			expect(useNotificationStore.getState().toasts).toContainEqual(
				expect.objectContaining({ title: 'Could not steer this turn' })
			);
		});

		it('does not steer a Codex agent on the exec transport', async () => {
			const item = createQueuedItem({ id: 'item-a', text: 'go left' });
			useSessionStore.setState({
				sessions: [
					{ ...steerableSession([item]), toolType: 'codex', codexTransport: 'exec' } as Session,
				],
			});

			await steerItem('item-a');

			expect(steer).not.toHaveBeenCalled();
		});
	});

	// ========================================================================
	// Return type completeness
	// ========================================================================
	describe('handleMergeQueueItem', () => {
		it('folds a message into the earlier one for its tab, in any agent', () => {
			useSessionStore.setState({
				sessions: [
					createSession({ id: 'sess-1' }),
					createSession({
						id: 'sess-2',
						executionQueue: [
							createQueuedItem({ id: 'a', text: 'first' }),
							createQueuedItem({ id: 'b', text: 'second' }),
						],
					}),
				],
			});
			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			act(() => {
				result.current.handleMergeQueueItem('sess-2', 'b');
			});

			const queue = useSessionStore.getState().sessions[1].executionQueue;
			expect(queue).toHaveLength(1);
			expect(queue[0]).toMatchObject({ id: 'a', text: 'first\n\nsecond' });
		});
	});

	describe('return type', () => {
		it('returns all three handler functions', () => {
			const { result } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			expect(typeof result.current.handleRemoveQueueItem).toBe('function');
			expect(typeof result.current.handleSwitchQueueSession).toBe('function');
			expect(typeof result.current.handleReorderQueueItems).toBe('function');
			expect(typeof result.current.handleForceSendQueueItem).toBe('function');
			expect(typeof result.current.handleMergeQueueItem).toBe('function');
		});

		it('returns stable handler references across renders', () => {
			const { result, rerender } = renderHook(() => useQueueHandlers({ processQueuedItem }));

			const first = result.current;
			rerender();
			const second = result.current;

			expect(second.handleRemoveQueueItem).toBe(first.handleRemoveQueueItem);
			expect(second.handleSwitchQueueSession).toBe(first.handleSwitchQueueSession);
			expect(second.handleReorderQueueItems).toBe(first.handleReorderQueueItems);
		});
	});
});
