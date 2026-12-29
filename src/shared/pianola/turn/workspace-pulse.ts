/**
 * Read-only live snapshot of the workspace around a finished turn: git status,
 * diff summary, repo standing rules (`AGENTS.md` / `CLAUDE.md`), and open PR CI
 * check rollup. Strictly bounded, short-timeout, fail-open, and cached briefly.
 *
 * Everything returned here is workspace data, never owner permission.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFileNoThrow } from '../../maestro-lib/launch/exec-file';
import { isRecord } from '../../typeGuards';
import type { Repository } from './decide-turn';
import { isSharedBranch } from './action-risk';

export interface WorkspacePrPulse {
	number: number;
	url: string;
	state: string;
	isDraft?: boolean;
	headRefOid?: string;
	mergeStateStatus?: string;
	checksPassed: number;
	checksFailed: number;
	checksPending: number;
	failedChecks: string[];
	/** Per-check failure tokens including run URL/timestamp when present, for dedupe across reruns. */
	failedCheckTokens?: string[];
}

export interface WorkspacePulse {
	/** Compact `git status --short --branch` lines, capped for prompt budget. */
	status: string;
	/** Compact `git diff --stat` output (unstaged + staged summary). */
	diffStat: string;
	/** Single-line diff summary (e.g. "3 files changed, 45 insertions(+), 12 deletions(-)"). */
	diffSummary?: string;
	/** Top standing rules from the repo's AGENTS.md or CLAUDE.md, if present. */
	repoRules?: string;
	/** Open pull request and CI status on the current non-shared branch, if available. */
	pr?: WorkspacePrPulse;
}

const MAX_STATUS_LINES = 30;
const MAX_DIFF_STAT_LINES = 20;
const MAX_REPO_RULES_CHARS = 1200;
const MAX_REPO_RULES_BYTES = MAX_REPO_RULES_CHARS * 4 + 16;
const REPO_RULES_TIMEOUT_MS = 1_500;
const REPO_RULES_TTL_MS = 60_000;
const PR_PULSE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 64;

const repoRulesCache = new Map<
	string,
	{
		realPath: string;
		mtimeMs: number;
		size: number;
		content: string | undefined;
		expiresAt: number;
	}
>();
const prPulseCache = new Map<string, { value: WorkspacePrPulse | undefined; expiresAt: number }>();

function gitReadOptions() {
	return {
		timeout: 2_500,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
	};
}

function isInsideWorkspace(rootReal: string, targetReal: string): boolean {
	const rel = path.relative(rootReal, targetReal);
	if (!rel || path.isAbsolute(rel)) return false;
	const firstSegment = rel.split(path.sep)[0];
	return firstSegment !== '..';
}

function setBounded<K, V>(cache: Map<K, V>, key: K, value: V): void {
	if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, value);
}

/** Clear workspace pulse caches (intended for tests). */
export function clearWorkspacePulseCaches(): void {
	repoRulesCache.clear();
	prPulseCache.clear();
}

function capLines(text: string, maxLines: number): string {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trimEnd())
		.filter((line) => line.length > 0);
	if (lines.length <= maxLines) return lines.join('\n');
	return [...lines.slice(0, maxLines), `... (${lines.length - maxLines} more lines)`].join('\n');
}

/** Extract the final `N files changed, X insertions(+), Y deletions(-)` line from diff --stat. */
export function extractDiffSummary(diffStat: string): string | undefined {
	const lines = diffStat
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const last = lines.at(-1);
	if (!last || !/\bfiles?\s+changed\b/i.test(last)) return undefined;
	return last.slice(0, 140);
}

