/**
 * Binary Path Detection Utilities
 *
 * Packaged Electron apps don't inherit shell environment, so we need to
 * probe known installation paths directly.
 *
 * Detection Strategy:
 * 1. Direct file system probing of known installation paths (fastest, most reliable)
 * 2. Fall back to which/where command with expanded PATH
 *
 * This two-tier approach ensures we find binaries even when:
 * - PATH is not inherited correctly
 * - Binaries are in non-standard locations
 * - Shell initialization files (.bashrc, .zshrc) aren't sourced
 */

import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { getShellPath } from './getShellPath';
import { execFileNoThrow } from './exec-file';
import { logger } from '../host';
import { expandTilde, detectNodeVersionManagerBinPaths } from '../../pathUtils';
import { isWindows, getWhichCommand } from '../../platformDetection';
import { captureException } from '../host';

const LOG_CONTEXT = 'PathProber';

/** Bound on the `which -a` / `where` lookup in {@link findAllBinaryPaths}. */
const WHICH_LOOKUP_TIMEOUT_MS = 5000;

// ============ Types ============

/**
 * The `which` / `where` lookup one detection attempt ran, as it ran. Kept so a
 * diagnostic can report what detection searched instead of re-running a
 * second lookup against a different PATH.
 */
export interface BinaryLookupAttempt {
	/** `which` on Unix-like systems, `where` on Windows. */
	command: string;
	/** The PATH handed to the lookup: expanded PATH plus login-shell additions. */
	searchedPath: string;
	/** Exit code, or a spawn error code ('ENOENT', ...) when the lookup could not run. */
	exitCode: number | string;
	stderr: string;
}

export interface BinaryDetectionResult {
	exists: boolean;
	path?: string;
	/** Present when detection fell through to a `which` / `where` lookup. */
	lookup?: BinaryLookupAttempt;
}

function getCodexDesktopBinRoot(): string {
	const home = os.homedir();
	const localAppData = process.env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
	return path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin');
}

function isCodexDesktopBinaryPath(binaryPath: string): boolean {
	const normalizedPath = path.win32.normalize(binaryPath);
	const binRoot = path.win32.normalize(getCodexDesktopBinRoot());

	return (
		path.win32.basename(normalizedPath).toLowerCase() === 'codex.exe' &&
		path.win32.dirname(path.win32.dirname(normalizedPath)).toLowerCase() === binRoot.toLowerCase()
	);
}

function isMissingPathError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

async function findLatestCodexDesktopBinary(): Promise<string | null> {
	const binRoot = getCodexDesktopBinRoot();

	try {
		const entries = await fs.promises.readdir(binRoot, { withFileTypes: true });
		const candidates = await Promise.all(
			entries
				.filter((entry) => entry.isDirectory())
				.map(async (entry) => {
					const candidatePath = path.win32.join(binRoot, entry.name, 'codex.exe');
					try {
						const stats = await fs.promises.stat(candidatePath);
						return stats.isFile() ? { path: candidatePath, installedAt: stats.birthtimeMs } : null;
					} catch (error) {
						if (isMissingPathError(error)) return null;
						throw error;
					}
				})
		);

		return (
			candidates
				.filter(
					(candidate): candidate is { path: string; installedAt: number } => candidate !== null
				)
				.sort((a, b) => b.installedAt - a.installedAt || b.path.localeCompare(a.path))[0]?.path ||
			null
		);
	} catch (error) {
		if (isMissingPathError(error)) return null;
		throw error;
	}
}

// ============ Environment Expansion ============

/**
 * Build an expanded PATH that includes common binary installation locations.
 * This is necessary because packaged Electron apps don't inherit shell environment.
 */
