/**
 * File Tree domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: refresh_file_tree, get_file_tree.
 */

import path from 'path';
import fs from 'fs/promises';
import { logger } from '../../../utils/logger';
import { ConcurrencyLimiter } from '../../../utils/concurrency';
import { getSessionMetadata, LOG_CONTEXT, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

// Hoisted ignore set so recursive directory traversal does not allocate a new Set per folder.
const FILE_TREE_IGNORE = new Set([
	'node_modules',
	'.git',
	'.next',
	'.nuxt',
	'dist',
	'build',
	'.cache',
	'__pycache__',
	'.tox',
	'.mypy_cache',
	'.pytest_cache',
	'venv',
	'.venv',
	'target',
	'.idea',
	'.vscode',
	'.DS_Store',
	'Thumbs.db',
	'.turbo',
	'coverage',
	'.nyc_output',
	'.parcel-cache',
	'.svelte-kit',
]);

const MAX_FILE_TREE_CONCURRENCY = 8;
const MAX_FILE_TREE_ENTRIES = 5_000;

/**
 * Handle refresh_file_tree message - refresh the file tree for a session
 */
export function handleRefreshFileTree(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	logger.info(`[Web] Received refresh_file_tree message: session=${sessionId}`, LOG_CONTEXT);

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}

	if (!ctx.callbacks.refreshFileTree) {
		ctx.sendError(client, 'File tree refresh not configured');
		return;
	}

	ctx.callbacks
		.refreshFileTree(sessionId)
		.then((success) => {
			ctx.send(client, {
				type: 'refresh_file_tree_result',
				success,
				sessionId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to refresh file tree: ${error.message}`);
		});
}

/**
 * Handle get_file_tree message - read directory tree for file explorer
 * Uses Node.js fs directly (no IPC to renderer needed)
 */
export function handleGetFileTree(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const dirPath = message.path as string;
	const maxDepth = Math.min((message.maxDepth as number) || 3, 5);

	if (!dirPath) {
		ctx.sendError(client, 'Missing path for get_file_tree');
		return;
	}

	// Validate dirPath is within the session's working directory
	const sessionDetail = getSessionMetadata(ctx, sessionId);
	if (!sessionDetail?.cwd) {
		ctx.sendError(client, 'Cannot resolve session working directory');
		return;
	}
	const resolvedDir = path.resolve(dirPath);
	const resolvedCwd = path.resolve(sessionDetail.cwd);
	if (!resolvedDir.startsWith(resolvedCwd + path.sep) && resolvedDir !== resolvedCwd) {
		ctx.sendError(client, 'Requested path is outside the session working directory');
		return;
	}

	const limiter = new ConcurrencyLimiter(MAX_FILE_TREE_CONCURRENCY);
	const budget = { remaining: MAX_FILE_TREE_ENTRIES };
	buildFileTree(dirPath, maxDepth, 0, limiter, budget)
		.then((tree) => {
			ctx.send(client, {
				type: 'file_tree_data',
				sessionId,
				tree,
				path: dirPath,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.send(client, {
				type: 'file_tree_data',
				sessionId,
				tree: [],
				error: error.message,
				path: dirPath,
				requestId: message.requestId,
			});
		});
}

interface FileTreeNode {
	name: string;
	type: 'file' | 'folder';
	children?: FileTreeNode[];
	path: string;
}

/**
 * Recursively build a file tree from a directory path with bounded concurrency and entry cap.
 */
async function buildFileTree(
	dirPath: string,
	maxDepth: number,
	currentDepth = 0,
	limiter: ConcurrencyLimiter = new ConcurrencyLimiter(MAX_FILE_TREE_CONCURRENCY),
	budget: { remaining: number } = { remaining: MAX_FILE_TREE_ENTRIES }
): Promise<FileTreeNode[]> {
	if (budget.remaining <= 0) return [];
	try {
		const entries = await limiter.run(() => fs.readdir(dirPath, { withFileTypes: true }));
		// Sort: folders first, then alphabetically
		const sorted = entries
			.filter((e) => !FILE_TREE_IGNORE.has(e.name) && !e.name.startsWith('.'))
			.sort((a, b) => {
				if (a.isDirectory() && !b.isDirectory()) return -1;
				if (!a.isDirectory() && b.isDirectory()) return 1;
				return a.name.localeCompare(b.name);
			});

		const nodes: FileTreeNode[] = [];
		const pendingSubdirs: Array<{ node: FileTreeNode; fullPath: string }> = [];
		for (const entry of sorted) {
			if (budget.remaining <= 0) break;
			budget.remaining -= 1;
			const fullPath = path.join(dirPath, entry.name);
			if (entry.isDirectory()) {
				const node: FileTreeNode = {
					name: entry.name,
					type: 'folder',
					children: undefined,
					path: fullPath,
				};
				nodes.push(node);
				if (currentDepth < maxDepth) {
					pendingSubdirs.push({ node, fullPath });
				}
			} else {
				nodes.push({
					name: entry.name,
					type: 'file',
					path: fullPath,
				});
			}
		}

		if (pendingSubdirs.length > 0 && budget.remaining > 0) {
			await Promise.all(
				pendingSubdirs.map(async ({ node, fullPath }) => {
					node.children = await buildFileTree(
						fullPath,
						maxDepth,
						currentDepth + 1,
						limiter,
						budget
					);
				})
			);
		}

		return nodes;
	} catch {
		// Permission denied or other errors - return empty
		return [];
	}
}

export const FILE_TREE_HANDLERS: Record<string, MessageHandlerFn> = {
	refresh_file_tree: handleRefreshFileTree,
	get_file_tree: handleGetFileTree,
};
