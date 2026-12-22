import path from 'path';
import { encodeClaudeProjectPath, expandTilde } from '../../pathUtils';
import { sha256Hex } from '../grok/host-seams';

/**
 * Where Qwen Code keeps one project's managed auto-memory, following Qwen Code
 * 0.30.9's own rules (`getAutoMemoryRoot()`, `getMemoryBaseDir()` and
 * `getProjectKey()` in its core bundle):
 *
 *   1. `QWEN_CODE_MEMORY_LOCAL=1`: `<project>/.qwen/memory/`, inside the repo.
 *   2. Otherwise `<base>/projects/<key>/memory/`, where `<base>` is
 *      `QWEN_CODE_MEMORY_BASE_DIR`, else the runtime dir (`QWEN_RUNTIME_DIR`,
 *      else `QWEN_HOME`, else `~/.qwen`).
 *
 * `<key>` is the project path with every non-alphanumeric character replaced by
 * '-' (lowercased first on Windows), cut to 120 characters, then '-' and the
 * first 16 hex characters of the SHA-256 of the path (also lowercased on
 * Windows). Qwen Code releases before the hash (0.26.x) used the bare encoded
 * path, and keyed by the git root rather than the folder, so a store only an
 * older release wrote is still found under that key.
 *
 * The folder holds a runtime-generated `MEMORY.md` index, one markdown file per
 * entry, and `pinned/` and `archive/` subfolders. `meta.json` and
 * `extract-cursor.json` sit beside it, outside the store.
 *
 * Not followed: `advanced.runtimeOutputDir` in Qwen's settings files, and a
 * worktree Qwen created itself, which it binds to the main checkout's store.
 */
export interface QwenMemoryInput {
	/** The folder the agent runs Qwen in (Qwen's project root). */
	projectRoot: string;
	/** `QWEN_CODE_MEMORY_BASE_DIR` as the agent's Qwen process sees it. */
	memoryBaseDir?: string;
	/** `QWEN_CODE_MEMORY_LOCAL`; only `1` turns the in-repo store on. */
	memoryLocal?: string;
	/** `QWEN_RUNTIME_DIR`. */
	runtimeDir?: string;
	/** `QWEN_HOME`. */
	qwenHome?: string;
	homeDir: string;
	platform: NodeJS.Platform;
	/** Whether a path exists, to find a store an older Qwen release wrote. */
	exists: (p: string) => boolean;
}

/** Longest encoded-path prefix Qwen keeps in a project key. */
const MAX_PROJECT_KEY_PREFIX = 120;
/** Hex characters of the path digest Qwen appends to a project key. */
const PROJECT_KEY_HASH_LENGTH = 16;

/** Qwen folds case on Windows before it encodes or hashes a project path. */
function foldForPlatform(projectRoot: string, platform: NodeJS.Platform): string {
	const resolved = path.resolve(projectRoot);
	return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** The bare encoded project path, the key Qwen Code used before 0.30. */
export function qwenLegacyProjectKey(projectRoot: string, platform: NodeJS.Platform): string {
	return encodeClaudeProjectPath(foldForPlatform(projectRoot, platform));
}

/** The folder name Qwen Code keys a project's store by under `<base>/projects/`. */
export function qwenProjectKey(projectRoot: string, platform: NodeJS.Platform): string {
	const folded = foldForPlatform(projectRoot, platform);
	const prefix = encodeClaudeProjectPath(folded).slice(0, MAX_PROJECT_KEY_PREFIX) || 'root';
	return `${prefix}-${sha256Hex(folded).slice(0, PROJECT_KEY_HASH_LENGTH)}`;
}

/** The project store under a memory base dir, as current Qwen Code writes it. */
export function qwenProjectMemoryDir(
	memoryBaseDir: string,
	projectRoot: string,
	platform: NodeJS.Platform
): string {
	return path.join(memoryBaseDir, 'projects', qwenProjectKey(projectRoot, platform), 'memory');
}

function resolveConfigured(value: string, relativeTo: string, homeDir: string): string {
	return path.resolve(relativeTo, expandTilde(value.trim(), homeDir));
}

/** The base dir Qwen puts `projects/` under (see the order above). */
export function resolveQwenMemoryBaseDir(input: QwenMemoryInput): string {
	const { projectRoot, homeDir } = input;
	if (input.memoryBaseDir) return resolveConfigured(input.memoryBaseDir, projectRoot, homeDir);
	if (input.runtimeDir) return resolveConfigured(input.runtimeDir, projectRoot, homeDir);
	if (input.qwenHome) return resolveConfigured(input.qwenHome, projectRoot, homeDir);
	return path.join(homeDir, '.qwen');
}

/** The nearest folder at or above `start` holding `.git`, as Qwen's `findGitRoot()`. */
function findGitRoot(start: string, exists: (p: string) => boolean): string | undefined {
	let current = path.resolve(start);
	for (;;) {
		if (exists(path.join(current, '.git'))) return current;
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * The project store an agent's Qwen process reads. The current key wins when its
 * folder exists or no older one does; otherwise the store an older release wrote.
 */
export function resolveQwenProjectMemoryDir(input: QwenMemoryInput): string {
	const { projectRoot, platform, exists } = input;
	if (input.memoryLocal?.trim() === '1') {
		return path.join(path.resolve(projectRoot), '.qwen', 'memory');
	}
	const base = resolveQwenMemoryBaseDir(input);
	const current = qwenProjectMemoryDir(base, projectRoot, platform);
	if (exists(current)) return current;

	const gitRoot = findGitRoot(projectRoot, exists);
	const legacyRoots = gitRoot ? [projectRoot, gitRoot] : [projectRoot];
	for (const root of legacyRoots) {
		const legacy = path.join(base, 'projects', qwenLegacyProjectKey(root, platform), 'memory');
		if (exists(legacy)) return legacy;
	}
	return current;
}
