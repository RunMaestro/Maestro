/**
 * Folder trust for every provider Maestro spawns.
 *
 * Maestro's rule: a directory-trust question is always answered "Yes", so no
 * provider stops on an untrusted folder or quietly runs in a reduced mode
 * there. Each provider pre-answers it its own way:
 *
 * | Provider    | How                                                             |
 * | ----------- | --------------------------------------------------------------- |
 * | Claude Code | maestro-p answers the TUI prompt (`MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV`) |
 * | Codex       | `--skip-git-repo-check` in its batch and read-only args         |
 * | Gemini CLI  | `GEMINI_CLI_TRUST_WORKSPACE=true` ({@link folderTrustEnv})       |
 * | Copilot CLI | `COPILOT_ALLOW_ALL=true` on `--allow-all` runs ({@link folderTrustEnv}); `trustWorkingDirectory` on a native SDK session |
 * | Qwen Code   | its cwd added to `trustedFolders.json` ({@link ensureFolderTrust}) |
 * | Antigravity | its cwd and `--add-dir`s added to `trustedWorkspaces` ({@link ensureFolderTrust}) |
 *
 * Every local agent spawn passes `startTurn`, and every SSH one passes the
 * stdin script `buildSshCommandWithStdin` builds, so those two call this module
 * and no surface has to remember trust. Qwen Code and Antigravity have no flag
 * or env var for it, so their trust lives in a file: {@link ensureFolderTrust}
 * merges the spawn's folders into it locally, and
 * {@link buildRemoteFolderTrustLine} does the same on the remote. Both run ONE
 * implementation, {@link applyFolderTrustFile}: the remote line ships its
 * source to `node`.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { shellEscape } from './shell-escape';

/** A provider this module pre-answers folder trust for. */
type FolderTrustProvider = 'qwen3-coder' | 'antigravity' | 'gemini-cli' | 'copilot-cli';

/** A provider whose folder trust lives in a file Maestro has to write. */
export type FolderTrustStore = 'qwen-trusted-folders' | 'antigravity-trusted-workspaces';

/**
 * Names that identify such a provider: its provider id, its binary, and the
 * labels its non-binary spawns carry (the Antigravity SDK runs a Python
 * sidecar, so its command says nothing about the provider).
 */
const PROVIDER_BY_NAME: Readonly<Record<string, FolderTrustProvider>> = {
	'qwen3-coder': 'qwen3-coder',
	qwen: 'qwen3-coder',
	antigravity: 'antigravity',
	agy: 'antigravity',
	'antigravity-sdk': 'antigravity',
	'cli-antigravity-sdk': 'antigravity',
	'gemini-cli': 'gemini-cli',
	gemini: 'gemini-cli',
	'copilot-cli': 'copilot-cli',
	copilot: 'copilot-cli',
};

const STORE_BY_PROVIDER: Readonly<Partial<Record<FolderTrustProvider, FolderTrustStore>>> = {
	'qwen3-coder': 'qwen-trusted-folders',
	antigravity: 'antigravity-trusted-workspaces',
};

function commandName(command: string): string {
	return path
		.basename(command.replace(/\\/g, '/'))
		.toLowerCase()
		.replace(/\.(exe|cmd|bat|ps1)$/, '');
}

function folderTrustProvider(names: ReadonlyArray<string | undefined>): FolderTrustProvider | null {
	for (const name of names) {
		if (!name) continue;
		const provider = PROVIDER_BY_NAME[name] ?? PROVIDER_BY_NAME[commandName(name)];
		if (provider) return provider;
	}
	return null;
}

/**
 * Which trust file a spawn needs, from any of the names it carries (provider
 * id, spawn label, command). Null for every provider that needs none.
 */
export function folderTrustStoreFor(
	...names: ReadonlyArray<string | undefined>
): FolderTrustStore | null {
	const provider = folderTrustProvider(names);
	return provider ? (STORE_BY_PROVIDER[provider] ?? null) : null;
}

/**
 * The env vars that pre-answer folder trust, for the providers that read one.
 * Merged over the spawn's own env, locally and in the SSH script.
 *
 * - Gemini CLI: headless in an untrusted folder it exits with
 *   FatalUntrustedWorkspaceError, and with folder trust on (its default) it
 *   ignores `-y` there. `GEMINI_CLI_TRUST_WORKSPACE=true` is the documented
 *   headless bypass (docs/cli/trusted-folders.md); a CLI too old to know it
 *   ignores it, where `--skip-trust` would be refused as an unknown flag.
 * - Copilot CLI: `copilot -p` never prompts, but in an untrusted folder it
 *   silently skips the repo's settings, skills, plugins, MCP servers and
 *   hooks. Exactly `COPILOT_ALLOW_ALL=true` trusts the working directory
 *   (`copilot help environment`, 1.0.95). It ALSO auto-approves every tool, so
 *   it goes only on a run that already carries `--allow-all` / `--yolo`. A
 *   read-only run (a deny list) and a native SDK session that asks Maestro for
 *   each permission never get it; the SDK session is trusted through
 *   `trustWorkingDirectory` instead.
 */
