/**
 * Group Chat domain WebSocket message handlers.
 *
 * Handles: get_group_chats, start_group_chat, get_group_chat_state,
 * send_group_chat_message, steer_group_chat, edit_group_chat_queued_item,
 * stop_group_chat, archive_group_chat, set_group_chat_unread,
 * add_group_chat_participant, group_chat_workflow.
 */

import {
	GROUP_CHAT_WORKFLOW_ACTION_ERROR,
	isGroupChatWorkflowAction,
} from '../../../../shared/group-chat-workflow-types';
import type { StartGroupChatOptions } from '../../types';
import { invokeCallbackReply, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export function handleGetGroupChats(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getGroupChats',
		notConfigured: 'Group chats not configured',
		replyType: 'group_chats_list',
		invoke: (cb) => cb(),
		formatReply: (chats) => ({ chats }),
		errorPrefix: 'Failed to get group chats',
		errorExtra: { requestId: message.requestId },
	});
}

export function handleStartGroupChat(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const topic = message.topic as string;
	const participantIds = message.participantIds as string[];
	const reply = { requestId: message.requestId };

	if (!topic || typeof topic !== 'string') {
		ctx.sendError(client, 'Missing or invalid topic', reply);
		return;
	}
	if (
		!Array.isArray(participantIds) ||
		participantIds.length === 0 ||
		participantIds.some((id) => typeof id !== 'string' || !id)
	) {
		ctx.sendError(client, 'At least 1 participant is required', reply);
		return;
	}

	const options: StartGroupChatOptions = {};
	if (typeof message.moderatorAgentId === 'string' && message.moderatorAgentId) {
		options.moderatorAgentId = message.moderatorAgentId;
	}
	if (typeof message.moderatorSshRemoteId === 'string' && message.moderatorSshRemoteId) {
		options.moderatorSshRemoteId = message.moderatorSshRemoteId;
	}
	if (typeof message.message === 'string' && message.message.trim()) {
		options.message = message.message;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'startGroupChat',
		notConfigured: 'Group chat not configured',
		replyType: 'start_group_chat_result',
		invoke: (cb) => cb(topic, participantIds, options),
		formatReply: (result) => ({
			success: !!result?.chatId && !result.error,
			chatId: result?.chatId,
			error: result ? result.error : 'The desktop app did not answer',
		}),
		errorPrefix: 'Failed to start group chat',
		errorExtra: reply,
	});
}

export function handleGetGroupChatState(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;
	const reply = { requestId: message.requestId };
	if (!chatId) {
		ctx.sendError(client, 'Missing chatId', reply);
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getGroupChatState',
		notConfigured: 'Group chat not configured',
		replyType: 'group_chat_state',
		invoke: (cb) => cb(chatId),
		formatReply: (state) => ({ chatId, state }),
		errorPrefix: 'Failed to get group chat state',
		errorExtra: reply,
	});
}

export function handleSendGroupChatMessage(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;
	const chatMessage = message.message as string;
	const reply = { requestId: message.requestId };

	if (!chatId) {
		ctx.sendError(client, 'Missing chatId', reply);
		return;
	}
	if (!chatMessage || typeof chatMessage !== 'string') {
		ctx.sendError(client, 'Missing or invalid message', reply);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'sendGroupChatMessage',
		notConfigured: 'Group chat not configured',
		replyType: 'send_group_chat_message_result',
		invoke: (cb) => cb(chatId, chatMessage),
		formatReply: (success) => ({ success, chatId }),
		errorPrefix: 'Failed to send group chat message',
		errorExtra: reply,
	});
}

export function handleSteerGroupChat(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const reply = { requestId: message.requestId };
	const { chatId, itemId } = message;
	const text = message.message;

	if (!chatId || typeof chatId !== 'string') {
		ctx.sendError(client, 'Missing chatId', reply);
		return;
	}
	const hasItem = typeof itemId === 'string' && itemId.length > 0;
	const hasText = typeof text === 'string' && text.trim().length > 0;
	if (hasItem === hasText) {
		ctx.sendError(client, 'Pass a queued item id or a message, not both', reply);
		return;
	}
	if (hasItem && message.readOnly === true) {
		ctx.sendError(client, 'readOnly applies to new text; a queued item keeps its own', reply);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'steerGroupChat',
		notConfigured: 'Group chat steering not configured',
		replyType: 'steer_group_chat_result',
		invoke: (cb) =>
			cb(chatId, {
				...(hasItem ? { itemId: itemId as string } : { message: text as string }),
				...(message.readOnly === true && { readOnly: true }),
			}),
		formatReply: (result) => ({
			success: result.outcome === 'delivered' || result.outcome === 'settled',
			chatId,
			result,
		}),
		errorPrefix: 'Failed to steer group chat',
		errorExtra: reply,
	});
}

