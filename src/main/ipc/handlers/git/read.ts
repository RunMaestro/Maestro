import { execFileNoThrow, execFileBufferNoThrow, type ExecResult } from '../../../utils/execFile';
import {
	execGit,
	execGitReadOnly,
	getRepoRootRemote,
	isGitTimeout,
	pollGitStatusRemote,
} from '../../../utils/remote-git';
import {
	invalidateLocalGitCache,
	isLocalGitWorkTree,
	localGitPathsOverlap,
	normalizeLocalGitCachePath,
	onLocalGitCacheInvalidate,
	statLocalGitConfig,
	statLocalGitLogSignature,
	type LocalGitConfigStat,
} from '../../../utils/git-local';
import type { SshRemoteConfig } from '../../../../shared/types';
import { logger } from '../../../utils/logger';
import { mapWithConcurrency } from '../../../utils/concurrency';
import {
	countUncommittedChanges,
	isImageFile,
	isNotAGitRepositoryError,
	getImageMimeType,
	gitRefArgProblem,
} from '../../../../shared/gitUtils';
import {
	LOG_CONTEXT,
	readOnlyGitReply,
	registerGitHandler,
	requireSshRemote,
	resolveGitContext,
} from './shared';

interface CachedLocalRemoteUrl {
	value: string;
	configPath: string;
	mtimeMs: number;
	size: number;
	signature: string;
	expiresAt: number;
}

/**
 * 5-minute TTL cache for local `git remote get-url origin`, revalidated
 * against `.git/config` `mtimeMs` + `size` on every read.
 *
 * Remote SSH repos skip this cross-call cache (we cannot locally stat their
 * `.git/config`) and rely on `execGitReadOnly`'s in-flight coalescing instead.
 * Failed origin lookups are never cached.
 */
const REMOTE_URL_CACHE_TTL_MS = 5 * 60 * 1000;
const remoteUrlCache = new Map<string, CachedLocalRemoteUrl>();

function remoteUrlCacheKey(cwd: string, sshRemoteId?: string, effectiveRemoteCwd?: string): string {
	return `${sshRemoteId ?? ''}\0${sshRemoteId ? (effectiveRemoteCwd ?? cwd) : cwd}`;
}

async function lookupCachedLocalRemoteUrl(cwd: string): Promise<{
	hit: boolean;
	value: string;
	preCallConfigStat: LocalGitConfigStat | null;
}> {
	const cacheKey = remoteUrlCacheKey(cwd);
	const now = Date.now();
	const cached = remoteUrlCache.get(cacheKey);
	if (cached && cached.expiresAt > now) {
		// Re-resolve the active git config path for `cwd` so an externally
		// initialized nested `.git` repo cannot reuse a parent repo's cached origin.
		const currentStat = await statLocalGitConfig(cwd);
		if (
			currentStat &&
			currentStat.configPath === cached.configPath &&
			currentStat.mtimeMs === cached.mtimeMs &&
			currentStat.size === cached.size &&
			currentStat.signature === cached.signature
		) {
			return { hit: true, value: cached.value, preCallConfigStat: null };
		}
		remoteUrlCache.delete(cacheKey);
		return {
			hit: false,
			value: '',
			preCallConfigStat: currentStat,
		};
	}
	if (cached) remoteUrlCache.delete(cacheKey);
	return { hit: false, value: '', preCallConfigStat: await statLocalGitConfig(cwd) };
}

function storeCachedLocalRemoteUrl(
	cwd: string,
	remoteUrl: string,
	configStat: LocalGitConfigStat | null
): void {
	if (!configStat) return;
	const now = Date.now();
	remoteUrlCache.set(remoteUrlCacheKey(cwd), {
		value: remoteUrl,
		configPath: configStat.configPath,
		mtimeMs: configStat.mtimeMs,
		size: configStat.size,
		signature: configStat.signature,
		expiresAt: now + REMOTE_URL_CACHE_TTL_MS,
	});
	if (remoteUrlCache.size > 256) {
		for (const [k, entry] of remoteUrlCache) {
			if (entry.expiresAt <= now) remoteUrlCache.delete(k);
		}
	}
}

