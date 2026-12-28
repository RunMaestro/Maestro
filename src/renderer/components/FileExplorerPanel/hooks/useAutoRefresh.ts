import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { Session } from '../../../types';
import type { FileTreeChanges } from '../../../utils/fileExplorer';
import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import { useEventListener } from '../../../hooks/utils/useEventListener';
import { useUIStore } from '../../../stores/uiStore';
import {
	isBridgeTransportReady,
	isExpectedBridgeError,
	WEB_BRIDGE_STATE_EVENT,
} from '../../../../shared/bridgeError';

/** Seconds between automatic Files panel refreshes when an agent has not chosen one. */
export const DEFAULT_FILE_TREE_AUTO_REFRESH_SECONDS = 180;

/**
 * How often an agent's Files panel re-reads its directory, in seconds (0 is off).
 * One rule for every agent: a local, an SSH, and a hosted agent all refresh on
 * this timer. No mode has a file watcher, so none sees a change sooner.
 */
export function fileTreeAutoRefreshSeconds(
	session: Pick<Session, 'fileTreeAutoRefreshInterval'>
): number {
	return session.fileTreeAutoRefreshInterval ?? DEFAULT_FILE_TREE_AUTO_REFRESH_SECONDS;
}

interface UseAutoRefreshArgs {
	sessionId: string;
	autoRefreshInterval: number;
	refreshFileTree: (
		sessionId: string,
		options?: { maxEntriesOverride?: number }
	) => Promise<FileTreeChanges | undefined>;
	onAutoRefreshChange?: (interval: number) => void;
	onShowFlash?: (message: string) => void;
	setSessions: Dispatch<SetStateAction<Session[]>>;
}

interface UseAutoRefreshResult {
	isRefreshing: boolean;
	overlayOpen: boolean;
	overlayPosition: { top: number; left: number } | null;
	refreshButtonRef: React.RefObject<HTMLButtonElement>;
	handleRefresh: () => Promise<void>;
	handleRefreshMouseEnter: () => void;
	handleRefreshMouseLeave: () => void;
	handleOverlayMouseEnter: () => void;
	handleOverlayMouseLeave: () => void;
	handleIntervalSelect: (interval: number) => void;
}

