// `maestro-cli federation` - the Federation peers the desktop mirrors in its Left Bar
// (FED-SSH-05).
//
// `peers` lists each peer with its connection state and agent count; `reconnect <peer>` forces the
// same reload the Left Bar's Reconnect runs. Both send `federation_command` over the WS bridge to
// the desktop's one `PeerMirrorService`, so they report what the desktop shows. Neither dials SSH
// from this process: the desktop holds the forwards (`remote-host status` is the direct probe).
//
// `auto` prints what automatic Federation did, waits on, or could not do (with the fix), and
// `auto run` runs a pass now, the same as Run Now in Settings > SSH Hosts.
//
// `agents` lists every agent the peers' hosts run and which ones the Left Bar shows; `add
// <peer:agent>` adds one to the Left Bar, the same as New Agent's host list. A host's agents
// stay out of the Left Bar until someone adds them or links a station.
//
// A headless host (`maestro-cli host`) mirrors no peers, so it does not serve this message.

import {
	AGENT_LINK_STATUS_TEXT,
	type AgentLinkStatus,
	type AgentLinkSummary,
} from '../../shared/agentLinks';
import {
	FEDERATION_COMMAND,
	FEDERATION_COMMAND_RESULT,
	FEDERATION_DEVICE_CONSENT_TIMEOUT_MS,
	type FederationCommandAction,
	type FederationCommandRequest,
	type FederationCommandResult,
	type FederationDeviceSummary,
	type FederationStationRequest,
	type HostedAgentListing,
	type HostedSettingsConflictSummary,
	type PairedStationConfig,
} from '../../shared/federationCommands';
import type {
	MirrorPeerSummary,
	PeerMirrorConnection,
} from '../../shared/maestro-lib/client/peer-mirror';
import {
	liftSyncValueText,
	type SyncValue,
} from '../../shared/maestro-lib/agents/lift-settings-sync';
import type { ProviderInfo } from '../../shared/maestro-lib/client/types';
import type { DiscoveryPairingState } from '../../shared/lite-discovery';
import { formatRelativeTime } from '../../shared/formatters';
import type { AutoFederationSnapshot } from '../../shared/federationAuto';
import { summarizeComeHomeReport } from '../../shared/federationComeHome';
import { colorize, formatSuccess } from '../output/formatter';
import { withMaestroClient } from '../services/maestro-client';
import { diskFallbackPeer, failCommand, failFromError } from '../services/session-command';

export interface FederationOptions {
	json?: boolean;
}

/** What a headless host answers: it serves its own agents, it mirrors no peers. */
export const FEDERATION_HEADLESS_MESSAGE =
	'The Federation peer mirror lives in the desktop app; the headless host (`maestro-cli host`) mirrors no peers. ' +
	'Run this while the desktop app is open, or probe a remote directly with `maestro-cli remote-host status <ssh-remote>`.';

/** A reload dials SSH and re-reads the host's agent list, one peer after another. */
export const FEDERATION_RECONNECT_TIMEOUT_MS = 120_000;

/** Pairing discovery/PIN exchanges can cross Tailscale, LAN, or Cloudflare tunnels. */
export const FEDERATION_PAIR_TIMEOUT_MS = 60_000;

/** Remote provider and model discovery queries on a connected peer. */
export const FEDERATION_REMOTE_QUERY_TIMEOUT_MS = 30_000;

type FederationCommandExtra = Partial<
	Pick<
		FederationCommandRequest,
		| 'peer'
		| 'remoteId'
		| 'agent'
		| 'field'
		| 'take'
		| 'value'
		| 'group'
		| 'background'
		| 'tailscale'
		| 'lan'
		| 'invitation'
		| 'key'
		| 'generation'
		| 'name'
		| 'silent'
		| 'pin'
		| 'provider'
		| 'refresh'
		| 'deviceId'
		| 'allowed'
		| 'linkId'
	>
>;

async function sendFederationCommand(
	action: FederationCommandAction,
	extra: FederationCommandExtra = {},
	timeoutMs?: number
): Promise<FederationCommandResult> {
	return withMaestroClient((client) =>
		client.sendCommand<FederationCommandResult & { type: string }>(
			{ type: FEDERATION_COMMAND, action, ...extra },
			FEDERATION_COMMAND_RESULT,
			timeoutMs
		)
	);
}