async function readBoundedUtf8Prefix(
	filePath: string,
	maxBytes: number
): Promise<{ text: string; truncatedBytes: boolean } | null> {
	let handle: fs.promises.FileHandle | null = null;
	try {
		handle = await fs.promises.open(filePath, 'r');
		const buffer = Buffer.alloc(maxBytes);
		const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
		const stat = await handle.stat();
		const text = buffer.subarray(0, bytesRead).toString('utf8');
		if (text.includes('\u0000')) return null;
		const truncatedBytes = stat.size > bytesRead;
		return {
			text: truncatedBytes ? text.replace(/\uFFFD+$/, '') : text,
			truncatedBytes,
		};
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

/** Read a bounded snippet of the repository's AGENTS.md or CLAUDE.md, cached by mtime. */
async function readRepoRulesInner(cwd: string): Promise<string | undefined> {
	const realRoot = await fs.promises.realpath(cwd).catch(() => null);
	if (!realRoot) return undefined;
	const now = Date.now();
	for (const candidate of ['AGENTS.md', 'CLAUDE.md']) {
		const fullPath = path.join(cwd, candidate);
		const realPath = await fs.promises.realpath(fullPath).catch(() => null);
		if (!realPath || !isInsideWorkspace(realRoot, realPath)) continue;
		const stat = await fs.promises.stat(realPath).catch(() => null);
		if (!stat?.isFile()) continue;
		const cacheKey = `${realRoot}\0${candidate}`;
		const cached = repoRulesCache.get(cacheKey);
		if (
			cached &&
			cached.realPath === realPath &&
			cached.mtimeMs === stat.mtimeMs &&
			cached.size === stat.size &&
			cached.expiresAt > now
		) {
			return cached.content;
		}
		const read = await readBoundedUtf8Prefix(realPath, MAX_REPO_RULES_BYTES);
		if (!read) continue;
		const trimmed = read.text.trim();
		const truncated = read.truncatedBytes || trimmed.length > MAX_REPO_RULES_CHARS;
		const content = trimmed
			? truncated
				? `${trimmed.slice(0, MAX_REPO_RULES_CHARS)}\n[truncated]`
				: trimmed
			: undefined;
		setBounded(repoRulesCache, cacheKey, {
			realPath,
			mtimeMs: stat.mtimeMs,
			size: stat.size,
			content,
			expiresAt: now + REPO_RULES_TTL_MS,
		});
		return content;
	}
	return undefined;
}

async function readRepoRules(cwd: string): Promise<string | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			readRepoRulesInner(cwd),
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), REPO_RULES_TIMEOUT_MS);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** Parse `gh pr view --json ...` stdout into a bounded PR + CI check pulse. */
export function parsePrPulseJson(raw: string): WorkspacePrPulse | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed)) return undefined;
	const number = typeof parsed.number === 'number' ? parsed.number : undefined;
	const url = typeof parsed.url === 'string' ? parsed.url.trim() : '';
	const state = typeof parsed.state === 'string' ? parsed.state.trim() : '';
	if (!number || !url || !state) return undefined;
	const isDraft = typeof parsed.isDraft === 'boolean' ? parsed.isDraft : undefined;
	const headRefOid =
		typeof parsed.headRefOid === 'string' && parsed.headRefOid.trim()
			? parsed.headRefOid.trim()
			: undefined;
	const mergeStateStatus =
		typeof parsed.mergeStateStatus === 'string' ? parsed.mergeStateStatus.trim() : undefined;
	const rollup = Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [];
	let checksPassed = 0;
	let checksFailed = 0;
	let checksPending = 0;
	const failedChecks: string[] = [];
	const failedCheckTokens: string[] = [];
	let hasFailedRunRef = false;
	for (const item of rollup) {
		if (!isRecord(item)) continue;
		const conclusion =
			typeof item.conclusion === 'string'
				? item.conclusion.toUpperCase()
				: typeof item.state === 'string'
					? item.state.toUpperCase()
					: '';
		const status = typeof item.status === 'string' ? item.status.toUpperCase() : '';
		const name =
			(typeof item.name === 'string' && item.name.trim()) ||
			(typeof item.context === 'string' && item.context.trim()) ||
			'check';
		if (conclusion === 'SUCCESS' || conclusion === 'NEUTRAL' || conclusion === 'SKIPPED') {
			checksPassed += 1;
		} else if (
			conclusion === 'FAILURE' ||
			conclusion === 'TIMED_OUT' ||
			conclusion === 'CANCELLED' ||
			conclusion === 'ACTION_REQUIRED' ||
			conclusion === 'ERROR' ||
			conclusion === 'STARTUP_FAILURE'
		) {
			checksFailed += 1;
			if (failedChecks.length < 8) {
				const shortName = name.slice(0, 80);
				failedChecks.push(shortName);
				const runRef =
					(typeof item.detailsUrl === 'string' && item.detailsUrl.trim()) ||
					(typeof item.targetUrl === 'string' && item.targetUrl.trim()) ||
					(typeof item.completedAt === 'string' && item.completedAt.trim()) ||
					(typeof item.startedAt === 'string' && item.startedAt.trim()) ||
					'';
				if (runRef) hasFailedRunRef = true;
				failedCheckTokens.push(runRef ? `${shortName}@${runRef.slice(0, 160)}` : shortName);
			}
		} else if (
			status === 'IN_PROGRESS' ||
			status === 'QUEUED' ||
			status === 'PENDING' ||
			conclusion === 'PENDING' ||
			!conclusion
		) {
			checksPending += 1;
		}
	}
	return {
		number,
		url,
		state,
		...(isDraft !== undefined ? { isDraft } : {}),
		...(headRefOid ? { headRefOid } : {}),
		...(mergeStateStatus ? { mergeStateStatus } : {}),
		checksPassed,
		checksFailed,
		checksPending,
		failedChecks,
		...(hasFailedRunRef ? { failedCheckTokens } : {}),
	};
}

