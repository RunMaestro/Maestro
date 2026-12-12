/**
 * Shared Command Pack IPC Handlers
 *
 * Registers the six standard IPC channels (`getMetadata`, `getPrompts`,
 * `getCommand`, `savePrompt`, `resetPrompt`, `refresh`) for a command pack
 * such as Spec Kit, OpenSpec, or BMAD.
 */

import { ipcMain } from 'electron';
import { logger } from '../../utils/logger';
import { createIpcHandler, CreateHandlerOptions } from '../../utils/ipcHandler';

/**
 * Manager functions required to back a command pack's IPC channels.
 */
export interface CommandPackManager<TCommand, TMetadata> {
	getMetadata: () => Promise<TMetadata>;
	getPrompts: () => Promise<TCommand[]>;
	getCommandBySlash: (slashCommand: string) => Promise<TCommand | null>;
	savePrompt: (id: string, content: string) => Promise<void>;
	resetPrompt: (id: string) => Promise<string>;
	refreshPrompts: () => Promise<TMetadata>;
}

/**
 * Per-pack configuration for {@link registerCommandPackHandlers}.
 */
export interface CommandPackHandlerConfig<TCommand, TMetadata> {
	prefix: string;
	logContext: string;
	packLabel: string;
	formatRefreshLog: (metadata: TMetadata) => string;
	manager: CommandPackManager<TCommand, TMetadata>;
}

/**
 * Register the six command-pack IPC handlers under `<prefix>:<method>`.
 */
export function registerCommandPackHandlers<TCommand, TMetadata>(
	config: CommandPackHandlerConfig<TCommand, TMetadata>
): void {
	const { prefix, logContext, packLabel, formatRefreshLog, manager } = config;

	const handlerOpts = (operation: string, logSuccess = true): CreateHandlerOptions => ({
		context: logContext,
		operation,
		logSuccess,
	});

	ipcMain.handle(
		`${prefix}:getMetadata`,
		createIpcHandler(handlerOpts('getMetadata', false), async () => {
			const metadata = await manager.getMetadata();
			return { metadata };
		})
	);

	ipcMain.handle(
		`${prefix}:getPrompts`,
		createIpcHandler(handlerOpts('getPrompts', false), async () => {
			const commands = await manager.getPrompts();
			return { commands };
		})
	);

	ipcMain.handle(
		`${prefix}:getCommand`,
		createIpcHandler(handlerOpts('getCommand', false), async (slashCommand: string) => {
			const command = await manager.getCommandBySlash(slashCommand);
			return { command };
		})
	);

	ipcMain.handle(
		`${prefix}:savePrompt`,
		createIpcHandler(handlerOpts('savePrompt'), async (id: string, content: string) => {
			await manager.savePrompt(id, content);
			logger.info(`Saved custom prompt for ${prefix}.${id}`, logContext);
			return {};
		})
	);

	ipcMain.handle(
		`${prefix}:resetPrompt`,
		createIpcHandler(handlerOpts('resetPrompt'), async (id: string) => {
			const prompt = await manager.resetPrompt(id);
			logger.info(`Reset ${prefix}.${id} to bundled default`, logContext);
			return { prompt };
		})
	);

	ipcMain.handle(
		`${prefix}:refresh`,
		createIpcHandler(handlerOpts('refresh'), async () => {
			const metadata = await manager.refreshPrompts();
			logger.info(formatRefreshLog(metadata), logContext);
			return { metadata };
		})
	);

	logger.debug(`${logContext} ${packLabel} IPC handlers registered`);
}