async function request(
	action: FederationCommandAction,
	options: FederationOptions,
	extra?: FederationCommandExtra,
	timeoutMs?: number
): Promise<FederationCommandResult> {
	try {
		return await sendFederationCommand(action, extra, timeoutMs);
	} catch (error) {
		if (diskFallbackPeer(error) === 'headless-host') {
			failCommand(FEDERATION_HEADLESS_MESSAGE, options.json);
		}
		failFromError(error, options.json);
	}
}

/** List or change the station groups in this desktop's Left Bar. */
export async function federationStation(
	station: FederationStationRequest,
	options: FederationOptions
): Promise<void> {
	const extra =
		station.action === 'stations'
			? undefined
			: {
					remoteId: station.remoteId,
					...(station.group !== undefined ? { group: station.group } : {}),
				};
	// Older desktops ignore unknown fields on the root actions. Subgroups use distinct
	// wire actions so an older desktop refuses the request before changing any collapse state.
	const action =
		station.action !== 'stations' &&
		station.group !== undefined &&
		(station.action === 'collapse-station' || station.action === 'expand-station')
			? (`${station.action}-group` as const)
			: station.action;
	const reply = await request(action, options, extra);
	if (!reply.success || !reply.stations) {
		failCommand(reply.error || 'The desktop did not report its linked stations', options.json);
	}
	if (options.json) {
		console.log(JSON.stringify(reply.stations, null, 2));
		return;
	}
	if (reply.stations.length === 0) {
		console.log('No linked stations.');
		return;
	}
	for (const { name, remoteId, connection, collapsed, groups } of reply.stations) {
		console.log(`${name} (${remoteId})  ${connection}  ${collapsed ? 'collapsed' : 'expanded'}`);
		for (const group of groups ?? []) {
			const parent = group.parentGroupId === undefined ? '' : `  parent: ${group.parentGroupId}`;
			console.log(
				`  ${group.name} (${group.id})  ${group.collapsed ? 'collapsed' : 'expanded'}${parent}`
			);
		}
	}
}

function connectionLabel(connection: PeerMirrorConnection): string {
	if (connection === 'connected') return colorize('green', connection);
	if (connection === 'connecting' || connection === 'reconnecting') {
		return colorize('yellow', connection);
	}
	return colorize('red', connection);
}

/**
 * Ask the desktop app, when one runs here, to reload `peer` now: after `remote-host install
 * --start` the mirror then shows the new host at once instead of on its next probe. Best effort:
 * with no desktop (or a headless host) it does nothing, and a failure is the desktop's own state.
 */
export async function nudgeDesktopReconnect(peer: string): Promise<boolean> {
	try {
		const reply = await sendFederationCommand(
			'reconnect',
			{ peer },
			FEDERATION_RECONNECT_TIMEOUT_MS
		);
		return reply.success === true;
	} catch {
		return false;
	}
}

/** One line per peer, then its error (with the fix) indented under it. */
export function formatFederationPeers(peers: readonly MirrorPeerSummary[]): string {
	if (peers.length === 0) {
		return 'No peers yet. Every enabled SSH remote is checked for a Maestro host: install one with `maestro-cli remote-host install <ssh-remote> --start`.';
	}
	const lines: string[] = [];
	for (const peer of peers) {
		const agents = `${peer.agentCount} agent${peer.agentCount === 1 ? '' : 's'}`;
		const synced =
			peer.lastSyncAt !== undefined ? `, synced ${formatRelativeTime(peer.lastSyncAt)}` : '';
		const remote = peer.peerId === peer.name ? '' : ` (${peer.name})`;
		lines.push(
			`${colorize('cyan', peer.peerId)}${remote}  ${connectionLabel(peer.connection)}  ${agents}${synced}`
		);
		if (peer.error) {
			for (const line of peer.error.split('\n')) lines.push(`  ${line}`);
		}
	}
	return lines.join('\n');
}

/** `maestro-cli federation peers` */
export async function federationPeers(options: FederationOptions): Promise<void> {
	const reply = await request('peers', options);
	if (!reply.success) failCommand(reply.error || 'Could not read the mirrored peers', options.json);
	const peers = reply.peers ?? [];
	if (options.json) {
		console.log(JSON.stringify({ success: true, peers }, null, 2));
		return;
	}
	console.log(formatFederationPeers(peers));
}