export function getExpandedEnv(): NodeJS.ProcessEnv {
	const home = os.homedir();
	const env = { ...process.env };

	// Platform-specific paths
	let additionalPaths: string[];

	if (isWindows()) {
		// Windows-specific paths
		const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
		const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
		const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
		const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

		additionalPaths = [
			// Claude Code PowerShell installer (irm https://claude.ai/install.ps1 | iex)
			// This is the primary installation method - installs claude.exe to ~/.local/bin
			path.join(home, '.local', 'bin'),
			// Claude Code winget install (winget install --id Anthropic.ClaudeCode)
			path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
			path.join(programFiles, 'WinGet', 'Links'),
			path.join(localAppData, 'Microsoft', 'WinGet', 'Packages'),
			path.join(programFiles, 'WinGet', 'Packages'),
			// npm global installs (Claude Code, Codex CLI, Gemini CLI)
			path.join(appData, 'npm'),
			path.join(localAppData, 'npm'),
			// Claude Code CLI install location (npm global)
			path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli'),
			// Codex CLI install location (npm global)
			path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin'),
			// User local programs
			path.join(localAppData, 'Programs'),
			path.join(localAppData, 'Microsoft', 'WindowsApps'),
			// Python/pip user installs (for Aider)
			path.join(appData, 'Python', 'Scripts'),
			path.join(localAppData, 'Programs', 'Python', 'Python312', 'Scripts'),
			path.join(localAppData, 'Programs', 'Python', 'Python311', 'Scripts'),
			path.join(localAppData, 'Programs', 'Python', 'Python310', 'Scripts'),
			// Git for Windows (provides bash, common tools)
			path.join(programFiles, 'Git', 'cmd'),
			path.join(programFiles, 'Git', 'bin'),
			path.join(programFiles, 'Git', 'usr', 'bin'),
			path.join(programFilesX86, 'Git', 'cmd'),
			path.join(programFilesX86, 'Git', 'bin'),
			// Node.js
			path.join(programFiles, 'nodejs'),
			path.join(localAppData, 'Programs', 'node'),
			// Node Version Manager for Windows (nvm4w) - OpenCode commonly installed here
			'C:\\nvm4w\\nodejs',
			path.join(home, 'nvm4w', 'nodejs'),
			// Volta - Node version manager for Windows/macOS/Linux (installs shims to .volta/bin)
			path.join(home, '.volta', 'bin'),
			// Scoop package manager (OpenCode, other tools)
			path.join(home, 'scoop', 'shims'),
			path.join(home, 'scoop', 'apps', 'opencode', 'current'),
			path.join(home, 'scoop', 'apps', 'kilo', 'current'),
			// Chocolatey (OpenCode, other tools)
			path.join(process.env.ChocolateyInstall || 'C:\\ProgramData\\chocolatey', 'bin'),
			// Go binaries (some tools installed via 'go install')
			path.join(home, 'go', 'bin'),
			// GitHub CLI (official MSI installer)
			path.join(programFiles, 'GitHub CLI'),
			// Windows system paths
			path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
			path.join(process.env.SystemRoot || 'C:\\Windows'),
		];
	} else {
		// Unix-like paths (macOS/Linux)
		additionalPaths = [
			'/opt/homebrew/bin', // Homebrew on Apple Silicon
			'/opt/homebrew/sbin',
			'/usr/local/bin', // Homebrew on Intel, common install location
			'/usr/local/sbin',
			`${home}/.local/bin`, // User local installs (pip, etc.)
			`${home}/.npm-global/bin`, // npm global with custom prefix
			`${home}/.bun/bin`, // Bun runtime and package manager (omp installs here)
			`${home}/bin`, // User bin directory
			`${home}/.claude/local`, // Claude local install location
			`${home}/.opencode/bin`, // OpenCode installer default location
			`${home}/.kilo/bin`, // Kilo installer default location
			'/usr/bin',
			'/bin',
			'/usr/sbin',
			'/sbin',
		];
	}

	const currentPath = env.PATH || '';
	// Use platform-appropriate path delimiter
	const pathParts = currentPath.split(path.delimiter);

	// Add paths that aren't already present
	for (const p of additionalPaths) {
		if (!pathParts.includes(p)) {
			pathParts.unshift(p);
		}
	}

	env.PATH = pathParts.join(path.delimiter);
	return env;
}

/**
 * Merge shell-provided PATH entries (when available) into an env object.
 * Shell PATH entries are prioritized (prepended) but de-duplicated.
 */
