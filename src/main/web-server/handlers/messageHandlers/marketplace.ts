/**
 * Marketplace domain WebSocket message handlers.
 *
 * Handles: marketplace_get_manifest, marketplace_get_document,
 * marketplace_get_readme, marketplace_import_playbook.
 */

import { invokeCallbackReply, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

/**
 * Reject a `playbookPath` that points at the local filesystem (absolute
 * path or `~`-prefixed) or contains traversal segments / backslashes.
 */
function isUntrustedLocalPath(playbookPath: string): boolean {
	if (
		playbookPath.startsWith('/') ||
		playbookPath.startsWith('\\') ||
		playbookPath.startsWith('~/') ||
		playbookPath.startsWith('~\\') ||
		/^[a-zA-Z]:[\\/]/.test(playbookPath) ||
		playbookPath.includes('\\')
	) {
		return true;
	}
	return playbookPath.split('/').some((segment) => segment === '.' || segment === '..');
}

function sendMarketplaceFailure(
	ctx: MessageHandlerContext,
	client: WebClient,
	type: string,
	error: string,
	message: WebClientMessage,
	extra?: Record<string, unknown>
): void {
	ctx.send(client, { type, success: false, error, requestId: message.requestId, ...extra });
}

export function handleMarketplaceGetManifest(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const refresh = message.refresh === true;
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getMarketplaceManifest',
		notConfigured: 'Marketplace not configured',
		replyType: 'marketplace_get_manifest_result',
		invoke: (cb) => cb({ refresh }),
		formatReply: (result) =>
			result
				? {
						success: true,
						manifest: result.manifest,
						fromCache: result.fromCache,
						cacheAge: result.cacheAge,
					}
				: { success: false, error: 'No manifest available' },
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'marketplace_get_manifest',
		errorPrefix: 'Failed to load marketplace',
	});
}

export function handleMarketplaceGetDocument(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const replyType = 'marketplace_get_document_result';
	const playbookPath = message.playbookPath;
	const filename = message.filename;

	if (typeof playbookPath !== 'string' || playbookPath.trim() === '') {
		sendMarketplaceFailure(ctx, client, replyType, 'Missing or invalid playbookPath', message);
		return;
	}
	if (isUntrustedLocalPath(playbookPath)) {
		sendMarketplaceFailure(
			ctx,
			client,
			replyType,
			'Local filesystem paths are not allowed from web clients',
			message
		);
		return;
	}
	if (typeof filename !== 'string' || filename.trim() === '') {
		sendMarketplaceFailure(ctx, client, replyType, 'Missing or invalid filename', message);
		return;
	}
	if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
		sendMarketplaceFailure(ctx, client, replyType, 'Invalid filename', message);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getMarketplaceDocument',
		notConfigured: 'Marketplace not configured',
		replyType,
		invoke: (cb) => cb(playbookPath, filename),
		formatReply: (result) =>
			result
				? { success: true, content: result.content }
				: { success: false, error: 'Marketplace not configured' },
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'marketplace_get_document',
		errorExtra: { playbookPath, filename },
		errorPrefix: 'Failed to fetch document',
	});
}

export function handleMarketplaceGetReadme(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const replyType = 'marketplace_get_readme_result';
	const playbookPath = message.playbookPath;
	if (typeof playbookPath !== 'string' || playbookPath.trim() === '') {
		sendMarketplaceFailure(ctx, client, replyType, 'Missing or invalid playbookPath', message);
		return;
	}
	if (isUntrustedLocalPath(playbookPath)) {
		sendMarketplaceFailure(
			ctx,
			client,
			replyType,
			'Local filesystem paths are not allowed from web clients',
			message
		);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getMarketplaceReadme',
		notConfigured: 'Marketplace not configured',
		replyType,
		invoke: (cb) => cb(playbookPath),
		formatReply: (result) =>
			result
				? { success: true, content: result.content }
				: { success: false, error: 'Marketplace not configured' },
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'marketplace_get_readme',
		errorExtra: { playbookPath },
		errorPrefix: 'Failed to fetch README',
	});
}

export function handleMarketplaceImportPlaybook(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const replyType = 'marketplace_import_playbook_result';
	const sessionId = message.sessionId;
	const playbookId = message.playbookId;
	const targetFolderName = message.targetFolderName;

	if (typeof sessionId !== 'string' || sessionId.trim() === '') {
		sendMarketplaceFailure(ctx, client, replyType, 'Missing sessionId', message);
		return;
	}
	if (typeof playbookId !== 'string' || playbookId.trim() === '') {
		sendMarketplaceFailure(ctx, client, replyType, 'Missing playbookId', message, { sessionId });
		return;
	}
	if (typeof targetFolderName !== 'string' || targetFolderName.trim() === '') {
		sendMarketplaceFailure(ctx, client, replyType, 'Missing targetFolderName', message, {
			sessionId,
		});
		return;
	}
	const trimmedFolder = targetFolderName.trim();
	if (
		trimmedFolder.includes('..') ||
		trimmedFolder.includes('/') ||
		trimmedFolder.includes('\\') ||
		trimmedFolder.startsWith('~') ||
		/^[a-zA-Z]:[\\/]/.test(trimmedFolder)
	) {
		sendMarketplaceFailure(
			ctx,
			client,
			replyType,
			'targetFolderName must be a single folder name without separators',
			message,
			{ sessionId }
		);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'importMarketplacePlaybook',
		notConfigured: 'Marketplace import not configured',
		replyType,
		invoke: (cb) => cb(sessionId, playbookId, trimmedFolder),
		formatReply: (result) => ({
			success: result.success,
			error: result.error,
			playbook: result.playbook,
			importedDocs: result.importedDocs,
			importedAssets: result.importedAssets,
			sessionId,
		}),
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'marketplace_import_playbook',
		errorExtra: { sessionId, playbookId, targetFolderName: trimmedFolder },
		typedFailureExtra: { sessionId, playbookId, targetFolderName: trimmedFolder },
		errorPrefix: 'Import failed',
	});
}

export const MARKETPLACE_HANDLERS: Record<string, MessageHandlerFn> = {
	marketplace_get_manifest: handleMarketplaceGetManifest,
	marketplace_get_document: handleMarketplaceGetDocument,
	marketplace_get_readme: handleMarketplaceGetReadme,
	marketplace_import_playbook: handleMarketplaceImportPlaybook,
};