/** Query open PR and CI check state on non-shared branches, cached 30s and fail-open. */
async function readPrPulse(
	cwd: string,
	repository: Repository | null | undefined
): Promise<WorkspacePrPulse | undefined> {
	if (!repository || !repository.remote || !repository.branch) return undefined;
	if (isSharedBranch(repository.branch, repository.main ?? undefined)) return undefined;
	const key = `${cwd}\0${repository.branch}`;
	const now = Date.now();
	const cached = prPulseCache.get(key);
	if (cached && cached.expiresAt > now) return cached.value;
	const { exitCode, stdout } = await execFileNoThrow(
		'gh',
		[
			'pr',
			'view',
			'--json',
			'number,url,state,isDraft,headRefOid,mergeStateStatus,statusCheckRollup',
		],
		cwd,
		{ timeout: 2_500 }
	);
	const value = exitCode === 0 ? parsePrPulseJson(stdout) : undefined;
	setBounded(prPulseCache, key, { value, expiresAt: now + PR_PULSE_TTL_MS });
	return value;
}

/**
 * Collect a compact, read-only workspace pulse for a git working directory.
 * Returns null if `cwd` is not a git repo or commands fail.
 */
export async function readWorkspacePulse(
	cwd: string,
	repository?: Repository | null
): Promise<WorkspacePulse | null> {
	const gitOpts = gitReadOptions();
	const [statusRes, diffHeadRes, repoRules, pr] = await Promise.all([
		execFileNoThrow('git', ['status', '--short', '--branch'], cwd, gitOpts),
		execFileNoThrow('git', ['diff', 'HEAD', '--stat'], cwd, gitOpts),
		readRepoRules(cwd),
		readPrPulse(cwd, repository),
	]);
	if (statusRes.exitCode !== 0) return null;
	const status = capLines(statusRes.stdout, MAX_STATUS_LINES);
	let diffStat = '';
	let diffSummary: string | undefined;
	if (diffHeadRes.exitCode === 0) {
		diffStat = capLines(diffHeadRes.stdout, MAX_DIFF_STAT_LINES);
		diffSummary = extractDiffSummary(diffHeadRes.stdout);
	} else {
		// Unborn HEAD (repository with no commits yet): combine staged and unstaged stats.
		const [cachedDiffRes, unstagedDiffRes] = await Promise.all([
			execFileNoThrow('git', ['diff', '--cached', '--stat'], cwd, gitOpts),
			execFileNoThrow('git', ['diff', '--stat'], cwd, gitOpts),
		]);
		const cachedOut = cachedDiffRes.exitCode === 0 ? cachedDiffRes.stdout.trim() : '';
		const unstagedOut = unstagedDiffRes.exitCode === 0 ? unstagedDiffRes.stdout.trim() : '';
		diffStat = capLines([cachedOut, unstagedOut].filter(Boolean).join('\n'), MAX_DIFF_STAT_LINES);
		const cachedSummary = extractDiffSummary(cachedOut);
		const unstagedSummary = extractDiffSummary(unstagedOut);
		diffSummary =
			cachedSummary && unstagedSummary
				? `${cachedSummary}; unstaged: ${unstagedSummary}`.slice(0, 140)
				: (cachedSummary ?? unstagedSummary);
	}
	return {
		status,
		diffStat,
		...(diffSummary ? { diffSummary } : {}),
		...(repoRules ? { repoRules } : {}),
		...(pr ? { pr } : {}),
	};
}
