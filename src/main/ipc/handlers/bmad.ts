/**
 * BMAD IPC Handlers
 *
 * Delegates to the shared spec command IPC handler factory.
 */

import { registerSpecCommandHandlers } from './specCommandHandler';
import {
	getBmadMetadata,
	getBmadPrompts,
	saveBmadPrompt,
	resetBmadPrompt,
	refreshBmadPrompts,
	getBmadCommandBySlash,
	BmadCommand,
	BmadMetadata,
} from '../../bmad-manager';

/**
 * Register all BMAD IPC handlers.
 */
export function registerBmadHandlers(): void {
	registerSpecCommandHandlers({
		prefix: 'bmad',
		logContext: '[BMAD]',
		displayName: 'BMAD',
		getMetadata: getBmadMetadata,
		getPrompts: getBmadPrompts,
		getCommandBySlash: getBmadCommandBySlash,
		savePrompt: saveBmadPrompt,
		resetPrompt: resetBmadPrompt,
		refreshPrompts: refreshBmadPrompts,
	});
}

export type { BmadCommand, BmadMetadata };
