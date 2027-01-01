/**
 * Pure helpers for Quick Agent creation:
 * - Default base working folder (`~/Maestro`)
 * - Auto-deriving a clean agent name and working directory slug from an initial
 *   prompt (or a numbered fallback when no prompt is entered), avoiding
 *   collisions with existing agents.
 */

export const DEFAULT_WORKING_FOLDER = '~/Maestro';

const MAX_NAME_CHARS = 36;
const MAX_SLUG_CHARS = 40;

export interface ExistingSessionLike {
	name: string;
	cwd?: string;
	fullPath?: string;
	projectRoot?: string;
}

export interface QuickAgentDerivation {
	name: string;
	slug: string;
	workingDir: string;
}

/** Normalize a base working folder path, stripping trailing slashes. */
export function normalizeBaseWorkingFolder(raw: string | undefined | null): string {
	const trimmed = (raw ?? '').trim();
	if (!trimmed) return DEFAULT_WORKING_FOLDER;
	if (trimmed === '/' || trimmed === '~') return trimmed;
	return trimmed.replace(/[/\\]+$/, '');
}

/** Join a base folder and child directory segment using the base's separator. */
export function joinWorkingDir(baseFolder: string, childName: string): string {
	const normalizedBase = normalizeBaseWorkingFolder(baseFolder);
	const sep = normalizedBase.includes('\\') && !normalizedBase.includes('/') ? '\\' : '/';
	if (normalizedBase === '/' || normalizedBase === '\\') {
		return `${normalizedBase}${childName}`;
	}
	return `${normalizedBase}${sep}${childName}`;
}

/** Turn arbitrary text into a clean, filesystem-safe directory slug. */
export function slugifyAgentFolder(text: string): string {
	const ascii = text
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, MAX_SLUG_CHARS)
		.replace(/-+$/, '');
	return ascii;
}

/** Extract a concise display name from the first line/sentence of a prompt. */
export function deriveAgentNameFromPrompt(prompt: string): string {
	const firstLine = prompt
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstLine) return '';

	// Strip leading markdown/list markers and collapse whitespace.
	const cleaned = firstLine
		.replace(/^[-*#>\d.)\s]+/, '')
		.replace(/\s+/g, ' ')
		.trim();
	if (!cleaned) return '';

	if (cleaned.length <= MAX_NAME_CHARS) {
		return cleaned.replace(/[.!?:;,\s]+$/, '') || cleaned;
	}

	// Trim cleanly on a word boundary when possible.
	const slice = cleaned.slice(0, MAX_NAME_CHARS);
	const lastSpace = slice.lastIndexOf(' ');
	const shortened = lastSpace >= 12 ? slice.slice(0, lastSpace) : slice;
	return shortened.replace(/[.!?:;,\s]+$/, '') || shortened;
}

function normalizePathForCompare(dir: string, homeDir?: string): string {
	let p = dir.trim();
	if (homeDir) {
		if (p === '~') p = homeDir;
		else if (p.startsWith('~/')) p = `${homeDir}${p.slice(1)}`;
	}
	return p.replace(/[/\\]+$/, '').toLowerCase();
}

/**
 * Derive a unique agent name and auto-created working directory inside
 * `baseWorkingFolder` for a quick-started agent.
 */
export function deriveQuickAgentDefaults(params: {
	prompt: string;
	baseWorkingFolder?: string;
	existingSessions: readonly ExistingSessionLike[];
	homeDir?: string;
}): QuickAgentDerivation {
	const baseFolder = normalizeBaseWorkingFolder(params.baseWorkingFolder);
	const existingNames = new Set(params.existingSessions.map((s) => s.name.trim().toLowerCase()));
	const existingPaths = new Set<string>();
	for (const session of params.existingSessions) {
		for (const candidate of [session.cwd, session.fullPath, session.projectRoot]) {
			if (candidate) {
				existingPaths.add(normalizePathForCompare(candidate, params.homeDir));
			}
		}
	}

	const promptName = deriveAgentNameFromPrompt(params.prompt);
	let name: string;
	let baseSlug: string;

	if (promptName) {
		name = promptName;
		let suffix = 2;
		while (existingNames.has(name.toLowerCase())) {
			name = `${promptName} (${suffix})`;
			suffix += 1;
		}
		baseSlug = slugifyAgentFolder(promptName) || 'agent';
	} else {
		let index = 1;
		while (
			existingNames.has(`agent ${index}`) ||
			existingPaths.has(
				normalizePathForCompare(joinWorkingDir(baseFolder, `agent-${index}`), params.homeDir)
			)
		) {
			index += 1;
		}
		name = `Agent ${index}`;
		baseSlug = `agent-${index}`;
	}

	let slug = baseSlug;
	let workingDir = joinWorkingDir(baseFolder, slug);
	let dirSuffix = 2;
	while (existingPaths.has(normalizePathForCompare(workingDir, params.homeDir))) {
		slug = `${baseSlug}-${dirSuffix}`;
		workingDir = joinWorkingDir(baseFolder, slug);
		dirSuffix += 1;
	}

	return { name, slug, workingDir };
}

export interface AgentWorkspaceSuggestionRequest {
	prompt: string;
	agentType: string;
	baseWorkingFolder: string;
	existingSessions: Array<{ name: string; cwd?: string }>;
}

export interface AgentWorkspaceSuggestionResult {
	name: string;
	workingDir: string;
	matchedExisting: boolean;
	source: 'ai' | 'fallback';
}

export interface ExistingWorkspaceMatchRequest {
	prompt: string;
	baseWorkingFolder: string;
	existingSessions: Array<{ name: string; cwd?: string }>;
}

/**
 * Synchronously match a prompt against known local folder paths in <1ms.
 * Normalizes folder basenames (e.g. `corva-web-frontend` -> `corva web frontend`)
 * and checks for whole-word matches in the prompt, preferring the longest match.
 */
export function matchExistingFolderFromPrompt(
	prompt: string,
	candidateFolders: readonly string[]
): string | null {
	const normalizedPrompt = ` ${prompt
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, ' ')
		.trim()} `;
	if (normalizedPrompt.trim().length < 3) return null;

	let bestPath: string | null = null;
	let bestLen = 0;

	for (const folderPath of candidateFolders) {
		const trimmed = folderPath.replace(/[/\\]+$/, '');
		const basename = trimmed.split(/[/\\]/).pop() ?? '';
		const normalizedBase = basename
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, ' ')
			.trim();
		// Skip tiny/generic names (e.g. "app", "src", "api", "ui") to avoid false positives.
		if (normalizedBase.length < 4) continue;
		if (normalizedPrompt.includes(` ${normalizedBase} `) && normalizedBase.length > bestLen) {
			bestLen = normalizedBase.length;
			bestPath = folderPath;
		}
	}

	return bestPath;
}

