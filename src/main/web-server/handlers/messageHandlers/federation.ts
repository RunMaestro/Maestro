/**
 * Federation WebSocket handler: `federation_command`, the CLI half of the desktop's peer mirror
 * (`maestro-cli federation peers|reconnect|agents|add|...`, FED-SSH-05).
 *
 * Routed to the ONE `PeerMirrorService` the `federation:*` IPC handlers and the Left Bar read, so
 * `peers` prints what the desktop shows and `reconnect` runs the same reload as the Left Bar's
 * Reconnect. Before boot starts the service there is none, and every action is refused with
 * `FEDERATION_NOT_RUNNING_MESSAGE`.
 *
 * CLI ONLY: the socket must have presented this boot's CLI secret (`client.cli`). `reconnect` dials
 * SSH, and every `federation:` IPC channel is already kept off the web-desktop bridge.
 */

import { logger } from '../../../utils/logger';
import {
	autoFederationSnapshot,
	getComeHomeRunner,
	getPeerMirrorService,
	runAutoFederationNow,
} from '../../../federation';
import { requestFederationWindow } from '../../../federation/federation-window';
import { getPairedStationsStore } from '../../../federation/paired-stations-store';
import { removePairedStation } from '../../../federation/pairing-registry';
import { getAgentLinkService } from '../../../federation/agent-links';
import { parseAgentLinkCall } from '../../../../shared/agentLinks';
const loadPairingSession = () => import('../../../federation/pairing-session');
import {
	findMirrorPeer,
	type MirroredPeerAddress,
	type MirrorPeerSummary,
} from '../../../../shared/maestro-lib/client/peer-mirror';
import type { AgentCreateInput } from '../../../../shared/maestro-lib/client/types';
import {
	FEDERATION_COMMAND_ACTIONS,
	FEDERATION_COMMAND_RESULT,
	FEDERATION_NOT_RUNNING_MESSAGE,
	type FederationCommandAction,
	type FederationCommandResult,
	type FederationDeviceSummary,
} from '../../../../shared/federationCommands';
import { LOG_CONTEXT } from './shared';
import type { PairedDevice } from '../../../lite/pairing/paired-devices';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

const ACTIONS: ReadonlySet<string> = new Set<FederationCommandAction>(FEDERATION_COMMAND_ACTIONS);

function toDeviceSummary(device: PairedDevice): FederationDeviceSummary {
	const { id, name, createdAt } = device;
	return { id, name, createdAt, networkAccess: device.networkAccess === true };
}

function resolveTargetPeer(
	peers: readonly MirrorPeerSummary[],
	raw: Record<string, unknown>,
	missingError: string
): { ok: true; target: MirroredPeerAddress } | { ok: false; error: string } {
	const remoteId = typeof raw.remoteId === 'string' ? raw.remoteId.trim() : '';
	if (remoteId) {
		return { ok: true, target: { remoteId } };
	}
	const ref = typeof raw.peer === 'string' ? raw.peer.trim() : '';
	if (!ref) {
		return { ok: false, error: missingError };
	}
	const match = findMirrorPeer(peers, ref);
	if (!match.ok) {
		return { ok: false, error: match.error };
	}
	return { ok: true, target: match.peer.peerId };
}

