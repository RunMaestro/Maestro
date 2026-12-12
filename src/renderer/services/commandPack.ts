/**
 * Shared Command Pack Service
 *
 * Wraps `window.maestro.<pack>` IPC calls with consistent missing-namespace
 * guards, error logging, and empty/null fallbacks.
 */

import { logger } from '../utils/logger';

/**
 * Minimal preload API surface consumed by renderer command-pack services.
 */
export interface CommandPackServiceApi<TCommand, TMetadata> {
	getPrompts: () => Promise<{ success: boolean; commands?: TCommand[]; error?: string }>;
	getMetadata: () => Promise<{ success: boolean; metadata?: TMetadata; error?: string }>;
	getCommand: (
		slashCommand: string
	) => Promise<{ success: boolean; command?: TCommand | null; error?: string }>;
}

/**
 * Renderer service functions for a command pack.
 */
export interface CommandPackService<TCommand, TMetadata> {
	getCommands: () => Promise<TCommand[]>;
	getMetadata: () => Promise<TMetadata | null>;
	getCommand: (slashCommand: string) => Promise<TCommand | null>;
}

/**
 * Create a renderer service bound to a command-pack preload namespace.
 */
export function createCommandPackService<TCommand, TMetadata>(
	getApi: () => CommandPackServiceApi<TCommand, TMetadata> | undefined,
	logContext: string
): CommandPackService<TCommand, TMetadata> {
	return {
		async getCommands(): Promise<TCommand[]> {
			try {
				const api = getApi();
				if (!api) {
					return [];
				}
				const result = await api.getPrompts();
				if (result.success && result.commands) {
					return result.commands;
				}
				return [];
			} catch (error) {
				logger.error(`${logContext} Failed to get commands:`, undefined, error);
				return [];
			}
		},

		async getMetadata(): Promise<TMetadata | null> {
			try {
				const api = getApi();
				if (!api) {
					return null;
				}
				const result = await api.getMetadata();
				if (result.success && result.metadata) {
					return result.metadata;
				}
				return null;
			} catch (error) {
				logger.error(`${logContext} Failed to get metadata:`, undefined, error);
				return null;
			}
		},

		async getCommand(slashCommand: string): Promise<TCommand | null> {
			try {
				const api = getApi();
				if (!api) {
					return null;
				}
				const result = await api.getCommand(slashCommand);
				if (result.success && result.command) {
					return result.command;
				}
				return null;
			} catch (error) {
				logger.error(`${logContext} Failed to get command:`, undefined, error);
				return null;
			}
		},
	};
}
