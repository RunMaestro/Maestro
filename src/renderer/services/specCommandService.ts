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
	async function query<T>(
		label: string,
		fallback: T,
		run: (api: SpecCommandApi<TCommand, TMetadata>) => Promise<T>
	): Promise<T> {
		try {
			const api = getApi();
			return api ? await run(api) : fallback;
		} catch (error) {
			logger.error(`[${logPrefix}] Failed to get ${label}:`, undefined, error);
			return fallback;
		}
	}

	return {
		getCommands: () =>
			query('commands', [] as TCommand[], async (api) => {
				const result = await api.getPrompts();
				return result.success && result.commands ? result.commands : [];
			}),
		getMetadata: () =>
			query('metadata', null as TMetadata | null, async (api) => {
				const result = await api.getMetadata();
				return result.success && result.metadata ? result.metadata : null;
			}),
		getCommand: (slashCommand: string) =>
			query('command', null as TCommand | null, async (api) => {
				const result = await api.getCommand(slashCommand);
				return result.success && result.command ? result.command : null;
			}),
	};
}
