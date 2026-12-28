/**
 * @file useProfilingAutoStop.test.ts
 * @description An automatic profiling stop says why (full buffer or time cap), even with
 * in-app toasts off, and always starts a fresh stop flow.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

vi.mock('../../../renderer/utils/sentry', () => ({ captureException: vi.fn() }));

import { useProfilingAutoStop } from '../../../renderer/hooks/ui/useProfilingAutoStop';
import { useProfilingCaptureStore } from '../../../renderer/services/profilingCapture';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { dismissCenterFlash, useCenterFlashStore } from '../../../renderer/stores/centerFlashStore';

describe('useProfilingAutoStop', () => {
	let fireAutoStop: (event: {
		reason?: 'buffer-full' | 'time-limit';
		bufferPercent?: number;
		elapsedMs?: number;
	}) => void;
	let savedDuration: number;

	beforeEach(() => {
		useProfilingCaptureStore.setState({ phase: 'idle', backgrounded: false });
		useNotificationStore.setState({ toasts: [] });
		savedDuration = useNotificationStore.getState().config.defaultDuration;
		dismissCenterFlash();
		(window as any).maestro = {
			logger: {},
			debug: {
				stopProfiling: vi.fn(() => new Promise(() => {})),
				profilingRunInBackground: vi.fn().mockResolvedValue({ success: true }),
				onProfilingProgress: vi.fn(() => () => {}),
				onProfilingAutoStopped: vi.fn((cb) => {
					fireAutoStop = cb;
					return () => {};
				}),
			},
		};
	});

	afterEach(() => {
		useNotificationStore.getState().setDefaultDuration(savedDuration);
	});

	it('leaves the reason as the visible flash when toasts are off', () => {
		useNotificationStore.getState().setDefaultDuration(-1);
		renderHook(() => useProfilingAutoStop());

		fireAutoStop({ bufferPercent: 92, elapsedMs: 68_000 });

		expect(useProfilingCaptureStore.getState().backgrounded).toBe(true);
		expect(useCenterFlashStore.getState().active).toMatchObject({
			message: 'Profiling',
			color: 'yellow',
		});
		expect(useCenterFlashStore.getState().active?.detail).toContain('Trace buffer full after 68s');
	});

	it('shows both toasts and no flash when toasts are on', () => {
		renderHook(() => useProfilingAutoStop());

		fireAutoStop({ reason: 'buffer-full', bufferPercent: 92, elapsedMs: 68_000 });

		const titles = useNotificationStore.getState().toasts.map((t) => t.title);
		expect(titles).toEqual(expect.arrayContaining(['Performance profiling', 'Profiling']));
		expect(useCenterFlashStore.getState().active).toBeNull();
	});

	it('names the time cap, not the buffer, when the cap ended the capture', () => {
		renderHook(() => useProfilingAutoStop());

		fireAutoStop({ reason: 'time-limit', bufferPercent: 0.3, elapsedMs: 60_000 });

		const notice = useNotificationStore.getState().toasts.find((t) => t.title === 'Profiling');
		expect(notice?.message).toBe('Time limit reached after 60s. Saving to your Desktop.');
		expect(notice?.color).toBe('theme');
	});

	it('stops the live recording even when an earlier finished run is still in the store', () => {
		useProfilingCaptureStore.setState({ phase: 'done', backgrounded: true, savedPath: '/old.zip' });
		renderHook(() => useProfilingAutoStop());

		fireAutoStop({ reason: 'time-limit', elapsedMs: 30_000 });

		expect((window as any).maestro.debug.stopProfiling).toHaveBeenCalledTimes(1);
		expect(useProfilingCaptureStore.getState().phase).toBe('stopping');
	});
});