/** Invalidate cached `origin` remote URL and local git caches for a repository (called on git write ops). */
export function invalidateGitRemoteCache(
	cwd?: string,
	sshRemoteId?: string,
	effectiveRemoteCwd?: string
): void {
	if (!cwd) {
		remoteUrlCache.clear();
		invalidateLocalGitCache();
		return;
	}
	remoteUrlCache.delete(remoteUrlCacheKey(cwd, sshRemoteId, effectiveRemoteCwd));
	if (!sshRemoteId) {
		invalidateLocalGitCache(cwd);
	}
}

interface GitLogEntry {
	hash: string;
	shortHash: string;
	author: string;
	date: string;
	refs: string[];
	subject: string;
	additions: number;
	deletions: number;
}

interface CachedLocalGitLogEntry {
	entries: GitLogEntry[];
	signature: string;
	workTreeRoot: string | null;
	expiresAt: number;
}

const LOCAL_LOG_CACHE_TTL_MS = 15_000;
const MAX_LOCAL_LOG_CACHE_ENTRIES = 128;
const localGitLogCache = new Map<string, CachedLocalGitLogEntry>();

function localGitLogCacheKey(cwd: string, args: readonly string[]): string {
	return `${normalizeLocalGitCachePath(cwd)}\0${args.join('\0')}`;
}

function cloneGitLogEntries(entries: readonly GitLogEntry[]): GitLogEntry[] {
	return entries.map((entry) => ({
		...entry,
		refs: [...entry.refs],
	}));
}

function pruneLocalGitLogCache(): void {
	if (localGitLogCache.size <= MAX_LOCAL_LOG_CACHE_ENTRIES) return;
	const now = Date.now();
	for (const [k, entry] of localGitLogCache) {
		if (entry.expiresAt <= now) localGitLogCache.delete(k);
	}
	while (localGitLogCache.size > MAX_LOCAL_LOG_CACHE_ENTRIES) {
		const oldest = localGitLogCache.keys().next().value;
		if (oldest === undefined) break;
		localGitLogCache.delete(oldest);
	}
}

/** Clear local `git:log` HEAD+refs-revalidated LRU cache. */
export function invalidateLocalGitLogCache(cwd?: string): void {
	if (!cwd) {
		localGitLogCache.clear();
		return;
	}
	const target = normalizeLocalGitCachePath(cwd);
	for (const [key, entry] of [...localGitLogCache.entries()]) {
		const sepIdx = key.indexOf('\0');
		const entryCwd = sepIdx >= 0 ? key.slice(0, sepIdx) : key;
		if (
			localGitPathsOverlap(entryCwd, target) ||
			(entry.workTreeRoot !== null && localGitPathsOverlap(entry.workTreeRoot, target))
		) {
			localGitLogCache.delete(key);
		}
	}
}

onLocalGitCacheInvalidate((cwd) => {
	invalidateLocalGitLogCache(cwd);
});

interface InFlightLocalStatus {
	promise: Promise<ExecResult>;
	hasBranchHeader: boolean;
}

/**
 * In-flight coalescing map for live local `git status` queries keyed by normalized `cwd`.
 * Entries are deleted as soon as the underlying git process settles, so working-tree
 * status is never cached across calls or served stale.
 */
const inFlightLocalStatus = new Map<string, InFlightLocalStatus>();

function trackInFlightLocalStatus(
	key: string,
	promise: Promise<ExecResult>,
	hasBranchHeader: boolean
): void {
	if (inFlightLocalStatus.has(key)) return;
	const entry: InFlightLocalStatus = { promise, hasBranchHeader };
	inFlightLocalStatus.set(key, entry);
	promise
		.finally(() => {
			if (inFlightLocalStatus.get(key) === entry) {
				inFlightLocalStatus.delete(key);
			}
		})
		.catch(() => {});
}

/**
 * Parse `git status --porcelain=v1 -b` output into branch, ahead/behind counts,
 * and the plain porcelain status body (without the `## ` header line).
 */
