/**
 * Group Chat domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: get_group_chats,
 * start_group_chat, get_group_chat_state, send_group_chat_message,
 * steer_group_chat, stop_group_chat, archive_group_chat, set_group_chat_unread,
 * add_group_chat_participant, group_chat_workflow.
 */

import { isGroupChatWorkflowAction } from '../../../../shared/group-chat-workflow-types';
import type { StartGroupChatOptions } from '../../types';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

/**
 * Handle get_group_chats message - return list of all group chats
 */
export function handleGetGroupChats(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	if (!ctx.callbacks.getGroupChats) {
		ctx.sendError(client, 'Group chats not configured');
		return;
	}

	ctx.callbacks
		.getGroupChats()
		.then((chats) => {
			ctx.send(client, {
				type: 'group_chats_list',
				chats,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to get group chats: ${error.message}`, {
				requestId: message.requestId,
			});
		});
}

/**
 * Handle start_group_chat message - start a new group chat.
 *
 * Validation errors carry the requestId so a CLI caller gets the reason
 * instead of waiting out its command timeout.
 */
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

	if (!ctx.callbacks.startGroupChat) {
		ctx.sendError(client, 'Group chat not configured', reply);
		return;
	}

	ctx.callbacks
		.startGroupChat(topic, participantIds, options)
		.then((result) => {
			ctx.send(client, {
				type: 'start_group_chat_result',
				success: !!result?.chatId && !result.error,
				chatId: result?.chatId,
				error: result ? result.error : 'The desktop app did not answer',
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to start group chat: ${error.message}`, reply);
		});
}

/**
 * Handle get_group_chat_state message - get state of a specific group chat
 */
export function handleGetGroupChatState(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;

	if (!chatId) {
		ctx.sendError(client, 'Missing chatId', { requestId: message.requestId });
		return;
	}

	if (!ctx.callbacks.getGroupChatState) {
		ctx.sendError(client, 'Group chat not configured', { requestId: message.requestId });
		return;
	}

	ctx.callbacks
		.getGroupChatState(chatId)
		.then((state) => {
			ctx.send(client, {
				type: 'group_chat_state',
				chatId,
				state,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to get group chat state: ${error.message}`, {
				requestId: message.requestId,
			});
		});
}

/**
 * Handle send_group_chat_message message - send a message to a group chat
 */
export function handleSendGroupChatMessage(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;
	const chatMessage = message.message as string;

	if (!chatId) {
		ctx.sendError(client, 'Missing chatId', { requestId: message.requestId });
		return;
	}

	if (!chatMessage || typeof chatMessage !== 'string') {
		ctx.sendError(client, 'Missing or invalid message', { requestId: message.requestId });
		return;
	}

	if (!ctx.callbacks.sendGroupChatMessage) {
		ctx.sendError(client, 'Group chat not configured', { requestId: message.requestId });
		return;
	}

	ctx.callbacks
		.sendGroupChatMessage(chatId, chatMessage)
		.then((success) => {
			ctx.send(client, {
				type: 'send_group_chat_message_result',
				success,
				chatId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to send group chat message: ${error.message}`, {
				requestId: message.requestId,
			});
		});
}

/**
 * Handle steer_group_chat - type a message into the round running in a chat.
 *
 * Takes a queued message (`itemId`) or new text (`message`), never both. The
 * result is always sent back, refusals included: a refusal is an answer the
 * caller reports, not a transport failure.
 */
export function handleSteerGroupChat(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const reply = { requestId: message.requestId };
	const chatId = message.chatId;
	const itemId = message.itemId;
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
	// A queued item keeps the read-only setting it was queued with. Accepting the
	// flag here and ignoring it would read as a constraint that was never applied.
	if (hasItem && message.readOnly === true) {
		ctx.sendError(client, 'readOnly applies to new text; a queued item keeps its own', reply);
		return;
	}
	if (!ctx.callbacks.steerGroupChat) {
		ctx.sendError(client, 'Group chat steering not configured', reply);
		return;
	}

	ctx.callbacks
		.steerGroupChat(chatId, {
			...(hasItem ? { itemId: itemId as string } : { message: text as string }),
			...(message.readOnly === true && { readOnly: true }),
		})
		.then((result) => {
			ctx.send(client, {
				type: 'steer_group_chat_result',
				success: result.outcome === 'delivered' || result.outcome === 'settled',
				chatId,
				result,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to steer group chat: ${error.message}`, reply);
		});
}

/**
 * Handle edit_group_chat_queued_item - change the text of one queued message,
 * the same edit the pencil on a queued card makes. The outcome is always sent
 * back: a refusal (in flight, gone, empty) is an answer, not a failure.
 */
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
	if (!ctx.callbacks.editGroupChatQueuedItem) {
		ctx.sendError(client, 'Group chat queue editing not configured', reply);
		return;
	}
	ctx.callbacks
		.editGroupChatQueuedItem(chatId, itemId, text)
		.then(({ outcome }) => {
			ctx.send(client, {
				type: 'edit_group_chat_queued_item_result',
				success: outcome === 'saved',
				chatId,
				itemId,
				outcome,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to edit the queued message: ${error.message}`, reply);
		});
}

/**
 * Handle group_chat_workflow message - read, approve, or cancel a chat's staged
 * workflow run. Answered by MAIN, the same function the Stage Strip calls. A
 * refusal (no plan waiting, nothing to cancel) is an answer, not an error.
 */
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
		ctx.sendError(client, 'action must be show, approve, or cancel', reply);
		return;
	}
	if (!ctx.callbacks.groupChatWorkflow) {
		ctx.sendError(client, 'Group chat workflows not configured', reply);
		return;
	}
	ctx.callbacks
		.groupChatWorkflow(chatId, action)
		.then((result) => {
			ctx.send(client, {
				type: 'group_chat_workflow_result',
				success: result.ok,
				chatId,
				action,
				run: result.run,
				...(result.ok ? {} : { error: result.error }),
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to run the workflow action: ${error.message}`, reply);
		});
}

/**
 * Handle stop_group_chat message - stop an active group chat
 */
export function handleStopGroupChat(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;

	if (!chatId) {
		ctx.sendError(client, 'Missing chatId', { requestId: message.requestId });
		return;
	}

	if (!ctx.callbacks.stopGroupChat) {
		ctx.sendError(client, 'Group chat not configured', { requestId: message.requestId });
		return;
	}

	ctx.callbacks
		.stopGroupChat(chatId)
		.then((success) => {
			ctx.send(client, {
				type: 'stop_group_chat_result',
				success,
				chatId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to stop group chat: ${error.message}`, {
				requestId: message.requestId,
			});
		});
}

/**
 * Handle archive_group_chat message - archive (or with archived: false,
 * restore) a group chat. Archiving also stops its moderator and participants.
 */
export function handleArchiveGroupChat(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;

	if (!chatId) {
		ctx.sendError(client, 'Missing chatId', { requestId: message.requestId });
		return;
	}

	if (!ctx.callbacks.archiveGroupChat) {
		ctx.sendError(client, 'Group chat not configured', { requestId: message.requestId });
		return;
	}

	// Opt-in to restoring: only a literal false unarchives.
	const archived = message.archived !== false;

	ctx.callbacks
		.archiveGroupChat(chatId, archived)
		.then((success) => {
			ctx.send(client, {
				type: 'archive_group_chat_result',
				success,
				chatId,
				archived,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to archive group chat: ${error.message}`, {
				requestId: message.requestId,
			});
		});
}

/**
 * Handle set_group_chat_unread message - set (or with unread: false, clear) the
 * Left Bar's unread dot on a group chat. The flag is renderer state, so the
 * callback relays to the renderer and reports whether the chat existed.
 */
export function handleSetGroupChatUnread(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const chatId = message.chatId as string;

	if (!chatId) {
		ctx.sendError(client, 'Missing chatId', { requestId: message.requestId });
		return;
	}

	if (!ctx.callbacks.setGroupChatUnread) {
		ctx.sendError(client, 'Group chat not configured', { requestId: message.requestId });
		return;
	}

	// Opt-in to clearing: only a literal false marks the chat read.
	const unread = message.unread !== false;

	ctx.callbacks
		.setGroupChatUnread(chatId, unread)
		.then((success) => {
			ctx.send(client, {
				type: 'set_group_chat_unread_result',
				success,
				chatId,
				unread,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to update group chat unread state: ${error.message}`, {
				requestId: message.requestId,
			});
		});
}

/**
 * Handle add_group_chat_participant message - add the agent with this exact
 * GUID to a group chat, no @mention needed. Answered in main (the router owns
 * participants), not by the renderer.
 */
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
	if (!ctx.callbacks.addGroupChatParticipant) {
		ctx.sendError(client, 'Group chat not configured', reply);
		return;
	}

	ctx.callbacks
		.addGroupChatParticipant(chatId, agentId)
		.then((result) => {
			ctx.send(client, {
				type: 'add_group_chat_participant_result',
				...result,
				chatId,
				agentId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to add participant: ${error.message}`, reply);
		});
}
