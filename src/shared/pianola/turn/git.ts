/** What a repository's own settings add to a plain git command: aliases and hooks. */

import * as fs from 'fs';
import * as path from 'path';
import type { FinalStep } from './action-risk';
import type { Repository } from './decide-turn';
import { finalInFile, type GuardPlace } from './tool-guard';
import { execFileNoThrow } from '../../maestro-lib/launch/exec-file';
import { lookUp } from './look-up';

/** Output of a git command, or null when it failed. */
export async function gitIn(cwd: string, ...args: string[]): Promise<string | null> {
	const { exitCode, stdout } = await execFileNoThrow('git', args, cwd, {
		env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
	});
	return exitCode === 0 ? stdout.trim() : null;
}

/** Every alias git knows here, the person's own ones included. */
export async function gitAliases(cwd: string): Promise<Record<string, string>> {
	const listed = await gitIn(cwd, 'config', '--get-regexp', '^alias\\.');
	return Object.fromEntries(
		(listed ?? '')
			.split('\n')
			.map((line) => /^alias\.(\S+) (.+)$/.exec(line))
			.filter((match) => match !== null)
			.map(([, name, value]) => [name, value])
	);
}

const REPO_CACHE_TTL_MS = 15_000;
const REPO_CACHE_MAX = 64;

interface RepoCacheEntry {
	value: Repository | null;
	headPath: string;
	configPath: string;
	worktreeConfigPath: string | null;
	originHeadPath: string;
	packedRefsPath: string;
	headMtimeMs: number | null;
	configMtimeMs: number | null;
	worktreeConfigMtimeMs: number | null;
	originHeadMtimeMs: number | null;
	packedRefsMtimeMs: number | null;
	expiresAt: number;
}

const repoCache = new Map<string, RepoCacheEntry>();

/** Clear the repository metadata cache (intended for tests). */
export function clearGitRepositoryCache(): void {
	repoCache.clear();
}

interface GitWatchPaths {
	headPath: string;
	configPath: string;
	worktreeConfigPath: string | null;
	originHeadPath: string;
	packedRefsPath: string;
}

async function resolveGitWatchPathsFast(cwd: string): Promise<GitWatchPaths | null> {
	const dotGit = path.join(cwd, '.git');
	const stat = await fs.promises.stat(dotGit).catch(() => null);
	if (!stat) return null;
	let gitDir: string;
	if (stat.isDirectory()) {
		gitDir = dotGit;
	} else if (stat.isFile()) {
		const raw = await fs.promises.readFile(dotGit, 'utf8').catch(() => '');
		const match = /^gitdir:\s*(.+)$/im.exec(raw);
		if (!match) return null;
		gitDir = path.resolve(cwd, match[1].trim());
	} else {
		return null;
	}
	const commonDirRaw = await fs.promises
		.readFile(path.join(gitDir, 'commondir'), 'utf8')
		.catch(() => '');
	const commonDirTrimmed = commonDirRaw.trim();
	const commonDir = commonDirTrimmed ? path.resolve(gitDir, commonDirTrimmed) : gitDir;
	return {
		headPath: path.join(gitDir, 'HEAD'),
		configPath: path.join(commonDir, 'config'),
		worktreeConfigPath: commonDir !== gitDir ? path.join(gitDir, 'config.worktree') : null,
		originHeadPath: path.join(commonDir, 'refs', 'remotes', 'origin', 'HEAD'),
		packedRefsPath: path.join(commonDir, 'packed-refs'),
	};
}

async function statMtime(filePath: string | null): Promise<number | null> {
	if (!filePath) return null;
	const stat = await fs.promises.stat(filePath).catch(() => null);
	return stat ? stat.mtimeMs : null;
}

