/**
 * OpenSpec IPC Handlers
 */

import { registerCommandPackHandlers } from './commandPack';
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
	registerCommandPackHandlers({
		prefix: 'openspec',
		logContext: '[OpenSpec]',
		packLabel: 'OpenSpec',
		formatRefreshLog: (metadata) => `Refreshed OpenSpec prompts to commit ${metadata.commitSha}`,
		manager: {
			getMetadata: getOpenSpecMetadata,
			getPrompts: getOpenSpecPrompts,
			getCommandBySlash: getOpenSpecCommandBySlash,
			savePrompt: saveOpenSpecPrompt,
			resetPrompt: resetOpenSpecPrompt,
			refreshPrompts: refreshOpenSpecPrompts,
		},
	});
}

// Export types for preload
export type { OpenSpecCommand, OpenSpecMetadata };
