import { useState, useEffect } from 'react';
import type { GhCliStatus } from '../../types';

export interface UseGhCliStatusOptions {
	enabled: boolean;
	sshRemoteId?: string;
}

/**
 * Checks whether the GitHub CLI (`gh`) is installed and authenticated whenever
 * `enabled` is true. Cancels stale updates if unmounted or re-triggered before
 * the IPC call settles.
 */
export function useGhCliStatus({
	enabled,
	sshRemoteId,
}: UseGhCliStatusOptions): GhCliStatus | null {
	const [status, setStatus] = useState<GhCliStatus | null>(null);

	useEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		const promise =
			sshRemoteId !== undefined
				? window.maestro.git.checkGhCli(undefined, sshRemoteId)
				: window.maestro.git.checkGhCli();
		promise
			.then((result) => {
				if (!cancelled) setStatus(result);
			})
			.catch(() => {
				if (!cancelled) setStatus({ installed: false, authenticated: false });
			});
		return () => {
			cancelled = true;
		};
	}, [enabled, sshRemoteId]);

	return status;
}
