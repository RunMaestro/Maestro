import { ipcRenderer } from 'electron';
import { subscribeIpc } from '../ipc-helpers';

export function createGroupChatRemoteApi() {
	return {
		/** Subscribe to remote get group chats from web interface */
		onRemoteGetGroupChats: (callback: (responseChannel: string) => void): (() => void) =>
			subscribeIpc('remote:getGroupChats', callback),

		/** Send response for remote get group chats */
		sendRemoteGetGroupChatsResponse: (responseChannel: string, result: any): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote start group chat from web interface */
		onRemoteStartGroupChat: (
			callback: (
				topic: string,
				participantIds: string[],
				responseChannel: string,
				options?: { moderatorAgentId?: string; moderatorSshRemoteId?: string; message?: string }
			) => void
		): (() => void) => subscribeIpc('remote:startGroupChat', callback),

		/** Send response for remote start group chat */
		sendRemoteStartGroupChatResponse: (
			responseChannel: string,
			result: { chatId?: string; error?: string } | null
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote get group chat state from web interface */
		onRemoteGetGroupChatState: (
			callback: (chatId: string, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:getGroupChatState', callback),

		/** Send response for remote get group chat state */
		sendRemoteGetGroupChatStateResponse: (responseChannel: string, result: any): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote stop group chat from web interface */
		onRemoteStopGroupChat: (
			callback: (chatId: string, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:stopGroupChat', callback),

		/** Send response for remote stop group chat */
		sendRemoteStopGroupChatResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		/** Subscribe to remote archive/unarchive group chat (maestro-cli group-chat archive) */
		onRemoteArchiveGroupChat: (
			callback: (chatId: string, archived: boolean, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:archiveGroupChat', callback),

		/** Send response for remote archive group chat */
		sendRemoteArchiveGroupChatResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		/** Subscribe to remote set/clear of a group chat's unread dot (maestro-cli group-chat unread|read). */
		onRemoteSetGroupChatUnread: (
			callback: (chatId: string, unread: boolean, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:setGroupChatUnread', callback),

		/** Send response for remote set group chat unread (false when the chat does not exist) */
		sendRemoteSetGroupChatUnreadResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		/** Subscribe to remote send group chat message from web interface */
		onRemoteSendGroupChatMessage: (
			callback: (chatId: string, message: string, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:sendGroupChatMessage', callback),

		/** Send response for remote send group chat message */
		sendRemoteSendGroupChatMessageResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},
	};
}