/** The repository around a folder, or null when there is none. */
export async function repositoryOf(cwd: string): Promise<Repository | null> {
	const now = Date.now();
	const cached = repoCache.get(cwd);
	if (cached && cached.expiresAt > now) {
		const [
			headMtimeMs,
			configMtimeMs,
			worktreeConfigMtimeMs,
			originHeadMtimeMs,
			packedRefsMtimeMs,
		] = await Promise.all([
			statMtime(cached.headPath),
			statMtime(cached.configPath),
			statMtime(cached.worktreeConfigPath),
			statMtime(cached.originHeadPath),
			statMtime(cached.packedRefsPath),
		]);
		if (
			headMtimeMs === cached.headMtimeMs &&
			configMtimeMs === cached.configMtimeMs &&
			worktreeConfigMtimeMs === cached.worktreeConfigMtimeMs &&
			originHeadMtimeMs === cached.originHeadMtimeMs &&
			packedRefsMtimeMs === cached.packedRefsMtimeMs
		) {
			return cached.value;
		}
	}
	const [branch, head, remotes, watchPaths] = await Promise.all([
		gitIn(cwd, 'symbolic-ref', '--short', 'HEAD'),
		gitIn(cwd, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'),
		gitIn(cwd, 'remote'),
		resolveGitWatchPathsFast(cwd),
	]);
	const value: Repository | null =
		remotes === null
			? null
			: { branch: branch ?? '', main: head?.replace(/^origin\//, '') ?? null, remote: !!remotes };
	if (watchPaths) {
		const [
			headMtimeMs,
			configMtimeMs,
			worktreeConfigMtimeMs,
			originHeadMtimeMs,
			packedRefsMtimeMs,
		] = await Promise.all([
			statMtime(watchPaths.headPath),
			statMtime(watchPaths.configPath),
			statMtime(watchPaths.worktreeConfigPath),
			statMtime(watchPaths.originHeadPath),
			statMtime(watchPaths.packedRefsPath),
		]);
		if (repoCache.size >= REPO_CACHE_MAX && !repoCache.has(cwd)) {
			const oldest = repoCache.keys().next().value;
			if (oldest !== undefined) repoCache.delete(oldest);
		}
		repoCache.set(cwd, {
			value,
			...watchPaths,
			headMtimeMs,
			configMtimeMs,
			worktreeConfigMtimeMs,
			originHeadMtimeMs,
			packedRefsMtimeMs,
			expiresAt: now + REPO_CACHE_TTL_MS,
		});
	}
	return value;
}

interface Hook {
	/** Where it is, for the person. */
	file: string;
	content: string;
}

/** The hooks that git would run here, wherever `core.hooksPath` puts them. */
async function hooksOf(cwd: string, wanted: RegExp): Promise<Hook[]> {
	const named = await gitIn(cwd, 'rev-parse', '--git-path', 'hooks');
	if (named === null) return [];
	let folder = path.resolve(cwd, named);
	// Husky points git at stubs of its own. What runs stands one level up.
	if (/[\\/]\.husky[\\/]_$/.test(folder)) folder = path.dirname(folder);
	const names = await fs.promises.readdir(folder).catch(() => []);
	const hooks = await Promise.all(
		names
			.filter((name) => wanted.test(name))
			.map(async (name) => {
				const file = path.join(folder, name);
				const content = await fs.promises.readFile(file, 'utf8').catch(() => null);
				return content === null ? null : { file: path.relative(cwd, file), content };
			})
	);
	return hooks.filter((hook) => hook !== null);
}

/** Git commands, and the hooks of the repository that they run. */
const RUNS_HOOKS: readonly [RegExp, RegExp][] = [
	[/\bgit\b[^\n;&|]*\spush\b/, /^(?:pre-push|reference-transaction)$/],
	[
		/\bgit\b[^\n;&|]*\s(?:commit|merge|pull|rebase|cherry-pick|revert|am|checkout|switch)\b/,
		/^(?!pre-push$)[a-z][a-z-]+$/,
	],
];

/** What a command sets off through a hook that cannot be undone, with the hook, or null. */
export async function finalInHooks(
	command: string,
	cwd: string,
	place: GuardPlace
): Promise<{ step: FinalStep; hook: Hook } | null> {
	for (const [runs, wanted] of RUNS_HOOKS) {
		if (!runs.test(command)) continue;
		for (const hook of await hooksOf(cwd, wanted)) {
			const own = finalInFile(hook.file, hook.content, place);
			if (own) return { step: own, hook };
			const lines = hook.content.replace(/^.*husky\.sh.*$/gm, '');
			const { shown } = await lookUp(cwd, `\`\`\`\n${lines}\n\`\`\``);
			for (const { file, content, imported } of shown) {
				const step = finalInFile(file, content, place, imported);
				if (step) return { step, hook };
			}
		}
	}
	return null;
}