const MAX_AI_NAME_CHARS = 48;

/**
 * Build the compact single-turn prompt sent to the ephemeral naming agent so it
 * chooses a crisp agent name and either matches an existing project directory or
 * produces a clean short folder slug inside `baseWorkingFolder`.
 */
export function buildWorkspaceSuggestionPrompt(params: {
	prompt: string;
	baseWorkingFolder: string;
	candidateFolders: readonly string[];
	existingNames: readonly string[];
}): string {
	const folderLines =
		params.candidateFolders.length > 0
			? params.candidateFolders.map((p) => `- ${p}`).join('\n')
			: '(none)';
	const nameLines = params.existingNames.length > 0 ? params.existingNames.join(', ') : '(none)';

	return [
		'You are naming a new coding agent workspace based on the user prompt.',
		'Reply with ONLY a single-line JSON object and no markdown fences or extra commentary:',
		'{"name":"<2-4 word title>","folder":"<short-kebab-slug>","existingPath":null}',
		'',
		'Rules:',
		'1. "name" must be a crisp, natural 2-4 word title (max 40 chars) summarizing the project or task (e.g. "Corva Web Frontend Test", "Budget Tracker App"). Never truncate mid-sentence or copy raw filler words.',
		'2. If the user prompt clearly refers to one of the Existing Folders listed below, set "existingPath" to that exact full path verbatim and set "folder" to its basename.',
		'3. Otherwise set "existingPath" to null and set "folder" to a clean, short 1-3 word lowercase kebab-case slug (e.g. "corva-web-frontend", "budget-tracker") for a new directory under the Base Working Folder.',
		'4. Do not reuse an existing agent name verbatim; add a short task qualifier if needed.',
		'',
		`Base Working Folder: ${params.baseWorkingFolder}`,
		`Existing Agent Names: ${nameLines}`,
		'Existing Folders:',
		folderLines,
		'',
		'User Prompt:',
		params.prompt.slice(0, 1500),
	].join('\n');
}

function stripAnsiBasic(text: string): string {
	return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '');
}

/**
 * Extract candidate JSON objects from raw agent text (including fenced blocks
 * or prose-wrapped responses) and return the last valid workspace suggestion.
 */
