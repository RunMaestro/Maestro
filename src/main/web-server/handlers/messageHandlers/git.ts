/**
 * Git domain WebSocket message handlers.
 *
 * Handles: get_git_status, get_git_diff, get_git_branches, list_worktrees.
 */

import { invokeCallbackReply, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export function handleGetGitStatus(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getGitStatus',
		notConfigured: 'Git status not configured',
		replyType: 'git_status',
		invoke: (cb) => cb(sessionId),
		formatReply: (status) => ({ sessionId, status }),
		errorPrefix: 'Failed to get git status',
	});
}

export function handleGetGitDiff(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const filePath = message.filePath as string | undefined;
	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getGitDiff',
		notConfigured: 'Git diff not configured',
		replyType: 'git_diff',
		invoke: (cb) => cb(sessionId, filePath),
		formatReply: (diff) => ({ sessionId, diff }),
		errorPrefix: 'Failed to get git diff',
	});
}

export function handleGetGitBranches(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getGitBranchesForSession',
		notConfigured: 'Git branches not configured',
		replyType: 'git_branches',
		invoke: (cb) => cb(sessionId),
		formatReply: (result) => ({
			sessionId,
			branches: result.branches,
			currentBranch: result.currentBranch,
		}),
		errorMode: 'report',
		handlerName: 'get_git_branches',
		errorExtra: { sessionId, requestId: message.requestId },
		errorPrefix: 'Failed to get git branches',
	});
}

export function handleListWorktrees(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'listWorktreesForSession',
		notConfigured: 'List worktrees not configured',
		replyType: 'worktrees_list',
		invoke: (cb) => cb(sessionId),
		formatReply: (result) => ({ sessionId, worktrees: result.worktrees }),
		errorMode: 'report',
		handlerName: 'list_worktrees',
		errorExtra: { sessionId, requestId: message.requestId },
		errorPrefix: 'Failed to list worktrees',
	});
}

export const GIT_HANDLERS: Record<string, MessageHandlerFn> = {
	get_git_status: handleGetGitStatus,
	get_git_diff: handleGetGitDiff,
	get_git_branches: handleGetGitBranches,
	list_worktrees: handleListWorktrees,
};
