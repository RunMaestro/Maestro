/**
 * Prompt Manager - Core System Prompts
 *
 * Loads all core prompts from disk exactly once at application startup.
 * User customizations are stored separately and take precedence over bundled defaults.
 *
 * Architecture (same as SpecKit/OpenSpec):
 * - Bundled prompts: Resources/prompts/core/*.md (read-only)
 * - User customizations: userData/core-prompts-customizations.json
 * - On load: User customization wins if isModified=true, else bundled
 * - On save: Writes to customizations JSON AND updates in-memory cache immediately
 * - On reset: Removes from customizations JSON AND updates in-memory cache immediately
 * - A customizations file that is not valid JSON (a write torn by a crash or a sync client, an
 *   empty file) never blocks startup. It is moved aside to a `.corrupt-<stamp>.json` sidecar and
 *   the app runs on the bundled prompts. Only a missing or unreadable BUNDLED prompt is a broken
 *   install (`initializePrompts()` throws for it).
 *
 * Directives:
 * - {{INCLUDE:name}} - full inlining. Resolves recursively (max depth 3) with cycle detection.
 *   Use for foundational content the recipient must always have (e.g., file-access rules).
 * - {{REF:name}} - expands to just the absolute on-disk path of the bundled `.md`, in the host
 *   OS's native separator format. Nothing else - no bullet, no description, no quoting. Authors
 *   wrap the directive with whatever surrounding prose, list markers, or context they want.
 *   Use for heavy reference material the agent only needs in some sessions; the agent reads the
 *   file on demand. NOTE: the path serves the bundled file, not user customizations from
 *   Settings → Maestro Prompts. Agents that need customization-aware content should fetch via
 *   `maestro-cli prompts get <name>` instead.
 */

import { app } from 'electron';
import crypto from 'crypto';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { logger } from './utils/logger';
import { captureMessage } from './utils/sentry';
import { quarantineCorruptStore } from './stores/corrupt-store-recovery';
import { CORE_PROMPTS } from '../shared/promptDefinitions';
import { parseStoreJson } from '../shared/maestro-lib/store/corrupt-store';
import { resolvePromptDirectives } from '../shared/maestro-lib/prompts/load';

const LOG_CONTEXT = '[PromptManager]';

// ============================================================================
// Types
// ============================================================================

export interface CorePrompt {
	id: string;
	filename: string;
	description: string;
	category: string;
	content: string;
	isModified: boolean;
	/**
	 * True when the bundled default has changed since the user last saved their
	 * customization. Always false for unmodified prompts. False when we lack a
	 * baseline hash (legacy customizations) - see initializePrompts() for the
	 * one-time backfill that prevents that state for fresh customizations.
	 */
	hasDefaultDrifted: boolean;
}

interface StoredPrompt {
	content: string;
	isModified: boolean;
	modifiedAt?: string;
	/**
	 * SHA256 of the bundled default content captured the last time this
	 * customization was saved. Compared against the current bundled hash to
	 * detect drift after app updates.
	 */
	originalHash?: string;
}

interface StoredData {
	prompts: Record<string, StoredPrompt>;
}

// ============================================================================
// State
// ============================================================================

interface CacheEntry {
	content: string;
	isModified: boolean;
	/** Unmodified bundled content so SHA-256 `bundledHash` can be computed lazily. */
	bundledContent: string;
	bundledHash?: string;
	originalHash?: string;
}

const promptCache = new Map<string, CacheEntry>();
let initialized = false;
let initPromise: Promise<void> | null = null;

function hashContent(content: string): string {
	return crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
}

function ensureBundledHash(entry: CacheEntry): string {
	if (entry.bundledHash === undefined) {
		entry.bundledHash = hashContent(entry.bundledContent);
	}
	return entry.bundledHash;
}

// Serialize disk writes to prevent concurrent read-modify-write races
let writeLock: Promise<void> = Promise.resolve();
function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
	const next = writeLock.then(fn, fn);
	writeLock = next.then(
		() => {},
		() => {}
	);
	return next;
}

// ============================================================================
// Path Helpers
// ============================================================================

function getBundledPromptsPath(): string {
	if (app.isPackaged) {
		return path.join(process.resourcesPath, 'prompts', 'core');
	}
	return path.join(__dirname, '..', '..', 'src', 'prompts');
}

function getCustomizationsPath(): string {
	return path.join(app.getPath('userData'), 'core-prompts-customizations.json');
}

// ============================================================================
// Customizations Storage
// ============================================================================

