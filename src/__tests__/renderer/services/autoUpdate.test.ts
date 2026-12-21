import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { BatchRunConfig, BatchRunState } from '../../../renderer/types';
import { DEFAULT_BATCH_STATE } from '../../../renderer/hooks/batch/batchReducer';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useFeedbackDraftStore } from '../../../renderer/stores/feedbackDraftStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import {
	resetAutoRunRestartTrackingForTests,
	trackAutoRunLaunch,
} from '../../../renderer/services/autoRunRestartResume';
import {
	buildAutoUpdateRestartInput,
	downloadUpdateForAutoInstall,
	evaluateAutoUpdateRestart,
	isForwardUpdate,
	installFeedbackDraftRestartResponder,
	performAutoUpdateRestart,
	performDeferredRestart,
} from '../../../renderer/services/autoUpdate';
import { createMockSession } from '../../helpers/mockSession';
import { FEEDBACK_RESTART_DRAFT_PAUSE_MS } from '../../../shared/feedback';

const HOUR = 60 * 60 * 1000;
const NOW = 1_000_000_000;

const docConfig: BatchRunConfig = {
	documents: [{ id: 'd1', filename: 'tasks', resetOnCompletion: false, isDuplicate: false }],
	prompt: 'Do the next task',
	loopEnabled: false,
};

/** A running task run with `done` tasks finished at one hour each, `total` in all. */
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
		lastActiveTimestamp: NOW,
		...overrides,
	};
}

const updates = {
	install: vi.fn(),
	getStatus: vi.fn(),
	download: vi.fn(),
};
const canRelaunch = vi.fn();
const relaunch = vi.fn();
const quitSavePending = vi.fn();
const restartPrepPending = vi.fn();
const cancelQuitSave = vi.fn();
const commitRestartResume = vi.fn();
const discardRestartResume = vi.fn();
const getActiveProcesses = vi.fn();
const runCommand = vi.fn();
const onData = vi.fn(() => () => {});
const onStderr = vi.fn(() => () => {});
const onCommandExit = vi.fn(() => () => {});

beforeEach(() => {
	resetAutoRunRestartTrackingForTests();
	registerSessionPersistenceFlush(null);
	useFeedbackDraftStore.getState().reset();
	useBatchStore.setState({ batchRunStates: {} });
	useGroupChatStore.setState({
		groupChats: [],
		activeGroupChatId: null,
		groupChatState: 'idle',
		participantStates: new Map(),
		groupChatStates: new Map(),
		allGroupChatParticipantStates: new Map(),
	});
	useSessionStore.setState({
		sessions: [
			createMockSession({ id: 'agent-a', name: 'Alpha' }),
			createMockSession({ id: 'agent-b', name: 'Beta' }),
		],
	});
	useSettingsStore.setState({
		autoInstallUpdatesMaxWaitHours: 6,
		encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: false },
	});
	updates.install.mockReset().mockResolvedValue({ accepted: true });
	updates.getStatus.mockReset().mockResolvedValue({ status: 'idle' });
	updates.download.mockReset().mockResolvedValue({ success: true });
	canRelaunch.mockReset().mockResolvedValue({ success: true });
	relaunch.mockReset().mockResolvedValue({ success: true });
	quitSavePending.mockReset();
	restartPrepPending.mockReset();
	cancelQuitSave.mockReset();
	commitRestartResume.mockReset().mockResolvedValue(undefined);
	discardRestartResume.mockReset().mockResolvedValue(undefined);
	getActiveProcesses.mockReset().mockResolvedValue([]);
	runCommand.mockReset().mockResolvedValue({ exitCode: 0 });
	onData.mockReset().mockReturnValue(() => {});
	onStderr.mockReset().mockReturnValue(() => {});
	onCommandExit.mockReset().mockReturnValue(() => {});
	Object.assign(window.maestro, {
		updates,
		app: {
			...window.maestro.app,
			canRelaunch,
			relaunch,
			quitSavePending,
			restartPrepPending,
			cancelQuitSave,
		},
		autorun: { ...window.maestro.autorun, commitRestartResume, discardRestartResume },
		process: {
			...window.maestro.process,
			getActiveProcesses,
			runCommand,
			onData,
			onStderr,
			onCommandExit,
		},
	});
	vi.mocked(window.maestro.autorun.saveRestartResume).mockReset().mockResolvedValue(1);
	vi.mocked(window.maestro.cue.getActiveRuns).mockReset().mockResolvedValue([]);
	vi.mocked(window.maestro.feedback.drafts.saveOpenForRestart)
		.mockReset()
		.mockResolvedValue({ ok: true, revisions: {} });
	vi.mocked(window.maestro.feedback.drafts.checkOpenForRestart)
		.mockReset()
		.mockResolvedValue('unchanged');
	vi.mocked(window.maestro.feedback.drafts.releaseOpenForRestart)
		.mockReset()
		.mockResolvedValue(undefined);
});

describe('isForwardUpdate', () => {
	it('is true only for a newer version', () => {
		expect(isForwardUpdate('1.2.0', '1.1.0')).toBe(true);
		expect(isForwardUpdate('1.0.0', '1.1.0')).toBe(false);
		expect(isForwardUpdate('1.1.0', '1.1.0')).toBe(false);
		expect(isForwardUpdate(undefined, '1.1.0')).toBe(false);
	});
});

