/**
 * usePairedStation - the paired (Zero-SSH) station an agent runs on, for a surface that must name it.
 *
 * Null for a local agent and for one reached over SSH. A paired station takes turns, not shells:
 * nothing on this computer can run a login or an install there, so a dialog that would open a
 * terminal shows `<HostCommand>` with this name instead, and a new terminal tab is refused
 * (`src/renderer/services/stationTerminal.ts`, which reads it outside React).
 */

import {
	pairedStationRemoteIdOf,
	type ExecutionTargetSessionLike,
} from '../../../shared/executionTarget';
import { peerOfHostedPointer, readLiftedTo } from '../../../shared/maestro-lib/agents/lift-pointer';
import { usePeerMirrorStore, type PeerMirrorState } from '../../stores/peerMirrorStore';

export interface PairedStation {
	remoteId: string;
	/** The name the station gives itself, or the peer id its agent's record holds. */
	name: string;
}

function stationNameIn(
	peers: PeerMirrorState['peers'],
	session: ExecutionTargetSessionLike
): string | undefined {
	const remoteId = pairedStationRemoteIdOf(session);
	const pointer = readLiftedTo(session.liftedTo);
	return remoteId && pointer ? peerOfHostedPointer(pointer, peers, remoteId)?.name : undefined;
}

function toStation(
	session: ExecutionTargetSessionLike,
	name: string | undefined
): PairedStation | null {
	const remoteId = pairedStationRemoteIdOf(session);
	if (!remoteId) return null;
	return { remoteId, name: name || readLiftedTo(session.liftedTo)?.peer || 'the host' };
}

/** The same answer outside React, read once. */
export function pairedStationOf(session: ExecutionTargetSessionLike): PairedStation | null {
	return toStation(session, stationNameIn(usePeerMirrorStore.getState().peers, session));
}

export function usePairedStation(session: ExecutionTargetSessionLike): PairedStation | null {
	return toStation(
		session,
		usePeerMirrorStore((s) => stationNameIn(s.peers, session))
	);
}
