import type { WebServer } from '../WebServer';
import type { GroupChatState, StartGroupChatResult } from '../types';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import {
	editQueuedItem,
	steerNewMessage,
	steerQueuedItem,
} from '../../group-chat/group-chat-queue';
import { runDesktopGroupChatWorkflowAction } from '../../group-chat/group-chat-workflow';
import { createRendererBridge } from './remoteRequest';

export function registerGroupChatCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	server.setGetGroupChatsCallback(() =>
		bridge.request<GroupChatState[]>('getGroupChats', 'remote:getGroupChats', {
			fallback: [],
			parse: (r) => (r || []) as GroupChatState[],
		})
	);

	// Longer timeout than other group chat calls: the renderer creates the chat,
	// spawns its moderator, auto-adds every @mentioned participant, and hands
	// the opening message over before it answers.
	server.setStartGroupChatCallback((topic, participantIds, options) =>
		bridge.request<StartGroupChatResult | null>('startGroupChat', 'remote:startGroupChat', {
			fallback: null,
			parse: (r) => (r || null) as StartGroupChatResult | null,
			timeoutMs: 60000,
			send: (win, responseChannel) =>
				win.webContents.send(
					'remote:startGroupChat',
					topic,
					participantIds,
					responseChannel,
					options
				),
		})
	);

	server.setGetGroupChatStateCallback((chatId: string) =>
		bridge.request<GroupChatState | null>('getGroupChatState', 'remote:getGroupChatState', {
			args: [chatId],
			fallback: null,
			parse: (r) => (r || null) as GroupChatState | null,
			timeoutLogDetail: `for chat ${chatId}`,
		})
	);

	server.setStopGroupChatCallback((chatId: string) =>
		bridge.request<boolean>('stopGroupChat', 'remote:stopGroupChat', {
			args: [chatId],
			fallback: false,
			parse: (r) => (r ?? false) as boolean,
			timeoutLogDetail: `for chat ${chatId}`,
		})
	);

	// Archive or restore a group chat so the renderer's Left Bar list changes
	// with the file on disk.
	server.setArchiveGroupChatCallback((chatId: string, archived: boolean) =>
		bridge.request<boolean>('archiveGroupChat', 'remote:archiveGroupChat', {
			args: [chatId, archived],
			fallback: false,
			parse: (r) => (r ?? false) as boolean,
			timeoutLogDetail: `for chat ${chatId}`,
		})
	);

	// Set or clear a chat's unread dot. The flag lives only in the renderer's
	// group chat store (per-boot, like tab unread), so main just relays.
	server.setSetGroupChatUnreadCallback((chatId: string, unread: boolean) =>
		bridge.request<boolean>('setGroupChatUnread', 'remote:setGroupChatUnread', {
			args: [chatId, unread],
			fallback: false,
			parse: (raw) => raw === true,
		})
	);

	server.setSendGroupChatMessageCallback((chatId: string, message: string) =>
		bridge.request<boolean>('sendGroupChatMessage', 'remote:sendGroupChatMessage', {
			args: [chatId, message],
			fallback: false,
			parse: (r) => (r ?? false) as boolean,
			timeoutLogDetail: `for chat ${chatId}`,
		})
	);

	// Steer into a running round. Answered by MAIN directly, unlike the relays
	// above: the queue and the running turns both live here, so the CLI reaches
	// the same function the Steer button does.
	server.setSteerGroupChatCallback(async (chatId, request) =>
		request.itemId
			? steerQueuedItem(chatId, request.itemId)
			: steerNewMessage(chatId, request.message ?? '', request.readOnly)
	);

	// Edit a queued message's text. Answered by MAIN directly, like steering: the
	// queue lives here, so the CLI reaches the function the pencil on a card does.
	server.setEditGroupChatQueuedItemCallback(async (chatId, itemId, text) => {
		const { outcome } = await editQueuedItem(chatId, itemId, { text });
		return { outcome };
	});

	// A chat's staged workflow run. Answered by MAIN directly, as steering is: the
	// engine holds the run, so the CLI reaches the function the Stage Strip calls.
	server.setGroupChatWorkflowCallback(runDesktopGroupChatWorkflowAction);
}
