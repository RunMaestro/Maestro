import { isBridgeTransportReady, WEB_BRIDGE_STATE_EVENT } from '../../../shared/bridgeError';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useEventListener } from '../utils/useEventListener';
import type { Session } from '../../types';
import { gitService } from '../../services/git';
import { parseGitNumstat, parseGitStatusPorcelain } from '../../../shared/gitUtils';
import { updateSessionWith } from '../../stores/sessionStore';
import { subscribeToActivity } from '../../utils/activityBus';
import { captureException } from '../../utils/sentry';
import { isWebDesktop } from '../../utils/runtimeContext';
import { isPhoneLayout } from '../ui/useViewportBreakpoint';
import { isPairedStationSession } from '../../../shared/executionTarget';

/**
 * Extended git status data for a session.
 * Includes file count (for all sessions) and detailed info (for active session).
 */
export interface GitStatusData {
	/** Number of changed files from git status --porcelain */
	fileCount: number;
	/** Current branch name */
	branch?: string;
	/** Remote URL (origin) */
	remote?: string;
	/** Number of commits behind upstream */
	behind: number;
	/** Number of commits ahead of upstream */
	ahead: number;
	/** Detailed file changes with line additions/deletions (active session only) */
	fileChanges?: GitFileChange[];
	/** Total line additions across all files */
	totalAdditions: number;
	/** Total line deletions across all files */
	totalDeletions: number;
	/** Number of modified files */
	modifiedCount: number;
	/** Timestamp when this data was last updated */
	lastUpdated: number;
}

/**
 * Individual file change with line-level statistics
 */
export interface GitFileChange {
	path: string;
	/** The name a rename or copy has now. */
	renamedTo?: string;
	status: string;
	additions: number;
	deletions: number;
	modified: boolean;
}

/**
 * Return type for the useGitStatusPolling hook
 */
export interface UseGitStatusPollingReturn {
	/**
	 * Map of session ID to git status data.
	 * Only sessions that are git repos will have entries.
	 */
	gitStatusMap: Map<string, GitStatusData>;
	/**
	 * Manually trigger a refresh of git status for all sessions.
	 * Useful when you know files have changed and want immediate feedback.
	 */
	refreshGitStatus: () => Promise<void>;
	/**
	 * Whether the hook is currently loading data
	 */
	isLoading: boolean;
}

/**
 * Configuration options for git status polling
 */
export interface UseGitStatusPollingOptions {
	/**
	 * Polling interval in milliseconds.
	 * Default: 30000 (30 seconds)
	 */
	pollInterval?: number;
	/**
	 * Whether to pause polling when document is hidden.
	 * Default: true
	 */
	pauseWhenHidden?: boolean;
	/**
	 * Inactivity timeout in milliseconds. Polling stops after this duration
	 * of no user activity and resumes when activity is detected.
	 * Default: 60000 (60 seconds)
	 */
	inactivityTimeout?: number;
	/**
	 * ID of the currently active session. Extended data (numstat, branch info)
	 * will be fetched for this session.
	 */
	activeSessionId?: string;
}

const DEFAULT_POLL_INTERVAL = 30000; // 30 seconds
const DEFAULT_INACTIVITY_TIMEOUT = 60000; // 60 seconds
/** Minimum interval between full background-session git status sweeps (desktop + web-desktop). */
export const BACKGROUND_SESSION_MIN_INTERVAL_MS = 60_000;
/** Minimum interval between background non-git repo transition probes (`git init` detection). */
export const NON_GIT_REPO_TRANSITION_MIN_INTERVAL_MS = 60_000;

/**
 * PERF: Scale polling interval based on the number of git sessions.
 * With many sessions, each poll spawns N parallel git processes which creates
 * sustained CPU/IO load (especially on large repos where `git status` takes seconds).
 * Only applies when using the default poll interval; custom intervals are respected.
 */
const POLL_INTERVAL_SCALE_THRESHOLDS: { maxSessions: number; interval: number }[] = [
	{ maxSessions: 3, interval: 30000 }, // 1-3 sessions: 30s (unchanged)
	{ maxSessions: 7, interval: 45000 }, // 4-7 sessions: 45s
	{ maxSessions: 12, interval: 60000 }, // 8-12 sessions: 60s
	{ maxSessions: Infinity, interval: 90000 }, // 13+: 90s
];

export function getScaledPollInterval(basePollInterval: number, gitSessionCount: number): number {
	// Only scale if using the default interval (user-configured intervals are respected)
	if (basePollInterval !== DEFAULT_POLL_INTERVAL) return basePollInterval;

	for (const threshold of POLL_INTERVAL_SCALE_THRESHOLDS) {
		if (gitSessionCount <= threshold.maxSessions) {
			return threshold.interval;
		}
	}
	return 90000;
}

/**
 * PERF: Compare two GitStatusData objects for meaningful changes.
 * Ignores lastUpdated since that always changes and would cause unnecessary re-renders.
 */
