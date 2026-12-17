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

	describe('named tunnel', () => {
		const originalMaestro = (window as any).maestro;
		const SUMMARY = {
			hostname: 'maestro.example.com',
			kind: 'name',
			name: 'maestro',
			service: 'http://127.0.0.1:8080',
		};
		let emit: ((state: any) => void) | null = null;
		const setNamedTunnel = vi.fn();
		const getNamedTunnel = vi.fn();

		beforeEach(() => {
			emit = null;
			setNamedTunnel.mockReset();
			getNamedTunnel.mockReset();
			getNamedTunnel.mockResolvedValue(SUMMARY);
			(window as any).maestro = {
				...originalMaestro,
				live: {
					onStateChanged: vi.fn((handler: (state: any) => void) => {
						emit = handler;
						return vi.fn();
					}),
				},
				tunnel: {
					getStatus: vi.fn().mockResolvedValue({ isRunning: false, url: null, error: null }),
					isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
					getNamedTunnel,
					setNamedTunnel,
				},
			};
		});

		afterEach(() => {
			(window as any).maestro = originalMaestro;
		});

		it('reads the saved tunnel when the panel opens', async () => {
			const { result } = renderHook(() => useLiveOverlay(true));
			expect(getNamedTunnel).not.toHaveBeenCalled();

			await act(async () => {
				result.current.setLiveOverlayOpen(true);
			});

			expect(getNamedTunnel).toHaveBeenCalled();
			expect(result.current.namedTunnel).toEqual(SUMMARY);
		});

		it('follows the tunnel setting main pushes, and keeps it when a push omits it', () => {
			const { result } = renderHook(() => useLiveOverlay(true));
			const tunnel = { isRunning: false, url: null, error: null };

			act(() => emit!({ live: true, url: 'http://x/tok', tunnel, namedTunnel: SUMMARY }));
			expect(result.current.namedTunnel).toEqual(SUMMARY);

			act(() => emit!({ live: true, url: 'http://x/tok', tunnel }));
			expect(result.current.namedTunnel).toEqual(SUMMARY);

			act(() => emit!({ live: true, url: 'http://x/tok', tunnel, namedTunnel: null }));
			expect(result.current.namedTunnel).toBeNull();
		});

		it('save shows the restarted tunnel at its fixed address', async () => {
			setNamedTunnel.mockResolvedValue({
				success: true,
				namedTunnel: SUMMARY,
				tunnel: { success: true, url: 'https://maestro.example.com/tok' },
			});
			// Main restarted the tunnel on the new config, so the status poll that
			// follows a 'connected' panel sees it running there too.
			vi.mocked((window as any).maestro.tunnel.getStatus).mockResolvedValue({
				isRunning: true,
				url: 'https://maestro.example.com/tok',
				error: null,
			});
			const { result } = renderHook(() => useLiveOverlay(true));

			let error: string | null = 'unset';
			await act(async () => {
				error = await result.current.saveNamedTunnel({
					hostname: 'maestro.example.com',
					tunnel: 'maestro',
				});
			});

			expect(error).toBeNull();
			expect(result.current.namedTunnel).toEqual(SUMMARY);
			expect(result.current.tunnelStatus).toBe('connected');
			expect(result.current.tunnelUrl).toBe('https://maestro.example.com/tok');
		});

		it('save returns the refusal so the form can show it', async () => {
			setNamedTunnel.mockResolvedValue({
				success: false,
				error: 'Enter the public hostname',
				namedTunnel: null,
			});
			const { result } = renderHook(() => useLiveOverlay(true));

			let error: string | null = null;
			await act(async () => {
				error = await result.current.saveNamedTunnel({ hostname: 'nope', tunnel: 'maestro' });
			});

			expect(error).toBe('Enter the public hostname');
			expect(result.current.tunnelStatus).toBe('off');
		});
	});

	describe('stable link', () => {
		const originalMaestro = (window as any).maestro;
		const LINK = {
			url: 'https://runmaestro.ai/r/slug#tok',
			slug: 'slug',
			blocker: null,
			lastPublish: null,
			addressPending: false,
		};
		let emit: ((state: any) => void) | null = null;
		const getStableLink = vi.fn();
		const setStableLink = vi.fn();

		beforeEach(() => {
			emit = null;
			getStableLink.mockReset();
			setStableLink.mockReset();
			getStableLink.mockResolvedValue(LINK);
			(window as any).maestro = {
				...originalMaestro,
				live: {
					onStateChanged: vi.fn((handler: (state: any) => void) => {
						emit = handler;
						return vi.fn();
					}),
				},
				tunnel: {
					getStatus: vi.fn().mockResolvedValue({ isRunning: false, url: null, error: null }),
					isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
					getNamedTunnel: vi.fn().mockResolvedValue(null),
					getStableLink,
					setStableLink,
				},
			};
		});

		afterEach(() => {
			(window as any).maestro = originalMaestro;
		});

		it('reads the stable link when the panel opens', async () => {
			const { result } = renderHook(() => useLiveOverlay(true));
			expect(getStableLink).not.toHaveBeenCalled();

			await act(async () => {
				result.current.setLiveOverlayOpen(true);
			});

			expect(result.current.stableLink).toEqual(LINK);
		});

		it('follows the stable link main pushes, and keeps it when a push omits it', () => {
			const { result } = renderHook(() => useLiveOverlay(true));
			const tunnel = { isRunning: false, url: null, error: null };

			act(() => emit!({ live: true, url: 'http://x/tok', tunnel, stableLink: LINK }));
			expect(result.current.stableLink).toEqual(LINK);

			act(() => emit!({ live: true, url: 'http://x/tok', tunnel }));
			expect(result.current.stableLink).toEqual(LINK);

			act(() => emit!({ live: true, url: 'http://x/tok', tunnel, stableLink: null }));
			expect(result.current.stableLink).toBeNull();
		});

		it('changeStableLink applies the result and returns any error', async () => {
			setStableLink.mockResolvedValueOnce({ success: true, stableLink: LINK });
			setStableLink.mockResolvedValueOnce({
				success: false,
				error: 'Could not reach runmaestro.ai',
				stableLink: LINK,
			});
			const { result } = renderHook(() => useLiveOverlay(true));

			let error: string | null = 'unset';
			await act(async () => {
				error = await result.current.changeStableLink('on');
			});
			expect(setStableLink).toHaveBeenCalledWith('on');
			expect(error).toBeNull();
			expect(result.current.stableLink).toEqual(LINK);

			await act(async () => {
				error = await result.current.changeStableLink('off');
			});
			expect(error).toBe('Could not reach runmaestro.ai');
		});
	});
});