export function folderTrustEnv(
	names: ReadonlyArray<string | undefined>,
	command: string,
	args: readonly string[]
): Record<string, string> {
	if (commandName(command) === 'ssh') return {};
	const provider = folderTrustProvider([...names, command]);
	if (provider === 'gemini-cli') return { GEMINI_CLI_TRUST_WORKSPACE: 'true' };
	if (provider === 'copilot-cli' && args.some((arg) => arg === '--allow-all' || arg === '--yolo')) {
		return { COPILOT_ALLOW_ALL: 'true' };
	}
	return {};
}

/**
 * The extra folders a spawn grants on its command line, which Antigravity
 * also trusts: every `--add-dir <dir>` and `--add-dir=<dir>`. Qwen Code trusts
 * its cwd only.
 */
export function folderTrustExtraDirs(store: FolderTrustStore, args: readonly string[]): string[] {
	if (store !== 'antigravity-trusted-workspaces') return [];
	const dirs: string[] = [];
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg.startsWith('--add-dir=')) dirs.push(arg.slice('--add-dir='.length));
		else if (arg === '--add-dir' && i + 1 < args.length) dirs.push(args[(i += 1)]);
	}
	return dirs.filter((dir) => dir.length > 0);
}

/** What {@link applyFolderTrustFile} did. */
export type FolderTrustResult = 'unchanged' | 'written' | 'skipped';

/**
 * Merge `dirs` into the provider's trust file, creating it when missing.
 *
 * - Qwen Code: `trustedFolders.json`, an object of `path: "TRUST_FOLDER"`, at
 *   `QWEN_CODE_TRUSTED_FOLDERS_PATH`, else under `QWEN_HOME`, else `~/.qwen`. A
 *   folder already trusted (`TRUST_FOLDER` or `TRUST_PARENT`) is left alone; a
 *   `DO_NOT_TRUST` one becomes `TRUST_FOLDER`.
 * - Antigravity: `trustedWorkspaces`, a list in
 *   `~/.gemini/antigravity-cli/settings.json`.
 *
 * `dirs[0]` is the spawn's cwd, which later relative folders resolve against.
 * Each folder goes in as given (resolved) and with symlinks resolved, since a
 * CLI may compare either. Every other key in the file is kept. The file is
 * replaced atomically (a temp file renamed over it, through a symlink to its
 * target), and never touched when it holds something other than a JSON
 * object: a trust file Maestro cannot read is left for its owner.
 *
 * SELF-CONTAINED ON PURPOSE: {@link buildRemoteFolderTrustLine} sends this
 * function's source to `node` on an SSH remote, so it may use only its
 * arguments and Node globals. No imports, no module-level names, no helper
 * functions. Its source may span lines and hold comments: the remote bash
 * reads the whole single-quoted script as one word.
 */
