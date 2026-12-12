/**
 * OpenSpec Service
 *
 * Provides access to bundled OpenSpec commands for the renderer.
 * These commands integrate with the slash command system.
 */

import type { OpenSpecCommand, OpenSpecMetadata } from '../types';
import { createSpecCommandService } from './specCommandService';

const openspecService = createSpecCommandService<OpenSpecCommand, OpenSpecMetadata>(
	'OpenSpec',
	() => window.maestro?.openspec
);

/** Get all OpenSpec commands from the main process */
export const getOpenSpecCommands = openspecService.getCommands;

/** Get OpenSpec metadata (version, refresh date) */
export const getOpenSpecMetadata = openspecService.getMetadata;

/** Get a single OpenSpec command by its slash command string */
export const getOpenSpecCommand = openspecService.getCommand;
