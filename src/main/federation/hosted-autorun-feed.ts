/**
 * A hosted agent's Auto Run, as this desktop's own clients read it.
 *
 * A local or SSH agent's run is renderer-owned, and the renderer hands every frame of it to the web
 * server (`web:broadcastAutoRunState`): that record is what `maestro-cli auto-run-status` and every
 * browser client read. A hosted agent's run is the host's. The renderer draws it from the peer
 * mirror and never broadcasts it, so the CLI answered "No Auto Run is active" while the host ran it
 * (2026-12-21). This feeds the host's frames, which the mirror already holds, into the same record
 * under the agent's id here.
 */

import { findLiftedAgent } from '../../shared/maestro-lib/agents/lift-pointer';
import type { MirrorPush } from '../../shared/maestro-lib/client/peer-mirror';
import type { AutoRunBroadcastState } from '../../shared/autoRunBroadcast';

/** Where a frame goes: `WebServer.broadcastAutoRunState()`, which records it and tells clients. */
export type HostedAutoRunSink = (sessionId: string, state: AutoRunBroadcastState | null) => void;

/** Feed one mirror push into the web server's run record when it is a hosted record's run frame. */
export function feedHostedAutoRunToLiveState(
	push: MirrorPush,
	readAgents: () => readonly { id: string; liftedTo?: unknown }[],
	sink: HostedAutoRunSink | null,
	remoteId?: string
): void {
	if (!sink || push.event.type !== 'agent.autorun') return;
	const local = findLiftedAgent(readAgents(), push.peerId, push.event.agentId, remoteId);
	if (!local) return;
	sink(local.id, push.event.state);
}