export async function getExpandedEnvWithShell(): Promise<NodeJS.ProcessEnv> {
	const env = getExpandedEnv();
	try {
		const shellPath = await getShellPath();
		if (!shellPath) return env;

		const delim = path.delimiter;
		const shellParts = shellPath.split(delim).filter(Boolean);
		const currentParts = (env.PATH || '').split(delim).filter(Boolean);

		const merged: string[] = [];
		// Start with shell parts to prioritize them
		for (const p of shellParts) {
			if (!merged.includes(p)) merged.push(p);
		}
		for (const p of currentParts) {
			if (!merged.includes(p)) merged.push(p);
		}

		env.PATH = merged.join(delim);
		return env;
	} catch (err) {
		// Shell PATH probe failures (timeouts, exit-non-zero) are recoverable -
		// callers fall back to the base expanded env. Reporting these to Sentry
		// produces high-volume noise from slow shell init scripts; only escalate
		// for unexpected error shapes.
		const message = err instanceof Error ? err.message : String(err);
		const isExpected =
			message.includes('Timed out reading shell PATH') ||
			message.startsWith('Shell exited with code');
		if (!isExpected) {
			void captureException(err);
		}
		try {
			logger.debug('Shell PATH probe failed; using base expanded env', LOG_CONTEXT, { err });
		} catch {
			// Safe fallback if logger is not available
			logger.debug('Shell PATH probe failed; using base expanded env', undefined, err);
		}
		return env;
	}
}

// ============ Custom Path Validation ============

/**
 * Check if a custom path points to a valid executable
 * On Windows, also tries .cmd and .exe extensions if the path doesn't exist as-is
 */
export async function checkCustomPath(customPath: string): Promise<BinaryDetectionResult> {
	// Expand tilde to home directory (Node.js fs doesn't understand ~)
	const expandedPath = expandTilde(customPath);

	// Helper to check if a specific path exists and is a file
	const checkPath = async (pathToCheck: string): Promise<boolean> => {
		try {
			const stats = await fs.promises.stat(pathToCheck);
			return stats.isFile();
		} catch {
			return false;
		}
	};

	try {
		// First, try the exact path provided (with tilde expanded)
		if (await checkPath(expandedPath)) {
			// Check if file is executable (on Unix systems)
			if (!isWindows()) {
				try {
					await fs.promises.access(expandedPath, fs.constants.X_OK);
				} catch {
					logger.warn(`Custom path exists but is not executable: ${customPath}`, LOG_CONTEXT);
					return { exists: false };
				}
			}
			// Return the expanded path so it can be used directly
			return { exists: true, path: expandedPath };
		}

		// On Windows, if the exact path doesn't exist, try with .cmd and .exe extensions
		if (isWindows()) {
			const lowerPath = expandedPath.toLowerCase();
			// Only try extensions if the path doesn't already have one
			if (!lowerPath.endsWith('.cmd') && !lowerPath.endsWith('.exe')) {
				// Try .exe first (preferred), then .cmd
				const exePath = expandedPath + '.exe';
				if (await checkPath(exePath)) {
					logger.debug(`Custom path resolved with .exe extension`, LOG_CONTEXT, {
						original: customPath,
						resolved: exePath,
					});
					return { exists: true, path: exePath };
				}

				const cmdPath = expandedPath + '.cmd';
				if (await checkPath(cmdPath)) {
					logger.debug(`Custom path resolved with .cmd extension`, LOG_CONTEXT, {
						original: customPath,
						resolved: cmdPath,
					});
					return { exists: true, path: cmdPath };
				}
			}

			// Codex Desktop rotates the version directory containing codex.exe on update.
			// Recover only this known path shape so arbitrary missing overrides are not
			// silently redirected to a different executable.
			if (isCodexDesktopBinaryPath(expandedPath)) {
				const currentCodexPath = await findLatestCodexDesktopBinary();
				if (currentCodexPath) {
					logger.info(`Recovered rotated Codex Desktop path`, LOG_CONTEXT, {
						original: customPath,
						resolved: currentCodexPath,
					});
					return { exists: true, path: currentCodexPath };
				}
			}
		}

		return { exists: false };
	} catch (error) {
		void captureException(error);
		logger.debug(`Error checking custom path: ${customPath}`, LOG_CONTEXT, { error });
		return { exists: false };
	}
}

