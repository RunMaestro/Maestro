/**
 * Spec Command Manager (Shared Base)
 *
 * Shared implementation for managing bundled command prompts with support for:
 * - Loading bundled prompts from src/prompts/{specDir}/
 * - Checking user prompts directory first (downloaded updates), then bundled fallback
 * - User customization with ability to reset to defaults
 * - Optional per-manager mutation serialization via createKeyedWriteQueue()
 * - Refresh metadata persistence helper
 *
 * Used by the SpecKit, OpenSpec, and BMAD managers. Each wrapper provides its own
 * config (command list, file paths, source URL, refresh strategy) and this module
 * implements the common logic.
 */

import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs/promises';
import path from 'path';
import { app } from 'electron';
import { createKeyedWriteQueue } from '../shared/keyedWriteQueue';
import { logger } from './utils/logger';

export interface SpecCommandDefinition {
	id: string;
	/** Optional explicit slash command (defaults to `/${filePrefix}.${id}`). */
	command?: string;
	description: string;
	isCustom: boolean;
}

export interface SpecCommand {
	id: string;
	command: string;
	description: string;
	prompt: string;
	isCustom: boolean;
	isModified: boolean;
}

export interface SpecMetadata {
	lastRefreshed: string;
	commitSha: string;
	sourceVersion: string;
	sourceUrl: string;
}

export interface StoredPrompt {
	content: string;
	isModified: boolean;
	modifiedAt?: string;
}

export interface StoredData {
	metadata: SpecMetadata;
	prompts: Record<string, StoredPrompt>;
}

export type SpecLoadErrorOperation = 'loadUserCustomizations' | 'loadBundledPrompt';

/**
 * Configuration for a spec command manager instance.
 */
export interface SpecCommandManagerConfig {
	/** Log context prefix, e.g. '[SpecKit]', '[OpenSpec]', or '[BMAD]'. */
	logContext: string;
	/**
	 * Prefix used in filenames and default slash commands (e.g. 'speckit', 'openspec', 'bmad').
	 * Prompt files are named `${filePrefix}.${id}.md`. Default slash commands are `/${filePrefix}.${id}`.
	 */
	filePrefix: string;
	/** Label used in "Unknown <label> command: <id>" errors (defaults to `filePrefix`). */
	unknownCommandLabel?: string;
	/** Subdirectory name under src/prompts/ and process.resourcesPath/prompts/. */
	bundledDirName: string;
	/** Filename for the user customizations JSON file in userData. */
	customizationsFileName: string;
	/** Directory name for the user prompts directory (downloaded updates) in userData. */
	userPromptsDirName: string;
	/** The set of commands supported by this manager. */
	commands: readonly SpecCommandDefinition[];
	/** Default metadata returned if neither user nor bundled metadata files exist. */
	defaultMetadata: SpecMetadata;
	/** When true, serialize save/reset/refresh mutations through a keyed write queue. */
	serializeMutations?: boolean;
	/** Optional hook called on non-ENOENT load errors (e.g. Sentry reporting). */
	onLoadError?: (error: unknown, operation: SpecLoadErrorOperation) => void;
}

/**
 * Public API surface returned by createSpecCommandManager().
 */
export interface SpecCommandManager {
	getMetadata(): Promise<SpecMetadata>;
	getPrompts(): Promise<SpecCommand[]>;
	savePrompt(id: string, content: string): Promise<void>;
	resetPrompt(id: string): Promise<string>;
	getCommand(id: string): Promise<SpecCommand | null>;
	getCommandBySlash(slashCommand: string): Promise<SpecCommand | null>;
	/** Helpers used by refresh implementations. */
	getUserPromptsPath(): string;
	loadUserCustomizations(): Promise<StoredData | null>;
	saveUserCustomizations(data: StoredData): Promise<void>;
	getBundledMetadata(): Promise<SpecMetadata>;
	persistRefreshedMetadata(metadata: SpecMetadata): Promise<void>;
	withMutationLock<T>(fn: () => Promise<T>): Promise<T>;
}

