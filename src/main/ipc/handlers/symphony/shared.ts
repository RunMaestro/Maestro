import { App, BrowserWindow } from 'electron';
import type Store from 'electron-store';
import fs from 'fs/promises';
import path from 'path';
import { logger } from '../../../utils/logger';
import { SafeSendFn } from '../../../utils/safe-send';
import type { SessionsData, MaestroSettings } from '../../../stores/types';
import { createHandlerOpts } from '../../../utils/ipcHandler';
import { execFileNoThrow } from '../../../utils/execFile';
import { fetchWithTimeout, isFetchUnreachableError } from '../../../utils/fetchWithTimeout';
import { getExpandedEnv } from '../../../agents/path-prober';
import { resolveGhPath } from '../../../utils/cliDetection';
import { atomicWriteJson, createKeyedWriteQueue } from '../../../utils/atomic-json-store';
import { quarantineCorruptStore } from '../../../stores/corrupt-store-recovery';
import { parseStoreJson } from '../../../../shared/maestro-lib/store/corrupt-store';
import {
	SYMPHONY_STATE_PATH,
	SYMPHONY_CACHE_PATH,
	SYMPHONY_REPOS_DIR,
	DEFAULT_CONTRIBUTOR_STATS,
} from '../../../../shared/symphony-constants';
import {
	SymphonyError,
	type CompletedContribution,
	type DocumentReference,
	type SymphonyCache,
	type SymphonyState,
} from '../../../../shared/symphony-types';

export const LOG_CONTEXT = '[Symphony]';

/** Budget for calls to the GitHub REST/Search API (issues, PRs, stars). */
export const SYMPHONY_GITHUB_API_TIMEOUT_MS = 10_000;

/** Budget for fetching a registry manifest or a document body from an arbitrary URL. */
export const SYMPHONY_DOCUMENT_FETCH_TIMEOUT_MS = 30_000;

export interface SymphonyHandlerDependencies {
	app: App;
	getMainWindow: () => BrowserWindow | null;
	sessionsStore: Store<SessionsData>;
	settingsStore: Store<MaestroSettings>;
}

/**
 * The Symphony Encore gate, bound once by `registerSymphonyHandlers` to the
 * settings store it was handed. Every `symphony:*` channel goes through
 * `handlerOpts`, so this is the ONE check: while Symphony is off no handler
 * fetches a registry, clones a repo, opens a PR, or writes contribution state,
 * whoever calls it (the modal, Auto Run's completion hook, the web bridge).
 */
let isSymphonyEnabled: () => boolean = () => true;

export function setSymphonyEnabledCheck(check: () => boolean): void {
	isSymphonyEnabled = check;
}

function requireSymphony(): void {
	if (!isSymphonyEnabled()) throw new Error('SymphonyDisabled');
}

/**
 * Symphony is off, the network is down, or GitHub answered with an error status (a rate limit, an
 * outage). A `github_api` error with any other cause is a reply we failed to read, so it is reported.
 */
function isExpectedSymphonyError(error: unknown): boolean {
	if (error instanceof SymphonyError) {
		return (
			error.type === 'network' ||
			(error.type === 'github_api' &&
				(error.cause === undefined || isFetchUnreachableError(error.cause)))
		);
	}
	return (
		isFetchUnreachableError(error) ||
		(error instanceof Error && error.message === 'SymphonyDisabled')
	);
}

export const handlerOpts = createHandlerOpts(LOG_CONTEXT, true, {
	precondition: requireSymphony,
	isExpectedError: isExpectedSymphonyError,
});

/**
 * Get the symphony directory path.
 */
export function getSymphonyDir(app: App): string {
	return path.join(app.getPath('userData'), 'symphony');
}

/**
 * Get cache file path.
 */
export function getCachePath(app: App): string {
	return path.join(getSymphonyDir(app), SYMPHONY_CACHE_PATH);
}

/**
 * Get state file path.
 */
export function getStatePath(app: App): string {
	return path.join(getSymphonyDir(app), SYMPHONY_STATE_PATH);
}

/**
 * Get repos directory path.
 */
export function getReposDir(app: App): string {
	return path.join(getSymphonyDir(app), SYMPHONY_REPOS_DIR);
}

/**
 * Ensure symphony directory exists.
 */
export async function ensureSymphonyDir(app: App): Promise<void> {
	const dir = getSymphonyDir(app);
	await fs.mkdir(dir, { recursive: true });
}

