import { useEffect } from 'react';

import { cutTurnUndecided } from '../../services/hostedLinkLoss';
import { retryConnectionOutagesNow } from '../../stores/retryStore';
import { useSessionStore } from '../../stores/sessionStore';
import { agentsStoppedBy, useSshOutageStore } from '../../stores/sshOutageStore';
import { logger } from '../../utils/logger';

/**
 * Keep `sshOutageStore` in step with the main process's reachability tracker.
 *
 * The same for an SSH outage and a hosted agent's host outage (`cause: 'host'`): one store and
 * one dialog.
 *
 * Mount once per client. It loads the remotes already down (a window opened
 * mid-outage missed the push), then applies every transition. A recovery
 * clears the outage dialog and banner without a toast: on a tunnelled link the
 * toast fired for blips the user never felt. The main process logs each
 * recovery instead. A Federation reset drops every host outage.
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
			// The link is back: a message kept for it goes now, not at the end of its backoff, for an
			// SSH agent and a hosted one alike. Each window fires only the retries it holds.
			if (event.reachable && !event.cleared) {
				const sessions = useSessionStore.getState().sessions;
				// A hosted tab whose cut turn the host has yet to settle fires from that decision.
				retryConnectionOutagesNow(
					new Set(agentsStoppedBy(sessions, event).map((session) => session.id)),
					cutTurnUndecided
				);
			}
		});

		// The Federation mirror stopped: no host reports from here on, so no host outage stays open.
		const offFederationReset = window.maestro?.federation?.onReset?.(() => {
			useSshOutageStore.getState().dropHostOutages();
		});

		return () => {
			mounted = false;
			unsubscribe();
			offFederationReset?.();
		};
	}, []);
}
