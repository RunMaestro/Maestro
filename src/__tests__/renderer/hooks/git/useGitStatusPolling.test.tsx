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
		expect(mockGit.info).toHaveBeenCalledWith('/repo-2', undefined);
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
});