export function parseGitStatusPorcelainV1Branch(stdout: string): {
	branch: string;
	ahead: number;
	behind: number;
	statusStdout: string;
} {
	if (!stdout) {
		return { branch: '', ahead: 0, behind: 0, statusStdout: '' };
	}

	const firstNewline = stdout.indexOf('\n');
	const firstLine = (firstNewline === -1 ? stdout : stdout.slice(0, firstNewline)).replace(
		/\r$/,
		''
	);

	if (!firstLine.startsWith('## ')) {
		return { branch: '', ahead: 0, behind: 0, statusStdout: stdout };
	}

	const statusStdout = firstNewline === -1 ? '' : stdout.slice(firstNewline + 1);
	const header = firstLine.slice(3).trim();
	let branch = '';
	let ahead = 0;
	let behind = 0;

	if (header === 'HEAD (no branch)' || header.startsWith('HEAD (')) {
		branch = 'HEAD';
	} else {
		const unbornMatch = /^(?:No commits yet on|Initial commit on)\s+(.+)$/.exec(header);
		if (unbornMatch) {
			branch = unbornMatch[1].trim();
		} else {
			// Format: `<branch>` or `<branch>...<upstream> [ahead N, behind M]`
			const trackingSplit = header.indexOf('...');
			if (trackingSplit >= 0) {
				branch = header.slice(0, trackingSplit);
				const rest = header.slice(trackingSplit + 3);
				const bracketStart = rest.indexOf(' [');
				if (bracketStart >= 0) {
					const trackingInfo = rest.slice(bracketStart + 2);
					const aheadMatch = /\bahead\s+(\d+)/.exec(trackingInfo);
					const behindMatch = /\bbehind\s+(\d+)/.exec(trackingInfo);
					if (aheadMatch) ahead = parseInt(aheadMatch[1], 10) || 0;
					if (behindMatch) behind = parseInt(behindMatch[1], 10) || 0;
				}
			} else {
				branch = header;
			}
		}
	}

	return { branch, ahead, behind, statusStdout };
}

export interface GitStatusSummaryRequest {
	cwd: string;
	sshRemoteId?: string;
	remoteCwd?: string;
}

export interface GitStatusSummaryItem {
	branch?: string;
	fileCount: number;
	notARepo?: boolean;
	timedOut?: boolean;
}

const STATUS_SUMMARY_BATCH_CONCURRENCY = 4;

/**
 * Register read-only Git IPC handlers: status, statusSummaryBatch, diff, isRepo,
 * numstat, remote, info, log, graph, commitCount, show, showFile, getRepoRoot.
 */
