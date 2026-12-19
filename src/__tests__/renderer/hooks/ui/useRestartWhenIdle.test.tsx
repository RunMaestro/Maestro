import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { BatchRunConfig, BatchRunState } from '../../../../renderer/types';
import { DEFAULT_BATCH_STATE } from '../../../../renderer/hooks/batch/batchReducer';
import { useRestartWhenIdle } from '../../../../renderer/hooks/ui/useRestartWhenIdle';
import { useRestartPendingStore } from '../../../../renderer/stores/restartPendingStore';
import { useQuitWhenIdleStore } from '../../../../renderer/stores/quitWhenIdleStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useBatchStore } from '../../../../renderer/stores/batchStore';
import { useGroupChatStore } from '../../../../renderer/stores/groupChatStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import {
	resetAutoRunRestartTrackingForTests,
	trackAutoRunLaunch,
} from '../../../../renderer/services/autoRunRestartResume';
import { registerSessionPersistenceFlush } from '../../../../renderer/services/sessionPersistenceFlush';
import { createMockSession } from '../../../helpers/mockSession';

let mockIsLifecycleOwner = true;
vi.mock('../../../../renderer/contexts/WindowContext', () => ({
	useIsLifecycleOwner: () => mockIsLifecycleOwner,
}));

const HOUR = 60 * 60 * 1000;

const docConfig: BatchRunConfig = {
	documents: [{ id: 'd1', filename: 'tasks', resetOnCompletion: false, isDuplicate: false }],
	prompt: 'Do the next task',
	loopEnabled: false,
};

function taskRun(
	done: number,
	total: number,
	overrides: Partial<BatchRunState> = {}
): BatchRunState {
	return {
		...DEFAULT_BATCH_STATE,
		isRunning: true,
		totalTasksAcrossAllDocs: total,
		completedTasksAcrossAllDocs: done,
		initialCompletedTasks: 0,
		accumulatedElapsedMs: done * HOUR,
		lastActiveTimestamp: Date.now(),
		...overrides,
	};
}

const updates = {
	install: vi.fn(),
	getStatus: vi.fn(),
};
const canRelaunch = vi.fn();
const relaunch = vi.fn();
const cancelQuitSave = vi.fn();
const commitRestartResume = vi.fn();
const discardRestartResume = vi.fn();
const getActiveProcesses = vi.fn();
(globalThis as { __APP_VERSION__?: string }).__APP_VERSION__ = '1.1.0';

beforeEach(() => {
	mockIsLifecycleOwner = true;
	resetAutoRunRestartTrackingForTests();
	registerSessionPersistenceFlush(null);
	useRestartPendingStore.getState().clear();
	useQuitWhenIdleStore.getState().cancel();
	useBatchStore.setState({ batchRunStates: {} });
	useSessionStore.setState({ sessions: [] });
	useGroupChatStore.setState({
		groupChats: [],
		activeGroupChatId: null,
		groupChatState: 'idle',
		participantStates: new Map(),
		groupChatStates: new Map(),
		allGroupChatParticipantStates: new Map(),
	});
	useSettingsStore.setState({
		autoInstallUpdatesMaxWaitHours: 6,
		encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: false },
	});
	useNotificationStore.setState({ toasts: [] });
	updates.install.mockReset().mockResolvedValue({ accepted: true });
	updates.getStatus.mockReset().mockResolvedValue({
		status: 'downloaded',
		info: { version: '1.2.0' },
	});
	canRelaunch.mockReset().mockResolvedValue({ success: true });
	relaunch.mockReset().mockResolvedValue({ success: true });
	cancelQuitSave.mockReset();
	commitRestartResume.mockReset().mockResolvedValue(undefined);
	discardRestartResume.mockReset().mockResolvedValue(undefined);
	getActiveProcesses.mockReset().mockResolvedValue([]);
	Object.assign(window.maestro, {
		updates,
		app: { ...window.maestro.app, canRelaunch, relaunch, quitSavePending: vi.fn(), cancelQuitSave },
		autorun: { ...window.maestro.autorun, commitRestartResume, discardRestartResume },
		process: { ...window.maestro.process, getActiveProcesses },
	});
	vi.mocked(window.maestro.autorun.saveRestartResume).mockReset().mockResolvedValue(1);
});

afterEach(() => {
	useRestartPendingStore.getState().clear();
	useQuitWhenIdleStore.getState().cancel();
	registerSessionPersistenceFlush(null);
});