describe('buildAutoUpdateRestartInput', () => {
	it('projects each running Auto Run and marks the ones this client can resume', () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({
			batchRunStates: {
				'agent-a': taskRun(4, 10),
				mirror: taskRun(4, 104, { mirrored: true }),
			},
		});
		const input = buildAutoUpdateRestartInput(NOW);
		expect(input.maxWaitHours).toBe(6);
		expect(input.interactiveWork).toBe(false);
		expect(input.runs).toEqual([
			{ sessionId: 'agent-a', resumable: true, projection: { kind: 'eta', remainingMs: 6 * HOUR } },
			{
				sessionId: 'mirror',
				resumable: false,
				projection: { kind: 'eta', remainingMs: 100 * HOUR },
			},
		]);
	});

	it('does not count an Auto Run agent as an interactive turn', () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 10) } });
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'agent-a', state: 'busy' })],
		});
		expect(buildAutoUpdateRestartInput(NOW).interactiveWork).toBe(false);

		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'agent-a', state: 'busy' }),
				createMockSession({ id: 'agent-b', state: 'busy' }),
			],
		});
		expect(buildAutoUpdateRestartInput(NOW).interactiveWork).toBe(true);
	});

	it('reads a stopping run as finishing now', () => {
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(1, 50, { isStopping: true }) } });
		expect(buildAutoUpdateRestartInput(NOW).runs[0].projection).toEqual({
			kind: 'eta',
			remainingMs: 0,
		});
	});

	it('counts a busy group chat as interactive work', () => {
		useGroupChatStore.setState({
			groupChats: [{ id: 'room-1', name: 'Room' } as never],
			activeGroupChatId: 'room-1',
			groupChatState: 'moderator-thinking',
			participantStates: new Map(),
			groupChatStates: new Map(),
			allGroupChatParticipantStates: new Map(),
		});
		expect(buildAutoUpdateRestartInput(NOW).interactiveWork).toBe(true);
	});

	it('counts a busy group chat participant as interactive work', () => {
		useGroupChatStore.setState({
			groupChats: [{ id: 'room-2', name: 'Room 2' } as never],
			activeGroupChatId: 'other',
			groupChatState: 'idle',
			participantStates: new Map(),
			groupChatStates: new Map(),
			allGroupChatParticipantStates: new Map([['room-2', new Map([['agent-a', 'working']])]]),
		});
		expect(buildAutoUpdateRestartInput(NOW).interactiveWork).toBe(true);
	});
});

describe('evaluateAutoUpdateRestart', () => {
	it('restarts and resumes a resumable run that outlasts the window', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		expect(await evaluateAutoUpdateRestart(NOW)).toEqual({
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
	});

	it('waits for a Cue run in flight when Cue is on', async () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		vi.mocked(window.maestro.cue.getActiveRuns).mockResolvedValue([{} as never]);
		expect(await evaluateAutoUpdateRestart(NOW)).toEqual({
			action: 'wait',
			reason: 'interactive-work',
			sessionIds: [],
		});
	});

	it('waits when the Cue read fails rather than guess nothing runs', async () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		vi.mocked(window.maestro.cue.getActiveRuns).mockRejectedValue(new Error('down'));
		expect((await evaluateAutoUpdateRestart(NOW)).action).toBe('wait');
	});

	it('never asks Cue when the feature is off', async () => {
		expect(await evaluateAutoUpdateRestart(NOW)).toEqual({
			action: 'restart',
			resumeSessionIds: [],
		});
		expect(window.maestro.cue.getActiveRuns).not.toHaveBeenCalled();
	});
});

describe('performAutoUpdateRestart', () => {
	it('saves the Auto Runs, then installs', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		await expect(
			performAutoUpdateRestart({ action: 'restart', resumeSessionIds: ['agent-a'] })
		).resolves.toBe(true);
		expect(window.maestro.autorun.saveRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).toHaveBeenCalledTimes(1);
	});

	it('keeps the app running when the save fails', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(window.maestro.autorun.saveRestartResume).mockRejectedValue(new Error('disk full'));
		await expect(
			performAutoUpdateRestart({ action: 'restart', resumeSessionIds: ['agent-a'] })
		).resolves.toBe(false);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('installs without a save when no run needs one', async () => {
		await performAutoUpdateRestart({ action: 'restart', resumeSessionIds: [] });
		expect(window.maestro.autorun.saveRestartResume).not.toHaveBeenCalled();
		expect(updates.install).toHaveBeenCalledTimes(1);
	});
});

describe('downloadUpdateForAutoInstall', () => {
	it('downloads the offered release', async () => {
		await downloadUpdateForAutoInstall('v99.0.0');
		expect(updates.download).toHaveBeenCalledWith('v99.0.0');
	});

	it('does not start a second download', async () => {
		updates.getStatus.mockResolvedValue({ status: 'downloading' });
		await downloadUpdateForAutoInstall('v99.0.0');
		updates.getStatus.mockResolvedValue({ status: 'downloaded', info: { version: '99.0.0' } });
		await downloadUpdateForAutoInstall('v99.0.0');
		expect(updates.download).not.toHaveBeenCalled();
	});

	it('never replaces a rollback the user downloaded', async () => {
		updates.getStatus.mockResolvedValue({ status: 'downloaded', info: { version: '0.0.1' } });
		await downloadUpdateForAutoInstall('v99.0.0');
		expect(updates.download).not.toHaveBeenCalled();
	});
});

