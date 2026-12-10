/**
 * BMAD Service
 *
 * Provides access to bundled BMAD commands for the renderer.
 */

import type { BmadCommand, BmadMetadata } from '../types';
import { createCommandPackService } from './commandPack';

const service = createCommandPackService<BmadCommand, BmadMetadata>(
	() => window.maestro?.bmad,
	'[BMAD]'
);

/**
 * Get all BMAD commands from the main process.
 */
export const getBmadCommands = service.getCommands;

/**
 * Get BMAD metadata (version, refresh date).
 */
export const getBmadMetadata = service.getMetadata;

/**
 * Get a single BMAD command by its slash command string.
 */
export const getBmadCommand = service.getCommand;
