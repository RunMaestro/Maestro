/**
 * @file useProfilingAutoStop.test.ts
 * @description An automatic profiling stop says why, even with in-app toasts off.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

vi.mock('../../../renderer/utils/sentry', () => ({ captureException: vi.fn() }));

import { useProfilingAutoStop } from '../../../renderer/hooks/ui/useProfilingAutoStop';
import { useProfilingCaptureStore } from '../../../renderer/services/profilingCapture';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { dismissCenterFlash, useCenterFlashStore } from '../../../renderer/stores/centerFlashStore';

describe('useProfilingAutoStop', () => {
	let fireAutoStop: (event: { bufferPercent?: number; elapsedMs?: number }) => void;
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

		fireAutoStop({ bufferPercent: 92, elapsedMs: 68_000 });

		const titles = useNotificationStore.getState().toasts.map((t) => t.title);
		expect(titles).toEqual(expect.arrayContaining(['Performance profiling', 'Profiling']));
		expect(useCenterFlashStore.getState().active).toBeNull();
	});
});
