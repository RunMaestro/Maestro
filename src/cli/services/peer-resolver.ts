// `peer:agent` addressing for maestro-cli (Federation over SSH, #1716).
//
// A peer is an SSH remote with `federation` on and a running `maestro-cli host`. Its id is the
// remote's name, or the remote's id when two remotes share that name. A target names a peer's
// agent as `peer:agentId` or `peer:agentName`, split on the FIRST colon, so an agent name with a
// colon in it still reaches the host whole.
//
// The colon is safe as a separator because a local agent ID never contains one: every agent ID
// comes from `generateId()` (`crypto.randomUUID()`) or `generateUUID()`, and both produce only hex
// digits and dashes. A local agent NAME can contain a colon ("Maestro: rc"), so a target that
// still resolves to a local agent stays local, and a target without a colon never reaches this
// module's peer path at all: today's local behavior, byte for byte.
//
// The host is the only source of truth. Its agents are never written to the local agent store, and
// nothing here queues or replays: a peer that is down is an error that names the fix.

import { BridgeConnection } from '../../shared/maestro-lib/client/bridge-connection';
import type { ClientError, MaestroClient } from '../../shared/maestro-lib/client/types';
import { createWsMaestroClient } from '../../shared/maestro-lib/client/ws-client';
import {
	getSshForwardManager,
	type ForwardedHostEndpoint,
	type SshForwardLease,
} from '../../shared/maestro-lib/client/ssh-forward';
import {
	PeerConnectError,
	connectPeerClient,
	federationOffMessage,
	federationPeersOf,
	peerAttachError,
	peerForwardError,
	peerIdFor,
	watchPeerConnection,
	type FederationPeer,
	type PeerClient,
} from '../../shared/maestro-lib/client/peer-connection';
import {
	hostedAgentsEnabled,
	hostedPointer,
	hostedTurnTargetRefusal,
	peerAgentRef,
} from '../../shared/maestro-lib/agents/lift-pointer';
import type { AITabRecord, AgentRecord } from '../../shared/maestro-lib/store/records';
import type { SshRemoteConfig } from '../../shared/types';
import { isFederationRemote } from '../../shared/federationRemote';
import { ExitCode } from '../exit-codes';
import { readSettings, readSshRemotes, resolveAgentId, resolveSshRemoteId } from './storage';
import { ACTIVE_TAB_KEYWORD, matchTabId } from './session-command';

/** A `peer:agent` target, split on its first colon. */
export interface PeerTarget {
	peer: string;
	/** An agent id, id prefix, or name on the peer's host. */
	agent: string;
	/** A station pointer binds both the SSH remote and the host agent by exact ID. */
	remoteId?: string;
}

export type PeerErrorCode =
	/** No SSH remote by that name or id. */
	| 'unknown-peer'
	/** More than one SSH remote matches the id prefix. */
	| 'ambiguous-peer'
	/** The SSH remote opted out of Federation, so Maestro never dials it. */
	| 'federation-off'
	/** The remote has no usable `maestro-cli`. */
	| 'not-installed'
	/** The remote's `maestro-cli` predates the host verbs. */
	| 'outdated'
	/** The CLI is there, but no host is running. */
	| 'host-down'
	/** The SSH forward could not be opened. */
	| 'forward-failed'
	/** The forward is up, but the host's bridge did not attach. */
	| 'connect-failed'
	/** The paired device credential was revoked or is no longer authorized. */
	| 'pairing-revoked'
	/** The host has no such agent, or the name matches more than one. */
	| 'agent-not-found'
	/** The connection to the host dropped during a call, or mid-turn. Nothing is retried. */
	| 'connection-lost'
	/** The host answered a call with a failure of its own. */
	| 'host-failed';

/** A failure to reach a peer or its agent. The message names the peer and the fix. */
export class PeerResolveError extends Error {
	readonly code: PeerErrorCode;
	readonly exitCode: ExitCode;
	/** The peer as the caller typed it, when the failure is about one. */
	readonly peer?: string;
	constructor(code: PeerErrorCode, message: string, exitCode: ExitCode, peer?: string) {
		super(message);
		this.name = 'PeerResolveError';
		this.code = code;
		this.exitCode = exitCode;
		this.peer = peer;
	}
}

