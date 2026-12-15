/**
 * useLiveMode - extracted from App.tsx (Tier 3B)
 *
 * Manages the global live mode (web interface for all sessions):
 *   - isLiveMode state (whether web server is running)
 *   - webInterfaceUrl state (current URL)
 *   - toggleGlobalLive (start/stop server + tunnel)
 *   - restartWebServer (restart when port settings change)
 *   - follows live:stateChanged, so a `maestro-cli live` toggle shows here
 *
 * Calls IPC: window.maestro.tunnel, window.maestro.live
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { logger } from '../../utils/logger';

// ============================================================================
// Return type
// ============================================================================

export interface UseLiveModeReturn {
	/** Whether the global web interface is active */
	isLiveMode: boolean;
	/** Current web interface URL (or null if not running) */
	webInterfaceUrl: string | null;
	/** Toggle web server on/off with tunnel management */
	toggleGlobalLive: () => Promise<void>;
	/** Restart server when port settings change; returns new URL or null */
	restartWebServer: () => Promise<string | null>;
}

// ============================================================================
// Hook implementation
// ============================================================================

export function useLiveMode(autoStart = false): UseLiveModeReturn {
	const [isLiveMode, setIsLiveMode] = useState(false);
	const [webInterfaceUrl, setWebInterfaceUrl] = useState<string | null>(null);
	// True while restartWebServer runs. Its stop + start each push a state
	// change, and following the stop would flash Live off mid-restart, which
	// resets the tunnel panel before restartTunnel can act on it.
	const restartingRef = useRef(false);

	useEffect(() => {
		if (!autoStart) return;

		let cancelled = false;
		const enableLiveMode = async () => {
			try {
				const existingUrl = await window.maestro.live.getDashboardUrl();
				if (cancelled) return;
				if (existingUrl) {
					setIsLiveMode(true);
					setWebInterfaceUrl(existingUrl);
					return;
				}

				// A launch path: Remote Control comes back if it was on when
				// Maestro last ran on this machine. The LIVE toggle never asks.
				// This effect also runs when the user turns auto-start on mid-run;
				// main honors the opt-in only if auto-start was on at launch.
				const result = await window.maestro.live.startServer({ restoreRemoteControl: true });
				if (cancelled) {
					// This effect initiated the server, so disabling auto-start or
					// unmounting before it finishes must not leave an ownerless process.
					if (result.success) {
						try {
							await window.maestro.live.stopServer();
						} catch (error) {
							logger.error('[useLiveMode] Failed to stop cancelled auto-start:', undefined, error);
						}
					}
					return;
				}
				if (result.success && result.url) {
					setIsLiveMode(true);
					setWebInterfaceUrl(result.url);
				} else {
					logger.error('[useLiveMode] Failed to auto-start server:', undefined, result.error);
				}
			} catch (error) {
				if (!cancelled) {
					logger.error('[useLiveMode] Auto-start failed:', undefined, error);
				}
			}
		};

		void enableLiveMode();
		return () => {
			cancelled = true;
		};
	}, [autoStart]);

	const toggleGlobalLive = useCallback(async () => {
		try {
			if (isLiveMode) {
				// Stop tunnel first, then update state, then stop web server
				await (window as any).maestro.tunnel.stop();
				setIsLiveMode(false);
				setWebInterfaceUrl(null);
				try {
					await (window as any).maestro.live.disableAll();
				} catch (disableErr) {
					logger.error(
						'[toggleGlobalLive] disableAll failed after tunnel stop:',
						undefined,
						disableErr
					);
				}
			} else {
				// Turn on - start the server and get the URL
				const result = await (window as any).maestro.live.startServer();
				if (result.success && result.url) {
					setIsLiveMode(true);
					setWebInterfaceUrl(result.url);
				} else {
					logger.error('[toggleGlobalLive] Failed to start server:', undefined, result.error);
				}
			}
		} catch (error) {
			logger.error('[toggleGlobalLive] Error:', undefined, error);
		}
	}, [isLiveMode]);

	// Moving between networks (WiFi to hotspot, dock to undock) changes the LAN
	// address the URL and QR code are built from. The server keeps running on
	// 0.0.0.0, so main just hands us the new address and the panel redraws -
	// no restart, and the token stays the same.
	useEffect(() => {
		const unsubscribe = (window as any).maestro?.live?.onUrlChanged?.(
			({ url }: { url: string }) => {
				// Only while the panel has a URL to show: with Live off the
				// server is CLI-only and its address is not user-facing.
				setWebInterfaceUrl((prev) => (prev ? url : prev));
			}
		);
		return () => unsubscribe?.();
	}, []);

	// Main can turn Live on before this window mounts (a Persistent Web Link
	// restored at launch), and that broadcast is gone by the time the listener
	// below subscribes. Ask once on mount so the panel starts from the truth.
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			try {
				const url = await window.maestro?.live?.getDashboardUrl?.();
				if (cancelled || !url || restartingRef.current) return;
				setIsLiveMode(true);
				setWebInterfaceUrl(url);
			} catch (error) {
				logger.error('[useLiveMode] Failed to read Live Mode state:', undefined, error);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	// Main pushes the real state whenever the server or tunnel starts or stops,
	// including when `maestro-cli live` did it. Without this the panel keeps
	// whatever this hook last set and contradicts the running server.
	useEffect(() => {
		const unsubscribe = window.maestro?.live?.onStateChanged?.((state) => {
			if (restartingRef.current) return;
			setIsLiveMode(state.live);
			setWebInterfaceUrl(state.url);
		});
		return () => unsubscribe?.();
	}, []);

	const restartWebServer = useCallback(async (): Promise<string | null> => {
		if (!isLiveMode) return null;
		restartingRef.current = true;
		try {
			// Stop and restart the server to pick up new port settings
			await (window as any).maestro.live.stopServer();
			const result = await (window as any).maestro.live.startServer();
			if (result.success && result.url) {
				setWebInterfaceUrl(result.url);
				return result.url;
			} else {
				// Server stopped but failed to restart - update state to reflect stopped server
				setIsLiveMode(false);
				setWebInterfaceUrl(null);
				logger.error('[restartWebServer] Failed to restart server:', undefined, result.error);
				return null;
			}
		} catch (error) {
			// stopServer may have succeeded - ensure state reflects server is down
			setIsLiveMode(false);
			setWebInterfaceUrl(null);
			logger.error('[restartWebServer] Error:', undefined, error);
			return null;
		} finally {
			restartingRef.current = false;
		}
	}, [isLiveMode]);

	return { isLiveMode, webInterfaceUrl, toggleGlobalLive, restartWebServer };
}
