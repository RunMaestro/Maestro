/**
 * OpenSpec IPC Handlers
 *
 * Delegates to the shared spec command IPC handler factory.
 */

import { registerSpecCommandHandlers } from './specCommandHandler';
import {
	getOpenSpecMetadata,
	getOpenSpecPrompts,
	saveOpenSpecPrompt,
	resetOpenSpecPrompt,
	refreshOpenSpecPrompts,
	getOpenSpecCommandBySlash,
	OpenSpecCommand,
	OpenSpecMetadata,
} from '../../openspec-manager';

/**
 * Register all OpenSpec IPC handlers.
 */
export function registerOpenSpecHandlers(): void {
	registerSpecCommandHandlers({
		prefix: 'openspec',
		logContext: '[OpenSpec]',
		displayName: 'OpenSpec',
		formatRefreshLog: (metadata) => `Refreshed OpenSpec prompts to commit ${metadata.commitSha}`,
		getMetadata: getOpenSpecMetadata,
		getPrompts: getOpenSpecPrompts,
		getCommandBySlash: getOpenSpecCommandBySlash,
		savePrompt: saveOpenSpecPrompt,
		resetPrompt: resetOpenSpecPrompt,
		refreshPrompts: refreshOpenSpecPrompts,
	});
}

// Export types for preload
export type { OpenSpecCommand, OpenSpecMetadata };
