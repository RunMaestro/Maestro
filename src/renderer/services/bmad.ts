/**
 * BMAD Service
 *
 * Provides access to bundled BMAD commands for the renderer.
 * These commands integrate with the slash command system.
 */

import type { BmadCommand, BmadMetadata } from '../types';
import { createSpecCommandService } from './specCommandService';

const bmadService = createSpecCommandService<BmadCommand, BmadMetadata>(
	'BMAD',
	() => window.maestro?.bmad
);

/** Get all BMAD commands from the main process. */
export const getBmadCommands = bmadService.getCommands;

/** Get BMAD metadata (version, refresh date). */
export const getBmadMetadata = bmadService.getMetadata;

/** Get a single BMAD command by its slash command string. */
export const getBmadCommand = bmadService.getCommand;
