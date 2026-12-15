import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import * as path from 'path';

const MAX_PARENT_WALK_DEPTH = 64;
const WORKTREE_CACHE_TTL_MS = 5_000;
const MAX_WORKTREE_CACHE_ENTRIES = 256;

export interface LocalGitDirInfo {
	/** True when `cwd` is inside a git working tree (mirrors `git rev-parse --is-inside-work-tree`). */
	isWorkTree: boolean;
	/** Absolute path to this worktree's git directory (`.git` dir or resolved `gitdir:` target). */
	gitDir: string | null;
	/** Absolute path to the shared common git directory (differs from `gitDir` for linked worktrees). */
	commonDir: string | null;
	/** Worktree root directory where `.git` was found, if `isWorkTree` is true. */
	workTreeRoot: string | null;
}

export interface LocalGitConfigStat {
	configPath: string;
	mtimeMs: number;
	size: number;
	/**
	 * Composite signature across repo config, optional worktree config, global
	 * user git config files (`~/.gitconfig`, XDG git config, or
	 * `GIT_CONFIG_GLOBAL`), and effective system git config. `statLocalGitConfig`
	 * returns `null` (bypassing caching) if any watched config uses `[include]` /
	 * `[includeIf]`, exceeds the inspect size cap, effective system config cannot
	 * be established, or env-injected git config overrides are active.
	 */
	signature: string;
}

export interface LocalGitSignatureWithRoot {
	signature: string;
	workTreeRoot: string | null;
}

interface WorkTreeCacheEntry {
	expiresAt: number;
	realRoot: string | null;
}

const NOT_A_WORK_TREE: LocalGitDirInfo = {
	isWorkTree: false,
	gitDir: null,
	commonDir: null,
	workTreeRoot: null,
};

/** Positive-only short-TTL cache for `isLocalGitWorkTree(cwd)`. Negative results are never cached. */
const workTreeCache = new Map<string, WorkTreeCacheEntry>();

/** Listeners notified whenever `invalidateLocalGitCache` is called (e.g. branch/tag caches). */
const cacheInvalidationListeners = new Set<(cwd?: string) => void>();

export function onLocalGitCacheInvalidate(listener: (cwd?: string) => void): () => void {
	cacheInvalidationListeners.add(listener);
	return () => {
		cacheInvalidationListeners.delete(listener);
	};
}

async function isGitMetadataDir(dir: string): Promise<boolean> {
	const name = path.basename(dir);
	if (name === '.git') return true;
	if (name.toLowerCase() !== '.git') return false;
	if (process.platform === 'win32') return true;
	if (process.platform !== 'darwin') return false;
	// On macOS, APFS volumes may be case-sensitive (a real working directory
	// named `.GIT`, even if it holds ordinary files named `HEAD` or `commondir`)
	// or case-insensitive (`.GIT` aliasing the repo's `.git` dir). First check
	// filesystem identity (`dev` + `ino`) against the sibling `.git` path: on a
	// case-sensitive volume they never share an inode, so `.GIT` is never treated
	// as Git metadata. On a case-insensitive volume they share an inode, and we
	// confirm Git metadata layout (matching `git rev-parse --is-inside-work-tree`
	// for an ordinary empty `sub/.GIT` directory vs the repo's `.git` alias).
	const lowerSibling = path.join(path.dirname(dir), '.git');
	const [dirStat, lowerStat] = await Promise.all([safeStat(dir), safeStat(lowerSibling)]);
	if (!dirStat || !lowerStat) return false;
	const dirIno = (dirStat as { ino?: unknown }).ino;
	const lowerIno = (lowerStat as { ino?: unknown }).ino;
	const dirDev = (dirStat as { dev?: unknown }).dev;
	const lowerDev = (lowerStat as { dev?: unknown }).dev;
	if (
		typeof dirIno !== 'number' ||
		typeof lowerIno !== 'number' ||
		dirIno <= 0 ||
		dirDev !== lowerDev ||
		dirIno !== lowerIno
	) {
		return false;
	}
	const headStat = await safeStat(path.join(dir, 'HEAD'));
	if (!isStatFile(headStat)) return false;
	const [objectsStat, refsStat, commondirStat] = await Promise.all([
		safeStat(path.join(dir, 'objects')),
		safeStat(path.join(dir, 'refs')),
		safeStat(path.join(dir, 'commondir')),
	]);
	return (isStatDirectory(objectsStat) && isStatDirectory(refsStat)) || isStatFile(commondirStat);
}