/** A live connection to a peer's host. `release()` closes the client and drops the forward. */
export interface PeerConnection {
	/** The peer id to show: the remote's name, or its id when the name is shared. */
	peer: string;
	remote: SshRemoteConfig;
	client: MaestroClient;
	/** The forward the client rides. `state()` tells a dropped forward from a stopped host. */
	lease: SshForwardLease;
	/**
	 * Run `action` on a raw bridge connection to the same host, for the verbs that send a bridge
	 * message as it stands (`dispatch`, `ask`) and read its reply the way they read a local one.
	 * The connection is closed when `action` settles. A failure to attach is a `PeerResolveError`;
	 * a failure inside `action` (a dropped socket, a timeout) is thrown as the bridge threw it.
	 */
	withBridge<T>(action: (bridge: BridgeConnection) => Promise<T>): Promise<T>;
	/** Safe to call twice. */
	release(): Promise<void>;
}

/** A peer connection plus the host's agent the target named. */
export interface ResolvedPeerAgent extends PeerConnection {
	agent: AgentRecord;
}

/** How a target should be handled. */
export type AgentTargetRoute = { kind: 'local' } | { kind: 'peer'; target: PeerTarget };

/** What the resolver needs from the world, so a test can stand in for it. */
export interface PeerResolverDeps {
	readRemotes(): SshRemoteConfig[];
	resolveRemoteId(ref: string): string;
	/** Does `target` name a LOCAL agent? Default: `resolveAgentId()` succeeds. */
	isLocalAgent(target: string): boolean;
	acquireForward(remote: SshRemoteConfig): SshForwardLease;
	createClient(endpoint: () => Promise<ForwardedHostEndpoint>): MaestroClient;
	createBridge(endpoint: ForwardedHostEndpoint): BridgeConnection;
}

// Every default reads its dependency when called, never at import: a command that imports this
// module for its no-colon fast path must not touch the store (or a test's partial store mock).
const defaultDeps: PeerResolverDeps = {
	readRemotes: () => readSshRemotes(),
	resolveRemoteId: (ref) => resolveSshRemoteId(ref),
	isLocalAgent: (target) => {
		try {
			resolveAgentId(target);
			return true;
		} catch {
			return false;
		}
	},
	acquireForward: (remote) => getSshForwardManager().acquire(remote),
	createClient: (endpoint) => createWsMaestroClient({ endpoint }),
	createBridge: (endpoint) => new BridgeConnection({ endpoint }),
};

function withDefaults(overrides: Partial<PeerResolverDeps>): PeerResolverDeps {
	return { ...defaultDeps, ...overrides };
}

/**
 * Split `peer:agent` on its FIRST colon. Null for a target with no colon, or with nothing on
 * either side of it: those are not peer targets.
 */
export function parsePeerTarget(target: string): PeerTarget | null {
	const at = target.indexOf(':');
	if (at <= 0 || at === target.length - 1) return null;
	return { peer: target.slice(0, at), agent: target.slice(at + 1) };
}

/**
 * Local or peer. A target with no colon is local without reading anything. A colon target that
 * names a local agent (a name like "Maestro: rc") stays local too.
 */
export function routeAgentTarget(
	target: string,
	overrides: Partial<PeerResolverDeps> = {}
): AgentTargetRoute {
	const parsed = parsePeerTarget(target);
	if (!parsed) return { kind: 'local' };
	const deps = withDefaults(overrides);
	if (deps.isLocalAgent(target)) return { kind: 'local' };
	return { kind: 'peer', target: parsed };
}

/**
 * The peer agent a hosted agent's local id stands for, or undefined for an agent that runs here
 * (local, SSH, or a lifted one while hosted agents are off). `send`, `dispatch` and `ask` address
 * a hosted agent by its local id the way they address a local one: they take this route, so the
 * turn runs on the host, as the desktop's own send does, instead of being refused.
 */