export function handleEditGroupChatQueuedItem(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const reply = { requestId: message.requestId };
	const { chatId, itemId } = message;
	const text = message.message;
	if (!chatId || typeof chatId !== 'string') {
		ctx.sendError(client, 'Missing chatId', reply);
		return;
	}
	if (!itemId || typeof itemId !== 'string') {
		ctx.sendError(client, 'Missing itemId', reply);
		return;
	}
	if (typeof text !== 'string') {
		ctx.sendError(client, 'Missing message', reply);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'editGroupChatQueuedItem',
		notConfigured: 'Group chat queue editing not configured',
		replyType: 'edit_group_chat_queued_item_result',
		invoke: (cb) => cb(chatId, itemId, text),
		formatReply: ({ outcome }) => ({ success: outcome === 'saved', chatId, itemId, outcome }),
		errorPrefix: 'Failed to edit the queued message',
		errorExtra: reply,
	});
}

export function handleGroupChatWorkflow(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId;
	const action = message.action ?? 'show';
	const reply = { requestId: message.requestId };
	if (!chatId || typeof chatId !== 'string') {
		ctx.sendError(client, 'Missing chatId', reply);
		return;
	}
	if (!isGroupChatWorkflowAction(action)) {
		ctx.sendError(client, GROUP_CHAT_WORKFLOW_ACTION_ERROR, reply);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'groupChatWorkflow',
		notConfigured: 'Group chat workflows not configured',
		replyType: 'group_chat_workflow_result',
		invoke: (cb) => cb(chatId, action, message.edit),
		formatReply: (result) => ({
			success: result.ok,
			chatId,
			action,
			run: result.run,
			...(result.ok ? {} : { error: result.error }),
		}),
		errorPrefix: 'Failed to run the workflow action',
		errorExtra: reply,
	});
}

export function handleStopGroupChat(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;
	const reply = { requestId: message.requestId };
	if (!chatId) {
		ctx.sendError(client, 'Missing chatId', reply);
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'stopGroupChat',
		notConfigured: 'Group chat not configured',
		replyType: 'stop_group_chat_result',
		invoke: (cb) => cb(chatId),
		formatReply: (success) => ({ success, chatId }),
		errorPrefix: 'Failed to stop group chat',
		errorExtra: reply,
	});
}

export function handleArchiveGroupChat(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;
	const reply = { requestId: message.requestId };
	if (!chatId) {
		ctx.sendError(client, 'Missing chatId', reply);
		return;
	}
	const archived = message.archived !== false;
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'archiveGroupChat',
		notConfigured: 'Group chat not configured',
		replyType: 'archive_group_chat_result',
		invoke: (cb) => cb(chatId, archived),
		formatReply: (success) => ({ success, chatId, archived }),
		errorPrefix: 'Failed to archive group chat',
		errorExtra: reply,
	});
}

export function handleSetGroupChatUnread(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;
	const reply = { requestId: message.requestId };
	if (!chatId) {
		ctx.sendError(client, 'Missing chatId', reply);
		return;
	}
	const unread = message.unread !== false;
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'setGroupChatUnread',
		notConfigured: 'Group chat not configured',
		replyType: 'set_group_chat_unread_result',
		invoke: (cb) => cb(chatId, unread),
		formatReply: (success) => ({ success, chatId, unread }),
		errorPrefix: 'Failed to update group chat unread state',
		errorExtra: reply,
	});
}

export function handleAddGroupChatParticipant(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;
	const agentId = message.agentId as string;
	const reply = { requestId: message.requestId };

	if (!chatId || typeof chatId !== 'string') {
		ctx.sendError(client, 'Missing chatId', reply);
		return;
	}
	if (!agentId || typeof agentId !== 'string') {
		ctx.sendError(client, 'Missing agentId', reply);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'addGroupChatParticipant',
		notConfigured: 'Group chat not configured',
		replyType: 'add_group_chat_participant_result',
		invoke: (cb) => cb(chatId, agentId),
		formatReply: (result) => ({ ...result, chatId, agentId }),
		errorPrefix: 'Failed to add participant',
		errorExtra: reply,
	});
}

export const GROUP_CHAT_HANDLERS: Record<string, MessageHandlerFn> = {
	get_group_chats: handleGetGroupChats,
	start_group_chat: handleStartGroupChat,
	get_group_chat_state: handleGetGroupChatState,
	send_group_chat_message: handleSendGroupChatMessage,
	steer_group_chat: handleSteerGroupChat,
	edit_group_chat_queued_item: handleEditGroupChatQueuedItem,
	stop_group_chat: handleStopGroupChat,
	group_chat_workflow: handleGroupChatWorkflow,
	archive_group_chat: handleArchiveGroupChat,
	set_group_chat_unread: handleSetGroupChatUnread,
	add_group_chat_participant: handleAddGroupChatParticipant,
};