function gitStatusDataEqual(a: GitStatusData, b: GitStatusData): boolean {
	return (
		a.fileCount === b.fileCount &&
		a.branch === b.branch &&
		a.remote === b.remote &&
		a.behind === b.behind &&
		a.ahead === b.ahead &&
		a.totalAdditions === b.totalAdditions &&
		a.totalDeletions === b.totalDeletions &&
		a.modifiedCount === b.modifiedCount &&
		// Compare fileChanges arrays (only present for active session)
		(a.fileChanges?.length ?? 0) === (b.fileChanges?.length ?? 0) &&
		(a.fileChanges?.every((f, i) => {
			const other = b.fileChanges?.[i];
			return (
				other &&
				f.path === other.path &&
				f.renamedTo === other.renamedTo &&
				f.status === other.status &&
				f.additions === other.additions &&
				f.deletions === other.deletions
			);
		}) ??
			true)
	);
}

/**
 * PERF: Compare two git status maps for meaningful changes.
 * Returns true if maps are equivalent (same sessions with same data).
 */
function gitStatusMapsEqual(
	oldMap: Map<string, GitStatusData>,
	newMap: Map<string, GitStatusData>
): boolean {
	if (oldMap.size !== newMap.size) return false;

	for (const [sessionId, newData] of newMap) {
		const oldData = oldMap.get(sessionId);
		if (!oldData || !gitStatusDataEqual(oldData, newData)) {
			return false;
		}
	}
	return true;
}

/**
 * For sessions currently marked `isGitRepo: false`, re-check whether the
 * working directory is now a git repo (e.g. the user ran `git init` after
 * creating the agent). When a transition is detected, flip the session's
 * `isGitRepo` flag and warm the branches/tags cache so worktree creation
 * and other git-gated features become available without an app restart.
 *
 * Per-session failures (via `allSettled`) are isolated so one bad session
 * doesn't block the rest, and unexpected exceptions are reported to Sentry
 * - `gitService` already swallows IPC errors and returns defaults, so
 * anything that reaches us here is a real bug worth seeing.
 */
