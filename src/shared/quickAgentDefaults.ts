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
