import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logger } from '../../../renderer/utils/logger';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useLiveMode } from '../../../renderer/hooks/remote/useLiveMode';

describe('useLiveMode', () => {
	const originalMaestro = (window as any).maestro;

	const mockTunnel = {
		stop: vi.fn(),
	};

	const mockLive = {
		getDashboardUrl: vi.fn(),
		startServer: vi.fn(),
		stopServer: vi.fn(),
		disableAll: vi.fn(),
		onUrlChanged: vi.fn(),
		onStateChanged: vi.fn(),
	};

	/** Captures the handler the hook registers so tests can fire a network change. */
	let emitUrlChanged: ((data: { url: string }) => void) | null = null;
	const unsubscribeUrlChanged = vi.fn();
	/** Captures the live:stateChanged handler so tests can fire a main-side change. */
	let emitStateChanged: ((state: any) => void) | null = null;

	beforeEach(() => {
		vi.clearAllMocks();

		mockTunnel.stop.mockResolvedValue(undefined);
		mockLive.getDashboardUrl.mockResolvedValue(null);
		mockLive.startServer.mockResolvedValue({ success: true, url: 'http://localhost:3000' });
		mockLive.stopServer.mockResolvedValue(undefined);
		mockLive.disableAll.mockResolvedValue(undefined);

		emitUrlChanged = null;
		mockLive.onUrlChanged.mockImplementation((handler: (data: { url: string }) => void) => {
			emitUrlChanged = handler;
			return unsubscribeUrlChanged;
		});

		emitStateChanged = null;
		mockLive.onStateChanged.mockImplementation((handler: (state: any) => void) => {
			emitStateChanged = handler;
			return vi.fn();
		});

		(window as any).maestro = {
			...originalMaestro,
			tunnel: mockTunnel,
			live: mockLive,
		};
	});

	afterEach(() => {
		(window as any).maestro = originalMaestro;
		vi.restoreAllMocks();
	});

	// -----------------------------------------------------------------------
	// Initial state
	// -----------------------------------------------------------------------

	it('returns all four expected properties', () => {
		const { result } = renderHook(() => useLiveMode());

		expect(result.current).toHaveProperty('isLiveMode');
		expect(result.current).toHaveProperty('webInterfaceUrl');
		expect(result.current).toHaveProperty('toggleGlobalLive');
		expect(result.current).toHaveProperty('restartWebServer');
		expect(typeof result.current.toggleGlobalLive).toBe('function');
		expect(typeof result.current.restartWebServer).toBe('function');
	});

	it('isLiveMode starts as false', () => {
		const { result } = renderHook(() => useLiveMode());

		expect(result.current.isLiveMode).toBe(false);
	});

	it('webInterfaceUrl starts as null', () => {
		const { result } = renderHook(() => useLiveMode());

		expect(result.current.webInterfaceUrl).toBeNull();
	});

	it('restores live mode from the running server when auto-start is enabled', async () => {
		mockLive.getDashboardUrl.mockResolvedValue('http://localhost:31999/secure');

		const { result } = renderHook(() => useLiveMode(true));

		await waitFor(() => expect(result.current.isLiveMode).toBe(true));

		// Once for the mount-time state sync, once for the auto-start check.
		expect(mockLive.getDashboardUrl).toHaveBeenCalledTimes(2);
		expect(mockLive.startServer).not.toHaveBeenCalled();
		expect(result.current.webInterfaceUrl).toBe('http://localhost:31999/secure');
	});

	it('starts the server when auto-start is enabled and no server URL is available', async () => {
		const { result } = renderHook(() => useLiveMode(true));

		await waitFor(() => expect(result.current.isLiveMode).toBe(true));

		// Once for the mount-time state sync, once for the auto-start check.
		expect(mockLive.getDashboardUrl).toHaveBeenCalledTimes(2);
		expect(mockLive.startServer).toHaveBeenCalledOnce();
		// Start-at-launch is a launch path: it may bring Remote Control back.
		expect(mockLive.startServer).toHaveBeenCalledWith({ restoreRemoteControl: true });
		expect(result.current.webInterfaceUrl).toBe('http://localhost:3000');
	});

	it('shows Live Mode that main restored before this window mounted (persistent web link)', async () => {
		// Main turned Live back on at launch and broadcast live:stateChanged
		// before the renderer subscribed, so only the mount-time read sees it.
		mockLive.getDashboardUrl.mockResolvedValue('http://192.168.1.20:51234/persisted-token');

		const { result } = renderHook(() => useLiveMode(false));

		await waitFor(() => expect(result.current.isLiveMode).toBe(true));
		expect(result.current.webInterfaceUrl).toBe('http://192.168.1.20:51234/persisted-token');
		expect(mockLive.startServer).not.toHaveBeenCalled();
	});

	it('stops a pending auto-start when the setting is disabled before startup completes', async () => {
		let resolveStart: ((result: { success: true; url: string }) => void) | undefined;
		mockLive.startServer.mockReturnValue(
			new Promise((resolve) => {
				resolveStart = resolve;
			})
		);

		const { result, rerender } = renderHook(({ autoStart }) => useLiveMode(autoStart), {
			initialProps: { autoStart: true },
		});
		await waitFor(() => expect(mockLive.startServer).toHaveBeenCalledOnce());

		rerender({ autoStart: false });
		await act(async () => {
			resolveStart?.({ success: true, url: 'http://localhost:3000' });
		});

		expect(mockLive.stopServer).toHaveBeenCalledOnce();
		expect(result.current.isLiveMode).toBe(false);
		expect(result.current.webInterfaceUrl).toBeNull();
	});

	// -----------------------------------------------------------------------
	// toggleGlobalLive - turning ON
	// -----------------------------------------------------------------------

	it('toggleGlobalLive turns on: calls startServer and sets state', async () => {
		const { result } = renderHook(() => useLiveMode());

		expect(result.current.isLiveMode).toBe(false);

		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(mockLive.startServer).toHaveBeenCalledOnce();
		// The LIVE toggle never asks for Remote Control: no public tunnel as a side effect.
		expect(mockLive.startServer).toHaveBeenCalledWith();
		expect(result.current.isLiveMode).toBe(true);
		expect(result.current.webInterfaceUrl).toBe('http://localhost:3000');
	});

	// -----------------------------------------------------------------------
	// toggleGlobalLive - turning OFF
	// -----------------------------------------------------------------------

	it('toggleGlobalLive turns off: calls tunnel.stop then disableAll, clears state', async () => {
		const { result } = renderHook(() => useLiveMode());

		// Turn on first
		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(result.current.isLiveMode).toBe(true);
		expect(result.current.webInterfaceUrl).toBe('http://localhost:3000');

		// Now turn off
		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(mockTunnel.stop).toHaveBeenCalledOnce();
		expect(mockLive.disableAll).toHaveBeenCalledOnce();
		expect(result.current.isLiveMode).toBe(false);
		expect(result.current.webInterfaceUrl).toBeNull();
	});

	// -----------------------------------------------------------------------
	// toggleGlobalLive - failure cases
	// -----------------------------------------------------------------------

	it('toggleGlobalLive handles startServer failure (success: false) without changing state', async () => {
		mockLive.startServer.mockResolvedValue({ success: false, error: 'Port in use' });

		const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
		const { result } = renderHook(() => useLiveMode());

		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(mockLive.startServer).toHaveBeenCalledOnce();
		expect(result.current.isLiveMode).toBe(false);
		expect(result.current.webInterfaceUrl).toBeNull();
		expect(consoleSpy).toHaveBeenCalledWith(
			'[toggleGlobalLive] Failed to start server:',
			undefined,
			'Port in use'
		);

		consoleSpy.mockRestore();
	});

	it('toggleGlobalLive handles startServer exception and logs to console.error', async () => {
		const error = new Error('Network failure');
		mockLive.startServer.mockRejectedValue(error);

		const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
		const { result } = renderHook(() => useLiveMode());

		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(result.current.isLiveMode).toBe(false);
		expect(result.current.webInterfaceUrl).toBeNull();
		expect(consoleSpy).toHaveBeenCalledWith('[toggleGlobalLive] Error:', undefined, error);

		consoleSpy.mockRestore();
	});

	it('toggleGlobalLive handles disableAll error when turning off', async () => {
		const { result } = renderHook(() => useLiveMode());

		// Turn on first
		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(result.current.isLiveMode).toBe(true);

		// Make disableAll throw
		const error = new Error('disableAll failed');
		mockLive.disableAll.mockRejectedValue(error);

		const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		// State should have been updated before disableAll was called (stepwise)
		expect(result.current.isLiveMode).toBe(false);
		expect(result.current.webInterfaceUrl).toBeNull();
		expect(consoleSpy).toHaveBeenCalledWith(
			'[toggleGlobalLive] disableAll failed after tunnel stop:',
			undefined,
			error
		);

		consoleSpy.mockRestore();
	});

	// -----------------------------------------------------------------------
	// restartWebServer
	// -----------------------------------------------------------------------

	it('restartWebServer returns null when not in live mode', async () => {
		const { result } = renderHook(() => useLiveMode());

		let returnValue: string | null = null;
		await act(async () => {
			returnValue = await result.current.restartWebServer();
		});

		expect(returnValue).toBeNull();
		expect(mockLive.stopServer).not.toHaveBeenCalled();
		expect(mockLive.startServer).not.toHaveBeenCalled();
	});

	it('restartWebServer calls stopServer then startServer and returns new URL', async () => {
		const { result } = renderHook(() => useLiveMode());

		// Turn on first
		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(result.current.isLiveMode).toBe(true);

		// Setup new URL for restart
		mockLive.startServer.mockResolvedValue({ success: true, url: 'http://localhost:4000' });

		let returnValue: string | null = null;
		await act(async () => {
			returnValue = await result.current.restartWebServer();
		});

		expect(mockLive.stopServer).toHaveBeenCalledOnce();
		// startServer called twice: once for toggle on, once for restart
		expect(mockLive.startServer).toHaveBeenCalledTimes(2);
		expect(returnValue).toBe('http://localhost:4000');
	});

	it('restartWebServer updates webInterfaceUrl on success', async () => {
		const { result } = renderHook(() => useLiveMode());

		// Turn on
		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(result.current.webInterfaceUrl).toBe('http://localhost:3000');

		// Restart with new URL
		mockLive.startServer.mockResolvedValue({ success: true, url: 'http://localhost:5000' });

		await act(async () => {
			await result.current.restartWebServer();
		});

		expect(result.current.webInterfaceUrl).toBe('http://localhost:5000');
	});

	it('restartWebServer returns null on startServer failure (success: false)', async () => {
		const { result } = renderHook(() => useLiveMode());

		// Turn on
		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		// Make restart fail
		mockLive.startServer.mockResolvedValue({ success: false, error: 'Restart failed' });

		const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

		let returnValue: string | null = 'not-null';
		await act(async () => {
			returnValue = await result.current.restartWebServer();
		});

		expect(returnValue).toBeNull();
		// State should reflect server is stopped after failed restart
		expect(result.current.isLiveMode).toBe(false);
		expect(result.current.webInterfaceUrl).toBeNull();
		expect(consoleSpy).toHaveBeenCalledWith(
			'[restartWebServer] Failed to restart server:',
			undefined,
			'Restart failed'
		);

		consoleSpy.mockRestore();
	});

	it('restartWebServer returns null on exception and logs error', async () => {
		const { result } = renderHook(() => useLiveMode());

		// Turn on
		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		// Make stopServer throw
		const error = new Error('Stop server crashed');
		mockLive.stopServer.mockRejectedValue(error);

		const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

		let returnValue: string | null = 'not-null';
		await act(async () => {
			returnValue = await result.current.restartWebServer();
		});

		expect(returnValue).toBeNull();
		// State should reflect server is stopped after exception
		expect(result.current.isLiveMode).toBe(false);
		expect(result.current.webInterfaceUrl).toBeNull();
		expect(consoleSpy).toHaveBeenCalledWith('[restartWebServer] Error:', undefined, error);

		consoleSpy.mockRestore();
	});

	// -----------------------------------------------------------------------
	// Multiple toggle cycles
	// -----------------------------------------------------------------------

	it('supports multiple toggle cycles (on -> off -> on)', async () => {
		const { result } = renderHook(() => useLiveMode());

		// Cycle 1: turn on
		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(result.current.isLiveMode).toBe(true);
		expect(result.current.webInterfaceUrl).toBe('http://localhost:3000');

		// Cycle 2: turn off
		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(result.current.isLiveMode).toBe(false);
		expect(result.current.webInterfaceUrl).toBeNull();

		// Cycle 3: turn on again with a different URL
		mockLive.startServer.mockResolvedValue({ success: true, url: 'http://localhost:9000' });

		await act(async () => {
			await result.current.toggleGlobalLive();
		});

		expect(result.current.isLiveMode).toBe(true);
		expect(result.current.webInterfaceUrl).toBe('http://localhost:9000');

		// Verify cumulative call counts:
		// startServer called twice (first "on" + third "on")
		expect(mockLive.startServer).toHaveBeenCalledTimes(2);
		// tunnel.stop and disableAll called once (the single "off" cycle)
		expect(mockTunnel.stop).toHaveBeenCalledTimes(1);
		expect(mockLive.disableAll).toHaveBeenCalledTimes(1);
	});
	// -----------------------------------------------------------------------
	// Network changes (WiFi to hotspot, dock to undock)
	// -----------------------------------------------------------------------

	it('adopts the new URL when the machine moves networks while live', async () => {
		const { result } = renderHook(() => useLiveMode());

		await act(async () => {
			await result.current.toggleGlobalLive();
		});
		expect(result.current.webInterfaceUrl).toBe('http://localhost:3000');

		act(() => {
			emitUrlChanged?.({ url: 'http://172.20.10.3:8080/token' });
		});

		expect(result.current.webInterfaceUrl).toBe('http://172.20.10.3:8080/token');
		// The server never restarted, so live mode must not have flickered off.
		expect(result.current.isLiveMode).toBe(true);
		expect(mockLive.startServer).toHaveBeenCalledTimes(1);
	});

	it('ignores address changes while live mode is off', () => {
		const { result } = renderHook(() => useLiveMode());

		act(() => {
			emitUrlChanged?.({ url: 'http://172.20.10.3:8080/token' });
		});

		// With Live off the server is CLI-only; its address is not user-facing.
		expect(result.current.webInterfaceUrl).toBeNull();
	});

	it('unsubscribes from address changes on unmount', () => {
		const { unmount } = renderHook(() => useLiveMode());

		expect(mockLive.onUrlChanged).toHaveBeenCalledTimes(1);
		unmount();
		expect(unsubscribeUrlChanged).toHaveBeenCalledTimes(1);
	});

	it('survives a preload without the address-change channel', () => {
		(window as any).maestro.live = { ...mockLive, onUrlChanged: undefined };

		expect(() => renderHook(() => useLiveMode())).not.toThrow();
	});

	// -----------------------------------------------------------------------
	// live:stateChanged (a toggle made elsewhere, e.g. `maestro-cli live`)
	// -----------------------------------------------------------------------

	const TUNNEL_OFF = { isRunning: false, url: null, error: null };

	it('follows a Live toggle made outside this hook', () => {
		const { result } = renderHook(() => useLiveMode());

		act(() => {
			emitStateChanged?.({ live: true, url: 'http://192.168.1.5:8080/tok', tunnel: TUNNEL_OFF });
		});
		expect(result.current.isLiveMode).toBe(true);
		expect(result.current.webInterfaceUrl).toBe('http://192.168.1.5:8080/tok');

		act(() => {
			emitStateChanged?.({ live: false, url: null, tunnel: TUNNEL_OFF });
		});
		expect(result.current.isLiveMode).toBe(false);
		expect(result.current.webInterfaceUrl).toBeNull();
	});

	it('does not flash Live off while its own restart runs', async () => {
		const { result } = renderHook(() => useLiveMode());
		await act(async () => {
			await result.current.toggleGlobalLive();
		});
		expect(result.current.isLiveMode).toBe(true);

		// The stop half of the restart pushes live: false before the start lands.
		mockLive.stopServer.mockImplementation(async () => {
			emitStateChanged?.({ live: false, url: null, tunnel: TUNNEL_OFF });
		});
		mockLive.startServer.mockResolvedValue({ success: true, url: 'http://localhost:4000' });

		await act(async () => {
			await result.current.restartWebServer();
		});

		// Following that push would leave Live off: a successful restart only
		// sets the URL.
		expect(result.current.isLiveMode).toBe(true);
		expect(result.current.webInterfaceUrl).toBe('http://localhost:4000');
	});
});
