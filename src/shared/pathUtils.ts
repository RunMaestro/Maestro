/**
 * Shared path and version utility functions
 *
 * This module provides utilities used across multiple parts of the application.
 *
 * Consolidates duplicated logic from:
 * - agent-detector.ts (expandTilde, detectNodeVersionManagerBinPaths)
 * - ssh-command-builder.ts (expandPath)
 * - ssh-config-parser.ts (expandPath)
 * - ssh-remote-manager.ts (expandPath)
 * - process-manager.ts (inline tilde expansion, detectNodeVersionManagerPaths)
 * - update-checker.ts (version comparison)
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { isWindows } from './platformDetection';

/**
 * Expand tilde (~) to home directory in paths.
 *
 * Node.js fs functions don't understand shell tilde expansion,
 * so this function provides consistent tilde handling across the codebase.
 *
 * @param filePath - Path that may start with ~ or ~/
 * @param homeDir - Optional custom home directory (for testing/dependency injection)
 * @returns Expanded absolute path with ~ replaced by home directory
 *
 * @example
 * ```typescript
 * expandTilde('~/.ssh/id_rsa')   // '/Users/username/.ssh/id_rsa'
 * expandTilde('~')               // '/Users/username'
 * expandTilde('/absolute/path') // '/absolute/path' (unchanged)
 * expandTilde('~/config', '/custom/home') // '/custom/home/config'
 * ```
 */
export function expandTilde(filePath: string, homeDir?: string): string {
	if (!filePath) {
		return filePath;
	}

	const home = homeDir ?? os.homedir();

	if (filePath === '~') {
		return home;
	}

	if (filePath.startsWith('~/')) {
		// Use POSIX path separator for consistency, especially for SSH remote paths
		return `${home}/${filePath.slice(2)}`;
	}

	return filePath;
}

/**
 * Encode a project path the same way Claude Code does.
 * Claude replaces all non-alphanumeric characters with '-'.
 * See: https://github.com/RunMaestro/Maestro/issues/348
 *
 * Trailing separators are stripped first. Claude Code encodes its own resolved
 * cwd, which never carries one, but an agent's projectRoot can be saved with a
 * trailing slash (e.g. "/path/to/repo/"). Encoding that verbatim yields a
 * "...-repo-" directory that never exists, so every lookup silently comes back
 * empty. See: https://github.com/RunMaestro/Maestro/issues/1409
 *
 * A name longer than {@link CLAUDE_PROJECT_DIR_MAX} is cut there and given `-` and a hash of
 * the path, as Claude Code 2.1.353 names it (measured: a 311-character cwd).
 */
export function encodeClaudeProjectPath(projectPath: string): string {
	const trimmed = stripTrailingSeparators(projectPath);
	const encoded = trimmed.replace(/[^a-zA-Z0-9]/g, '-');
	if (encoded.length <= CLAUDE_PROJECT_DIR_MAX) return encoded;
	return `${encoded.slice(0, CLAUDE_PROJECT_DIR_MAX)}-${claudeProjectPathHash(trimmed)}`;
}

/** The longest project folder name Claude Code writes in full. */
export const CLAUDE_PROJECT_DIR_MAX = 200;

/** Claude Code's hash for a long project path: a 32-bit string hash, its magnitude in base 36. */
function claudeProjectPathHash(projectPath: string): string {
	let hash = 0;
	for (let i = 0; i < projectPath.length; i++) {
		hash = (hash << 5) - hash + projectPath.charCodeAt(i);
		hash |= 0;
	}
	return Math.abs(hash).toString(36);
}

/**
 * Remove trailing '/' or '\\' separators from a path, leaving filesystem roots
 * ("/" and "C:\\") untouched since trimming those yields "" or a bare drive letter.
 */
function stripTrailingSeparators(filePath: string): string {
	const trimmed = filePath.replace(/[/\\]+$/, '');
	if (trimmed === '' || /^[a-zA-Z]:$/.test(trimmed)) return filePath;
	return trimmed;
}

const MISSING_PATH_COMPONENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

