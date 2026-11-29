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
import type { PersistenceHandlers } from './persistence';

const LOG_CONTEXT = '[IPC:Prompts]';

export function registerPromptsHandlers(
	syncCommitCommandPrompt: PersistenceHandlers['syncCommitCommandPrompt']
): void {
	const syncCommitCommand = async (id: string, senderWebContentsId?: number): Promise<void> => {
		if (
			id === 'commit-command' &&
			!(await syncCommitCommandPrompt(getPrompt(id), senderWebContentsId))
		) {
			throw new Error(
				'The prompt was updated, but the /commit setting could not be saved. Retry to synchronize it.'
			);
		}
	};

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
			await savePrompt(id, content);
			await syncCommitCommand(id, event?.sender?.id);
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
			const content = await resetPrompt(id);
			await syncCommitCommand(id, event?.sender?.id);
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