describe('performDeferredRestart (relaunch)', () => {
	it('saves Auto Runs, flushes sessions, then calls app.relaunch', async () => {
		const order: string[] = [];
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementation(async () => {
			order.push('save-autorun');
			return 1;
		});
		registerSessionPersistenceFlush(async () => {
			order.push('flush-sessions');
		});
		relaunch.mockImplementation(async () => {
			order.push('relaunch');
			return { success: true };
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		expect(result).toEqual({ ok: true });
		expect(order).toEqual(['save-autorun', 'flush-sessions', 'relaunch']);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('stops before relaunch when saving Auto Runs fails', async () => {
		const error = new Error('disk full');
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(window.maestro.autorun.saveRestartResume).mockRejectedValue(error);

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		expect(result).toEqual({ ok: false, stage: 'save', error });
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('stops before saving or arming quitSavePending when canRelaunch refuses', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		canRelaunch.mockResolvedValue({
			success: false,
			error: 'Only available in packaged builds.',
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		expect(result).toEqual({
			ok: false,
			stage: 'relaunch',
			message: 'Only available in packaged builds.',
		});
		expect(window.maestro.autorun.saveRestartResume).not.toHaveBeenCalled();
		expect(quitSavePending).not.toHaveBeenCalled();
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('returns the refusal message when main refuses to relaunch', async () => {
		relaunch.mockResolvedValue({ success: false, error: 'Not available in dev builds.' });

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: [],
		});
		expect(result).toEqual({
			ok: false,
			stage: 'relaunch',
			message: 'Not available in dev builds.',
		});
	});

	it('aborts and clears saved Auto Runs when cancelled during Auto Run save', async () => {
		let cancelled = false;
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementation(async () => {
			cancelled = true;
			return 1;
		});

		const result = await performDeferredRestart(
			'relaunch',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ isCancelled: () => cancelled }
		);

		expect(result).toEqual({ ok: false, stage: 'cancelled' });
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(quitSavePending).not.toHaveBeenCalled();
		expect(relaunch).not.toHaveBeenCalled();
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('aborts, disarms save deadline, and clears Auto Runs when cancelled during session flush', async () => {
		let cancelled = false;
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		registerSessionPersistenceFlush(async () => {
			cancelled = true;
			return true;
		});

		const result = await performDeferredRestart(
			'relaunch',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ isCancelled: () => cancelled }
		);

		expect(result).toEqual({ ok: false, stage: 'cancelled' });
		expect(cancelQuitSave).toHaveBeenCalledTimes(1);
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('aborts relaunch and disarms save deadline when session persistence fails', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		registerSessionPersistenceFlush(async () => false);

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'flush' });
		expect(cancelQuitSave).toHaveBeenCalledTimes(1);
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('returns busy and disarms save deadline when new work starts during session flush', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		registerSessionPersistenceFlush(async () => {
			useSessionStore.setState({
				sessions: [createMockSession({ id: 'agent-b', name: 'Beta', state: 'busy' })],
			});
			return true;
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toEqual({
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
			work: true,
		});
		expect(cancelQuitSave).toHaveBeenCalledTimes(1);
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('waits for all Auto Runs when allowAutoRunResume is false (rollback)', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });

		const decision = await evaluateAutoUpdateRestart(NOW, { allowAutoRunResume: false });
		expect(decision).toEqual({
			action: 'wait',
			reason: 'auto-run-not-resumable',
			sessionIds: ['agent-a'],
		});
	});

	it('waits when a terminal child process is running (both deferred restart and auto-update)', async () => {
		getActiveProcesses.mockResolvedValue([
			{
				sessionId: 'agent-a-term',
				isTerminal: true,
				childProcesses: [{ pid: 999, command: 'npm test' }],
			},
		]);

		const decision = await evaluateAutoUpdateRestart(NOW);
		expect(decision).toEqual({
			action: 'wait',
			reason: 'interactive-work',
			sessionIds: [],
		});
	});

	it('waits when a turn starts while the Cue IPC read is delayed', async () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		let resolveCue!: (runs: unknown[]) => void;
		vi.mocked(window.maestro.cue.getActiveRuns).mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveCue = resolve;
				})
		);

		const evalPromise = evaluateAutoUpdateRestart(NOW);
		// Turn starts while Cue IPC is in flight.
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'agent-a', name: 'Alpha', state: 'busy' })],
		});
		resolveCue([]);

		expect(await evalPromise).toEqual({
			action: 'wait',
			reason: 'interactive-work',
			sessionIds: [],
		});
	});

	it('drops finished runs from commitRestartResume when a run finishes during flush', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		registerSessionPersistenceFlush(async () => {
			// Run finishes during session flush.
			useBatchStore.setState({ batchRunStates: {} });
			return true;
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toEqual({ ok: true });
		expect(commitRestartResume).toHaveBeenCalledWith(expect.any(String), []);
	});

	it('rejects a replacement run on the same agent instead of matching an old checkpoint', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		registerSessionPersistenceFlush(async () => {
			// A brand-new run starts on the same agent with a new runId.
			trackAutoRunLaunch('agent-a', docConfig, '/f');
			return true;
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(commitRestartResume).not.toHaveBeenCalled();
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('reports stage checkpoint when discarding a canceled attempt fails', async () => {
		let cancelled = false;
		const discardErr = new Error('EACCES');
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementation(async () => {
			cancelled = true;
			return 1;
		});
		discardRestartResume.mockRejectedValue(discardErr);

		const result = await performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ isCancelled: () => cancelled }
		);

		expect(result).toEqual({ ok: false, stage: 'checkpoint', error: discardErr });
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('rechecks before installing on the update branch and returns busy if new work started', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementation(async () => {
			useSessionStore.setState({
				sessions: [createMockSession({ id: 'agent-b', name: 'Beta', state: 'busy' })],
			});
			return 1;
		});

		const result = await performDeferredRestart('update', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('saves sessions before installing an update, without arming the quit deadline', async () => {
		const order: string[] = [];
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementation(async () => {
			order.push('save-autorun');
			return 1;
		});
		registerSessionPersistenceFlush(async () => {
			order.push('flush-sessions');
		});
		updates.install.mockImplementation(async () => {
			order.push('install');
			return { accepted: true };
		});

		const result = await performDeferredRestart('update', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toEqual({ ok: true });
		expect(order).toEqual(['save-autorun', 'flush-sessions', 'install']);
		// main quits through its install path, so no quit-save timer is armed
		expect(quitSavePending).not.toHaveBeenCalled();
	});

	it('installs nothing and discards the checkpoints when the session save fails before an update', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		registerSessionPersistenceFlush(async () => false);

		const result = await performDeferredRestart('update', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'flush' });
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('discards attempt checkpoints and reports install failure when updates.install refuses', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		updates.install.mockResolvedValue({ accepted: false, error: 'no_new_privs blocked sudo' });

		const result = await performDeferredRestart('update', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toEqual({
			ok: false,
			stage: 'install',
			message: 'no_new_privs blocked sudo',
		});
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
	});

	it('says so when a refused install also fails to clear the committed checkpoints', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		updates.install.mockResolvedValue({ accepted: false, error: 'no_new_privs blocked sudo' });
		discardRestartResume.mockRejectedValueOnce(new Error('disk full'));

		const result = await performDeferredRestart('update', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'install' });
		expect(result.ok === false && result.stage === 'install' && result.message).toMatch(
			/^no_new_privs blocked sudo The saved Auto Run progress could not be cleared either: .*disk full/
		);
	});

	it('serializes overlapping performDeferredRestart calls and releases the guard after success, failure, and throw', async () => {
		let resolveFlush!: (ok: boolean) => void;
		registerSessionPersistenceFlush(
			() =>
				new Promise<boolean>((resolve) => {
					resolveFlush = resolve;
				})
		);
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });

		const first = performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		await vi.waitFor(() => expect(resolveFlush).toBeDefined(), { interval: 5 });

		// Overlapping second call gets busy immediately and does not overwrite the first checkpoint.
		const second = await performDeferredRestart('update', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		expect(second).toMatchObject({ ok: false, stage: 'busy' });
		expect(window.maestro.autorun.saveRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).not.toHaveBeenCalled();

		// First attempt finishes and releases the guard.
		resolveFlush(true);
		expect(await first).toEqual({ ok: true });
		expect(commitRestartResume).toHaveBeenCalledTimes(1);

		// Guard is released after a failure.
		useBatchStore.setState({ batchRunStates: {} });
		relaunch.mockResolvedValueOnce({ success: false, error: 'refused' });
		registerSessionPersistenceFlush(async () => true);
		expect(
			await performDeferredRestart('relaunch', { action: 'restart', resumeSessionIds: [] })
		).toMatchObject({ ok: false, stage: 'relaunch' });

		// Guard is released after a thrown error.
		canRelaunch.mockRejectedValueOnce(new Error('ipc crashed'));
		await expect(
			performDeferredRestart('relaunch', { action: 'restart', resumeSessionIds: [] })
		).rejects.toThrow('ipc crashed');

		// Next call acquires the guard cleanly.
		relaunch.mockResolvedValueOnce({ success: true });
		expect(
			await performDeferredRestart('relaunch', { action: 'restart', resumeSessionIds: [] })
		).toEqual({ ok: true });
	});

	it('discards the attempt and returns busy when a run finishes during commitRestartResume', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		commitRestartResume.mockImplementationOnce(async () => {
			// Run completes while commitRestartResume is in flight.
			useBatchStore.setState({ batchRunStates: {} });
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('discards the attempt and returns busy when a terminal command starts during commitRestartResume', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		commitRestartResume.mockImplementationOnce(async () => {
			getActiveProcesses.mockResolvedValue([
				{
					sessionId: 'agent-a-term',
					isTerminal: true,
					childProcesses: [{ pid: 4242, command: 'npm run build' }],
				},
			]);
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('discards the attempt and returns busy when a Cue run starts during commitRestartResume', async () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		commitRestartResume.mockImplementationOnce(async () => {
			vi.mocked(window.maestro.cue.getActiveRuns).mockResolvedValue([{ runId: 'cue-1' }] as never);
		});

		const result = await performDeferredRestart('update', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('calls restartPrepPending after session flush succeeds so post-flush checks cannot force-quit', async () => {
		const callOrder: string[] = [];
		registerSessionPersistenceFlush(async () => {
			callOrder.push('flush');
			return true;
		});
		restartPrepPending.mockImplementation(() => {
			callOrder.push('restartPrepPending');
		});
		getActiveProcesses.mockImplementation(async () => {
			callOrder.push('getActiveProcesses');
			return [];
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: [],
		});

		expect(result).toEqual({ ok: true });
		expect(callOrder.indexOf('flush')).toBeGreaterThanOrEqual(0);
		expect(callOrder.indexOf('restartPrepPending')).toBeGreaterThan(callOrder.indexOf('flush'));
		expect(callOrder.indexOf('getActiveProcesses')).toBeGreaterThan(
			callOrder.indexOf('restartPrepPending')
		);
	});

	it('re-checks terminal activity before commit even when no Auto Runs were saved', async () => {
		// First scan (during reEvaluate) reports idle; second scan (pre-commit) sees a running build.
		getActiveProcesses.mockResolvedValueOnce([]).mockResolvedValueOnce([
			{
				sessionId: 'agent-a-term',
				isTerminal: true,
				childProcesses: [{ pid: 9001, command: 'sleep 300' }],
			},
		]);

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: [],
		});

		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(relaunch).not.toHaveBeenCalled();
		expect(cancelQuitSave).toHaveBeenCalledTimes(1);
	});

	it('discards the attempt and returns busy when a saved Auto Run advances its cursor before commit', async () => {
		const twoDocConfig: BatchRunConfig = {
			documents: [
				{ id: 'd1', filename: 'tasks-1', resetOnCompletion: false, isDuplicate: false },
				{ id: 'd2', filename: 'tasks-2', resetOnCompletion: false, isDuplicate: false },
			],
			prompt: 'Do the next task',
			loopEnabled: false,
		};
		trackAutoRunLaunch('agent-a', twoDocConfig, '/f');
		useBatchStore.setState({
			batchRunStates: { 'agent-a': taskRun(4, 100, { currentDocumentIndex: 0 }) },
		});
		commitRestartResume.mockImplementationOnce(async () => {
			// Run advances to document 1 while commitRestartResume is in flight.
			useBatchStore.setState({
				batchRunStates: { 'agent-a': taskRun(5, 100, { currentDocumentIndex: 1 }) },
			});
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('treats main-process Cue busy refusal from updates.install and app.relaunch as stage busy', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		updates.install.mockResolvedValueOnce({
			accepted: false,
			busy: true,
			error: 'A Maestro Cue run is currently active.',
		});

		const updateRes = await performDeferredRestart('update', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		expect(updateRes).toMatchObject({ ok: false, stage: 'busy' });
		expect(updates.install).toHaveBeenCalledWith(
			expect.objectContaining({ requireCueIdle: true, attemptId: expect.any(String) })
		);
		expect(discardRestartResume).toHaveBeenCalledTimes(1);

		relaunch.mockResolvedValueOnce({
			success: false,
			busy: true,
			error: 'A Maestro Cue run is currently active.',
		});
		const relaunchRes = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		expect(relaunchRes).toMatchObject({ ok: false, stage: 'busy' });
		expect(discardRestartResume).toHaveBeenCalledTimes(2);
	});

	it('holds restart while a command-card shell run is active and clears when it settles', async () => {
		const { runShellCommand } = await import('../../../renderer/services/shellCommand');
		let resolveCmd!: (value: { exitCode: number }) => void;
		runCommand.mockImplementationOnce(
			() =>
				new Promise<{ exitCode: number }>((resolve) => {
					resolveCmd = resolve;
				})
		);
		const session = useSessionStore.getState().sessions[0];
		const cmdPromise = runShellCommand({
			session,
			tabId: session.aiTabs[0]?.id ?? 'tab-1',
			command: 'sleep 300',
		});

		expect(buildAutoUpdateRestartInput(NOW).interactiveWork).toBe(true);
		expect(await evaluateAutoUpdateRestart(NOW)).toEqual({
			action: 'wait',
			reason: 'interactive-work',
			sessionIds: [],
		});

		resolveCmd({ exitCode: 0 });
		await cmdPromise;
		expect(buildAutoUpdateRestartInput(NOW).interactiveWork).toBe(false);
	});

	it('saves an active Feedback draft before restart and aborts with stage draft when saving fails', async () => {
		const saveActiveDraftForRestart = vi.fn().mockResolvedValue(true);
		useFeedbackDraftStore.setState({
			activeDraft: { id: '', summary: 'unsaved' } as never,
			saveActiveDraftForRestart,
			saveError: null,
		});

		const okRes = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: [],
		});
		expect(okRes).toEqual({ ok: true });
		expect(saveActiveDraftForRestart).toHaveBeenCalledTimes(1);

		const failSave = vi.fn().mockImplementation(async () => {
			useFeedbackDraftStore.setState({
				saveError: 'Could not save your draft. Your changes are still here; try again.',
			});
			return false;
		});
		useFeedbackDraftStore.setState({
			activeDraft: { id: '', summary: 'unsaved' } as never,
			saveActiveDraftForRestart: failSave,
			saveError: null,
		});
		relaunch.mockClear();

		const failRes = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: [],
		});
		expect(failRes).toEqual({
			ok: false,
			stage: 'draft',
			message: 'Could not save your draft. Your changes are still here; try again.',
		});
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('returns busy and discards checkpoints when Feedback draft is edited during preparation', async () => {
		const saveActiveDraftForRestart = vi.fn().mockResolvedValue(true);
		useFeedbackDraftStore.setState({
			activeDraft: { id: 'draft-1', summary: 'v1' } as never,
			draftRevision: 1,
			saveActiveDraftForRestart,
			saveError: null,
		});
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });

		registerSessionPersistenceFlush(async () => {
			// User edits the Feedback draft while session flush is in flight.
			useFeedbackDraftStore.getState().setActiveDraft({ id: 'draft-1', summary: 'v2' } as never);
			return true;
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('has the other windows save their Feedback drafts first, and checks them before the Cue check that stays last', async () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		const order: string[] = [];
		const { drafts } = window.maestro.feedback;
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(drafts.saveOpenForRestart).mockImplementation(async () => {
			order.push('save-other-drafts');
			return { ok: true, revisions: { 'window-2': 7 } };
		});
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementation(async () => {
			order.push('save-autorun');
			return 1;
		});
		registerSessionPersistenceFlush(async () => {
			order.push('flush-sessions');
		});
		vi.mocked(drafts.checkOpenForRestart).mockImplementation(async () => {
			order.push('check-other-drafts');
			return 'unchanged';
		});
		vi.mocked(window.maestro.cue.getActiveRuns).mockImplementation(async () => {
			order.push('cue-check');
			return [];
		});
		relaunch.mockImplementation(async () => {
			order.push('relaunch');
			return { success: true };
		});

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toEqual({ ok: true });
		// The Cue check may also run while the restart prepares; the one that
		// counts is the last await before the commit, after the draft check.
		expect(order.filter((step) => step !== 'cue-check')).toEqual([
			'save-other-drafts',
			'save-autorun',
			'flush-sessions',
			'check-other-drafts',
			'relaunch',
		]);
		expect(order.slice(-3)).toEqual(['check-other-drafts', 'cue-check', 'relaunch']);
		// No draft is open here, so there is no own draft to confirm stored.
		expect(drafts.checkOpenForRestart).toHaveBeenCalledWith({ 'window-2': 7 }, null);
		// A restart that commits leaves the pause in place: the windows close.
		expect(drafts.releaseOpenForRestart).not.toHaveBeenCalled();
	});

	it('returns to waiting when another window cannot save its Feedback draft, and stops a forced restart', async () => {
		const { drafts } = window.maestro.feedback;
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(drafts.saveOpenForRestart).mockResolvedValue({ ok: false, reason: 'save-failed' });
		const message =
			'Could not save the Feedback draft open in another Maestro window. Save it there, then try again.';

		const waiting = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		expect(waiting).toEqual({
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
			reason: message,
		});

		const forced = await performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ force: true }
		);
		expect(forced).toEqual({ ok: false, stage: 'draft', message });

		// Held before anything was saved or armed, so nothing needs undoing.
		expect(window.maestro.autorun.saveRestartResume).not.toHaveBeenCalled();
		expect(quitSavePending).not.toHaveBeenCalled();
		expect(relaunch).not.toHaveBeenCalled();
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('returns to waiting when the other windows do not answer, or cannot be asked', async () => {
		const { drafts } = window.maestro.feedback;
		const waitWith = (reason: string) => ({
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
			reason,
		});
		const noAnswer = 'Another Maestro window did not respond about its Feedback draft. Try again.';

		vi.mocked(drafts.saveOpenForRestart).mockResolvedValueOnce({ ok: false, reason: 'no-answer' });
		expect(
			await performDeferredRestart('relaunch', { action: 'restart', resumeSessionIds: [] })
		).toEqual(waitWith(noAnswer));

		vi.mocked(drafts.saveOpenForRestart).mockRejectedValueOnce(
			new Error("No handler registered for 'feedback:drafts:saveOpenForRestart'")
		);
		expect(
			await performDeferredRestart('relaunch', { action: 'restart', resumeSessionIds: [] })
		).toEqual(waitWith(noAnswer));

		expect(relaunch).not.toHaveBeenCalled();
	});

	it('returns to waiting and discards checkpoints when another window edits its draft during preparation', async () => {
		const { drafts } = window.maestro.feedback;
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(drafts.saveOpenForRestart).mockResolvedValue({
			ok: true,
			revisions: { 'window-2': 7 },
		});
		vi.mocked(drafts.checkOpenForRestart).mockResolvedValue('changed');

		const waiting = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		expect(waiting).toEqual({
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
		});
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(cancelQuitSave).toHaveBeenCalled();
		expect(relaunch).not.toHaveBeenCalled();

		const forced = await performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ force: true }
		);
		expect(forced).toEqual({
			ok: false,
			stage: 'draft',
			message: 'Your Feedback draft changed while preparing to restart. Try again.',
		});
		expect(discardRestartResume).toHaveBeenCalledTimes(2);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('holds the restart when another window does not confirm its draft right before commit', async () => {
		const { drafts } = window.maestro.feedback;
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		const noAnswer = 'Another Maestro window did not respond about its Feedback draft. Try again.';

		vi.mocked(drafts.checkOpenForRestart).mockResolvedValueOnce('no-answer');
		expect(
			await performDeferredRestart('relaunch', {
				action: 'restart',
				resumeSessionIds: ['agent-a'],
			})
		).toEqual({
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
			reason: noAnswer,
		});

		vi.mocked(drafts.checkOpenForRestart).mockRejectedValueOnce(new Error('ipc gone'));
		expect(
			await performDeferredRestart(
				'update',
				{ action: 'restart', resumeSessionIds: ['agent-a'] },
				{ force: true }
			)
		).toEqual({ ok: false, stage: 'draft', message: noAnswer });

		expect(discardRestartResume).toHaveBeenCalledTimes(2);
		expect(relaunch).not.toHaveBeenCalled();
		expect(updates.install).not.toHaveBeenCalled();
	});

	it("lifts the other windows' pause on every way out after the check but the commit", async () => {
		const { drafts } = window.maestro.feedback;
		const run = (mode: 'relaunch' | 'update' = 'relaunch') =>
			performDeferredRestart(mode, { action: 'restart', resumeSessionIds: [] });

		// The check found a changed draft.
		vi.mocked(drafts.checkOpenForRestart).mockResolvedValueOnce('changed');
		expect(await run()).toMatchObject({ ok: false, stage: 'busy' });
		expect(drafts.releaseOpenForRestart).toHaveBeenCalledTimes(1);

		// Cue work started after the check (the Cue check also runs earlier, so
		// the run appears only once the draft check has answered).
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		vi.mocked(drafts.checkOpenForRestart).mockImplementationOnce(async () => {
			vi.mocked(window.maestro.cue.getActiveRuns).mockResolvedValueOnce([{} as never]);
			return 'unchanged';
		});
		expect(await run()).toMatchObject({ ok: false, stage: 'busy', work: true });
		expect(drafts.releaseOpenForRestart).toHaveBeenCalledTimes(2);

		// Main refused the install at the commit.
		updates.install.mockResolvedValueOnce({ accepted: false, error: 'refused' });
		expect(await run('update')).toMatchObject({ ok: false, stage: 'install' });
		expect(drafts.releaseOpenForRestart).toHaveBeenCalledTimes(3);

		// The relaunch threw.
		relaunch.mockRejectedValueOnce(new Error('ipc gone'));
		await expect(run()).rejects.toThrow('ipc gone');
		expect(drafts.releaseOpenForRestart).toHaveBeenCalledTimes(4);

		// Held before the check: nothing was paused, so nothing to lift.
		vi.mocked(drafts.saveOpenForRestart).mockResolvedValueOnce({
			ok: false,
			reason: 'save-failed',
		});
		expect(await run()).toMatchObject({ ok: false, stage: 'busy' });
		expect(drafts.releaseOpenForRestart).toHaveBeenCalledTimes(4);
	});

	it('holds instead of committing when the other windows may no longer be paused', async () => {
		// The pauses run out on their own; past the margin before that, the
		// restart cannot count on them and must not commit. Timed on the
		// monotonic clock their timers run on: the wall clock is set back here
		// while the stall passes, and must not hide it.
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		// Whole numbers, so the deadline sum is exact at the margin's edge.
		let elapsed = 1_000_000;
		let wall = 1_800_000_000_000;
		const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
		const clock = vi.spyOn(Date, 'now').mockImplementation(() => wall);
		try {
			vi.mocked(window.maestro.feedback.drafts.checkOpenForRestart).mockImplementation(async () => {
				// The Cue check that follows the draft check stalls past the margin.
				vi.mocked(window.maestro.cue.getActiveRuns).mockImplementationOnce(async () => {
					elapsed += FEEDBACK_RESTART_DRAFT_PAUSE_MS - 5_000;
					wall -= 10_000;
					return [];
				});
				return 'unchanged';
			});

			const result = await performDeferredRestart('relaunch', {
				action: 'restart',
				resumeSessionIds: [],
			});

			expect(result).toEqual({
				ok: false,
				stage: 'busy',
				decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
				reason:
					'The restart took too long to get ready, so the other windows are no longer held. Try again.',
			});
			expect(relaunch).not.toHaveBeenCalled();
			expect(cancelQuitSave).toHaveBeenCalled();
			expect(window.maestro.feedback.drafts.releaseOpenForRestart).toHaveBeenCalledTimes(1);
		} finally {
			monotonic.mockRestore();
			clock.mockRestore();
		}
	});

	it('commits when the stall stays inside the margin, whatever the wall clock does', async () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		let elapsed = 1_000_000;
		let wall = 1_800_000_000_000;
		const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
		const clock = vi.spyOn(Date, 'now').mockImplementation(() => wall);
		try {
			vi.mocked(window.maestro.feedback.drafts.checkOpenForRestart).mockImplementation(async () => {
				vi.mocked(window.maestro.cue.getActiveRuns).mockImplementationOnce(async () => {
					elapsed += FEEDBACK_RESTART_DRAFT_PAUSE_MS - 5_001;
					wall += 60 * 60_000;
					return [];
				});
				return 'unchanged';
			});

			expect(
				await performDeferredRestart('relaunch', { action: 'restart', resumeSessionIds: [] })
			).toEqual({ ok: true });
			expect(relaunch).toHaveBeenCalledTimes(1);
		} finally {
			monotonic.mockRestore();
			clock.mockRestore();
		}
	});

	it('holds while another window has a reply or image on its way into its draft', async () => {
		const { drafts } = window.maestro.feedback;
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		const busy =
			'The Feedback draft in another Maestro window is still receiving a reply or an image. Try again once it finishes.';

		vi.mocked(drafts.checkOpenForRestart).mockResolvedValueOnce('busy');
		expect(
			await performDeferredRestart('relaunch', { action: 'restart', resumeSessionIds: ['agent-a'] })
		).toEqual({
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
			reason: busy,
		});

		vi.mocked(drafts.checkOpenForRestart).mockResolvedValueOnce('busy');
		expect(
			await performDeferredRestart(
				'update',
				{ action: 'restart', resumeSessionIds: ['agent-a'] },
				{ force: true }
			)
		).toEqual({ ok: false, stage: 'draft', message: busy });

		expect(discardRestartResume).toHaveBeenCalledTimes(2);
		expect(drafts.releaseOpenForRestart).toHaveBeenCalledTimes(2);
		expect(relaunch).not.toHaveBeenCalled();
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('holds when a Feedback draft an editor holds is no longer stored', async () => {
		const { drafts } = window.maestro.feedback;
		const missing =
			'A Feedback draft open in Maestro was no longer saved. Try again to save it before restarting.';
		// This window holds a stored draft, so the check confirms it too.
		useFeedbackDraftStore.getState().markResumed({ id: 'own-draft', updatedAt: 50 } as never);
		useFeedbackDraftStore.getState().setActiveDraft({ id: 'own-draft', summary: 'held' } as never);
		vi.mocked(drafts.checkOpenForRestart).mockResolvedValue('missing');

		expect(
			await performDeferredRestart('relaunch', { action: 'restart', resumeSessionIds: [] })
		).toEqual({
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
			reason: missing,
		});
		expect(drafts.checkOpenForRestart).toHaveBeenCalledWith(expect.any(Object), 'own-draft');

		expect(
			await performDeferredRestart(
				'relaunch',
				{ action: 'restart', resumeSessionIds: [] },
				{ force: true }
			)
		).toEqual({ ok: false, stage: 'draft', message: missing });
		expect(drafts.releaseOpenForRestart).toHaveBeenCalledTimes(2);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it("waits for a reply or image on its way into this window's draft before asking anyone", async () => {
		const { drafts } = window.maestro.feedback;
		const busy =
			'Your Feedback draft is still receiving a reply or an image. Try again once it finishes.';
		useFeedbackDraftStore.getState().setDraftWorkPending(true);

		expect(
			await performDeferredRestart('relaunch', { action: 'restart', resumeSessionIds: [] })
		).toEqual({
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
			reason: busy,
		});
		expect(
			await performDeferredRestart(
				'relaunch',
				{ action: 'restart', resumeSessionIds: [] },
				{ force: true }
			)
		).toEqual({ ok: false, stage: 'draft', message: busy });

		// Held before anything was saved or paused.
		expect(drafts.saveOpenForRestart).not.toHaveBeenCalled();
		expect(drafts.checkOpenForRestart).not.toHaveBeenCalled();
		expect(drafts.releaseOpenForRestart).not.toHaveBeenCalled();
		expect(relaunch).not.toHaveBeenCalled();
	});

	it("holds when this window's draft starts receiving a reply or image during preparation", async () => {
		const { drafts } = window.maestro.feedback;
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		vi.mocked(drafts.checkOpenForRestart).mockImplementation(async () => {
			// A reply starts while the other windows are being checked.
			useFeedbackDraftStore.getState().setDraftWorkPending(true);
			return 'unchanged';
		});

		expect(
			await performDeferredRestart(
				'relaunch',
				{ action: 'restart', resumeSessionIds: ['agent-a'] },
				{ force: true }
			)
		).toEqual({
			ok: false,
			stage: 'draft',
			message:
				'Your Feedback draft is still receiving a reply or an image. Try again once it finishes.',
		});
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(cancelQuitSave).toHaveBeenCalled();
		expect(drafts.releaseOpenForRestart).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('returns busy and discards attempt when commitRestartResume does not promote every saved run', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		commitRestartResume.mockResolvedValueOnce([]);

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('discards attempt checkpoints when commitRestartResume rejects', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 100) } });
		commitRestartResume.mockRejectedValueOnce(new Error('disk full'));

		const result = await performDeferredRestart('relaunch', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});

		expect(result).toMatchObject({ ok: false, stage: 'checkpoint' });
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(relaunch).not.toHaveBeenCalled();
	});

	it('passes expectedVersion to updates.install for deferred update restarts', async () => {
		const result = await performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: [] },
			{ expectedVersion: '1.2.0' }
		);

		expect(result).toEqual({ ok: true });
		expect(updates.install).toHaveBeenCalledWith(
			expect.objectContaining({
				requireCueIdle: true,
				expectedVersion: '1.2.0',
				attemptId: expect.any(String),
			})
		);
	});

	it('discards checkpoints and aborts a forced restart if a resumable Auto Run finishes during save', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 10) } });
		let resolveSave!: (count: number) => void;
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementationOnce(
			() =>
				new Promise<number>((resolve) => {
					resolveSave = resolve;
				})
		);

		const restartPromise = performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ force: true, allowAutoRunResume: true }
		);
		await vi.waitFor(() => expect(resolveSave).toBeDefined(), { interval: 5 });

		// Run finishes while save is in flight.
		useBatchStore.setState({ batchRunStates: {} });
		resolveSave(1);

		const result = await restartPromise;
		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(commitRestartResume).not.toHaveBeenCalled();
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('discards checkpoints and aborts a forced restart if a resumable Auto Run advances to another task during save', async () => {
		const twoDocConfig: BatchRunConfig = {
			documents: [
				{ id: 'd1', filename: 'tasks-1', resetOnCompletion: false, isDuplicate: false },
				{ id: 'd2', filename: 'tasks-2', resetOnCompletion: false, isDuplicate: false },
			],
			prompt: 'Do the next task',
			loopEnabled: false,
		};
		trackAutoRunLaunch('agent-a', twoDocConfig, '/f');
		useBatchStore.setState({
			batchRunStates: { 'agent-a': taskRun(4, 10, { currentDocumentIndex: 0 }) },
		});
		let resolveSave!: (count: number) => void;
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementationOnce(
			() =>
				new Promise<number>((resolve) => {
					resolveSave = resolve;
				})
		);

		const restartPromise = performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ force: true, allowAutoRunResume: true }
		);
		await vi.waitFor(() => expect(resolveSave).toBeDefined(), { interval: 5 });

		// Run advances to documentIndex 1 while save is in flight.
		useBatchStore.setState({
			batchRunStates: {
				'agent-a': taskRun(5, 10, { currentDocumentIndex: 1 }),
			},
		});
		resolveSave(1);

		const result = await restartPromise;
		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(commitRestartResume).not.toHaveBeenCalled();
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('discards checkpoints and aborts a forced restart if a resumable Auto Run is replaced on the same session during save', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 10) } });
		let resolveSave!: (count: number) => void;
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementationOnce(
			() =>
				new Promise<number>((resolve) => {
					resolveSave = resolve;
				})
		);

		const restartPromise = performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ force: true, allowAutoRunResume: true }
		);
		await vi.waitFor(() => expect(resolveSave).toBeDefined(), { interval: 5 });

		// Auto Run A finishes and Auto Run B starts on the same session ('agent-a').
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 10) } });
		resolveSave(1);

		const result = await restartPromise;
		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(commitRestartResume).not.toHaveBeenCalled();
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('discards checkpoints and aborts a forced restart if another Auto Run starts during save', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 10) } });
		let resolveSave!: (count: number) => void;
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementationOnce(
			() =>
				new Promise<number>((resolve) => {
					resolveSave = resolve;
				})
		);

		const restartPromise = performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ force: true, allowAutoRunResume: true }
		);
		await vi.waitFor(() => expect(resolveSave).toBeDefined(), { interval: 5 });

		// Auto Run B starts on another agent while A's checkpoint is being saved.
		trackAutoRunLaunch('agent-b', docConfig, '/f');
		useBatchStore.setState({
			batchRunStates: { 'agent-a': taskRun(4, 10), 'agent-b': taskRun(0, 10) },
		});
		resolveSave(1);

		const result = await restartPromise;
		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(commitRestartResume).not.toHaveBeenCalled();
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('discards checkpoints and aborts a forced restart if another Auto Run starts during commit', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 10) } });
		commitRestartResume.mockImplementationOnce(async () => {
			// Auto Run B starts on another agent while the checkpoints are committed.
			trackAutoRunLaunch('agent-b', docConfig, '/f');
			useBatchStore.setState({
				batchRunStates: { 'agent-a': taskRun(4, 10), 'agent-b': taskRun(0, 10) },
			});
			return undefined;
		});

		const result = await performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ force: true, allowAutoRunResume: true }
		);

		expect(result).toMatchObject({ ok: false, stage: 'busy' });
		expect(commitRestartResume).toHaveBeenCalledTimes(1);
		expect(discardRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('lets a forced restart interrupt an Auto Run that was already running and cannot resume', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		// agent-c's run was running before the click and is not tracked, so it cannot resume.
		useBatchStore.setState({
			batchRunStates: { 'agent-a': taskRun(4, 10), 'agent-c': taskRun(1, 10) },
		});

		const result = await performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ force: true, allowAutoRunResume: true, expectedVersion: '1.2.0' }
		);

		expect(result).toEqual({ ok: true });
		expect(updates.install).toHaveBeenCalledWith(
			expect.objectContaining({ requireCueIdle: false, expectedVersion: '1.2.0' })
		);
	});

	it('allows a forced restart to proceed when an unrelated agent is busy', async () => {
		trackAutoRunLaunch('agent-a', docConfig, '/f');
		useBatchStore.setState({ batchRunStates: { 'agent-a': taskRun(4, 10) } });
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'agent-busy', state: 'busy' })],
		});

		const result = await performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: ['agent-a'] },
			{ force: true, allowAutoRunResume: true, expectedVersion: '1.2.0' }
		);

		expect(result).toEqual({ ok: true });
		expect(commitRestartResume).toHaveBeenCalledTimes(1);
		expect(updates.install).toHaveBeenCalledWith(
			expect.objectContaining({
				requireCueIdle: false,
				expectedVersion: '1.2.0',
				attemptId: expect.any(String),
			})
		);
	});
});