/**
 * Validate a contribution ID before it is used to build a filesystem path.
 *
 * Contribution IDs are joined into the Symphony directory by several handlers,
 * so an ID is only ever allowed to be a single path segment. Both generated
 * shapes (`contrib_<base36>_<base36>` and `manual_<issue>_<timestamp>`) fall
 * inside this character set, and dots are excluded entirely so `..` cannot
 * appear at all.
 */
export function validateContributionId(contributionId: string): {
	valid: boolean;
	error?: string;
} {
	if (!contributionId || typeof contributionId !== 'string') {
		return { valid: false, error: 'Contribution ID is required' };
	}
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(contributionId)) {
		return { valid: false, error: `Invalid contribution ID: ${contributionId}` };
	}
	return { valid: true };
}

/**
 * Reduce a document reference name to a safe file name for the documents cache.
 *
 * `validateContributionParams()` already checks `doc.path`, but the name is
 * what gets joined onto the cache directory when an external document is
 * downloaded. The name comes from the link text of a markdown link in a GitHub
 * issue body, so a perfectly ordinary issue can produce "docs/architecture.md".
 * Rejecting separators outright would refuse those real documents, so the last
 * segment is taken instead, which neutralises traversal without losing the
 * document. Both separators are handled explicitly because `path.basename()`
 * only treats a backslash as one on win32.
 *
 * Returns null when no usable file name remains.
 */
export function toSafeDocumentFileName(name: string): string | null {
	if (!name || typeof name !== 'string' || name.includes('\0')) {
		return null;
	}
	const base = name.split(/[/\\]/).pop()?.trim();
	// A leading dot covers "." and ".." as well as hidden files.
	if (!base || base.startsWith('.') || base.length > 255) {
		return null;
	}
	return base;
}

/**
 * Pick a file name that does not collide with one already used in this batch.
 *
 * Reducing names to their last segment means two distinct references such as
 * `docs/architecture.md` and `spec/architecture.md` both arrive here as
 * `architecture.md`. Writing both would silently leave only the second, so the
 * later one is suffixed instead. `used` is mutated to record the result.
 */
export function uniqueDocumentFileName(fileName: string, used: Set<string>): string {
	const key = fileName.toLowerCase();
	if (!used.has(key)) {
		used.add(key);
		return fileName;
	}
	const dot = fileName.lastIndexOf('.');
	const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
	const ext = dot > 0 ? fileName.slice(dot) : '';
	for (let i = 2; i < 1000; i++) {
		const candidate = `${stem}-${i}${ext}`;
		if (!used.has(candidate.toLowerCase())) {
			used.add(candidate.toLowerCase());
			return candidate;
		}
	}
	// Pathological input only. The caller skips the document.
	return '';
}

/**
 * Confirm a recorded local path really is the clone Symphony made for this
 * contribution, before anything deletes it recursively.
 *
 * `localPath` arrives from the renderer and is stored as-is, because a user is
 * allowed to pick their own working directory. That means the path itself
 * cannot be constrained to a known root without breaking the feature, so the
 * destructive operation is guarded instead: a directory is only ever removed
 * when it is a git checkout whose origin points at the repository the
 * contribution is for.
 *
 * The repository name is matched rather than the full slug, because fork setup
 * rewrites origin to the contributor's own fork. The comparison is against the
 * final segment of the origin only: an origin URL also carries the host and the
 * owner, so a substring test would accept an unrelated checkout such as
 * `https://github.com/maestro/some-other-project.git` for slug `owner/maestro`.
 *
 * This predicate authorises a recursive delete, so every unknown case fails
 * closed.
 */
export async function isContributionClone(localPath: string, repoSlug?: string): Promise<boolean> {
	if (!localPath || typeof localPath !== 'string' || !path.isAbsolute(localPath)) {
		return false;
	}
	// A clone always has a .git entry. A plain directory such as a user's
	// Documents folder does not, so it can never reach the removal below.
	try {
		await fs.access(path.join(localPath, '.git'));
	} catch {
		return false;
	}
	const repoName = repoSlug?.split('/')[1]?.toLowerCase();
	if (!repoName) {
		return false;
	}
	const result = await execFileNoThrow('git', ['remote', 'get-url', 'origin'], localPath);
	if (result.exitCode !== 0) {
		return false;
	}
	// Handles both https URLs and scp-style remotes (git@host:owner/repo.git).
	const originRepo = result.stdout
		.trim()
		.replace(/\.git$/i, '')
		.split(/[/:]/)
		.pop()
		?.toLowerCase();
	return !!originRepo && originRepo === repoName;
}