function walkRealpathThroughAncestor(startPath: string, strictMissingOnly: boolean): string | null {
	let current = startPath;
	const rest: string[] = [];
	const maxSteps = strictMissingOnly ? 64 : Number.POSITIVE_INFINITY;
	for (let i = 0; i < maxSteps; i++) {
		try {
			const real = fs.realpathSync.native(current);
			return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
		} catch (err) {
			if (strictMissingOnly) {
				const code = (err as { code?: unknown } | null)?.code;
				if (typeof code !== 'string' || !MISSING_PATH_COMPONENT_CODES.has(code)) {
					return null;
				}
				try {
					fs.lstatSync(current);
					// An entry exists at `current` (e.g., a dangling symlink or a symlink
					// whose target traverses a non-directory) yet realpath could not resolve
					// it. Fail closed instead of climbing past the unresolved entry.
					return null;
				} catch (lstatErr) {
					const lstatCode = (lstatErr as { code?: unknown } | null)?.code;
					if (typeof lstatCode !== 'string' || !MISSING_PATH_COMPONENT_CODES.has(lstatCode)) {
						return null;
					}
				}
			}
			const parent = path.dirname(current);
			if (parent === current) return null;
			rest.push(path.basename(current));
			current = parent;
		}
	}
	return null;
}

/**
 * Resolve symlinks through the nearest existing ancestor (sync), so a path that is not created yet resolves
 * to where it would land. `p` unchanged when nothing on it resolves.
 *
 * It calls `fs.realpathSync.native`, never the JS `fs.realpathSync`: only the native one returns the on-disk
 * case on macOS, where the file system is case-insensitive. The main process's real-path containment
 * helpers (`src/main/utils/real-path-containment.ts`) and the memory-folder check in
 * `src/shared/maestro-lib/translation/memory.ts` both judge a path through it.
 */
export function realpathThroughAncestor(p: string): string {
	return walkRealpathThroughAncestor(p, false) ?? p;
}

/**
 * Strict variant of {@link realpathThroughAncestor} that normalizes via `path.resolve(p)`
 * and walks upward ONLY when each unresolved component is confirmed absent (`ENOENT` or
 * `ENOTDIR` from both `fs.realpathSync.native` and `fs.lstatSync`). Existing entries that
 * cannot be resolved (such as dangling symlinks or symlinks traversing a non-directory),
 * inconclusive filesystem errors (`EACCES`, `ELOOP`, `EIO`, etc.), reaching the filesystem
 * root without resolving, or exceeding the traversal cap fail closed by returning `null`.
 */
export function realpathThroughAncestorStrict(p: string): string | null {
	return walkRealpathThroughAncestor(path.resolve(p), true);
}

/**
 * Split a version string into its numeric part and optional pre-release suffix.
 *
 * @param version - Cleaned version string (no 'v' prefix), e.g., "0.15.0-rc.1"
 * @returns Tuple of [numericPart, prereleaseTag | undefined]
 *
 * @example
 * ```typescript
 * splitVersionParts('0.15.0')       // ['0.15.0', undefined]
 * splitVersionParts('0.15.0-rc.1')  // ['0.15.0', 'rc.1']
 * ```
 */
function splitVersionParts(version: string): [string, string | undefined] {
	const dashIndex = version.indexOf('-');
	if (dashIndex === -1) return [version, undefined];
	return [version.substring(0, dashIndex), version.substring(dashIndex + 1)];
}

/**
 * Compare two version strings following semver pre-release rules.
 *
 * Returns: 1 if a > b, -1 if a < b, 0 if equal.
 * Handles versions with or without 'v' prefix, and pre-release suffixes.
 *
 * Per semver: a pre-release version has lower precedence than the same
 * version without a pre-release suffix (e.g., 0.15.0-rc.1 < 0.15.0).
 * When both versions have pre-release suffixes with the same numeric base,
 * they are compared lexically.
 *
 * @param a - First version string
 * @param b - Second version string
 * @returns 1 if a > b, -1 if a < b, 0 if equal
 *
 * @example
 * ```typescript
 * compareVersions('v22.0.0', 'v20.0.0')        // 1 (a > b)
 * compareVersions('v18.0.0', 'v20.0.0')        // -1 (a < b)
 * compareVersions('v20.0.0', 'v20.0.0')        // 0 (equal)
 * compareVersions('0.15.0-rc.1', '0.15.0')     // -1 (prerelease < stable)
 * compareVersions('0.15.0', '0.15.0-rc.1')     // 1 (stable > prerelease)
 * compareVersions('0.15.0-rc.1', '0.15.0-rc.2') // -1 (rc.1 < rc.2)
 *
 * // For descending sort (highest first):
 * versions.sort((a, b) => compareVersions(b, a))
 *
 * // For ascending sort (lowest first):
 * versions.sort(compareVersions)
 * ```
 */