export function registerReadHandlers(): void {
	// Basic Git operations
	// All handlers accept optional sshRemoteId and remoteCwd for remote execution

	// --- FIX: Always pass cwd as remoteCwd for remote git operations ---
	registerGitHandler('status', async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
		const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
		if (!sshRemote) {
			const key = normalizeLocalGitCachePath(cwd);
			const existing = inFlightLocalStatus.get(key);
			if (existing) {
				const result = await existing.promise;
				if (existing.hasBranchHeader && result.exitCode === 0) {
					const { statusStdout } = parseGitStatusPorcelainV1Branch(result.stdout);
					return readOnlyGitReply({ ...result, stdout: statusStdout });
				}
				return readOnlyGitReply(result);
			}
			const statusPromise = execGitReadOnly(
				['status', '--porcelain'],
				cwd,
				sshRemote,
				effectiveRemoteCwd
			);
			trackInFlightLocalStatus(key, statusPromise, false);
			return readOnlyGitReply(await statusPromise);
		}
		const result = await execGitReadOnly(
			['status', '--porcelain'],
			cwd,
			sshRemote,
			effectiveRemoteCwd
		);
		return readOnlyGitReply(result);
	});

	// Batch lightweight `(branch, fileCount)` queries for background git polling
	// into ONE IPC round trip, computing counts in main without shipping
	// `statusStdout` over IPC or spawning separate `status` + `branch` processes.
	registerGitHandler(
		'statusSummaryBatch',
		async (requests: GitStatusSummaryRequest[]): Promise<GitStatusSummaryItem[]> => {
			if (!Array.isArray(requests) || requests.length === 0) {
				return [];
			}

			const uniqueKeys: string[] = [];
			const requestByKey = new Map<string, GitStatusSummaryRequest>();
			const indexKeys: string[] = new Array(requests.length);

			for (let i = 0; i < requests.length; i++) {
				const req = requests[i];
				const key = `${req.sshRemoteId ?? ''}\0${req.sshRemoteId ? req.remoteCwd || req.cwd : req.cwd}`;
				indexKeys[i] = key;
				if (!requestByKey.has(key)) {
					requestByKey.set(key, req);
					uniqueKeys.push(key);
				}
			}

			const resultsByKey = new Map<string, GitStatusSummaryItem>();
			await mapWithConcurrency(uniqueKeys, STATUS_SUMMARY_BATCH_CONCURRENCY, async (key) => {
				const req = requestByKey.get(key)!;
				const { sshRemote, effectiveRemoteCwd } = resolveGitContext(
					req.cwd,
					req.sshRemoteId,
					req.remoteCwd
				);
				const statusPromise = execGitReadOnly(
					['status', '--porcelain=v1', '-b', '--no-ahead-behind'],
					req.cwd,
					sshRemote,
					effectiveRemoteCwd
				);
				if (!sshRemote) {
					trackInFlightLocalStatus(normalizeLocalGitCachePath(req.cwd), statusPromise, true);
				}
				const result = await statusPromise;
				if (isGitTimeout(result)) {
					resultsByKey.set(key, { fileCount: 0, timedOut: true });
					return;
				}
				if (result.exitCode !== 0) {
					const notARepo = isNotAGitRepositoryError(result.stderr);
					resultsByKey.set(key, notARepo ? { fileCount: 0, notARepo: true } : { fileCount: 0 });
					return;
				}
				const parsed = parseGitStatusPorcelainV1Branch(result.stdout);
				const fileCount = countUncommittedChanges(parsed.statusStdout);
				resultsByKey.set(key, {
					branch: parsed.branch || undefined,
					fileCount,
				});
			});

			return indexKeys.map((key) => resultsByKey.get(key) ?? { fileCount: 0 });
		}
	);

	registerGitHandler(
		'diff',
		async (cwd: string, file?: string, sshRemoteId?: string, remoteCwd?: string) => {
			// `--` ends git's options, so the path stays a path even when it starts
			// with `-`. Without it a bridge caller's `--output=<file>` made git write
			// the diff to that file.
			const args = file ? ['diff', '--', file] : ['diff'];
			const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
			const result = await execGitReadOnly(args, cwd, sshRemote, effectiveRemoteCwd);
			return { stdout: result.stdout, stderr: result.stderr };
		}
	);

	registerGitHandler('isRepo', async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
		const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
		if (!sshRemote) {
			return isLocalGitWorkTree(cwd);
		}
		const result = await execGitReadOnly(
			['rev-parse', '--is-inside-work-tree'],
			cwd,
			sshRemote,
			effectiveRemoteCwd
		);
		return result.exitCode === 0;
	});

	registerGitHandler('numstat', async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
		const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
		const result = await execGitReadOnly(['diff', '--numstat'], cwd, sshRemote, effectiveRemoteCwd);
		return readOnlyGitReply(result);
	});

	registerGitHandler('remote', async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
		const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
		let preCallConfigStat: LocalGitConfigStat | null = null;
		if (!sshRemote) {
			const cached = await lookupCachedLocalRemoteUrl(cwd);
			if (cached.hit) {
				return { stdout: cached.value, stderr: '' };
			}
			preCallConfigStat = cached.preCallConfigStat;
		}
		const result = await execGitReadOnly(
			['remote', 'get-url', 'origin'],
			cwd,
			sshRemote,
			effectiveRemoteCwd
		);
		const remoteUrl = result.stdout.trim();
		if (!sshRemote) {
			if (result.exitCode === 0) {
				storeCachedLocalRemoteUrl(cwd, remoteUrl, preCallConfigStat);
			} else {
				remoteUrlCache.delete(remoteUrlCacheKey(cwd));
			}
		}
		return { stdout: remoteUrl, stderr: result.stderr };
	});

	registerGitHandler(
		'info',
		async (
			cwd: string,
			sshRemoteId?: string,
			remoteCwd?: string,
			options?: { includeNumstat?: boolean }
		) => {
			const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
			const includeNumstat = options?.includeNumstat === true;

			// Remote SSH repos: batch `git status --porcelain=v1 -b`, `git remote get-url origin`,
			// and (for active sessions) `git diff --numstat` into ONE SSH invocation instead of 2-3.
			if (sshRemote) {
				const poll = await pollGitStatusRemote(effectiveRemoteCwd || cwd, sshRemote, {
					includeNumstat,
				});
				const { branch, ahead, behind, statusStdout } =
					poll.statusExitCode === 0
						? parseGitStatusPorcelainV1Branch(poll.statusStdout)
						: { branch: '', ahead: 0, behind: 0, statusStdout: '' };
				const remote = poll.remoteExitCode === 0 ? poll.remoteStdout.trim() : '';
				const uncommittedChanges = countUncommittedChanges(statusStdout);
				const notARepo = isNotAGitRepositoryError(poll.statusStderr);
				const info = {
					branch,
					remote,
					behind,
					ahead,
					uncommittedChanges,
					statusStdout,
					...(includeNumstat
						? { numstatStdout: poll.numstatExitCode === 0 ? (poll.numstatStdout ?? '') : '' }
						: {}),
					...(notARepo ? { notARepo: true } : {}),
				};
				return poll.timedOut ? { ...info, timedOut: true } : info;
			}

			// Local repos: revalidate cached `origin` URL against `.git/config` mtimeMs/size.
			const {
				hit: hasFreshRemote,
				value: cachedRemoteValue,
				preCallConfigStat,
			} = await lookupCachedLocalRemoteUrl(cwd);

			// Steady state (local repo with unchanged `.git/config`): 1 single
			// `git status --porcelain=v1 -b` spawn extracts branch, ahead/behind, and
			// porcelain status lines.
			const statusPromise = execGitReadOnly(['status', '--porcelain=v1', '-b'], cwd);
			trackInFlightLocalStatus(normalizeLocalGitCachePath(cwd), statusPromise, true);
			const remotePromise = hasFreshRemote
				? null
				: execGitReadOnly(['remote', 'get-url', 'origin'], cwd);
			const numstatPromise = includeNumstat ? execGitReadOnly(['diff', '--numstat'], cwd) : null;

			const [statusResult, remoteResult, numstatResult] = await Promise.all([
				statusPromise,
				remotePromise,
				numstatPromise,
			]);

			let remote = cachedRemoteValue;
			if (remoteResult) {
				if (!isGitTimeout(remoteResult)) {
					if (remoteResult.exitCode === 0) {
						remote = remoteResult.stdout.trim();
						storeCachedLocalRemoteUrl(cwd, remote, preCallConfigStat);
					} else {
						// Never cache failed origin lookups (e.g. remote not yet configured).
						remote = '';
						remoteUrlCache.delete(remoteUrlCacheKey(cwd));
					}
				}
			}

			const { branch, ahead, behind, statusStdout } =
				statusResult.exitCode === 0
					? parseGitStatusPorcelainV1Branch(statusResult.stdout)
					: { branch: '', ahead: 0, behind: 0, statusStdout: '' };
			const uncommittedChanges = countUncommittedChanges(statusStdout);
			const notARepo = isNotAGitRepositoryError(statusResult.stderr);

			const timedOut =
				isGitTimeout(statusResult) ||
				(remoteResult !== null && isGitTimeout(remoteResult)) ||
				(numstatResult !== null && isGitTimeout(numstatResult));
			const info = {
				branch,
				remote,
				behind,
				ahead,
				uncommittedChanges,
				statusStdout,
				...(includeNumstat
					? { numstatStdout: numstatResult?.exitCode === 0 ? numstatResult.stdout : '' }
					: {}),
				...(notARepo ? { notARepo: true } : {}),
			};
			// Any query that did not answer leaves its field at an empty/zero
			// placeholder, which must not be read as a real value.
			return timedOut ? { ...info, timedOut: true } : info;
		}
	);

	registerGitHandler(
		'log',
		async (
			cwd: string,
			options?: { limit?: number; search?: string },
			sshRemoteId?: string,
			remoteCwd?: string
		) => {
			const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
			// Get git log with formatted output for parsing
			// Format: hash|author|date|refs|subject followed by shortstat
			// Using a unique separator to split commits
			const limit = options?.limit || 100;
			const args = [
				'log',
				`--max-count=${limit}`,
				'--pretty=format:COMMIT_START%H|%an|%ad|%D|%s',
				'--date=iso-strict',
				'--shortstat',
			];

			// Add search filter if provided
			if (options?.search) {
				args.push('--all', `--grep=${options.search}`, '-i');
			}

			const cacheKey = !sshRemote ? localGitLogCacheKey(cwd, args) : null;
			let preCallSignature: string | null = null;
			let preCallWorkTreeRoot: string | null = null;
			if (cacheKey) {
				const sigInfo = await statLocalGitLogSignature(cwd);
				preCallSignature = sigInfo?.signature ?? null;
				preCallWorkTreeRoot = sigInfo?.workTreeRoot
					? normalizeLocalGitCachePath(sigInfo.workTreeRoot)
					: null;
				const cached = localGitLogCache.get(cacheKey);
				if (
					cached &&
					preCallSignature !== null &&
					cached.expiresAt > Date.now() &&
					cached.signature === preCallSignature
				) {
					localGitLogCache.delete(cacheKey);
					localGitLogCache.set(cacheKey, cached);
					return { entries: cloneGitLogEntries(cached.entries), error: null };
				}
				if (cached) {
					localGitLogCache.delete(cacheKey);
				}
			}

			const result = await execGitReadOnly(args, cwd, sshRemote, effectiveRemoteCwd);

			if (result.exitCode !== 0) {
				if (cacheKey) localGitLogCache.delete(cacheKey);
				return { entries: [], error: result.stderr };
			}

			// Split by COMMIT_START marker and parse each commit
			const commits = result.stdout.split('COMMIT_START').filter((c) => c.trim());
			const entries: GitLogEntry[] = commits.map((commitBlock) => {
				const lines = commitBlock.split('\n').filter((l) => l.trim());
				const mainLine = lines[0];
				const [hash, author, date, refs, ...subjectParts] = mainLine.split('|');

				// Parse shortstat line (e.g., " 3 files changed, 10 insertions(+), 5 deletions(-)")
				let additions = 0;
				let deletions = 0;
				const statLine = lines.find((l) => l.includes('changed'));
				if (statLine) {
					const addMatch = statLine.match(/(\d+) insertion/);
					const delMatch = statLine.match(/(\d+) deletion/);
					if (addMatch) additions = parseInt(addMatch[1], 10);
					if (delMatch) deletions = parseInt(delMatch[1], 10);
				}

				return {
					hash,
					shortHash: hash?.slice(0, 7),
					author,
					date,
					refs: refs ? refs.split(', ').filter((r) => r.trim()) : [],
					subject: subjectParts.join('|'), // In case subject contains |
					additions,
					deletions,
				};
			});

			if (cacheKey && preCallSignature !== null) {
				localGitLogCache.delete(cacheKey);
				localGitLogCache.set(cacheKey, {
					entries,
					signature: preCallSignature,
					workTreeRoot: preCallWorkTreeRoot,
					expiresAt: Date.now() + LOCAL_LOG_CACHE_TTL_MS,
				});
				pruneLocalGitLogCache();
			}

			return { entries: cloneGitLogEntries(entries), error: null };
		}
	);

	// Topology data for graph view: includes parent hashes for lane rendering.
	registerGitHandler(
		'graph',
		async (cwd: string, options?: { limit?: number }, sshRemoteId?: string, remoteCwd?: string) => {
			const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
			const limit = options?.limit || 200;
			// Use ASCII Unit Separator (U+001F, written as %x1f in git's pretty-format)
			// between fields. `|` was tempting but author names and subjects can legally
			// contain it, which silently corrupts every field after the offending one.
			// US is a non-printing control character that never appears in real text.
			const args = [
				'log',
				'--all',
				`--max-count=${limit}`,
				'--pretty=format:GRAPH_START%H%x1f%P%x1f%an%x1f%ad%x1f%D%x1f%s',
				'--date=iso-strict',
			];
			const result = await execGit(args, cwd, sshRemote, effectiveRemoteCwd);
			if (result.exitCode !== 0) {
				return { nodes: [], error: result.stderr };
			}
			const nodes = result.stdout
				.split('GRAPH_START')
				.filter((c) => c.trim())
				.map((block) => {
					const trimmed = block.trim();
					const [hash = '', parents = '', author = '', date = '', refs = '', ...subj] =
						trimmed.split('\x1f');
					return {
						hash,
						shortHash: hash.slice(0, 7),
						parents: parents ? parents.split(' ').filter(Boolean) : [],
						author,
						date,
						refs: refs ? refs.split(', ').filter((r) => r.trim()) : [],
						// Re-join with the same separator in case the subject itself contained one
						// (extremely unlikely for a control character, but cheap to be correct).
						subject: subj.join('\x1f'),
					};
				});
			return { nodes, error: null };
		}
	);

	registerGitHandler(
		'commitCount',
		async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
			const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
			// Get total commit count using rev-list
			const result = await execGit(
				['rev-list', '--count', 'HEAD'],
				cwd,
				sshRemote,
				effectiveRemoteCwd
			);
			if (result.exitCode !== 0) {
				return { count: 0, error: result.stderr };
			}
			return { count: parseInt(result.stdout.trim(), 10) || 0, error: null };
		}
	);

	registerGitHandler(
		'show',
		async (cwd: string, hash: string, sshRemoteId?: string, remoteCwd?: string) => {
			const refProblem = gitRefArgProblem(hash, 'revision');
			if (refProblem) return { stdout: '', stderr: refProblem };
			const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
			// Get the full diff for a specific commit
			const result = await execGit(
				['show', '--stat', '--patch', hash],
				cwd,
				sshRemote,
				effectiveRemoteCwd
			);
			return { stdout: result.stdout, stderr: result.stderr };
		}
	);

	// Read file content at a specific git ref (e.g., HEAD:path/to/file.png)
	// Returns base64 data URL for images, raw content for text files
	registerGitHandler(
		'showFile',
		async (cwd: string, ref: string, filePath: string, sshRemoteId?: string) => {
			// The ref leads the `<ref>:<path>` argument, so a ref that starts with
			// `-` would turn the whole argument into a git option.
			const refProblem = gitRefArgProblem(ref, 'ref');
			if (refProblem) return { error: refProblem };
			if (sshRemoteId) {
				// The SSH channel carries text, so image bytes would arrive damaged.
				if (isImageFile(filePath)) return { error: 'Cannot read an image from a remote commit' };
				const { sshRemote, effectiveRemoteCwd, missingRemoteError } = resolveGitContext(
					cwd,
					sshRemoteId
				);
				// Without the remote, Git would run here and read this machine's files.
				if (missingRemoteError) return { error: missingRemoteError };
				const result = await execGit(
					['show', `${ref}:${filePath}`],
					cwd,
					sshRemote,
					effectiveRemoteCwd
				);
				if (result.exitCode !== 0) {
					return { error: result.stderr || 'Failed to read file from git' };
				}
				return { content: result.stdout };
			}
			// Use git show to get file content at specific ref
			// We need to handle binary files differently
			const ext = filePath.split('.').pop()?.toLowerCase() || '';

			if (isImageFile(filePath)) {
				// For images we need raw binary content. Use the async,
				// binary-safe exec helper instead of spawnSync so reading the blob
				// never blocks the main-process event loop (which would freeze the
				// entire UI while a large image / cold git object is fetched).
				const result = await execFileBufferNoThrow(
					'git',
					['show', `${ref}:${filePath}`],
					cwd,
					50 * 1024 * 1024 // 50MB max
				);

				if (result.exitCode !== 0) {
					return { error: result.stderr || 'Failed to read file from git' };
				}

				const base64 = result.stdout.toString('base64');
				const mimeType = getImageMimeType(ext);
				return { content: `data:${mimeType};base64,${base64}` };
			} else {
				// For text files, use regular exec
				const result = await execFileNoThrow('git', ['show', `${ref}:${filePath}`], cwd);
				if (result.exitCode !== 0) {
					return { error: result.stderr || 'Failed to read file from git' };
				}
				return { content: result.stdout };
			}
		}
	);

	// The folder's own path inside its repository, ending in a slash; empty at the top. A folder's
	// name can start with a space, so only the line's end is taken off.
	const readPrefix = async (cwd: string, sshRemote?: SshRemoteConfig): Promise<string> => {
		const args = ['rev-parse', '--show-prefix'];
		const result = await execGit(args, cwd, sshRemote, sshRemote && cwd);
		if (result.exitCode !== 0) {
			throw new Error(result.stderr || 'Could not read where the folder is in its repository');
		}
		return result.stdout.replace(/\r?\n$/, '');
	};

	// Get the root directory of the git repository
	// Supports SSH remote execution via optional sshRemoteId parameter
	registerGitHandler(
		'getRepoRoot',
		async (cwd: string, sshRemoteId?: string) => {
			// SSH remote: dispatch to remote git operations
			if (sshRemoteId) {
				const sshConfig = requireSshRemote(sshRemoteId);
				logger.debug(`${LOG_CONTEXT} getRepoRoot via SSH: ${cwd}`, LOG_CONTEXT);
				const result = await getRepoRootRemote(cwd, sshConfig);
				if (!result.success) {
					throw new Error(result.error || 'Not a git repository');
				}
				return { root: result.data, prefix: await readPrefix(cwd, sshConfig) };
			}

			// Local execution
			const result = await execFileNoThrow('git', ['rev-parse', '--show-toplevel'], cwd);
			if (result.exitCode !== 0) {
				throw new Error(result.stderr || 'Not a git repository');
			}
			return { root: result.stdout.trim(), prefix: await readPrefix(cwd) };
		},
		'ipc'
	);
}