/**
 * The customizations file is not JSON: a write torn by a crash or a sync client, or an empty file.
 *
 * Customizations are an overlay on the bundled prompts, so "none" is a safe answer; throwing is
 * not. Nothing on the restart path repairs the file, so a throw here stopped the app on every
 * start. The bytes are moved aside (never deleted, never overwritten) so the user can copy their
 * edits back, and the app runs on the bundled prompts.
 */
function recoverUnreadableCustomizations(
	filePath: string,
	content: string,
	error: SyntaxError
): null {
	const sidecarPath = quarantineCorruptStore(filePath, content);
	logger.warn(
		`Prompt customizations file ${path.basename(filePath)} is not valid JSON (${error.message}). ` +
			(sidecarPath
				? `Moved to ${path.basename(sidecarPath)}; using the bundled prompts.`
				: 'Could not move it aside; using the bundled prompts.'),
		LOG_CONTEXT
	);
	// File names and a size only. A parse error quotes the text around the failure, and that text
	// is the user's own prompt, so the error itself stays out of the report.
	void captureMessage(
		'Prompt customizations file is not valid JSON; started from the bundled prompts',
		'warning',
		{
			operation: 'prompts:loadCustomizations',
			file: path.basename(filePath),
			byteLength: Buffer.byteLength(content, 'utf-8'),
			quarantined: sidecarPath !== null,
		}
	);
	return null;
}

async function loadUserCustomizations(): Promise<StoredData | null> {
	const filePath = getCustomizationsPath();
	let content: string;
	try {
		content = await fs.readFile(filePath, 'utf-8');
	} catch (error: unknown) {
		// File not existing is expected (no customizations yet)
		const err = error as NodeJS.ErrnoException | undefined;
		if (err?.code === 'ENOENT') {
			return null;
		}
		// Any other read error (permission denied, disk corruption) is a real problem -
		// log it so users know their customizations failed to load
		logger.error(
			`Failed to load prompt customizations from ${filePath}: ${String(error)}`,
			LOG_CONTEXT
		);
		throw error;
	}

	const parsed = parseStoreJson<StoredData>(content);
	return parsed.ok
		? parsed.value
		: recoverUnreadableCustomizations(filePath, content, parsed.error);
}

async function saveUserCustomizations(data: StoredData): Promise<void> {
	await fs.writeFile(getCustomizationsPath(), JSON.stringify(data, null, 2), 'utf-8');
}

// ============================================================================
// Public API
// ============================================================================

export interface PromptInitMigrationApi {
	getPrompt: (id: string) => string;
	savePrompt: (id: string, content: string) => Promise<void>;
}

/**
 * Initialize all prompts from disk. Called once at app startup.
 * Loads bundled prompts, then overlays user customizations.
 *
 * Optional `afterLoad` runs after the cache is populated and BEFORE prompts are
 * marked ready so startup migrations (e.g. legacy standing instructions) share
 * the same readiness promise as prompt loading without deadlocking on
 * `waitForPromptsReady()`.
 *
 * Throws only when a BUNDLED prompt cannot be read (a broken install) or the customizations file
 * cannot be read at all (permissions, disk). A customizations file that is not valid JSON does
 * not throw: see `recoverUnreadableCustomizations()`.
 */
