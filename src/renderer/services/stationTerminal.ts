/**
 * stationTerminal - why an agent on a paired (Zero-SSH) station gets no terminal tab.
 *
 * This side has no client for a shell on a paired host yet, and a shell started here would be on
 * the wrong computer. So every path that would create a terminal tab asks here first: a tab that
 * can never start is worse than no tab. The design for a real one is in
 * `docs/agent-guides/FEDERATION.md` ("Terminals on a paired station").
 */

import { pairedStationOf } from '../hooks/federation/usePairedStation';
import { notifyToast } from '../stores/notificationStore';
import type { ExecutionTargetSessionLike } from '../../shared/executionTarget';

/** The refusal, naming the host, or null when the agent can have a terminal. */
export function stationTerminalRefusal(session: ExecutionTargetSessionLike): string | null {
	const station = pairedStationOf(session);
	if (!station) return null;
	return `This agent runs on ${station.name}, which is paired with this computer without SSH. Maestro cannot open a terminal over a pairing yet. Open one on ${station.name} itself.`;
}

/**
 * Tell the user why no terminal opened. Returns true when it was refused. It answers a key the user
 * just pressed, so it shows even when toasts are off.
 */
export function refuseStationTerminal(session: ExecutionTargetSessionLike): boolean {
	const message = stationTerminalRefusal(session);
	if (!message) return false;
	notifyToast({
		color: 'yellow',
		title: 'No terminal for this agent',
		message,
		showWhenToastsOff: true,
	});
	return true;
}
