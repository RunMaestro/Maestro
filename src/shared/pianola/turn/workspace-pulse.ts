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
	mergeStateStatus?: string;
	checksPassed: number;
	checksFailed: number;
	checksPending: number;
	failedChecks: string[];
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
const REPO_RULES_TTL_MS = 60_000;
const PR_PULSE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 64;

const repoRulesCache = new Map<
	string,
	{ mtimeMs: number; content: string | undefined; expiresAt: number }
>();
const prPulseCache = new Map<string, { value: WorkspacePrPulse | undefined; expiresAt: number }>();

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

/** Read a bounded snippet of the repository's AGENTS.md or CLAUDE.md, cached by mtime. */
async function readRepoRules(cwd: string): Promise<string | undefined> {
	const now = Date.now();
	for (const candidate of ['AGENTS.md', 'CLAUDE.md']) {
		const fullPath = path.join(cwd, candidate);
		const stat = await fs.promises.stat(fullPath).catch(() => null);
		if (!stat?.isFile()) continue;
		const cached = repoRulesCache.get(fullPath);
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.expiresAt > now) {
			return cached.content;
		}
		const raw = await fs.promises.readFile(fullPath, 'utf8').catch(() => null);
		const trimmed = raw?.trim();
		const content = trimmed
			? trimmed.length > MAX_REPO_RULES_CHARS
				? `${trimmed.slice(0, MAX_REPO_RULES_CHARS)}\n[truncated]`
				: trimmed
			: undefined;
		setBounded(repoRulesCache, fullPath, {
			mtimeMs: stat.mtimeMs,
			content,
			expiresAt: now + REPO_RULES_TTL_MS,
		});
		return content;
	}
	return undefined;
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
	const mergeStateStatus =
		typeof parsed.mergeStateStatus === 'string' ? parsed.mergeStateStatus.trim() : undefined;
	const rollup = Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [];
	let checksPassed = 0;
	let checksFailed = 0;
	let checksPending = 0;
	const failedChecks: string[] = [];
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
			if (failedChecks.length < 8) failedChecks.push(name.slice(0, 80));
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
		...(mergeStateStatus ? { mergeStateStatus } : {}),
		checksPassed,
		checksFailed,
		checksPending,
		failedChecks,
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
		['pr', 'view', '--json', 'number,url,state,mergeStateStatus,statusCheckRollup'],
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
	const [statusRes, diffRes, cachedDiffRes, repoRules, pr] = await Promise.all([
		execFileNoThrow('git', ['status', '--short', '--branch'], cwd, { timeout: 2_500 }),
		execFileNoThrow('git', ['diff', '--stat'], cwd, { timeout: 2_500 }),
		execFileNoThrow('git', ['diff', '--cached', '--stat'], cwd, { timeout: 2_500 }),
		readRepoRules(cwd),
		readPrPulse(cwd, repository),
	]);
	if (statusRes.exitCode !== 0) return null;
	const status = capLines(statusRes.stdout, MAX_STATUS_LINES);
	const combinedDiff = [
		diffRes.exitCode === 0 ? diffRes.stdout.trim() : '',
		cachedDiffRes.exitCode === 0 ? cachedDiffRes.stdout.trim() : '',
	]
		.filter(Boolean)
		.join('\n');
	const diffStat = capLines(combinedDiff, MAX_DIFF_STAT_LINES);
	const diffSummary =
		extractDiffSummary(diffRes.exitCode === 0 ? diffRes.stdout : '') ??
		extractDiffSummary(cachedDiffRes.exitCode === 0 ? cachedDiffRes.stdout : '');
	return {
		status,
		diffStat,
		...(diffSummary ? { diffSummary } : {}),
		...(repoRules ? { repoRules } : {}),
		...(pr ? { pr } : {}),
	};
}
