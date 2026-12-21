import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';
import { UpdateCheckModal } from '../../../renderer/components/UpdateCheckModal';
import { createMockTheme } from '../../helpers/mockTheme';
import { createMockSession } from '../../helpers/mockSession';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useFeedbackDraftStore } from '../../../renderer/stores/feedbackDraftStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useRestartPendingStore } from '../../../renderer/stores/restartPendingStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { DEFAULT_BATCH_STATE } from '../../../renderer/hooks/batch/batchReducer';
import {
	resetAutoRunRestartTrackingForTests,
	trackAutoRunLaunch,
} from '../../../renderer/services/autoRunRestartResume';
import {
	performDeferredRestart,
	runExclusiveRestartAttempt,
} from '../../../renderer/services/autoUpdate';

if (!(window.maestro as any).updates) {
	(window.maestro as any).updates = {
		check: vi.fn(),
		download: vi.fn(),
		listRollbackTargets: vi.fn(),
		rollback: vi.fn(),
		install: vi.fn(),
		getStatus: vi.fn(),
		onStatus: vi.fn(() => vi.fn()),
	};
}
(globalThis as any).__APP_VERSION__ = '1.0.0';

vi.mock('react-markdown', () => ({
	default: ({ children }: { children: string }) => (
		<div data-testid="react-markdown">{children}</div>
	),
}));

let mockIsLifecycleOwner = true;
vi.mock('../../../renderer/contexts/WindowContext', () => ({
	useIsLifecycleOwner: () => mockIsLifecycleOwner,
}));

let mockHasActiveShellCommands = false;
const mockShellCommandListeners = new Set<() => void>();
function setMockHasActiveShellCommands(active: boolean): void {
	mockHasActiveShellCommands = active;
	for (const listener of [...mockShellCommandListeners]) listener();
}
vi.mock('../../../renderer/services/shellCommand', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/shellCommand')>()),
	hasActiveShellCommands: () => mockHasActiveShellCommands,
	subscribeActiveShellCommands: (listener: () => void) => {
		mockShellCommandListeners.add(listener);
		return () => {
			mockShellCommandListeners.delete(listener);
		};
	},
}));

vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn(() => 'layer-123'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

const updateAvailableResult = {
	currentVersion: '1.0.0',
	latestVersion: '1.1.0',
	updateAvailable: true,
	assetsReady: true,
	versionsBehind: 1,
	releases: [
		{
			tag_name: 'v1.1.0',
			name: 'Version 1.1.0',
			body: 'Release notes',
			html_url: 'https://github.com/RunMaestro/Maestro/releases/tag/v1.1.0',
			published_at: '2024-01-15T12:00:00Z',
		},
	],
	releasesUrl: 'https://github.com/RunMaestro/Maestro/releases',
};

describe('UpdateCheckModal Auto Run save-before-restart safety', () => {
	const initialEncoreFeatures = useSettingsStore.getState().encoreFeatures;

	// A Cue run is work the dialog cannot see before a restart tries: only the
	// restart's own check reads it from main.
	const startCueRun = () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		vi.mocked(window.maestro.cue.getActiveRuns).mockResolvedValue([{} as never]);
	};

	const startResumableRun = () => {
		trackAutoRunLaunch(
			'agent-a',
			{ documents: [], prompt: '', loopEnabled: false },
			'/project/playbooks'
		);
		useBatchStore.setState({
			batchRunStates: { 'agent-a': { ...DEFAULT_BATCH_STATE, isRunning: true } },
		});
	};

	const renderDownloaded = async (expectedText = 'Restart to Update') => {
		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => {
			expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
		});
		statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
		await waitFor(() => {
			expect(screen.getByText(expectedText)).toBeInTheDocument();
		});
	};

	beforeEach(() => {
		vi.clearAllMocks();
		mockIsLifecycleOwner = true;
		mockHasActiveShellCommands = false;
		mockShellCommandListeners.clear();
		useRestartPendingStore.getState().clear();
		useFeedbackDraftStore.getState().reset();
		useNotificationStore.setState({ toasts: [] });
		useSessionStore.setState({ sessions: [] });
		(window.maestro as any).updates.getStatus = vi.fn().mockResolvedValue({ status: 'idle' });
		(window.maestro as any).updates.check = vi.fn().mockResolvedValue(updateAvailableResult);
		(window.maestro.updates.install as any).mockReset();
		vi.mocked(window.maestro.autorun.saveRestartResume).mockReset().mockResolvedValue(1);
		vi.mocked(window.maestro.cue.getActiveRuns).mockReset().mockResolvedValue([]);
	});

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: initialEncoreFeatures });
		resetAutoRunRestartTrackingForTests();
		useBatchStore.setState({ batchRunStates: {} });
		useRestartPendingStore.getState().clear();
		vi.restoreAllMocks();
	});

	it('saves the run, then restarts, when the user restarts and resumes', async () => {
		startResumableRun();
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		expect(screen.getByText('Auto Run will resume')).toBeInTheDocument();
		expect(window.maestro.updates.install).not.toHaveBeenCalled();

		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalled();
		});
		const [entries] = vi.mocked(window.maestro.autorun.saveRestartResume).mock.calls[0];
		expect(entries.map((e) => e.sessionId)).toEqual(['agent-a']);
	});

	it('does not restart when the run could not be saved', async () => {
		vi.mocked(window.maestro.autorun.saveRestartResume).mockRejectedValue(new Error('disk full'));
		startResumableRun();
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		await waitFor(() => {
			expect(window.maestro.autorun.saveRestartResume).toHaveBeenCalled();
		});
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run').closest('button')).not.toBeDisabled();
		});
		expect(window.maestro.updates.install).not.toHaveBeenCalled();
	});

	it('uses the updated idle wording for forward updates and disables Cancel once committed', async () => {
		startResumableRun();
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		expect(screen.getByText('Restart When Idle')).toBeInTheDocument();
		expect(screen.queryByText(/Wait Until/)).not.toBeInTheDocument();

		fireEvent.click(screen.getByText('Restart When Idle'));
		expect(
			screen.getByText(
				'Maestro will restart automatically once agents and short Auto Runs finish (longer runs resume after restart).'
			)
		).toBeInTheDocument();

		const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
		expect(cancelBtn).not.toBeDisabled();

		useRestartPendingStore.getState().markCommitted();
		await waitFor(() => {
			expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
		});
	});

	it('keeps finish-only wording for rollbacks and records rollback downloadKind', async () => {
		startResumableRun();
		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		(window.maestro.updates.listRollbackTargets as any).mockResolvedValue({
			currentVersion: '1.0.0',
			releases: [],
			releasesUrl: 'https://github.com/RunMaestro/Maestro/releases',
		});

		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => {
			expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
		});
		statusCallback!({
			status: 'downloaded',
			kind: 'rollback',
			tag: 'v0.9.0',
			info: { version: '0.9.0' },
		});
		await waitFor(() => {
			expect(screen.getByText(/Restart to Roll Back/)).toBeInTheDocument();
		});

		fireEvent.click(screen.getByText(/Restart to Roll Back/));
		expect(screen.getByText('Restart App When Idle')).toBeInTheDocument();
		fireEvent.click(screen.getByText('Restart App When Idle'));

		expect(useRestartPendingStore.getState().downloadKind).toBe('rollback');
		expect(
			screen.getByText('Maestro will restart automatically once all agents and Auto Runs finish.')
		).toBeInTheDocument();
	});

	it('hides restart controls in secondary windows so they cannot overlap the main window', async () => {
		mockIsLifecycleOwner = false;
		startResumableRun();
		await renderDownloaded('Switch to the main Maestro window to restart and install updates.');

		expect(
			screen.getByText('Switch to the main Maestro window to restart and install updates.')
		).toBeInTheDocument();
		expect(screen.queryByText('Restart to Update')).not.toBeInTheDocument();
		expect(screen.queryByText('Restart When Idle')).not.toBeInTheDocument();
		expect(screen.queryByText('Restart App When Idle')).not.toBeInTheDocument();
		expect(window.maestro.updates.install).not.toHaveBeenCalled();
	});

	it('ignores requestRestart while committed and disables Restart When Idle in the dialog', async () => {
		useRestartPendingStore.getState().requestRestart('relaunch');
		useRestartPendingStore.getState().markCommitted();

		// Store rejects replacement while committed.
		useRestartPendingStore.getState().requestRestart('update');
		expect(useRestartPendingStore.getState().mode).toBe('relaunch');
		expect(useRestartPendingStore.getState().committed).toBe(true);

		startResumableRun();
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		expect(screen.getByText('Restart When Idle').closest('button')).toBeDisabled();
	});

	it('does not overwrite checkpoints when immediate restart overlaps a deferred restart', async () => {
		startResumableRun();
		await renderDownloaded();

		// Hold the exclusive guard as if a deferred restart is already saving/flushing.
		let releaseDeferred!: () => void;
		const deferredHolder = runExclusiveRestartAttempt(
			() =>
				new Promise<void>((resolve) => {
					releaseDeferred = resolve;
				})
		);

		fireEvent.click(screen.getByText('Restart to Update'));
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		// Immediate restart sees the guard held and does not write a competing checkpoint or install.
		await waitFor(() => {
			expect(window.maestro.autorun.saveRestartResume).not.toHaveBeenCalled();
		});
		expect(window.maestro.updates.install).not.toHaveBeenCalled();

		releaseDeferred();
		await deferredHolder;

		// Reverse direction: while immediate restart holds the guard, performDeferredRestart gets busy.
		let resolveInstall!: (res: { accepted: boolean }) => void;
		(window.maestro.updates.install as any).mockImplementationOnce(
			() =>
				new Promise<{ accepted: boolean }>((resolve) => {
					resolveInstall = resolve;
				})
		);
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));
		await waitFor(() => {
			expect(resolveInstall).toBeDefined();
		});

		const overlapping = await performDeferredRestart('update', {
			action: 'restart',
			resumeSessionIds: ['agent-a'],
		});
		expect(overlapping).toMatchObject({ ok: false, stage: 'busy' });
		expect(window.maestro.autorun.saveRestartResume).toHaveBeenCalledTimes(1);

		resolveInstall({ accepted: true });
	});

	it('cancels a pending deferred restart before saving Auto Runs on immediate restart', async () => {
		startResumableRun();
		useRestartPendingStore.getState().requestRestart('relaunch');
		await renderDownloaded();

		let modeDuringSave: string | null = 'not-called';
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementationOnce(async () => {
			modeDuringSave = useRestartPendingStore.getState().mode;
			return 1;
		});

		fireEvent.click(screen.getByText('Restart to Update'));
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalled();
		});
		expect(modeDuringSave).toBeNull();
	});

	it('guards plain Restart to Update behind the exclusive restart lock and cancels pending restart', async () => {
		await renderDownloaded();

		let releaseDeferred!: () => void;
		const deferredHolder = runExclusiveRestartAttempt(
			() =>
				new Promise<void>((resolve) => {
					releaseDeferred = resolve;
				})
		);

		fireEvent.click(screen.getByText('Restart to Update'));
		expect(window.maestro.updates.install).not.toHaveBeenCalled();

		releaseDeferred();
		await deferredHolder;

		useRestartPendingStore.getState().requestRestart('relaunch');
		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledTimes(1);
		});
		expect(useRestartPendingStore.getState().mode).toBeNull();
	});

	it('hydrates downloaded status from updates.getStatus() on mount and ignores stale responses after an event', async () => {
		(window.maestro.updates.getStatus as any).mockResolvedValueOnce({
			status: 'downloaded',
			info: { version: '1.1.0' },
		});
		const first = render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => {
			expect(screen.getByText('Restart to Update')).toBeInTheDocument();
		});
		// Unmount the first render so assertions below strictly test the second modal.
		first.unmount();

		// Verify a stale getStatus() response does not overwrite a newer onStatus event.
		let resolveStatus!: (status: any) => void;
		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.getStatus as any).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveStatus = resolve;
				})
		);
		(window.maestro.updates.onStatus as any).mockImplementationOnce((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		const second = render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => expect(statusCallback).not.toBeNull());
		act(() => {
			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
		});
		await waitFor(() => {
			expect(screen.getByText('Restart to Update')).toBeInTheDocument();
		});
		// Now resolve the stale initial getStatus() as idle and let microtasks flush:
		// without the receivedStatusEvent guard, this would overwrite downloaded with idle.
		await act(async () => {
			resolveStatus({ status: 'idle' });
			await Promise.resolve();
		});
		expect(screen.getByText('Restart to Update')).toBeInTheDocument();
		second.unmount();
	});

	it('clears an earlier download failure when a download started elsewhere succeeds', async () => {
		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => expect(statusCallback).not.toBeNull());

		act(() => {
			statusCallback!({ status: 'error', error: 'Connection reset' });
		});
		await waitFor(() => expect(screen.getByText('Download failed')).toBeInTheDocument());

		// Another window (or the CLI) retries; this dialog only sees the broadcasts.
		act(() => {
			statusCallback!({
				status: 'downloading',
				progress: { percent: 10, bytesPerSecond: 1000, total: 1000, transferred: 100 },
			});
		});
		act(() => {
			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
		});
		await waitFor(() => expect(screen.getByText('Restart to Update')).toBeInTheDocument());
		expect(screen.queryByText('Download failed')).not.toBeInTheDocument();
		expect(screen.queryByText('Connection reset')).not.toBeInTheDocument();
	});

	it('updates a secondary window dialog out of Downloading when updates:status delivers downloaded', async () => {
		mockIsLifecycleOwner = false;
		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => expect(statusCallback).not.toBeNull());

		act(() => {
			statusCallback!({
				status: 'downloading',
				progress: { percent: 50, bytesPerSecond: 1000, total: 1000, transferred: 500 },
			});
		});
		await waitFor(() => {
			expect(
				screen.getByText('Switch to the main Maestro window to monitor and install this update.')
			).toBeInTheDocument();
		});

		act(() => {
			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
		});
		await waitFor(() => {
			expect(
				screen.getByText('Switch to the main Maestro window to restart and install updates.')
			).toBeInTheDocument();
		});
	});

	it('re-checks activity after Feedback draft save in Restart to Update and shows busy warning instead of installing', async () => {
		let resolveDraft!: (saved: boolean) => void;
		useFeedbackDraftStore.setState({
			activeDraft: { id: 'd1', summary: 'draft' } as never,
			draftRevision: 1,
			saveActiveDraftForRestart: vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						resolveDraft = resolve;
					})
			),
			saveError: null,
		});
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		await vi.waitFor(() => expect(resolveDraft).toBeDefined(), { interval: 5 });

		// An agent becomes busy while the Feedback draft save is in flight.
		act(() => {
			useSessionStore.setState({
				sessions: [createMockSession({ id: 'a', state: 'busy' })],
			});
			resolveDraft(true);
		});

		await waitFor(() => {
			expect(screen.getByText('Maestro is busy')).toBeInTheDocument();
		});
		expect(window.maestro.updates.install).not.toHaveBeenCalled();
	});

	it('shows the waiting message until restartCommitted is true even when isAppActive is false', async () => {
		useBatchStore.setState({ batchRunStates: {} });
		useRestartPendingStore.getState().requestRestart('update', { downloadKind: 'update' });
		await renderDownloaded('Restart pending');

		expect(
			screen.getByText(
				'Maestro will restart automatically once agents and short Auto Runs finish (longer runs resume after restart).'
			)
		).toBeInTheDocument();
		expect(screen.queryByText('Restarting…')).not.toBeInTheDocument();

		useRestartPendingStore.getState().markCommitted();
		await waitFor(() => {
			expect(screen.getByText('Restarting…')).toBeInTheDocument();
		});
	});

	it('aborts immediate Restart to Update when saving an active Feedback draft fails', async () => {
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
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(failSave).toHaveBeenCalledTimes(1);
		});
		expect(window.maestro.updates.install).not.toHaveBeenCalled();
		expect(useNotificationStore.getState().toasts.at(-1)?.title).toBe('Restart Canceled');
	});

	it('proceeds with force install (requireCueIdle: false) when clicking Restart Now Anyway', async () => {
		// Busy agent only (no Auto Runs running at click time).
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'agent-busy', state: 'busy' })],
		});
		let resolveDraft!: (saved: boolean) => void;
		useFeedbackDraftStore.setState({
			activeDraft: { id: 'd1', summary: 'draft' } as never,
			saveActiveDraftForRestart: vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						resolveDraft = resolve;
					})
			),
			saveError: null,
		});
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart Now Anyway')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart Now Anyway'));
		await vi.waitFor(() => expect(resolveDraft).toBeDefined(), { interval: 5 });

		act(() => {
			resolveDraft(true);
		});

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledWith({
				requireCueIdle: false,
				attemptId: expect.any(String),
				expectedVersion: '1.1.0',
			});
		});
	});

	it('toasts when discarding committed checkpoints fails on the dialog cancel path', async () => {
		startResumableRun();
		(window.maestro.autorun as any).discardRestartResume = vi
			.fn()
			.mockRejectedValueOnce(new Error('EACCES disk'));
		let resolveDraft!: (saved: boolean) => void;
		useFeedbackDraftStore.setState({
			activeDraft: { id: 'd1', summary: 'draft' } as never,
			saveActiveDraftForRestart: vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						resolveDraft = resolve;
					})
			),
			saveError: null,
		});
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText(/Restart and Resume/)).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText(/Restart and Resume/));
		await vi.waitFor(() => expect(resolveDraft).toBeDefined(), { interval: 5 });

		// User edits the draft while save is in flight so cancel path discards committed checkpoints.
		act(() => {
			useFeedbackDraftStore
				.getState()
				.setActiveDraft({ id: 'd1', summary: 'edited draft' } as never);
			resolveDraft(true);
		});

		await waitFor(() => {
			expect(
				useNotificationStore
					.getState()
					.toasts.some((t) =>
						t.message.includes('The saved Auto Run progress could not be cleared either')
					)
			).toBe(true);
		});
		expect(window.maestro.updates.install).not.toHaveBeenCalled();
	});

	it('passes the saved attemptId to updates.install so late failures can discard checkpoints', async () => {
		startResumableRun();
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledTimes(1);
		});
		const [entries] = vi.mocked(window.maestro.autorun.saveRestartResume).mock.calls[0];
		expect(entries[0]?.attemptId).toEqual(expect.any(String));
		expect(window.maestro.updates.install).toHaveBeenCalledWith({
			requireCueIdle: true,
			attemptId: entries[0]!.attemptId,
			expectedVersion: '1.1.0',
		});
	});

	it('discards checkpoints and returns to busy warning if a different Auto Run starts on the same session during save', async () => {
		startResumableRun();
		(window.maestro.autorun as any).discardRestartResume = vi.fn().mockResolvedValue(undefined);
		let resolveSave!: (count: number) => void;
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementationOnce(
			() =>
				new Promise<number>((resolve) => {
					resolveSave = resolve;
				})
		);
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));
		await vi.waitFor(() => expect(resolveSave).toBeDefined(), { interval: 5 });

		// Auto Run A finishes and Auto Run B starts on the same session ('agent-a') while save is in flight.
		act(() => {
			trackAutoRunLaunch(
				'agent-a',
				{ documents: [], prompt: 'second run', loopEnabled: false },
				'/project/playbooks'
			);
			useBatchStore.setState({
				batchRunStates: { 'agent-a': { ...DEFAULT_BATCH_STATE, isRunning: true } },
			});
			resolveSave(1);
		});

		await waitFor(() => {
			expect(screen.getByText('Auto Run will resume')).toBeInTheDocument();
		});
		const [entries] = vi.mocked(window.maestro.autorun.saveRestartResume).mock.calls[0];
		expect(window.maestro.autorun.discardRestartResume).toHaveBeenCalledWith(entries[0]!.attemptId);
		expect(window.maestro.updates.install).not.toHaveBeenCalled();
	});

	it('passes expectedVersion captured at click from handleInstallUpdate even if downloaded version changes during draft save', async () => {
		let resolveDraft!: (saved: boolean) => void;
		useFeedbackDraftStore.setState({
			activeDraft: { id: 'd1', summary: 'draft' } as never,
			saveActiveDraftForRestart: vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						resolveDraft = resolve;
					})
			),
			saveError: null,
		});

		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => {
			expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
		});
		statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
		await waitFor(() => {
			expect(screen.getByText('Restart to Update')).toBeInTheDocument();
		});

		(window.maestro.updates.install as any).mockResolvedValueOnce({
			accepted: false,
			error: 'Downloaded update changed before installation.',
		});

		fireEvent.click(screen.getByText('Restart to Update'));
		await vi.waitFor(() => expect(resolveDraft).toBeDefined(), { interval: 5 });

		// A rollback finishes downloading while the Feedback draft save is in flight.
		act(() => {
			statusCallback!({ status: 'downloaded', info: { version: '1.0.3' } });
			resolveDraft(true);
		});

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledWith({
				requireCueIdle: true,
				attemptId: expect.any(String),
				expectedVersion: '1.1.0',
			});
		});
		await waitFor(() => {
			expect(
				screen.getByText('Downloaded update changed before installation.')
			).toBeInTheDocument();
		});
	});

	it('passes expectedVersion captured at click from handleRestartNow and discards checkpoints if main refuses', async () => {
		startResumableRun();
		(window.maestro.autorun as any).discardRestartResume = vi.fn().mockResolvedValue(undefined);
		let resolveDraft!: (saved: boolean) => void;
		useFeedbackDraftStore.setState({
			activeDraft: { id: 'd1', summary: 'draft' } as never,
			saveActiveDraftForRestart: vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						resolveDraft = resolve;
					})
			),
			saveError: null,
		});

		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => {
			expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
		});
		statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
		await waitFor(() => {
			expect(screen.getByText('Restart to Update')).toBeInTheDocument();
		});

		(window.maestro.updates.install as any).mockResolvedValueOnce({
			accepted: false,
			error: 'Downloaded update changed before installation.',
		});

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));
		await vi.waitFor(() => expect(resolveDraft).toBeDefined(), { interval: 5 });

		// A rollback finishes downloading while the Feedback draft save is in flight.
		act(() => {
			statusCallback!({ status: 'downloaded', info: { version: '1.0.3' } });
			resolveDraft(true);
		});

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledTimes(1);
		});
		const [entries] = vi.mocked(window.maestro.autorun.saveRestartResume).mock.calls[0];
		expect(window.maestro.updates.install).toHaveBeenCalledWith({
			requireCueIdle: true,
			attemptId: entries[0]!.attemptId,
			expectedVersion: '1.1.0',
		});
		expect(window.maestro.autorun.discardRestartResume).toHaveBeenCalledWith(entries[0]!.attemptId);
		await waitFor(() => {
			expect(
				screen.getByText('Downloaded update changed before installation.')
			).toBeInTheDocument();
		});
	});

	it('allows Restart and Resume Auto Run to proceed when the Auto Run own session is busy', async () => {
		startResumableRun();
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'agent-a', state: 'busy' })],
		});
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledTimes(1);
		});
		const [entries] = vi.mocked(window.maestro.autorun.saveRestartResume).mock.calls[0];
		expect(window.maestro.updates.install).toHaveBeenCalledWith({
			requireCueIdle: true,
			attemptId: entries[0]!.attemptId,
			expectedVersion: '1.1.0',
		});
	});

	it('still blocks Restart and Resume Auto Run when an unrelated session becomes busy during the save', async () => {
		startResumableRun();
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'agent-a', state: 'busy' })],
		});
		(window.maestro.autorun as any).discardRestartResume = vi.fn().mockResolvedValue(undefined);
		let resolveSave!: (count: number) => void;
		vi.mocked(window.maestro.autorun.saveRestartResume).mockImplementationOnce(
			() =>
				new Promise<number>((resolve) => {
					resolveSave = resolve;
				})
		);
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));
		await vi.waitFor(() => expect(resolveSave).toBeDefined(), { interval: 5 });

		// An unrelated session ('agent-b') starts an interactive turn while the save is in flight.
		act(() => {
			useSessionStore.setState({
				sessions: [
					createMockSession({ id: 'agent-a', state: 'busy' }),
					createMockSession({ id: 'agent-b', state: 'busy' }),
				],
			});
			resolveSave(1);
		});

		await waitFor(() => {
			expect(screen.getByText('Maestro is busy')).toBeInTheDocument();
		});
		const [entries] = vi.mocked(window.maestro.autorun.saveRestartResume).mock.calls[0];
		expect(window.maestro.autorun.discardRestartResume).toHaveBeenCalledWith(entries[0]!.attemptId);
		expect(window.maestro.updates.install).not.toHaveBeenCalled();
	});

	it('keeps restart controls disabled while accepted handoff is pending and re-enables them after a late install error', async () => {
		startResumableRun();
		(window.maestro.updates.install as any).mockResolvedValueOnce({ accepted: true });

		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => {
			expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
		});
		act(() => {
			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
		});
		await waitFor(() => {
			expect(screen.getByText('Restart to Update')).toBeInTheDocument();
		});

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));
		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledTimes(1);
		});

		// Re-open the busy warning while the accepted handoff is still pending: controls stay disabled.
		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
		});
		expect(screen.getByText('Restart and Resume Auto Run').closest('button')).toBeDisabled();
		expect(screen.getByText('Cancel').closest('button')).toBeDisabled();
		expect(screen.getByText('Restart When Idle').closest('button')).toBeDisabled();

		// Late install error arrives, then update is downloaded again: controls are re-enabled.
		act(() => {
			statusCallback!({ status: 'error', error: 'Native updater failed to apply' });
		});
		act(() => {
			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
		});
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
		});
		expect(screen.getByText('Restart and Resume Auto Run').closest('button')).not.toBeDisabled();
		expect(screen.getByText('Cancel').closest('button')).not.toBeDisabled();
		expect(screen.getByText('Restart When Idle').closest('button')).not.toBeDisabled();
	});

	it('names shell commands in the busy warning when a shell command is the only active work', async () => {
		mockHasActiveShellCommands = true;
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));

		await waitFor(() => {
			expect(screen.getByText('Maestro is busy')).toBeInTheDocument();
		});
		expect(screen.getByText(/One or more shell commands are running/)).toBeInTheDocument();
		expect(screen.queryByText(/Auto Runs are in progress/)).not.toBeInTheDocument();
	});

	it('shows finish-only pending banner when a forward update is pending but a rollback is downloaded', async () => {
		startResumableRun();
		(window.maestro.updates.listRollbackTargets as any).mockResolvedValue({
			currentVersion: '1.0.0',
			releases: [],
			releasesUrl: '',
		});
		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => {
			expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
		});

		act(() => {
			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
		});
		await waitFor(() => {
			expect(screen.getByText('Restart to Update')).toBeInTheDocument();
		});

		fireEvent.click(screen.getByText('Restart to Update'));
		fireEvent.click(screen.getByText('Restart When Idle'));
		expect(screen.getByText(/longer runs resume after restart/)).toBeInTheDocument();

		// Another window downloads a rollback (0.9.0 < 1.0.0) while the forward request is pending.
		act(() => {
			statusCallback!({ status: 'downloaded', info: { version: '0.9.0' } });
		});

		await waitFor(() => {
			expect(
				screen.getByText('Maestro will restart automatically once all agents and Auto Runs finish.')
			).toBeInTheDocument();
		});
	});

	it('shows main busy refusal reason as download error instead of agent busy warning', async () => {
		(window.maestro.updates.install as any).mockResolvedValueOnce({
			accepted: false,
			busy: true,
			error: 'Downloaded update changed before installation.',
		});
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));

		await waitFor(() => {
			expect(
				screen.getByText('Downloaded update changed before installation.')
			).toBeInTheDocument();
		});
		expect(screen.queryByText('Maestro is busy')).not.toBeInTheDocument();
	});

	it('keeps Restart to Update visible alongside check error when offline with a downloaded package', async () => {
		(window.maestro as any).updates.getStatus = vi.fn().mockResolvedValue({
			status: 'downloaded',
			info: { version: '1.1.0' },
		});
		(window.maestro as any).updates.check = vi.fn().mockResolvedValue({
			currentVersion: '1.0.0',
			latestVersion: '1.0.0',
			updateAvailable: false,
			assetsReady: false,
			versionsBehind: 0,
			releases: [],
			releasesUrl: 'https://github.com/RunMaestro/Maestro/releases',
			error: 'Offline: could not check GitHub releases',
		});

		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

		await waitFor(() => {
			expect(screen.getByText('Offline: could not check GitHub releases')).toBeInTheDocument();
		});
		expect(screen.getByText('Restart to Update')).toBeInTheDocument();
	});

	it('opens busy warning with Restart Now Anyway and shows reason when main refuses for active work', async () => {
		(window.maestro.updates.install as any).mockResolvedValueOnce({
			accepted: false,
			busy: true,
			work: true,
			error: 'A Cue run is currently active.',
		});
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));

		await waitFor(() => {
			expect(screen.getByText('A Cue run is currently active.')).toBeInTheDocument();
		});
		expect(screen.getByText('Maestro is busy')).toBeInTheDocument();
		expect(screen.getByText('Restart Now Anyway')).toBeInTheDocument();
		// No Auto Run, agent or shell command is running here, so the warning
		// names the work it cannot see instead of blaming Auto Runs.
		expect(screen.queryByText(/Auto Runs are in progress/)).not.toBeInTheDocument();
		expect(
			screen.getByText(/Work that cannot resume after a restart is running/)
		).toBeInTheDocument();
		expect(screen.getByText(/Restarting now will interrupt it\./)).toBeInTheDocument();
	});

	it('restarts via Restart and Resume Auto Run even when the Auto Run is warming up', async () => {
		useSettingsStore.setState({ autoInstallUpdatesMaxWaitHours: 2 });
		trackAutoRunLaunch(
			'agent-a',
			{ documents: [], prompt: '', loopEnabled: false },
			'/project/playbooks'
		);
		useBatchStore.setState({
			batchRunStates: {
				'agent-a': {
					...DEFAULT_BATCH_STATE,
					isRunning: true,
					totalTasksAcrossAllDocs: 10,
					completedTasksAcrossAllDocs: 0,
					startTime: Date.now() - 10_000,
				},
			},
		});
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledTimes(1);
		});
	});

	it('restarts via Restart and Resume Auto Run even when the Auto Run is projected to finish within the wait window', async () => {
		useSettingsStore.setState({ autoInstallUpdatesMaxWaitHours: 2 });
		trackAutoRunLaunch(
			'agent-a',
			{ documents: [], prompt: '', loopEnabled: false },
			'/project/playbooks'
		);
		useBatchStore.setState({
			batchRunStates: {
				'agent-a': {
					...DEFAULT_BATCH_STATE,
					isRunning: true,
					totalTasksAcrossAllDocs: 10,
					completedTasksAcrossAllDocs: 9,
					initialCompletedTasks: 0,
					startTime: Date.now() - 60_000,
				},
			},
		});
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledTimes(1);
		});
	});

	it('refuses handleInstallUpdate and handleRestartNow when downloaded status has no version', async () => {
		let statusCallback: ((status: any) => void) | null = null;
		(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
			statusCallback = cb;
			return vi.fn();
		});
		render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
		await waitFor(() => {
			expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
		});

		act(() => {
			statusCallback!({ status: 'downloaded', info: {} });
		});
		await waitFor(() => {
			expect(screen.getByText('Restart to Update')).toBeInTheDocument();
		});

		// 1. Plain Restart to Update (handleInstallUpdate)
		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(
				screen.getByText('Downloaded update version is unknown. Refresh and try again.')
			).toBeInTheDocument();
		});
		expect(window.maestro.autorun.saveRestartResume).not.toHaveBeenCalled();
		expect(window.maestro.updates.install).not.toHaveBeenCalled();

		// 2. Busy warning Restart Now Anyway (handleRestartNow)
		act(() => {
			useSessionStore.setState({
				sessions: [createMockSession({ id: 'agent-busy', state: 'busy' })],
			});
		});
		fireEvent.click(screen.getByText('Restart to Update'));
		await waitFor(() => {
			expect(screen.getByText('Restart Now Anyway')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart Now Anyway'));
		await waitFor(() => {
			expect(
				screen.getByText('Downloaded update version is unknown. Refresh and try again.')
			).toBeInTheDocument();
		});
		expect(window.maestro.autorun.saveRestartResume).not.toHaveBeenCalled();
		expect(window.maestro.updates.install).not.toHaveBeenCalled();
	});

	it('shows shell-command busy warning instead of Restart and Resume when a shell command is active alongside an Auto Run', async () => {
		startResumableRun();
		mockHasActiveShellCommands = true;
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));

		await waitFor(() => {
			expect(screen.getByText('Maestro is busy')).toBeInTheDocument();
		});
		expect(
			screen.getByText(/Auto Runs are in progress and shell commands are running\./)
		).toBeInTheDocument();
		expect(screen.queryByText('Restart and Resume Auto Run')).not.toBeInTheDocument();
	});

	it('updates the restart dialog reactively when a shell command starts and finishes', async () => {
		startResumableRun();
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));

		await waitFor(() => {
			expect(screen.getByText('Auto Run will resume')).toBeInTheDocument();
		});
		expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();

		act(() => {
			setMockHasActiveShellCommands(true);
		});

		await waitFor(() => {
			expect(screen.getByText('Maestro is busy')).toBeInTheDocument();
		});
		expect(
			screen.getByText(/Auto Runs are in progress and shell commands are running\./)
		).toBeInTheDocument();
		expect(screen.queryByText('Restart and Resume Auto Run')).not.toBeInTheDocument();

		act(() => {
			setMockHasActiveShellCommands(false);
		});

		await waitFor(() => {
			expect(screen.getByText('Auto Run will resume')).toBeInTheDocument();
		});
		expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
	});

	it('forces the install from the pending banner Restart Now Anyway when only Auto Runs are visible', async () => {
		startResumableRun();
		startCueRun();
		(window.maestro.autorun as any).discardRestartResume = vi.fn().mockResolvedValue(undefined);
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		fireEvent.click(screen.getByText('Restart When Idle'));
		await waitFor(() => {
			expect(screen.getByText('Restart pending')).toBeInTheDocument();
		});
		fireEvent.click(screen.getByText('Restart Now Anyway'));

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledWith(
				expect.objectContaining({ requireCueIdle: false, expectedVersion: '1.1.0' })
			);
		});
		const [entries] = vi.mocked(window.maestro.autorun.saveRestartResume).mock.calls[0];
		expect(entries.map((e) => e.sessionId)).toEqual(['agent-a']);
	});

	it('offers Restart Now Anyway after Restart and Resume is refused for work the dialog cannot see', async () => {
		startResumableRun();
		startCueRun();
		(window.maestro.autorun as any).discardRestartResume = vi.fn().mockResolvedValue(undefined);
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

		await waitFor(() => {
			expect(screen.getByText('Maestro is busy')).toBeInTheDocument();
		});
		expect(screen.queryByText('Restart and Resume Auto Run')).not.toBeInTheDocument();
		expect(screen.getByText(/cannot resume after a restart/)).toBeInTheDocument();
		expect(window.maestro.updates.install).not.toHaveBeenCalled();

		fireEvent.click(screen.getByText('Restart Now Anyway'));

		await waitFor(() => {
			expect(window.maestro.updates.install).toHaveBeenCalledWith(
				expect.objectContaining({ requireCueIdle: false, expectedVersion: '1.1.0' })
			);
		});
		const saves = vi.mocked(window.maestro.autorun.saveRestartResume).mock.calls;
		expect(saves[saves.length - 1][0].map((e) => e.sessionId)).toEqual(['agent-a']);
	});

	it('offers Restart and Resume again after the user cancels a refused resume', async () => {
		startResumableRun();
		startCueRun();
		(window.maestro.autorun as any).discardRestartResume = vi.fn().mockResolvedValue(undefined);
		await renderDownloaded();

		fireEvent.click(screen.getByText('Restart to Update'));
		fireEvent.click(screen.getByText('Restart and Resume Auto Run'));
		await waitFor(() => {
			expect(screen.getByText('Maestro is busy')).toBeInTheDocument();
		});

		fireEvent.click(screen.getByText('Cancel'));
		vi.mocked(window.maestro.cue.getActiveRuns).mockResolvedValue([]);
		fireEvent.click(screen.getByText('Restart to Update'));

		expect(screen.getByText('Restart and Resume Auto Run')).toBeInTheDocument();
	});
});