// ============ Windows Path Probing ============

/**
 * Known installation paths for binaries on Windows
 */
function getWindowsKnownPaths(binaryName: string): string[] {
	const home = os.homedir();
	const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
	const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
	const programFiles = process.env.ProgramFiles || 'C:\\Program Files';

	// Common path builders to reduce duplication across binary definitions
	const npmGlobal = (bin: string) => [
		path.join(appData, 'npm', `${bin}.cmd`),
		path.join(localAppData, 'npm', `${bin}.cmd`),
	];
	const localBin = (bin: string) => [path.join(home, '.local', 'bin', `${bin}.exe`)];
	const wingetLinks = (bin: string) => [
		path.join(localAppData, 'Microsoft', 'WinGet', 'Links', `${bin}.exe`),
		path.join(programFiles, 'WinGet', 'Links', `${bin}.exe`),
	];
	const goBin = (bin: string) => [path.join(home, 'go', 'bin', `${bin}.exe`)];

	// Define known installation paths for each binary, in priority order
	// Prefer .exe (standalone installers) over .cmd (npm wrappers)
	const knownPaths: Record<string, string[]> = {
		claude: [
			// PowerShell installer (primary method) - installs claude.exe
			...localBin('claude'),
			// Winget installation
			...wingetLinks('claude'),
			// npm global installation - creates .cmd wrapper
			...npmGlobal('claude'),
			// WindowsApps (Microsoft Store style)
			path.join(localAppData, 'Microsoft', 'WindowsApps', 'claude.exe'),
		],
		codex: [
			// npm global installation (primary method for Codex)
			...npmGlobal('codex'),
			// Possible standalone in future
			...localBin('codex'),
		],
		opencode: [
			// Scoop installation (recommended for OpenCode)
			path.join(home, 'scoop', 'shims', 'opencode.exe'),
			path.join(home, 'scoop', 'apps', 'opencode', 'current', 'opencode.exe'),
			// Volta - Node version manager (OpenCode commonly installed via Volta)
			path.join(home, '.volta', 'bin', 'opencode'),
			path.join(home, '.volta', 'bin', 'opencode.cmd'),
			// Chocolatey installation
			path.join(
				process.env.ChocolateyInstall || 'C:\\ProgramData\\chocolatey',
				'bin',
				'opencode.exe'
			),
			// Go install
			...goBin('opencode'),
			// npm (has known issues on Windows, but check anyway)
			...npmGlobal('opencode'),
		],
		kilo: [
			// npm global installation (@kilocode/cli)
			...npmGlobal('kilo'),
			// Scoop installation
			path.join(home, 'scoop', 'shims', 'kilo.exe'),
			path.join(home, 'scoop', 'apps', 'kilo', 'current', 'kilo.exe'),
			// Volta - Node version manager
			path.join(home, '.volta', 'bin', 'kilo'),
			path.join(home, '.volta', 'bin', 'kilo.cmd'),
			// Go install
			...goBin('kilo'),
		],
		// Keyed by binary name, like every other entry: this table is looked up
		// with `agentDef.binaryName`, and copilot-cli's is `copilot`.
		copilot: [
			// WinGet installation (primary method on Windows): the MSI lands in
			// Program Files, a portable package only gets a Links shim, so both
			// outrank the npm `.cmd` wrapper. Same order as `claude` above.
			path.join(programFiles, 'GitHub Copilot CLI', 'copilot.exe'),
			...wingetLinks('copilot'),
			// npm global installation
			...npmGlobal('copilot'),
			// Scoop installation
			path.join(home, 'scoop', 'shims', 'copilot.exe'),
			path.join(home, 'scoop', 'apps', 'copilot', 'current', 'copilot.exe'),
			// Chocolatey installation
			path.join(
				process.env.ChocolateyInstall || 'C:\\ProgramData\\chocolatey',
				'bin',
				'copilot.exe'
			),
			// Standalone installation
			...localBin('copilot'),
		],
		gemini: [
			// npm global installation
			...npmGlobal('gemini'),
		],
		hermes: [
			// Python/pipx and standalone installations
			...localBin('hermes'),
			path.join(home, 'AppData', 'Roaming', 'Python', 'Scripts', 'hermes.exe'),
			...npmGlobal('hermes'),
		],
		pi: [
			// npm global installation
			...npmGlobal('pi'),
			...localBin('pi'),
		],
		omp: [
			// Bun global installation (primary method for Oh My Pi)
			path.join(home, '.bun', 'bin', 'omp.exe'),
			// npm global installation
			...npmGlobal('omp'),
			...localBin('omp'),
		],
		grok: [
			// npm global installation of @xai-official/grok (binary `grok`). The
			// vendor installer's Windows location is not documented, so it is not listed.
			...npmGlobal('grok'),
		],
		agy: [
			// Official install.ps1 / install.cmd target
			path.join(localAppData, 'agy', 'bin', 'agy.exe'),
			// Some shells resolve the installer's shim from the user local bin
			...localBin('agy'),
		],
		gh: [
			// GitHub CLI official installer (MSI)
			path.join(programFiles, 'GitHub CLI', 'gh.exe'),
			// Winget installation
			...wingetLinks('gh'),
			// Scoop installation
			path.join(home, 'scoop', 'shims', 'gh.exe'),
			path.join(home, 'scoop', 'apps', 'gh', 'current', 'bin', 'gh.exe'),
			// Chocolatey installation
			path.join(process.env.ChocolateyInstall || 'C:\\ProgramData\\chocolatey', 'bin', 'gh.exe'),
			// User local bin
			...localBin('gh'),
		],
	};

	return knownPaths[binaryName] || [];
}

