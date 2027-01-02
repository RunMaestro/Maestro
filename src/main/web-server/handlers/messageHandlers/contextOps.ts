/**
 * Context Ops domain WebSocket message handlers.
 *
 * Handles: merge_context, transfer_context, summarize_context, continuity_preview, create_gist.
 */

import { invokeCallbackReply, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';
import {
	TAB_CONTEXT_OP_MESSAGES,
	parseTabContextOpMessage,
	type TabContextOp,
} from '../../../../shared/tabContextOps';

function handleTabContextOp(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage,
	op: TabContextOp
): void {
	const replyType = TAB_CONTEXT_OP_MESSAGES[op].resultType;
	const parsed = parseTabContextOpMessage(op, message as Record<string, unknown>);
	if (!parsed.ok) {
		ctx.send(client, {
			type: replyType,
			success: false,
			error: parsed.error,
			requestId: message.requestId,
			timestamp: Date.now(),
		});
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'tabContextOp',
		notConfigured: 'Context operations not configured',
		replyType,
		invoke: (cb) => cb(parsed.request),
		formatReply: (result) => ({ ...result, timestamp: Date.now() }),
		errorMode: 'typed',
		typedFailureExtra: { timestamp: Date.now() },
		errorPrefix: `Context ${op} failed`,
	});
}

export const handleMergeContext: MessageHandlerFn = (ctx, client, message) =>
	handleTabContextOp(ctx, client, message, 'merge');

export const handleTransferContext: MessageHandlerFn = (ctx, client, message) =>
	handleTabContextOp(ctx, client, message, 'transfer');

export const handleSummarizeContext: MessageHandlerFn = (ctx, client, message) =>
	handleTabContextOp(ctx, client, message, 'compact');

/**
 * Handle continuity_preview - the read-only digest of one tab. Its own message,
 * not a flag on summarize_context: a desktop that predates it must refuse the
 * message instead of ignoring a flag and starting a compaction.
 */
export const handleContinuityPreview: MessageHandlerFn = (ctx, client, message) =>
	handleTabContextOp(ctx, client, message, 'continuity');

export function handleCreateGist(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const fail = (error: string) =>
		ctx.send(client, {
			type: 'create_gist_result',
			success: false,
			error,
			requestId: message.requestId,
		});

	const sessionId = message.sessionId;
	if (typeof sessionId !== 'string' || !sessionId) {
		fail('Missing sessionId');
		return;
	}
	if (message.description !== undefined && typeof message.description !== 'string') {
		fail('description must be a string when provided');
		return;
	}
	if (message.isPublic !== undefined && typeof message.isPublic !== 'boolean') {
		fail('isPublic must be a boolean when provided');
		return;
	}
	const rawAgentSessionId = message.agentSessionId;
	let agentSessionId: string | undefined;
	if (rawAgentSessionId !== undefined) {
		if (typeof rawAgentSessionId !== 'string' || !rawAgentSessionId) {
			fail('agentSessionId must be a non-empty string when provided');
			return;
		}
		agentSessionId = rawAgentSessionId;
	}
	// Only a literal `true` publishes past the secret screen. Anything else,
	// including a string, is a refusal rather than a quiet opt-in.
	if (message.allowSecrets !== undefined && typeof message.allowSecrets !== 'boolean') {
		fail('allowSecrets must be a boolean when provided');
		return;
	}
	const description = message.description ?? '';
	const isPublic = message.isPublic ?? false;
	const allowSecrets = message.allowSecrets === true;

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'createGist',
		notConfigured: 'Gist creation not configured',
		replyType: 'create_gist_result',
		invoke: (cb) => cb(sessionId, description, isPublic, agentSessionId, allowSecrets),
		formatReply: (result) => ({ ...result }),
		errorMode: 'typed',
		errorPrefix: 'Failed to create gist',
	});
}

export const CONTEXT_OPS_HANDLERS: Record<string, MessageHandlerFn> = {
	merge_context: handleMergeContext,
	transfer_context: handleTransferContext,
	summarize_context: handleSummarizeContext,
	continuity_preview: handleContinuityPreview,
	create_gist: handleCreateGist,
};
