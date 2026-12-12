/**
 * Spec Kit IPC Handlers
 *
 * Delegates to the shared spec command IPC handler factory.
 */

import { registerSpecCommandHandlers } from './specCommandHandler';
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
	registerSpecCommandHandlers({
		prefix: 'speckit',
		logContext: '[SpecKit]',
		displayName: 'Spec Kit',
		formatRefreshLog: (metadata) => `Refreshed spec-kit prompts to ${metadata.sourceVersion}`,
		getMetadata: getSpeckitMetadata,
		getPrompts: getSpeckitPrompts,
		getCommandBySlash: getSpeckitCommandBySlash,
		savePrompt: saveSpeckitPrompt,
		resetPrompt: resetSpeckitPrompt,
		refreshPrompts: refreshSpeckitPrompts,
	});
}

// Export types for preload
export type { SpecKitCommand, SpecKitMetadata };