export function liftedPeerTarget(
	agent: { liftedTo?: unknown } | undefined,
	readHostedSetting: () => boolean = () =>
		hostedAgentsEnabled(readSettings() as Record<string, unknown>)
): PeerTarget | undefined {
	const pointer = agent ? hostedPointer(agent, readHostedSetting) : undefined;
	if (!pointer) return undefined;
	if (pointer.stationRemoteId && !readHostedSetting()) {
		throw new PeerResolveError(
			'federation-off',
			'Enable hosted agents to send to this linked Federation station.',
			ExitCode.GeneralError,
			pointer.peer
		);
	}
	const remoteId = pointer.stationRemoteId ?? pointer.hostRemoteId;
	return {
		peer: pointer.peer,
		agent: pointer.agentId,
		...(remoteId ? { remoteId } : {}),
	};
}

/** The id a peer is shown and addressed by, and a remote `--all-peers` visits (shared). */
export { peerIdFor, type FederationPeer };

/**
 * Every enabled SSH remote that has not opted out of Federation, in stored order, with its
 * peer id. Reads the store only: nothing here dials a remote.
 */
export function listFederationPeers(
	overrides: Partial<Pick<PeerResolverDeps, 'readRemotes'>> = {}
): FederationPeer[] {
	return federationPeersOf(withDefaults(overrides).readRemotes());
}

/**
 * The SSH remote `ref` names: an exact (case-insensitive) name first, then an id or id prefix,
 * like the other remote verbs.
 */
export function findPeerRemote(
	ref: string,
	overrides: Partial<Pick<PeerResolverDeps, 'readRemotes' | 'resolveRemoteId'>> = {}
): SshRemoteConfig {
	const deps = withDefaults(overrides);
	const remotes = deps.readRemotes();
	const byName = remotes.filter((r) => r.name.toLowerCase() === ref.toLowerCase());
	if (byName.length === 1) return byName[0];
	let id: string;
	try {
		id = deps.resolveRemoteId(ref);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const code: PeerErrorCode = message.startsWith('Ambiguous') ? 'ambiguous-peer' : 'unknown-peer';
		throw new PeerResolveError(code, message, ExitCode.InvalidUsage, ref);
	}
	const remote = remotes.find((r) => r.id === id);
	if (!remote) {
		throw new PeerResolveError(
			'unknown-peer',
			`SSH remote not found: ${ref}`,
			ExitCode.InvalidUsage,
			ref
		);
	}
	return remote;
}

/**
 * Why a hosted agent's turn cannot take the `peer:agent` route of `ref`, or undefined when it can:
 * outside a hosted turn, or when this host has that peer. Reads the store only, so a peer the host
 * does not have is refused before anything is spent or dialed. A peer it has but cannot use now
 * (ambiguous, opted out, down) is not refused here: connecting names that fault and its fix.
 */
export function hostedTurnPeerRefusal(
	ref: string,
	target: PeerTarget,
	env: Readonly<Record<string, string | undefined>>,
	overrides: Partial<Pick<PeerResolverDeps, 'readRemotes' | 'resolveRemoteId'>> = {}
): string | undefined {
	const refusal = hostedTurnTargetRefusal(ref, env);
	return refusal && !isKnownPeer(target, overrides) ? refusal : undefined;
}

/** Whether `peer:agent` names an SSH remote of this machine, one that cannot be used now included. */
export function isKnownPeer(
	target: PeerTarget,
	overrides: Partial<Pick<PeerResolverDeps, 'readRemotes' | 'resolveRemoteId'>> = {}
): boolean {
	try {
		findPeerRemote(target.peer, overrides);
		return true;
	} catch (error) {
		if (!(error instanceof PeerResolveError)) throw error;
		return error.code !== 'unknown-peer';
	}
}

/** Refuse a remote that opted out of Federation: Maestro never dials one. */
export function requireFederationRemote(remote: SshRemoteConfig): void {
	if (isFederationRemote(remote)) return;
	throw new PeerResolveError(
		'federation-off',
		federationOffMessage(remote),
		ExitCode.GeneralError,
		remote.name
	);
}

/** A shared connect failure as the resolver's error, with the exit code a script branches on. */
function fromConnectError(error: PeerConnectError): PeerResolveError {
	return new PeerResolveError(
		error.code,
		error.message,
		error.timeout ? ExitCode.Timeout : ExitCode.NotRunning,
		error.peer
	);
}