export function normalizeLocalGitCachePath(
	p: string,
	platform: NodeJS.Platform = process.platform
): string {
	const resolved = path.resolve(p);
	// Only fold case on Windows: macOS supports case-sensitive APFS volumes where
	// `/work/Repo` and `/work/repo` are distinct repositories.
	return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function localGitPathsOverlap(a: string, b: string): boolean {
	if (a === b) return true;
	const aWithSep = a.endsWith(path.sep) ? a : `${a}${path.sep}`;
	const bWithSep = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
	return a.startsWith(bWithSep) || b.startsWith(aWithSep);
}

async function canonicalizeStartDir(cwd: string): Promise<string> {
	const resolved = path.resolve(cwd);
	if (typeof fs.realpath !== 'function') {
		return resolved;
	}
	try {
		const real = await fs.realpath(resolved);
		return typeof real === 'string' && real.length > 0 ? path.resolve(real) : resolved;
	} catch {
		return resolved;
	}
}

function isStatDirectory(st: unknown): boolean {
	return (
		typeof st === 'object' &&
		st !== null &&
		typeof (st as { isDirectory?: unknown }).isDirectory === 'function' &&
		(st as { isDirectory: () => boolean }).isDirectory()
	);
}

function isStatFile(st: unknown): boolean {
	return (
		typeof st === 'object' &&
		st !== null &&
		typeof (st as { isFile?: unknown }).isFile === 'function' &&
		(st as { isFile: () => boolean }).isFile()
	);
}

async function safeStat(target: string): Promise<Awaited<ReturnType<typeof fs.stat>> | null> {
	try {
		return await fs.stat(target);
	} catch {
		return null;
	}
}

async function isBareGitDirectory(dir: string): Promise<boolean> {
	// Fast check: ordinary directories almost never contain a `HEAD` file.
	const headStat = await safeStat(path.join(dir, 'HEAD'));
	if (!isStatFile(headStat)) return false;
	const [objectsStat, refsStat] = await Promise.all([
		safeStat(path.join(dir, 'objects')),
		safeStat(path.join(dir, 'refs')),
	]);
	return isStatDirectory(objectsStat) && isStatDirectory(refsStat);
}

/**
 * Walk up from `cwd` (capped at 64 parent levels, safe on Windows drive roots
 * and UNC shares) to discover the enclosing local git repository layout.
 *
 * Mirrors `git rev-parse --is-inside-work-tree`:
 * - Returns `{ isWorkTree: true, gitDir, commonDir, workTreeRoot }` for a normal
 *   repo root/subdirectory, linked worktree (`.git` file + `commondir`), or submodule.
 * - Returns `{ isWorkTree: false, ... }` when `cwd` is inside a `.git` directory,
 *   inside a bare repository, does not exist, or has no enclosing git repo.
 */
export async function resolveLocalGitDir(cwd: string): Promise<LocalGitDirInfo> {
	if (!cwd || typeof cwd !== 'string') {
		return NOT_A_WORK_TREE;
	}

	// Canonicalize symlinks before walking parents so symlinked working directories
	// resolve against their physical repository ancestors, matching git's own discovery.
	let dir = await canonicalizeStartDir(cwd);
	for (let depth = 0; depth < MAX_PARENT_WALK_DEPTH; depth++) {
		// Inside a `.git` directory (e.g. `<repo>/.git` or `<repo>/.git/objects`):
		// git considers this NOT inside a working tree.
		if (await isGitMetadataDir(dir)) {
			return {
				isWorkTree: false,
				gitDir: dir,
				commonDir: dir,
				workTreeRoot: null,
			};
		}

		const dotGit = path.join(dir, '.git');
		const dotGitStat = await safeStat(dotGit);
		if (isStatDirectory(dotGitStat)) {
			return {
				isWorkTree: true,
				gitDir: dotGit,
				commonDir: dotGit,
				workTreeRoot: dir,
			};
		}

		if (isStatFile(dotGitStat)) {
			try {
				if (typeof fs.readFile !== 'function') {
					return NOT_A_WORK_TREE;
				}
				const text = await fs.readFile(dotGit, 'utf-8');
				const match = /^gitdir:\s*(.+)$/m.exec(text);
				if (!match) return NOT_A_WORK_TREE;

				const gitDir = path.resolve(dir, match[1].trim());
				const gitDirStat = await safeStat(gitDir);
				if (!isStatDirectory(gitDirStat)) {
					return NOT_A_WORK_TREE;
				}

				// Linked worktrees store shared refs/config in `<commondir>`.
				let commonDir = gitDir;
				try {
					const common = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf-8')).trim();
					if (common) {
						commonDir = path.resolve(gitDir, common);
					}
				} catch {
					// Not a linked worktree (e.g. submodule): config and refs live directly in gitDir.
				}

				return {
					isWorkTree: true,
					gitDir,
					commonDir,
					workTreeRoot: dir,
				};
			} catch {
				return NOT_A_WORK_TREE;
			}
		}

		// At depth 0, if `.git` was not found directly inside `dir`, verify that `dir`
		// itself exists and is a directory before checking bare layout or walking up.
		// This avoids false positives for nonexistent paths inside an existing repo
		// while keeping the repo-root fast path at a single `stat` syscall.
		if (depth === 0) {
			const cwdStat = await safeStat(dir);
			if (!isStatDirectory(cwdStat)) {
				return NOT_A_WORK_TREE;
			}
		}

		// Bare repositories have `HEAD` + `objects/` + `refs/` directly without `.git`.
		// Stop walking up here so a bare repo nested inside a worktree is not misclassified.
		if (await isBareGitDirectory(dir)) {
			return {
				isWorkTree: false,
				gitDir: dir,
				commonDir: dir,
				workTreeRoot: null,
			};
		}

		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}

	return NOT_A_WORK_TREE;
}

/**
 * Fast local equivalent of `git rev-parse --is-inside-work-tree` without
 * spawning a git child process.
 *
 * Uses a 5 s positive-only TTL cache: negative results are never cached so
 * `git init` is reflected immediately.
 */
export async function isLocalGitWorkTree(cwd: string): Promise<boolean> {
	if (!cwd || typeof cwd !== 'string') return false;
	const key = normalizeLocalGitCachePath(cwd);
	const now = Date.now();
	const cached = workTreeCache.get(key);
	if (cached !== undefined) {
		if (cached.expiresAt > now) {
			return true;
		}
		workTreeCache.delete(key);
	}

	try {
		const info = await resolveLocalGitDir(cwd);
		if (info.isWorkTree) {
			workTreeCache.set(key, {
				expiresAt: Date.now() + WORKTREE_CACHE_TTL_MS,
				realRoot: info.workTreeRoot ? normalizeLocalGitCachePath(info.workTreeRoot) : null,
			});
			if (workTreeCache.size > MAX_WORKTREE_CACHE_ENTRIES) {
				const cutoff = Date.now();
				for (const [k, entry] of workTreeCache) {
					if (entry.expiresAt <= cutoff) workTreeCache.delete(k);
				}
				while (workTreeCache.size > MAX_WORKTREE_CACHE_ENTRIES) {
					const oldest = workTreeCache.keys().next().value;
					if (oldest === undefined) break;
					workTreeCache.delete(oldest);
				}
			}
			return true;
		}
		workTreeCache.delete(key);
		return false;
	} catch {
		return false;
	}
}

/**
 * Invalidate local git discovery caches (and registered branch/tag/log caches).
 * Call with no arguments to clear all entries, or with `cwd` to clear matching
 * and overlapping repo paths.
 */
export function invalidateLocalGitCache(cwd?: string): void {
	if (!cwd) {
		workTreeCache.clear();
	} else {
		const target = normalizeLocalGitCachePath(cwd);
		for (const [key, entry] of [...workTreeCache.entries()]) {
			if (
				localGitPathsOverlap(key, target) ||
				(entry.realRoot !== null && localGitPathsOverlap(entry.realRoot, target))
			) {
				workTreeCache.delete(key);
			}
		}
	}
	for (const listener of cacheInvalidationListeners) {
		listener(cwd);
	}
}

/**
 * Read the current branch name directly from `<gitDir>/HEAD`:
 * - `ref: refs/heads/<branch>` -> `<branch>`
 * - detached 40-char (SHA-1) or 64-char (SHA-256) hex commit -> `'HEAD'`
 * - Any unexpected format, reftable sentinel, non-worktree, or read error -> `null`
 *   (caller falls back to `execGitReadOnly(['rev-parse', '--abbrev-ref', 'HEAD'])`).
 */
export async function readLocalGitBranch(cwd: string): Promise<string | null> {
	try {
		if (typeof fs.readFile !== 'function') return null;
		const info = await resolveLocalGitDir(cwd);
		if (!info.isWorkTree || !info.gitDir) return null;

		const raw = await fs.readFile(path.join(info.gitDir, 'HEAD'), 'utf-8');
		if (typeof raw !== 'string') return null;
		const content = raw.trim();
		if (!content) return null;

		if (isReftableHeadContent(content)) return null;

		const refMatch = /^ref:\s+refs\/heads\/([^\r\n]+)$/.exec(content);
		if (refMatch) {
			const branch = refMatch[1].trim();
			if (!branch || branch === '.invalid') return null;
			return branch;
		}

		if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(content)) {
			return 'HEAD';
		}

		return null;
	} catch {
		return null;
	}
}