export async function initializePrompts(
	afterLoad?: (api: PromptInitMigrationApi) => Promise<void> | void
): Promise<void> {
	if (initialized) {
		logger.warn('Prompts already initialized, skipping', LOG_CONTEXT);
		return;
	}
	if (initPromise) {
		return initPromise;
	}

	const run = (async () => {
		const promptsPath = getBundledPromptsPath();
		const customizations = await loadUserCustomizations();

		logger.info(`Loading ${CORE_PROMPTS.length} prompts from: ${promptsPath}`, LOG_CONTEXT);

		let customizedCount = 0;
		let driftedCount = 0;
		let backfilled = false;
		const workingCustomizations: StoredData = customizations ?? { prompts: {} };

		// Read all bundled prompt files in parallel instead of 62 sequential awaits.
		const bundledContents = await Promise.all(
			CORE_PROMPTS.map(async (prompt) => {
				const filePath = path.join(promptsPath, prompt.filename);
				try {
					return await fs.readFile(filePath, 'utf-8');
				} catch (error) {
					logger.error(
						`Failed to load prompt ${prompt.id} from ${filePath}: ${error}`,
						LOG_CONTEXT
					);
					throw new Error(`Failed to load required prompt: ${prompt.id}`);
				}
			})
		);

		for (let i = 0; i < CORE_PROMPTS.length; i++) {
			const prompt = CORE_PROMPTS[i];
			const bundledContent = bundledContents[i];

			// Check for user customization
			const customPrompt = workingCustomizations.prompts?.[prompt.id];
			const isModified = customPrompt?.isModified ?? false;
			const content = isModified && customPrompt ? customPrompt.content : bundledContent;

			// Compute SHA-256 lazily: unmodified prompts never need a hash at startup.
			// Only customized prompts need it now (to backfill missing legacy
			// `originalHash` baselines and report drifted counts).
			let bundledHash: string | undefined;
			let originalHash = customPrompt?.originalHash;
			if (isModified && customPrompt) {
				bundledHash = hashContent(bundledContent);
				// Backfill legacy customizations (saved before drift tracking existed) with
				// the current bundled hash. Without a baseline we can't detect drift - the
				// honest choice is "treat current bundled state as the baseline going
				// forward" rather than false-flag every legacy entry as drifted.
				if (!originalHash) {
					originalHash = bundledHash;
					customPrompt.originalHash = bundledHash;
					backfilled = true;
				}
				customizedCount++;
				if (originalHash && originalHash !== bundledHash) driftedCount++;
			}
			promptCache.set(prompt.id, {
				content,
				isModified,
				bundledContent,
				bundledHash,
				originalHash,
			});
		}

		if (backfilled) {
			try {
				await saveUserCustomizations(workingCustomizations);
			} catch (error) {
				// Backfill is best-effort. If the write fails, drift detection just
				// won't activate for legacy entries - they keep working as before.
				logger.warn(`Failed to backfill originalHash on customizations: ${error}`, LOG_CONTEXT);
			}
		}

		if (afterLoad) {
			await afterLoad({
				getPrompt: getPromptFromCache,
				savePrompt: savePromptImmediate,
			});
		}

		initialized = true;
		logger.info(
			`Successfully loaded ${promptCache.size} prompts (${customizedCount} customized, ${driftedCount} drifted)`,
			LOG_CONTEXT
		);
	})();

	initPromise = run;
	try {
		await run;
	} finally {
		if (initPromise === run) {
			initPromise = null;
		}
	}
}

/**
 * Wait for an in-flight `initializePrompts()` call (including any startup
 * migration passed via `afterLoad`) to complete.
 * Resolves immediately when prompts are already initialized or when startup
 * has not started initialization yet (preserving uninitialized checks).
 */
export async function waitForPromptsReady(): Promise<void> {
	if (initialized || !initPromise) return;
	await initPromise;
}

function getPromptFromCache(id: string): string {
	const cached = promptCache.get(id);
	if (!cached) {
		throw new Error(`Unknown prompt ID: ${id}`);
	}

	return resolveDirectives(id, cached.content);
}

/**
 * Get a prompt by ID. Resolves {{INCLUDE:name}} (full inline) and {{REF:name}}
 * (pointer-style stub) directives in the content.
 */
export function getPrompt(id: string): string {
	if (!initialized) {
		throw new Error('Prompts not initialized. Call initializePrompts() first.');
	}

	return getPromptFromCache(id);
}

/**
 * Whether a prompt currently has a saved user customization.
 */
export function isPromptModified(id: string): boolean {
	if (!initialized) return false;
	return promptCache.get(id)?.isModified === true;
}

/**
 * Get all prompts with metadata (for UI display).
 */
export function getAllPrompts(): CorePrompt[] {
	if (!initialized) {
		throw new Error('Prompts not initialized. Call initializePrompts() first.');
	}

	return CORE_PROMPTS.map((def) => {
		const cached = promptCache.get(def.id)!;
		const hasDefaultDrifted =
			cached.isModified &&
			!!cached.originalHash &&
			cached.originalHash !== ensureBundledHash(cached);
		return {
			id: def.id,
			filename: def.filename,
			description: def.description,
			category: def.category,
			content: cached.content,
			isModified: cached.isModified,
			hasDefaultDrifted,
		};
	});
}

async function savePromptImmediate(id: string, content: string): Promise<void> {
	const def = CORE_PROMPTS.find((p) => p.id === id);
	if (!def) {
		throw new Error(`Unknown prompt ID: ${id}`);
	}

	// Snapshot the bundled hash at save time. This becomes the baseline for
	// future drift detection: if the bundled file changes after the user saves,
	// future getAllPrompts() calls will report hasDefaultDrifted = true.
	const cached = promptCache.get(id);
	const bundledContent = cached?.bundledContent ?? (await readBundledContent(def.filename));
	const bundledHash = cached ? ensureBundledHash(cached) : hashContent(bundledContent);

	await withWriteLock(async () => {
		const customizations = (await loadUserCustomizations()) || { prompts: {} };
		customizations.prompts[id] = {
			content,
			isModified: true,
			modifiedAt: new Date().toISOString(),
			originalHash: bundledHash,
		};
		await saveUserCustomizations(customizations);
	});

	// Update in-memory cache immediately
	promptCache.set(id, {
		content,
		isModified: true,
		bundledContent,
		bundledHash,
		originalHash: bundledHash,
	});

	logger.info(`Saved and applied customization for ${id}`, LOG_CONTEXT);
}

