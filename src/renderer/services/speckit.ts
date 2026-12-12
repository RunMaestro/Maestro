/**
 * Spec Kit Service
 *
 * Provides access to bundled spec-kit commands for the renderer.
 * These commands integrate with the slash command system.
 */

import type { SpecKitCommand, SpecKitMetadata } from '../types';
import { createSpecCommandService } from './specCommandService';

const speckitService = createSpecCommandService<SpecKitCommand, SpecKitMetadata>(
	'SpecKit',
	() => window.maestro?.speckit
);

/** Get all spec-kit commands from the main process */
export const getSpeckitCommands = speckitService.getCommands;

/** Get spec-kit metadata (version, refresh date) */
export const getSpeckitMetadata = speckitService.getMetadata;

/** Get a single spec-kit command by its slash command string */
export const getSpeckitCommand = speckitService.getCommand;
