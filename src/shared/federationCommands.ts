/**
 * Wire shape of `federation_command`, the CLI half of the desktop's Federation peer mirror
 * (`maestro-cli federation peers|reconnect`, FED-SSH-05).
 *
 * The desktop answers it from the one main-process `PeerMirrorService`, the same instance the
 * `federation:*` IPC handlers and the hosted Left Bar rows read, so the CLI prints what the
 * desktop shows. CLI only: a browser client is refused, as every `federation:` IPC channel is on
 * the web-desktop deny list.
 *
 * Lives in `shared/` because main answers it and the CLI prints it.
 */

import type { MirrorPeerSummary, PeerMirrorConnection } from './maestro-lib/client/peer-mirror';
import type { AutoFederationSnapshot } from './federationAuto';
import type { AgentLinkCall, AgentLinkOutcome, AgentLinkSummary } from './agentLinks';
import type {
	FederationFieldStatus,
	LiftSyncConflict,
	LiftSyncResolution,
} from './maestro-lib/agents/lift-settings-sync';
import type { DiscoveryPairingState } from './lite-discovery';
import type { AgentCreateInput, ProviderInfo } from './maestro-lib/client/types';
import type { AgentRecord } from './maestro-lib/store/records';

export type PairedStationTransportKind = 'tailscale' | 'lan' | 'cloudflare';

export interface PairedStationTransport {
	kind: PairedStationTransportKind;
	origin: string;
	tailscaleNodeId?: string;
}

export interface PairedStationConfig {
	stationId: string;
	displayName: string;
	instanceId: string;
	transport: PairedStationTransport;
	enabled: boolean;
	createdAt: number;
	/** This computer's side of the agent link (`./agentLinks`). Absent is off; pairing never sets it. */
	agentLink?: boolean;
}

/** A computer that paired with this one for Federation, seen from this one (the host). */
export interface FederationDeviceSummary {
	id: string;
	name: string;
	createdAt: number;
	/** Whether its browser tabs may open pages through this computer's network. */
	networkAccess: boolean;
}

/** `device-network-access` on: a person at the host answers a question first. */
export const FEDERATION_DEVICE_CONSENT_TIMEOUT_MS = 130_000;

/** The headless host on this computer as a station (`hostAttach.ts`): never paired, never stored. */
export interface LocalStationConfig extends Omit<PairedStationConfig, 'transport'> {
	/** `origin` is the host's data directory. */
	transport: { kind: 'local'; origin: string };
}

/** A station the mirror reaches without SSH. */
export type DirectStationConfig = PairedStationConfig | LocalStationConfig;

export function isLocalStation(station: DirectStationConfig): station is LocalStationConfig {
	return station.transport.kind === 'local';
}

/**
 * The answer while the main-process peer mirror is not running: before boot started it, or after
 * quit stopped it. Federation itself is always on.
 */
export const FEDERATION_NOT_RUNNING_MESSAGE =
	'Federation is not running yet. Wait for Maestro to finish starting, then try again.';

/**
 * Receipt reason when `dispatch --if-last-message` names a hosted agent's tab: the host's send
 * has no guard, so the prompt is refused rather than sent unguarded.
 */
export const HOST_CANNOT_GUARD_REASON = 'host-cannot-guard';

/** Said when a host did not take a prompt and gave no reason. */
export const HOST_DID_NOT_TAKE_IT = 'The host did not take the prompt.';

const HOST_REFUSED_PREFIX = 'host-refused:';

/** Receipt reason when a hosted agent's host did not take the prompt, with why in its own words. */
export function hostRefusedReason(message: string): string {
	return `${HOST_REFUSED_PREFIX}${message}`;
}

/** The words `hostRefusedReason()` carries, or undefined for any other receipt reason. */
export function hostRefusalMessage(reason: string | undefined): string | undefined {
	return reason?.startsWith(HOST_REFUSED_PREFIX)
		? reason.slice(HOST_REFUSED_PREFIX.length)
		: undefined;
}

/**
 * The code a lift (Move to Host, `maestro-cli lift`) fails with when the host's Maestro predates
 * `import_agent`: the remote needs a newer Maestro, which only the person there can install.
 */
export const LIFT_HOST_TOO_OLD = 'LIFT_HOST_TOO_OLD';

export const FEDERATION_COMMAND = 'federation_command';
export const FEDERATION_COMMAND_RESULT = 'federation_command_result';

/**
 * `peers` lists what the desktop mirrors; `reconnect` forces one peer's reload; `auto-status`
 * reads automatic Federation's snapshot; `auto-run` runs a pass now and answers what it left.
 * `conflicts` lists the hosted agents' settings waiting for a person (the Federation Settings
 * Conflicts modal); `resolve-conflict` settles one the way its buttons do. `settings-fields`
 * answers where each setting of one hosted agent lives and what waits on it (the badges Edit
 * Agent draws), for `show agent --json`. `hosted-agents` lists every agent the peers' hosts run
 * and which of them the Left Bar shows; `add-agent` adds one (New Agent's host list). Station
 * actions manage this desktop's links and group collapse state.
 */
