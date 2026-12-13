/**
 * useBridgeRecoverableQuery - Shared bridge-recoverable async query hook for
 * OMP Workbench modals (`OmpStackModal`, `OmpImportSessionsModal`,
 * `OmpSessionTreeModal`, `OmpScratchpadLauncherModal`).
 *
 * Encapsulates:
 * - `AbortController` cancellation on modal close / unmount / refetch
 * - Request counter guard so late responses cannot overwrite newer results
 * - `withBridgeReadRecovery` retry wrapper
 * - Automatic retry when `WEB_BRIDGE_STATE_EVENT` reports the bridge transport
 *   back online (exposed standalone as `useBridgeReconnectRetry` for store-backed
 *   loaders like `OmpStackModal`)
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
	formatUserFacingBridgeError,
	isBridgeRecoverableReadError,
	isBridgeTransportReady,
	WEB_BRIDGE_STATE_EVENT,
	withBridgeReadRecovery,
} from '../../../shared/bridgeError';
import { useStableCallback } from '../../hooks/utils/useStableCallback';

/**
 * Invoke `onRetry` when the web bridge transport is ready (either immediately
 * if already ready, or on the next `WEB_BRIDGE_STATE_EVENT`). Set `eventOnly`
 * to wait strictly for a subsequent `WEB_BRIDGE_STATE_EVENT` so callers that
 * retry non-bridge errors do not spin in an immediate loop while online.
 */
export function useBridgeReconnectRetry(
	enabled: boolean,
	onRetry: () => void,
	eventOnly = false
): void {
	const retryStable = useStableCallback(onRetry);

	useEffect(() => {
		if (!enabled) return;
		if (!eventOnly && isBridgeTransportReady()) {
			retryStable();
			return;
		}
		const onBridgeState = () => {
			if (isBridgeTransportReady()) {
				retryStable();
			}
		};
		window.addEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
		return () => window.removeEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
	}, [enabled, retryStable, eventOnly]);
}

export interface UseBridgeRecoverableQueryOptions<T> {
	/** Query only runs while `enabled` is true; disabling aborts any in-flight request. */
	enabled: boolean;
	/** Dependency key that triggers a fresh fetch whenever it changes while enabled. */
	queryKey: string;
	/** Initial/fallback value used before first load and on error. */
	initialData: T;
	/** Async bridge reader wrapped in `withBridgeReadRecovery`. */
	fetcher: () => Promise<T>;
	/** Fallback user-facing message when an error cannot be formatted more specifically. */
	errorFallback: string;
	/** Optional side effect invoked with the fresh result when a fetch succeeds. */
	onSuccess?: (data: T) => void;
	/** When true, treat any error (not just bridge-recoverable ones) as eligible for reconnect retry. */
	retryAnyErrorOnReconnect?: boolean;
}

export interface UseBridgeRecoverableQueryReturn<T> {
	data: T;
	setData: React.Dispatch<React.SetStateAction<T>>;
	loading: boolean;
	error: string | null;
	setError: React.Dispatch<React.SetStateAction<string | null>>;
	waitingForReconnect: boolean;
	refetch: () => Promise<void>;
}

export function useBridgeRecoverableQuery<T>({
	enabled,
	queryKey,
	initialData,
	fetcher,
	errorFallback,
	onSuccess,
	retryAnyErrorOnReconnect = false,
}: UseBridgeRecoverableQueryOptions<T>): UseBridgeRecoverableQueryReturn<T> {
	const [data, setData] = useState<T>(initialData);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [waitingForReconnect, setWaitingForReconnect] = useState(false);

	const requestCounterRef = useRef(0);
	const abortRef = useRef<AbortController | null>(null);
	const initialDataRef = useRef(initialData);
	initialDataRef.current = initialData;

	const fetcherStable = useStableCallback(fetcher);
	const onSuccessStable = useStableCallback((value: T) => onSuccess?.(value));

	const refetch = useCallback(async () => {
		abortRef.current?.abort();
		const controller = new AbortController();
		abortRef.current = controller;
		const reqId = ++requestCounterRef.current;

		setLoading(true);
		setWaitingForReconnect(false);
		setError(null);
		try {
			const result = await withBridgeReadRecovery(() => fetcherStable(), {
				signal: controller.signal,
			});
			if (controller.signal.aborted || requestCounterRef.current !== reqId) return;
			setData(result);
			setWaitingForReconnect(false);
			onSuccessStable(result);
		} catch (err) {
			if (controller.signal.aborted || requestCounterRef.current !== reqId) return;
			setData(initialDataRef.current);
			setWaitingForReconnect(retryAnyErrorOnReconnect || isBridgeRecoverableReadError(err));
			setError(formatUserFacingBridgeError(err, errorFallback));
		} finally {
			if (!controller.signal.aborted && requestCounterRef.current === reqId) {
				setLoading(false);
			}
		}
	}, [fetcherStable, onSuccessStable, errorFallback, retryAnyErrorOnReconnect]);

	useEffect(() => {
		if (!enabled) {
			abortRef.current?.abort();
			return;
		}
		void refetch();
		return () => {
			abortRef.current?.abort();
		};
	}, [enabled, queryKey, refetch]);

	useBridgeReconnectRetry(
		enabled && waitingForReconnect,
		() => {
			void refetch();
		},
		retryAnyErrorOnReconnect
	);

	return {
		data,
		setData,
		loading,
		error,
		setError,
		waitingForReconnect,
		refetch,
	};
}