async function statEntrySignature(target: string): Promise<string | null> {
	const st = await safeStat(target);
	if (
		!st ||
		typeof (st as { mtimeMs?: unknown }).mtimeMs !== 'number' ||
		typeof (st as { size?: unknown }).size !== 'number'
	) {
		return null;
	}
	const ctimePart =
		typeof (st as { ctimeMs?: unknown }).ctimeMs === 'number'
			? `:${(st as { ctimeMs: number }).ctimeMs}`
			: '';
	return `${st.mtimeMs}${ctimePart}:${st.size}`;
}

const MAX_REF_SUBDIR_DEPTH = 6;

async function statRefTreeSignature(rootDir: string, depth = 0): Promise<string> {
	const rootSig = await statEntrySignature(rootDir);
	if (rootSig === null) return '-';
	if (depth >= MAX_REF_SUBDIR_DEPTH) return rootSig;
	let entries: unknown;
	try {
		entries = await fs.readdir(rootDir, { withFileTypes: true });
	} catch {
		return rootSig;
	}
	if (!Array.isArray(entries)) return rootSig;
	const subdirs: string[] = [];
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i] as { name?: unknown; isDirectory?: () => boolean } | null;
		if (
			entry &&
			typeof entry.name === 'string' &&
			typeof entry.isDirectory === 'function' &&
			entry.isDirectory()
		) {
			subdirs.push(entry.name);
		}
	}
	if (subdirs.length === 0) return rootSig;
	subdirs.sort();
	const childSigs = await Promise.all(
		subdirs.map(
			async (name) => `${name}=${await statRefTreeSignature(path.join(rootDir, name), depth + 1)}`
		)
	);
	return `${rootSig}(${childSigs.join(',')})`;
}

