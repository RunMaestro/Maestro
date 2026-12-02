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
import { atomicWriteFile } from './utils/atomic-json-store';
import { assertSerializedJsonIsSafe } from '../shared/jsonUtils';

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
	commitCommandPromptSync?: CommitCommandPromptSync;
}

export type CommitCommandPromptBaseline = {
	revision: string | null;
	digest: string;
	allowMissing: boolean;
};
export type CommitCommandPromptSync = {
	id: string;
	operation: 'save' | 'reset';
	digest: string;
	baseline: CommitCommandPromptBaseline;
};
export type PrepareCommitPromptSync = (
	content: string,
	committed: CommitCommandPromptSync | undefined
) => CommitCommandPromptSync | undefined;

// ============================================================================
// State
// ============================================================================

interface CacheEntry {
	content: string;
	isModified: boolean;
	bundledHash: string;
	originalHash?: string;
}

const promptCache = new Map<string, CacheEntry>();
let initialized = false;
let committedCommitPromptSync: CommitCommandPromptSync | undefined;

export function getCommittedCommitPromptSync(): CommitCommandPromptSync | undefined {
	return committedCommitPromptSync;
}

function hashContent(content: string): string {
	return crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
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
	const file = getCustomizationsPath();
	const content = JSON.stringify(data, null, 2);
	assertSerializedJsonIsSafe(content, file);
	await atomicWriteFile(file, content, { mode: 0o600, durable: true });
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Initialize all prompts from disk. Called once at app startup.
 * Loads bundled prompts, then overlays user customizations.
 *
 * Throws only when a BUNDLED prompt cannot be read (a broken install) or the customizations file
 * cannot be read at all (permissions, disk). A customizations file that is not valid JSON does
 * not throw: see `recoverUnreadableCustomizations()`.
 */
export async function initializePrompts(): Promise<void> {
	if (initialized) {
		logger.warn('Prompts already initialized, skipping', LOG_CONTEXT);
		return;
	}

	const promptsPath = getBundledPromptsPath();
	const customizations = await loadUserCustomizations();

	logger.info(`Loading ${CORE_PROMPTS.length} prompts from: ${promptsPath}`, LOG_CONTEXT);

	let customizedCount = 0;
	let driftedCount = 0;
	let backfilled = false;
	const workingCustomizations: StoredData = customizations ?? { prompts: {} };

	for (const prompt of CORE_PROMPTS) {
		const filePath = path.join(promptsPath, prompt.filename);

		// Load bundled content
		let bundledContent: string;
		try {
			bundledContent = await fs.readFile(filePath, 'utf-8');
		} catch (error) {
			logger.error(`Failed to load prompt ${prompt.id} from ${filePath}: ${error}`, LOG_CONTEXT);
			throw new Error(`Failed to load required prompt: ${prompt.id}`);
		}

		const bundledHash = hashContent(bundledContent);

		// Check for user customization
		const customPrompt = workingCustomizations.prompts?.[prompt.id];
		const isModified = customPrompt?.isModified ?? false;
		const content = isModified && customPrompt ? customPrompt.content : bundledContent;

		// Backfill legacy customizations (saved before drift tracking existed) with
		// the current bundled hash. Without a baseline we can't detect drift - the
		// honest choice is "treat current bundled state as the baseline going
		// forward" rather than false-flag every legacy entry as drifted.
		let originalHash = customPrompt?.originalHash;
		if (isModified && customPrompt && !originalHash) {
			originalHash = bundledHash;
			customPrompt.originalHash = bundledHash;
			backfilled = true;
		}

		if (isModified) {
			customizedCount++;
			if (originalHash && originalHash !== bundledHash) driftedCount++;
		}
		promptCache.set(prompt.id, { content, isModified, bundledHash, originalHash });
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

	committedCommitPromptSync = workingCustomizations.commitCommandPromptSync;
	initialized = true;
	logger.info(
		`Successfully loaded ${promptCache.size} prompts (${customizedCount} customized, ${driftedCount} drifted)`,
		LOG_CONTEXT
	);
}

/**
 * Get a prompt by ID. Resolves {{INCLUDE:name}} (full inline) and {{REF:name}}
 * (pointer-style stub) directives in the content.
 * A replacement previews a proposed edit through the same resolver without changing the cache.
 */
export function getPrompt(id: string, replacement?: { id: string; content: string }): string {
	if (!initialized) {
		throw new Error('Prompts not initialized. Call initializePrompts() first.');
	}

	const cached = promptCache.get(id);
	if (!cached) {
		throw new Error(`Unknown prompt ID: ${id}`);
	}

	return resolveDirectives(
		id,
		replacement?.id === id ? replacement.content : cached.content,
		replacement
	);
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
			cached.isModified && !!cached.originalHash && cached.originalHash !== cached.bundledHash;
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

/**
 * Save user's edit to a prompt. Updates both disk and in-memory cache immediately.
 * The optional callback supplies a /commit receipt to publish with this prompt edit.
 */
export async function savePrompt(
	id: string,
	content: string,
	beforeWrite?: PrepareCommitPromptSync
): Promise<void> {
	const def = CORE_PROMPTS.find((p) => p.id === id);
	if (!def) {
		throw new Error(`Unknown prompt ID: ${id}`);
	}

	// Snapshot the bundled hash at save time. This becomes the baseline for
	// future drift detection: if the bundled file changes after the user saves,
	// future getAllPrompts() calls will report hasDefaultDrifted = true.
	const cached = promptCache.get(id);
	const bundledHash = cached?.bundledHash ?? hashContent(await readBundledContent(def.filename));

	await withWriteLock(async () => {
		const customizations: StoredData = (await loadUserCustomizations()) ?? { prompts: {} };
		const intent = beforeWrite?.(content, customizations.commitCommandPromptSync);
		if (intent) customizations.commitCommandPromptSync = intent;
		customizations.prompts[id] = {
			content,
			isModified: true,
			modifiedAt: new Date().toISOString(),
			originalHash: bundledHash,
		};
		await saveUserCustomizations(customizations);
		committedCommitPromptSync = customizations.commitCommandPromptSync;
		promptCache.set(id, { content, isModified: true, bundledHash, originalHash: bundledHash });
	});

	logger.info(`Saved and applied customization for ${id}`, LOG_CONTEXT);
}

/**
 * Reset a prompt to bundled default. Updates both disk and in-memory cache immediately.
 * Supplies the bundled replacement to beforeWrite even on a repeat reset, then returns that content.
 */
export async function resetPrompt(
	id: string,
	beforeWrite?: PrepareCommitPromptSync
): Promise<string> {
	const def = CORE_PROMPTS.find((p) => p.id === id);
	if (!def) {
		throw new Error(`Unknown prompt ID: ${id}`);
	}

	// Read bundled content FIRST - verify it's readable before deleting customization
	const bundledContent = await readBundledContent(def.filename);

	// Only remove customization after confirming bundled file is readable
	await withWriteLock(async () => {
		const customizations: StoredData = (await loadUserCustomizations()) ?? { prompts: {} };
		const intent = beforeWrite?.(bundledContent, customizations.commitCommandPromptSync);
		if (intent) customizations.commitCommandPromptSync = intent;
		const hadCustomization = Boolean(customizations.prompts?.[id]);
		if (hadCustomization) {
			delete customizations.prompts[id];
		}
		if (hadCustomization || intent) {
			await saveUserCustomizations(customizations);
		}
		committedCommitPromptSync = customizations.commitCommandPromptSync;
		promptCache.set(id, {
			content: bundledContent,
			isModified: false,
			bundledHash: hashContent(bundledContent),
			originalHash: undefined,
		});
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
function resolveDirectives(
	id: string,
	content: string,
	replacement?: { id: string; content: string }
): string {
	return resolvePromptDirectives(id, content, {
		bundledPromptsDir: getBundledPromptsPath(),
		readPrompt: (name) => {
			if (replacement?.id === name) return replacement.content;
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