export function compareVersions(a: string, b: string): number {
	const cleanA = a.replace(/^v/, '');
	const cleanB = b.replace(/^v/, '');

	const [numA, preA] = splitVersionParts(cleanA);
	const [numB, preB] = splitVersionParts(cleanB);

	const partsA = numA.split('.').map((n) => parseInt(n, 10) || 0);
	const partsB = numB.split('.').map((n) => parseInt(n, 10) || 0);

	const maxLength = Math.max(partsA.length, partsB.length);

	for (let i = 0; i < maxLength; i++) {
		const na = partsA[i] || 0;
		const nb = partsB[i] || 0;

		if (na > nb) return 1;
		if (na < nb) return -1;
	}

	// Numeric parts are equal - apply semver pre-release rules:
	// A version without a pre-release suffix has higher precedence
	if (!preA && preB) return 1; // 0.15.0 > 0.15.0-rc.1
	if (preA && !preB) return -1; // 0.15.0-rc.1 < 0.15.0
	if (!preA && !preB) return 0; // both stable, equal

	// Both have pre-release suffixes - apply semver 2.0.0 §11.4 precedence:
	// compare dot-separated identifiers left-to-right; numeric identifiers compare
	// numerically and sort below alphanumeric ones; a shorter list sorts lower.
	const idsA = preA!.split('.');
	const idsB = preB!.split('.');
	const minLen = Math.min(idsA.length, idsB.length);
	const numericRe = /^\d+$/;
	for (let i = 0; i < minLen; i++) {
		const idA = idsA[i];
		const idB = idsB[i];
		if (idA === idB) continue;
		const aIsNum = numericRe.test(idA);
		const bIsNum = numericRe.test(idB);
		if (aIsNum && bIsNum) {
			const na = Number(idA);
			const nb = Number(idB);
			if (na !== nb) return na < nb ? -1 : 1;
		} else if (aIsNum !== bIsNum) {
			return aIsNum ? -1 : 1;
		} else {
			return idA < idB ? -1 : 1;
		}
	}
	if (idsA.length !== idsB.length) {
		return idsA.length < idsB.length ? -1 : 1;
	}
	return 0;
}

/**
 * Detect Node version manager bin paths on Unix systems (macOS/Linux).
 *
 * Checks for nvm, fnm, volta, mise, and asdf installations and returns their bin paths.
 * These paths are needed to find npm-installed CLIs (codex, claude, gemini, etc.) when
 * launched from GUI applications (Electron) that don't inherit shell PATH configuration.
 *
 * @returns Array of existing bin paths from detected version managers, sorted with newest versions first
 *
 * @example
 * ```typescript
 * const binPaths = detectNodeVersionManagerBinPaths();
 * // ['/Users/user/.nvm/versions/node/v22.10.0/bin', '/Users/user/.volta/bin', ...]
 * ```
 */
