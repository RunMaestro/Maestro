/**
 * Whether a tab's failed message is going to be sent again without the user: by this app's own
 * Agent Resilience, or, for a hosted agent, by its host's. The host's retry has no record in the
 * local `retryStore`, so a surface that asks only that store tells the user to send a message the
 * host is about to send itself.
 */

import { hostedTargetOf } from '../../services/hostedTurns';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import { useTabHasActiveOutage } from '../../stores/retryStore';
import { selectSessionById, useSessionStore } from '../../stores/sessionStore';

/** Whether the host of a hosted agent holds this tab's failed turn for its own retry. */
export function useHostRetriesTab(sessionId: string, tabId: string): boolean {
	const liftedTo = useSessionStore((s) => selectSessionById(sessionId)(s)?.liftedTo);
	// Subscribed for the host's updates; `hostedTargetOf()` reads the same store.
	return usePeerMirrorStore(() =>
		liftedTo
			? hostedTargetOf({ liftedTo })?.agent?.aiTabs?.find((tab) => tab.id === tabId)
					?.retryPending === true
			: false
	);
}

export function useTabRetrying(sessionId: string, tabId: string): boolean {
	const here = useTabHasActiveOutage(sessionId, tabId);
	const onHost = useHostRetriesTab(sessionId, tabId);
	return here || onHost;
}
