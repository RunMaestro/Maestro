/**
 * Ask for a sign-in here when an agent that lives only on a Federation host fails on expired
 * credentials.
 *
 * The host raises its own sign-in dialog, but on its own screen, and a host is often a machine
 * nobody looks at: the login then stays expired until a turn sent from here stalls on it. An agent
 * with a record on this computer is reported by `syncHostedAgents()`. The host's other agents have
 * none, yet they share its credential store, so their failure is the first sign that every agent
 * there is stopped.
 *
 * It reads the turn event as it arrives, not the mirror's live turn: the end of the turn drops that
 * right after the error.
 */

import type { MirroredPeer, MirrorPush } from '../../shared/maestro-lib/client/peer-mirror';
import type { AgentRecord } from '../../shared/maestro-lib/store/records';
import { getProviderProfileConfig } from '../../shared/providerProfiles';
import type { ToolType } from '../../shared/types';
import { reportAuthFailure } from '../stores/authOutageStore';
import { useModalStore, type ReauthHost } from '../stores/modalStore';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import { hostedRecordIdOf } from './hostedAgentSync';

/** When each tab's last reported failure happened: a reconnect can deliver the same one again. */
const reported = new Map<string, number>();

/**
 * Where the login for a host's own agent runs: on that host, with that agent's account. Of the env
 * the host reports, only the variable that names the account reaches the shell (`hostEnv`).
 */
function hostLoginTarget(peer: MirroredPeer, agent: AgentRecord): ReauthHost {
	const accountVar = getProviderProfileConfig(agent.toolType)?.envVar;
	const account = accountVar ? agent.customEnvVars?.[accountVar] : undefined;
	return {
		id: agent.id,
		name: agent.name,
		toolType: agent.toolType as ToolType,
		cwd: agent.cwd ?? '',
		projectRoot: agent.projectRoot ?? agent.cwd ?? '',
		customEnvVars: accountVar && account ? { [accountVar]: account } : undefined,
		hostEnv: {
			...Object.fromEntries((agent.customEnvVarsWithheld ?? []).map((key) => [key, 'withheld'])),
			...agent.customEnvVars,
		},
		customPath: agent.customPath,
		sessionSshRemoteConfig: { enabled: true, remoteId: peer.remoteId },
		sshRemoteId: undefined,
		remoteCwd: undefined,
		// Names a paired station in the dialog. Nothing is moved: the agent has always been there.
		liftedTo: { peer: peer.peerId, agentId: agent.id, at: 0, hostRemoteId: peer.remoteId },
		onHost: peer.name,
	};
}

/** Open the sign-in dialog when `push` is a live sign-in failure of an agent only its host knows. */
export function noteHostSignInFailure({ peerId, event }: MirrorPush): void {
	if (event.type !== 'turn' || event.event.kind !== 'error') return;
	const { error } = event.event;
	if (error.type !== 'auth_expired') return;
	if (hostedRecordIdOf(peerId, event.agentId)) return;
	const peer = usePeerMirrorStore.getState().peers[peerId];
	const agent = peer?.agents.find((candidate) => candidate.id === event.agentId);
	if (!peer || !agent) return;

	const key = `${peerId}\u0000${agent.id}\u0000${event.tabId}`;
	if (reported.get(key) === error.timestamp) return;
	reported.set(key, error.timestamp);

	const { opened, providerKey } = reportAuthFailure({
		sessionId: agent.id,
		message: error.message,
		tabId: event.tabId,
		hostAgent: hostLoginTarget(peer, agent),
	});
	if (opened && providerKey) useModalStore.getState().openModal('reauth', { providerKey });
}
