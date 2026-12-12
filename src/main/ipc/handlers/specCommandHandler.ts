/**
 * Shared Spec Command IPC Handler Factory
 *
 * Registers the standard 6 IPC channels (`getMetadata`, `getPrompts`,
 * `getCommand`, `savePrompt`, `resetPrompt`, `refresh`) for a spec command
 * family (SpecKit, OpenSpec, BMAD).
 */

import { ipcMain } from 'electron';
import { logger } from '../../utils/logger';
import { createHandlerOpts, createIpcHandler } from '../../utils/ipcHandler';
import type { SpecCommand, SpecMetadata } from '../../spec-command-manager';

export interface SpecCommandHandlerConfig {
	/** IPC channel prefix and prompt key prefix (e.g. 'speckit', 'openspec', 'bmad'). */
	prefix: string;
	/** Log context prefix (e.g. '[SpecKit]', '[OpenSpec]', '[BMAD]'). */
	logContext: string;
	/** Human-readable name for registration/refresh log messages. */
	displayName: string;
	/** Optional custom refresh success log formatter. */
	formatRefreshLog?: (metadata: SpecMetadata) => string;
	getMetadata: () => Promise<SpecMetadata>;
	getPrompts: () => Promise<SpecCommand[]>;
	getCommandBySlash: (slashCommand: string) => Promise<SpecCommand | null>;
	savePrompt: (id: string, content: string) => Promise<void>;
	resetPrompt: (id: string) => Promise<string>;
	refreshPrompts: () => Promise<SpecMetadata>;
}

/**
 * Register the standard spec command IPC handlers for a command family.
 */
export function registerSpecCommandHandlers(config: SpecCommandHandlerConfig): void {
	const {
		prefix,
		logContext,
		displayName,
		formatRefreshLog = (metadata) =>
			`Refreshed ${displayName} prompts to ${metadata.sourceVersion}`,
		getMetadata,
		getPrompts,
		getCommandBySlash,
		savePrompt,
		resetPrompt,
		refreshPrompts,
	} = config;
	const handlerOpts = createHandlerOpts(logContext);

	ipcMain.handle(
		`${prefix}:getMetadata`,
		createIpcHandler(handlerOpts('getMetadata', false), async () => {
			const metadata = await getMetadata();
			return { metadata };
		})
	);

	ipcMain.handle(
		`${prefix}:getPrompts`,
		createIpcHandler(handlerOpts('getPrompts', false), async () => {
			const commands = await getPrompts();
			return { commands };
		})
	);

	ipcMain.handle(
		`${prefix}:getCommand`,
		createIpcHandler(handlerOpts('getCommand', false), async (slashCommand: string) => {
			const command = await getCommandBySlash(slashCommand);
			return { command };
		})
	);

	ipcMain.handle(
		`${prefix}:savePrompt`,
		createIpcHandler(handlerOpts('savePrompt'), async (id: string, content: string) => {
			await savePrompt(id, content);
			logger.info(`Saved custom prompt for ${prefix}.${id}`, logContext);
			return {};
		})
	);

	ipcMain.handle(
		`${prefix}:resetPrompt`,
		createIpcHandler(handlerOpts('resetPrompt'), async (id: string) => {
			const prompt = await resetPrompt(id);
			logger.info(`Reset ${prefix}.${id} to bundled default`, logContext);
			return { prompt };
		})
	);

	ipcMain.handle(
		`${prefix}:refresh`,
		createIpcHandler(handlerOpts('refresh'), async () => {
			const metadata = await refreshPrompts();
			logger.info(formatRefreshLog(metadata), logContext);
			return { metadata };
		})
	);

	logger.debug(`${logContext} ${displayName} IPC handlers registered`);
}
