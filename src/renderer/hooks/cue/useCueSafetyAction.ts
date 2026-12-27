/**
 * One Cue safety action at a time: marks it busy under a key, and keeps its
 * failure message for the surface that ran it. Shared by the Dashboard's held
 * items and the Safety tab.
 */

import { useCallback, useState } from 'react';

export interface UseCueSafetyActionReturn {
	busyKey: string | null;
	actionError: string | null;
	setActionError: (message: string | null) => void;
	runAction: (key: string, failureMessage: string, action: () => Promise<unknown>) => Promise<void>;
}

export function useCueSafetyAction(): UseCueSafetyActionReturn {
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);

	const runAction = useCallback(
		async (key: string, failureMessage: string, action: () => Promise<unknown>) => {
			setBusyKey(key);
			setActionError(null);
			try {
				await action();
			} catch (err) {
				setActionError(err instanceof Error ? err.message : failureMessage);
			} finally {
				setBusyKey(null);
			}
		},
		[]
	);

	return { busyKey, actionError, setActionError, runAction };
}