/**
 * Open a connection to the host behind `peerRef` (a remote name, id, or id prefix): check the
 * remote's Federation opt-out, open the forward through the shared SSH forward manager,
 * and attach a client to it. The caller must `release()` the result.
 */
export async function connectPeer(
	peerRef: string | { remoteId: string },
	overrides: Partial<PeerResolverDeps> = {}
): Promise<PeerConnection> {
	const deps = withDefaults(overrides);
	let remote: SshRemoteConfig;
	if (typeof peerRef === 'string') {
		remote = findPeerRemote(peerRef, deps);
	} else {
		const configured = deps.readRemotes().find((candidate) => candidate.id === peerRef.remoteId);
		if (!configured) {
			throw new PeerResolveError(
				'unknown-peer',
				`The linked station's SSH remote (${peerRef.remoteId}) is no longer configured.`,
				ExitCode.InvalidUsage
			);
		}
		remote = configured;
	}
	requireFederationRemote(remote);
	const peer = peerIdFor(remote, deps.readRemotes());

	let opened: PeerClient<SshForwardLease>;
	try {
		opened = await connectPeerClient(peer, remote, deps);
	} catch (error) {
		throw error instanceof PeerConnectError ? fromConnectError(error) : error;
	}
	const { client, lease, release } = opened;

	const withBridge = async <T>(action: (bridge: BridgeConnection) => Promise<T>): Promise<T> => {
		let endpoint: ForwardedHostEndpoint;
		try {
			endpoint = await lease.ready();
		} catch (error) {
			throw fromConnectError(peerForwardError(peer, error));
		}
		const bridge = deps.createBridge(endpoint);
		try {
			await bridge.connect();
		} catch (error) {
			bridge.disconnect();
			const message = error instanceof Error ? error.message : String(error);
			throw fromConnectError(peerAttachError(peer, message));
		}
		try {
			return await action(bridge);
		} finally {
			bridge.disconnect();
		}
	};

	return { peer, remote, client, lease, withBridge, release };
}

/** Every agent the peer's host owns, in host order. A failed read names the peer. */
export async function listHostAgents(connection: PeerConnection): Promise<AgentRecord[]> {
	const listed = await connection.client.agents.list();
	if (listed.ok) return listed.value;
	throw new PeerResolveError(
		'connect-failed',
		`Could not list the agents on peer "${connection.peer}": ${listed.error.message}`,
		listed.error.code === 'timeout' ? ExitCode.Timeout : ExitCode.NotRunning,
		connection.peer
	);
}

/**
 * The stable error code a command reports for a resolver failure: `PEER_` plus the error's own
 * code (`host-down` is `PEER_HOST_DOWN`), so a script can branch on it like `AGENT_NOT_FOUND`.
 */
export function peerErrorCode(code: PeerErrorCode): string {
	return `PEER_${code.toUpperCase().replace(/-/g, '_')}`;
}

/** How a peer's agent is addressed on the command line: `peer:agentId` (shared with the lift pointer). */
export { peerAgentRef };

/** The exit code for a failed host call, so a script can tell a lost host from a refusal. */
export function clientErrorExitCode(error: Pick<ClientError, 'code'>): ExitCode {
	switch (error.code) {
		case 'host-unavailable':
		case 'host-lost':
			return ExitCode.NotRunning;
		case 'timeout':
			return ExitCode.Timeout;
		case 'unsupported':
			return ExitCode.Unsupported;
		default:
			return ExitCode.GeneralError;
	}
}

/**
 * A failed host call as an error that names the peer. A lost connection is `connection-lost`, so
 * a script can tell it from the host refusing the call.
 */
export function hostCallError(
	peer: string,
	error: Pick<ClientError, 'code' | 'message'>
): PeerResolveError {
	const lost = error.code === 'host-lost' || error.code === 'host-unavailable';
	return new PeerResolveError(
		lost ? 'connection-lost' : 'host-failed',
		lost
			? `The connection to peer "${peer}" dropped: ${error.message} Check it with: maestro-cli remote-host status ${peer}`
			: `Peer "${peer}": ${error.message}`,
		clientErrorExitCode(error),
		peer
	);
}

