/**
 * Installs the compact re-feed hook for the Claude Code agents Maestro launches.
 *
 * The hook script and a Claude settings file that registers it live in
 * `<userData>/claude-hooks/`, written on the first local Claude Code spawn of
 * each run and rewritten when their contents change (a Maestro upgrade). The
 * spawn then passes `--settings <that file>`, so only Claude sessions Maestro
 * launches load the hook: the user's own `~/.claude/settings.json` and every
 * Claude session started outside Maestro stay untouched.
 *
 * Local spawns only: an SSH remote cannot read a file on this machine.
 */
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../utils/logger';
import { resolveNodeCommand, type ResolvedNodeRuntime } from '../coworking/coworking-server-paths';
import { isWindows } from '../../shared/platformDetection';
import { getCompactRefeedHookScript } from './hook-script';

const LOG_CONTEXT = '[CompactRefeed]';

/** Folder under userData that holds the hook script and its settings file. */
export const COMPACT_REFEED_DIR = 'claude-hooks';
const SCRIPT_FILENAME = 'compact-refeed.js';
const SETTINGS_FILENAME = 'compact-refeed-settings.json';
/** Seconds Claude Code waits for the hook before it gives up on it. */
const HOOK_TIMEOUT_SECONDS = 30;

export interface CompactRefeedPaths {
	dir: string;
	scriptPath: string;
	settingsPath: string;
}

export function getCompactRefeedPaths(userDataDir: string): CompactRefeedPaths {
	const dir = path.join(userDataDir, COMPACT_REFEED_DIR);
	return {
		dir,
		scriptPath: path.join(dir, SCRIPT_FILENAME),
		settingsPath: path.join(dir, SETTINGS_FILENAME),
	};
}

function quoteForPosixShell(value: string): string {
	return `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * The shell command Claude Code runs for the hook, or null when this machine
 * has no form of it every shell reads the same way.
 *
 * POSIX: the resolved runtime by absolute path; Electron-as-Node sets its
 * variable inline. Windows: Claude Code runs a hook in Git Bash or PowerShell.
 * A quoted program path needs PowerShell's call operator, which Git Bash
 * rejects, so the hook starts `node` from PATH (where `resolveNodeCommand()`
 * found it) and only the script path is quoted, with forward slashes. No form
 * sets an environment variable in both shells, so Electron-as-Node is skipped
 * there, and so is a path holding a character the two shells quote apart.
 */
export function compactRefeedHookCommand(
	runtime: ResolvedNodeRuntime,
	scriptPath: string,
	windows = isWindows()
): string | null {
	if (windows) {
		if (runtime.runAsElectronNode || /["$`]/.test(scriptPath)) return null;
		return `node "${scriptPath.replace(/\\/g, '/')}"`;
	}
	const command = `${quoteForPosixShell(runtime.command)} ${quoteForPosixShell(scriptPath)}`;
	return runtime.runAsElectronNode ? `ELECTRON_RUN_AS_NODE=1 ${command}` : command;
}

/** The Claude settings object that registers the hook for compactions only. */
export function buildCompactRefeedSettings(command: string): Record<string, unknown> {
	return {
		hooks: {
			SessionStart: [
				{
					matcher: 'compact',
					hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS }],
				},
			],
		},
	};
}

async function writeIfChanged(filePath: string, contents: string): Promise<void> {
	try {
		if ((await fs.promises.readFile(filePath, 'utf8')) === contents) return;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
	}
	await fs.promises.writeFile(filePath, contents, { mode: 0o644 });
}

async function installCompactRefeedHook(userDataDir: string): Promise<string | null> {
	const paths = getCompactRefeedPaths(userDataDir);
	try {
		const command = compactRefeedHookCommand(await resolveNodeCommand(), paths.scriptPath);
		if (!command) {
			logger.info(
				'No Node runtime a hook can start; prompts are not re-fed after compaction',
				LOG_CONTEXT
			);
			return null;
		}
		await fs.promises.mkdir(paths.dir, { recursive: true });
		await writeIfChanged(paths.scriptPath, getCompactRefeedHookScript());
		await writeIfChanged(
			paths.settingsPath,
			`${JSON.stringify(buildCompactRefeedSettings(command), null, '\t')}\n`
		);
		return paths.settingsPath;
	} catch (err) {
		logger.warn('Could not install the compact re-feed hook; launching without it', LOG_CONTEXT, {
			error: err instanceof Error ? err.message : String(err),
		});
		return null;
	}
}

const installs = new Map<string, Promise<string | null>>();

/**
 * Write the hook once per run and data folder. Resolves the settings file path
 * to pass with `--settings`, or null when the hook is unavailable (the spawn
 * then goes ahead without it). Never rejects.
 */
export function ensureCompactRefeedHook(userDataDir: string): Promise<string | null> {
	let install = installs.get(userDataDir);
	if (!install) {
		install = installCompactRefeedHook(userDataDir);
		installs.set(userDataDir, install);
	}
	return install;
}

/**
 * Append `--settings <settingsPath>` unless the launch already names its own
 * settings: an agent's Custom Arguments win.
 */
export function withCompactRefeedSettings(args: string[], settingsPath: string): string[] {
	if (args.some((arg) => arg === '--settings' || arg.startsWith('--settings='))) return args;
	return [...args, '--settings', settingsPath];
}