/** `maestro-cli federation reconnect <peer>` */
export async function federationReconnect(peer: string, options: FederationOptions): Promise<void> {
	const reply = await request('reconnect', options, { peer }, FEDERATION_RECONNECT_TIMEOUT_MS);
	if (options.json) {
		// Only the answer: the bridge envelope (`type`, `requestId`, `timestamp`) is wire detail.
		const { success, error, peer: answered } = reply;
		console.log(JSON.stringify({ success, error, peer: answered }, null, 2));
		if (!success) process.exit(1);
		return;
	}
	if (!reply.success) {
		if (reply.peer) console.error(formatFederationPeers([reply.peer]));
		failCommand(reply.error || `Could not reconnect ${peer}`, false);
	}
	console.log(formatSuccess(`Reconnected ${reply.peer?.peerId ?? peer}`));
	if (reply.peer) console.log(formatFederationPeers([reply.peer]));
}

/** A pass of automatic Federation can install a host and move agents: give it time. */
export const FEDERATION_AUTO_RUN_TIMEOUT_MS = 15 * 60_000;

/** The automatic Federation snapshot for a person: each remote and agent, and what needs them. */
export function formatAutoFederation(snapshot: AutoFederationSnapshot): string {
	const lines = [
		`Automatic moves: ${snapshot.autoMove ? colorize('green', 'on') : colorize('yellow', 'off')}${
			snapshot.lastPassAt !== undefined
				? `, last pass ${formatRelativeTime(snapshot.lastPassAt)}`
				: ''
		}${snapshot.running ? ' (a pass is running)' : ''}`,
	];
	const mark = (state: string) =>
		state === 'blocked'
			? colorize('red', 'needs you')
			: state === 'ready' || state === 'moved'
				? colorize('green', state)
				: colorize('yellow', state);
	if (snapshot.remotes.length > 0) lines.push('', 'Remotes:');
	for (const remote of snapshot.remotes) {
		lines.push(
			`  ${colorize('cyan', remote.name)}  ${mark(remote.state)}${remote.reason ? `  ${remote.reason}` : ''}`
		);
		if (remote.service) lines.push(`    Service: ${remote.service}`);
		if (remote.fix) {
			lines.push(`    ${remote.needsYou ? colorize('red', 'To fix:') : 'Note:'} ${remote.fix}`);
		}
	}
	if (snapshot.agents.length > 0) lines.push('', 'SSH agents:');
	for (const agent of snapshot.agents) {
		lines.push(
			`  ${agent.agentName}  ${mark(agent.state)}${agent.reason ? `  ${agent.reason}` : ''}${agent.target ? `  (${agent.target})` : ''}`
		);
		if (agent.fix) lines.push(`    To fix: ${agent.fix}`);
	}
	// The same text as the desktop's notice after the job that brings moved agents home.
	const comeHome = summarizeComeHomeReport(snapshot.comeHome);
	if (comeHome) {
		lines.push('', `Moved back from a host this launch: ${comeHome.title}`);
		for (const line of comeHome.lines) lines.push(`  ${line}`);
	}
	if (snapshot.remotes.length === 0 && snapshot.agents.length === 0 && !comeHome) {
		lines.push('Nothing to do: no SSH remote has run a pass yet.');
	}
	return lines.join('\n');
}

/** Something needs a person: exit 1 so a script notices. */
function needsAttention(snapshot: AutoFederationSnapshot): boolean {
	return (
		snapshot.remotes.some((remote) => remote.state === 'blocked' || remote.needsYou === true) ||
		snapshot.agents.some((agent) => agent.state === 'blocked') ||
		// An agent the job could not bring home is still on a host.
		(snapshot.comeHome?.agents ?? []).some((outcome) => outcome.result === 'failed')
	);
}

async function printAuto(
	action: 'auto-status' | 'auto-run',
	options: FederationOptions
): Promise<void> {
	const reply = await request(
		action,
		options,
		undefined,
		action === 'auto-run' ? FEDERATION_AUTO_RUN_TIMEOUT_MS : undefined
	);
	if (!reply.success || !reply.auto) {
		failCommand(
			reply.error || 'The desktop did not answer with an automatic Federation status',
			options.json
		);
	}
	const snapshot = reply.auto as AutoFederationSnapshot;
	console.log(options.json ? JSON.stringify(snapshot, null, 2) : formatAutoFederation(snapshot));
	if (needsAttention(snapshot)) process.exitCode = 1;
}

