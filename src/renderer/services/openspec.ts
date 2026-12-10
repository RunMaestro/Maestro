/**
 * OpenSpec Service
 *
 * Provides access to bundled OpenSpec commands for the renderer.
 */

import type { OpenSpecCommand, OpenSpecMetadata } from '../types';
import { createCommandPackService } from './commandPack';

const service = createCommandPackService<OpenSpecCommand, OpenSpecMetadata>(
	() => window.maestro?.openspec,
	'[OpenSpec]'
);

/**
 * Get all OpenSpec commands from the main process
 */
export const getOpenSpecCommands = service.getCommands;

/**
 * Get OpenSpec metadata (version, refresh date)
 */
export const getOpenSpecMetadata = service.getMetadata;

/**
 * Get a single OpenSpec command by its slash command string
 */
export const getOpenSpecCommand = service.getCommand;