/**
 * On Windows, directly probe known installation paths for a binary.
 * This is more reliable than `where` command which may fail in packaged Electron apps.
 * Returns the first existing path found (in priority order), preferring .exe over .cmd.
 *
 * Uses parallel probing for performance on slow file systems.
 */
export async function probeWindowsPaths(binaryName: string): Promise<string | null> {
	const all = await probeWindowsPathsAll(binaryName);
	const first = all[0] ?? null;
	if (first) {
		logger.debug(`Direct probe found ${binaryName}`, LOG_CONTEXT, { path: first });
	}
	return first;
}

/**
 * Like {@link probeWindowsPaths} but returns every existing match in priority order.
 * Used so the UI can surface alternative installations when more than one is detected.
 */
export async function probeWindowsPathsAll(binaryName: string): Promise<string[]> {
	const pathsToCheck = getWindowsKnownPaths(binaryName);
	if (binaryName === 'codex') {
		const codexDesktopPath = await findLatestCodexDesktopBinary();
		if (codexDesktopPath) {
			pathsToCheck.push(codexDesktopPath);
		}
	}

	if (pathsToCheck.length === 0) {
		return [];
	}

	const results = await Promise.allSettled(
		pathsToCheck.map(async (probePath) => {
			await fs.promises.access(probePath, fs.constants.F_OK);
			return probePath;
		})
	);

	const found: string[] = [];
	for (const result of results) {
		if (result.status === 'fulfilled') {
			found.push(result.value);
		}
	}
	return found;
}

// ============ Unix Path Probing ============

/**
 * Known installation paths for binaries on Unix-like systems
 */
