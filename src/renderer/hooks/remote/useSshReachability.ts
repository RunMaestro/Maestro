import { useEffect } from 'react';

import { useSshOutageStore } from '../../stores/sshOutageStore';
import { logger } from '../../utils/logger';

/**
 * Keep `sshOutageStore` in step with the main process's reachability tracker.
 *
 * Mount once per client. It loads the remotes already down (a window opened
 * mid-outage missed the push), then applies every transition. A recovery
 * clears the outage dialog and banner without a toast: on a tunnelled link the
 * toast fired for blips the user never felt. The main process logs each
 * recovery instead.
 */
export function useSshReachability(): void {
	useEffect(() => {
		let mounted = true;
		const api = window.maestro?.sshRemote;
		if (!api?.onReachability) return;

		api
			.getReachability()
			.then((result) => {
				if (mounted && result.success && result.unreachable) {
					useSshOutageStore.getState().hydrate(result.unreachable);
				}
			})
			.catch((error) => {
				logger.warn('[useSshReachability] Failed to load SSH reachability', undefined, error);
			});

		const unsubscribe = api.onReachability((event) => {
			useSshOutageStore.getState().applyReachability(event);
		});

		return () => {
			mounted = false;
			unsubscribe();
		};
	}, []);
}