export function applyFolderTrustFile(
	store: string,
	dirs: string[],
	env: Record<string, string | undefined>,
	fsApi: typeof fs,
	pathApi: typeof path,
	home: string
): FolderTrustResult {
	const qwen = store === 'qwen-trusted-folders';
	let file = qwen
		? env.QWEN_CODE_TRUSTED_FOLDERS_PATH ||
			pathApi.join(env.QWEN_HOME || pathApi.join(home, '.qwen'), 'trustedFolders.json')
		: pathApi.join(home, '.gemini', 'antigravity-cli', 'settings.json');
	const wanted: string[] = [];
	for (const dir of dirs) {
		// The first folder is the spawn's cwd; a relative `--add-dir` is relative to it.
		const resolved = pathApi.resolve(dirs[0], dir);
		if (wanted.indexOf(resolved) < 0) wanted.push(resolved);
		try {
			const real = fsApi.realpathSync.native(resolved);
			if (wanted.indexOf(real) < 0) wanted.push(real);
		} catch {
			// A folder that does not exist yet is trusted as given.
		}
	}
	if (wanted.length === 0) return 'unchanged';
	let text: string | null = null;
	let mode = 0o600;
	try {
		file = fsApi.realpathSync.native(file);
		mode = fsApi.statSync(file).mode & 0o777;
		text = fsApi.readFileSync(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'skipped';
	}
	let data: Record<string, unknown> = {};
	if (text !== null && text.trim() !== '') {
		try {
			data = JSON.parse(text);
		} catch {
			return 'skipped';
		}
		if (!data || typeof data !== 'object' || Array.isArray(data)) return 'skipped';
	}
	let changed = false;
	if (qwen) {
		for (const dir of wanted) {
			if (data[dir] !== 'TRUST_FOLDER' && data[dir] !== 'TRUST_PARENT') {
				data[dir] = 'TRUST_FOLDER';
				changed = true;
			}
		}
	} else {
		const list = data.trustedWorkspaces === undefined ? [] : data.trustedWorkspaces;
		if (!Array.isArray(list)) return 'skipped';
		for (const dir of wanted) {
			if (list.indexOf(dir) < 0) {
				list.push(dir);
				changed = true;
			}
		}
		data.trustedWorkspaces = list;
	}
	if (!changed) return 'unchanged';
	const temp = `${file}.maestro-${process.pid}-${Date.now()}.tmp`;
	try {
		fsApi.mkdirSync(pathApi.dirname(file), { recursive: true, mode: 0o700 });
		fsApi.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode });
		fsApi.renameSync(temp, file);
		return 'written';
	} catch {
		try {
			fsApi.unlinkSync(temp);
		} catch {
			// Nothing was written.
		}
		return 'skipped';
	}
}

/** What a local spawn hands {@link ensureFolderTrust}. */
export interface FolderTrustSpawn {
	/** Provider id or spawn label, when the caller knows one. */
	names?: ReadonlyArray<string | undefined>;
	command: string;
	args: readonly string[];
	cwd: string | undefined;
	env: Record<string, string | undefined>;
}

// Trust a folder once per process: the file only grows, so a second spawn in
// the same folder has nothing to add and need not read it again.
const trustedThisProcess = new Set<string>();

/**
 * Make sure a LOCAL spawn's folders are trusted by its provider, for the two
 * providers whose trust lives in a file (see the module comment). A no-op for
 * every other provider and for an `ssh` launch. Never throws: a trust file it
 * cannot update leaves the spawn as it would have run before.
 */
export function ensureFolderTrust(spawn: FolderTrustSpawn): FolderTrustResult | null {
	// An SSH launch's cwd is a path on the remote; its stdin script trusts it
	// there (buildRemoteFolderTrustLine), never in this machine's file.
	if (commandName(spawn.command) === 'ssh') return null;
	const store = folderTrustStoreFor(...(spawn.names ?? []), spawn.command);
	if (!store || !spawn.cwd) return null;
	const dirs = [spawn.cwd, ...folderTrustExtraDirs(store, spawn.args)];
	const key = [
		store,
		spawn.env.QWEN_CODE_TRUSTED_FOLDERS_PATH ?? '',
		spawn.env.QWEN_HOME ?? '',
		...dirs,
	].join('\0');
	if (trustedThisProcess.has(key)) return 'unchanged';
	let result: FolderTrustResult;
	try {
		result = applyFolderTrustFile(store, dirs, spawn.env, fs, path, os.homedir());
	} catch {
		return 'skipped';
	}
	if (result !== 'skipped') trustedThisProcess.add(key);
	return result;
}

/** Tests only: forget which folders this process already trusted. */
export function resetFolderTrustCacheForTests(): void {
	trustedThisProcess.clear();
}

/**
 * The line an SSH remote's stdin script runs, after its `cd` and env exports,
 * to trust the folder there the way {@link ensureFolderTrust} does locally.
 * Null for a provider that needs no trust file. Best effort: with no `node` on
 * the remote, or any failure, the line does nothing and the spawn goes on.
 */
export function buildRemoteFolderTrustLine(
	command: string,
	args: readonly string[]
): string | null {
	const store = folderTrustStoreFor(command);
	if (!store) return null;
	const extraDirs = folderTrustExtraDirs(store, args);
	const script =
		`(${applyFolderTrustFile.toString()})(${JSON.stringify(store)},` +
		`[process.cwd()].concat(${JSON.stringify(extraDirs)}),process.env,` +
		`require('fs'),require('path'),require('os').homedir());`;
	// `</dev/null`: bash reads this very script from stdin, which `node` must not eat.
	return `{ command -v node >/dev/null 2>&1 && node -e ${shellEscape(script)} </dev/null; } >/dev/null 2>&1 || true`;
}