/**
 * Save user's edit to a prompt. Updates both disk and in-memory cache immediately.
 */
export async function savePrompt(id: string, content: string): Promise<void> {
	await waitForPromptsReady();
	await savePromptImmediate(id, content);
}

/**
 * Reset a prompt to bundled default. Updates both disk and in-memory cache immediately.
 * Returns the bundled content for UI confirmation.
 */
export async function resetPrompt(id: string): Promise<string> {
	await waitForPromptsReady();
	const def = CORE_PROMPTS.find((p) => p.id === id);
	if (!def) {
		throw new Error(`Unknown prompt ID: ${id}`);
	}

	// Read bundled content FIRST - verify it's readable before deleting customization
	const bundledContent = await readBundledContent(def.filename);

	// Only remove customization after confirming bundled file is readable
	await withWriteLock(async () => {
		const customizations = await loadUserCustomizations();
		if (customizations?.prompts?.[id]) {
			delete customizations.prompts[id];
			await saveUserCustomizations(customizations);
		}
	});

	// Update in-memory cache immediately
	promptCache.set(id, {
		content: bundledContent,
		isModified: false,
		bundledContent,
		bundledHash: undefined,
		originalHash: undefined,
	});

	logger.info(`Reset and applied bundled default for ${id}`, LOG_CONTEXT);
	return bundledContent;
}

/**
 * Read the current bundled (un-customized) content for a prompt. Used by the
 * "View current default" affordance in the Maestro Prompts UI so users can see
 * what shipped after a drift indicator appears.
 */
export async function getBundledDefault(id: string): Promise<string> {
	await waitForPromptsReady();
	const def = CORE_PROMPTS.find((p) => p.id === id);
	if (!def) {
		throw new Error(`Unknown prompt ID: ${id}`);
	}
	return readBundledContent(def.filename);
}

async function readBundledContent(filename: string): Promise<string> {
	const promptsPath = getBundledPromptsPath();
	return fs.readFile(path.join(promptsPath, filename), 'utf-8');
}

/**
 * Check if prompts have been initialized.
 */
export function arePromptsInitialized(): boolean {
	return initialized;
}

/**
 * Get all prompt IDs.
 */
export function getAllPromptIds(): string[] {
	return CORE_PROMPTS.map((p) => p.id);
}

/**
 * Get the platform-resolved path to the prompts directory.
 */
export function getPromptsPath(): string {
	return getBundledPromptsPath();
}

/**
 * List all .md files in the prompts directory, including user-added files
 * that aren't in the catalog. Returns objects with name (without .md) and
 * whether the file is a registered catalog prompt.
 */
export async function listPromptFiles(): Promise<
	Array<{ name: string; filename: string; isCatalog: boolean }>
> {
	const promptsPath = getBundledPromptsPath();
	const catalogFilenames = new Set(CORE_PROMPTS.map((p) => p.filename));

	try {
		const entries = await fs.readdir(promptsPath);
		return entries
			.filter((f) => f.endsWith('.md'))
			.sort()
			.map((filename) => ({
				name: filename.replace(/\.md$/, ''),
				filename,
				isCatalog: catalogFilenames.has(filename),
			}));
	} catch (error) {
		logger.error(`Failed to list prompt files from ${promptsPath}: ${error}`, LOG_CONTEXT);
		return CORE_PROMPTS.map((p) => ({
			name: p.id,
			filename: p.filename,
			isCatalog: true,
		}));
	}
}

// ============================================================================
// Directive Resolution
// ============================================================================

/**
 * Resolve `{{REF:}}` and `{{INCLUDE:}}` in a prompt. The rules live in the
 * library (`resolvePromptDirectives`) so the CLI and the TUI resolve a prompt
 * exactly as the desktop does; this supplies the cache-aware reads. An include
 * reads the in-memory cache first (customization-aware), then the bundled file.
 */
function resolveDirectives(id: string, content: string): string {
	return resolvePromptDirectives(id, content, {
		bundledPromptsDir: getBundledPromptsPath(),
		readPrompt: (name) => {
			const cached = promptCache.get(name);
			if (cached) return cached.content;
			try {
				return fsSync.readFileSync(path.join(getBundledPromptsPath(), `${name}.md`), 'utf-8');
			} catch {
				return null;
			}
		},
		warn: (message) => logger.warn(message, LOG_CONTEXT),
	});
}
