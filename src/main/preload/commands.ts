/**
 * Preload API for slash commands
 *
 * Provides the window.maestro.speckit, window.maestro.openspec, and
 * window.maestro.bmad namespaces for:
 * - Spec-Kit slash commands
 * - OpenSpec slash commands
 * - BMAD slash commands
 */

import { ipcRenderer } from 'electron';

/**
 * Command metadata
 */
export interface CommandMetadata {
	lastRefreshed: string;
	commitSha: string;
	sourceVersion: string;
	sourceUrl: string;
}

/**
 * Command definition
 */
export interface CommandDefinition {
	id: string;
	command: string;
	description: string;
	prompt: string;
	isCustom: boolean;
	isModified: boolean;
}

/**
 * Creates a spec command API object bound to an IPC channel prefix.
 */
export function createSpecCommandApi(prefix: string) {
	return {
		getMetadata: (): Promise<{
			success: boolean;
			metadata?: CommandMetadata;
			error?: string;
		}> => ipcRenderer.invoke(`${prefix}:getMetadata`),

		getPrompts: (): Promise<{
			success: boolean;
			commands?: CommandDefinition[];
			error?: string;
		}> => ipcRenderer.invoke(`${prefix}:getPrompts`),

		getCommand: (
			slashCommand: string
		): Promise<{
			success: boolean;
			command?: CommandDefinition | null;
			error?: string;
		}> => ipcRenderer.invoke(`${prefix}:getCommand`, slashCommand),

		savePrompt: (
			id: string,
			content: string
		): Promise<{
			success: boolean;
			error?: string;
		}> => ipcRenderer.invoke(`${prefix}:savePrompt`, id, content),

		resetPrompt: (
			id: string
		): Promise<{
			success: boolean;
			prompt?: string;
			error?: string;
		}> => ipcRenderer.invoke(`${prefix}:resetPrompt`, id),

		refresh: (): Promise<{
			success: boolean;
			metadata?: CommandMetadata;
			error?: string;
		}> => ipcRenderer.invoke(`${prefix}:refresh`),
	};
}

/**
 * Creates the Spec-Kit API object for preload exposure
 */
export const createSpeckitApi = () => createSpecCommandApi('speckit');

/**
 * Creates the OpenSpec API object for preload exposure
 */
export const createOpenspecApi = () => createSpecCommandApi('openspec');

/**
 * Creates the BMAD API object for preload exposure
 */
export const createBmadApi = () => createSpecCommandApi('bmad');

export type SpecCommandApi = ReturnType<typeof createSpecCommandApi>;
export type SpeckitApi = ReturnType<typeof createSpeckitApi>;
export type OpenspecApi = ReturnType<typeof createOpenspecApi>;
export type BmadApi = ReturnType<typeof createBmadApi>;
