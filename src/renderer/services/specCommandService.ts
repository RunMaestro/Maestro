/**
 * Shared factory for bundled methodology command services (SpecKit, OpenSpec, BMAD).
 *
 * Each methodology exposes the same three IPC methods (`getPrompts`, `getMetadata`,
 * `getCommand`) under its own `window.maestro.<namespace>` key. Centralizing the
 * wrapper keeps error handling and fallback values consistent across all three.
 */

import { logger } from '../utils/logger';

interface SpecCommandApi<TCommand, TMetadata> {
	getPrompts: () => Promise<{ success: boolean; commands?: TCommand[] }>;
	getMetadata: () => Promise<{ success: boolean; metadata?: TMetadata | null }>;
	getCommand: (slashCommand: string) => Promise<{ success: boolean; command?: TCommand | null }>;
}

export interface SpecCommandService<TCommand, TMetadata> {
	getCommands: () => Promise<TCommand[]>;
	getMetadata: () => Promise<TMetadata | null>;
	getCommand: (slashCommand: string) => Promise<TCommand | null>;
}

export function createSpecCommandService<TCommand, TMetadata>(
	logPrefix: string,
	getApi: () => SpecCommandApi<TCommand, TMetadata> | undefined
): SpecCommandService<TCommand, TMetadata> {
	return {
		async getCommands(): Promise<TCommand[]> {
			try {
				const api = getApi();
				if (!api) return [];
				const result = await api.getPrompts();
				return result.success && result.commands ? result.commands : [];
			} catch (error) {
				logger.error(`[${logPrefix}] Failed to get commands:`, undefined, error);
				return [];
			}
		},

		async getMetadata(): Promise<TMetadata | null> {
			try {
				const api = getApi();
				if (!api) return null;
				const result = await api.getMetadata();
				return result.success && result.metadata ? result.metadata : null;
			} catch (error) {
				logger.error(`[${logPrefix}] Failed to get metadata:`, undefined, error);
				return null;
			}
		},

		async getCommand(slashCommand: string): Promise<TCommand | null> {
			try {
				const api = getApi();
				if (!api) return null;
				const result = await api.getCommand(slashCommand);
				return result.success && result.command ? result.command : null;
			} catch (error) {
				logger.error(`[${logPrefix}] Failed to get command:`, undefined, error);
				return null;
			}
		},
	};
}