describe('installFeedbackDraftRestartResponder', () => {
	/** Install the responder and return the request handler it registered. */
	function installAndCapture() {
		const { drafts } = window.maestro.feedback;
		let handler: ((request: 'save' | 'check', responseChannel: string) => Promise<void>) | null =
			null;
		const unsubscribe = vi.fn();
		vi.mocked(drafts.onRestartRequest).mockImplementationOnce((callback) => {
			handler = callback;
			return unsubscribe;
		});
		expect(installFeedbackDraftRestartResponder()).toBe(unsubscribe);
		return handler!;
	}

	beforeEach(() => {
		vi.mocked(window.maestro.feedback.drafts.sendRestartResponse).mockReset();
	});

	it("saves this window's draft when asked and reports the revision it saved at", async () => {
		const saveActiveDraftForRestart = vi.fn().mockResolvedValue(true);
		useFeedbackDraftStore.setState({
			activeDraft: { id: '', summary: 'unsaved' } as never,
			draftRevision: 5,
			saveActiveDraftForRestart,
			saveError: null,
		});

		await installAndCapture()('save', 'response-1');

		expect(saveActiveDraftForRestart).toHaveBeenCalledTimes(1);
		expect(window.maestro.feedback.drafts.sendRestartResponse).toHaveBeenCalledWith('response-1', {
			ok: true,
			revision: 5,
			hasDraft: true,
		});
	});

	it('reports a failed save with the reason', async () => {
		useFeedbackDraftStore.setState({
			activeDraft: { id: '', summary: 'unsaved' } as never,
			saveActiveDraftForRestart: vi.fn().mockImplementation(async () => {
				useFeedbackDraftStore.setState({ saveError: 'disk full' });
				return false;
			}),
			saveError: null,
		});

		await installAndCapture()('save', 'response-2');

		expect(window.maestro.feedback.drafts.sendRestartResponse).toHaveBeenCalledWith('response-2', {
			ok: false,
			error: 'disk full',
		});
	});

	it('pauses the Feedback editor when it answers a check, and lifts the pause on release', async () => {
		useFeedbackDraftStore.setState({
			activeDraft: { id: 'd1', summary: 'kept' } as never,
			persistedDraft: { id: 'd1', updatedAt: 50 } as never,
			draftRevision: 4,
			restartPaused: false,
			draftWorkPending: false,
		});
		const respond = installAndCapture();

		await respond('check', 'response-4');
		expect(useFeedbackDraftStore.getState().restartPaused).toBe(true);
		expect(window.maestro.feedback.drafts.sendRestartResponse).toHaveBeenCalledWith('response-4', {
			ok: true,
			revision: 4,
			hasDraft: true,
			draftId: 'd1',
			busy: false,
		});

		await respond('release', 'response-5');
		expect(useFeedbackDraftStore.getState().restartPaused).toBe(false);
		expect(window.maestro.feedback.drafts.sendRestartResponse).toHaveBeenCalledWith('response-5', {
			ok: true,
			revision: 4,
			hasDraft: true,
			draftId: 'd1',
			busy: false,
		});
	});

	it('reports a reply or image still on its way into the draft', async () => {
		useFeedbackDraftStore.setState({
			activeDraft: { id: '', summary: 'new' } as never,
			persistedDraft: null,
			draftRevision: 2,
			draftWorkPending: true,
		});

		await installAndCapture()('check', 'response-6');

		expect(window.maestro.feedback.drafts.sendRestartResponse).toHaveBeenCalledWith('response-6', {
			ok: true,
			revision: 2,
			hasDraft: true,
			draftId: null,
			busy: true,
		});
	});

	it('reports the current revision for a check without saving', async () => {
		const saveActiveDraftForRestart = vi.fn();
		useFeedbackDraftStore.setState({
			activeDraft: null,
			draftRevision: 9,
			saveActiveDraftForRestart,
		});

		await installAndCapture()('check', 'response-3');

		expect(saveActiveDraftForRestart).not.toHaveBeenCalled();
		expect(window.maestro.feedback.drafts.sendRestartResponse).toHaveBeenCalledWith('response-3', {
			ok: true,
			revision: 9,
			hasDraft: false,
			draftId: null,
			busy: false,
		});
	});
});