export function detectNodeVersionManagerBinPaths(): string[] {
	if (isWindows()) {
		return []; // Windows has different version manager paths handled elsewhere
	}

	const home = os.homedir();
	const detectedPaths: string[] = [];

	// nvm: Check for ~/.nvm and find installed node versions
	const nvmDir = process.env.NVM_DIR || path.join(home, '.nvm');
	if (fs.existsSync(nvmDir)) {
		// Check nvm/current symlink first (preferred)
		const nvmCurrentBin = path.join(nvmDir, 'current', 'bin');
		if (fs.existsSync(nvmCurrentBin)) {
			detectedPaths.push(nvmCurrentBin);
		}

		// Also check all installed versions
		const versionsDir = path.join(nvmDir, 'versions', 'node');
		if (fs.existsSync(versionsDir)) {
			try {
				const versions = fs.readdirSync(versionsDir).filter((v) => v.startsWith('v'));
				// Sort versions descending to check newest first
				versions.sort((a, b) => compareVersions(b, a));
				for (const version of versions) {
					const versionBin = path.join(versionsDir, version, 'bin');
					if (fs.existsSync(versionBin) && !detectedPaths.includes(versionBin)) {
						detectedPaths.push(versionBin);
					}
				}
			} catch {
				// Ignore errors reading versions directory
			}
		}
	}

	// fnm: Fast Node Manager
	// - macOS: ~/Library/Application Support/fnm (default) or ~/.fnm
	// - Linux: ~/.local/share/fnm (default) or ~/.fnm
	const fnmPaths = [
		path.join(home, 'Library', 'Application Support', 'fnm'), // macOS default
		path.join(home, '.local', 'share', 'fnm'), // Linux default
		path.join(home, '.fnm'), // Legacy/custom location
	];
	for (const fnmDir of fnmPaths) {
		if (fs.existsSync(fnmDir)) {
			// fnm uses aliases/current or node-versions/<version>
			const fnmCurrentBin = path.join(fnmDir, 'aliases', 'default', 'bin');
			if (fs.existsSync(fnmCurrentBin)) {
				detectedPaths.push(fnmCurrentBin);
			}

			const fnmNodeVersions = path.join(fnmDir, 'node-versions');
			if (fs.existsSync(fnmNodeVersions)) {
				try {
					const versions = fs.readdirSync(fnmNodeVersions).filter((v) => v.startsWith('v'));
					versions.sort((a, b) => compareVersions(b, a));
					for (const version of versions) {
						const versionBin = path.join(fnmNodeVersions, version, 'installation', 'bin');
						if (fs.existsSync(versionBin)) {
							detectedPaths.push(versionBin);
						}
					}
				} catch {
					// Ignore errors
				}
			}
			break; // Only use the first fnm installation found
		}
	}

	// volta: Uses ~/.volta/bin for shims
	const voltaBin = path.join(home, '.volta', 'bin');
	if (fs.existsSync(voltaBin)) {
		detectedPaths.push(voltaBin);
	}

	// mise (formerly rtx): Uses ~/.local/share/mise/shims
	const miseShims = path.join(home, '.local', 'share', 'mise', 'shims');
	if (fs.existsSync(miseShims)) {
		detectedPaths.push(miseShims);
	}

	// asdf: Uses ~/.asdf/shims
	const asdfShims = path.join(home, '.asdf', 'shims');
	if (fs.existsSync(asdfShims)) {
		detectedPaths.push(asdfShims);
	}

	// n: Node version manager - uses /usr/local/n/versions or N_PREFIX
	const nPrefix = process.env.N_PREFIX || '/usr/local';
	const nBin = path.join(nPrefix, 'bin');
	// Only add if n is actually managing node (check for n binary)
	if (fs.existsSync(path.join(nPrefix, 'n', 'versions'))) {
		if (fs.existsSync(nBin)) {
			detectedPaths.push(nBin);
		}
	}

	return detectedPaths;
}

/**
 * Build an expanded PATH string with common binary installation locations.
 *
 * This consolidates PATH building logic used across the application to ensure
 * consistency and prevent duplication. Handles platform differences automatically.
 *
 * @param customPaths - Optional additional paths to prepend to PATH
 * @returns Expanded PATH string with platform-appropriate paths included
 *
 * @example
 * ```typescript
 * const expandedPath = buildExpandedPath();
 * // Returns PATH with common binary locations added
 *
 * const customPath = buildExpandedPath(['/custom/bin']);
 * // Returns PATH with custom paths + common locations
 * ```
 */
