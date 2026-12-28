/**
 * Tests for useGroupChatHandlers hook (extracted from App.tsx Phase 2B)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useGroupChatHandlers } from '../../../renderer/hooks/groupChat/useGroupChatHandlers';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { DEFAULT_BATCH_STATE } from '../../../renderer/hooks/batch/batchReducer';
import {
	consumeGroupChatAutoRun,
	hasGroupChatAutoRun,
	registerGroupChatAutoRun,
} from '../../../renderer/utils/groupChatAutoRunRegistry';
import { createMockSession } from '../../helpers/mockSession';
import { resetStores } from '../../helpers/resetStores';

// Mock notifyToast (module-level export can't be spied - must vi.mock)
vi.mock('../../../renderer/stores/notificationStore', async () => {
	const actual = await vi.importActual('../../../renderer/stores/notificationStore');
	return { ...actual, notifyToast: vi.fn() };
});
import { notifyToast } from '../../../renderer/stores/notificationStore';
import {
	MODERATOR_LIVE_OUTPUT_NAME,
	type GroupChatMessage,
} from '../../../shared/group-chat-types';
import type { ModeratorUsage } from '../../../shared/maestro-lib/groupchat/types';
import type { GroupChatWorkflowRun } from '../../../shared/group-chat-workflow-types';

type ChatMessageHandler = (chatId: string, message: GroupChatMessage) => void;

// ---------------------------------------------------------------------------
// Mock window.maestro.groupChat (not in global setup)
// ---------------------------------------------------------------------------
const mockGroupChat = {
	load: vi.fn().mockResolvedValue(null),
	getMessages: vi.fn().mockResolvedValue([]),
	workflowAction: vi.fn().mockResolvedValue({ ok: true, run: null }),
	create: vi.fn().mockResolvedValue({ id: 'gc-new', name: 'New Chat' }),
	delete: vi.fn().mockResolvedValue(undefined),
	rename: vi.fn().mockResolvedValue(undefined),
	update: vi.fn().mockResolvedValue({ id: 'gc-1', name: 'Updated' }),
	list: vi.fn().mockResolvedValue([]),
	startModerator: vi.fn().mockResolvedValue('mod-session-1'),
	sendToModerator: vi.fn().mockResolvedValue(undefined),
	onMessage: vi.fn().mockReturnValue(() => {}),
	onStateChange: vi.fn().mockReturnValue(() => {}),
	onParticipantsChanged: vi.fn().mockReturnValue(() => {}),
	onModeratorUsage: vi.fn().mockReturnValue(() => {}),
	onParticipantState: vi.fn().mockReturnValue(() => {}),
	onParticipantLiveOutput: vi.fn().mockReturnValue(() => {}),
	onModeratorSessionIdChanged: vi.fn().mockReturnValue(() => {}),
	// The queue moved into main, so the hook loads it on open and subscribes to
	// the broadcast. Without these the hook throws before it does anything else.
	getQueue: vi.fn().mockResolvedValue({ items: [], paused: false }),
	submitMessage: vi.fn().mockResolvedValue({ items: [], paused: false }),
	queueRemove: vi.fn().mockResolvedValue({ state: { items: [], paused: false }, refused: false }),
	queueReorder: vi.fn().mockResolvedValue({ state: { items: [], paused: false }, refused: false }),
	queueResume: vi.fn().mockResolvedValue({ items: [], paused: false }),
	queueSteer: vi.fn().mockResolvedValue({ outcome: 'delivered', targets: ['Moderator'] }),
	onQueueState: vi.fn().mockReturnValue(() => {}),
	onWorkflowRunChanged: vi.fn().mockReturnValue(() => {}),
};

beforeEach(() => {
	vi.clearAllMocks();

	// Reset stores
	resetStores(useGroupChatStore, useModalStore, useSessionStore, useUIStore);
	useSessionStore.setState({ activeSessionId: null as unknown as string });

	// Attach groupChat mock
	if (!(window.maestro as any).groupChat) {
		(window.maestro as any).groupChat = mockGroupChat;
	}
	Object.assign((window.maestro as any).groupChat, mockGroupChat);
});

// ===========================================================================
// Tests
// ===========================================================================

describe('useGroupChatHandlers', () => {
	// -----------------------------------------------------------------------
	// Refs
	// -----------------------------------------------------------------------
	describe('refs', () => {
		it('returns groupChatInputRef and groupChatMessagesRef', () => {
			const { result } = renderHook(() => useGroupChatHandlers());
			expect(result.current.groupChatInputRef).toBeDefined();
			expect(result.current.groupChatMessagesRef).toBeDefined();
			expect(result.current.groupChatInputRef.current).toBeNull();
			expect(result.current.groupChatMessagesRef.current).toBeNull();
		});
	});

	// -----------------------------------------------------------------------
	// Error recovery
	// -----------------------------------------------------------------------
	describe('error recovery', () => {
		it('handleClearGroupChatError clears the error in the store', () => {
			useGroupChatStore.setState({
				groupChatError: { error: { type: 'authentication' } as any, groupChatId: 'gc-1' },
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleClearGroupChatError());

			expect(useGroupChatStore.getState().groupChatError).toBeNull();
		});

		it('groupChatRecoveryActions is an array', () => {
			const { result } = renderHook(() => useGroupChatHandlers());
			expect(Array.isArray(result.current.groupChatRecoveryActions)).toBe(true);
		});
	});

	// -----------------------------------------------------------------------
	// handleCloseGroupChat
	// -----------------------------------------------------------------------
	describe('handleCloseGroupChat', () => {
		it('resets all active group chat state', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				groupChatMessages: [{ role: 'user', content: 'test' }] as any,
				groupChatState: 'moderator-thinking',
				participantStates: new Map([['agent1', 'working']]),
				groupChatError: { error: { type: 'authentication' } as any, groupChatId: 'gc-1' },
				workflowRun: {
					plan: { runId: 'run-1', title: 'Test', createdAt: 1, stages: [] },
					status: 'running',
					currentStageIndex: 0,
					stageStatuses: {},
					handoffs: [],
				},
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleCloseGroupChat());

			const state = useGroupChatStore.getState();
			expect(state.activeGroupChatId).toBeNull();
			expect(state.groupChatMessages).toEqual([]);
			expect(state.groupChatState).toBe('idle');
			expect(state.participantStates.size).toBe(0);
			expect(state.groupChatError).toBeNull();
			expect(state.workflowRun).toBeNull();
		});
	});

	// -----------------------------------------------------------------------
	// Unread tracking
	// -----------------------------------------------------------------------
	describe('unread tracking listener', () => {
		/** Drive the global onMessage subscriber the hook registers on mount. */
		function emitMessage(chatId: string, from: string) {
			const handlers = mockGroupChat.onMessage.mock.calls.map(([fn]) => fn as ChatMessageHandler);
			act(() => {
				for (const handler of handlers) {
					handler(chatId, { timestamp: new Date().toISOString(), from, content: 'hi' });
				}
			});
		}

		it('flags a room nobody is looking at', () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			renderHook(() => useGroupChatHandlers());

			emitMessage('gc-2', 'moderator');
			expect(useGroupChatStore.getState().unreadGroupChatIds).toEqual(new Set(['gc-2']));
		});

		it('does not flag the room on screen', () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			renderHook(() => useGroupChatHandlers());

			emitMessage('gc-1', 'moderator');
			expect(useGroupChatStore.getState().unreadGroupChatIds).toEqual(new Set());
		});

		// A Cue-driven prompt lands in an inactive room; the conductor's own
		// words coming back are not news.
		it("ignores the user's own messages", () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			renderHook(() => useGroupChatHandlers());

			emitMessage('gc-2', 'user');
			expect(useGroupChatStore.getState().unreadGroupChatIds).toEqual(new Set());
		});
	});

	// -----------------------------------------------------------------------
	// handleOpenGroupChat
	// -----------------------------------------------------------------------
	describe('handleOpenGroupChat', () => {
		it('opens a group chat and loads messages', async () => {
			const chat = { id: 'gc-1', name: 'Test Chat', participants: [] };
			const messages = [{ role: 'user', content: 'hello' }];
			mockGroupChat.load.mockResolvedValueOnce(chat);
			mockGroupChat.getMessages.mockResolvedValueOnce(messages);
			mockGroupChat.startModerator.mockResolvedValueOnce('mod-session-1');

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleOpenGroupChat('gc-1');
			});

			const state = useGroupChatStore.getState();
			expect(state.activeGroupChatId).toBe('gc-1');
			expect(state.groupChatMessages).toEqual(messages);
			expect(mockGroupChat.startModerator).toHaveBeenCalledWith('gc-1');
		});

		it('hydrates the active workflow run when opening a chat', async () => {
			const run: GroupChatWorkflowRun = {
				plan: { runId: 'run-1', title: 'Test plan', createdAt: 1, stages: [] },
				status: 'awaiting-approval',
				currentStageIndex: 0,
				stageStatuses: {},
				handoffs: [],
			};
			mockGroupChat.load.mockResolvedValueOnce({ id: 'gc-1', name: 'Chat', participants: [] });
			mockGroupChat.workflowAction.mockResolvedValueOnce({ ok: true, run });

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleOpenGroupChat('gc-1');
			});

			expect(mockGroupChat.workflowAction).toHaveBeenCalledWith('gc-1', 'show');
			expect(useGroupChatStore.getState().workflowRun).toBe(run);
		});

		it('clears the unread flag - opening the room is reading it', async () => {
			mockGroupChat.load.mockResolvedValueOnce({ id: 'gc-1', name: 'Chat', participants: [] });
			mockGroupChat.getMessages.mockResolvedValueOnce([]);
			useGroupChatStore.setState({ unreadGroupChatIds: new Set(['gc-1', 'gc-2']) });

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleOpenGroupChat('gc-1');
			});

			// Only the opened room. The others were not read.
			expect(useGroupChatStore.getState().unreadGroupChatIds).toEqual(new Set(['gc-2']));
		});

		it('does nothing if chat load returns null', async () => {
			mockGroupChat.load.mockResolvedValueOnce(null);

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleOpenGroupChat('gc-nonexistent');
			});

			expect(useGroupChatStore.getState().activeGroupChatId).toBeNull();
		});

		describe('narrow-viewport drawer', () => {
			const originalWidth = window.innerWidth;
			const setViewportWidth = (width: number) => {
				Object.defineProperty(window, 'innerWidth', {
					configurable: true,
					writable: true,
					value: width,
				});
			};

			afterEach(() => {
				setViewportWidth(originalWidth);
			});

			it('closes the left drawer on a narrow viewport', async () => {
				// Opening a room never touches activeSessionId, so the drawer's
				// agent-switch rule cannot close it - the handler has to.
				setViewportWidth(390);
				mockGroupChat.load.mockResolvedValueOnce({ id: 'gc-1', name: 'Chat', participants: [] });
				mockGroupChat.getMessages.mockResolvedValueOnce([]);
				useUIStore.setState({ leftSidebarOpen: true });

				const { result } = renderHook(() => useGroupChatHandlers());
				await act(async () => {
					await result.current.handleOpenGroupChat('gc-1');
				});

				expect(useUIStore.getState().leftSidebarOpen).toBe(false);
			});

			it('leaves the drawer alone when the chat could not be loaded', async () => {
				setViewportWidth(390);
				mockGroupChat.load.mockResolvedValueOnce(null);
				useUIStore.setState({ leftSidebarOpen: true });

				const { result } = renderHook(() => useGroupChatHandlers());
				await act(async () => {
					await result.current.handleOpenGroupChat('gc-gone');
				});

				expect(useUIStore.getState().leftSidebarOpen).toBe(true);
			});

			it('leaves the sidebar open on a wide viewport', async () => {
				setViewportWidth(1440);
				mockGroupChat.load.mockResolvedValueOnce({ id: 'gc-1', name: 'Chat', participants: [] });
				mockGroupChat.getMessages.mockResolvedValueOnce([]);
				useUIStore.setState({ leftSidebarOpen: true });

				const { result } = renderHook(() => useGroupChatHandlers());
				await act(async () => {
					await result.current.handleOpenGroupChat('gc-1');
				});

				expect(useUIStore.getState().leftSidebarOpen).toBe(true);
			});
		});

		it('restores saved right tab preference from settings', async () => {
			const chat = { id: 'gc-1', name: 'Chat', participants: [] };
			mockGroupChat.load.mockResolvedValueOnce(chat);
			mockGroupChat.getMessages.mockResolvedValueOnce([]);
			mockGroupChat.startModerator.mockResolvedValueOnce(null);
			(window.maestro.settings.get as any).mockResolvedValueOnce('history');

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleOpenGroupChat('gc-1');
			});

			expect(useGroupChatStore.getState().groupChatRightTab).toBe('history');
		});

		it('restores participant states from allGroupChatParticipantStates', async () => {
			const chat = { id: 'gc-1', name: 'Chat', participants: [] };
			const savedParticipants = new Map([
				['Agent A', 'working'],
				['Agent B', 'idle'],
			]);
			useGroupChatStore.setState({
				allGroupChatParticipantStates: new Map([['gc-1', savedParticipants]]),
			});
			mockGroupChat.load.mockResolvedValueOnce(chat);
			mockGroupChat.getMessages.mockResolvedValueOnce([]);
			mockGroupChat.startModerator.mockResolvedValueOnce(null);

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleOpenGroupChat('gc-1');
			});

			const ps = useGroupChatStore.getState().participantStates;
			expect(ps.get('Agent A')).toBe('working');
			expect(ps.get('Agent B')).toBe('idle');
		});

		// The queue is main's, so opening a room has to ASK for it rather than
		// trusting whatever this client happens to hold: a client can have been
		// asleep, reloaded, or never seen the chat before.
		it('pulls the queue from main rather than trusting a local copy', async () => {
			const chat = { id: 'gc-1', name: 'Chat', participants: [] };
			mockGroupChat.load.mockResolvedValueOnce(chat);
			mockGroupChat.getMessages.mockResolvedValueOnce([]);
			mockGroupChat.startModerator.mockResolvedValueOnce(null);
			mockGroupChat.getQueue.mockResolvedValueOnce({
				items: [{ id: 'q-9', timestamp: 7, text: 'queued elsewhere' }],
				paused: true,
			});
			// A stale local mirror that must be replaced, not merged with.
			useGroupChatStore.setState({
				groupChatQueues: { 'gc-1': { items: [], paused: false } },
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleOpenGroupChat('gc-1');
			});

			expect(mockGroupChat.getQueue).toHaveBeenCalledWith('gc-1');
			expect(useGroupChatStore.getState().groupChatQueues['gc-1']).toEqual({
				items: [{ id: 'q-9', timestamp: 7, text: 'queued elsewhere' }],
				paused: true,
			});
		});

		// A missing queue must not stop the room opening: a web client can be on an
		// older preload with no queue verbs, and the chat is still readable.
		it('still opens the chat when the queue read fails', async () => {
			const chat = { id: 'gc-1', name: 'Chat', participants: [] };
			mockGroupChat.load.mockResolvedValueOnce(chat);
			mockGroupChat.getMessages.mockResolvedValueOnce([]);
			mockGroupChat.startModerator.mockResolvedValueOnce(null);
			mockGroupChat.getQueue.mockRejectedValueOnce(new Error('no such handler'));

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleOpenGroupChat('gc-1');
			});

			expect(useGroupChatStore.getState().activeGroupChatId).toBe('gc-1');
		});

		it('restores groupChatState from groupChatStates map', async () => {
			const chat = { id: 'gc-1', name: 'Chat', participants: [] };
			useGroupChatStore.setState({
				groupChatStates: new Map([['gc-1', 'agent-working']]),
			});
			mockGroupChat.load.mockResolvedValueOnce(chat);
			mockGroupChat.getMessages.mockResolvedValueOnce([]);
			mockGroupChat.startModerator.mockResolvedValueOnce(null);

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleOpenGroupChat('gc-1');
			});

			expect(useGroupChatStore.getState().groupChatState).toBe('agent-working');
		});
	});

	// -----------------------------------------------------------------------
	// handleCreateGroupChat
	// -----------------------------------------------------------------------
	describe('handleCreateGroupChat', () => {
		it('creates a group chat, adds to store, closes modal, and opens it', async () => {
			const newChat = { id: 'gc-new', name: 'New Chat', participants: [] };
			mockGroupChat.create.mockResolvedValueOnce(newChat);
			mockGroupChat.load.mockResolvedValueOnce(newChat);
			mockGroupChat.getMessages.mockResolvedValueOnce([]);
			mockGroupChat.startModerator.mockResolvedValueOnce('mod-id');
			useModalStore.getState().openModal('newGroupChat');

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleCreateGroupChat('New Chat', 'claude-code');
			});

			expect(mockGroupChat.create).toHaveBeenCalledWith(
				'New Chat',
				'claude-code',
				undefined,
				undefined
			);
			// After create, handleOpenGroupChat also sets moderatorSessionId from startModerator
			const storedChat = useGroupChatStore.getState().groupChats.find((c) => c.id === 'gc-new');
			expect(storedChat).toBeDefined();
			expect(storedChat!.name).toBe('New Chat');
			// Modal should be closed
			const modal = useModalStore.getState().modals.get('newGroupChat');
			expect(modal?.open ?? false).toBe(false);
		});

		it('shows toast on validation error and does not re-throw', async () => {
			const validationError = new Error(
				"Error invoking remote method 'groupChat:create': Invalid moderator agent ID"
			);
			mockGroupChat.create.mockRejectedValueOnce(validationError);
			useModalStore.getState().openModal('newGroupChat');

			const { result } = renderHook(() => useGroupChatHandlers());
			// Should NOT throw
			await act(async () => {
				await result.current.handleCreateGroupChat('Chat', 'bad-agent');
			});

			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'error', title: 'Group Chat' })
			);
			// Modal closed even on error
			const modal = useModalStore.getState().modals.get('newGroupChat');
			expect(modal?.open ?? false).toBe(false);
		});

		it('shows the complete handler context in the actual group-chat validation toast', async () => {
			mockGroupChat.create.mockRejectedValueOnce(
				new Error(
					"Error invoking remote method 'groupChat:create': TypeError: Invalid moderator agent ID: Error: account unavailable"
				)
			);
			useModalStore.getState().openModal('newGroupChat');
			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleCreateGroupChat('Chat', 'bad-agent');
			});
			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'error',
					title: 'Group Chat',
					message: 'Invalid moderator agent ID: Error: account unavailable',
				})
			);
			expect(useModalStore.getState().modals.get('newGroupChat')?.open ?? false).toBe(false);
			expect(mockGroupChat.startModerator).not.toHaveBeenCalled();
		});

		it('re-throws unexpected errors after closing modal', async () => {
			const unexpectedError = new Error('Network timeout');
			mockGroupChat.create.mockRejectedValueOnce(unexpectedError);
			useModalStore.getState().openModal('newGroupChat');

			const { result } = renderHook(() => useGroupChatHandlers());
			await expect(
				act(async () => {
					await result.current.handleCreateGroupChat('Chat', 'claude-code');
				})
			).rejects.toThrow('Network timeout');

			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'error', message: 'Failed to create group chat' })
			);
		});

		it('passes moderator config to the IPC create call', async () => {
			const newChat = { id: 'gc-new', name: 'Chat', participants: [] };
			mockGroupChat.create.mockResolvedValueOnce(newChat);
			mockGroupChat.load.mockResolvedValueOnce(newChat);
			mockGroupChat.getMessages.mockResolvedValueOnce([]);
			mockGroupChat.startModerator.mockResolvedValueOnce(null);

			const config = { customPath: '/usr/local/bin/claude', customModel: 'opus' };
			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleCreateGroupChat('Chat', 'claude-code', config);
			});

			expect(mockGroupChat.create).toHaveBeenCalledWith('Chat', 'claude-code', config, undefined);
		});

		it('passes the idle-agent requirement to the IPC create call', async () => {
			const newChat = { id: 'gc-new', name: 'Chat', participants: [] };
			mockGroupChat.create.mockResolvedValueOnce(newChat);
			mockGroupChat.load.mockResolvedValueOnce(newChat);
			mockGroupChat.getMessages.mockResolvedValueOnce([]);
			mockGroupChat.startModerator.mockResolvedValueOnce(null);

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleCreateGroupChat('Chat', 'claude-code', undefined, false);
			});

			expect(mockGroupChat.create).toHaveBeenCalledWith('Chat', 'claude-code', undefined, false);
		});
	});

	// -----------------------------------------------------------------------
	// handleDeleteGroupChat
	// -----------------------------------------------------------------------
	describe('handleDeleteGroupChat', () => {
		it('deletes a group chat and removes it from the store', async () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Chat 1' } as any, { id: 'gc-2', name: 'Chat 2' } as any],
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleDeleteGroupChat('gc-1');
			});

			expect(mockGroupChat.delete).toHaveBeenCalledWith('gc-1');
			const chats = useGroupChatStore.getState().groupChats;
			expect(chats.length).toBe(1);
			expect(chats[0].id).toBe('gc-2');
		});

		it('drops the deleted chat staged images and keeps other rooms intact', async () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Chat 1' } as any, { id: 'gc-2', name: 'Chat 2' } as any],
				groupChatStagedImagesById: { 'gc-1': ['img-a'], 'gc-2': ['img-b'] },
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleDeleteGroupChat('gc-1');
			});

			expect(useGroupChatStore.getState().groupChatStagedImagesById).toEqual({
				'gc-2': ['img-b'],
			});
		});

		it('closes active group chat if deleting the active one', async () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Chat 1' } as any],
				activeGroupChatId: 'gc-1',
				groupChatMessages: [{ role: 'user', content: 'test' }] as any,
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleDeleteGroupChat('gc-1');
			});

			expect(useGroupChatStore.getState().activeGroupChatId).toBeNull();
			expect(useGroupChatStore.getState().groupChatMessages).toEqual([]);
		});

		it('closes the deleteGroupChat modal after deletion', async () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Chat' } as any],
			});
			useModalStore.getState().openModal('deleteGroupChat', { groupChatId: 'gc-1' });

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleDeleteGroupChat('gc-1');
			});

			const modal = useModalStore.getState().modals.get('deleteGroupChat');
			expect(modal?.open ?? false).toBe(false);
		});

		it('focuses the next group chat below when deleting the active one', async () => {
			// Most-recent order (default sort): gc-1 (t=3), gc-2 (t=2), gc-3 (t=1).
			// Deleting the active gc-1 should shift focus to gc-2 (the next below).
			mockGroupChat.load.mockResolvedValue({ id: 'gc-2', name: 'Chat 2' });
			useGroupChatStore.setState({
				groupChats: [
					{ id: 'gc-1', name: 'Chat 1', updatedAt: 3 } as any,
					{ id: 'gc-2', name: 'Chat 2', updatedAt: 2 } as any,
					{ id: 'gc-3', name: 'Chat 3', updatedAt: 1 } as any,
				],
				activeGroupChatId: 'gc-1',
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleDeleteGroupChat('gc-1');
			});

			expect(useGroupChatStore.getState().activeGroupChatId).toBe('gc-2');
		});

		it('falls back to the new last chat when deleting the bottom-most active one', async () => {
			// Deleting the last chat (gc-3) has nothing below it, so focus the new
			// last chat, gc-2, rather than dropping back to an agent.
			mockGroupChat.load.mockResolvedValue({ id: 'gc-2', name: 'Chat 2' });
			useGroupChatStore.setState({
				groupChats: [
					{ id: 'gc-1', name: 'Chat 1', updatedAt: 3 } as any,
					{ id: 'gc-2', name: 'Chat 2', updatedAt: 2 } as any,
					{ id: 'gc-3', name: 'Chat 3', updatedAt: 1 } as any,
				],
				activeGroupChatId: 'gc-3',
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleDeleteGroupChat('gc-3');
			});

			expect(useGroupChatStore.getState().activeGroupChatId).toBe('gc-2');
		});

		it('falls back to an agent when deleting the only group chat', async () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Chat 1', updatedAt: 1 } as any],
				activeGroupChatId: 'gc-1',
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleDeleteGroupChat('gc-1');
			});

			expect(useGroupChatStore.getState().activeGroupChatId).toBeNull();
		});
	});

	// -----------------------------------------------------------------------
	// handleRenameGroupChat
	// -----------------------------------------------------------------------
	describe('handleRenameGroupChat', () => {
		it('renames a group chat in the store', async () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Old Name' } as any],
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleRenameGroupChat('gc-1', 'New Name');
			});

			expect(mockGroupChat.rename).toHaveBeenCalledWith('gc-1', 'New Name');
			expect(useGroupChatStore.getState().groupChats[0].name).toBe('New Name');
		});

		it('closes the renameGroupChat modal after rename', async () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Old' } as any],
			});
			useModalStore.getState().openModal('renameGroupChat', { groupChatId: 'gc-1' });

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleRenameGroupChat('gc-1', 'New');
			});

			const modal = useModalStore.getState().modals.get('renameGroupChat');
			expect(modal?.open ?? false).toBe(false);
		});
	});

	// -----------------------------------------------------------------------
	// handleUpdateGroupChat
	// -----------------------------------------------------------------------
	describe('handleUpdateGroupChat', () => {
		it('updates a group chat and replaces it in the store', async () => {
			const updated = { id: 'gc-1', name: 'Updated', moderatorAgentId: 'claude-code' };
			mockGroupChat.update.mockResolvedValueOnce(updated);
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Old', moderatorAgentId: 'codex' } as any],
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleUpdateGroupChat('gc-1', 'Updated', 'claude-code');
			});

			expect(useGroupChatStore.getState().groupChats[0]).toEqual(updated);
		});

		it('closes the editGroupChat modal after update', async () => {
			mockGroupChat.update.mockResolvedValueOnce({ id: 'gc-1', name: 'Updated' });
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Old' } as any],
			});
			useModalStore.getState().openModal('editGroupChat', { groupChatId: 'gc-1' });

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleUpdateGroupChat('gc-1', 'Updated', 'claude-code');
			});

			const modal = useModalStore.getState().modals.get('editGroupChat');
			expect(modal?.open ?? false).toBe(false);
		});

		it('forwards the idle-agent requirement in the update payload', async () => {
			mockGroupChat.update.mockResolvedValueOnce({ id: 'gc-1', name: 'Updated' });
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Old' } as any],
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				await result.current.handleUpdateGroupChat(
					'gc-1',
					'Updated',
					'claude-code',
					undefined,
					false
				);
			});

			expect(mockGroupChat.update).toHaveBeenCalledWith(
				'gc-1',
				expect.objectContaining({ requireIdleParticipants: false })
			);
		});
	});

	// -----------------------------------------------------------------------
	// deleteGroupChatWithConfirmation
	// -----------------------------------------------------------------------
	describe('deleteGroupChatWithConfirmation', () => {
		it('opens a confirm modal with the chat name', () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'My Chat' } as any],
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.deleteGroupChatWithConfirmation('gc-1'));

			const confirmModal = useModalStore.getState().modals.get('confirm');
			expect(confirmModal?.open).toBe(true);
			expect((confirmModal?.data as any)?.message).toContain('My Chat');
		});

		it('does nothing for nonexistent chat', () => {
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.deleteGroupChatWithConfirmation('gc-nonexistent'));

			const confirmModal = useModalStore.getState().modals.get('confirm');
			expect(confirmModal?.open ?? false).toBe(false);
		});
	});

	// -----------------------------------------------------------------------
	// handleDeleteAllArchivedGroupChats
	// -----------------------------------------------------------------------
	describe('handleDeleteAllArchivedGroupChats', () => {
		it('opens a confirm modal listing archived count', () => {
			useGroupChatStore.setState({
				groupChats: [
					{ id: 'gc-1', name: 'Active', archived: false } as any,
					{ id: 'gc-2', name: 'Old Chat', archived: true } as any,
					{ id: 'gc-3', name: 'Older Chat', archived: true } as any,
				],
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleDeleteAllArchivedGroupChats());

			const confirmModal = useModalStore.getState().modals.get('confirm');
			expect(confirmModal?.open).toBe(true);
			expect((confirmModal?.data as any)?.message).toContain('2 archived group chats');
		});

		it('does nothing when no archived chats exist', () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Active', archived: false } as any],
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleDeleteAllArchivedGroupChats());

			const confirmModal = useModalStore.getState().modals.get('confirm');
			expect(confirmModal?.open ?? false).toBe(false);
		});

		it('onConfirm deletes all archived chats and removes them from store', async () => {
			useGroupChatStore.setState({
				groupChats: [
					{ id: 'gc-1', name: 'Active', archived: false } as any,
					{ id: 'gc-2', name: 'Archived1', archived: true } as any,
					{ id: 'gc-3', name: 'Archived2', archived: true } as any,
				],
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleDeleteAllArchivedGroupChats());

			// Invoke the onConfirm callback
			const confirmData = useModalStore.getState().modals.get('confirm')?.data as any;
			await act(() => confirmData.onConfirm());

			expect(mockGroupChat.delete).toHaveBeenCalledTimes(2);
			expect(mockGroupChat.delete).toHaveBeenCalledWith('gc-2');
			expect(mockGroupChat.delete).toHaveBeenCalledWith('gc-3');

			const remaining = useGroupChatStore.getState().groupChats;
			expect(remaining).toHaveLength(1);
			expect(remaining[0].id).toBe('gc-1');
		});

		it('uses singular grammar for a single archived chat', () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Solo', archived: true } as any],
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleDeleteAllArchivedGroupChats());

			const confirmData = useModalStore.getState().modals.get('confirm')?.data as any;
			expect(confirmData.message).toContain('1 archived group chat?');
			expect(confirmData.message).not.toContain('chats?');
		});
	});

	// -----------------------------------------------------------------------
	// handleSendGroupChatMessage
	// -----------------------------------------------------------------------
	describe('handleSendGroupChatMessage', () => {
		// The renderer no longer decides between sending and queueing, and no longer
		// writes the queue. Main owns both, because a client decides from its own
		// copy and a stale copy sends directly while items are already waiting -
		// putting the newest message ahead of older ones. These tests therefore
		// assert the hand-off rather than the old local branch.
		it('hands the message to main rather than deciding locally', async () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1', groupChatState: 'idle' });
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await result.current.handleSendGroupChatMessage('hello');
			});

			expect(mockGroupChat.submitMessage).toHaveBeenCalledWith(
				'gc-1',
				expect.objectContaining({ text: 'hello' })
			);
			// The old path called this directly; main owns the send now.
			expect(mockGroupChat.sendToModerator).not.toHaveBeenCalled();
		});

		it('hands it to main even while the moderator is busy', async () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				groupChatState: 'moderator-thinking',
			});
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await result.current.handleSendGroupChatMessage('queued please');
			});

			// No local branch: busy or idle, the decision belongs to main.
			expect(mockGroupChat.submitMessage).toHaveBeenCalledWith(
				'gc-1',
				expect.objectContaining({ text: 'queued please' })
			);
		});

		it('carries images and the read-only flag through', async () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1', groupChatState: 'idle' });
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await result.current.handleSendGroupChatMessage('with pics', ['img-1'], true);
			});

			expect(mockGroupChat.submitMessage).toHaveBeenCalledWith(
				'gc-1',
				expect.objectContaining({ images: ['img-1'], readOnlyMode: true })
			);
		});

		it('does nothing without an active chat', async () => {
			useGroupChatStore.setState({ activeGroupChatId: null });
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await result.current.handleSendGroupChatMessage('nowhere');
			});

			expect(mockGroupChat.submitMessage).not.toHaveBeenCalled();
		});
	});

	// -----------------------------------------------------------------------
	// queue item management
	// -----------------------------------------------------------------------
	describe('queue item management', () => {
		// Remove and reorder are IPC calls now. Main may REFUSE either when the
		// item is already in flight, and the client has to say so rather than
		// silently redrawing the row.
		it('asks main to remove an item', async () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await result.current.handleRemoveGroupChatQueueItem('q-1');
			});

			expect(mockGroupChat.queueRemove).toHaveBeenCalledWith('gc-1', 'q-1');
		});

		// A refusal needs no extra state: it can only happen while an item is in
		// flight, and the composer already shows "Sending, cannot remove" for that.
		// The call still has to be made, and the item still has to survive it.
		it('leaves a refused item in place rather than dropping it locally', async () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			mockGroupChat.queueRemove.mockResolvedValueOnce({
				state: { items: [{ id: 'q-1', timestamp: 1, text: 'in flight' }], paused: false },
				refused: true,
			});
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await result.current.handleRemoveGroupChatQueueItem('q-1');
			});

			expect(mockGroupChat.queueRemove).toHaveBeenCalledWith('gc-1', 'q-1');
		});

		it('reorders by item id, not by the index this client last rendered', async () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				groupChatQueues: {
					'gc-1': {
						items: [
							{ id: 'q-1', timestamp: 1, text: 'a' },
							{ id: 'q-2', timestamp: 2, text: 'b' },
						],
						paused: false,
					},
				},
			});
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await result.current.handleReorderGroupChatQueueItems(0, 1);
			});

			expect(mockGroupChat.queueReorder).toHaveBeenCalledWith('gc-1', 'q-1', 1);
		});

		it('asks main to resume a paused queue', async () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await result.current.handleResumeGroupChatQueue();
			});

			expect(mockGroupChat.queueResume).toHaveBeenCalledWith('gc-1');
		});

		it('asks main to steer a queued item into the running round', async () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await result.current.handleSteerGroupChatQueueItem('q-1');
			});

			expect(mockGroupChat.queueSteer).toHaveBeenCalledWith('gc-1', 'q-1');
		});

		it('says the message stays queued when the steer request itself fails', async () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			mockGroupChat.queueSteer.mockRejectedValueOnce(new Error('bridge closed'));
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await expect(result.current.handleSteerGroupChatQueueItem('q-1')).resolves.toBeUndefined();
			});

			expect(notifyToast).toHaveBeenCalledWith({
				flashWhenToastsOff: true,
				color: 'red',
				title: 'Could not steer this round',
				message: 'The request did not reach the app. The message stays queued.',
			});
		});

		it('steers nothing when no chat is open', async () => {
			useGroupChatStore.setState({ activeGroupChatId: null });
			const { result } = renderHook(() => useGroupChatHandlers());

			await act(async () => {
				await result.current.handleSteerGroupChatQueueItem('q-1');
			});

			expect(mockGroupChat.queueSteer).not.toHaveBeenCalled();
		});

		// The broadcast is the only thing that keeps two clients agreeing about
		// what is waiting, so the subscription writing into the mirror is the whole
		// point of the renderer half.
		it('mirrors a broadcast queue into the store, keyed by chat', () => {
			let emit: ((id: string, state: { items: unknown[]; paused: boolean }) => void) | undefined;
			mockGroupChat.onQueueState.mockImplementationOnce((cb: typeof emit) => {
				emit = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());

			act(() => {
				emit?.('gc-2', {
					items: [{ id: 'q-1', timestamp: 1, text: 'from another client' }],
					paused: false,
				});
			});

			// Written under the id the broadcast names, not under whichever chat is open.
			expect(useGroupChatStore.getState().groupChatQueues['gc-2']).toEqual({
				items: [{ id: 'q-1', timestamp: 1, text: 'from another client' }],
				paused: false,
			});
		});

		it('unsubscribes from the broadcast on unmount', () => {
			const unsub = vi.fn();
			mockGroupChat.onQueueState.mockReturnValueOnce(unsub);

			const { unmount } = renderHook(() => useGroupChatHandlers());
			unmount();

			expect(unsub).toHaveBeenCalled();
		});
	});

	// -----------------------------------------------------------------------
	// handleGroupChatRightTabChange
	// -----------------------------------------------------------------------
	describe('handleGroupChatRightTabChange', () => {
		it('changes the right tab and persists the preference', () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleGroupChatRightTabChange('history'));

			expect(useGroupChatStore.getState().groupChatRightTab).toBe('history');
			expect(window.maestro.settings.set).toHaveBeenCalledWith('groupChatRightTab:gc-1', 'history');
		});
	});

	// -----------------------------------------------------------------------
	// handleJumpToGroupChatMessage
	// -----------------------------------------------------------------------
	describe('handleJumpToGroupChatMessage', () => {
		it('calls scrollToMessage on the messages ref', () => {
			const mockScrollToMessage = vi.fn();
			const { result } = renderHook(() => useGroupChatHandlers());
			// Simulate mounting the ref
			(result.current.groupChatMessagesRef as any).current = {
				scrollToMessage: mockScrollToMessage,
			};

			act(() => result.current.handleJumpToGroupChatMessage(1234567890));

			expect(mockScrollToMessage).toHaveBeenCalledWith(1234567890);
		});

		it('does nothing if ref is null', () => {
			const { result } = renderHook(() => useGroupChatHandlers());
			// Should not throw
			act(() => result.current.handleJumpToGroupChatMessage(1234567890));
		});
	});

	// -----------------------------------------------------------------------
	// handleOpenModeratorSession
	// -----------------------------------------------------------------------
	describe('handleOpenModeratorSession', () => {
		it('navigates to the session containing the moderator', () => {
			useSessionStore.setState({
				sessions: [
					{
						id: 's-1',
						name: 'Session 1',
						aiTabs: [{ id: 'tab-1', agentSessionId: 'mod-session-1' }],
					} as any,
				],
			});
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleOpenModeratorSession('mod-session-1'));

			expect(useGroupChatStore.getState().activeGroupChatId).toBeNull();
			expect(useSessionStore.getState().activeSessionId).toBe('s-1');
		});

		it('activates the correct tab within the session', () => {
			useSessionStore.setState({
				sessions: [
					{
						id: 's-1',
						name: 'Session 1',
						activeTabId: 'tab-other',
						aiTabs: [
							{ id: 'tab-other', agentSessionId: 'other' },
							{ id: 'tab-mod', agentSessionId: 'mod-session-1' },
						],
					} as any,
				],
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleOpenModeratorSession('mod-session-1'));

			const session = useSessionStore.getState().sessions[0];
			expect(session.activeTabId).toBe('tab-mod');
		});

		it('closes the active group chat when navigating', () => {
			useSessionStore.setState({
				sessions: [{ id: 's-1', aiTabs: [{ id: 'tab-1', agentSessionId: 'mod-1' }] } as any],
			});
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				groupChatMessages: [{ role: 'user', content: 'test' }] as any,
				groupChatState: 'moderator-thinking',
			});

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleOpenModeratorSession('mod-1'));

			expect(useGroupChatStore.getState().activeGroupChatId).toBeNull();
			expect(useGroupChatStore.getState().groupChatMessages).toEqual([]);
			expect(useGroupChatStore.getState().groupChatState).toBe('idle');
		});

		it('does nothing if session not found', () => {
			useSessionStore.setState({ sessions: [] });

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleOpenModeratorSession('nonexistent'));

			expect(useSessionStore.getState().activeSessionId).toBeNull();
		});
	});

	// -----------------------------------------------------------------------
	// handleProcessMonitorNavigateToGroupChat
	// -----------------------------------------------------------------------
	describe('handleProcessMonitorNavigateToGroupChat', () => {
		it('sets active group chat, restores state, and closes process monitor', () => {
			useGroupChatStore.setState({
				groupChatStates: new Map([['gc-1', 'agent-working']]),
				allGroupChatParticipantStates: new Map([['gc-1', new Map([['Agent A', 'working']])]]),
			});
			useModalStore.getState().openModal('processMonitor');

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleProcessMonitorNavigateToGroupChat('gc-1'));

			expect(useGroupChatStore.getState().activeGroupChatId).toBe('gc-1');
			expect(useGroupChatStore.getState().groupChatState).toBe('agent-working');
			const pmModal = useModalStore.getState().modals.get('processMonitor');
			expect(pmModal?.open ?? false).toBe(false);
		});

		it('closes the left drawer on a narrow viewport', () => {
			// Same blind spot as handleOpenGroupChat: jumping to a room never
			// moves activeSessionId, so the drawer's agent-switch rule cannot
			// see it and the room opens behind a full-screen panel.
			const originalWidth = window.innerWidth;
			Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
			useUIStore.setState({ leftSidebarOpen: true });

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleProcessMonitorNavigateToGroupChat('gc-1'));

			expect(useUIStore.getState().leftSidebarOpen).toBe(false);
			Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
		});

		it('leaves the Left Bar open when it is a permanent column', () => {
			const originalWidth = window.innerWidth;
			Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
			useUIStore.setState({ leftSidebarOpen: true });

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleProcessMonitorNavigateToGroupChat('gc-1'));

			expect(useUIStore.getState().leftSidebarOpen).toBe(true);
			Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
		});
	});

	// -----------------------------------------------------------------------
	// Modal openers
	// -----------------------------------------------------------------------
	describe('modal openers', () => {
		it('handleNewGroupChat opens newGroupChat modal', () => {
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleNewGroupChat());

			const modal = useModalStore.getState().modals.get('newGroupChat');
			expect(modal?.open).toBe(true);
		});

		it('handleEditGroupChat opens editGroupChat modal with id', () => {
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleEditGroupChat('gc-1'));

			const modal = useModalStore.getState().modals.get('editGroupChat');
			expect(modal?.open).toBe(true);
			expect((modal?.data as any)?.groupChatId).toBe('gc-1');
		});

		it('handleOpenRenameGroupChatModal opens renameGroupChat modal with id', () => {
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleOpenRenameGroupChatModal('gc-1'));

			const modal = useModalStore.getState().modals.get('renameGroupChat');
			expect(modal?.open).toBe(true);
			expect((modal?.data as any)?.groupChatId).toBe('gc-1');
		});

		it('handleOpenDeleteGroupChatModal opens deleteGroupChat modal with id', () => {
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleOpenDeleteGroupChatModal('gc-1'));

			const modal = useModalStore.getState().modals.get('deleteGroupChat');
			expect(modal?.open).toBe(true);
			expect((modal?.data as any)?.groupChatId).toBe('gc-1');
		});
	});

	// -----------------------------------------------------------------------
	// Modal closers
	// -----------------------------------------------------------------------
	describe('modal closers', () => {
		it('handleCloseNewGroupChatModal closes the modal', () => {
			useModalStore.getState().openModal('newGroupChat');
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleCloseNewGroupChatModal());

			const modal = useModalStore.getState().modals.get('newGroupChat');
			expect(modal?.open ?? false).toBe(false);
		});

		it('handleCloseDeleteGroupChatModal closes the modal', () => {
			useModalStore.getState().openModal('deleteGroupChat', { groupChatId: 'gc-1' });
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleCloseDeleteGroupChatModal());

			const modal = useModalStore.getState().modals.get('deleteGroupChat');
			expect(modal?.open ?? false).toBe(false);
		});

		it('handleCloseRenameGroupChatModal closes the modal', () => {
			useModalStore.getState().openModal('renameGroupChat', { groupChatId: 'gc-1' });
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleCloseRenameGroupChatModal());

			const modal = useModalStore.getState().modals.get('renameGroupChat');
			expect(modal?.open ?? false).toBe(false);
		});

		it('handleCloseEditGroupChatModal closes the modal', () => {
			useModalStore.getState().openModal('editGroupChat', { groupChatId: 'gc-1' });
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleCloseEditGroupChatModal());

			const modal = useModalStore.getState().modals.get('editGroupChat');
			expect(modal?.open ?? false).toBe(false);
		});

		it('handleCloseGroupChatInfo closes the modal', () => {
			useModalStore.getState().openModal('groupChatInfo');
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleCloseGroupChatInfo());

			const modal = useModalStore.getState().modals.get('groupChatInfo');
			expect(modal?.open ?? false).toBe(false);
		});
	});

	// -----------------------------------------------------------------------
	// handleConfirmDeleteGroupChat
	// -----------------------------------------------------------------------
	describe('handleConfirmDeleteGroupChat', () => {
		it('deletes the group chat from the delete modal data', async () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Chat' } as any],
			});
			useModalStore.getState().openModal('deleteGroupChat', { groupChatId: 'gc-1' });

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				result.current.handleConfirmDeleteGroupChat();
			});

			expect(mockGroupChat.delete).toHaveBeenCalledWith('gc-1');
		});

		it('does nothing when no modal data', () => {
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleConfirmDeleteGroupChat());

			expect(mockGroupChat.delete).not.toHaveBeenCalled();
		});
	});

	// -----------------------------------------------------------------------
	// handleRenameGroupChatFromModal
	// -----------------------------------------------------------------------
	describe('handleRenameGroupChatFromModal', () => {
		it('renames the group chat from the rename modal data', async () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Old Name' } as any],
			});
			useModalStore.getState().openModal('renameGroupChat', { groupChatId: 'gc-1' });

			const { result } = renderHook(() => useGroupChatHandlers());
			await act(async () => {
				result.current.handleRenameGroupChatFromModal('New Name');
			});

			expect(mockGroupChat.rename).toHaveBeenCalledWith('gc-1', 'New Name');
			expect(useGroupChatStore.getState().groupChats[0].name).toBe('New Name');
		});

		it('does nothing when no rename modal data', () => {
			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleRenameGroupChatFromModal('New Name'));

			expect(mockGroupChat.rename).not.toHaveBeenCalled();
		});
	});

	// -----------------------------------------------------------------------
	// IPC event listeners
	// -----------------------------------------------------------------------
	describe('IPC event listeners', () => {
		it('registers global listeners on mount (without activeGroupChatId)', () => {
			renderHook(() => useGroupChatHandlers());

			// Global listeners registered unconditionally
			expect(mockGroupChat.onStateChange).toHaveBeenCalled();
			expect(mockGroupChat.onParticipantsChanged).toHaveBeenCalled();
			expect(mockGroupChat.onParticipantState).toHaveBeenCalled();
			expect(mockGroupChat.onModeratorSessionIdChanged).toHaveBeenCalled();
			expect(mockGroupChat.onWorkflowRunChanged).toHaveBeenCalled();

			// onMessage has a global subscriber too - the unread tracker, which
			// watches the rooms nobody is looking at.
			expect(mockGroupChat.onMessage).toHaveBeenCalledTimes(1);

			// Active-chat listeners NOT registered when no activeGroupChatId
			expect(mockGroupChat.onModeratorUsage).not.toHaveBeenCalled();
		});

		it('registers active-chat listeners when activeGroupChatId is set', () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			renderHook(() => useGroupChatHandlers());

			// Global unread tracker + the active chat's transcript listener.
			expect(mockGroupChat.onMessage).toHaveBeenCalledTimes(2);
			expect(mockGroupChat.onModeratorUsage).toHaveBeenCalled();
		});

		it('calls all cleanup functions on unmount', () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });

			const cleanups = Array.from({ length: 7 }, () => vi.fn());
			mockGroupChat.onStateChange.mockReturnValueOnce(cleanups[0]);
			mockGroupChat.onParticipantsChanged.mockReturnValueOnce(cleanups[1]);
			mockGroupChat.onParticipantState.mockReturnValueOnce(cleanups[2]);
			mockGroupChat.onModeratorSessionIdChanged.mockReturnValueOnce(cleanups[3]);
			mockGroupChat.onWorkflowRunChanged.mockReturnValueOnce(cleanups[4]);
			mockGroupChat.onMessage.mockReturnValueOnce(cleanups[5]);
			mockGroupChat.onModeratorUsage.mockReturnValueOnce(cleanups[6]);

			const { unmount } = renderHook(() => useGroupChatHandlers());
			unmount();

			cleanups.forEach((fn) => expect(fn).toHaveBeenCalled());
		});

		it('onMessage callback appends message when activeGroupChatId matches', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				groupChatMessages: [{ role: 'user', content: 'existing' }] as any,
			});

			let messageCallback: any;
			mockGroupChat.onMessage.mockImplementation((cb: any) => {
				messageCallback = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			act(() => messageCallback('gc-1', { role: 'assistant', content: 'new' }));

			const msgs = useGroupChatStore.getState().groupChatMessages;
			expect(msgs.length).toBe(2);
			expect(msgs[1]).toEqual({ role: 'assistant', content: 'new' });
		});

		it('onWorkflowRunChanged updates only the active chat run', () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1', workflowRun: null });
			let workflowCallback: ((id: string, run: GroupChatWorkflowRun | null) => void) | undefined;
			mockGroupChat.onWorkflowRunChanged.mockImplementationOnce((callback) => {
				workflowCallback = callback;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			const run: GroupChatWorkflowRun = {
				plan: { runId: 'run-1', title: 'Test plan', createdAt: 1, stages: [] },
				status: 'running',
				currentStageIndex: 0,
				stageStatuses: {},
				handoffs: [],
			};

			act(() => workflowCallback?.('gc-other', run));
			expect(useGroupChatStore.getState().workflowRun).toBeNull();

			act(() => workflowCallback?.('gc-1', run));
			expect(useGroupChatStore.getState().workflowRun).toBe(run);
		});

		it('onMessage callback ignores messages for other group chats', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				groupChatMessages: [],
			});

			let messageCallback: any;
			mockGroupChat.onMessage.mockImplementation((cb: any) => {
				messageCallback = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			act(() => messageCallback('gc-other', { role: 'assistant', content: 'nope' }));

			expect(useGroupChatStore.getState().groupChatMessages.length).toBe(0);
		});

		it('onStateChange callback updates active and global state', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				groupChatState: 'idle',
				groupChatStates: new Map(),
			});

			let stateCallback: any;
			mockGroupChat.onStateChange.mockImplementationOnce((cb: any) => {
				stateCallback = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			act(() => stateCallback('gc-1', 'agent-working'));

			expect(useGroupChatStore.getState().groupChatState).toBe('agent-working');
			expect(useGroupChatStore.getState().groupChatStates.get('gc-1')).toBe('agent-working');
		});

		it('onStateChange tracks non-active group chat state in global map only', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				groupChatState: 'idle',
				groupChatStates: new Map(),
			});

			let stateCallback: any;
			mockGroupChat.onStateChange.mockImplementationOnce((cb: any) => {
				stateCallback = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			act(() => stateCallback('gc-other', 'moderator-thinking'));

			// Active chat state unchanged
			expect(useGroupChatStore.getState().groupChatState).toBe('idle');
			// Global map updated
			expect(useGroupChatStore.getState().groupChatStates.get('gc-other')).toBe(
				'moderator-thinking'
			);
		});

		it('gives the moderator live output the lifetime of one moderator turn', () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1', participantLiveOutput: new Map() });

			let stateCallback: (id: string, state: GroupChatState) => void = () => {};
			mockGroupChat.onStateChange.mockImplementationOnce((cb: typeof stateCallback) => {
				stateCallback = cb;
				return () => {};
			});
			let outputCallback: (id: string, name: string, chunk: string) => void = () => {};
			mockGroupChat.onParticipantLiveOutput.mockImplementationOnce((cb: typeof outputCallback) => {
				outputCallback = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			const buffer = (name: string) =>
				useGroupChatStore.getState().participantLiveOutput.get(`gc-1:${name}`);

			// Routing turn: accumulates, then goes when the agents take over.
			act(() => stateCallback('gc-1', 'moderator-thinking'));
			act(() => outputCallback('gc-1', MODERATOR_LIVE_OUTPUT_NAME, 'rout'));
			act(() => outputCallback('gc-1', MODERATOR_LIVE_OUTPUT_NAME, 'ing'));
			expect(buffer(MODERATOR_LIVE_OUTPUT_NAME)).toBe('routing');
			act(() => stateCallback('gc-1', 'agent-working'));
			expect(buffer(MODERATOR_LIVE_OUTPUT_NAME)).toBeUndefined();

			// A participant that shares the moderator's display name keeps its own
			// buffer, and a moderator turn boundary does not clear it.
			act(() => outputCallback('gc-1', 'Moderator', 'participant'));
			// A chunk landing after the turn ended must not reach the next one.
			act(() => outputCallback('gc-1', MODERATOR_LIVE_OUTPUT_NAME, 'late'));
			act(() => stateCallback('gc-1', 'moderator-thinking'));
			expect(buffer(MODERATOR_LIVE_OUTPUT_NAME)).toBeUndefined();

			// Synthesis turn, ending in idle.
			act(() => outputCallback('gc-1', MODERATOR_LIVE_OUTPUT_NAME, 'synthesis'));
			expect(buffer(MODERATOR_LIVE_OUTPUT_NAME)).toBe('synthesis');
			act(() => stateCallback('gc-1', 'idle'));
			expect(buffer(MODERATOR_LIVE_OUTPUT_NAME)).toBeUndefined();
			expect(buffer('Moderator')).toBe('participant');
		});

		it('onParticipantsChanged callback updates participants for the chat', () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Chat', participants: [] } as any],
			});

			let participantsCallback: any;
			mockGroupChat.onParticipantsChanged.mockImplementationOnce((cb: any) => {
				participantsCallback = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			const newParticipants = [{ name: 'Agent A' }, { name: 'Agent B' }];
			act(() => participantsCallback('gc-1', newParticipants));

			expect(useGroupChatStore.getState().groupChats[0].participants).toEqual(newParticipants);
		});

		it('onParticipantsChanged prunes removed participant state for the active chat', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				groupChats: [
					{
						id: 'gc-1',
						name: 'Chat',
						participants: [{ name: 'Agent A' }, { name: 'Agent B' }],
					} as any,
				],
				participantStates: new Map([
					['Agent A', 'working'],
					['Agent B', 'working'],
				]),
				allGroupChatParticipantStates: new Map([
					[
						'gc-1',
						new Map([
							['Agent A', 'working'],
							['Agent B', 'working'],
						]),
					],
				]),
				participantLiveOutput: new Map([
					['gc-1:Agent A', 'kept'],
					['gc-1:Agent B', 'removed'],
				]),
			});

			let participantsCallback: any;
			mockGroupChat.onParticipantsChanged.mockImplementationOnce((cb: any) => {
				participantsCallback = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			act(() => participantsCallback('gc-1', [{ name: 'Agent A' }]));

			const state = useGroupChatStore.getState();
			expect(state.groupChats[0].participants).toEqual([{ name: 'Agent A' }]);
			expect(state.participantStates.has('Agent B')).toBe(false);
			expect(state.allGroupChatParticipantStates.get('gc-1')?.has('Agent B')).toBe(false);
			expect(state.participantLiveOutput.has('gc-1:Agent B')).toBe(false);
			expect(state.participantLiveOutput.get('gc-1:Agent A')).toBe('kept');
		});

		it('onModeratorSessionIdChanged callback updates the moderator agent session id', () => {
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Chat' } as any],
			});

			let sessionIdCallback: any;
			mockGroupChat.onModeratorSessionIdChanged.mockImplementationOnce((cb: any) => {
				sessionIdCallback = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			act(() => sessionIdCallback('gc-1', 'new-agent-session-42'));

			expect(useGroupChatStore.getState().groupChats[0].moderatorAgentSessionId).toBe(
				'new-agent-session-42'
			);
		});

		it('onParticipantState callback updates active and global participant states', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				participantStates: new Map(),
				allGroupChatParticipantStates: new Map(),
			});

			let participantStateCallback: any;
			mockGroupChat.onParticipantState.mockImplementationOnce((cb: any) => {
				participantStateCallback = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			act(() => participantStateCallback('gc-1', 'Agent A', 'working'));

			// Active chat participant states
			expect(useGroupChatStore.getState().participantStates.get('Agent A')).toBe('working');
			// Global map
			const allStates = useGroupChatStore.getState().allGroupChatParticipantStates;
			expect(allStates.get('gc-1')?.get('Agent A')).toBe('working');
		});

		it('onModeratorUsage callback updates moderator usage for active chat', () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });

			let usageCallback: any;
			mockGroupChat.onModeratorUsage.mockImplementationOnce((cb: any) => {
				usageCallback = cb;
				return () => {};
			});

			renderHook(() => useGroupChatHandlers());
			act(() => usageCallback('gc-1', { contextUsage: 0.5, totalCost: 0.01, tokenCount: 100 }));

			expect(useGroupChatStore.getState().moderatorUsage).toEqual({
				contextUsage: 0.5,
				totalCost: 0.01,
				tokenCount: 100,
			});
		});

		it('drops the moderator usage of the chat being left', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				moderatorUsage: { contextUsage: 50, totalCost: 0.01, tokenCount: 100 },
			});
			renderHook(() => useGroupChatHandlers());
			expect(useGroupChatStore.getState().moderatorUsage).not.toBeNull();

			act(() => useGroupChatStore.setState({ activeGroupChatId: 'gc-2' }));

			expect(useGroupChatStore.getState().moderatorUsage).toBeNull();
		});

		it.each([0, 37.5])(
			'onModeratorUsage preserves measured context %s and tokens for accumulated usage',
			(contextUsage) => {
				useGroupChatStore.setState({
					activeGroupChatId: 'gc-1',
					moderatorUsage: { contextUsage, totalCost: 0.01, tokenCount: 100 },
				});

				renderHook(() => useGroupChatHandlers());
				const usageCallback: (id: string, usage: ModeratorUsage) => void =
					mockGroupChat.onModeratorUsage.mock.calls[0][0];
				act(() => usageCallback('gc-1', { contextUsage: -1, totalCost: 0.05, tokenCount: -1 }));

				expect(useGroupChatStore.getState().moderatorUsage).toEqual({
					contextUsage,
					totalCost: 0.05,
					tokenCount: 100,
				});
			}
		);

		it.each([0, 37.5])(
			'clears stale moderator context through unknown and accumulated updates, then restores %s',
			(contextUsage) => {
				useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
				renderHook(() => useGroupChatHandlers());
				const usageCallback: (id: string, usage: ModeratorUsage) => void =
					mockGroupChat.onModeratorUsage.mock.calls[0][0];

				act(() => usageCallback('gc-1', { contextUsage: 45, totalCost: 0.01, tokenCount: 9000 }));
				expect(useGroupChatStore.getState().moderatorUsage).toEqual({
					contextUsage: 45,
					totalCost: 0.01,
					tokenCount: 9000,
				});

				act(() => usageCallback('gc-1', { contextUsage: -2, totalCost: 0.02, tokenCount: -2 }));
				expect(useGroupChatStore.getState().moderatorUsage).toEqual({
					contextUsage: -2,
					totalCost: 0.02,
					tokenCount: -2,
				});

				act(() => usageCallback('gc-1', { contextUsage: -1, totalCost: 0.03, tokenCount: -1 }));
				expect(useGroupChatStore.getState().moderatorUsage).toEqual({
					contextUsage: -2,
					totalCost: 0.03,
					tokenCount: -2,
				});

				const measured = { contextUsage, totalCost: 0.04, tokenCount: contextUsage ? 7500 : 0 };
				act(() => usageCallback('gc-1', measured));
				expect(useGroupChatStore.getState().moderatorUsage).toEqual(measured);
			}
		);

		it('keeps initial accumulated moderator usage unavailable while cost advances', () => {
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			renderHook(() => useGroupChatHandlers());
			const usageCallback: (id: string, usage: ModeratorUsage) => void =
				mockGroupChat.onModeratorUsage.mock.calls[0][0];

			for (const totalCost of [0.01, 0.02]) {
				act(() => usageCallback('gc-1', { contextUsage: -1, totalCost, tokenCount: -1 }));
				expect(useGroupChatStore.getState().moderatorUsage).toEqual({
					contextUsage: -1,
					totalCost,
					tokenCount: -1,
				});
			}
		});

		it('does not preserve a measured percentage for other negative observations', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'gc-1',
				moderatorUsage: { contextUsage: 45, totalCost: 0.01, tokenCount: 9000 },
			});
			renderHook(() => useGroupChatHandlers());
			const usageCallback: (id: string, usage: ModeratorUsage) => void =
				mockGroupChat.onModeratorUsage.mock.calls[0][0];
			const unknown = { contextUsage: -3, totalCost: 0.02, tokenCount: -3 };

			act(() => usageCallback('gc-1', unknown));
			expect(useGroupChatStore.getState().moderatorUsage).toEqual(unknown);
		});

		it("ignores another chat's unknown and accumulated moderator observations", () => {
			const measured = { contextUsage: 45, totalCost: 0.01, tokenCount: 9000 };
			useGroupChatStore.setState({ activeGroupChatId: 'gc-1', moderatorUsage: measured });
			renderHook(() => useGroupChatHandlers());
			const usageCallback: (id: string, usage: ModeratorUsage) => void =
				mockGroupChat.onModeratorUsage.mock.calls[0][0];

			for (const contextUsage of [-2, -1]) {
				act(() =>
					usageCallback('gc-2', { contextUsage, totalCost: 0.5, tokenCount: contextUsage })
				);
				expect(useGroupChatStore.getState().moderatorUsage).toEqual(measured);
			}
		});
	});

	// -----------------------------------------------------------------------
	// Execution queue drain: deliberately NOT here any more
	// -----------------------------------------------------------------------
	// The renderer used to drain the queue whenever it saw the moderator go idle.
	// That only worked while this particular client was awake and watching: a
	// phone that slept or reloaded left its messages queued forever, and two
	// clients that both saw idle each sent the same item. Main owns the drain now
	// (`src/main/group-chat/group-chat-queue.ts`), and its behaviour is covered by
	// `src/__tests__/main/group-chat/group-chat-queue.test.ts`. The old test here
	// asserted the removed effect, so it is gone rather than adapted.

	// -----------------------------------------------------------------------
	// handleGroupChatRightTabChange - no active chat
	// -----------------------------------------------------------------------
	describe('handleGroupChatRightTabChange edge cases', () => {
		it('does not persist to settings when no active group chat', () => {
			useGroupChatStore.setState({ activeGroupChatId: null });

			const { result } = renderHook(() => useGroupChatHandlers());
			act(() => result.current.handleGroupChatRightTabChange('history'));

			expect(useGroupChatStore.getState().groupChatRightTab).toBe('history');
			expect(window.maestro.settings.set).not.toHaveBeenCalled();
		});
	});

	describe('autoRunBatchComplete listener', () => {
		type BatchCompleteHandler = (groupChatId: string, participantName: string) => void;
		let fire: BatchCompleteHandler;

		beforeEach(() => {
			(window.maestro as any).groupChat.onAutoRunBatchComplete = vi.fn(
				(cb: BatchCompleteHandler) => {
					fire = cb;
					return () => {};
				}
			);
			useSessionStore.setState({
				sessions: [createMockSession({ id: 'agent-1', name: 'Client' })],
			} as never);
			useBatchStore.setState({
				batchRunStates: { 'agent-1': { ...DEFAULT_BATCH_STATE, isRunning: true } },
			});
		});

		afterEach(() => {
			consumeGroupChatAutoRun('agent-1');
		});

		it('completes and consumes the run this chat is waiting on', () => {
			registerGroupChatAutoRun('agent-1', 'chat-1', 'Client');
			renderHook(() => useGroupChatHandlers());

			act(() => fire('chat-1', 'Client'));

			expect(hasGroupChatAutoRun('agent-1')).toBe(false);
			expect(useBatchStore.getState().batchRunStates['agent-1']?.isRunning).toBe(false);
		});

		it("does not complete a run another chat is waiting on when this chat's request was refused", () => {
			registerGroupChatAutoRun('agent-1', 'chat-1', 'Client');
			renderHook(() => useGroupChatHandlers());

			act(() => fire('chat-2', 'Client'));

			expect(hasGroupChatAutoRun('agent-1')).toBe(true);
			expect(useBatchStore.getState().batchRunStates['agent-1']?.isRunning).toBe(true);
		});

		it('does not complete a running run no chat started', () => {
			renderHook(() => useGroupChatHandlers());

			act(() => fire('chat-2', 'Client'));

			expect(useBatchStore.getState().batchRunStates['agent-1']?.isRunning).toBe(true);
		});
	});
});
