import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../renderer/utils/sentry', () => ({ captureException: vi.fn() }));

import {
	describeProfilingStart,
	resetProfilingCapture,
	runProfilingCaptureInBackground,
	startProfilingCapture,
	startProfilingRecording,
	useProfilingCaptureStore,
} from '../../../renderer/services/profilingCapture';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { dismissCenterFlash, useCenterFlashStore } from '../../../renderer/stores/centerFlashStore';
import { useUIStore } from '../../../renderer/stores/uiStore';

describe('profilingCapture service', () => {
	let resolveStop: (v: unknown) => void;
	const debug = {
		startProfiling: vi.fn(),
		stopProfiling: vi.fn(),
		profilingRunInBackground: vi.fn().mockResolvedValue({ success: true }),
		onProfilingProgress: vi.fn(() => () => {}),
	};

	beforeEach(() => {
		vi.clearAllMocks();
		useProfilingCaptureStore.setState({ phase: 'idle', backgrounded: false });
		useNotificationStore.setState({ toasts: [] });
		useUIStore.getState().setProfilingActive(true);
		debug.stopProfiling.mockReturnValue(new Promise((r) => (resolveStop = r)));
		(window as any).maestro = { debug, logger: {} };
		dismissCenterFlash();
	});

	it('is idempotent while a run is in flight', () => {
		startProfilingCapture();
		startProfilingCapture();
		expect(debug.stopProfiling).toHaveBeenCalledTimes(1);
	});

	it('backgrounding raises one persistent toast and tells main to skip the dialog', () => {
		startProfilingCapture();
		runProfilingCaptureInBackground();
		runProfilingCaptureInBackground();
		expect(debug.profilingRunInBackground).toHaveBeenCalledTimes(1);
		const toasts = useNotificationStore.getState().toasts;
		expect(toasts).toHaveLength(1);
		expect(toasts[0].duration).toBe(0);
	});

	it('a backgrounded run replaces its progress toast with the saved path', async () => {
		startProfilingCapture();
		runProfilingCaptureInBackground();
		resolveStop({ success: true, cancelled: false, path: '/Desktop/p.zip', bundleSizeBytes: 5 });
		await vi.waitFor(() => expect(useProfilingCaptureStore.getState().phase).toBe('done'));
		const toasts = useNotificationStore.getState().toasts;
		expect(toasts).toHaveLength(1);
		expect(toasts[0].title).toBe('Performance profile saved');
		expect(toasts[0].message).toContain('/Desktop/p.zip');
		expect(useUIStore.getState().profilingActive).toBe(false);
	});

	it('the saved toast stays until dismissed and offers Copy path and Reveal', async () => {
		startProfilingCapture();
		runProfilingCaptureInBackground();
		resolveStop({ success: true, cancelled: false, path: '/Desktop/p.zip', bundleSizeBytes: 5 });
		await vi.waitFor(() => expect(useProfilingCaptureStore.getState().phase).toBe('done'));
		const [toast] = useNotificationStore.getState().toasts;
		expect(toast.dismissible).toBe(true);
		expect(toast.duration).toBe(0);
		expect(toast.actions).toEqual([
			{ label: 'Copy path', action: { kind: 'copy-text', text: '/Desktop/p.zip' } },
			{ label: 'Reveal', action: { kind: 'reveal-path', path: '/Desktop/p.zip' } },
		]);
	});

	it('the saved toast names the agent that received the profile', async () => {
		startProfilingCapture();
		runProfilingCaptureInBackground();
		resolveStop({
			success: true,
			cancelled: false,
			path: '/Desktop/p.zip',
			bundleSizeBytes: 5,
			handoff: { agentId: 'a1', agentName: 'Maestro', delivered: true },
		});
		await vi.waitFor(() => expect(useProfilingCaptureStore.getState().phase).toBe('done'));
		const [toast] = useNotificationStore.getState().toasts;
		expect(toast.color).toBe('green');
		expect(toast.message).toBe(
			'Saved to /Desktop/p.zip Sent to Maestro for analysis in a new tab.'
		);
	});

	it('says so, and keeps the file, when the target agent is gone', async () => {
		startProfilingCapture();
		runProfilingCaptureInBackground();
		resolveStop({
			success: true,
			cancelled: false,
			path: '/Desktop/p.zip',
			bundleSizeBytes: 5,
			handoff: {
				agentId: 'a1',
				agentName: 'Maestro',
				delivered: false,
				error: 'Agent not found: a1',
			},
		});
		await vi.waitFor(() => expect(useProfilingCaptureStore.getState().phase).toBe('done'));
		const [toast] = useNotificationStore.getState().toasts;
		expect(toast.color).toBe('yellow');
		expect(toast.message).toContain('Not sent to Maestro: Agent not found: a1. The file is kept.');
		expect(toast.actions).toHaveLength(2);
	});

	describe('startProfilingRecording', () => {
		it('passes the cap and target to main and clears a finished earlier run', async () => {
			useProfilingCaptureStore.setState({
				phase: 'done',
				backgrounded: true,
				savedPath: '/old.zip',
			});
			useUIStore.getState().setProfilingActive(false);
			debug.startProfiling.mockResolvedValue({ success: true, active: true });
			const options = { maxDurationMs: 60_000, sendTo: { agentId: 'a1', agentName: 'Maestro' } };

			await expect(startProfilingRecording(options)).resolves.toBe(true);

			expect(debug.startProfiling).toHaveBeenCalledWith(options);
			expect(useUIStore.getState().profilingActive).toBe(true);
			expect(useProfilingCaptureStore.getState().phase).toBe('idle');
			expect(useCenterFlashStore.getState().active?.detail).toBe(
				'Reproduce the lag. Ends after 1m, or sooner if the trace buffer fills. The result goes to Maestro.'
			);
		});

		it('reports a refused start and leaves profiling off', async () => {
			useUIStore.getState().setProfilingActive(false);
			debug.startProfiling.mockResolvedValue({ success: false, error: 'busy' });

			await expect(startProfilingRecording({ maxDurationMs: null, sendTo: null })).resolves.toBe(
				false
			);

			expect(useUIStore.getState().profilingActive).toBe(false);
			expect(useNotificationStore.getState().toasts[0]?.message).toBe('busy');
		});
	});

	it('describes a start with no cap and no target', () => {
		expect(describeProfilingStart({ maxDurationMs: null, sendTo: null })).toBe(
			'Reproduce the lag. Ends automatically when the trace buffer fills.'
		);
		expect(describeProfilingStart({ maxDurationMs: 30_000, sendTo: null })).toBe(
			'Reproduce the lag. Ends after 30s, or sooner if the trace buffer fills.'
		);
	});

	it('a foreground run raises no toast, and reset is refused mid-run', async () => {
		startProfilingCapture();
		resetProfilingCapture();
		expect(useProfilingCaptureStore.getState().phase).toBe('stopping');
		resolveStop({ success: true, cancelled: false, path: '/x.zip', bundleSizeBytes: 1 });
		await vi.waitFor(() => expect(useProfilingCaptureStore.getState().phase).toBe('done'));
		expect(useNotificationStore.getState().toasts).toHaveLength(0);
		resetProfilingCapture();
		expect(useProfilingCaptureStore.getState().phase).toBe('idle');
	});

	describe('with in-app toasts off', () => {
		let savedDuration: number;

		beforeEach(() => {
			savedDuration = useNotificationStore.getState().config.defaultDuration;
			useNotificationStore.getState().setDefaultDuration(-1);
		});

		afterEach(() => {
			useNotificationStore.getState().setDefaultDuration(savedDuration);
		});

		it('still shows the saved result as a real toast: the user asked for it', async () => {
			startProfilingCapture();
			runProfilingCaptureInBackground();
			// The in-progress notice is ambient: it falls back to a flash.
			expect(useCenterFlashStore.getState().active?.message).toBe('Performance profiling');
			expect(useNotificationStore.getState().toasts).toHaveLength(0);
			resolveStop({
				success: true,
				cancelled: false,
				path: '/Users/me/Desktop/maestro-profile-2026-12-19T21-50-35.zip',
				bundleSizeBytes: 5,
			});
			await vi.waitFor(() => expect(useProfilingCaptureStore.getState().phase).toBe('done'));
			const toasts = useNotificationStore.getState().toasts;
			expect(toasts).toHaveLength(1);
			expect(toasts[0]).toMatchObject({
				title: 'Performance profile saved',
				message: 'Saved to /Users/me/Desktop/maestro-profile-2026-12-19T21-50-35.zip',
				dismissible: true,
			});
			expect(toasts[0].actions?.map((a) => a.label)).toEqual(['Copy path', 'Reveal']);
		});

		it('shows a failure as a real toast too', async () => {
			startProfilingCapture();
			runProfilingCaptureInBackground();
			resolveStop({ success: false, error: 'Disk full' });
			await vi.waitFor(() => expect(useProfilingCaptureStore.getState().phase).toBe('error'));
			expect(useNotificationStore.getState().toasts[0]).toMatchObject({
				title: 'Performance profile failed',
				message: 'Disk full',
				color: 'red',
				dismissible: true,
			});
		});
	});
});
