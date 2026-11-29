/**
 * IPC handlers for core prompts
 *
 * Provides full CRUD for the Maestro Prompts UI tab.
 * Changes are saved to customizations file AND applied immediately in memory.
 */

import { app, ipcMain } from 'electron';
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
} from '../../prompt-manager';
import { logger } from '../../utils/logger';
import { computerHistoryDir } from '../../../shared/computer-history/paths';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';
import type { PersistenceHandlers } from './persistence';

const LOG_CONTEXT = '[IPC:Prompts]';
const COMMIT_PROMPT_ID = 'commit-command';

export function registerPromptsHandlers(
	syncCommitCommandPrompt: PersistenceHandlers['syncCommitCommandPrompt']
): void {
	const writes = createKeyedWriteQueue();
	let pendingCommitSync: { id: string; prompt: string } | undefined;
	const mutatePrompt = <T>(
		id: string,
		senderWebContentsId: number | undefined,
		mutate: () => Promise<T>
	): Promise<T> =>
		// Compare within one queue because different prompt IDs may affect the same resolved text.
		writes.enqueue(COMMIT_PROMPT_ID, async () => {
			const before = getPrompt(COMMIT_PROMPT_ID);
			const result = await mutate();
			const prompt = getPrompt(COMMIT_PROMPT_ID);
			const retry = pendingCommitSync?.id === id && pendingCommitSync.prompt === prompt;
			if (id === COMMIT_PROMPT_ID || prompt !== before || retry) {
				// The prompt itself has already been written, so a retry may resolve to the same text.
				pendingCommitSync = { id, prompt };
				if (!(await syncCommitCommandPrompt(prompt, senderWebContentsId))) {
					throw new Error(
						'The prompt was updated, but the /commit setting could not be saved. Retry to synchronize it.'
					);
				}
				pendingCommitSync = undefined;
			}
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
	ipcMain.handle('prompts:save', async (event, id: string, content: string) => {
		try {
			if (!arePromptsInitialized()) {
				return { success: false, error: 'Prompts not yet initialized' };
			}
			await mutatePrompt(id, event?.sender?.id, () => savePrompt(id, content));
			return { success: true };
		} catch (error) {
			logger.error(`Failed to save prompt ${id}: ${error}`, LOG_CONTEXT);
			return { success: false, error: String(error) };
		}
	});

	// Reset a prompt to bundled default (immediate effect)
	ipcMain.handle('prompts:reset', async (event, id: string) => {
		try {
			if (!arePromptsInitialized()) {
				return { success: false, error: 'Prompts not yet initialized' };
			}
			const content = await mutatePrompt(id, event?.sender?.id, () => resetPrompt(id));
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