function isEnoent(error: unknown): boolean {
	return (
		(error as NodeJS.ErrnoException)?.code === 'ENOENT' ||
		(error instanceof Error && /ENOENT/.test(error.message))
	);
}

/**
 * Factory that creates a spec command manager bound to the given config.
 */
export function createSpecCommandManager(config: SpecCommandManagerConfig): SpecCommandManager {
	const {
		logContext,
		filePrefix,
		unknownCommandLabel = filePrefix,
		bundledDirName,
		customizationsFileName,
		userPromptsDirName,
		commands,
		defaultMetadata,
		serializeMutations = false,
		onLoadError,
	} = config;

	const writeQueue = serializeMutations ? createKeyedWriteQueue() : null;
	const lockContext = new AsyncLocalStorage<boolean>();

	function withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
		if (!writeQueue || lockContext.getStore()) {
			return fn();
		}
		return writeQueue.enqueue(filePrefix, () => lockContext.run(true, fn));
	}

	function getUserDataPath(): string {
		return path.join(app.getPath('userData'), customizationsFileName);
	}

	async function loadUserCustomizations(): Promise<StoredData | null> {
		try {
			const content = await fs.readFile(getUserDataPath(), 'utf-8');
			return JSON.parse(content);
		} catch (error: unknown) {
			if (isEnoent(error)) return null;
			onLoadError?.(error, 'loadUserCustomizations');
			throw error;
		}
	}

	async function saveUserCustomizations(data: StoredData): Promise<void> {
		await fs.writeFile(getUserDataPath(), JSON.stringify(data, null, 2), 'utf-8');
	}

	function getBundledPromptsPath(): string {
		if (app.isPackaged) {
			return path.join(process.resourcesPath, 'prompts', bundledDirName);
		}
		return path.join(__dirname, '..', '..', 'src', 'prompts', bundledDirName);
	}

	function getUserPromptsPath(): string {
		return path.join(app.getPath('userData'), userPromptsDirName);
	}

	async function getBundledPrompts(): Promise<
		Record<string, { prompt: string; description: string; isCustom: boolean }>
	> {
		const bundledPromptsDir = getBundledPromptsPath();
		const userPromptsDir = getUserPromptsPath();
		const result: Record<string, { prompt: string; description: string; isCustom: boolean }> = {};

		for (const cmd of commands) {
			// For upstream commands, check user prompts directory first (downloaded updates)
			if (!cmd.isCustom) {
				try {
					const userPromptPath = path.join(userPromptsDir, `${filePrefix}.${cmd.id}.md`);
					const prompt = await fs.readFile(userPromptPath, 'utf-8');
					result[cmd.id] = {
						prompt,
						description: cmd.description,
						isCustom: cmd.isCustom,
					};
					continue;
				} catch (error: unknown) {
					if (!isEnoent(error)) throw error;
					// User prompt not found, try bundled
				}
			}

			// Custom commands and fallback for upstream commands: read from bundled prompts
			try {
				const promptPath = path.join(bundledPromptsDir, `${filePrefix}.${cmd.id}.md`);
				const prompt = await fs.readFile(promptPath, 'utf-8');
				result[cmd.id] = {
					prompt,
					description: cmd.description,
					isCustom: cmd.isCustom,
				};
			} catch (error) {
				onLoadError?.(error, 'loadBundledPrompt');
				logger.warn(`Failed to load bundled prompt for ${cmd.id}: ${error}`, logContext);
				result[cmd.id] = {
					prompt: `# ${cmd.id}\n\nPrompt not available.`,
					description: cmd.description,
					isCustom: cmd.isCustom,
				};
			}
		}

		return result;
	}

	async function getBundledMetadata(): Promise<SpecMetadata> {
		const bundledPromptsDir = getBundledPromptsPath();
		const userPromptsDir = getUserPromptsPath();

		// Check user prompts directory first (downloaded updates)
		try {
			const userMetadataPath = path.join(userPromptsDir, 'metadata.json');
			const content = await fs.readFile(userMetadataPath, 'utf-8');
			return JSON.parse(content);
		} catch (error: unknown) {
			if (!isEnoent(error)) throw error;
			// User metadata not found, try bundled
		}

		// Fall back to bundled metadata
		try {
			const metadataPath = path.join(bundledPromptsDir, 'metadata.json');
			const content = await fs.readFile(metadataPath, 'utf-8');
			return JSON.parse(content);
		} catch (error: unknown) {
			if (!isEnoent(error)) throw error;
			return { ...defaultMetadata };
		}
	}

	async function getMetadata(): Promise<SpecMetadata> {
		const customizations = await loadUserCustomizations();
		if (customizations?.metadata) {
			return customizations.metadata;
		}
		return getBundledMetadata();
	}

	async function getPrompts(): Promise<SpecCommand[]> {
		const bundled = await getBundledPrompts();
		const customizations = await loadUserCustomizations();

		return commands.map((cmd) => {
			const data = bundled[cmd.id];
			const customPrompt = customizations?.prompts?.[cmd.id];
			const isModified = customPrompt?.isModified ?? false;
			const prompt = isModified && customPrompt ? customPrompt.content : data.prompt;

			return {
				id: cmd.id,
				command: cmd.command ?? `/${filePrefix}.${cmd.id}`,
				description: data.description,
				prompt,
				isCustom: data.isCustom,
				isModified,
			};
		});
	}

	async function savePrompt(id: string, content: string): Promise<void> {
		return withMutationLock(async () => {
			const customizations = (await loadUserCustomizations()) ?? {
				metadata: await getBundledMetadata(),
				prompts: {},
			};

			customizations.prompts[id] = {
				content,
				isModified: true,
				modifiedAt: new Date().toISOString(),
			};

			await saveUserCustomizations(customizations);
			logger.info(`Saved customization for ${filePrefix}.${id}`, logContext);
		});
	}

	async function resetPrompt(id: string): Promise<string> {
		return withMutationLock(async () => {
			const bundled = await getBundledPrompts();
			const defaultPrompt = bundled[id];

			if (!defaultPrompt) {
				throw new Error(`Unknown ${unknownCommandLabel} command: ${id}`);
			}

			const customizations = await loadUserCustomizations();
			if (customizations?.prompts?.[id]) {
				delete customizations.prompts[id];
				await saveUserCustomizations(customizations);
				logger.info(`Reset ${filePrefix}.${id} to bundled default`, logContext);
			}

			return defaultPrompt.prompt;
		});
	}

	async function persistRefreshedMetadata(metadata: SpecMetadata): Promise<void> {
		return withMutationLock(async () => {
			await fs.writeFile(
				path.join(getUserPromptsPath(), 'metadata.json'),
				JSON.stringify(metadata, null, 2),
				'utf-8'
			);

			const customizations = (await loadUserCustomizations()) ?? {
				metadata,
				prompts: {},
			};
			customizations.metadata = metadata;
			await saveUserCustomizations(customizations);
		});
	}

	async function getCommand(id: string): Promise<SpecCommand | null> {
		const all = await getPrompts();
		return all.find((cmd) => cmd.id === id) ?? null;
	}

	async function getCommandBySlash(slashCommand: string): Promise<SpecCommand | null> {
		const all = await getPrompts();
		return all.find((cmd) => cmd.command === slashCommand) ?? null;
	}

	return {
		getMetadata,
		getPrompts,
		savePrompt,
		resetPrompt,
		getCommand,
		getCommandBySlash,
		getUserPromptsPath,
		loadUserCustomizations,
		saveUserCustomizations,
		getBundledMetadata,
		persistRefreshedMetadata,
		withMutationLock,
	};
}