/** `maestro-cli federation auto`: what automatic Federation did, waits on, or needs from you. */
export async function federationAuto(options: FederationOptions): Promise<void> {
	await printAuto('auto-status', options);
}

/** `maestro-cli federation auto run`: run a pass now (Run Now in Settings > SSH Hosts). */
export async function federationAutoRun(options: FederationOptions): Promise<void> {
	await printAuto('auto-run', options);
}

// ---------------------------------------------------------------------------
// Settings conflicts of hosted agents
// ---------------------------------------------------------------------------

function shownValue(id: string, value: SyncValue | null): string {
	if (typeof value === 'boolean') return value ? 'on' : 'off';
	const text = liftSyncValueText(id, value)?.replace(/\n/g, ', ') ?? '(not set)';
	return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/** The text `federation conflicts` prints: each hosted agent, its fields, and both values. */
export function formatSettingsConflicts(sets: HostedSettingsConflictSummary[]): string {
	const waiting = sets.filter((set) => set.conflicts.length > 0);
	if (waiting.length === 0) return 'Every hosted agent matches its host.';
	const lines: string[] = [];
	for (const set of waiting) {
		lines.push(`${set.agentName}  (${set.agent})`);
		for (const conflict of set.conflicts) {
			const extras = [conflict.firstSync ? 'first sync' : '', conflict.mergeable ? 'mergeable' : '']
				.filter(Boolean)
				.join(', ');
			lines.push(`  ${conflict.id}: ${conflict.label}${extras ? `  [${extras}]` : ''}`);
			lines.push(`    host:  ${shownValue(conflict.id, conflict.host)}`);
			lines.push(`    local: ${shownValue(conflict.id, conflict.local)}`);
		}
	}
	lines.push('');
	lines.push(
		'Settle one using its listed target: maestro-cli federation resolve <agent> <field> --take host|local (or --value <merged text>)'
	);
	return lines.join('\n');
}

function printConflicts(reply: FederationCommandResult, options: FederationOptions): void {
	const sets = reply.conflicts ?? [];
	console.log(options.json ? JSON.stringify(sets, null, 2) : formatSettingsConflicts(sets));
	if (sets.some((set) => set.conflicts.length > 0)) process.exitCode = 1;
}

/**
 * `maestro-cli federation conflicts`: the settings of hosted agents that this machine and the host
 * both changed, the same list the Federation Settings Conflicts modal shows. Exit 1 while any wait.
 */
export async function federationConflicts(options: FederationOptions): Promise<void> {
	const reply = await request('conflicts', options);
	if (!reply.success)
		failCommand(reply.error || 'The desktop did not list the conflicts', options.json);
	printConflicts(reply, options);
}

export interface FederationResolveOptions extends FederationOptions {
	take?: string;
	value?: string;
}

/**
 * `maestro-cli federation resolve <agent> <field>`: settle a conflict using the listed target. The
 * modal uses the same decision. `--take host` keeps the host's value, `--take local` sends this machine's, and
 * `--value <text>` sends a merged text (free-text fields only).
 */
export async function federationResolve(
	agent: string,
	field: string,
	options: FederationResolveOptions
): Promise<void> {
	const take = options.value !== undefined ? 'value' : options.take;
	if (take !== 'host' && take !== 'local' && take !== 'value') {
		failCommand('Pass --take host, --take local, or --value <merged text>.', options.json);
	}
	const reply = await request('resolve-conflict', options, {
		agent,
		field,
		take,
		...(options.value !== undefined ? { value: options.value } : {}),
	});
	if (!reply.success)
		failCommand(reply.error || 'The desktop did not settle the conflict', options.json);
	if (!options.json)
		console.log(formatSuccess(`Settled ${field} on ${agent}; the host follows shortly.`));
	printConflicts(reply, options);
}

// ---------------------------------------------------------------------------
// Hosted agents in the Left Bar
// ---------------------------------------------------------------------------

export interface FederationAgentsOptions extends FederationOptions {
	/** Only this peer's agents (a peer id). */
	peer?: string;
	/** Only the agents the Left Bar does not show yet. */
	notAdded?: boolean;
}

/** The text `federation agents` prints: per peer, each host agent and whether the Left Bar shows it. */
export function formatHostedAgents(listings: readonly HostedAgentListing[]): string {
	if (listings.length === 0) {
		return 'No host agents. `maestro-cli federation peers` shows which remotes run a Maestro host.';
	}
	const lines: string[] = [];
	let peerId: string | undefined;
	for (const listing of listings) {
		if (listing.peerId !== peerId) {
			peerId = listing.peerId;
			if (lines.length > 0) lines.push('');
			const remote = listing.peerId === listing.peerName ? '' : ` (${listing.peerName})`;
			lines.push(`${colorize('cyan', listing.peerId)}${remote}`);
		}
		const mark = listing.addedAs
			? colorize('green', 'in Left Bar')
			: colorize('yellow', 'not added');
		const group = listing.hostGroupName ? `  [${listing.hostGroupName}]` : '';
		lines.push(`  ${listing.name}  ${listing.ref}  ${mark}${group}`);
	}
	if (listings.some((listing) => !listing.addedAs)) {
		lines.push('');
		lines.push('Add one with: maestro-cli federation add <peer:agent> [--group <group>]');
	}
	return lines.join('\n');
}

/** `maestro-cli federation agents` */
export async function federationAgents(options: FederationAgentsOptions): Promise<void> {
	const reply = await request('hosted-agents', options);
	if (!reply.success)
		failCommand(reply.error || 'The desktop did not list the host agents', options.json);
	const listings = (reply.hostedAgents ?? []).filter(
		(listing) =>
			(!options.peer || listing.peerId === options.peer) && (!options.notAdded || !listing.addedAs)
	);
	console.log(
		options.json
			? JSON.stringify({ success: true, agents: listings }, null, 2)
			: formatHostedAgents(listings)
	);
}

export interface FederationAddOptions extends FederationOptions {
	group?: string;
	background?: boolean;
}

/** `maestro-cli federation add <peer:agent>` */
export async function federationAdd(agent: string, options: FederationAddOptions): Promise<void> {
	const reply = await request('add-agent', options, {
		agent,
		...(options.group ? { group: options.group } : {}),
		...(options.background ? { background: true } : {}),
	});
	if (!reply.success || !reply.added) {
		failCommand(reply.error || `Could not add ${agent}`, options.json);
	}
	const added = reply.added;
	if (options.json) {
		console.log(JSON.stringify({ success: true, agent: added }, null, 2));
		return;
	}
	console.log(formatSuccess(`Added "${added.name}" (${added.ref}) to the Left Bar`));
	console.log(`  Local agent id: ${added.id}`);
}

// ---------------------------------------------------------------------------
// Paired (zero-SSH) Federation stations & pairing session
// ---------------------------------------------------------------------------

/** Format paired zero-SSH stations for human-readable output. */
export function formatPairedStations(stations: readonly PairedStationConfig[]): string {
	if (stations.length === 0) {
		return 'No paired stations. Pair a remote Maestro with `maestro-cli federation pair start` or `maestro-cli federation pair import <invitation>`.';
	}
	const lines: string[] = [];
	for (const station of stations) {
		const status = station.enabled ? colorize('green', 'enabled') : colorize('yellow', 'disabled');
		lines.push(
			`${colorize('cyan', station.displayName)} (${station.stationId})  ${station.transport.kind}  ${station.transport.origin}  ${status}`
		);
	}
	return lines.join('\n');
}

/** `maestro-cli federation paired` */
export async function federationPaired(options: FederationOptions): Promise<void> {
	const reply = await request('paired-list', options);
	if (!reply.success) {
		failCommand(reply.error || 'Could not list paired stations', options.json);
	}
	const pairedStations = reply.pairedStations ?? [];
	if (options.json) {
		console.log(JSON.stringify({ success: true, pairedStations }, null, 2));
		return;
	}
	console.log(formatPairedStations(pairedStations));
}

/** `maestro-cli federation unpair <station-id>` */
export async function federationUnpair(
	stationId: string,
	options: FederationOptions
): Promise<void> {
	const reply = await request('paired-remove', options, { remoteId: stationId });
	if (!reply.success) {
		failCommand(reply.error || `Could not unpair station ${stationId}`, options.json);
	}
	const removed = Boolean(reply.removed);
	if (options.json) {
		console.log(JSON.stringify({ success: true, stationId, removed }, null, 2));
		return;
	}
	if (removed) {
		console.log(formatSuccess(`Unpaired station ${stationId}`));
	} else {
		console.log(`Paired station not found: ${stationId}`);
	}
}

/** Format the computers paired with this one for human-readable output. */
export function formatFederationDevices(devices: readonly FederationDeviceSummary[]): string {
	if (devices.length === 0) return 'No computer is paired with this one for Federation.';
	return devices
		.map((device) => {
			const access = device.networkAccess ? colorize('green', 'on') : colorize('yellow', 'off');
			return `${colorize('cyan', device.name)} (${device.id})  paired ${formatRelativeTime(device.createdAt)}  network access ${access}`;
		})
		.join('\n');
}

/** `maestro-cli federation devices` */
export async function federationDevices(options: FederationOptions): Promise<void> {
	const reply = await request('device-list', options);
	if (!reply.success) {
		failCommand(reply.error || 'Could not list paired devices', options.json);
	}
	const devices = reply.devices ?? [];
	if (options.json) {
		console.log(JSON.stringify({ success: true, devices }, null, 2));
		return;
	}
	console.log(formatFederationDevices(devices));
}

/** `maestro-cli federation network-access <device-id> <on|off>` */
export async function federationNetworkAccess(
	deviceId: string,
	value: string,
	options: FederationOptions
): Promise<void> {
	const allowed = readOnOff(value, options);
	const reply = await request(
		'device-network-access',
		options,
		{ deviceId, allowed },
		FEDERATION_DEVICE_CONSENT_TIMEOUT_MS
	);
	const device = reply.devices?.[0];
	if (!reply.success || !device) {
		failCommand(reply.error || `Could not change network access of ${deviceId}`, options.json);
	}
	if (options.json) {
		console.log(JSON.stringify({ success: true, device }, null, 2));
		return;
	}
	console.log(
		formatSuccess(`Network access for ${device.name} is ${device.networkAccess ? 'on' : 'off'}`)
	);
}

const AGENT_LINK_STATUS_COLOR = {
	off: 'yellow',
	offline: 'yellow',
	waiting: 'yellow',
	on: 'green',
} as const satisfies Record<AgentLinkStatus, string>;

/** Format the linked computers, and the agents each shares, for human-readable output. */
export function formatAgentLinks(links: readonly AgentLinkSummary[]): string {
	if (links.length === 0) return 'No linked computers. Pair one in Remote Desktop Access first.';
	return links
		.flatMap((link) => [
			`${colorize('cyan', link.computer)} (${link.id})  agent link ${colorize(AGENT_LINK_STATUS_COLOR[link.status], link.status)}`,
			`  ${AGENT_LINK_STATUS_TEXT[link.status]}`,
			...link.agents.map(
				(agent) => `    ${agent.name}  ${agent.id}${agent.groupHidden ? '  (hidden group)' : ''}`
			),
		])
		.join('\n');
}

/** `maestro-cli federation links` */
export async function federationLinks(options: FederationOptions): Promise<void> {
	const reply = await request('agent-links', options);
	if (!reply.success) failCommand(reply.error || 'Could not list the agent links', options.json);
	const links = reply.agentLinks ?? [];
	console.log(
		options.json ? JSON.stringify({ success: true, links }, null, 2) : formatAgentLinks(links)
	);
}

/** `maestro-cli federation link-agents <computer-id> <on|off>` */
export async function federationLinkAgents(
	linkId: string,
	value: string,
	options: FederationOptions
): Promise<void> {
	const allowed = readOnOff(value, options);
	const reply = await request(
		'agent-link-set',
		options,
		{ linkId, allowed },
		FEDERATION_DEVICE_CONSENT_TIMEOUT_MS
	);
	const link = reply.agentLinks?.[0];
	if (!reply.success || !link) {
		failCommand(reply.error || `Could not change the agent link of ${linkId}`, options.json);
	}
	if (options.json) {
		console.log(JSON.stringify({ success: true, link }, null, 2));
		return;
	}
	console.log(formatSuccess(`Agent link with ${link.computer}: ${link.status}`));
	console.log(`  ${AGENT_LINK_STATUS_TEXT[link.status]}`);
}

/** Read `on` or `off`. On waits for the person at this computer, so say that the wait is for them. */
function readOnOff(value: string, options: FederationOptions): boolean {
	if (value !== 'on' && value !== 'off') {
		failCommand('Say on or off', options.json);
	}
	const allowed = value === 'on';
	if (allowed && !options.json) {
		console.log('Waiting for an answer in the Maestro window on this computer...');
	}
	return allowed;
}

/** Format a discovery + pairing state snapshot for human-readable output. */
export function formatPairState(state: DiscoveryPairingState): string {
	const lines: string[] = [];
	const disc = state.discovery;
	const runningLabel = disc.running ? colorize('green', 'running') : colorize('yellow', 'stopped');
	lines.push(`Discovery: ${runningLabel} (generation ${disc.generation})`);

	const sourceEntries = Object.entries(disc.sources);
	if (sourceEntries.length > 0) {
		lines.push('Sources:');
		for (const [source, sourceState] of sourceEntries) {
			if (!sourceState) continue;
			lines.push(
				`  ${source}: ${sourceState.status}${sourceState.message ? ` - ${sourceState.message}` : ''}`
			);
		}
	}

	if (disc.candidates.length > 0) {
		lines.push('Candidates:');
		for (const candidate of disc.candidates) {
			const avail =
				candidate.availability === 'ready'
					? colorize('green', candidate.availability)
					: colorize('yellow', candidate.availability);
			lines.push(
				`  ${colorize('cyan', candidate.name)}  key=${candidate.key}  ${candidate.source}  ${avail}  ${candidate.endpoint}`
			);
		}
	}

	if (disc.errors.length > 0) {
		lines.push('Discovery errors:');
		for (const err of disc.errors) lines.push(`  ${colorize('red', err)}`);
	}

	const pairing = state.pairing;
	const phaseColor =
		pairing.phase === 'connected'
			? colorize('green', pairing.phase)
			: pairing.phase === 'cancelled' || pairing.phase === 'error'
				? colorize('red', pairing.phase)
				: colorize('cyan', pairing.phase);
	const details: string[] = [];
	if (pairing.instanceId) details.push(`instance=${pairing.instanceId}`);
	if (pairing.hostKey) details.push(`hostKey=${pairing.hostKey}`);
	lines.push(`Pairing: ${phaseColor}${details.length > 0 ? ` (${details.join(', ')})` : ''}`);
	if (pairing.error) {
		lines.push(`  ${colorize('red', pairing.error)}`);
	}
	return lines.join('\n');
}

function printPairStateReply(
	reply: FederationCommandResult,
	options: FederationOptions,
	fallbackError: string
): void {
	if (!reply.success || !reply.pairState) {
		failCommand(reply.error || fallbackError, options.json);
	}
	if (options.json) {
		console.log(JSON.stringify({ success: true, pairState: reply.pairState }, null, 2));
		return;
	}
	console.log(formatPairState(reply.pairState));
}

/** `maestro-cli federation pair status` */
export async function federationPairStatus(options: FederationOptions): Promise<void> {
	const reply = await request('pair-status', options);
	printPairStateReply(reply, options, 'Could not read Federation pairing status');
}

export interface FederationPairStartOptions extends FederationOptions {
	tailscale?: boolean;
	lan?: boolean;
}

/** `maestro-cli federation pair start` */
export async function federationPairStart(options: FederationPairStartOptions): Promise<void> {
	const reply = await request(
		'pair-start',
		options,
		{
			...(options.tailscale !== undefined ? { tailscale: options.tailscale } : {}),
			...(options.lan !== undefined ? { lan: options.lan } : {}),
		},
		FEDERATION_PAIR_TIMEOUT_MS
	);
	printPairStateReply(reply, options, 'Could not start Federation pairing discovery');
}

/** `maestro-cli federation pair stop` */
export async function federationPairStop(options: FederationOptions): Promise<void> {
	const reply = await request('pair-stop', options);
	printPairStateReply(reply, options, 'Could not stop Federation pairing discovery');
}

/** `maestro-cli federation pair import <invitation>` */
export async function federationPairImport(
	invitation: string,
	options: FederationOptions
): Promise<void> {
	const reply = await request('pair-import', options, { invitation }, FEDERATION_PAIR_TIMEOUT_MS);
	printPairStateReply(reply, options, 'Could not import host invitation');
}

export interface FederationPairRequestOptions extends FederationOptions {
	generation?: number | string;
	name?: string;
	silent?: boolean;
}

/** `maestro-cli federation pair request <key> --generation <n> --name <name>` */
export async function federationPairRequest(
	key: string,
	options: FederationPairRequestOptions
): Promise<void> {
	const rawGen = options.generation;
	const generation =
		typeof rawGen === 'number'
			? rawGen
			: typeof rawGen === 'string' && /^\d+$/.test(rawGen.trim())
				? Number(rawGen.trim())
				: NaN;
	if (!Number.isInteger(generation) || generation < 0) {
		failCommand('--generation must be a non-negative integer', options.json);
	}
	const name = typeof options.name === 'string' ? options.name.trim() : '';
	if (!name) {
		failCommand('--name is required', options.json);
	}
	const reply = await request(
		'pair-request',
		options,
		{
			key,
			generation,
			name,
			...(options.silent ? { silent: true } : {}),
		},
		FEDERATION_PAIR_TIMEOUT_MS
	);
	printPairStateReply(reply, options, `Could not request pairing for ${key}`);
}

/** `maestro-cli federation pair submit <pin>` */
export async function federationPairSubmit(pin: string, options: FederationOptions): Promise<void> {
	const reply = await request('pair-submit', options, { pin }, FEDERATION_PAIR_TIMEOUT_MS);
	printPairStateReply(reply, options, 'Could not submit pairing PIN');
}

/** `maestro-cli federation pair cancel` */
export async function federationPairCancel(options: FederationOptions): Promise<void> {
	const reply = await request('pair-cancel', options);
	printPairStateReply(reply, options, 'Could not cancel pairing');
}

// ---------------------------------------------------------------------------
// Remote peer providers & models
// ---------------------------------------------------------------------------

/** Format providers reported by a remote Federation peer. */
export function formatFederationProviders(providers: readonly ProviderInfo[]): string {
	if (providers.length === 0) {
		return 'No providers reported.';
	}
	const lines: string[] = [];
	for (const provider of providers) {
		const status = provider.available
			? colorize('green', 'available')
			: colorize('red', 'unavailable');
		const version = provider.version ? `  v${provider.version}` : '';
		const reason =
			!provider.available && provider.unavailableReason ? `  - ${provider.unavailableReason}` : '';
		lines.push(`${colorize('cyan', provider.id)} (${provider.name})  ${status}${version}${reason}`);
	}
	return lines.join('\n');
}

/** `maestro-cli federation providers <peer>` */
export async function federationProviders(peer: string, options: FederationOptions): Promise<void> {
	const reply = await request('providers', options, { peer }, FEDERATION_REMOTE_QUERY_TIMEOUT_MS);
	if (!reply.success) {
		failCommand(reply.error || `Could not list providers on ${peer}`, options.json);
	}
	const providers = reply.providers ?? [];
	if (options.json) {
		console.log(JSON.stringify({ success: true, peer, providers }, null, 2));
		return;
	}
	console.log(formatFederationProviders(providers));
}

export interface FederationModelsOptions extends FederationOptions {
	refresh?: boolean;
}

/** `maestro-cli federation models <peer> <provider>` */
export async function federationModels(
	peer: string,
	provider: string,
	options: FederationModelsOptions
): Promise<void> {
	const reply = await request(
		'models',
		options,
		{
			peer,
			provider,
			...(options.refresh ? { refresh: true } : {}),
		},
		FEDERATION_REMOTE_QUERY_TIMEOUT_MS
	);
	if (!reply.success) {
		failCommand(reply.error || `Could not list models for ${provider} on ${peer}`, options.json);
	}
	const models = reply.models ?? [];
	if (options.json) {
		console.log(JSON.stringify({ success: true, peer, provider, models }, null, 2));
		return;
	}
	if (models.length === 0) {
		console.log(`No models reported for ${provider} on ${peer}.`);
		return;
	}
	console.log(models.join('\n'));
}