async function detectGitRepoTransitions(sessions: Session[]): Promise<void> {
	// Deduplicate by (sshRemoteId, cwd) and bound concurrency to 4 so dozens or hundreds
	// of non-git sessions sharing folders never spawn a git:isRepo storm over IPC/bridge.
	const targetsByKey = new Map<
		string,
		{ cwd: string; sshRemoteId: string | undefined; sessionIds: string[] }
	>();
	for (const session of sessions) {
		if (isPairedStationSession(session)) continue;
		const cwd = session.inputMode === 'terminal' ? session.shellCwd || session.cwd : session.cwd;
		const sshRemoteId =
			session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
		const key = `${sshRemoteId ?? ''}\0${cwd}`;
		const existing = targetsByKey.get(key);
		if (existing) {
			existing.sessionIds.push(session.id);
		} else {
			targetsByKey.set(key, { cwd, sshRemoteId, sessionIds: [session.id] });
		}
	}
	const targets = [...targetsByKey.values()];
	const CONCURRENCY = 4;
	let cursor = 0;
	const runWorker = async () => {
		while (cursor < targets.length) {
			const target = targets[cursor++];
			try {
				const isRepo = await gitService.isRepo(target.cwd, target.sshRemoteId);
				if (!isRepo) continue;

				const [gitBranches, gitTags] = await Promise.all([
					gitService.getBranches(target.cwd, target.sshRemoteId),
					gitService.getTags(target.cwd, target.sshRemoteId),
				]);
				const now = Date.now();
				for (const sessionId of target.sessionIds) {
					updateSessionWith(sessionId, (s) =>
						s.isGitRepo
							? s
							: {
									...s,
									isGitRepo: true,
									gitBranches,
									gitTags,
									gitRefsCacheTime: now,
								}
					);
				}
			} catch (err) {
				captureException(err, {
					extra: {
						context: 'detectGitRepoTransitions',
						sessionId: target.sessionIds[0],
					},
				});
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => runWorker())
	);
}

/**
 * The reverse of `detectGitRepoTransitions`: a session marked `isGitRepo: true`
 * whose `git status` reported "not a git repository" (the user deleted `.git`,
 * e.g. to turn one repo into a folder of several). Clears the flag and the
 * cached refs so the header stops showing a GIT pill for a plain directory.
 *
 * The poll runs in the terminal's `shellCwd`, which the user may have `cd`ed
 * out of the repo. Only the agent's own `cwd` decides whether it is a git
 * agent, so a miss in any other directory is confirmed against `cwd` first.
 */
async function demoteIfNoLongerGitRepo(
	session: Session,
	polledCwd: string,
	sshRemoteId: string | undefined
): Promise<void> {
	if (polledCwd !== session.cwd) {
		const rootStatus = await gitService.getStatus(session.cwd, sshRemoteId);
		if (!rootStatus.notARepo) return;
	}

	updateSessionWith(session.id, (s) =>
		s.isGitRepo
			? {
					...s,
					isGitRepo: false,
					changedFiles: [],
					gitBranches: undefined,
					gitTags: undefined,
					gitRefsCacheTime: undefined,
				}
			: s
	);
}

/**
 * Hook that polls git status for all git repository sessions.
 *
 * Features:
 * - Only polls sessions marked as git repos
 * - Pauses polling when the app is in background (document hidden)
 * - Pauses polling after user inactivity to save CPU
 * - Parallelizes git status calls for better performance
 * - Returns comprehensive git data: file counts, branch, ahead/behind, numstat
 * - Fetches detailed numstat data only for the active session (optimization)
 *
 * CPU optimization: Polling stops after 60s of user inactivity and
 * resumes immediately when user activity is detected.
 *
 * Consolidates git polling that was previously scattered across:
 * - SessionList.tsx (file counts)
 * - MainPanel.tsx (branch, remote, ahead/behind)
 * - GitStatusWidget.tsx (numstat file changes)
 *
 * @param sessions - Array of all sessions to poll
 * @param options - Optional configuration for polling behavior
 * @returns Object containing gitStatusMap, refreshGitStatus function, and isLoading state
 */
function getSessionRepoKey(session: Session): string {
	const cwd = session.inputMode === 'terminal' ? session.shellCwd || session.cwd : session.cwd;
	const sshRemoteId = session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
	return `${sshRemoteId ?? ''}\0${cwd}`;
}

export function useGitStatusPolling(
	sessions: Session[],
	options: UseGitStatusPollingOptions = {}
): UseGitStatusPollingReturn {
	const {
		pollInterval = DEFAULT_POLL_INTERVAL,
		pauseWhenHidden = true,
		inactivityTimeout = DEFAULT_INACTIVITY_TIMEOUT,
		activeSessionId,
	} = options;

	const [gitStatusMap, setGitStatusMap] = useState<Map<string, GitStatusData>>(new Map());
	const [isLoading, setIsLoading] = useState(false);

	// Use ref to track sessions to avoid stale closure issues in interval callback
	const sessionsRef = useRef(sessions);
	sessionsRef.current = sessions;

	// Track active session ID
	const activeSessionIdRef = useRef(activeSessionId);
	activeSessionIdRef.current = activeSessionId;

	// Activity tracking refs
	const lastActivityRef = useRef<number>(Date.now());
	const isActiveRef = useRef<boolean>(true);
	const intervalRef = useRef<NodeJS.Timeout | null>(null);

	// Each session's last published entry plus the folder and SSH remote it
	// was read from, so a session whose git timed out keeps its last good
	// counts instead of flashing to "no changes" - but only while it is still
	// polling the same folder. A terminal-mode `cd` into another repo must not
	// inherit the previous repo's branch and counts. Written at the end of
	// every pass, so a queued pass sees it before React re-renders.
	const lastGoodRef = useRef(new Map<string, { queryKey: string; data: GitStatusData }>());
	// The non-git re-check is fire-and-forget so it never delays the git poll,
	// which means nothing else stops it from overlapping itself on a slow
	// folder. One at a time, the same rule `runPoll` applies to the main poll.
	const transitionCheckInFlightRef = useRef(false);
	// Throttle background non-git transition checks and inactive git status sweeps
	// on both desktop and web-desktop so dozens of idle sessions do not trigger a
	// subprocess storm on every poll tick. On web-desktop cold boot, start the
	// window at now so initial boot polls only the active session first.
	const lastBackgroundTransitionCheckRef = useRef(isWebDesktop() ? Date.now() : 0);
	const lastBackgroundGitPollRef = useRef(isWebDesktop() ? Date.now() : 0);
	// Monotonic sequence for single-session active-switch polls so out-of-order
	// responses from superseded tab switches or repo changes never commit.
	const singlePollSeqRef = useRef(0);

	type PollResult = readonly [
		sessionId: string,
		data: GitStatusData,
		queryKey: string,
		wasActive: boolean,
	];

	const pollSessionRecord = useCallback(
		async (
			session: Session,
			isActiveSession: boolean,
			getDedupedStatus: (
				cwd: string,
				sshRemoteId: string | undefined,
				queryKey: string
			) => ReturnType<typeof gitService.getStatus>
		): Promise<PollResult | null> => {
			if (isPairedStationSession(session)) return null;
			const keepPrevious = (sessionId: string, queryKey: string): PollResult | null => {
				const previous = lastGoodRef.current.get(sessionId);
				return previous && previous.queryKey === queryKey
					? [sessionId, previous.data, queryKey, isActiveSession]
					: null;
			};

			try {
				const cwd =
					session.inputMode === 'terminal' ? session.shellCwd || session.cwd : session.cwd;

				// Get SSH remote ID from session for remote git operations
				// Note: sshRemoteId is only set after AI agent spawns. For terminal-only SSH sessions,
				// we must fall back to sessionSshRemoteConfig.remoteId. See CLAUDE.md "SSH Remote Sessions".
				const sshRemoteId =
					session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
				const queryKey = `${sshRemoteId ?? ''}\0${cwd}`;

				// For non-active sessions, just get basic status (file count)
				if (!isActiveSession) {
					const status = await getDedupedStatus(cwd, sshRemoteId, queryKey);
					if (status.timedOut) return keepPrevious(session.id, queryKey);
					if (status.notARepo) {
						await demoteIfNoLongerGitRepo(session, cwd, sshRemoteId);
						return null;
					}
					const statusData: GitStatusData = {
						fileCount: status.files.length,
						branch: status.branch,
						behind: 0,
						ahead: 0,
						totalAdditions: 0,
						totalDeletions: 0,
						modifiedCount: 0,
						lastUpdated: Date.now(),
					};
					return [session.id, statusData, queryKey, false] as const;
				}

				// On phone web-desktop, Studio hides the header git-status file-list widget.
				// Fetch only lightweight `git:info` (branch/ahead/behind) instead of shipping
				// 50KB+ `git:status` + `git:numstat` file lists on every thread tap.
				if (isWebDesktop() && isPhoneLayout()) {
					const gitInfo = await window.maestro.git.info(cwd, sshRemoteId);
					if (gitInfo.timedOut) {
						return keepPrevious(session.id, queryKey);
					}
					const prevEntry = lastGoodRef.current.get(session.id);
					const prevData = prevEntry?.queryKey === queryKey ? prevEntry.data : undefined;
					const statusData: GitStatusData = {
						fileCount: prevData?.fileCount ?? 0,
						branch: gitInfo.branch,
						remote: gitInfo.remote,
						behind: gitInfo.behind,
						ahead: gitInfo.ahead,
						fileChanges: prevData?.fileChanges ?? [],
						totalAdditions: prevData?.totalAdditions ?? 0,
						totalDeletions: prevData?.totalDeletions ?? 0,
						modifiedCount: prevData?.modifiedCount ?? 0,
						lastUpdated: Date.now(),
					};
					return [session.id, statusData, queryKey, true] as const;
				}

				// For active session, get comprehensive data including numstat.
				// Both local and remote SSH sessions request `includeNumstat: true` so
				// `git:info` returns `statusStdout` and `numstatStdout` in ONE IPC round
				// trip (and ONE batched SSH call on remote), falling back to
				// `gitService.getNumstat` only if a mock/older host omits `numstatStdout`.
				const gitInfo = await window.maestro.git.info(cwd, sshRemoteId, undefined, {
					includeNumstat: true,
				});
				if (gitInfo.timedOut) {
					return keepPrevious(session.id, queryKey);
				}

				const extendedInfo = gitInfo as typeof gitInfo & {
					statusStdout?: string;
					numstatStdout?: string;
					notARepo?: boolean;
				};
				if (extendedInfo.notARepo) {
					await demoteIfNoLongerGitRepo(session, cwd, sshRemoteId);
					return null;
				}

				let numstat: Awaited<ReturnType<typeof gitService.getNumstat>>;
				if (typeof extendedInfo.numstatStdout === 'string') {
					numstat = { files: parseGitNumstat(extendedInfo.numstatStdout) };
				} else {
					numstat = await gitService.getNumstat(cwd, sshRemoteId);
					if (numstat.timedOut) {
						return keepPrevious(session.id, queryKey);
					}
				}

				let statusFiles: Array<{ path: string; status: string; renamedTo?: string }>;
				if (typeof extendedInfo.statusStdout === 'string') {
					statusFiles = parseGitStatusPorcelain(extendedInfo.statusStdout);
				} else {
					const status = await getDedupedStatus(cwd, sshRemoteId, queryKey);
					if (status.timedOut) return keepPrevious(session.id, queryKey);
					if (status.notARepo) {
						await demoteIfNoLongerGitRepo(session, cwd, sshRemoteId);
						return null;
					}
					statusFiles = status.files;
				}

				// Create a map of path -> numstat data
				const numstatMap = new Map<string, { additions: number; deletions: number }>();
				numstat.files.forEach((file) => {
					numstatMap.set(file.path, { additions: file.additions, deletions: file.deletions });
				});

				// Parse porcelain format and merge with numstat
				const fileChanges: GitFileChange[] = [];
				let totalAdditions = 0;
				let totalDeletions = 0;
				let modifiedCount = 0;

				statusFiles.forEach((file) => {
					const statusCode = file.status.trim();
					const indexStatus = statusCode[0];
					const workingStatus = statusCode[1] || ' ';
					const stats = numstatMap.get(file.path) || { additions: 0, deletions: 0 };

					const change: GitFileChange = {
						path: file.path,
						...(file.renamedTo ? { renamedTo: file.renamedTo } : {}),
						status: statusCode,
						additions: stats.additions,
						deletions: stats.deletions,
						modified: false,
					};

					// Accumulate totals
					totalAdditions += stats.additions;
					totalDeletions += stats.deletions;

					// Check for modifications
					if (
						indexStatus === 'M' ||
						workingStatus === 'M' ||
						indexStatus === 'R' ||
						workingStatus === 'R'
					) {
						change.modified = true;
						modifiedCount++;
					}

					fileChanges.push(change);
				});

				const statusData: GitStatusData = {
					fileCount: statusFiles.length,
					branch: gitInfo.branch,
					remote: gitInfo.remote,
					behind: gitInfo.behind,
					ahead: gitInfo.ahead,
					fileChanges,
					totalAdditions,
					totalDeletions,
					modifiedCount,
					lastUpdated: Date.now(),
				};

				return [session.id, statusData, queryKey, true] as const;
			} catch {
				return null;
			}
		},
		[]
	);

	// Poll ONLY a single session (used on activeSessionId switch so clicking
	// between tabs never triggers a full-fleet git poll across all sessions).
	const pollSingleSession = useCallback(
		async (targetSessionId: string) => {
			if (!isBridgeTransportReady()) return;
			if (pauseWhenHidden && document.hidden) return;

			const session = sessionsRef.current.find((s) => s.id === targetSessionId);
			if (!session || isPairedStationSession(session)) return;

			const requestSeq = ++singlePollSeqRef.current;

			if (!session.isGitRepo) {
				if (!transitionCheckInFlightRef.current) {
					transitionCheckInFlightRef.current = true;
					void detectGitRepoTransitions([session]).finally(() => {
						transitionCheckInFlightRef.current = false;
					});
				}
				return;
			}

			const result = await pollSessionRecord(session, true, (cwd, sshRemoteId) =>
				gitService.getStatus(cwd, sshRemoteId)
			);
			if (!result || !isBridgeTransportReady()) return;
			// Reject superseded requests (a newer single-session switch started).
			if (singlePollSeqRef.current !== requestSeq) return;
			const [sessionId, data, queryKey] = result;
			// Reject stale results if the session was removed, demoted, or switched repo mid-flight.
			const liveSession = sessionsRef.current.find((s) => s.id === sessionId);
			if (!liveSession || !liveSession.isGitRepo || getSessionRepoKey(liveSession) !== queryKey) {
				return;
			}
			lastGoodRef.current.set(sessionId, { queryKey, data });
			setGitStatusMap((prev) => {
				const next = new Map(prev);
				next.set(sessionId, data);
				return gitStatusMapsEqual(prev, next) ? prev : next;
			});
		},
		[pauseWhenHidden, pollSessionRecord]
	);

	// Poll git status for all Git sessions
	const pollGitStatusOnce = useCallback(async () => {
		if (!isBridgeTransportReady()) return;
		// Skip polling if document is hidden (app in background)
		if (pauseWhenHidden && document.hidden) return;

		const allSessions = sessionsRef.current.filter((s) => !isPairedStationSession(s));
		const gitSessions = allSessions.filter((s) => s.isGitRepo);
		const nonGitSessions = allSessions.filter((s) => !s.isGitRepo);

		// Re-check non-git sessions in case the user ran `git init` after
		// agent creation. On transition, update the session so the worktree
		// menu and other git-gated features unlock without restart.
		// Throttle background non-git sessions to NON_GIT_REPO_TRANSITION_MIN_INTERVAL_MS
		// on both desktop and web-desktop while always checking the active non-git session.
		if (nonGitSessions.length > 0 && !transitionCheckInFlightRef.current) {
			const now = Date.now();
			let sessionsToCheck = nonGitSessions;
			if (
				now - lastBackgroundTransitionCheckRef.current <
				NON_GIT_REPO_TRANSITION_MIN_INTERVAL_MS
			) {
				const activeId = activeSessionIdRef.current;
				sessionsToCheck = nonGitSessions.filter((s) => s.id === activeId);
			} else {
				lastBackgroundTransitionCheckRef.current = now;
			}
			if (sessionsToCheck.length > 0) {
				transitionCheckInFlightRef.current = true;
				void detectGitRepoTransitions(sessionsToCheck).finally(() => {
					transitionCheckInFlightRef.current = false;
				});
			}
		}

		if (gitSessions.length === 0) {
			lastGoodRef.current = new Map();
			setGitStatusMap((prev) => (prev.size === 0 ? prev : new Map()));
			return;
		}

		setIsLoading(true);

		try {
			const currentActiveSessionId = activeSessionIdRef.current;
			const fleetStartSeq = singlePollSeqRef.current;

			// Deduplicate identical (sshRemoteId, cwd) status queries within one poll
			// tick, prioritize the active session first, and cap concurrency at 4 so
			// dozens of git agents do not trigger a Windows git.exe spawn storm.
			const statusPromiseByKey = new Map<string, ReturnType<typeof gitService.getStatus>>();
			const getDedupedStatus = (cwd: string, sshRemoteId: string | undefined, queryKey: string) => {
				let p = statusPromiseByKey.get(queryKey);
				if (!p) {
					p = gitService.getStatus(cwd, sshRemoteId);
					statusPromiseByKey.set(queryKey, p);
				}
				return p;
			};

			const now = Date.now();
			const pollAllBackgroundGit =
				(!isWebDesktop() || !isPhoneLayout()) &&
				now - lastBackgroundGitPollRef.current >= BACKGROUND_SESSION_MIN_INTERVAL_MS;
			if (pollAllBackgroundGit) {
				lastBackgroundGitPollRef.current = now;
			}
			const sessionsToPoll = pollAllBackgroundGit
				? gitSessions
				: gitSessions.filter((s) => s.id === currentActiveSessionId);
			const orderedSessions = [...sessionsToPoll].sort((a, b) =>
				a.id === currentActiveSessionId ? -1 : b.id === currentActiveSessionId ? 1 : 0
			);
			const results: Array<PollResult | null> = new Array(orderedSessions.length).fill(null);
			const activeIndex = orderedSessions.findIndex((s) => s.id === currentActiveSessionId);
			const backgroundEntries: Array<{ idx: number; session: Session }> = [];
			for (let i = 0; i < orderedSessions.length; i++) {
				if (i !== activeIndex) {
					backgroundEntries.push({ idx: i, session: orderedSessions[i] });
				}
			}

			const publishActiveResult = (result: PollResult | null) => {
				if (!result || !isBridgeTransportReady()) return;
				const [sessionId, data, queryKey] = result;
				const liveSession = sessionsRef.current.find((s) => s.id === sessionId);
				if (
					liveSession &&
					liveSession.isGitRepo &&
					getSessionRepoKey(liveSession) === queryKey &&
					singlePollSeqRef.current === fleetStartSeq
				) {
					lastGoodRef.current.set(sessionId, { queryKey, data });
					setGitStatusMap((prev) => {
						const next = new Map(prev);
						next.set(sessionId, data);
						return gitStatusMapsEqual(prev, next) ? prev : next;
					});
				}
			};

			// Active session runs immediately so slow background repos never delay it.
			const activePromise =
				activeIndex >= 0
					? pollSessionRecord(orderedSessions[activeIndex], true, getDedupedStatus).then(
							(result) => {
								results[activeIndex] = result;
								publishActiveResult(result);
							}
						)
					: Promise.resolve();

			// Background sessions: when `git:statusSummaryBatch` is exposed on the
			// bridge, send bounded batches of at most 4 unique repositories per IPC
			// call (matching main's concurrency cap) and publish each batch
			// independently so one slow group cannot stall or wipe out the rest.
			const STATUS_SUMMARY_BATCH_SIZE = 4;
			const hasSummaryBatch = typeof window.maestro?.git?.statusSummaryBatch === 'function';
			const backgroundPromise =
				backgroundEntries.length === 0
					? Promise.resolve()
					: hasSummaryBatch
						? (async () => {
								const uniqueOrder: string[] = [];
								const uniqueRepoMap = new Map<
									string,
									{
										req: { cwd: string; sshRemoteId?: string };
										entries: Array<{ idx: number; session: Session }>;
									}
								>();
								for (const entry of backgroundEntries) {
									const { session } = entry;
									const cwd =
										session.inputMode === 'terminal'
											? session.shellCwd || session.cwd
											: session.cwd;
									const sshRemoteId =
										session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
									const queryKey = `${sshRemoteId ?? ''}\0${cwd}`;
									let group = uniqueRepoMap.get(queryKey);
									if (!group) {
										group = { req: { cwd, sshRemoteId }, entries: [] };
										uniqueRepoMap.set(queryKey, group);
										uniqueOrder.push(queryKey);
									}
									group.entries.push(entry);
								}

								for (
									let offset = 0;
									offset < uniqueOrder.length;
									offset += STATUS_SUMMARY_BATCH_SIZE
								) {
									const batchKeys = uniqueOrder.slice(offset, offset + STATUS_SUMMARY_BATCH_SIZE);
									const batchGroups = batchKeys.map((key) => uniqueRepoMap.get(key)!);
									const batchRequests = batchGroups.map((g) => g.req);
									const summaries = await gitService.getStatusSummaryBatch(batchRequests);
									const batchPublishUpdates: Array<{
										sessionId: string;
										queryKey: string;
										data: GitStatusData;
									}> = [];

									await Promise.all(
										batchGroups.map(async (group, i) => {
											const queryKey = batchKeys[i];
											const summary = summaries[i];
											if (!summary || summary.timedOut) {
												for (const { idx, session } of group.entries) {
													const previous = lastGoodRef.current.get(session.id);
													results[idx] =
														previous && previous.queryKey === queryKey
															? [session.id, previous.data, queryKey, false]
															: null;
												}
												return;
											}
											if (summary.notARepo) {
												await Promise.all(
													group.entries.map(async ({ idx, session }) => {
														await demoteIfNoLongerGitRepo(
															session,
															group.req.cwd,
															group.req.sshRemoteId
														);
														results[idx] = null;
													})
												);
												return;
											}
											const nowTs = Date.now();
											for (const { idx, session } of group.entries) {
												const data: GitStatusData = {
													fileCount: summary.fileCount,
													branch: summary.branch,
													behind: 0,
													ahead: 0,
													totalAdditions: 0,
													totalDeletions: 0,
													modifiedCount: 0,
													lastUpdated: nowTs,
												};
												results[idx] = [session.id, data, queryKey, false] as const;
												batchPublishUpdates.push({ sessionId: session.id, queryKey, data });
											}
										})
									);

									if (batchPublishUpdates.length > 0 && isBridgeTransportReady()) {
										const liveById = new Map(sessionsRef.current.map((s) => [s.id, s]));
										const liveActiveId = activeSessionIdRef.current;
										const appliedUpdates: Array<{ sessionId: string; data: GitStatusData }> = [];
										for (const { sessionId, queryKey, data } of batchPublishUpdates) {
											if (sessionId === liveActiveId) continue;
											const liveSession = liveById.get(sessionId);
											if (
												liveSession &&
												liveSession.isGitRepo &&
												getSessionRepoKey(liveSession) === queryKey
											) {
												lastGoodRef.current.set(sessionId, { queryKey, data });
												appliedUpdates.push({ sessionId, data });
											}
										}
										if (appliedUpdates.length > 0) {
											setGitStatusMap((prev) => {
												const next = new Map(prev);
												for (const { sessionId, data } of appliedUpdates) {
													next.set(sessionId, data);
												}
												return gitStatusMapsEqual(prev, next) ? prev : next;
											});
										}
									}
								}
							})()
						: (async () => {
								const CONCURRENCY = 4;
								let cursor = 0;
								const runWorker = async () => {
									while (cursor < backgroundEntries.length) {
										const { idx, session } = backgroundEntries[cursor++];
										results[idx] = await pollSessionRecord(session, false, getDedupedStatus);
									}
								};
								await Promise.all(
									Array.from({ length: Math.min(CONCURRENCY, backgroundEntries.length) }, () =>
										runWorker()
									)
								);
							})();

			await Promise.all([activePromise, backgroundPromise]);

			// A disconnect can settle IPC wrappers with placeholders. Keep the last
			// authoritative status until the post-recovery poll has real answers.
			if (!isBridgeTransportReady()) return;
			const liveGitSessions = sessionsRef.current.filter((s) => s.isGitRepo);
			const liveGitById = new Map(liveGitSessions.map((s) => [s.id, s]));
			const validGitIds = new Set(liveGitById.keys());
			const liveActiveSessionId = activeSessionIdRef.current;
			const newStatusMap = new Map<string, GitStatusData>();
			const newLastGood = new Map<string, { queryKey: string; data: GitStatusData }>();
			if (!pollAllBackgroundGit) {
				for (const [sessionId, entry] of lastGoodRef.current) {
					if (validGitIds.has(sessionId)) {
						newStatusMap.set(sessionId, entry.data);
						newLastGood.set(sessionId, entry);
					}
				}
			}
			for (const result of results) {
				if (!result) continue;
				const [sessionId, data, queryKey, wasActive] = result;
				const liveSession = liveGitById.get(sessionId);
				if (!liveSession || getSessionRepoKey(liveSession) !== queryKey) {
					continue;
				}
				// Never overwrite the currently active session with a result fetched
				// in background mode (which lacks numstat/fileChanges/ahead/behind),
				// or with a fleet result superseded by a newer single-session poll.
				if (
					sessionId === liveActiveSessionId &&
					(!wasActive || singlePollSeqRef.current !== fleetStartSeq)
				) {
					const existing = lastGoodRef.current.get(sessionId);
					if (existing && existing.queryKey === getSessionRepoKey(liveSession)) {
						newStatusMap.set(sessionId, existing.data);
						newLastGood.set(sessionId, existing);
					}
					continue;
				}
				newStatusMap.set(sessionId, data);
				newLastGood.set(sessionId, { queryKey, data });
			}
			// Preserve a fresh single-session active result even if the active session
			// was not in this fleet pass's `results`.
			if (
				liveActiveSessionId &&
				!newStatusMap.has(liveActiveSessionId) &&
				singlePollSeqRef.current !== fleetStartSeq
			) {
				const liveActive = liveGitById.get(liveActiveSessionId);
				const existing = lastGoodRef.current.get(liveActiveSessionId);
				if (liveActive && existing && existing.queryKey === getSessionRepoKey(liveActive)) {
					newStatusMap.set(liveActiveSessionId, existing.data);
					newLastGood.set(liveActiveSessionId, existing);
				}
			}
			lastGoodRef.current = newLastGood;

			// PERF: Only update state if data actually changed to prevent cascade re-renders
			setGitStatusMap((prev) => (gitStatusMapsEqual(prev, newStatusMap) ? prev : newStatusMap));
		} finally {
			setIsLoading(false);
		}
	}, [pauseWhenHidden, pollSessionRecord]);

	// At most one poll at a time. On a folder where git hangs (iCloud Drive
	// offloading), overlapping polls are how stuck `git status` processes
	// piled up by the hundred. A timer tick that lands mid-poll is dropped;
	// an explicit refresh joins the running poll and queues one more pass,
	// since the running one may predate the change that asked for it.
	const pollInFlightRef = useRef<Promise<void> | null>(null);
	const pollAgainRef = useRef(false);
	const runPoll = useCallback(
		(fromTimer: boolean): Promise<void> => {
			if (pollInFlightRef.current) {
				if (!fromTimer) pollAgainRef.current = true;
				return pollInFlightRef.current;
			}
			const run = (async () => {
				try {
					do {
						pollAgainRef.current = false;
						await pollGitStatusOnce();
					} while (pollAgainRef.current);
				} finally {
					pollInFlightRef.current = null;
				}
			})();
			pollInFlightRef.current = run;
			return run;
		},
		[pollGitStatusOnce]
	);
	const pollGitStatus = useCallback(() => runPoll(false), [runPoll]);

	// PERF: Track git session count to dynamically scale the polling interval
	const gitSessionCount = useMemo(() => sessions.filter((s) => s.isGitRepo).length, [sessions]);
	const gitSessionCountRef = useRef(gitSessionCount);
	gitSessionCountRef.current = gitSessionCount;

	const startPolling = useCallback(() => {
		if (
			isBridgeTransportReady() &&
			!intervalRef.current &&
			(!pauseWhenHidden || !document.hidden)
		) {
			pollGitStatus();
			// Scale interval based on how many git sessions are active
			const scaledInterval = getScaledPollInterval(pollInterval, gitSessionCountRef.current);
			intervalRef.current = setInterval(() => {
				const now = Date.now();
				const timeSinceLastActivity = now - lastActivityRef.current;

				// Check if user is still active
				if (timeSinceLastActivity < inactivityTimeout) {
					void runPoll(true);
				} else {
					// User inactive - stop polling to save CPU
					isActiveRef.current = false;
					if (intervalRef.current) {
						clearInterval(intervalRef.current);
						intervalRef.current = null;
					}
				}
			}, scaledInterval);
		}
	}, [pollInterval, inactivityTimeout, pollGitStatus, runPoll, pauseWhenHidden]);

	const stopPolling = useCallback(() => {
		if (intervalRef.current) {
			clearInterval(intervalRef.current);
			intervalRef.current = null;
		}
	}, []);

	useEventListener(WEB_BRIDGE_STATE_EVENT, () => {
		if (!isBridgeTransportReady()) stopPolling();
		else if (isActiveRef.current) startPolling();
	});

	// Handle visibility changes
	useEventListener(
		'visibilitychange',
		() => {
			if (document.hidden) stopPolling();
			else if (isActiveRef.current) startPolling();
		},
		{ target: document, enabled: pauseWhenHidden }
	);

	// Debounce timer ref for activity handler
	const activityDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// Ref to access startPolling without adding to effect deps
	const startPollingRef = useRef(startPolling);
	startPollingRef.current = startPolling;

	// Listen for user activity to restart polling if inactive
	// Uses debouncing to avoid excessive callback execution on rapid events
	// Activity events come from the shared activity bus (passive listeners shared with
	// useActivityTracker and useHandsOnTimeTracker)
	useEffect(() => {
		const handleActivity = () => {
			// Clear any pending debounce timer
			if (activityDebounceRef.current) {
				clearTimeout(activityDebounceRef.current);
			}

			// Debounce activity updates to reduce CPU overhead (100ms)
			activityDebounceRef.current = setTimeout(() => {
				lastActivityRef.current = Date.now();
				const wasInactive = !isActiveRef.current;
				isActiveRef.current = true;

				// Restart polling if it was stopped due to inactivity
				if (wasInactive && (!pauseWhenHidden || !document.hidden)) {
					startPollingRef.current();
				}
				activityDebounceRef.current = null;
			}, 100);
		};

		const unsubscribe = subscribeToActivity(handleActivity);

		return () => {
			unsubscribe();
			// Clean up any pending debounce timer
			if (activityDebounceRef.current) {
				clearTimeout(activityDebounceRef.current);
			}
		};
	}, [pauseWhenHidden]);

	// Initial start and cleanup
	useEffect(() => {
		if (!pauseWhenHidden || !document.hidden) {
			startPolling();
		}

		return () => {
			stopPolling();
		};
	}, [pauseWhenHidden, startPolling, stopPolling]);

	// PERF: Restart polling when git session count crosses a scaling threshold
	// so the interval adapts to the current load level
	const prevScaledIntervalRef = useRef(getScaledPollInterval(pollInterval, gitSessionCount));
	useEffect(() => {
		// Ensure ref reflects current count before startPolling reads it.
		// (The render-phase assignment at line 330 already does this, but being
		// explicit here makes the data-flow self-documenting.)
		gitSessionCountRef.current = gitSessionCount;

		const newScaledInterval = getScaledPollInterval(pollInterval, gitSessionCount);
		if (newScaledInterval !== prevScaledIntervalRef.current) {
			prevScaledIntervalRef.current = newScaledInterval;
			// Restart with new interval if currently polling
			if (intervalRef.current) {
				stopPolling();
				if (isActiveRef.current && (!pauseWhenHidden || !document.hidden)) {
					startPolling();
				}
			}
		}
	}, [gitSessionCount, pollInterval, stopPolling, startPolling, pauseWhenHidden]);

	// Refresh ONLY the newly active session on switch instead of triggering a
	// full-fleet poll across every background session.
	// A new thread opens before its folder is known to be a repository, so the
	// switch alone would leave its branch loading; poll again once it is known.
	const activeIsGitRepo = sessions.find((s) => s.id === activeSessionId)?.isGitRepo === true;
	const prevActiveRef = useRef({ id: activeSessionId, isGitRepo: activeIsGitRepo });
	useEffect(() => {
		const prev = prevActiveRef.current;
		prevActiveRef.current = { id: activeSessionId, isGitRepo: activeIsGitRepo };
		if (!activeSessionId) return;
		if (activeSessionId !== prev.id || (activeIsGitRepo && !prev.isGitRepo)) {
			void pollSingleSession(activeSessionId);
		}
	}, [activeSessionId, activeIsGitRepo, pollSingleSession]);

	return {
		gitStatusMap,
		refreshGitStatus: pollGitStatus,
		isLoading,
	};
}
