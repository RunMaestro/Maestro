/**
 * BMAD IPC Handlers
 */

import { registerCommandPackHandlers } from './commandPack';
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
	registerCommandPackHandlers({
		prefix: 'bmad',
		logContext: '[BMAD]',
		packLabel: 'BMAD',
		formatRefreshLog: (metadata) => `Refreshed BMAD prompts to ${metadata.sourceVersion}`,
		manager: {
			getMetadata: getBmadMetadata,
			getPrompts: getBmadPrompts,
			getCommandBySlash: getBmadCommandBySlash,
			savePrompt: saveBmadPrompt,
			resetPrompt: resetBmadPrompt,
			refreshPrompts: refreshBmadPrompts,
		},
	});
}

export type { BmadCommand, BmadMetadata };
