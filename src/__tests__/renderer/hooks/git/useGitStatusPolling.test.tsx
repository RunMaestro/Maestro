// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
	useGitStatusPolling,
	BACKGROUND_SESSION_MIN_INTERVAL_MS,
} from '../../../../renderer/hooks/git/useGitStatusPolling';
import type { Session } from '../../../../renderer/types';

vi.mock('../../../../renderer/utils/activityBus', () => ({
	subscribeToActivity: vi.fn(() => () => {}),
}));
vi.mock('../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
}));
vi.mock('../../../../renderer/hooks/ui/useViewportBreakpoint', () => ({
	isPhoneLayout: vi.fn(() => false),
}));

const makeSession = (id: string, cwd: string, isGitRepo = true): Session =>
	({
		id,
		name: id,
		cwd,
		isGitRepo,
		inputMode: 'ai',
	}) as unknown as Session;

describe('useGitStatusPolling perf optimizations', () => {
	const mockGit = {
		info: vi.fn(),
		status: vi.fn(),
		branch: vi.fn(),
		numstat: vi.fn(),
		isRepo: vi.fn(),
		branches: vi.fn(),
		tags: vi.fn(),
	};

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
		vi.clearAllMocks();
		mockGit.info.mockResolvedValue({
			branch: 'main',
			remote: 'git@github.com:org/repo.git',
			ahead: 1,
			behind: 0,
			uncommittedChanges: 1,
			statusStdout: ' M src/app.ts\n',
		});
		mockGit.status.mockResolvedValue({ stdout: ' M src/bg.ts\n', stderr: '' });
		mockGit.branch.mockResolvedValue({ stdout: 'main\n', stderr: '' });
		mockGit.numstat.mockResolvedValue({ stdout: '5\t2\tsrc/app.ts\n', stderr: '' });
		mockGit.isRepo.mockResolvedValue(false);
		(window as unknown as { maestro: { git: typeof mockGit } }).maestro = { git: mockGit };
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('reuses statusStdout from git:info without running a duplicate git:status for the active session', async () => {
		const sessions = [makeSession('s1', '/repo-1')];
		const { result } = renderHook(() =>
			useGitStatusPolling(sessions, { activeSessionId: 's1', pollInterval: 30_000 })
		);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});

		expect(mockGit.info).toHaveBeenCalledTimes(1);
		expect(mockGit.numstat).toHaveBeenCalledTimes(1);
		expect(mockGit.status).not.toHaveBeenCalled();
		expect(mockGit.branch).not.toHaveBeenCalled();

		const entry = result.current.gitStatusMap.get('s1');
		expect(entry).toMatchObject({
			branch: 'main',
			fileCount: 1,
			ahead: 1,
			totalAdditions: 5,
			totalDeletions: 2,
			modifiedCount: 1,
		});
	});

	it('polls ONLY the newly active session on activeSessionId switch instead of the entire fleet', async () => {
		const sessions = [
			makeSession('s1', '/repo-1'),
			makeSession('s2', '/repo-2'),
			makeSession('s3', '/repo-3'),
		];
		const { rerender } = renderHook(
			({ activeId }) => useGitStatusPolling(sessions, { activeSessionId: activeId }),
			{ initialProps: { activeId: 's1' } }
		);

		// Flush initial fleet poll
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});
		mockGit.info.mockClear();
		mockGit.status.mockClear();
		mockGit.numstat.mockClear();

		// Switch active session from s1 -> s2
		rerender({ activeId: 's2' });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});

		expect(mockGit.info).toHaveBeenCalledTimes(1);
		expect(mockGit.info).toHaveBeenCalledWith('/repo-2', undefined, undefined, {
			includeNumstat: true,
		});
		expect(mockGit.numstat).toHaveBeenCalledTimes(1);
		expect(mockGit.numstat).toHaveBeenCalledWith('/repo-2', undefined);
		// Background sessions s1 and s3 were NOT polled on tab switch.
		expect(mockGit.status).not.toHaveBeenCalled();
	});

	it('throttles background git session polls on desktop to BACKGROUND_SESSION_MIN_INTERVAL_MS', async () => {
		const sessions = [makeSession('s1', '/repo-1'), makeSession('s2', '/repo-2')];
		const { result } = renderHook(() =>
			useGitStatusPolling(sessions, { activeSessionId: 's1', pollInterval: 30_000 })
		);

		// Initial poll sweeps both active and background sessions.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(mockGit.status).toHaveBeenCalledTimes(1);
		mockGit.status.mockClear();
		mockGit.info.mockClear();

		// Within the 60s window, another refresh polls active session only, skipping background s2.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(15_000);
			await result.current.refreshGitStatus();
		});
		expect(mockGit.info).toHaveBeenCalledTimes(1);
		expect(mockGit.status).not.toHaveBeenCalled();

		// After BACKGROUND_SESSION_MIN_INTERVAL_MS has elapsed, background sessions are swept again.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(BACKGROUND_SESSION_MIN_INTERVAL_MS);
			await result.current.refreshGitStatus();
		});
		expect(mockGit.status).toHaveBeenCalledTimes(1);
	});

	it('never overwrites the newly active session with a background-mode result from an in-flight fleet poll', async () => {
		let resolveBgStatus!: (val: { stdout: string; stderr: string }) => void;
		mockGit.status.mockImplementationOnce(
			() =>
				new Promise<{ stdout: string; stderr: string }>((resolve) => {
					resolveBgStatus = resolve;
				})
		);
		mockGit.info.mockImplementation(async (cwd: string) => ({
			branch: cwd === '/repo-2' ? 'feat-s2' : 'main',
			remote: 'git@github.com:org/repo.git',
			ahead: cwd === '/repo-2' ? 3 : 1,
			behind: 0,
			uncommittedChanges: 1,
			statusStdout: cwd === '/repo-2' ? ' M src/s2.ts\n' : ' M src/s1.ts\n',
		}));
		mockGit.numstat.mockImplementation(async (cwd: string) => ({
			stdout: cwd === '/repo-2' ? '12\t4\tsrc/s2.ts\n' : '1\t0\tsrc/s1.ts\n',
			stderr: '',
		}));

		const sessions = [makeSession('s1', '/repo-1'), makeSession('s2', '/repo-2')];
		const { result, rerender } = renderHook(
			({ activeId }) => useGitStatusPolling(sessions, { activeSessionId: activeId }),
			{ initialProps: { activeId: 's1' } }
		);

		// Let fleet poll start: s1 finishes active poll, s2 background poll is still pending.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});

		// User switches to s2 while s2's background-mode fleet poll is still in flight.
		rerender({ activeId: 's2' });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(result.current.gitStatusMap.get('s2')).toMatchObject({
			branch: 'feat-s2',
			ahead: 3,
			totalAdditions: 12,
			totalDeletions: 4,
		});

		// Now the stale background-mode fleet poll for s2 finishes -> must NOT wipe s2's active data!
		await act(async () => {
			resolveBgStatus({ stdout: ' M src/old.ts\n', stderr: '' });
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(result.current.gitStatusMap.get('s2')).toMatchObject({
			branch: 'feat-s2',
			ahead: 3,
			totalAdditions: 12,
			totalDeletions: 4,
		});
	});

	it('rejects single-session commits whose request sequence or repo key was superseded', async () => {
		const resolvers: Array<() => void> = [];
		mockGit.info.mockImplementation((cwd: string) => {
			if (cwd === '/repo-2') {
				return new Promise((resolve) => {
					resolvers.push(() =>
						resolve({
							branch: 'stale-branch',
							remote: '',
							ahead: 9,
							behind: 0,
							uncommittedChanges: 1,
							statusStdout: ' M stale.ts\n',
						})
					);
				});
			}
			return Promise.resolve({
				branch: 'fresh-branch',
				remote: '',
				ahead: 1,
				behind: 0,
				uncommittedChanges: 1,
				statusStdout: ' M fresh.ts\n',
			});
		});

		const s1 = makeSession('s1', '/repo-1');
		const s2 = makeSession('s2', '/repo-2');
		const s3 = makeSession('s3', '/repo-3');
		const { result, rerender } = renderHook(
			({ sessions: list, activeId }) => useGitStatusPolling(list, { activeSessionId: activeId }),
			{ initialProps: { sessions: [s1, s2, s3], activeId: 's1' } }
		);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});

		// Switch s1 -> s2 (slow) -> s3 (fast) -> s2's single-session request is superseded by sequence!
		rerender({ sessions: [s1, s2, s3], activeId: 's2' });
		rerender({ sessions: [s1, s2, s3], activeId: 's3' });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});

		// Now resolve the superseded s2 single-session response -> must NOT overwrite s2 with stale-branch.
		await act(async () => {
			resolvers.shift()?.();
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(result.current.gitStatusMap.get('s2')?.branch).not.toBe('stale-branch');

		// Now switch s3 -> s2, and while s2 is in flight, change s2's cwd (repo key superseded).
		rerender({ sessions: [s1, s2, s3], activeId: 's2' });
		const s2Moved = makeSession('s2', '/repo-2-moved');
		rerender({ sessions: [s1, s2Moved, s3], activeId: 's2' });
		await act(async () => {
			resolvers.shift()?.();
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(result.current.gitStatusMap.get('s2')?.branch).not.toBe('stale-branch');
	});

	it('loads the branch of a new thread once its folder turns out to be a repository', async () => {
		const opened = makeSession('new', '/repo-new', false);
		const { result, rerender } = renderHook(
			({ sessions }) => useGitStatusPolling(sessions, { activeSessionId: 'new' }),
			{ initialProps: { sessions: [opened] } }
		);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(result.current.gitStatusMap.has('new')).toBe(false);

		mockGit.info.mockClear();
		rerender({ sessions: [makeSession('new', '/repo-new')] });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(mockGit.info).toHaveBeenCalled();
		expect(result.current.gitStatusMap.has('new')).toBe(true);
	});

	it('batches active remote SSH git poll into 1 git:info({ includeNumstat: true }) call with zero git:numstat calls', async () => {
		mockGit.info.mockResolvedValueOnce({
			branch: 'remote-feat',
			remote: 'git@github.com:org/remote-repo.git',
			ahead: 2,
			behind: 1,
			uncommittedChanges: 2,
			statusStdout: ' M src/app.ts\n?? src/new.ts\n',
			numstatStdout: '14\t3\tsrc/app.ts\n',
		});

		const remoteSession = {
			...makeSession('remote-1', '/srv/project'),
			sshRemoteId: 'ssh-devbox',
		} as Session;

		const { result } = renderHook(() =>
			useGitStatusPolling([remoteSession], { activeSessionId: 'remote-1', pollInterval: 30_000 })
		);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});

		expect(mockGit.info).toHaveBeenCalledTimes(1);
		expect(mockGit.info).toHaveBeenCalledWith('/srv/project', 'ssh-devbox', undefined, {
			includeNumstat: true,
		});
		expect(mockGit.numstat).not.toHaveBeenCalled();
		expect(mockGit.status).not.toHaveBeenCalled();
		expect(mockGit.branch).not.toHaveBeenCalled();

		expect(result.current.gitStatusMap.get('remote-1')).toMatchObject({
			branch: 'remote-feat',
			remote: 'git@github.com:org/remote-repo.git',
			ahead: 2,
			behind: 1,
			fileCount: 2,
			totalAdditions: 14,
			totalDeletions: 3,
			modifiedCount: 1,
		});
	});

	it('falls back to git:numstat when a remote git:info reply omits numstatStdout', async () => {
		mockGit.info.mockResolvedValueOnce({
			branch: 'legacy-remote',
			remote: 'git@github.com:org/repo.git',
			ahead: 0,
			behind: 0,
			uncommittedChanges: 1,
			statusStdout: ' M src/a.ts\n',
		});
		mockGit.numstat.mockResolvedValueOnce({ stdout: '4\t1\tsrc/a.ts\n', stderr: '' });

		const remoteSession = {
			...makeSession('remote-legacy', '/srv/legacy'),
			sshRemoteId: 'ssh-devbox',
		} as Session;

		const { result } = renderHook(() =>
			useGitStatusPolling([remoteSession], {
				activeSessionId: 'remote-legacy',
				pollInterval: 30_000,
			})
		);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});

		expect(mockGit.info).toHaveBeenCalledTimes(1);
		expect(mockGit.numstat).toHaveBeenCalledTimes(1);
		expect(result.current.gitStatusMap.get('remote-legacy')).toMatchObject({
			branch: 'legacy-remote',
			totalAdditions: 4,
			totalDeletions: 1,
		});
	});

	it('batches local active poll into 1 git:info({ includeNumstat: true }) call and background sessions into 1 statusSummaryBatch call', async () => {
		const statusSummaryBatch = vi.fn().mockResolvedValueOnce([
			{ branch: 'feat-bg1', fileCount: 3 },
			{ branch: 'feat-bg2', fileCount: 1 },
		]);
		(window as any).maestro.git.statusSummaryBatch = statusSummaryBatch;
		mockGit.info.mockResolvedValueOnce({
			branch: 'main',
			remote: 'git@github.com:org/repo.git',
			ahead: 1,
			behind: 0,
			uncommittedChanges: 1,
			statusStdout: ' M src/app.ts\n',
			numstatStdout: '7\t2\tsrc/app.ts\n',
		});

		const sessions = [
			makeSession('s-active', '/repo-active'),
			makeSession('s-bg1', '/repo-bg1'),
			makeSession('s-bg2', '/repo-bg2'),
		];

		try {
			const { result } = renderHook(() =>
				useGitStatusPolling(sessions, { activeSessionId: 's-active', pollInterval: 30_000 })
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(10);
			});

			expect(mockGit.info).toHaveBeenCalledTimes(1);
			expect(mockGit.info).toHaveBeenCalledWith('/repo-active', undefined, undefined, {
				includeNumstat: true,
			});
			expect(mockGit.numstat).not.toHaveBeenCalled();
			expect(mockGit.status).not.toHaveBeenCalled();
			expect(mockGit.branch).not.toHaveBeenCalled();
			expect(statusSummaryBatch).toHaveBeenCalledTimes(1);
			expect(statusSummaryBatch).toHaveBeenCalledWith([
				{ cwd: '/repo-bg1', sshRemoteId: undefined },
				{ cwd: '/repo-bg2', sshRemoteId: undefined },
			]);
			expect(result.current.gitStatusMap.get('s-active')).toMatchObject({
				branch: 'main',
				totalAdditions: 7,
				totalDeletions: 2,
			});
			expect(result.current.gitStatusMap.get('s-bg1')).toMatchObject({
				branch: 'feat-bg1',
				fileCount: 3,
			});
			expect(result.current.gitStatusMap.get('s-bg2')).toMatchObject({
				branch: 'feat-bg2',
				fileCount: 1,
			});
		} finally {
			delete (window as any).maestro.git.statusSummaryBatch;
		}
	});

	it('sends bounded batches of at most 4 unique repos, publishes batches independently, and preserves last-good status on batch timeout', async () => {
		const statusSummaryBatch = vi
			.fn()
			// First poll: batch 1 (4 unique repos) + batch 2 (2 unique repos) succeed
			.mockResolvedValueOnce([
				{ branch: 'b1', fileCount: 2 },
				{ branch: 'b2', fileCount: 3 },
				{ branch: 'b3', fileCount: 4 },
				{ branch: 'b4', fileCount: 5 },
			])
			.mockResolvedValueOnce([
				{ branch: 'b5', fileCount: 6 },
				{ branch: 'b6', fileCount: 7 },
			])
			// Second poll: batch 1 fails/times out on bridge transport, batch 2 succeeds with updated count
			.mockRejectedValueOnce(new Error('bridge timeout'))
			.mockResolvedValueOnce([
				{ branch: 'b5', fileCount: 9 },
				{ branch: 'b6', fileCount: 10 },
			]);
		(window as any).maestro.git.statusSummaryBatch = statusSummaryBatch;
		mockGit.info.mockResolvedValue({
			branch: 'main',
			remote: '',
			ahead: 0,
			behind: 0,
			uncommittedChanges: 0,
			statusStdout: '',
			numstatStdout: '',
		});

		const sessions = [
			makeSession('s-active', '/repo-active'),
			makeSession('s-bg1', '/repo-1'),
			makeSession('s-bg1-dup', '/repo-1'),
			makeSession('s-bg2', '/repo-2'),
			makeSession('s-bg3', '/repo-3'),
			makeSession('s-bg4', '/repo-4'),
			makeSession('s-bg5', '/repo-5'),
			makeSession('s-bg6', '/repo-6'),
		];

		try {
			const { result } = renderHook(() =>
				useGitStatusPolling(sessions, { activeSessionId: 's-active', pollInterval: 30_000 })
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(10);
			});

			// 6 unique background repos -> 2 calls of 4 and 2 (deduplicating /repo-1).
			expect(statusSummaryBatch).toHaveBeenCalledTimes(2);
			expect(statusSummaryBatch.mock.calls[0][0]).toHaveLength(4);
			expect(statusSummaryBatch.mock.calls[1][0]).toHaveLength(2);
			expect(result.current.gitStatusMap.get('s-bg1')).toMatchObject({
				branch: 'b1',
				fileCount: 2,
			});
			expect(result.current.gitStatusMap.get('s-bg1-dup')).toMatchObject({
				branch: 'b1',
				fileCount: 2,
			});
			expect(result.current.gitStatusMap.get('s-bg5')).toMatchObject({
				branch: 'b5',
				fileCount: 6,
			});

			// Trigger next poll after background interval elapses; batch 1 rejects, batch 2 updates.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(BACKGROUND_SESSION_MIN_INTERVAL_MS);
				await result.current.refreshGitStatus();
			});

			expect(statusSummaryBatch).toHaveBeenCalledTimes(4);
			// Batch 1 failure must preserve last-good status instead of wiping to 0 files.
			expect(result.current.gitStatusMap.get('s-bg1')).toMatchObject({
				branch: 'b1',
				fileCount: 2,
			});
			expect(result.current.gitStatusMap.get('s-bg4')).toMatchObject({
				branch: 'b4',
				fileCount: 5,
			});
			// Batch 2 still succeeded independently.
			expect(result.current.gitStatusMap.get('s-bg5')).toMatchObject({
				branch: 'b5',
				fileCount: 9,
			});
			expect(result.current.gitStatusMap.get('s-bg6')).toMatchObject({
				branch: 'b6',
				fileCount: 10,
			});
		} finally {
			delete (window as any).maestro.git.statusSummaryBatch;
		}
	});

	it('never probes hub git state or repo transitions for paired Zero-SSH station sessions', async () => {
		mockGit.isRepo.mockResolvedValue(true);

		const pairedNonGit = {
			...makeSession('paired-non-git', '/shared/repo', false),
			liftedTo: {
				peer: 'peer-1',
				agentId: 'remote-1',
				at: 1,
				stationRemoteId: 'paired:station-1',
			},
		} as Session;
		const pairedMarkedGit = {
			...makeSession('paired-git', '/shared/repo-2', true),
			liftedTo: {
				peer: 'peer-1',
				agentId: 'remote-2',
				at: 1,
				stationRemoteId: 'paired:station-1',
			},
		} as Session;

		const { result, rerender } = renderHook(
			({ activeSessionId }) =>
				useGitStatusPolling([pairedNonGit, pairedMarkedGit], {
					activeSessionId,
					pollInterval: 30_000,
				}),
			{ initialProps: { activeSessionId: 'paired-non-git' } }
		);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
			await result.current.refreshGitStatus();
		});

		rerender({ activeSessionId: 'paired-git' });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
			await result.current.refreshGitStatus();
		});

		expect(mockGit.isRepo).not.toHaveBeenCalled();
		expect(mockGit.info).not.toHaveBeenCalled();
		expect(mockGit.status).not.toHaveBeenCalled();
		expect(result.current.gitStatusMap.size).toBe(0);
	});
});
