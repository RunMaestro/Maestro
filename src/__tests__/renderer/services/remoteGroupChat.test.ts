/**
 * Tests for the renderer service that answers group chat requests from the
 * WebSocket bridge (maestro-cli `group-chat`, web/mobile).
 *
 * Pinned behaviors:
 *  - a remotely started chat joins the Left Bar list but is never opened
 *    (the user's view must not move for background work);
 *  - participants join by @mention, and an ambiguous name is refused before
 *    anything is created;
 *  - a busy chat refuses a remote send instead of racing the moderator.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../renderer/utils/groupChatAutoRunRegistry', () => ({
	getAutoRunSessionsForGroupChat: vi.fn(() => ['agent-with-batch']),
}));

import {
	archiveGroupChat,
	getRemoteGroupChatState,
	listRemoteGroupChats,
	sendRemoteGroupChatMessage,
	setRemoteGroupChatUnread,
	startRemoteGroupChat,
	stopGroupChatWork,
} from '../../../renderer/services/remoteGroupChat';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { createMockSession } from '../../helpers/mockSession';

const createdChat = {
	id: 'gc-new',
	name: 'Maestro Release',
	createdAt: 0,
	moderatorAgentId: 'claude-code',
	moderatorSessionId: 'group-chat-gc-new-moderator',
	participants: [],
	logPath: '/tmp/log',
	imagesDir: '/tmp/img',
};

const mockGroupChat = {
	create: vi.fn(),
	list: vi.fn(),
	load: vi.fn(),
	getMessages: vi.fn(),
	getQueue: vi.fn(),
	sendToModerator: vi.fn(),
	stopAll: vi.fn(),
	archive: vi.fn(),
};

function seedAgents(names: Array<[id: string, name: string, toolType?: string]>) {
	useSessionStore.setState({
		sessions: names.map(([id, name, toolType = 'claude-code']) =>
			createMockSession({ id, name, toolType } as never)
		),
		activeSessionId: 'someone-else',
	} as never);
}

beforeEach(() => {
	vi.clearAllMocks();
	mockGroupChat.create.mockResolvedValue(createdChat);
	mockGroupChat.list.mockResolvedValue([createdChat]);
	mockGroupChat.load.mockResolvedValue(createdChat);
	mockGroupChat.getMessages.mockResolvedValue([]);
	mockGroupChat.getQueue.mockResolvedValue({ items: [], paused: false });
	mockGroupChat.sendToModerator.mockResolvedValue(undefined);
	mockGroupChat.stopAll.mockResolvedValue(undefined);
	mockGroupChat.archive.mockImplementation(async (_id: string, archived: boolean) => ({
		...createdChat,
		archived,
	}));
	(window.maestro as any).groupChat = { ...(window.maestro as any).groupChat, ...mockGroupChat };

	useGroupChatStore.setState({
		groupChats: [],
		activeGroupChatId: null,
		groupChatState: 'idle',
		groupChatStates: new Map(),
		unreadGroupChatIds: new Set(),
	} as never);
	seedAgents([
		['id-maestro', 'Maestro'],
		['id-rc', 'rc'],
		['id-web', 'RunMaestro.ai', 'codex'],
	]);
});

describe('startRemoteGroupChat', () => {
	it('creates the chat, lists it without opening it, and mentions every participant', async () => {
		const result = await startRemoteGroupChat('Maestro Release', ['id-rc', 'id-web'], {
			message: 'Cut the RC.',
		});

		expect(result).toEqual({ chatId: 'gc-new' });
		// Moderator defaults to the first participant's agent type.
		expect(mockGroupChat.create).toHaveBeenCalledWith('Maestro Release', 'claude-code', undefined);
		expect(mockGroupChat.sendToModerator).toHaveBeenCalledWith(
			'gc-new',
			'@rc @RunMaestro.ai\n\nCut the RC.'
		);
		const store = useGroupChatStore.getState();
		expect(store.groupChats.map((c) => c.id)).toEqual(['gc-new']);
		expect(store.activeGroupChatId).toBeNull();
		expect(store.groupChatStates.get('gc-new')).toBe('moderator-thinking');
		expect(useSessionStore.getState().activeSessionId).toBe('someone-else');
	});

	it('honors an explicit moderator and falls back to the topic as the opening message', async () => {
		await startRemoteGroupChat('Ship it', ['id-web'], { moderatorAgentId: 'claude-code' });

		expect(mockGroupChat.create).toHaveBeenCalledWith('Ship it', 'claude-code', undefined);
		expect(mockGroupChat.sendToModerator).toHaveBeenCalledWith(
			'gc-new',
			'@RunMaestro.ai\n\nShip it'
		);
	});

	it('runs the moderator on the SSH remote it was given (#1895)', async () => {
		await startRemoteGroupChat('Remote', ['id-web'], { moderatorSshRemoteId: 'remote-1' });

		expect(mockGroupChat.create).toHaveBeenCalledWith('Remote', 'codex', {
			sshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
		});
	});

	it('starts an acp moderator with the command of its participant', async () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'a1', name: 'Mine', toolType: 'acp', customPath: '/bin/agent' }),
			],
		} as never);
		await startRemoteGroupChat('ACP room', ['a1']);
		expect(mockGroupChat.create).toHaveBeenCalledWith(
			'ACP room',
			'acp',
			expect.objectContaining({ customPath: '/bin/agent' })
		);
	});

	it('runs an acp moderator on the remote with the command of the participant there', async () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'a1',
					name: 'Mine',
					toolType: 'acp',
					customPath: '/bin/agent',
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				}),
			],
		} as never);
		await startRemoteGroupChat('ACP room', ['a1'], { moderatorSshRemoteId: 'remote-1' });
		expect(mockGroupChat.create).toHaveBeenCalledWith(
			'ACP room',
			'acp',
			expect.objectContaining({
				customPath: '/bin/agent',
				sshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			})
		);
	});

	it('refuses an unknown agent before creating anything', async () => {
		expect(await startRemoteGroupChat('X', ['nope'])).toEqual({ error: 'Unknown agent: nope' });
		expect(mockGroupChat.create).not.toHaveBeenCalled();
	});

	it('refuses a name two agents share, since the mention would pick the first', async () => {
		seedAgents([
			['id-a', 'rc'],
			['id-b', 'RC'],
		]);
		const result = await startRemoteGroupChat('X', ['id-a']);

		expect(result.error).toMatch(/2 agents answer to @rc/);
		expect(mockGroupChat.create).not.toHaveBeenCalled();
	});

	it('refuses a terminal agent', async () => {
		seedAgents([['id-t', 'shell', 'terminal']]);
		expect((await startRemoteGroupChat('X', ['id-t'])).error).toMatch(/terminal agent/);
	});

	it('strips the IPC prefix from a create failure', async () => {
		mockGroupChat.create.mockRejectedValue(
			new Error("Error invoking remote method 'groupChat:create': Invalid moderator agent ID")
		);
		expect(await startRemoteGroupChat('X', ['id-rc'])).toEqual({
			error: 'Invalid moderator agent ID',
		});
	});

	it('returns the chat id with the error when the opening message fails, and resets to idle', async () => {
		mockGroupChat.sendToModerator.mockRejectedValue(new Error('moderator down'));
		const result = await startRemoteGroupChat('X', ['id-rc']);

		expect(result).toEqual({
			chatId: 'gc-new',
			error: 'Chat created, but the opening message failed: moderator down',
		});
		expect(useGroupChatStore.getState().groupChatStates.get('gc-new')).toBe('idle');
	});
});

describe('sendRemoteGroupChatMessage', () => {
	it('sends when the chat is idle', async () => {
		expect(await sendRemoteGroupChatMessage('gc-new', 'next')).toBe(true);
		expect(mockGroupChat.sendToModerator).toHaveBeenCalledWith('gc-new', 'next');
	});

	it('refuses while the chat is busy', async () => {
		useGroupChatStore.setState({
			groupChatStates: new Map([['gc-new', 'agent-working']]),
		} as never);
		expect(await sendRemoteGroupChatMessage('gc-new', 'next')).toBe(false);
		expect(mockGroupChat.sendToModerator).not.toHaveBeenCalled();
	});

	it('refuses an unknown chat', async () => {
		mockGroupChat.load.mockResolvedValue(null);
		expect(await sendRemoteGroupChatMessage('gone', 'next')).toBe(false);
	});
});

describe('list and state', () => {
	it('lists chats with their live state', async () => {
		useGroupChatStore.setState({
			groupChatStates: new Map([['gc-new', 'moderator-thinking']]),
		} as never);
		const chats = await listRemoteGroupChats();
		expect(chats).toHaveLength(1);
		expect(chats[0]).toMatchObject({ id: 'gc-new', topic: 'Maestro Release', isActive: true });
	});

	it("reports each chat's unread dot", async () => {
		expect((await listRemoteGroupChats())[0].unread).toBe(false);
		useGroupChatStore.setState({ unreadGroupChatIds: new Set(['gc-new']) } as never);
		expect((await listRemoteGroupChats())[0].unread).toBe(true);
		expect((await getRemoteGroupChatState('gc-new'))?.unread).toBe(true);
	});

	it('includes the transcript in a single chat state, and null for a missing chat', async () => {
		mockGroupChat.getMessages.mockResolvedValue([
			{ timestamp: '2026-09-26T00:00:00Z', from: 'moderator', content: 'hi' },
		]);
		const state = await getRemoteGroupChatState('gc-new');
		expect(state?.messages.map((m) => m.content)).toEqual(['hi']);

		mockGroupChat.load.mockResolvedValue(null);
		expect(await getRemoteGroupChatState('gone')).toBeNull();
	});

	it('includes the chat queue in a single chat state', async () => {
		mockGroupChat.getQueue.mockResolvedValue({
			items: [{ id: 'q1', text: 'waiting', timestamp: 5 }],
			paused: true,
		});
		const state = await getRemoteGroupChatState('gc-new');
		expect(mockGroupChat.getQueue).toHaveBeenCalledWith('gc-new');
		expect(state?.queue).toEqual([{ id: 'q1', text: 'waiting', timestamp: 5 }]);
		expect(state?.queuePaused).toBe(true);
	});
});

describe('stopGroupChatWork', () => {
	it('ends Auto Run batches the chat started in participants, then stops its processes', async () => {
		const dispatchBatch = vi.spyOn(useBatchStore.getState(), 'dispatchBatch');
		await stopGroupChatWork('gc-new');

		expect(dispatchBatch).toHaveBeenCalledWith({
			type: 'COMPLETE_BATCH',
			sessionId: 'agent-with-batch',
		});
		expect(mockGroupChat.stopAll).toHaveBeenCalledWith('gc-new');
	});
});

describe('archiveGroupChat', () => {
	it("ends the chat's Auto Run batches, archives it in main, and updates the Left Bar list", async () => {
		useGroupChatStore.setState({ groupChats: [createdChat] } as never);
		const dispatchBatch = vi.spyOn(useBatchStore.getState(), 'dispatchBatch');

		await archiveGroupChat('gc-new', true);

		expect(dispatchBatch).toHaveBeenCalledWith({
			type: 'COMPLETE_BATCH',
			sessionId: 'agent-with-batch',
		});
		expect(mockGroupChat.archive).toHaveBeenCalledWith('gc-new', true);
		expect(useGroupChatStore.getState().groupChats[0]).toMatchObject({ archived: true });
	});

	it('restores a chat without touching any Auto Run batch', async () => {
		useGroupChatStore.setState({ groupChats: [{ ...createdChat, archived: true }] } as never);
		const dispatchBatch = vi.spyOn(useBatchStore.getState(), 'dispatchBatch');

		await archiveGroupChat('gc-new', false);

		expect(dispatchBatch).not.toHaveBeenCalled();
		expect(useGroupChatStore.getState().groupChats[0]).toMatchObject({ archived: false });
	});
});

describe('setRemoteGroupChatUnread', () => {
	it('sets and clears the unread dot on an existing chat', async () => {
		expect(await setRemoteGroupChatUnread('gc-new', true)).toBe(true);
		expect(useGroupChatStore.getState().unreadGroupChatIds.has('gc-new')).toBe(true);

		expect(await setRemoteGroupChatUnread('gc-new', false)).toBe(true);
		expect(useGroupChatStore.getState().unreadGroupChatIds.has('gc-new')).toBe(false);
	});

	it('refuses a chat that does not exist and leaves the store alone', async () => {
		mockGroupChat.load.mockResolvedValue(null);
		expect(await setRemoteGroupChatUnread('gone', true)).toBe(false);
		expect(useGroupChatStore.getState().unreadGroupChatIds.size).toBe(0);
	});
});