describe('useRestartWhenIdle', () => {
	it('holds relaunch while an interactive turn is in flight, then fires once idle', async () => {
		useSessionStore.setState({ sessions: [createMockSession({ id: 'a', state: 'busy' })] });
		useRestartPendingStore.getState().requestRestart('relaunch');

		const { rerender } = renderHook(() => useRestartWhenIdle());
		await act(async () => {});
		expect(relaunch).not.toHaveBeenCalled();

		act(() => {
			useSessionStore.setState({ sessions: [createMockSession({ id: 'a', state: 'idle' })] });
		});
		rerender();
		await waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
		expect(useRestartPendingStore.getState().mode).toBeNull();
	});

	it('holds relaunch while queued work is waiting', async () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'a',
					state: 'idle',
					executionQueue: [
						{
							id: 'q1',
							type: 'message',
							text: 'next',
							tabId: 't1',
							timestamp: Date.now(),
						} as never,
					],
				}),
			],
		});
		useRestartPendingStore.getState().requestRestart('relaunch');

		renderHook(() => useRestartWhenIdle());
		await act(async () => {});
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('holds relaunch while a group chat is busy', async () => {
		useGroupChatStore.setState({
			groupChats: [{ id: 'room-1', name: 'Room' } as never],
			activeGroupChatId: 'room-1',
			groupChatState: 'moderator-thinking',
			participantStates: new Map(),
			groupChatStates: new Map(),
			allGroupChatParticipantStates: new Map(),
		});
		useRestartPendingStore.getState().requestRestart('relaunch');

		const { rerender } = renderHook(() => useRestartWhenIdle());
		await act(async () => {});
		expect(relaunch).not.toHaveBeenCalled();

		act(() => {
			useGroupChatStore.setState({ groupChatState: 'idle' });
		});
		rerender();
		await waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
	});

	it('holds relaunch for a short Auto Run projected within the wait window', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 6) } });
		useRestartPendingStore.getState().requestRestart('relaunch');

		renderHook(() => useRestartWhenIdle());
		await act(async () => {});
		expect(relaunch).not.toHaveBeenCalled();
		expect(window.maestro.autorun.saveRestartResume).not.toHaveBeenCalled();
	});

	it('saves a long resumable Auto Run and then relaunches', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		useRestartPendingStore.getState().requestRestart('relaunch');

		renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
		expect(window.maestro.autorun.saveRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('cancels the restart with a visible toast when saving Auto Runs fails', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(window.maestro.autorun.saveRestartResume).mockRejectedValue(new Error('disk full'));
		useRestartPendingStore.getState().requestRestart('relaunch');

		renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(useRestartPendingStore.getState().mode).toBeNull());
		expect(relaunch).not.toHaveBeenCalled();
		const toasts = useNotificationStore.getState().toasts;
		expect(toasts.some((t) => t.type === 'error' && t.title === 'Restart Canceled')).toBe(true);
		expect(toasts.some((t) => t.message.includes('disk full'))).toBe(true);
	});

	it('does not fire when cancelled before going idle', async () => {
		useSessionStore.setState({ sessions: [createMockSession({ id: 'a', state: 'busy' })] });
		useRestartPendingStore.getState().requestRestart('relaunch');

		const { rerender } = renderHook(() => useRestartWhenIdle());
		await act(async () => {});

		act(() => {
			useRestartPendingStore.getState().cancel();
			useSessionStore.setState({ sessions: [createMockSession({ id: 'a', state: 'idle' })] });
		});
		rerender();
		await act(async () => {});
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('installs the downloaded update when mode is update', async () => {
		useRestartPendingStore.getState().requestRestart('update');

		renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(updates.install).toHaveBeenCalledTimes(1));
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('fires exactly once even across re-renders', async () => {
		useRestartPendingStore.getState().requestRestart('relaunch');

		const { rerender } = renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
		rerender();
		rerender();
		await act(async () => {});
		expect(relaunch).toHaveBeenCalledTimes(1);
	});

	it('does nothing in a non-lifecycle-owner window', async () => {
		mockIsLifecycleOwner = false;
		useRestartPendingStore.getState().requestRestart('relaunch');

		renderHook(() => useRestartWhenIdle());
		await act(async () => {});
		expect(relaunch).not.toHaveBeenCalled();
		expect(useRestartPendingStore.getState().mode).toBe('relaunch');
	});

	it('honors Cancel during session flush and disarms main save deadline', async () => {
		let resolveFlush!: (ok: boolean) => void;
		registerSessionPersistenceFlush(
			() =>
				new Promise<boolean>((resolve) => {
					resolveFlush = resolve;
				})
		);
		useRestartPendingStore.getState().requestRestart('relaunch');

		renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(resolveFlush).toBeDefined());

		act(() => {
			useRestartPendingStore.getState().cancel();
			resolveFlush(true);
		});
		await act(async () => {});

		expect(relaunch).not.toHaveBeenCalled();
		expect(cancelQuitSave).toHaveBeenCalledTimes(1);
		expect(useNotificationStore.getState().toasts).toHaveLength(0);
	});

	it('waits for all Auto Runs when downloadKind is rollback', async () => {
		trackAutoRunLaunch('a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { a: taskRun(4, 100) } });
		useRestartPendingStore.getState().requestRestart('update', { downloadKind: 'rollback' });

		const { rerender } = renderHook(() => useRestartWhenIdle());
		await act(async () => {});
		expect(updates.install).not.toHaveBeenCalled();
		expect(window.maestro.autorun.saveRestartResume).not.toHaveBeenCalled();

		act(() => {
			useBatchStore.setState({ batchRunStates: {} });
		});
		rerender();
		await waitFor(() => expect(updates.install).toHaveBeenCalledTimes(1));
	});

	it('returns to waiting when a turn starts during flush, then relaunches once idle', async () => {
		registerSessionPersistenceFlush(async () => {
			if (useSessionStore.getState().sessions.length === 0) {
				useSessionStore.setState({ sessions: [createMockSession({ id: 'b', state: 'busy' })] });
			}
			return true;
		});
		useRestartPendingStore.getState().requestRestart('relaunch');

		const { rerender } = renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(cancelQuitSave).toHaveBeenCalledTimes(1));
		expect(relaunch).not.toHaveBeenCalled();
		expect(useRestartPendingStore.getState().mode).toBe('relaunch');
		expect(useNotificationStore.getState().toasts).toHaveLength(0);

		act(() => {
			useSessionStore.setState({ sessions: [createMockSession({ id: 'b', state: 'idle' })] });
		});
		rerender();
		await waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
	});

	it('shows distinct error toasts for Auto Run save failure and session flush failure', async () => {
		trackAutoRunLaunch('a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { a: taskRun(10, 100) } });
		useSettingsStore.setState({ autoInstallUpdatesMaxWaitHours: 1 });
		vi.mocked(window.maestro.autorun.saveRestartResume).mockRejectedValue(
			new Error('autorun write failed')
		);
		useRestartPendingStore.getState().requestRestart('relaunch');

		renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(useNotificationStore.getState().toasts).toHaveLength(1));
		expect(useNotificationStore.getState().toasts[0].message).toContain(
			'Could not save Auto Run progress: autorun write failed'
		);

		useNotificationStore.setState({ toasts: [] });
		useBatchStore.setState({ batchRunStates: {} });
		registerSessionPersistenceFlush(async () => false);
		useRestartPendingStore.getState().requestRestart('relaunch');

		await waitFor(() => expect(useNotificationStore.getState().toasts).toHaveLength(1));
		expect(useNotificationStore.getState().toasts[0].message).toContain(
			'Could not save sessions before restarting:'
		);
	});

	it('does not abort an in-flight restart when maxWaitHours or activity signals change during flush', async () => {
		let resolveFlush!: (ok: boolean) => void;
		registerSessionPersistenceFlush(
			() =>
				new Promise<boolean>((resolve) => {
					resolveFlush = resolve;
				})
		);
		useRestartPendingStore.getState().requestRestart('relaunch');

		renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(resolveFlush).toBeDefined());

		act(() => {
			useSettingsStore.setState({ autoInstallUpdatesMaxWaitHours: 2 });
			resolveFlush(true);
		});
		await waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
		expect(cancelQuitSave).not.toHaveBeenCalled();
	});

	it('does not clear or toast over a newer request when an older attempt fails', async () => {
		let resolveCheck!: (res: { success: boolean; error?: string }) => void;
		canRelaunch.mockImplementationOnce(
			() =>
				new Promise<{ success: boolean; error?: string }>((resolve) => {
					resolveCheck = resolve;
				})
		);
		useRestartPendingStore.getState().requestRestart('relaunch');

		renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(resolveCheck).toBeDefined());

		// A newer request replaces the first while canRelaunch is in flight.
		act(() => {
			useSessionStore.setState({ sessions: [createMockSession({ id: 'a', state: 'busy' })] });
			useRestartPendingStore.getState().requestRestart('update', { downloadKind: 'update' });
			resolveCheck({ success: false, error: 'stale failure' });
		});
		await act(async () => {});

		expect(useRestartPendingStore.getState().mode).toBe('update');
		expect(useNotificationStore.getState().toasts).toHaveLength(0);
	});

	it('waits for all Auto Runs when a CLI rollback is downloaded even if store armed update', async () => {
		updates.getStatus.mockResolvedValue({
			status: 'downloaded',
			info: { version: '1.0.0' },
		});
		trackAutoRunLaunch('a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { a: taskRun(4, 100) } });
		useRestartPendingStore.getState().requestRestart('update', { downloadKind: 'update' });

		const { rerender } = renderHook(() => useRestartWhenIdle());
		await act(async () => {});
		expect(updates.install).not.toHaveBeenCalled();
		expect(window.maestro.autorun.saveRestartResume).not.toHaveBeenCalled();

		act(() => {
			useBatchStore.setState({ batchRunStates: {} });
		});
		rerender();
		await waitFor(() => expect(updates.install).toHaveBeenCalledTimes(1));
	});

	it('clears and toasts instead of installing when update status is no longer downloaded', async () => {
		updates.getStatus.mockResolvedValue({
			status: 'error',
			error: 'Download interrupted',
		});
		useRestartPendingStore.getState().requestRestart('update', { downloadKind: 'update' });

		renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(useRestartPendingStore.getState().mode).toBeNull());
		expect(updates.install).not.toHaveBeenCalled();
		expect(useNotificationStore.getState().toasts).toHaveLength(1);
		expect(useNotificationStore.getState().toasts[0].message).toContain('Download interrupted');
	});

	it('keeps waiting without installing when update status is still downloading', async () => {
		updates.getStatus.mockResolvedValue({ status: 'downloading' });
		useRestartPendingStore.getState().requestRestart('update', { downloadKind: 'update' });

		renderHook(() => useRestartWhenIdle());
		await act(async () => {});
		expect(useRestartPendingStore.getState().mode).toBe('update');
		expect(updates.install).not.toHaveBeenCalled();
		expect(useNotificationStore.getState().toasts).toHaveLength(0);
	});

	it('clears committed and stays waiting when main refuses app.relaunch as busy', async () => {
		relaunch.mockResolvedValueOnce({
			success: false,
			busy: true,
			error: 'A Maestro Cue run is currently active.',
		});
		useRestartPendingStore.getState().requestRestart('relaunch');

		renderHook(() => useRestartWhenIdle());
		await waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
		await act(async () => {});

		expect(useRestartPendingStore.getState().mode).toBe('relaunch');
		expect(useRestartPendingStore.getState().committed).toBe(false);
		expect(useNotificationStore.getState().toasts).toHaveLength(0);
	});

	it('replaces Quit When Idle with Restart When Idle (and vice versa) while refusing Quit after commit', () => {
		// Order 1: Quit armed -> Restart replaces it with a toast.
		useQuitWhenIdleStore.getState().arm({ resumeAutoRuns: true });
		expect(useQuitWhenIdleStore.getState().armed).toBe(true);
		useRestartPendingStore.getState().requestRestart('relaunch');
		expect(useQuitWhenIdleStore.getState().armed).toBe(false);
		expect(useRestartPendingStore.getState().mode).toBe('relaunch');
		expect(useNotificationStore.getState().toasts.at(-1)?.title).toBe('Quit When Idle Replaced');

		// Order 2: Restart armed (uncommitted) -> Quit replaces it with a toast.
		useQuitWhenIdleStore.getState().arm();
		expect(useRestartPendingStore.getState().mode).toBeNull();
		expect(useQuitWhenIdleStore.getState().armed).toBe(true);
		expect(useNotificationStore.getState().toasts.at(-1)?.title).toBe('Restart When Idle Replaced');

		// Order 3: Restart committed -> Quit is refused with a toast and restart stays in control.
		useRestartPendingStore.getState().requestRestart('relaunch');
		useRestartPendingStore.getState().markCommitted();
		useQuitWhenIdleStore.getState().arm();
		expect(useQuitWhenIdleStore.getState().armed).toBe(false);
		expect(useRestartPendingStore.getState().mode).toBe('relaunch');
		expect(useRestartPendingStore.getState().committed).toBe(true);
		expect(useNotificationStore.getState().toasts.at(-1)?.title).toBe(
			'Restart Already In Progress'
		);
	});
});
