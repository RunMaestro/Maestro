/**
 * IPC handlers for core prompts
 *
 * Provides full CRUD for the Maestro Prompts UI tab.
 * Changes are saved to customizations file AND applied immediately in memory.
 */

import { app, ipcMain } from 'electron';
import { createHash } from 'node:crypto';
import {
	getPrompt,
	getAllPrompts,
	getAllPromptIds,
	savePrompt,
	resetPrompt,
	arePromptsInitialized,
	getPromptsPath,
	listPromptFiles,
	getBundledDefault,
	getCommittedCommitPromptSync,
	type CommitCommandPromptSync,
	type PrepareCommitPromptSync,
	type CorePrompt,
} from '../../prompt-manager';
import { logger } from '../../utils/logger';
import { computerHistoryDir } from '../../../shared/computer-history/paths';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';
import { canonicalJson } from '../../../shared/canonicalJson';
import type { PersistenceHandlers } from './persistence';

const LOG_CONTEXT = '[IPC:Prompts]';
const COMMIT_PROMPT_ID = 'commit-command';

function mutationDigest(operation: 'save' | 'reset', id: string, content: string, prompt: string) {
	return createHash('sha256')
		.update(canonicalJson([operation, id, content, prompt]))
		.digest('hex');
}

export function registerPromptsHandlers(
	persistence: Pick<
		PersistenceHandlers,
		'commitCommandPromptBaseline' | 'canSyncCommitCommandPrompt' | 'syncCommitCommandPrompt'
	>
): void {
	const writes = createKeyedWriteQueue();
	const reconcile = async (
		intent: CommitCommandPromptSync,
		prompt: string,
		senderWebContentsId?: number
	) => {
		if (
			prompt !== getPrompt(COMMIT_PROMPT_ID) ||
			!(await persistence.syncCommitCommandPrompt(intent.baseline, prompt, senderWebContentsId))
		) {
			throw new Error(
				'The prompt was updated, but the /commit setting could not be saved. Retry to synchronize it.'
			);
		}
	};
	const getRetryTarget = (prompts: CorePrompt[]) => {
		const pending = getCommittedCommitPromptSync();
		const target = pending && prompts.find((prompt) => prompt.id === pending.id);
		if (!pending || !target || !persistence.canSyncCommitCommandPrompt(pending.baseline))
			return undefined;
		const prompt = getPrompt(COMMIT_PROMPT_ID);
		if (pending.digest !== mutationDigest(pending.operation, target.id, target.content, prompt))
			return undefined;
		return { ...pending, target, prompt };
	};
	const retryCommitSync = (
		id: string,
		operation: 'save' | 'reset',
		senderWebContentsId: number | undefined,
		content?: string
	) =>
		writes.enqueue(COMMIT_PROMPT_ID, async () => {
			const retry = getRetryTarget(getAllPrompts());
			if (
				retry?.id !== id ||
				retry.operation !== operation ||
				(operation === 'save' && retry.target.content !== content)
			) {
				throw new Error(
					'The pending /commit update changed. Reopen Maestro Prompts to refresh it.'
				);
			}
			await reconcile(retry, retry.prompt, senderWebContentsId);
			return retry.target.content;
		});
	const mutatePrompt = <T>(
		id: string,
		operation: 'save' | 'reset',
		senderWebContentsId: number | undefined,
		mutate: (beforeWrite: PrepareCommitPromptSync) => Promise<T>
	): Promise<T> =>
		// Compare within one queue because different prompt IDs may affect the same resolved text.
		writes.enqueue(COMMIT_PROMPT_ID, async () => {
			let pending: { intent: CommitCommandPromptSync; prompt: string } | undefined;
			const result = await mutate((content, committed) => {
				const prompt = getPrompt(COMMIT_PROMPT_ID, { id, content });
				const digest = mutationDigest(operation, id, content, prompt);
				const previous = getPrompt(COMMIT_PROMPT_ID);
				if (id !== COMMIT_PROMPT_ID && prompt === previous) {
					if (committed?.id !== id || !persistence.canSyncCommitCommandPrompt(committed.baseline))
						return undefined;
					const raw = getAllPrompts().find((entry) => entry.id === id)?.content;
					if (
						raw === undefined ||
						committed.digest !== mutationDigest(committed.operation, id, raw, previous)
					)
						return undefined;
					const intent = { id, operation, digest, baseline: committed.baseline };
					pending = { intent, prompt };
					return digest === committed.digest ? undefined : intent;
				}
				const intent = {
					id,
					operation,
					digest,
					baseline: persistence.commitCommandPromptBaseline(previous),
				};
				pending = { intent, prompt };
				return intent;
			});
			if (pending) await reconcile(pending.intent, pending.prompt, senderWebContentsId);
			return result;
		});

	// Get a single prompt by ID
	ipcMain.handle('prompts:get', async (_, id: string) => {
		try {
			if (!arePromptsInitialized()) {
				return { success: false, error: 'Prompts not yet initialized' };
			}
			const content = getPrompt(id);
			return { success: true, content };
		} catch (error) {
			logger.error(`Failed to get prompt ${id}: ${error}`, LOG_CONTEXT);
			return { success: false, error: String(error) };
		}
	});

	// Get all prompts with metadata (for UI)
	ipcMain.handle('prompts:getAll', async () => {
		try {
			if (!arePromptsInitialized()) {
				return { success: false, error: 'Prompts not yet initialized' };
			}
			const prompts = getAllPrompts();
			const retry = getRetryTarget(prompts);
			if (retry) {
				return {
					success: true,
					prompts: prompts.map((prompt) =>
						prompt === retry.target ? { ...prompt, pendingCommitSync: retry.operation } : prompt
					),
				};
			}
			return { success: true, prompts };
		} catch (error) {
			logger.error(`Failed to get all prompts: ${error}`, LOG_CONTEXT);
			return { success: false, error: String(error) };
		}
	});

	// Get all prompt IDs (for reference)
	ipcMain.handle('prompts:getAllIds', async () => {
		try {
			if (!arePromptsInitialized()) {
				return { success: false, error: 'Prompts not yet initialized' };
			}
			const ids = getAllPromptIds();
			return { success: true, ids };
		} catch (error) {
			logger.error(`Failed to get prompt IDs: ${error}`, LOG_CONTEXT);
			return { success: false, error: String(error) };
		}
	});

	// Save user's edit to a prompt (immediate effect)
	ipcMain.handle(
		'prompts:save',
		async (event, id: string, content: string, retryOnly?: boolean) => {
			try {
				if (!arePromptsInitialized()) {
					return { success: false, error: 'Prompts not yet initialized' };
				}
				if (retryOnly === true) await retryCommitSync(id, 'save', event?.sender?.id, content);
				else
					await mutatePrompt(id, 'save', event?.sender?.id, (beforeWrite) =>
						savePrompt(id, content, beforeWrite)
					);
				return { success: true };
			} catch (error) {
				logger.error(`Failed to save prompt ${id}: ${error}`, LOG_CONTEXT);
				return { success: false, error: String(error) };
			}
		}
	);

	// Reset a prompt to bundled default (immediate effect)
	ipcMain.handle('prompts:reset', async (event, id: string, retryOnly?: boolean) => {
		try {
			if (!arePromptsInitialized()) {
				return { success: false, error: 'Prompts not yet initialized' };
			}
			const content =
				retryOnly === true
					? await retryCommitSync(id, 'reset', event?.sender?.id)
					: await mutatePrompt(id, 'reset', event?.sender?.id, (beforeWrite) =>
							resetPrompt(id, beforeWrite)
						);
			return { success: true, content };
		} catch (error) {
			logger.error(`Failed to reset prompt ${id}: ${error}`, LOG_CONTEXT);
			return { success: false, error: String(error) };
		}
	});

	// Get the prompts directory path (for "Open Folder" button)
	ipcMain.handle('prompts:getPath', async () => {
		try {
			return { success: true, path: getPromptsPath() };
		} catch (error) {
			logger.error(`Failed to get prompts path: ${error}`, LOG_CONTEXT);
			return { success: false, error: String(error) };
		}
	});

	// Paths the renderer's system-prompt builder needs but cannot derive itself
	// (it has no userData path). Feeds {{COMPUTER_HISTORY_DIR}}.
	ipcMain.handle('prompts:getSystemPromptPaths', async () => {
		try {
			return {
				success: true,
				computerHistoryDir: computerHistoryDir(app.getPath('userData')),
			};
		} catch (error) {
			logger.error(`Failed to get system prompt paths: ${error}`, LOG_CONTEXT);
			return { success: false, error: String(error) };
		}
	});

	// Get the current bundled (un-customized) content for a prompt - used by the
	// drift-detection "View current default" affordance.
	ipcMain.handle('prompts:getBundledDefault', async (_, id: string) => {
		try {
			if (!arePromptsInitialized()) {
				return { success: false, error: 'Prompts not yet initialized' };
			}
			const content = await getBundledDefault(id);
			return { success: true, content };
		} catch (error) {
			logger.error(`Failed to get bundled default for ${id}: ${error}`, LOG_CONTEXT);
			return { success: false, error: String(error) };
		}
	});

	// List all .md files in prompts directory (includes user-added files)
	ipcMain.handle('prompts:listFiles', async () => {
		try {
			const files = await listPromptFiles();
			return { success: true, files };
		} catch (error) {
			logger.error(`Failed to list prompt files: ${error}`, LOG_CONTEXT);
			return { success: false, error: String(error) };
		}
	});

	logger.info('Prompts IPC handlers registered', LOG_CONTEXT);
}