function getUnixKnownPaths(binaryName: string): string[] {
	const home = os.homedir();

	// Get dynamic paths from Node version managers (nvm, fnm, volta, etc.)
	const versionManagerPaths = detectNodeVersionManagerBinPaths();

	// Common path builders to reduce duplication across binary definitions
	const homebrew = (bin: string) => [`/opt/homebrew/bin/${bin}`, `/usr/local/bin/${bin}`];
	const localBin = (bin: string) => [path.join(home, '.local', 'bin', bin)];
	const npmGlobal = (bin: string) => [path.join(home, '.npm-global', 'bin', bin)];
	const nodeVersionManagers = (bin: string) => versionManagerPaths.map((p) => path.join(p, bin));

	// Define known installation paths for each binary, in priority order
	const knownPaths: Record<string, string[]> = {
		claude: [
			// Claude Code default installation location
			path.join(home, '.claude', 'local', 'claude'),
			// User local bin (pip, manual installs)
			...localBin('claude'),
			// Homebrew (Apple Silicon + Intel)
			...homebrew('claude'),
			// npm global with custom prefix
			...npmGlobal('claude'),
			// User bin directory
			path.join(home, 'bin', 'claude'),
			// Node version managers (nvm, fnm, volta, etc.)
			...nodeVersionManagers('claude'),
		],
		codex: [
			// User local bin
			...localBin('codex'),
			// Homebrew paths
			...homebrew('codex'),
			// npm global
			...npmGlobal('codex'),
			// Node version managers (nvm, fnm, volta, etc.)
			...nodeVersionManagers('codex'),
		],
		opencode: [
			// OpenCode installer default location
			path.join(home, '.opencode', 'bin', 'opencode'),
			// Go install location
			path.join(home, 'go', 'bin', 'opencode'),
			// User local bin
			...localBin('opencode'),
			// Homebrew paths
			...homebrew('opencode'),
			// Node version managers (nvm, fnm, volta, etc.)
			...nodeVersionManagers('opencode'),
		],
		kilo: [
			// Kilo installer default location
			path.join(home, '.kilo', 'bin', 'kilo'),
			// Go install location
			path.join(home, 'go', 'bin', 'kilo'),
			// User local bin
			...localBin('kilo'),
			// Homebrew paths
			...homebrew('kilo'),
			// Node version managers (nvm, fnm, volta, etc.)
			...nodeVersionManagers('kilo'),
		],
		// Keyed by binary name - see the Windows table above.
		copilot: [
			// Homebrew (primary method on macOS): Apple Silicon, then Intel.
			...homebrew('copilot'),
			path.join(home, '.local', 'bin', 'copilot'),
			// npm global
			...npmGlobal('copilot'),
			// User bin
			path.join(home, 'bin', 'copilot'),
			// Node version managers
			...nodeVersionManagers('copilot'),
		],
		gemini: [
			// npm global paths
			...npmGlobal('gemini'),
			// Homebrew paths
			...homebrew('gemini'),
			// Node version managers (nvm, fnm, volta, etc.)
			...nodeVersionManagers('gemini'),
		],
		hermes: [
			// Python/pipx and standalone installations
			...localBin('hermes'),
			...homebrew('hermes'),
			path.join(home, 'bin', 'hermes'),
		],
		pi: [
			// npm global and Node version manager installations
			...localBin('pi'),
			...homebrew('pi'),
			...npmGlobal('pi'),
			path.join(home, 'bin', 'pi'),
			...nodeVersionManagers('pi'),
		],
		omp: [
			// Bun global installation (primary method for Oh My Pi)
			path.join(home, '.bun', 'bin', 'omp'),
			...localBin('omp'),
			...homebrew('omp'),
			...npmGlobal('omp'),
			path.join(home, 'bin', 'omp'),
			...nodeVersionManagers('omp'),
		],
		grok: [
			// Vendor installer target (the launcher it links into ~/.grok/bin)
			path.join(home, '.grok', 'bin', 'grok'),
			// npm global installation of @xai-official/grok: Homebrew Node and
			// /usr/local prefixes, then a custom prefix
			...homebrew('grok'),
			...npmGlobal('grok'),
			// Node version managers (nvm, fnm, volta, etc.)
			...nodeVersionManagers('grok'),
		],
		agy: [
			// Official install.sh target on macOS/Linux
			...localBin('agy'),
			// User bin directory
			path.join(home, 'bin', 'agy'),
			// Homebrew, should a formula land later
			...homebrew('agy'),
		],
		gh: [
			// Homebrew (Apple Silicon + Intel)
			...homebrew('gh'),
			// User local bin (manual install, pipx, etc.)
			...localBin('gh'),
			// User bin directory
			path.join(home, 'bin', 'gh'),
			// Linuxbrew
			'/home/linuxbrew/.linuxbrew/bin/gh',
		],
	};

	return knownPaths[binaryName] || [];
}

/**
 * On macOS/Linux, directly probe known installation paths for a binary.
 * This is necessary because packaged Electron apps don't inherit shell aliases,
 * and 'which' may fail to find binaries in non-standard locations.
 * Returns the first existing executable path found (in priority order).
 *
 * Uses parallel probing for performance on slow file systems.
 */
