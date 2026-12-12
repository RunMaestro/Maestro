/**
 * Spec Kit IPC Handlers
 */

import { registerCommandPackHandlers } from './commandPack';
import {
	getSpeckitMetadata,
	getSpeckitPrompts,
	saveSpeckitPrompt,
	resetSpeckitPrompt,
	refreshSpeckitPrompts,
	getSpeckitCommandBySlash,
	SpecKitCommand,
	SpecKitMetadata,
} from '../../speckit-manager';

/**
 * Register all Spec Kit IPC handlers.
 */
export function registerSpeckitHandlers(): void {
	registerCommandPackHandlers({
		prefix: 'speckit',
		logContext: '[SpecKit]',
		packLabel: 'Spec Kit',
		formatRefreshLog: (metadata) => `Refreshed spec-kit prompts to ${metadata.sourceVersion}`,
		manager: {
			getMetadata: getSpeckitMetadata,
			getPrompts: getSpeckitPrompts,
			getCommandBySlash: getSpeckitCommandBySlash,
			savePrompt: saveSpeckitPrompt,
			resetPrompt: resetSpeckitPrompt,
			refreshPrompts: refreshSpeckitPrompts,
		},
	});
}

// Export types for preload
export type { SpecKitCommand, SpecKitMetadata };
