/**
 * Spec Kit Service
 *
 * Provides access to bundled spec-kit commands for the renderer.
 */

import type { SpecKitCommand, SpecKitMetadata } from '../types';
import { createCommandPackService } from './commandPack';

const service = createCommandPackService<SpecKitCommand, SpecKitMetadata>(
	() => window.maestro?.speckit,
	'[SpecKit]'
);

/**
 * Get all spec-kit commands from the main process
 */
export const getSpeckitCommands = service.getCommands;

/**
 * Get spec-kit metadata (version, refresh date)
 */
export const getSpeckitMetadata = service.getMetadata;

/**
 * Get a single spec-kit command by its slash command string
 */
export const getSpeckitCommand = service.getCommand;