/**
 * Write cache to disk.
 */
export async function writeCache(app: App, cache: SymphonyCache): Promise<void> {
	await ensureSymphonyDir(app);
	await fs.writeFile(getCachePath(app), JSON.stringify(cache, null, 2), 'utf-8');
}

function emptyState(): SymphonyState {
	return {
		active: [],
		history: [],
		stats: { ...DEFAULT_CONTRIBUTOR_STATS, repositoriesContributed: [] },
	};
}

/**
 * Read symphony state from disk, to look at. The answer is a copy that is out
 * of date as soon as something else writes: change the state with `updateState`.
 */
export async function readState(app: App): Promise<SymphonyState> {
	try {
		const content = await fs.readFile(getStatePath(app), 'utf-8');
		return JSON.parse(content) as SymphonyState;
	} catch {
		return emptyState();
	}
}

/**
 * Read the state in order to write it back. Only a file that is not there
 * starts empty. A file that is not JSON is moved aside first, and any other
 * read failure is thrown, so a history we could not read is never replaced.
 */
async function readStateForUpdate(statePath: string): Promise<SymphonyState> {
	let content: string;
	try {
		content = await fs.readFile(statePath, 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
		throw error;
	}
	const parsed = parseStoreJson<SymphonyState>(content);
	if (parsed.ok) return parsed.value;

	const aside = quarantineCorruptStore(statePath, content);
	if (!aside) throw new Error('The Symphony state file is damaged and could not be moved aside');
	logger.warn('Symphony state file was not JSON; moved it aside', LOG_CONTEXT, {
		aside,
		error: parsed.error.message,
	});
	return emptyState();
}

const stateWrites = createKeyedWriteQueue();

/**
 * Change the symphony state. The only way to write it.
 *
 * Changes run one at a time, each on what is on disk at that moment, and the
 * file is replaced whole. `change` edits the state it is given; it returns what
 * the call resolves to, and `changed: false` leaves the file untouched.
 *
 * `change` is synchronous on purpose. A handler that must wait for git, gh or
 * GitHub does that first and brings only its result here: a state held across
 * such a wait would write back over every change made in the meantime.
 */
export function updateState<T>(
	app: App,
	change: (state: SymphonyState) => { changed: boolean; result: T }
): Promise<T> {
	const statePath = getStatePath(app);
	return stateWrites.enqueue(statePath, async () => {
		const state = await readStateForUpdate(statePath);
		const { changed, result } = change(state);
		if (changed) {
			await ensureSymphonyDir(app);
			await atomicWriteJson(statePath, state);
		}
		return result;
	});
}

/**
 * Broadcast symphony state updates to renderer.
 */
export function broadcastSymphonyUpdate(safeSend: SafeSendFn): void {
	safeSend('symphony:updated');
}

/**
 * Check if gh CLI is authenticated.
 */
export async function checkGhAuthentication(): Promise<{ authenticated: boolean; error?: string }> {
	const ghCommand = await resolveGhPath();
	const result = await execFileNoThrow(ghCommand, ['auth', 'status'], undefined, getExpandedEnv());
	if (result.exitCode !== 0) {
		// gh auth status outputs to stderr even on success for some info
		const output = result.stderr + result.stdout;
		if (output.includes('not logged in') || output.includes('no accounts')) {
			return {
				authenticated: false,
				error: 'GitHub CLI is not authenticated. Run "gh auth login" to authenticate.',
			};
		}
		// If gh CLI is not installed
		if (output.includes('command not found') || output.includes('not recognized')) {
			return {
				authenticated: false,
				error: 'GitHub CLI (gh) is not installed. Install it from https://cli.github.com/',
			};
		}
		return { authenticated: false, error: `GitHub CLI error: ${output}` };
	}
	return { authenticated: true };
}

/**
 * Get the default branch of a repository.
 */
export async function getDefaultBranch(repoPath: string): Promise<string> {
	// Try to get the default branch from remote
	const result = await execFileNoThrow(
		'git',
		['symbolic-ref', 'refs/remotes/origin/HEAD'],
		repoPath
	);
	if (result.exitCode === 0) {
		// Output is like "refs/remotes/origin/main"
		const branch = result.stdout.trim().replace('refs/remotes/origin/', '');
		if (branch) return branch;
	}

	// Fallback: try common branch names
	const checkResult = await execFileNoThrow(
		'git',
		['ls-remote', '--heads', 'origin', 'main'],
		repoPath
	);
	if (checkResult.exitCode === 0 && checkResult.stdout.includes('refs/heads/main')) {
		return 'main';
	}

	const masterCheck = await execFileNoThrow(
		'git',
		['ls-remote', '--heads', 'origin', 'master'],
		repoPath
	);
	if (masterCheck.exitCode === 0 && masterCheck.stdout.includes('refs/heads/master')) {
		return 'master';
	}

	// Default to main if we can't determine
	return 'main';
}

/**
 * Push branch and create draft PR using gh CLI.
 *
 * Shared between contributionStart.ts (start, startContribution) and
 * contributionFinish.ts (the createDraftPR handler) - all three call the
 * same helper on the same code path.
 */
export async function createDraftPR(
	repoPath: string,
	baseBranch: string,
	title: string,
	body: string,
	upstreamSlug?: string,
	forkOwner?: string
): Promise<{ success: boolean; prUrl?: string; prNumber?: number; error?: string }> {
	// Check gh authentication first
	const authCheck = await checkGhAuthentication();
	if (!authCheck.authenticated) {
		return { success: false, error: authCheck.error };
	}

	// Get current branch name
	const branchResult = await execFileNoThrow(
		'git',
		['rev-parse', '--abbrev-ref', 'HEAD'],
		repoPath
	);
	const branchName = branchResult.stdout.trim();
	if (!branchName || branchResult.exitCode !== 0) {
		return { success: false, error: 'Failed to determine current branch' };
	}

	// First push the branch
	const pushResult = await execFileNoThrow('git', ['push', '-u', 'origin', branchName], repoPath);

	if (pushResult.exitCode !== 0) {
		return { success: false, error: `Failed to push: ${pushResult.stderr}` };
	}

	// Create draft PR using gh CLI (use --head to explicitly specify the branch)
	const prArgs = [
		'pr',
		'create',
		'--draft',
		'--base',
		baseBranch,
		'--head',
		// For fork contributions, use "forkOwner:branchName" to specify the fork's branch
		upstreamSlug && forkOwner ? `${forkOwner}:${branchName}` : branchName,
		'--title',
		title,
		'--body',
		body,
	];

	// For fork contributions, target the upstream repo
	if (upstreamSlug) {
		prArgs.push('--repo', upstreamSlug);
	}

	const ghCommand = await resolveGhPath();
	const prResult = await execFileNoThrow(ghCommand, prArgs, repoPath, getExpandedEnv());

	if (prResult.exitCode !== 0) {
		// If PR creation failed after push, try to delete the remote branch.
		// Note: In fork mode, `origin` points to the user's fork (set by ensureForkSetup),
		// so this correctly deletes the branch from the fork, not the upstream repo.
		logger.warn('PR creation failed, attempting to clean up remote branch', LOG_CONTEXT);
		await execFileNoThrow('git', ['push', 'origin', '--delete', branchName], repoPath);
		return { success: false, error: `Failed to create PR: ${prResult.stderr}` };
	}

	// Parse PR URL from output
	const prUrl = prResult.stdout.trim();
	const prNumberMatch = prUrl.match(/\/pull\/(\d+)/);
	const prNumber = prNumberMatch ? parseInt(prNumberMatch[1], 10) : undefined;

	return { success: true, prUrl, prNumber };
}

const SYMPHONY_ALLOWED_EXTERNAL_DOC_HOSTS = [
	'github.com',
	'www.github.com',
	'raw.githubusercontent.com',
	'objects.githubusercontent.com',
	'user-images.githubusercontent.com',
	'camo.githubusercontent.com',
] as const;

/**
 * Validate external GitHub document URLs and repo-relative document paths.
 */
export function validateDocumentPaths(documentPaths: DocumentReference[]): {
	valid: boolean;
	error?: string;
} {
	for (const doc of documentPaths) {
		if (doc.isExternal) {
			try {
				const parsed = new URL(doc.path);
				if (parsed.protocol !== 'https:') {
					return { valid: false, error: `External document URL must use HTTPS: ${doc.path}` };
				}
				if (
					!SYMPHONY_ALLOWED_EXTERNAL_DOC_HOSTS.includes(
						parsed.hostname as (typeof SYMPHONY_ALLOWED_EXTERNAL_DOC_HOSTS)[number]
					)
				) {
					return { valid: false, error: `External document URL must be from GitHub: ${doc.path}` };
				}
			} catch {
				return { valid: false, error: `Invalid external document URL: ${doc.path}` };
			}
		} else if (doc.path.includes('..') || doc.path.startsWith('/')) {
			return { valid: false, error: `Invalid document path: ${doc.path}` };
		}
	}
	return { valid: true };
}

/**
 * Build the standard Symphony WIP draft PR title/body and create the draft PR
 * (with cross-fork logging when applicable).
 */
export async function createSymphonyWipDraftPR(params: {
	localPath: string;
	baseBranch: string;
	issueNumber: number;
	issueTitle: string;
	branchName: string;
	isFork?: boolean;
	forkSlug?: string;
	upstreamSlug?: string;
}): Promise<{ success: boolean; prUrl?: string; prNumber?: number; error?: string }> {
	const prTitle = `[WIP] Symphony: ${params.issueTitle} (#${params.issueNumber})`;
	const prBody = `## Maestro Symphony Contribution

Closes #${params.issueNumber}

Contributed via [Maestro Symphony](https://runmaestro.ai).

**Status:** In Progress
**Started:** ${new Date().toISOString()}

---

This PR will be updated automatically when the Auto Run completes.`;

	const forkOwner = params.isFork ? params.forkSlug?.split('/')[0] : undefined;
	if (params.isFork || params.upstreamSlug) {
		logger.info('Creating cross-fork draft PR', LOG_CONTEXT, {
			upstreamSlug: params.upstreamSlug,
			forkSlug: params.forkSlug,
			branchName: params.branchName,
		});
	}
	return createDraftPR(
		params.localPath,
		params.baseBranch,
		prTitle,
		prBody,
		params.upstreamSlug,
		forkOwner
	);
}

function getIsoWeekKey(date: Date): string {
	const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
	const dayNum = d.getUTCDay() || 7;
	d.setUTCDate(d.getUTCDate() + 4 - dayNum);
	const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
	const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
	return `${d.getUTCFullYear()}-W${weekNo}`;
}

/**
 * Append a completed contribution to `state.history` and update aggregate
 * contributor stats and weekly streak counters.
 */
export function recordCompletedContributionStats(
	state: SymphonyState,
	completed: CompletedContribution
): void {
	state.history.push(completed);

	state.stats.totalContributions += 1;
	state.stats.totalDocumentsProcessed += completed.documentsProcessed;
	state.stats.totalTasksCompleted += completed.tasksCompleted;
	state.stats.totalTokensUsed +=
		completed.tokenUsage.inputTokens + completed.tokenUsage.outputTokens;
	state.stats.totalTimeSpent += completed.timeSpent;
	state.stats.estimatedCostDonated += completed.tokenUsage.totalCost;

	if (!state.stats.repositoriesContributed.includes(completed.repoSlug)) {
		state.stats.repositoriesContributed.push(completed.repoSlug);
	}

	if (completed.wasMerged) {
		state.stats.totalMerged = (state.stats.totalMerged || 0) + 1;
		state.stats.totalIssuesResolved = (state.stats.totalIssuesResolved || 0) + 1;
	}

	state.stats.lastContributionAt = completed.completedAt;
	if (!state.stats.firstContributionAt) {
		state.stats.firstContributionAt = completed.completedAt;
	}

	const currentWeek = getIsoWeekKey(new Date());
	const lastWeek = state.stats.lastContributionDate;
	if (lastWeek) {
		const previousWeek = getIsoWeekKey(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
		if (lastWeek === previousWeek || lastWeek === currentWeek) {
			if (lastWeek !== currentWeek) {
				state.stats.currentStreak += 1;
			}
		} else {
			state.stats.currentStreak = 1;
		}
	} else {
		state.stats.currentStreak = 1;
	}
	state.stats.lastContributionDate = currentWeek;
	if (state.stats.currentStreak > state.stats.longestStreak) {
		state.stats.longestStreak = state.stats.currentStreak;
	}
}

/**
 * Budget for resolving a cached GitHub token via `gh auth token` for Symphony
 * API calls. Raising Symphony from unauthenticated (60 req/hr) to authenticated
 * (5,000 req/hr) avoids rate-limit failures when browsing registries or syncing
 * PR statuses, while silently falling back to unauthenticated headers if `gh`
 * is missing or not logged in.
 */
const SYMPHONY_GH_TOKEN_TTL_MS = 5 * 60 * 1000;
const SYMPHONY_GH_TOKEN_TIMEOUT_MS = 3_000;

let cachedGhToken: { value: string | null; expiresAt: number } | null = null;
/** The `gh` lookup now running, shared by requests that start together. */
let ghTokenLookup: Promise<string | null> | null = null;
/** Tokens GitHub answered 401 to, and until when they are left out of requests. */
const rejectedGhTokens = new Map<string, number>();

/** Reset cached GitHub token (for tests). */
export function resetSymphonyGhTokenCache(): void {
	cachedGhToken = null;
	ghTokenLookup = null;
	rejectedGhTokens.clear();
}

function isRejectedGhToken(token: string): boolean {
	return (rejectedGhTokens.get(token) ?? 0) > Date.now();
}

async function resolveSymphonyGhToken(): Promise<string | null> {
	const envToken = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
	if (envToken && !isRejectedGhToken(envToken)) return envToken;

	if (cachedGhToken && cachedGhToken.expiresAt > Date.now()) {
		return cachedGhToken.value;
	}
	ghTokenLookup ??= lookUpGhToken().finally(() => {
		ghTokenLookup = null;
	});
	return ghTokenLookup;
}

async function lookUpGhToken(): Promise<string | null> {
	const now = Date.now();
	try {
		const ghPath = await resolveGhPath();
		// The API base is always github.com; without the flag, `GH_HOST` picks an
		// Enterprise host and its token goes to the wrong server.
		const result = await execFileNoThrow(
			ghPath,
			['auth', 'token', '--hostname', 'github.com'],
			undefined,
			{ env: getExpandedEnv(), timeout: SYMPHONY_GH_TOKEN_TIMEOUT_MS }
		);
		const token = result.exitCode === 0 ? result.stdout.trim() : '';
		const value = token.length > 0 && !isRejectedGhToken(token) ? token : null;
		cachedGhToken = { value, expiresAt: now + SYMPHONY_GH_TOKEN_TTL_MS };
		return value;
	} catch {
		cachedGhToken = { value: null, expiresAt: now + SYMPHONY_GH_TOKEN_TTL_MS };
		return null;
	}
}

/**
 * Standard GitHub REST/Search API headers for Symphony, including an
 * Authorization header from `GH_TOKEN`/`GITHUB_TOKEN` or `gh auth token`
 * whenever available. Never logs the token value.
 */
export async function getSymphonyGitHubHeaders(): Promise<Record<string, string>> {
	const headers: Record<string, string> = {
		Accept: 'application/vnd.github.v3+json',
		'User-Agent': 'Maestro-Symphony',
	};
	const token = await resolveSymphonyGhToken();
	if (token) {
		headers.Authorization = `Bearer ${token}`;
	}
	return headers;
}

/**
 * GET a public GitHub API resource for Symphony. Everything read this way is
 * public, so a token GitHub rejects (expired, revoked) must not cost the read:
 * the request is repeated once without it, and the token is left out for a while.
 */
export async function fetchSymphonyGitHubApi(url: string): Promise<Response> {
	const headers = await getSymphonyGitHubHeaders();
	const response = await fetchWithTimeout(url, { headers }, SYMPHONY_GITHUB_API_TIMEOUT_MS);
	const { Authorization: authorization, ...publicHeaders } = headers;
	if (response.status !== 401 || !authorization) return response;

	rejectedGhTokens.set(
		authorization.replace(/^Bearer /, ''),
		Date.now() + SYMPHONY_GH_TOKEN_TTL_MS
	);
	cachedGhToken = null;
	logger.warn('GitHub rejected the token; repeating the request without it', LOG_CONTEXT);
	return fetchWithTimeout(url, { headers: publicHeaders }, SYMPHONY_GITHUB_API_TIMEOUT_MS);
}

/**
 * Log that symphony handlers were registered. Called once, from the composer,
 * after every domain's registerXHandlers() has run.
 */
export function logHandlersRegistered(): void {
	logger.info('Symphony handlers registered', LOG_CONTEXT);
}