export function buildExpandedPath(customPaths?: string[]): string {
	const delimiter = path.delimiter;
	const home = os.homedir();
	const versionManagerPaths = detectNodeVersionManagerBinPaths();

	// Start with current PATH
	const currentPath = process.env.PATH || '';
	const pathParts = currentPath.split(delimiter);

	// Platform-specific additional paths
	let additionalPaths: string[];

	if (isWindows()) {
		const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
		const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
		const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
		const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
		const systemRoot = process.env.SystemRoot || 'C:\\Windows';

		additionalPaths = [
			// .NET SDK installations
			path.join(programFiles, 'dotnet'),
			path.join(programFilesX86, 'dotnet'),
			// Claude Code PowerShell installer
			path.join(home, '.local', 'bin'),
			// Claude Code winget install
			path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
			path.join(programFiles, 'WinGet', 'Links'),
			path.join(localAppData, 'Microsoft', 'WinGet', 'Packages'),
			path.join(programFiles, 'WinGet', 'Packages'),
			// npm global installs
			path.join(appData, 'npm'),
			path.join(localAppData, 'npm'),
			// Claude Code CLI install location (npm global)
			path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli'),
			// Codex CLI install location (npm global)
			path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin'),
			// Antigravity CLI (agy) install.ps1 / install.cmd location
			path.join(localAppData, 'agy', 'bin'),
			// User local programs
			path.join(localAppData, 'Programs'),
			path.join(localAppData, 'Microsoft', 'WindowsApps'),
			// Python/pip user installs
			path.join(appData, 'Python', 'Scripts'),
			path.join(localAppData, 'Programs', 'Python', 'Python312', 'Scripts'),
			path.join(localAppData, 'Programs', 'Python', 'Python311', 'Scripts'),
			path.join(localAppData, 'Programs', 'Python', 'Python310', 'Scripts'),
			// Git for Windows
			path.join(programFiles, 'Git', 'cmd'),
			path.join(programFiles, 'Git', 'bin'),
			path.join(programFiles, 'Git', 'usr', 'bin'),
			path.join(programFilesX86, 'Git', 'cmd'),
			path.join(programFilesX86, 'Git', 'bin'),
			// Node.js
			path.join(programFiles, 'nodejs'),
			path.join(localAppData, 'Programs', 'node'),
			// Cloudflared
			path.join(programFiles, 'cloudflared'),
			// Scoop package manager
			path.join(home, 'scoop', 'shims'),
			path.join(home, 'scoop', 'apps', 'opencode', 'current'),
			path.join(home, 'scoop', 'apps', 'kilo', 'current'),
			// Chocolatey
			path.join(process.env.ChocolateyInstall || 'C:\\ProgramData\\chocolatey', 'bin'),
			// Go binaries
			path.join(home, 'go', 'bin'),
			// GitHub CLI (official MSI installer)
			path.join(programFiles, 'GitHub CLI'),
			// Windows system paths
			path.join(systemRoot, 'System32'),
			path.join(systemRoot),
			// Windows OpenSSH
			path.join(systemRoot, 'System32', 'OpenSSH'),
		];
	} else {
		// Unix-like paths (macOS/Linux)
		additionalPaths = [
			...versionManagerPaths,
			'/opt/homebrew/bin', // Homebrew on Apple Silicon
			'/opt/homebrew/sbin',
			'/usr/local/bin', // Homebrew on Intel, common install location
			'/usr/local/sbin',
			`${home}/.local/bin`, // User local installs (pip, etc.)
			`${home}/.npm-global/bin`, // npm global with custom prefix
			`${home}/.bun/bin`, // Bun runtime and package manager
			`${home}/bin`, // User bin directory
			`${home}/.claude/local`, // Claude local install location
			`${home}/.opencode/bin`, // OpenCode installer default location
			`${home}/.kilo/bin`, // Kilo installer default location
			'/home/linuxbrew/.linuxbrew/bin', // Linuxbrew
			'/usr/bin',
			'/bin',
			'/usr/sbin',
			'/sbin',
		];
	}

	// Iterate in reverse because each entry is prepended with unshift().
	// This preserves the caller's intended left-to-right path precedence.
	if (customPaths && customPaths.length > 0) {
		for (let i = customPaths.length - 1; i >= 0; i--) {
			const p = customPaths[i];
			if (!pathParts.includes(p)) {
				pathParts.unshift(p);
			}
		}
	}

	// Prepend standard paths (version manager bins first, then system paths)
	for (let i = additionalPaths.length - 1; i >= 0; i--) {
		const p = additionalPaths[i];
		if (!pathParts.includes(p)) {
			pathParts.unshift(p);
		}
	}

	return pathParts.join(delimiter);
}

/**
 * Build an expanded environment object with common binary installation locations in PATH.
 *
 * This creates a complete environment object (copy of process.env) with an expanded PATH
 * that includes platform-specific binary locations. Useful for spawning processes that
 * need access to tools not in the default PATH.
 *
 * @param customEnvVars - Optional additional environment variables to set
 * @returns Complete environment object with expanded PATH
 *
 * @example
 * ```typescript
 * const env = buildExpandedEnv({ NODE_ENV: 'development' });
 * // Returns process.env copy with expanded PATH + custom vars
 * ```
 */
export function buildExpandedEnv(customEnvVars?: Record<string, string>): NodeJS.ProcessEnv {
	const env = { ...process.env };
	env.PATH = buildExpandedPath();

	// Apply custom environment variables
	if (customEnvVars && Object.keys(customEnvVars).length > 0) {
		const home = os.homedir();
		for (const [key, value] of Object.entries(customEnvVars)) {
			env[key] = value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
		}
	}

	return env;
}
