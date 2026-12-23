/**
 * usePairedStation - the paired (Zero-SSH) station an agent runs on, for a dialog that must name it.
 *
 * Null for a local agent and for one reached over SSH. A paired station takes turns, not shells:
 * nothing on this computer can run a login or an install there, so a dialog that would open a
 * terminal shows `<HostCommand>` with this name instead.
 */

import {
	pairedStationRemoteIdOf,
	type ExecutionTargetSessionLike,
} from '../../../shared/executionTarget';
import { peerOfHostedPointer, readLiftedTo } from '../../../shared/maestro-lib/agents/lift-pointer';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';

export interface PairedStation {
	remoteId: string;
	/** The name the station gives itself, or the peer id its agent's record holds. */
	name: string;
}

export function usePairedStation(session: ExecutionTargetSessionLike): PairedStation | null {
	const remoteId = pairedStationRemoteIdOf(session);
	const pointer = readLiftedTo(session.liftedTo);
	const name = usePeerMirrorStore((s) =>
		remoteId && pointer ? peerOfHostedPointer(pointer, s.peers, remoteId)?.name : undefined
	);
	return remoteId ? { remoteId, name: name || pointer?.peer || 'the host' } : null;
}
