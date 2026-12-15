import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLiveOverlay } from '../../../../renderer/hooks/remote/useLiveOverlay';

describe('useLiveOverlay', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it('cancels the copy flash timeout when unmounted', () => {
		const { result, unmount } = renderHook(() => useLiveOverlay(false));

		act(() => {
			result.current.setCopyFlash('Local URL copied!');
		});
		expect(result.current.copyFlash).toBe('Local URL copied!');
		expect(vi.getTimerCount()).toBe(1);

		unmount();

		expect(vi.getTimerCount()).toBe(0);
	});

	describe('live:stateChanged (a tunnel toggled by `maestro-cli live tunnel`)', () => {
		const originalMaestro = (window as any).maestro;
		let emit: ((state: any) => void) | null = null;
		const getStatus = vi.fn();

		beforeEach(() => {
			emit = null;
			getStatus.mockReset();
			getStatus.mockResolvedValue({
				isRunning: true,
				url: 'https://abc.trycloudflare.com/tok',
				error: null,
			});
			(window as any).maestro = {
				...originalMaestro,
				live: {
					onStateChanged: vi.fn((handler: (state: any) => void) => {
						emit = handler;
						return vi.fn();
					}),
				},
				tunnel: { getStatus, isCloudflaredInstalled: vi.fn().mockResolvedValue(true) },
			};
		});

		afterEach(() => {
			(window as any).maestro = originalMaestro;
		});

		it('shows a tunnel started elsewhere as connected', () => {
			const { result } = renderHook(() => useLiveOverlay(true));
			expect(result.current.tunnelStatus).toBe('off');

			act(() => {
				emit?.({
					live: true,
					url: 'http://192.168.1.5:8080/tok',
					tunnel: { isRunning: true, url: 'https://abc.trycloudflare.com/tok', error: null },
				});
			});

			expect(result.current.tunnelStatus).toBe('connected');
			expect(result.current.tunnelUrl).toBe('https://abc.trycloudflare.com/tok');
		});

		it('reads a tunnel restored before this window mounted', async () => {
			const { result } = renderHook(() => useLiveOverlay(true));
			await act(async () => {});
			expect(getStatus).toHaveBeenCalled();
			expect(result.current.tunnelStatus).toBe('connected');
			expect(result.current.tunnelUrl).toBe('https://abc.trycloudflare.com/tok');
		});

		it('lets a push that lands during the startup read win over the older snapshot', async () => {
			let resolveRead!: (status: any) => void;
			getStatus.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveRead = resolve;
				})
			);
			const { result } = renderHook(() => useLiveOverlay(true));
			// The tunnel stopped after the read began; the snapshot still says running.
			act(() => {
				emit?.({
					live: true,
					url: 'http://192.168.1.5:8080/tok',
					tunnel: { isRunning: false, url: null, error: null },
				});
			});
			await act(async () => {
				resolveRead({ isRunning: true, url: 'https://old.trycloudflare.com/tok', error: null });
			});
			expect(result.current.tunnelStatus).toBe('off');
			expect(result.current.tunnelUrl).toBeNull();
		});

		it('shows a tunnel stopped elsewhere as off', () => {
			const { result } = renderHook(() => useLiveOverlay(true));
			act(() => {
				emit?.({
					live: true,
					url: 'http://192.168.1.5:8080/tok',
					tunnel: { isRunning: true, url: 'https://abc.trycloudflare.com/tok', error: null },
				});
			});
			act(() => {
				emit?.({
					live: true,
					url: 'http://192.168.1.5:8080/tok',
					tunnel: { isRunning: false, url: null, error: null },
				});
			});

			expect(result.current.tunnelStatus).toBe('off');
			expect(result.current.tunnelUrl).toBeNull();
		});
	});
});
