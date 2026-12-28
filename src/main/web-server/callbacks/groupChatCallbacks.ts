import type { WebServer } from '../WebServer';
import type { GroupChatState, StartGroupChatResult } from '../types';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import {
	editQueuedItem,
	steerNewMessage,
	steerQueuedItem,
} from '../../group-chat/group-chat-queue';
import { runDesktopGroupChatWorkflowAction } from '../../group-chat/group-chat-workflow';
import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';

export function registerGroupChatCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	server.registerCallbacks({
		...createBridgeCallbacks(bridge, {
			getGroupChats: {
				fallback: [],
				parse: (r) => (r || []) as GroupChatState[],
			},
			getGroupChatState: {
				fallback: null,
				parse: (r) => (r || null) as GroupChatState | null,
				timeoutLogDetail: (chatId) => `for chat ${chatId}`,
			},
			stopGroupChat: {
				fallback: false,
				parse: (r) => (r ?? false) as boolean,
				timeoutLogDetail: (chatId) => `for chat ${chatId}`,
			},
			archiveGroupChat: {
				fallback: false,
				parse: (r) => (r ?? false) as boolean,
				timeoutLogDetail: (chatId) => `for chat ${chatId}`,
			},
			setGroupChatUnread: {
				fallback: false,
				parse: (raw) => raw === true,
			},
			sendGroupChatMessage: {
				fallback: false,
				parse: (r) => (r ?? false) as boolean,
				timeoutLogDetail: (chatId) => `for chat ${chatId}`,
			},
		}),

		// Longer timeout than other group chat calls: the renderer creates the chat,
		// spawns its moderator, auto-adds every @mentioned participant, and hands
		// the opening message over before it answers.
		startGroupChat: (topic, participantIds, options) =>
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
			}),

		// Main-process queue/workflow actions (no renderer round-trip):
		steerGroupChat: async (chatId, request) =>
			request.itemId
				? steerQueuedItem(chatId, request.itemId)
				: steerNewMessage(chatId, request.message ?? '', request.readOnly),

		editGroupChatQueuedItem: async (chatId, itemId, text) => {
			const { outcome } = await editQueuedItem(chatId, itemId, { text });
			return { outcome };
		},

		groupChatWorkflow: runDesktopGroupChatWorkflowAction,
	});
}