export async function handleFederationCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const reply = (payload: FederationCommandResult) => {
		ctx.send(client, { type: FEDERATION_COMMAND_RESULT, ...payload, requestId: message.requestId });
	};

	if (!client.cli) {
		logger.warn(`[Web] Refused federation_command from non-CLI client ${client.id}`, LOG_CONTEXT);
		reply({ success: false, error: 'Federation is not available over the web interface' });
		return;
	}

	const action = message.action;
	if (typeof action !== 'string' || !ACTIONS.has(action)) {
		reply({ success: false, error: `Unknown federation action: ${String(action)}` });
		return;
	}

	logger.info(`[Web] federation_command: ${action}`, LOG_CONTEXT);

	try {
		// Automatic Federation answers whether or not it runs: while hosted agents are off, the
		// idle snapshot, exactly as the desktop's Settings shows it. Nothing dials.
		if (action === 'auto-status' || action === 'auto-run') {
			const snapshot =
				action === 'auto-run' ? await runAutoFederationNow() : autoFederationSnapshot();
			// It also reports what the job that brought moved agents home did this launch.
			const comeHome = getComeHomeRunner()?.lastReport() ?? undefined;
			reply({ success: true, auto: comeHome ? { ...snapshot, comeHome } : snapshot });
			return;
		}

		// Station links live in the desktop profile and can be listed or removed while
		// hosting is off. The window also validates whether a host is reachable before linking.
		if (action === 'stations') {
			reply(await requestFederationWindow({ action }));
			return;
		}
		if (
			action === 'link-station' ||
			action === 'unlink-station' ||
			action === 'collapse-station' ||
			action === 'expand-station' ||
			action === 'collapse-station-group' ||
			action === 'expand-station-group'
		) {
			const { remoteId, group } = message as Record<string, unknown>;
			if (typeof remoteId !== 'string' || !remoteId.trim()) {
				reply({ success: false, error: 'Name the station by its SSH remote ID' });
				return;
			}
			const groupAction = action === 'collapse-station-group' || action === 'expand-station-group';
			if (groupAction ? typeof group !== 'string' || !group.trim() : group !== undefined) {
				reply({
					success: false,
					error: 'Name a host group by its ID for station collapse or expand',
				});
				return;
			}
			reply(
				await requestFederationWindow({
					action:
						action === 'collapse-station-group'
							? 'collapse-station'
							: action === 'expand-station-group'
								? 'expand-station'
								: action,
					remoteId: remoteId.trim(),
					...(typeof group === 'string' ? { group } : {}),
				})
			);
			return;
		}

		const raw = message as Record<string, unknown>;

		// Paired (zero-SSH) station store and pairing session live in main and work
		// whether or not PeerMirrorService is currently active.
		if (action === 'paired-list') {
			reply({ success: true, pairedStations: getPairedStationsStore().list() });
			return;
		}
		if (action === 'paired-remove') {
			const stationId = raw.remoteId;
			if (typeof stationId !== 'string' || !stationId.trim()) {
				reply({ success: false, error: 'Name the paired station by its station ID' });
				return;
			}
			const removed = await removePairedStation(stationId.trim());
			reply({ success: true, removed });
			return;
		}
		// The other direction: the computers that paired with this one, owned by the web server.
		if (action === 'device-list' || action === 'device-network-access') {
			const { getFederationDevices, setFederationDeviceNetworkAccess } = ctx.callbacks;
			if (!getFederationDevices || !setFederationDeviceNetworkAccess) {
				reply({
					success: false,
					error: 'Paired devices are not available yet. Try again shortly.',
				});
				return;
			}
			if (action === 'device-list') {
				reply({ success: true, devices: (await getFederationDevices()).map(toDeviceSummary) });
				return;
			}
			const { deviceId, allowed } = raw;
			if (typeof deviceId !== 'string' || !deviceId || typeof allowed !== 'boolean') {
				reply({ success: false, error: 'Name the device by its ID, and say on or off' });
				return;
			}
			const device = await setFederationDeviceNetworkAccess(deviceId, allowed);
			reply({ success: true, devices: [toDeviceSummary(device)] });
			return;
		}
		if (action === 'agent-links' || action === 'agent-link-set' || action === 'agent-link-call') {
			const links = getAgentLinkService();
			if (!links) {
				reply({ success: false, error: 'Agent links are not ready yet. Try again shortly.' });
				return;
			}
			if (action === 'agent-links') {
				reply({ success: true, agentLinks: await links.list() });
				return;
			}
			if (action === 'agent-link-set') {
				const { linkId, allowed } = raw;
				if (typeof linkId !== 'string' || !linkId || typeof allowed !== 'boolean') {
					reply({ success: false, error: 'Name the linked computer by its ID, and say on or off' });
					return;
				}
				// A command, so turning it on asks the person at this computer first.
				reply({ success: true, agentLinks: [await links.setAllowed(linkId, allowed, false)] });
				return;
			}
			const call = parseAgentLinkCall(raw.call);
			if (typeof call === 'string') {
				reply({ success: false, error: call });
				return;
			}
			reply({ success: true, linkOutcome: await links.call(call) });
			return;
		}
		if (action === 'pair-status') {
			const { ensureSharedFederationPairingSession } = await loadPairingSession();
			const session = await ensureSharedFederationPairingSession();
			reply({ success: true, pairState: session.status() });
			return;
		}
		if (action === 'pair-start') {
			const { ensureSharedFederationPairingSession } = await loadPairingSession();
			const session = await ensureSharedFederationPairingSession();
			const pairState = await session.start({
				...(raw.tailscale !== undefined ? { tailscale: Boolean(raw.tailscale) } : {}),
				...(raw.lan !== undefined ? { lan: Boolean(raw.lan) } : {}),
			});
			reply({ success: true, pairState });
			return;
		}
		if (action === 'pair-stop') {
			const { ensureSharedFederationPairingSession } = await loadPairingSession();
			const session = await ensureSharedFederationPairingSession();
			await session.stop();
			reply({ success: true, pairState: session.status() });
			return;
		}
		if (action === 'pair-import') {
			const invitation = raw.invitation;
			if (typeof invitation !== 'string' || !invitation.trim()) {
				reply({ success: false, error: 'Host invitation required' });
				return;
			}
			const { ensureSharedFederationPairingSession } = await loadPairingSession();
			const session = await ensureSharedFederationPairingSession();
			const pairState = await session.importInvitation(invitation);
			reply({ success: true, pairState });
			return;
		}
		if (action === 'pair-request') {
			const { key, generation, name, silent } = raw;
			if (typeof key !== 'string' || !key.trim()) {
				reply({ success: false, error: 'Missing candidate key' });
				return;
			}
			if (typeof generation !== 'number' || !Number.isInteger(generation)) {
				reply({ success: false, error: 'Missing discovery generation' });
				return;
			}
			const { ensureSharedFederationPairingSession } = await loadPairingSession();
			const session = await ensureSharedFederationPairingSession();
			const pairState = await session.request({
				key: key.trim(),
				generation,
				name: typeof name === 'string' ? name : '',
				...(silent === true ? { silent: true } : {}),
			});
			reply({ success: true, pairState });
			return;
		}
		if (action === 'pair-submit') {
			const pin = raw.pin;
			if (typeof pin !== 'string' || !pin.trim()) {
				reply({ success: false, error: 'PIN required' });
				return;
			}
			const { ensureSharedFederationPairingSession } = await loadPairingSession();
			const session = await ensureSharedFederationPairingSession();
			const pairState = await session.submit(pin.trim());
			reply({ success: true, pairState });
			return;
		}
		if (action === 'pair-cancel') {
			const { ensureSharedFederationPairingSession } = await loadPairingSession();
			const session = await ensureSharedFederationPairingSession();
			const pairState = await session.cancel();
			reply({ success: true, pairState });
			return;
		}

		const service = getPeerMirrorService();
		if (!service) {
			reply({ success: false, error: FEDERATION_NOT_RUNNING_MESSAGE });
			return;
		}

		if (action === 'peers') {
			reply({ success: true, peers: service.peers() });
			return;
		}
		if (action === 'conflicts') {
			reply(await requestFederationWindow({ action: 'list' }));
			return;
		}
		if (action === 'settings-fields') {
			const { agent } = message as Record<string, unknown>;
			if (typeof agent !== 'string' || !agent.trim()) {
				reply({ success: false, error: 'Name the hosted agent (peer:agent)' });
				return;
			}
			reply(await requestFederationWindow({ action: 'fields', agent }));
			return;
		}
		if (action === 'resolve-conflict') {
			const { agent, field, take, value } = message as Record<string, unknown>;
			if (typeof agent !== 'string' || !agent.trim()) {
				reply({ success: false, error: 'Name the hosted agent (peer:agent)' });
				return;
			}
			if (typeof field !== 'string' || !field.trim()) {
				reply({ success: false, error: 'Name the field to settle' });
				return;
			}
			if (take !== 'host' && take !== 'local' && take !== 'value') {
				reply({ success: false, error: 'Say which value to take: host, local, or value' });
				return;
			}
			if (take === 'value' && typeof value !== 'string') {
				reply({ success: false, error: 'A merged value needs the text to use' });
				return;
			}
			reply(
				await requestFederationWindow({
					action: 'resolve',
					agent,
					field,
					resolution:
						take === 'value'
							? { take: 'value', value: (value as string).trim() || undefined }
							: { take },
				})
			);
			return;
		}
		if (action === 'hosted-agents') {
			reply(await requestFederationWindow({ action: 'hosted-agents' }));
			return;
		}
		if (action === 'add-agent') {
			const { agent, group, background } = message as Record<string, unknown>;
			if (typeof agent !== 'string' || !agent.trim()) {
				reply({ success: false, error: 'Name the host agent to add (peer:agent)' });
				return;
			}
			reply(
				await requestFederationWindow({
					action: 'add-agent',
					agent: agent.trim(),
					...(typeof group === 'string' && group.trim() ? { group: group.trim() } : {}),
					...(background === true ? { background: true } : {}),
				})
			);
			return;
		}
		if (action === 'create-agent') {
			const resolved = resolveTargetPeer(
				service.peers(),
				raw,
				'Name the station or peer to create the agent on'
			);
			if (!resolved.ok) {
				reply({ success: false, error: resolved.error });
				return;
			}
			const createInput = raw.createInput;
			if (!createInput || typeof createInput !== 'object' || Array.isArray(createInput)) {
				reply({ success: false, error: 'Missing agent creation input.' });
				return;
			}
			const inputObj = createInput as Record<string, unknown>;
			if (
				typeof inputObj.name !== 'string' ||
				!inputObj.name.trim() ||
				typeof inputObj.provider !== 'string' ||
				!inputObj.provider.trim() ||
				typeof inputObj.cwd !== 'string' ||
				!inputObj.cwd.trim()
			) {
				reply({ success: false, error: 'Agent creation input requires name, provider, and cwd.' });
				return;
			}
			const created = await service.createAgent(resolved.target, createInput as AgentCreateInput);
			reply(
				created.ok
					? { success: true, createdAgent: created.agent }
					: { success: false, error: created.error }
			);
			return;
		}
		if (action === 'providers') {
			const resolved = resolveTargetPeer(
				service.peers(),
				raw,
				'Name the peer to list providers for'
			);
			if (!resolved.ok) {
				reply({ success: false, error: resolved.error });
				return;
			}
			const listed = await service.listProviders(resolved.target);
			reply(
				listed.ok
					? { success: true, providers: listed.providers }
					: { success: false, error: listed.error }
			);
			return;
		}
		if (action === 'models') {
			const resolved = resolveTargetPeer(service.peers(), raw, 'Name the peer to list models for');
			if (!resolved.ok) {
				reply({ success: false, error: resolved.error });
				return;
			}
			const provider = raw.provider;
			if (typeof provider !== 'string' || !provider.trim()) {
				reply({ success: false, error: 'Name the provider to list models for' });
				return;
			}
			const refresh = raw.refresh === true ? true : raw.refresh === false ? false : undefined;
			const listed = await service.listModels(resolved.target, provider.trim(), refresh);
			reply(
				listed.ok
					? { success: true, models: listed.models }
					: { success: false, error: listed.error }
			);
			return;
		}
		const ref = message.peer;
		if (typeof ref !== 'string' || !ref.trim()) {
			reply({ success: false, error: 'Name the peer to reconnect' });
			return;
		}
		const match = findMirrorPeer(service.peers(), ref);
		if (!match.ok) {
			reply({ success: false, error: match.error });
			return;
		}
		const result = await service.reconnect(match.peer.peerId);
		reply({
			success: result.ok,
			...(result.error ? { error: result.error } : {}),
			...(result.peer ? { peer: result.peer } : {}),
		});
	} catch (error) {
		reply({ success: false, error: error instanceof Error ? error.message : String(error) });
	}
}
