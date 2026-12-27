import { useCallback, useEffect, useRef, useState } from 'react';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { useStableCallback } from './useStableCallback';

export interface OnDemandRead<T> {
	/** The last read that worked. A later failure keeps it, so a surface can say so. */
	snapshot: { value: T; loadedAt: number } | null;
	loading: boolean;
	error: string | null;
	read: () => Promise<void>;
}

/**
 * A read that happens when the user asks and at no other time: no fetch on
 * mount, no timer, no cache. A newer read or an unmount drops the answer of an
 * older one. For data a surface loads by itself, use `useCachedResource`.
 */
export function useOnDemandRead<T>(load: () => Promise<T>): OnDemandRead<T> {
	const [snapshot, setSnapshot] = useState<OnDemandRead<T>['snapshot']>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const request = useRef(0);
	const latestLoad = useStableCallback(load);
	useEffect(
		() => () => {
			request.current++;
		},
		[]
	);
	const read = useCallback(async () => {
		const current = ++request.current;
		setLoading(true);
		try {
			const value = await latestLoad();
			if (current !== request.current) return;
			setSnapshot({ value, loadedAt: Date.now() });
			setError(null);
		} catch (reason) {
			if (current === request.current) setError(ipcErrorMessage(reason));
		} finally {
			if (current === request.current) setLoading(false);
		}
	}, [latestLoad]);
	return { snapshot, loading, error, read };
}