export function useAutoRefresh({
	sessionId,
	autoRefreshInterval,
	refreshFileTree,
	onAutoRefreshChange,
	onShowFlash,
}: UseAutoRefreshArgs): UseAutoRefreshResult {
	const [isRefreshing, setIsRefreshing] = useState(false);
	const [overlayOpen, setOverlayOpen] = useState(false);
	const [overlayPosition, setOverlayPosition] = useState<{ top: number; left: number } | null>(
		null
	);

	const refreshButtonRef = useRef<HTMLButtonElement>(null);
	const hoverTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const isOverOverlayRef = useRef(false);
	const autoRefreshTimerRef = useRef<NodeJS.Timeout | null>(null);
	const autoRefreshSpinTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const autoRefreshInFlightRef = useRef(false);
	const lastRefreshAtRef = useRef<number>(Date.now());
	const rightPanelOpen = useUIStore((s) => s.rightPanelOpen);
	const [isDocumentHidden, setIsDocumentHidden] = useState(
		() => typeof document !== 'undefined' && document.hidden
	);

	useEffect(() => {
		if (typeof document === 'undefined') return;
		const onVisibilityChange = () => {
			setIsDocumentHidden(document.hidden);
		};
		document.addEventListener('visibilitychange', onVisibilityChange);
		return () => document.removeEventListener('visibilitychange', onVisibilityChange);
	}, []);

	// Use refs to avoid recreating the timer when callbacks change
	const refreshFileTreeRef = useRef(refreshFileTree);
	const sessionIdRef = useRef(sessionId);

	useEffect(() => {
		refreshFileTreeRef.current = refreshFileTree;
	}, [refreshFileTree]);

	useEffect(() => {
		sessionIdRef.current = sessionId;
	}, [sessionId]);

	// Handle refresh with animation and flash notification
	const handleRefresh = useCallback(async () => {
		if (!isBridgeTransportReady()) return;
		lastRefreshAtRef.current = Date.now();
		setIsRefreshing(true);

		try {
			const changes = await refreshFileTree(sessionId);

			if (changes && onShowFlash) {
				const message =
					changes.totalChanges === 0
						? 'No changes detected'
						: `Detected ${changes.totalChanges} change${changes.totalChanges === 1 ? '' : 's'}`;
				onShowFlash(message);
			}
		} catch (error) {
			if (!isExpectedBridgeError(error)) {
				logger.error('[FileExplorer] Refresh failed:', undefined, error);
				captureException(error, { extra: { sessionId, operation: 'fileExplorer.refresh' } });
				onShowFlash?.('File refresh failed');
			}
		} finally {
			// Keep spinner visible for at least 500ms for visual feedback
			setTimeout(() => setIsRefreshing(false), 500);
		}
	}, [refreshFileTree, sessionId, onShowFlash]);

	/** Refresh the latest session once, sharing the timer/reconnect overlap guard. */
	const autoRefresh = useCallback(async () => {
		// Skip if a previous auto-refresh is still in flight
		if (autoRefreshInFlightRef.current || !isBridgeTransportReady()) return;
		autoRefreshInFlightRef.current = true;
		lastRefreshAtRef.current = Date.now();

		// Brief spin animation so user can see auto-refresh is active
		setIsRefreshing(true);
		try {
			await refreshFileTreeRef.current(sessionIdRef.current);
		} catch (error) {
			if (isExpectedBridgeError(error)) return;
			logger.error('[FileExplorer] Auto-refresh failed:', undefined, error);
			captureException(error, {
				extra: {
					sessionId: sessionIdRef.current,
					operation: 'fileExplorer.autoRefresh',
				},
			});
		} finally {
			autoRefreshSpinTimeoutRef.current = setTimeout(() => {
				setIsRefreshing(false);
				autoRefreshInFlightRef.current = false;
			}, 500);
		}
	}, []);
	const shouldPoll = autoRefreshInterval > 0 && rightPanelOpen && !isDocumentHidden;

	useEventListener(WEB_BRIDGE_STATE_EVENT, () => void autoRefresh(), {
		enabled: shouldPoll,
	});

	// Auto-refresh timer - pauses when the window is hidden or the right panel
	// is closed, and performs a catch-up refresh on return if overdue.
	const wasPollingRef = useRef(shouldPoll);
	useEffect(() => {
		if (autoRefreshTimerRef.current) {
			clearInterval(autoRefreshTimerRef.current);
			autoRefreshTimerRef.current = null;
		}

		const wasPolling = wasPollingRef.current;
		wasPollingRef.current = shouldPoll;

		if (shouldPoll) {
			const intervalMs = autoRefreshInterval * 1000;
			if (!wasPolling && Date.now() - lastRefreshAtRef.current >= intervalMs) {
				void autoRefresh();
			}
			autoRefreshTimerRef.current = setInterval(() => void autoRefresh(), intervalMs);
		}

		return () => {
			if (autoRefreshTimerRef.current) {
				clearInterval(autoRefreshTimerRef.current);
				autoRefreshTimerRef.current = null;
			}
			if (autoRefreshSpinTimeoutRef.current) {
				clearTimeout(autoRefreshSpinTimeoutRef.current);
				autoRefreshSpinTimeoutRef.current = null;
			}
			autoRefreshInFlightRef.current = false;
		};
	}, [autoRefreshInterval, autoRefresh, shouldPoll]);

	// Hover handlers for refresh button overlay
	const handleRefreshMouseEnter = useCallback(() => {
		hoverTimeoutRef.current = setTimeout(() => {
			if (refreshButtonRef.current) {
				const rect = refreshButtonRef.current.getBoundingClientRect();
				setOverlayPosition({ top: rect.bottom + 4, left: rect.right });
			}
			setOverlayOpen(true);
		}, 400);
	}, []);

	const handleRefreshMouseLeave = useCallback(() => {
		if (hoverTimeoutRef.current) {
			clearTimeout(hoverTimeoutRef.current);
			hoverTimeoutRef.current = null;
		}
		// Delay closing to allow mouse to reach overlay
		hoverTimeoutRef.current = setTimeout(() => {
			if (!isOverOverlayRef.current) {
				setOverlayOpen(false);
			}
		}, 100);
	}, []);

	const handleOverlayMouseEnter = useCallback(() => {
		isOverOverlayRef.current = true;
		if (hoverTimeoutRef.current) {
			clearTimeout(hoverTimeoutRef.current);
			hoverTimeoutRef.current = null;
		}
	}, []);

	const handleOverlayMouseLeave = useCallback(() => {
		isOverOverlayRef.current = false;
		setOverlayOpen(false);
	}, []);

	const handleIntervalSelect = useCallback(
		(interval: number) => {
			onAutoRefreshChange?.(interval);
			setOverlayOpen(false);
		},
		[onAutoRefreshChange]
	);

	return {
		isRefreshing,
		overlayOpen,
		overlayPosition,
		refreshButtonRef,
		handleRefresh,
		handleRefreshMouseEnter,
		handleRefreshMouseLeave,
		handleOverlayMouseEnter,
		handleOverlayMouseLeave,
		handleIntervalSelect,
	};
}