const REFTABLE_HEAD_RE = /^ref:\s+refs\/heads\/\.invalid$/;

function isReftableHeadContent(headContent: string | null): boolean {
	return headContent !== null && REFTABLE_HEAD_RE.test(headContent);
}

async function isReftableRepo(
	info: LocalGitDirInfo,
	headContentPromise: Promise<string | null>
): Promise<boolean> {
	if (!info.gitDir || !info.commonDir) return false;
	const tablesTargets = [path.join(info.commonDir, 'reftable', 'tables.list')];
	if (info.gitDir !== info.commonDir) {
		tablesTargets.push(path.join(info.gitDir, 'reftable', 'tables.list'));
	}
	const [headContent, ...tablesStats] = await Promise.all([
		headContentPromise,
		...tablesTargets.map(safeStat),
	]);
	return isReftableHeadContent(headContent) || tablesStats.some((st) => isStatFile(st));
}

async function statLocalGitRefsSignatureForInfo(
	info: LocalGitDirInfo,
	prefetchedHeadContent?: Promise<string | null>
): Promise<string | null> {
	if (!info.isWorkTree || !info.gitDir || !info.commonDir) {
		return null;
	}

	const headPath = path.join(info.gitDir, 'HEAD');
	const headContentPromise = prefetchedHeadContent ?? safeReadTrimmedFile(headPath);

	const fileTargets: string[] = [headPath, path.join(info.gitDir, 'FETCH_HEAD')];
	if (info.commonDir !== info.gitDir) {
		fileTargets.push(path.join(info.commonDir, 'HEAD'));
	}
	fileTargets.push(path.join(info.commonDir, 'packed-refs'));

	const refRoots = [
		path.join(info.commonDir, 'refs', 'heads'),
		path.join(info.commonDir, 'refs', 'tags'),
		path.join(info.commonDir, 'refs', 'remotes'),
	];

	const [reftable, fileResults, refResults] = await Promise.all([
		isReftableRepo(info, headContentPromise),
		Promise.all(fileTargets.map(statEntrySignature)),
		Promise.all(refRoots.map((root) => statRefTreeSignature(root))),
	]);

	// Reftable repos store refs under `reftable/` rather than loose `refs/*` and
	// `packed-refs`; return `null` so callers bypass ref caching and query git fresh.
	if (reftable) {
		return null;
	}

	let foundAny = false;
	const parts: string[] = [];
	for (const sig of fileResults) {
		if (sig !== null) {
			foundAny = true;
			parts.push(sig);
		} else {
			parts.push('-');
		}
	}
	for (const sig of refResults) {
		if (sig !== '-') foundAny = true;
		parts.push(sig);
	}

	if (!foundAny) return null;
	return `${info.gitDir}|${info.commonDir}|${parts.join('|')}`;
}

