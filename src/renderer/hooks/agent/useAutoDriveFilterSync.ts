import { useEffect } from 'react';

import { useIsLifecycleOwner } from '../../contexts/WindowContext';
import { followAutoDriveInstructions } from '../../services/autoDriveFilter';
import { useSessionStore } from '../../stores/sessionStore';

/**
 * Keep a filter written for every agent's Auto Drive instructions. Mount once,
 * in the app shell; only the window that owns app-wide effects does the work.
 */
export function useAutoDriveFilterSync(): void {
	const isLifecycleOwner = useIsLifecycleOwner();
	const sessionsReadOk = useSessionStore((s) => s.sessionsReadOk);

	useEffect(() => {
		if (!isLifecycleOwner || !sessionsReadOk) return;
		return followAutoDriveInstructions();
	}, [isLifecycleOwner, sessionsReadOk]);
}