export type FederationPairAction =
	| 'pair-status'
	| 'pair-start'
	| 'pair-stop'
	| 'pair-import'
	| 'pair-request'
	| 'pair-submit'
	| 'pair-cancel';

export type FederationCommandAction =
	| 'peers'
	| 'reconnect'
	| 'auto-status'
	| 'auto-run'
	| 'conflicts'
	| 'resolve-conflict'
	| 'settings-fields'
	| 'hosted-agents'
	| 'add-agent'
	| 'paired-list'
	| 'paired-remove'
	| 'device-list'
	| 'device-network-access'
	| 'agent-links'
	| 'agent-link-set'
	| 'agent-link-call'
	| 'create-agent'
	| 'providers'
	| 'models'
	| FederationPairAction
	| FederationStationAction
	// Distinct wire actions so old desktops refuse a subgroup request instead of changing the station root.
	| 'collapse-station-group'
	| 'expand-station-group';

export type FederationStationAction =
	| 'stations'
	| 'link-station'
	| 'unlink-station'
	| 'collapse-station'
	| 'expand-station';

export const FEDERATION_COMMAND_ACTIONS: readonly FederationCommandAction[] = [
	'peers',
	'reconnect',
	'auto-status',
	'auto-run',
	'conflicts',
	'resolve-conflict',
	'settings-fields',
	'hosted-agents',
	'add-agent',
	'paired-list',
	'paired-remove',
	'device-list',
	'device-network-access',
	'agent-links',
	'agent-link-set',
	'agent-link-call',
	'pair-status',
	'pair-start',
	'pair-stop',
	'pair-import',
	'pair-request',
	'pair-submit',
	'pair-cancel',
	'create-agent',
	'providers',
	'models',
	'stations',
	'link-station',
	'unlink-station',
	'collapse-station',
	'expand-station',
	'collapse-station-group',
	'expand-station-group',
];

/**
 * One agent a peer's host runs, as New Agent's host list and `maestro-cli federation agents`
 * list it. `addedAs` is the local agent (Left Bar row) that points at it, when one does.
 */
export interface HostedAgentListing {
	peerId: string;
	peerName: string;
	/** The SSH remote the host is reached over (the New Agent "Runs on" choice). */
	remoteId: string;
	agentId: string;
	/** `peer:agentId`, the address maestro-cli takes. */
	ref: string;
	name: string;
	toolType: string;
	cwd?: string;
	/** The host agent's group on the host, by name, when it has one. */
	hostGroupName?: string;
	/** The id of the local agent that shows it in the Left Bar. */
	addedAs?: string;
}

/** What `add-agent` asks for: the host agent, and where its Left Bar row goes. */
export interface AddHostedAgentRequest {
	/** `peer:agent`: the agent part is its id, an id prefix, or its name. */
	agent: string;
	/** A local group id or name. Absent: ungrouped. */
	group?: string;
	/** Leave the Left Bar selection where it is. */
	background?: boolean;
}

/** The Left Bar row `add-agent` made. */
export interface AddedHostedAgent {
	/** The local agent's id. */
	id: string;
	name: string;
	ref: string;
	groupId?: string;
}

export interface FederationStationSummary {
	remoteId: string;
	name: string;
	peerId?: string;
	connection: PeerMirrorConnection | 'federation-off' | 'offline';
	collapsed: boolean;
	/** The host's groups, with this conductor's collapse preferences. */
	groups?: {
		id: string;
		name: string;
		parentGroupId?: string;
		collapsed: boolean;
	}[];
}

interface ListFederationStationsRequest {
	action: 'stations';
}

interface UpdateFederationStationRequest {
	action: Exclude<FederationStationAction, 'stations'>;
	remoteId: string;
	/** `collapse-station` / `expand-station`: the exact host group ID. */
	group?: string;
}

export type FederationStationRequest =
	| ListFederationStationsRequest
	| UpdateFederationStationRequest;

/** The conflicts of one hosted agent, as the modal lists them. */
export interface HostedSettingsConflictSummary {
	/** The target key `resolve-conflict` takes. Linked stations use a stable SSH identity. */
	agent: string;
	peerId: string;
	agentId: string;
	agentName: string;
	conflicts: LiftSyncConflict[];
}

/**
 * What main asks the main window about Federation, and what it answers: the hosted agents'
 * settings conflicts (they live with the window's settings sync), the host agents and which ones
 * the Left Bar shows, and adding one (the Left Bar's agents live in the window).
 */
export type FederationWindowRequest =
	| { action: 'list' }
	| { action: 'resolve'; agent: string; field: string; resolution: LiftSyncResolution }
	/** `agent` is `peer:agentId` of the host agent. */
	| { action: 'fields'; agent: string }
	| { action: 'hosted-agents' }
	| ({ action: 'add-agent' } & AddHostedAgentRequest)
	| FederationStationRequest;