/**
 * Fast parallel `stat` signature across `HEAD`, `FETCH_HEAD`, `packed-refs`,
 * and the `refs/heads`, `refs/tags`, and `refs/remotes` directory trees,
 * returning both the signature and canonical `workTreeRoot`.
 *
 * Returns `null` for non-worktrees, un-stat'able repos, or reftable repos
 * (`ref: refs/heads/.invalid` or `reftable/tables.list`), signaling callers
 * to bypass cross-call ref caching.
 */
export async function statLocalGitRefsSignatureWithRoot(
	cwd: string
): Promise<LocalGitSignatureWithRoot | null> {
	const info = await resolveLocalGitDir(cwd);
	const signature = await statLocalGitRefsSignatureForInfo(info);
	if (signature === null) return null;
	return { signature, workTreeRoot: info.workTreeRoot };
}

/**
 * Fast parallel `stat` signature across `HEAD`, `FETCH_HEAD`, `packed-refs`,
 * and the `refs/heads`, `refs/tags`, and `refs/remotes` directory trees
 * (including nested namespaces like `refs/heads/feature/*`, covering both
 * `gitDir` and `commonDir` for linked worktrees).
 *
 * Returns `null` when `cwd` is not a local git worktree, no metadata can be
 * stat'd, or the repo uses the reftable backend, signaling callers to bypass
 * cross-call ref caching.
 */
export async function statLocalGitRefsSignature(cwd: string): Promise<string | null> {
	const info = await resolveLocalGitDir(cwd);
	return statLocalGitRefsSignatureForInfo(info);
}

async function safeReadTrimmedFile(target: string): Promise<string | null> {
	if (typeof fs.readFile !== 'function') return null;
	try {
		const raw = await fs.readFile(target, 'utf-8');
		return typeof raw === 'string' ? raw.trim() : null;
	} catch {
		return null;
	}
}