/** Call `onLost` once when the connection to the peer drops (shared with the desktop mirror). */
export { watchPeerConnection };

/**
 * Resolve a `peer:agent` target to a connected client plus the host's agent. The agent part
 * matches the way a local one does (`resolveAgentId()`): id, id prefix, exact name, readable name.
 * The caller must `release()` the result.
 */
export async function resolvePeerAgent(
	target: string | PeerTarget,
	overrides: Partial<PeerResolverDeps> = {}
): Promise<ResolvedPeerAgent> {
	const parsed = typeof target === 'string' ? parsePeerTarget(target) : target;
	if (!parsed) {
		throw new PeerResolveError(
			'agent-not-found',
			`Not a peer target: ${String(target)}. Use peer:agent, for example build-box:my-agent`,
			ExitCode.InvalidUsage
		);
	}
	const connection = await connectPeer(
		parsed.remoteId ? { remoteId: parsed.remoteId } : parsed.peer,
		overrides
	);
	try {
		const agents = await listHostAgents(connection);
		let agentId: string;
		try {
			agentId = parsed.remoteId
				? (agents.find((agent) => agent.id === parsed.agent)?.id ?? '')
				: resolveAgentId(parsed.agent, agents);
			if (!agentId) throw new Error(`The linked station no longer reports agent ${parsed.agent}.`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new PeerResolveError(
				'agent-not-found',
				`${message} (on peer "${connection.peer}"). ` +
					`List its agents with: maestro-cli list agents --peer ${connection.peer}`,
				ExitCode.GeneralError,
				connection.peer
			);
		}
		const agent = agents.find((record) => record.id === agentId) as AgentRecord;
		return { ...connection, agent };
	} catch (error) {
		await connection.release();
		throw error;
	}
}

/**
 * Resolve `target`, run `action` against the host's agent, and always release the connection.
 * A resolver failure is thrown as a `PeerResolveError` before `action` runs.
 */
export async function withPeerAgent<T>(
	target: string | PeerTarget,
	action: (resolved: ResolvedPeerAgent) => Promise<T>,
	overrides: Partial<PeerResolverDeps> = {}
): Promise<T> {
	const resolved = await resolvePeerAgent(target, overrides);
	try {
		return await action(resolved);
	} finally {
		await resolved.release();
	}
}

/** What a hosted agent's host answered a read with, or why it could not be asked. */
export type HostedRead<T> = { peer: string; value: T } | { peer: string; error: string };

/**
 * Read a local id's data from the host its agent runs on. Undefined, at once, for an agent that
 * runs from here; an unreachable host is an `error` for the caller to name beside the older data
 * this machine has.
 */
export function readFromHost<T>(
	agent: { liftedTo?: unknown },
	read: (resolved: ResolvedPeerAgent) => Promise<T>
): Promise<HostedRead<T>> | undefined {
	let target: PeerTarget | undefined;
	try {
		target = liftedPeerTarget(agent);
	} catch (error) {
		if (!(error instanceof PeerResolveError)) throw error;
		return Promise.resolve({ peer: error.peer ?? 'host', error: error.message });
	}
	if (!target) return undefined;
	const { peer } = target;
	return withPeerAgent(target, read).then(
		(value) => ({ peer, value }),
		(error) => ({ peer, error: error instanceof Error ? error.message : String(error) })
	);
}

/**
 * The host tab a `--tab` (or a tab argument) names on a peer's agent: an exact id, a unique
 * prefix, or `active` (the agent's active tab). Throws a message that names the problem.
 */
export function pickHostTab(
	tabs: readonly AITabRecord[],
	ref: string,
	activeTabId?: string
): AITabRecord {
	if (ref.trim().toLowerCase() === ACTIVE_TAB_KEYWORD) {
		const active = tabs.find((tab) => tab.id === activeTabId);
		if (!active) throw new Error('The agent has no active AI tab');
		return active;
	}
	return matchTabId(tabs, ref, (tab) => tab.id);
}