function extractSuggestionObject(
	raw: string
): { name?: unknown; folder?: unknown; existingPath?: unknown } | null {
	const cleaned = stripAnsiBasic(raw).trim();
	if (!cleaned) return null;

	// Fast path: whole text or fenced block is JSON.
	const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const directCandidates = [fenceMatch ? fenceMatch[1].trim() : cleaned];
	for (const candidate of directCandidates) {
		try {
			const parsed = JSON.parse(candidate);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				if ('name' in parsed || 'folder' in parsed || 'existingPath' in parsed) {
					return parsed as { name?: unknown; folder?: unknown; existingPath?: unknown };
				}
			}
		} catch {
			// Fall through to balanced brace scan.
		}
	}

	// Scan for `{ ... }` substrings containing `"name"` (preferring the last one,
	// since stream/chat transcripts may echo instructions or earlier text).
	let found: { name?: unknown; folder?: unknown; existingPath?: unknown } | null = null;
	for (let i = 0; i < cleaned.length; i++) {
		if (cleaned[i] !== '{') continue;
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let j = i; j < cleaned.length; j++) {
			const ch = cleaned[j];
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === '\\') escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') inString = true;
			else if (ch === '{') depth++;
			else if (ch === '}') {
				depth--;
				if (depth === 0) {
					const slice = cleaned.slice(i, j + 1);
					if (slice.includes('"name"')) {
						try {
							const parsed = JSON.parse(slice);
							if (
								parsed &&
								typeof parsed === 'object' &&
								!Array.isArray(parsed) &&
								typeof parsed.name === 'string'
							) {
								found = parsed as { name?: unknown; folder?: unknown; existingPath?: unknown };
							}
						} catch {
							// Keep scanning.
						}
					}
					break;
				}
			}
		}
	}
	return found;
}

/**
 * Parse and validate an AI workspace suggestion against known candidate folders
 * and existing sessions. Returns `null` if the output cannot be parsed into a
 * usable suggestion (so callers can fall back cleanly).
 */
export function parseAgentWorkspaceSuggestion(
	rawOutput: string,
	params: {
		baseWorkingFolder: string;
		candidateFolders: readonly string[];
		existingSessions: readonly ExistingSessionLike[];
		homeDir?: string;
	}
): AgentWorkspaceSuggestionResult | null {
	const parsed = extractSuggestionObject(rawOutput);
	if (!parsed) return null;

	const rawName = typeof parsed.name === 'string' ? parsed.name : '';
	const cleanName = rawName
		.replace(/[\r\n]+/g, ' ')
		.replace(/^["'`\-\s*]+|["'`\s]+$/g, '')
		.replace(/\s+/g, ' ')
		.slice(0, MAX_AI_NAME_CHARS)
		.trim();
	if (!cleanName || cleanName.length < 2) return null;

	// Deduplicate agent name against existing sessions.
	const existingNames = new Set(params.existingSessions.map((s) => s.name.trim().toLowerCase()));
	let finalName = cleanName;
	let nameSuffix = 2;
	while (existingNames.has(finalName.toLowerCase())) {
		finalName = `${cleanName} (${nameSuffix})`;
		nameSuffix += 1;
	}

	// Build normalized lookup of scanned candidate folders so we only accept an
	// existing path that actually exists on disk (never a hallucinated path).
	const candidateMap = new Map<string, string>();
	for (const candidate of params.candidateFolders) {
		candidateMap.set(normalizePathForCompare(candidate, params.homeDir), candidate);
	}

	if (typeof parsed.existingPath === 'string' && parsed.existingPath.trim()) {
		const matched = candidateMap.get(normalizePathForCompare(parsed.existingPath, params.homeDir));
		if (matched) {
			return {
				name: finalName,
				workingDir: matched,
				matchedExisting: true,
				source: 'ai',
			};
		}
	}

	const rawFolder = typeof parsed.folder === 'string' ? parsed.folder : '';
	const baseSlug = slugifyAgentFolder(rawFolder) || slugifyAgentFolder(finalName) || 'agent';

	// Also check if the chosen slug directly matches an immediate child folder of
	// `baseWorkingFolder` in `candidateFolders`.
	const baseFolder = normalizeBaseWorkingFolder(params.baseWorkingFolder);
	const directCandidate = candidateMap.get(
		normalizePathForCompare(joinWorkingDir(baseFolder, baseSlug), params.homeDir)
	);
	if (directCandidate) {
		return {
			name: finalName,
			workingDir: directCandidate,
			matchedExisting: true,
			source: 'ai',
		};
	}

	const existingPaths = new Set<string>();
	for (const session of params.existingSessions) {
		for (const candidate of [session.cwd, session.fullPath, session.projectRoot]) {
			if (candidate) {
				existingPaths.add(normalizePathForCompare(candidate, params.homeDir));
			}
		}
	}

	let slug = baseSlug;
	let workingDir = joinWorkingDir(baseFolder, slug);
	let dirSuffix = 2;
	while (existingPaths.has(normalizePathForCompare(workingDir, params.homeDir))) {
		slug = `${baseSlug}-${dirSuffix}`;
		workingDir = joinWorkingDir(baseFolder, slug);
		dirSuffix += 1;
	}

	return {
		name: finalName,
		workingDir,
		matchedExisting: false,
		source: 'ai',
	};
}
