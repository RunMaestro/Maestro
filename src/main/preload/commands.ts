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

const COMMAND_PACK_PREFIXES = {
	speckit: 'speckit',
	openspec: 'openspec',
	bmad: 'bmad',
} as const;

export type CommandPackPrefix = keyof typeof COMMAND_PACK_PREFIXES;

/**
 * Creates a preload API object for a fixed command-pack namespace.
 * Only allows the six fixed `<prefix>:<method>` channels for known packs.
 */
function createCommandPackApi(prefix: CommandPackPrefix) {
	const resolvedPrefix = COMMAND_PACK_PREFIXES[prefix];
	if (!resolvedPrefix) {
		throw new Error(`Unsupported command pack prefix: ${String(prefix)}`);
	}

	return {
		getMetadata: (): Promise<{
			success: boolean;
			metadata?: CommandMetadata;
			error?: string;
		}> => ipcRenderer.invoke(`${resolvedPrefix}:getMetadata`),

		getPrompts: (): Promise<{
			success: boolean;
			commands?: CommandDefinition[];
			error?: string;
		}> => ipcRenderer.invoke(`${resolvedPrefix}:getPrompts`),

		getCommand: (
			slashCommand: string
		): Promise<{
			success: boolean;
			command?: CommandDefinition | null;
			error?: string;
		}> => ipcRenderer.invoke(`${resolvedPrefix}:getCommand`, slashCommand),

		savePrompt: (
			id: string,
			content: string
		): Promise<{
			success: boolean;
			error?: string;
		}> => ipcRenderer.invoke(`${resolvedPrefix}:savePrompt`, id, content),

		resetPrompt: (
			id: string
		): Promise<{
			success: boolean;
			prompt?: string;
			error?: string;
		}> => ipcRenderer.invoke(`${resolvedPrefix}:resetPrompt`, id),

		refresh: (): Promise<{
			success: boolean;
			metadata?: CommandMetadata;
			error?: string;
		}> => ipcRenderer.invoke(`${resolvedPrefix}:refresh`),
	};
}

/**
 * Creates the Spec-Kit API object for preload exposure
 */
export const createSpeckitApi = () => createCommandPackApi('speckit');

/**
 * Creates the OpenSpec API object for preload exposure
 */
export const createOpenspecApi = () => createCommandPackApi('openspec');

/**
 * Creates the BMAD API object for preload exposure
 */
export const createBmadApi = () => createCommandPackApi('bmad');

export type CommandPackApi = ReturnType<typeof createCommandPackApi>;
export type SpeckitApi = CommandPackApi;
export type OpenspecApi = CommandPackApi;
export type BmadApi = CommandPackApi;