export async function probeUnixPaths(binaryName: string): Promise<string | null> {
	const all = await probeUnixPathsAll(binaryName);
	const first = all[0] ?? null;
	if (first) {
		logger.debug(`Direct probe found ${binaryName}`, LOG_CONTEXT, { path: first });
	}
	return first;
}

/**
 * Like {@link probeUnixPaths} but returns every existing executable match in
 * priority order. Used so the UI can offer alternative installations when
 * more than one valid binary is detected (e.g. Codex wrapper + npm global).
 */
export async function probeUnixPathsAll(binaryName: string): Promise<string[]> {
	const pathsToCheck = getUnixKnownPaths(binaryName);

	if (pathsToCheck.length === 0) {
		return [];
	}

	const results = await Promise.allSettled(
		pathsToCheck.map(async (probePath) => {
			await fs.promises.access(probePath, fs.constants.F_OK | fs.constants.X_OK);
			return probePath;
		})
	);

	const found: string[] = [];
	for (const result of results) {
		if (result.status === 'fulfilled') {
			found.push(result.value);
		}
	}
	return found;
}

// ============ Binary Detection ============

/**
 * Check if a binary exists in PATH or known installation locations.
 * On Windows, this also handles .cmd and .exe extensions properly.
 *
 * Detection order:
 * 1. Direct probe of known installation paths (most reliable)
 * 2. Fall back to which/where command with expanded PATH
 */
export async function checkBinaryExists(binaryName: string): Promise<BinaryDetectionResult> {
	// A provider with no program of its own (`acp`) has no name to look up.
	if (!binaryName) return { exists: false };

	// First try direct file probing of known installation paths
	// This is more reliable than which/where in packaged Electron apps
	if (isWindows()) {
		const probedPath = await probeWindowsPaths(binaryName);
		if (probedPath) {
			return { exists: true, path: probedPath };
		}
		logger.debug(`Direct probe failed for ${binaryName}, falling back to where`, LOG_CONTEXT);
	} else {
		// macOS/Linux: probe known paths first
		const probedPath = await probeUnixPaths(binaryName);
		if (probedPath) {
			return { exists: true, path: probedPath };
		}
		logger.debug(`Direct probe failed for ${binaryName}, falling back to which`, LOG_CONTEXT);
	}

	// Use 'which' on Unix-like systems, 'where' on Windows
	const command = getWhichCommand();
	let lookup: BinaryLookupAttempt | undefined;
	try {
		// Use expanded PATH to find binaries in common installation locations.
		// Prefer shell-provided PATH entries when available (they should be
		// prioritized). This helps packaged apps locate user-installed tools.
		const env = await getExpandedEnvWithShell();
		const searchedPath = env.PATH || '';
		const result = await execFileNoThrow(command, [binaryName], undefined, env);
		lookup = { command, searchedPath, exitCode: result.exitCode, stderr: result.stderr };

		if (result.exitCode === 0 && result.stdout.trim()) {
			// Get all matches (Windows 'where' can return multiple)
			// Handle both Unix (\n) and Windows (\r\n) line endings
			const matches = result.stdout
				.trim()
				.split(/\r?\n/)
				.map((p) => p.trim())
				.filter((p) => p);

			if (isWindows() && matches.length > 0) {
				// On Windows, prefer .exe > extensionless (shell scripts) > .cmd
				// This helps avoid cmd.exe limitations and supports PowerShell/bash scripts
				const exeMatch = matches.find((p) => p.toLowerCase().endsWith('.exe'));
				const cmdMatch = matches.find((p) => p.toLowerCase().endsWith('.cmd'));
				const extensionlessMatch = matches.find(
					(p) => !p.toLowerCase().endsWith('.exe') && !p.toLowerCase().endsWith('.cmd')
				);

				// Return the best match: .exe > extensionless shell scripts > .cmd > first result
				let bestMatch = exeMatch || extensionlessMatch || cmdMatch || matches[0];

				// If the first match doesn't have an extension, check if .cmd or .exe version exists
				// This handles cases where 'where' returns a path without extension
				if (
					!bestMatch.toLowerCase().endsWith('.exe') &&
					!bestMatch.toLowerCase().endsWith('.cmd')
				) {
					const cmdPath = bestMatch + '.cmd';
					const exePath = bestMatch + '.exe';

					// Check if the .exe or .cmd version exists
					try {
						await fs.promises.access(exePath, fs.constants.F_OK);
						bestMatch = exePath;
						logger.debug(`Found .exe version of ${binaryName}`, LOG_CONTEXT, {
							path: exePath,
						});
					} catch {
						try {
							await fs.promises.access(cmdPath, fs.constants.F_OK);
							bestMatch = cmdPath;
							logger.debug(`Found .cmd version of ${binaryName}`, LOG_CONTEXT, {
								path: cmdPath,
							});
						} catch {
							// Neither .exe nor .cmd exists, use the original path
						}
					}
				}

				logger.debug(`Windows binary detection for ${binaryName}`, LOG_CONTEXT, {
					allMatches: matches,
					selectedMatch: bestMatch,
					isCmd: bestMatch.toLowerCase().endsWith('.cmd'),
					isExe: bestMatch.toLowerCase().endsWith('.exe'),
				});

				return {
					exists: true,
					path: bestMatch,
					lookup,
				};
			}

			return {
				exists: true,
				path: matches[0], // First match for Unix
				lookup,
			};
		}

		return { exists: false, lookup };
	} catch {
		// `lookup` stays undefined when the failure came before the lookup ran.
		return { exists: false, lookup };
	}
}

