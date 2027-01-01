import { useState, useEffect, useRef, useCallback, RefObject } from 'react';
import { useClickOutside } from '../ui';
import { logger } from '../../utils/logger';
import type { NamedTunnelSummary } from '../../../shared/liveMode';
import type { StableLinkAction, StableLinkSummary } from '../../../shared/stableLink';
import type { WebHttpsChange, WebHttpsStatus } from '../../../shared/webHttps';

/**
 * Tunnel status states for remote access via Cloudflare tunnel
 */
export type TunnelStatus = 'off' | 'starting' | 'connected' | 'error';

/**
 * URL tab selection - local network vs remote tunnel
 */
export type UrlTab = 'local' | 'remote';

/**
 * Return type for the useLiveOverlay hook
 */
export interface UseLiveOverlayReturn {
	// Overlay state
	/** Whether the live overlay panel is open */
	liveOverlayOpen: boolean;
	/** Set the live overlay open state */
	setLiveOverlayOpen: (open: boolean) => void;
	/** Ref for the overlay container (for click-outside detection) */
	liveOverlayRef: RefObject<HTMLDivElement>;

	// Cloudflared state
	/** Whether cloudflared is installed (null = not checked yet) */
	cloudflaredInstalled: boolean | null;
	/** Whether we've checked for cloudflared installation */
	cloudflaredChecked: boolean;

	// Tunnel state
	/** Current tunnel status */
	tunnelStatus: TunnelStatus;
	/** Remote tunnel URL when connected */
	tunnelUrl: string | null;
	/** Error message if tunnel fails to start */
	tunnelError: string | null;
	/** Currently active URL tab (local or remote) */
	activeUrlTab: UrlTab;
	/** Set the active URL tab */
	setActiveUrlTab: (tab: UrlTab) => void;

	// Named tunnel (the user's own Cloudflare tunnel, fixed address)
	/** The saved named tunnel (no token), or null for a quick tunnel */
	namedTunnel: NamedTunnelSummary | null;
	/**
	 * Save the user's own tunnel, or clear it with null. A running tunnel moves
	 * onto the new setting. Resolves with an error message, or null on success.
	 */
	saveNamedTunnel: (input: { hostname: string; tunnel: string } | null) => Promise<string | null>;

	// Stable link (one fixed address through runmaestro.ai)
	/** The stable link (no write key), or null while it is off */
	stableLink: StableLinkSummary | null;
	/** Turn it on, off, or replace it. Resolves with an error message, or null on success. */
	changeStableLink: (action: StableLinkAction) => Promise<string | null>;

	// HTTPS (a second listener on the local address)
	/** HTTPS as main sees it, or null until it has answered */
	https: WebHttpsStatus | null;
	/** Turn it on or off, or change its port. Resolves with an error message, or null on success. */
	changeHttps: (change: WebHttpsChange) => Promise<string | null>;

	// Copy flash state
	/** Flash message shown after copying URL */
	copyFlash: string | null;
	/** Set the copy flash message (auto-clears after 2s) */
	setCopyFlash: (message: string | null) => void;

	// Handlers
	/** Toggle the tunnel on/off */
	handleTunnelToggle: () => Promise<void>;
	/** Restart the tunnel (stop + start) if currently connected; no-op otherwise */
	restartTunnel: () => Promise<void>;
}

/**
 * Hook that manages the Live overlay panel state in SessionList.
 *
 * Features:
 * - Manages overlay open/close state with click-outside detection
 * - Checks cloudflared installation status when overlay opens
 * - Handles Cloudflare tunnel start/stop for remote access
 * - Manages URL tab switching between local and remote
 * - Provides copy-to-clipboard feedback
 * - Resets tunnel state when live mode is disabled
 *
 * Extracted from SessionList.tsx to reduce file size and improve maintainability.
 *
 * @param isLiveMode - Whether global live mode is enabled
 * @returns Object containing overlay state, tunnel state, and handlers
 */