function isSafeRelativeRefPath(refPath: string): boolean {
	if (!refPath || path.isAbsolute(refPath) || refPath.includes('\0') || refPath.includes('\\')) {
		return false;
	}
	if (/^[a-zA-Z]:/.test(refPath)) return false;
	const segments = refPath.split('/');
	return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/**
 * Revalidation signature for local `git:log` caching.
 *
 * Combines `statLocalGitRefsSignature` with `.git/HEAD` content, the resolved
 * symbolic HEAD target ref's commit hash + stat, and `.git/logs/HEAD` stat so
 * commits, amends, resets, checkouts, rebases, and any ref updates invalidate
 * immediately even within the same filesystem timestamp tick.
 *
 * Returns `null` for non-worktrees, un-stat'able repos, or reftable repos
 * (`ref: refs/heads/.invalid` or `reftable/tables.list`), signaling callers
 * to bypass cross-call caching.
 */
export async function statLocalGitLogSignature(
	cwd: string
): Promise<LocalGitSignatureWithRoot | null> {
	const info = await resolveLocalGitDir(cwd);
	if (!info.isWorkTree || !info.gitDir || !info.commonDir) {
		return null;
	}

	const headPath = path.join(info.gitDir, 'HEAD');
	const headLogPath = path.join(info.gitDir, 'logs', 'HEAD');
	const headContentPromise = safeReadTrimmedFile(headPath);

	const [refsSig, headContent, headLogSig] = await Promise.all([
		statLocalGitRefsSignatureForInfo(info, headContentPromise),
		headContentPromise,
		statEntrySignature(headLogPath),
	]);

	if (refsSig === null) {
		return null;
	}

	let headRefPart = '-';
	if (headContent) {
		const symRefMatch = /^ref:\s+([^\r\n]+)$/.exec(headContent);
		if (symRefMatch) {
			const refRel = symRefMatch[1].trim();
			if (isSafeRelativeRefPath(refRel)) {
				const refBaseDir =
					info.commonDir !== info.gitDir &&
					(refRel.startsWith('refs/bisect/') ||
						refRel.startsWith('refs/rewritten/') ||
						refRel.startsWith('refs/worktree/'))
						? info.gitDir
						: info.commonDir;
				const refFilePath = path.join(refBaseDir, ...refRel.split('/'));
				const [refContent, refStat] = await Promise.all([
					safeReadTrimmedFile(refFilePath),
					statEntrySignature(refFilePath),
				]);
				headRefPart = `${refContent ?? '-'}@${refStat ?? '-'}`;
			}
		}
	}

	return {
		signature: `${refsSig}|head=${headContent ?? '-'}|headRef=${headRefPart}|headLog=${headLogSig ?? '-'}`,
		workTreeRoot: info.workTreeRoot,
	};
}

const MAX_INSPECTED_GIT_CONFIG_BYTES = 256 * 1024;
const GIT_CONFIG_INCLUDE_PATTERN = /^\s*\[include(?:if)?\b/im;

function isGitEnvTruthy(value: string | undefined): boolean {
	if (!value) return false;
	const normalized = value.trim().toLowerCase();
	return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function resolveGitConfigOverridePath(rawPath: string, cwd: string): string {
	return path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
}

function getGlobalGitConfigPaths(cwd: string): string[] {
	const globalOverride = process.env.GIT_CONFIG_GLOBAL;
	if (globalOverride !== undefined) {
		const trimmed = globalOverride.trim();
		// Explicit empty string disables global config in git.
		return trimmed.length > 0 ? [resolveGitConfigOverridePath(trimmed, cwd)] : [];
	}
	const paths: string[] = [];
	const home = os.homedir();
	if (home) {
		paths.push(path.join(home, '.gitconfig'));
	}
	const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim();
	if (xdgConfigHome) {
		paths.push(path.join(resolveGitConfigOverridePath(xdgConfigHome, cwd), 'git', 'config'));
	} else if (home) {
		paths.push(path.join(home, '.config', 'git', 'config'));
	}
	return paths;
}

let cachedDefaultSystemGitConfigKey: string | null = null;
let cachedDefaultSystemGitConfigPromise: Promise<string[] | null> | null = null;

function execGitProbe(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		try {
			const child = execFile(
				'git',
				args,
				{ timeout: 2000, windowsHide: true, encoding: 'utf8' },
				(err, stdout, stderr) => {
					const out = typeof stdout === 'string' ? stdout : '';
					const errOut = typeof stderr === 'string' ? stderr : '';
					if (err) {
						resolve({ ok: false, stdout: out, stderr: errOut });
						return;
					}
					resolve({ ok: true, stdout: out, stderr: errOut });
				}
			);
			// Guard against mocked child_process.execFile stubs in unit tests that
			// return undefined and never invoke the callback.
			if (!child || typeof child.on !== 'function') {
				resolve({ ok: false, stdout: '', stderr: '' });
			}
		} catch {
			resolve({ ok: false, stdout: '', stderr: '' });
		}
	});
}

async function resolveDefaultSystemGitConfigPaths(): Promise<string[] | null> {
	const envKey = `${process.platform}|${process.env.PATH ?? ''}|${process.env.GIT_EXEC_PATH ?? ''}|${process.env.PROGRAMDATA ?? ''}`;
	if (cachedDefaultSystemGitConfigPromise && cachedDefaultSystemGitConfigKey === envKey) {
		return cachedDefaultSystemGitConfigPromise;
	}
	cachedDefaultSystemGitConfigKey = envKey;
	cachedDefaultSystemGitConfigPromise = (async () => {
		const [execPathProbe, systemOriginProbe] = await Promise.all([
			execGitProbe(['--exec-path']),
			execGitProbe(['config', '--system', '--show-origin', '--list', '--null']),
		]);
		const execPath = execPathProbe.ok ? execPathProbe.stdout.trim() : '';
		if (!execPath) {
			// Cannot establish Git's default system config location; fail closed.
			return null;
		}
		const candidates = new Set<string>();
		if (systemOriginProbe.ok) {
			if (systemOriginProbe.stdout.length > 0) {
				const tokens = systemOriginProbe.stdout.split('\0');
				for (let i = 0; i < tokens.length; i += 2) {
					const origin = tokens[i];
					if (origin.startsWith('file:')) {
						const filePath = origin.slice('file:'.length).trim();
						if (filePath.length > 0) {
							candidates.add(path.normalize(filePath));
						}
					}
				}
			}
		} else {
			// When the default system config does not exist yet, Git exits non-zero
			// and prints its compiled-in path (`unable to read config file '...'`).
			const missingMatch = /unable to read config file ['"]([^'"]+)['"]/i.exec(
				systemOriginProbe.stderr
			);
			if (missingMatch?.[1] && /no such file|does not exist/i.test(systemOriginProbe.stderr)) {
				candidates.add(path.normalize(missingMatch[1]));
			} else {
				// System config probe failed for an unexpected reason; fail closed.
				return null;
			}
		}
		const normalizedExec = path.normalize(execPath);
		const prefix = path.dirname(path.dirname(normalizedExec));
		if (prefix && prefix !== normalizedExec) {
			candidates.add(path.join(prefix, 'etc', 'gitconfig'));
			const parentPrefix = path.dirname(prefix);
			if (parentPrefix && parentPrefix !== prefix) {
				candidates.add(path.join(parentPrefix, 'etc', 'gitconfig'));
			}
		}
		if (process.platform === 'win32') {
			candidates.add(path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Git', 'config'));
		} else {
			candidates.add('/etc/gitconfig');
			if (process.platform === 'darwin') {
				candidates.add('/opt/homebrew/etc/gitconfig');
				candidates.add('/usr/local/etc/gitconfig');
			}
		}
		return Array.from(candidates);
	})();
	return cachedDefaultSystemGitConfigPromise;
}

async function getSystemGitConfigPaths(cwd: string): Promise<string[] | null> {
	if (isGitEnvTruthy(process.env.GIT_CONFIG_NOSYSTEM)) {
		return [];
	}
	const systemOverride = process.env.GIT_CONFIG_SYSTEM;
	if (systemOverride !== undefined) {
		const trimmed = systemOverride.trim();
		// Explicit empty string disables system config in git.
		return trimmed.length > 0 ? [resolveGitConfigOverridePath(trimmed, cwd)] : [];
	}
	return resolveDefaultSystemGitConfigPaths();
}

async function inspectGitConfigFileForCache(
	filePath: string
): Promise<
	| { status: 'missing' }
	| { status: 'uncacheable' }
	| { status: 'ok'; sig: string; mtimeMs: number; size: number }
> {
	const st = await safeStat(filePath);
	if (!st) return { status: 'missing' };
	if (
		!isStatFile(st) ||
		typeof (st as { mtimeMs?: unknown }).mtimeMs !== 'number' ||
		typeof (st as { size?: unknown }).size !== 'number'
	) {
		return { status: 'uncacheable' };
	}
	const mtimeMs = (st as { mtimeMs: number }).mtimeMs;
	const size = (st as { size: number }).size;
	if (size > MAX_INSPECTED_GIT_CONFIG_BYTES) {
		return { status: 'uncacheable' };
	}
	try {
		const content = await fs.readFile(filePath, 'utf8');
		if (typeof content !== 'string' || GIT_CONFIG_INCLUDE_PATTERN.test(content)) {
			return { status: 'uncacheable' };
		}
	} catch {
		return { status: 'uncacheable' };
	}
	return { status: 'ok', sig: `${filePath}:${mtimeMs}:${size}`, mtimeMs, size };
}

/**
 * Stat `<commonDir>/config` plus optional worktree, global, and effective
 * system git config files for mtime + size revalidation of cached `git:remote`
 * and `git:info` origin URL lookups.
 *
 * Returns `null` (skipping caching) whenever `[include]` / `[includeIf]`
 * directives are present, effective system config inputs cannot be established,
 * or env-injected git config overrides (`GIT_CONFIG_COUNT`,
 * `GIT_CONFIG_PARAMETERS`) could change the effective remote URL outside the
 * watched files.
 */
export async function statLocalGitConfig(
	cwd: string,
	knownConfigPath?: string
): Promise<LocalGitConfigStat | null> {
	if (
		(process.env.GIT_CONFIG_COUNT && Number(process.env.GIT_CONFIG_COUNT) > 0) ||
		process.env.GIT_CONFIG_PARAMETERS
	) {
		return null;
	}

	let configPath = knownConfigPath;
	let worktreeConfigPath: string | null = null;
	if (!configPath) {
		const info = await resolveLocalGitDir(cwd);
		if (!info.isWorkTree || !info.commonDir) return null;
		configPath = path.join(info.commonDir, 'config');
		if (info.gitDir) {
			worktreeConfigPath = path.join(info.gitDir, 'config.worktree');
		}
	}

	const [repoInspect, systemPaths] = await Promise.all([
		inspectGitConfigFileForCache(configPath),
		getSystemGitConfigPaths(cwd),
	]);
	if (repoInspect.status !== 'ok' || systemPaths === null) {
		return null;
	}

	const extraPaths = Array.from(
		new Set([
			...(worktreeConfigPath ? [worktreeConfigPath] : []),
			...getGlobalGitConfigPaths(cwd),
			...systemPaths,
		])
	);
	const extraResults = await Promise.all(extraPaths.map((p) => inspectGitConfigFileForCache(p)));
	const sigParts: string[] = [repoInspect.sig];
	for (let i = 0; i < extraResults.length; i++) {
		const res = extraResults[i];
		if (res.status === 'uncacheable') return null;
		sigParts.push(res.status === 'ok' ? res.sig : `${extraPaths[i]}:missing`);
	}

	return {
		configPath,
		mtimeMs: repoInspect.mtimeMs,
		size: repoInspect.size,
		signature: sigParts.join('|'),
	};
}