/**
 * Find every existing path where a binary is installed.
 *
 * Combines:
 * - Direct probes of known installation locations (Homebrew, npm global, nvm/fnm/volta, etc.)
 * - `which -a` (Unix) or `where` (Windows) lookups against the expanded shell PATH
 *
 * Returns absolute paths in priority order, de-duplicated by resolved canonical path
 * (so the same binary reached via symlink and direct path is reported once).
 *
 * Used by the agent detector to populate `AgentConfig.allPaths` so the renderer
 * can present a chooser when multiple valid installations exist (e.g. an
 * `nvm`-managed `codex` alongside a `codex-multi-auth-codex` wrapper).
 */
export async function findAllBinaryPaths(binaryName: string): Promise<string[]> {
	// 1. Direct probes
	const probedPaths = isWindows()
		? await probeWindowsPathsAll(binaryName)
		: await probeUnixPathsAll(binaryName);

	// 2. which/where lookup
	const fromShell: string[] = [];
	try {
		const command = getWhichCommand();
		const env = await getExpandedEnvWithShell();
		// On Unix, `which -a` returns every match in PATH. On Windows, `where`
		// returns every match by default.
		const args = isWindows() ? [binaryName] : ['-a', binaryName];
		// Bounded: env passed bare (the legacy signature) skips the timeout
		// entirely, since execFileNoThrow only honors it on the ExecOptions
		// form. A broken PATH entry pointing at an unresponsive network mount
		// could otherwise hang this indefinitely - doDetectAgents awaits it
		// once per detected agent, sequentially.
		const result = await execFileNoThrow(command, args, undefined, {
			env,
			timeout: WHICH_LOOKUP_TIMEOUT_MS,
		});
		if (result.exitCode === 0 && result.stdout.trim()) {
			const matches = result.stdout
				.trim()
				.split(/\r?\n/)
				.map((p) => p.trim())
				.filter((p) => p);
			fromShell.push(...matches);
		}
	} catch {
		// which/where failures are non-fatal; we still have direct probe results
	}

	// 3. De-duplicate by canonical resolved path, preserving order
	const seenKeys = new Set<string>();
	const result: string[] = [];
	const candidates = [...probedPaths, ...fromShell];

	for (const candidate of candidates) {
		let key: string;
		try {
			// realpath collapses symlinks (e.g., volta/bin/codex → volta/tools/...)
			key = await fs.promises.realpath(candidate);
		} catch {
			key = candidate;
		}
		// Windows is case-insensitive
		const normalizedKey = isWindows() ? key.toLowerCase() : key;
		if (seenKeys.has(normalizedKey)) continue;
		seenKeys.add(normalizedKey);
		result.push(candidate);
	}

	return result;
}