export interface FederationWindowReply {
	success: boolean;
	error?: string;
	conflicts?: HostedSettingsConflictSummary[];
	/** `fields`: every setting of the agent, with its scope and what waits on it. */
	fields?: FederationFieldStatus[];
	hostedAgents?: HostedAgentListing[];
	added?: AddedHostedAgent;
	stations?: FederationStationSummary[];
}

/** The renderer channel main asks on (`requestFromRenderer`). */
export const FEDERATION_WINDOW_REQUEST_CHANNEL = 'federation:windowRequest';

export interface FederationCommandRequest {
	type: typeof FEDERATION_COMMAND;
	action: FederationCommandAction;
	/** `reconnect`, `create-agent`, `providers`, `models`: a peer id, remote name, or remote id (prefix), as `findMirrorPeer()` reads it. */
	peer?: string;
	/** Station writes, `paired-remove`, `create-agent`, `providers`, `models`: exact remote or paired station ID. */
	remoteId?: string;
	/** `resolve-conflict` and `settings-fields`: the hosted agent (`peer:agentId`). */
	agent?: string;
	/** `resolve-conflict` only: the field id the conflict list names. */
	field?: string;
	/** `resolve-conflict` only: which value wins; `value` takes `value` below. */
	take?: 'host' | 'local' | 'value';
	/** `resolve-conflict` with `take: 'value'`: the merged text. */
	value?: string;
	/** `add-agent`: local group ID or name. `collapse-station-group` / `expand-station-group`: exact host group ID. */
	group?: string;
	/** `add-agent` only: leave the Left Bar selection where it is. */
	background?: boolean;
	/** `pair-start`: enable/disable Tailscale discovery. */
	tailscale?: boolean;
	/** `pair-start`: enable/disable LAN (mDNS) discovery. */
	lan?: boolean;
	/** `pair-import`: host invitation string or URL. */
	invitation?: string;
	/** `pair-request`: candidate key from discovery. */
	key?: string;
	/** `pair-request`: discovery generation number. */
	generation?: number;
	/** `pair-request`: display name for the paired station. */
	name?: string;
	/** `pair-request`: suppress interactive prompt on the remote host when true. */
	silent?: boolean;
	/** `pair-submit`: pairing PIN shown on the remote host. */
	pin?: string;
	/** `device-network-access`: the paired device's ID, and whether its tabs may use this network. */
	deviceId?: string;
	allowed?: boolean;
	/** `agent-link-set`: the linked computer's ID (a paired device's or a paired station's), with `allowed`. */
	linkId?: string;
	/** `agent-link-call`: the consult or dispatch to run on the linked computer. */
	call?: AgentLinkCall;
	/** `create-agent`: remote agent creation payload. */
	createInput?: AgentCreateInput;
	/** `models`: provider ID to list models for on the target peer. */
	provider?: string;
	/** `models`: bypass remote provider model cache when true. */
	refresh?: boolean;
}

export interface FederationCommandResult {
	success: boolean;
	error?: string;
	/** `peers`: every peer the desktop mirrors, in stored order. */
	peers?: MirrorPeerSummary[];
	/** `reconnect`: the peer after its reload, also on a failed reload. */
	peer?: MirrorPeerSummary;
	/** `auto-status` / `auto-run`: automatic Federation, per remote and per SSH agent. */
	auto?: AutoFederationSnapshot;
	/** `conflicts` / `resolve-conflict`: what still waits for a person, after the change. */
	conflicts?: HostedSettingsConflictSummary[];
	/** `settings-fields`: every setting of the agent, with its scope and what waits on it. */
	fields?: FederationFieldStatus[];
	/** `hosted-agents`: every agent the mirrored hosts run, with the ones the Left Bar shows. */
	hostedAgents?: HostedAgentListing[];
	/** `add-agent`: the Left Bar row it made. */
	added?: AddedHostedAgent;
	stations?: FederationStationSummary[];
	/** `paired-list`: all paired zero-SSH Federation stations. */
	pairedStations?: PairedStationConfig[];
	/** `device-list`: the computers paired with this one. `device-network-access`: the changed one. */
	devices?: FederationDeviceSummary[];
	/** `agent-links`: every linked computer. `agent-link-set`: the one that changed. */
	agentLinks?: AgentLinkSummary[];
	/** `agent-link-call`: how the consult or dispatch ended. */
	linkOutcome?: AgentLinkOutcome;
	/** `paired-remove`: whether a matching paired station was removed. */
	removed?: boolean;
	/** `pair-*`: current discovery and pairing session state. */
	pairState?: DiscoveryPairingState;
	/** `create-agent`: the agent created on the remote peer host. */
	createdAgent?: AgentRecord;
	/** `providers`: providers reported by the remote peer host. */
	providers?: ProviderInfo[];
	/** `models`: model IDs reported by the remote peer host for the requested provider. */
	models?: string[];
}