export function useLiveOverlay(isLiveMode: boolean): UseLiveOverlayReturn {
	// Overlay state
	const [liveOverlayOpen, setLiveOverlayOpen] = useState(false);
	const liveOverlayRef = useRef<HTMLDivElement>(null);

	// Cloudflared installation status (cached after first check)
	const [cloudflaredInstalled, setCloudflaredInstalled] = useState<boolean | null>(null);
	const [cloudflaredChecked, setCloudflaredChecked] = useState(false);

	// Tunnel state
	const [tunnelStatus, setTunnelStatus] = useState<TunnelStatus>('off');
	const [tunnelUrl, setTunnelUrl] = useState<string | null>(null);
	const [tunnelError, setTunnelError] = useState<string | null>(null);
	const [activeUrlTab, setActiveUrlTab] = useState<UrlTab>('local');
	const [namedTunnel, setNamedTunnel] = useState<NamedTunnelSummary | null>(null);
	const [stableLink, setStableLink] = useState<StableLinkSummary | null>(null);
	const [https, setHttps] = useState<WebHttpsStatus | null>(null);

	// Copy flash state
	const [copyFlash, setCopyFlashState] = useState<string | null>(null);
	const copyFlashTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	// Wrapper for setCopyFlash that auto-clears after 2 seconds
	const setCopyFlash = useCallback((message: string | null) => {
		if (copyFlashTimeoutRef.current) {
			clearTimeout(copyFlashTimeoutRef.current);
			copyFlashTimeoutRef.current = null;
		}
		setCopyFlashState(message);
		if (message) {
			copyFlashTimeoutRef.current = setTimeout(() => {
				copyFlashTimeoutRef.current = null;
				setCopyFlashState(null);
			}, 2000);
		}
	}, []);

	useEffect(() => {
		return () => {
			if (copyFlashTimeoutRef.current) {
				clearTimeout(copyFlashTimeoutRef.current);
				copyFlashTimeoutRef.current = null;
			}
		};
	}, []);

	// Close live overlay when clicking outside
	useClickOutside(liveOverlayRef, () => setLiveOverlayOpen(false), liveOverlayOpen);

	// Check for cloudflared installation when Live overlay opens
	useEffect(() => {
		if (isLiveMode && liveOverlayOpen && !cloudflaredChecked) {
			window.maestro.tunnel.isCloudflaredInstalled().then((installed: boolean) => {
				setCloudflaredInstalled(installed);
				setCloudflaredChecked(true);
			});
		}
	}, [isLiveMode, liveOverlayOpen, cloudflaredChecked]);

	// Read the saved named tunnel when the panel opens. Its service address
	// carries the Live server's port, so read again when Live flips.
	useEffect(() => {
		if (!liveOverlayOpen) return;
		let cancelled = false;
		window.maestro?.tunnel
			?.getNamedTunnel?.()
			.then((summary) => {
				if (!cancelled) setNamedTunnel(summary ?? null);
			})
			.catch((error: unknown) => {
				logger.error('[useLiveOverlay] Failed to read the named tunnel:', undefined, error);
			});
		// The stable link's URL carries the access token, which the Live server holds.
		window.maestro?.tunnel
			?.getStableLink?.()
			.then((summary) => {
				if (!cancelled) setStableLink(summary ?? null);
			})
			.catch((error: unknown) => {
				logger.error('[useLiveOverlay] Failed to read the stable link:', undefined, error);
			});
		window.maestro?.live
			?.getState?.()
			.then((state) => {
				if (!cancelled) setHttps(state?.https ?? null);
			})
			.catch((error: unknown) => {
				logger.error('[useLiveOverlay] Failed to read HTTPS:', undefined, error);
			});
		return () => {
			cancelled = true;
		};
	}, [liveOverlayOpen, isLiveMode]);

	// Reset tunnel state when live mode is disabled
	useEffect(() => {
		if (!isLiveMode) {
			setTunnelStatus('off');
			setTunnelUrl(null);
			setTunnelError(null);
			setActiveUrlTab('local');
		}
	}, [isLiveMode]);

	// Keep tunnel UI aligned with the actual cloudflared process state.
	//
	// Polling is a one-way confirmer, not the authoritative driver of state.
	// `handleTunnelToggle` owns the `starting → connected/error` transition via
	// the `tunnel.start()` promise (which has its own 30s timeout). If we let a
	// poll demote `starting → off` based on a transient "process spawned but URL
	// not yet parsed" snapshot from `getStatus()`, the spinner vanishes within
	// 500ms and the user thinks their click didn't register - then double-taps,
	// which kills the in-flight cloudflared and starts a fresh one.
	useEffect(() => {
		if (
			!isLiveMode ||
			(tunnelStatus !== 'starting' && tunnelStatus !== 'connected' && tunnelStatus !== 'error')
		) {
			return;
		}

		let cancelled = false;
		const syncStatus = async () => {
			try {
				const status = await window.maestro.tunnel.getStatus();
				if (cancelled) return;

				if (status.isRunning && status.url) {
					setTunnelStatus('connected');
					setTunnelUrl(status.url);
					setTunnelError(null);
					return;
				}

				// While 'starting', defer to the tunnel.start() promise. Only
				// surface a poll-observed error early so the user doesn't keep
				// staring at a spinner if cloudflared blew up.
				if (tunnelStatus === 'starting') {
					if (status.error) {
						setTunnelStatus('error');
						setTunnelError(status.error);
						setTunnelUrl(null);
						setActiveUrlTab('local');
					}
					return;
				}

				// tunnelStatus is 'connected' or 'error' here. If the main-process
				// supervisor has since restored the tunnel, the isRunning check
				// above already flipped us back to 'connected'. Otherwise reflect
				// that it's still down (the supervisor may be mid-backoff).
				if (status.error) {
					setTunnelStatus('error');
					setTunnelError(status.error);
				} else {
					setTunnelStatus('off');
				}
				setTunnelUrl(null);
				setActiveUrlTab('local');
			} catch (error) {
				if (cancelled) return;
				setTunnelStatus('error');
				setTunnelError(error instanceof Error ? error.message : 'Failed to read tunnel status');
				setTunnelUrl(null);
				setActiveUrlTab('local');
			}
		};

		void syncStatus();
		const intervalId = window.setInterval(
			() => {
				void syncStatus();
			},
			tunnelStatus === 'starting' ? 500 : 2000
		);

		return () => {
			cancelled = true;
			window.clearInterval(intervalId);
		};
	}, [isLiveMode, tunnelStatus]);

	// Follow tunnel changes main pushes, so a tunnel started or stopped by
	// `maestro-cli live tunnel` shows here. The polling above only runs once the
	// panel already believes a tunnel exists, so it cannot discover one alone.
	// A push never demotes 'starting': that transition belongs to the
	// tunnel.start() promise, and restartTunnel's own stop pushes "not running".
	const tunnelStatusRef = useRef(tunnelStatus);
	tunnelStatusRef.current = tunnelStatus;
	const tunnelPushSeqRef = useRef(0);
	useEffect(() => {
		const unsubscribe = window.maestro?.live?.onStateChanged?.((state) => {
			tunnelPushSeqRef.current += 1;
			// A push from an older main omits the field; keep what we have then.
			if (state.namedTunnel !== undefined) setNamedTunnel(state.namedTunnel);
			if (state.stableLink !== undefined) setStableLink(state.stableLink);
			if (state.https !== undefined) setHttps(state.https);
			// Live going off is handled by the isLiveMode reset above.
			if (!state.live) return;
			if (state.remoteControl && state.remoteControlUrl) {
				setTunnelStatus('connected');
				setTunnelUrl(state.remoteControlUrl);
				setTunnelError(null);
				return;
			}
			if (tunnelStatusRef.current === 'starting') return;
			setTunnelStatus(state.remoteControlError ? 'error' : 'off');
			setTunnelError(state.remoteControlError ?? null);
			setTunnelUrl(null);
			setActiveUrlTab('local');
		});
		return () => unsubscribe?.();
	}, []);

	// A tunnel restored at launch can be up before this window mounts, so its push
	// is already gone. Read it once while Live is on. A push that lands during the
	// read is newer than the snapshot, so it wins.
	useEffect(() => {
		if (!isLiveMode) return;
		let cancelled = false;
		const seqAtRead = tunnelPushSeqRef.current;
		window.maestro?.tunnel
			?.getStatus?.()
			.then((status) => {
				if (cancelled || tunnelPushSeqRef.current !== seqAtRead) return;
				if (tunnelStatusRef.current === 'starting') return;
				if (!status.isRunning || !status.url) {
					// A failed restore reports its error here; show it, so the polling
					// above (which runs while the state is 'error') can see a later reconnect.
					if (status.error) {
						setTunnelStatus('error');
						setTunnelError(status.error);
						setTunnelUrl(null);
					}
					return;
				}
				setTunnelStatus('connected');
				setTunnelUrl(status.url);
				setTunnelError(null);
			})
			.catch((error: unknown) => {
				logger.error('[useLiveOverlay] Failed to read tunnel status:', undefined, error);
			});
		return () => {
			cancelled = true;
		};
	}, [isLiveMode]);

	// Restart the tunnel by tearing down any existing (or half-dead) cloudflared
	// process and starting fresh. Used both when the underlying web server changes
	// (e.g. port change) and to recover from an 'error' state. Runs from either
	// 'connected' or 'error' - the latter is the recovery path when a supervised
	// tunnel gave up or the user wants to force a reconnect.
	const restartTunnel = useCallback(async () => {
		if (tunnelStatus !== 'connected' && tunnelStatus !== 'error') return;

		setTunnelStatus('starting');
		setTunnelError(null);

		try {
			await window.maestro.tunnel.stop();
		} catch (error) {
			logger.error('[restartTunnel] Failed to stop tunnel:', undefined, error);
		}

		try {
			const result = await window.maestro.tunnel.start();
			if (result.success && result.url) {
				setTunnelStatus('connected');
				setTunnelUrl(result.url);
				setActiveUrlTab('remote'); // Land on the remote tab with the fresh URL
			} else {
				setTunnelStatus('error');
				setTunnelError(result.error || 'Failed to restart tunnel');
			}
		} catch (error) {
			logger.error('[restartTunnel] Failed to restart tunnel:', undefined, error);
			setTunnelStatus('error');
			setTunnelError(error instanceof Error ? error.message : 'Failed to restart tunnel');
		}
	}, [tunnelStatus]);

	// Handle tunnel toggle (start/stop remote access)
	const handleTunnelToggle = useCallback(async () => {
		if (tunnelStatus === 'connected') {
			// Turn off tunnel
			try {
				await window.maestro.tunnel.stop();
			} catch (error) {
				logger.error('[handleTunnelToggle] Failed to stop tunnel:', undefined, error);
				// Continue anyway - we still want to update UI state
			}
			setTunnelStatus('off');
			setTunnelUrl(null);
			setTunnelError(null);
			setActiveUrlTab('local'); // Switch back to local tab
		} else if (tunnelStatus === 'error') {
			// Recover from a dead/errored tunnel: tear down and start fresh. Without
			// this branch the toggle was a no-op in 'error', leaving no way to
			// revive a tunnel that Cloudflare had dropped.
			await restartTunnel();
		} else if (tunnelStatus === 'off') {
			// Turn on tunnel
			setTunnelStatus('starting');
			setTunnelError(null);

			try {
				const result = await window.maestro.tunnel.start();
				if (result.success && result.url) {
					setTunnelStatus('connected');
					setTunnelUrl(result.url);
					setActiveUrlTab('remote'); // Auto-switch to remote tab
				} else {
					setTunnelStatus('error');
					setTunnelError(result.error || 'Failed to start tunnel');
				}
			} catch (error) {
				logger.error('[handleTunnelToggle] Failed to start tunnel:', undefined, error);
				setTunnelStatus('error');
				setTunnelError(error instanceof Error ? error.message : 'Failed to start tunnel');
			}
		}
	}, [tunnelStatus, restartTunnel]);

	const saveNamedTunnel = useCallback(
		async (input: { hostname: string; tunnel: string } | null): Promise<string | null> => {
			const wasRunning = tunnelStatus === 'connected';
			if (wasRunning) {
				setTunnelStatus('starting');
				setTunnelError(null);
			}
			try {
				const result = await window.maestro.tunnel.setNamedTunnel(input);
				setNamedTunnel(result.namedTunnel);
				if (result.tunnel) {
					if (result.tunnel.success && result.tunnel.url) {
						setTunnelStatus('connected');
						setTunnelUrl(result.tunnel.url);
						setActiveUrlTab('remote');
					} else {
						setTunnelStatus('error');
						setTunnelError(result.tunnel.error || 'Failed to restart tunnel');
						setTunnelUrl(null);
						setActiveUrlTab('local');
					}
				} else if (wasRunning) {
					setTunnelStatus('connected');
				}
				return result.success ? null : (result.error ?? 'Failed to save the tunnel');
			} catch (error) {
				logger.error('[saveNamedTunnel] Failed to save the named tunnel:', undefined, error);
				if (wasRunning) setTunnelStatus('connected');
				return error instanceof Error ? error.message : 'Failed to save the tunnel';
			}
		},
		[tunnelStatus]
	);

	const changeStableLink = useCallback(async (action: StableLinkAction): Promise<string | null> => {
		try {
			const result = await window.maestro.tunnel.setStableLink(action);
			setStableLink(result.stableLink);
			return result.success ? null : (result.error ?? 'Failed to change the stable link');
		} catch (error) {
			logger.error('[changeStableLink] Failed to change the stable link:', undefined, error);
			return error instanceof Error ? error.message : 'Failed to change the stable link';
		}
	}, []);

	const changeHttps = useCallback(async (change: WebHttpsChange): Promise<string | null> => {
		try {
			const result = await window.maestro.live.setHttps(change);
			setHttps(result.https);
			return result.success ? null : (result.error ?? 'Failed to change HTTPS');
		} catch (error) {
			logger.error('[changeHttps] Failed to change HTTPS:', undefined, error);
			return error instanceof Error ? error.message : 'Failed to change HTTPS';
		}
	}, []);

	return {
		// Overlay state
		liveOverlayOpen,
		setLiveOverlayOpen,
		liveOverlayRef,

		// Cloudflared state
		cloudflaredInstalled,
		cloudflaredChecked,

		// Tunnel state
		tunnelStatus,
		tunnelUrl,
		tunnelError,
		activeUrlTab,
		setActiveUrlTab,

		// Named tunnel
		namedTunnel,
		saveNamedTunnel,

		// Stable link
		stableLink,
		changeStableLink,

		// HTTPS
		https,
		changeHttps,

		// Copy flash state
		copyFlash,
		setCopyFlash,

		// Handlers
		handleTunnelToggle,
		restartTunnel,
	};
}
