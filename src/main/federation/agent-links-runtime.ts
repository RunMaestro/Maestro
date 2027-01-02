/** Wire the linked-agents service (`agent-links.ts`) to the app: its stores, its web server, its stations. */

import type { AgentLinkFrame, LinkedAgent } from '../../shared/agentLinks';
import type { PairedStationConfig } from '../../shared/federationCommands';
import type { Group } from '../../shared/types';
import { filterLiveAgents, type EncoreFeaturesInput } from '../../shared/agentVisibility';
import { agentGroupLookup } from '../../shared/groupHierarchy';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import type { WebServer } from '../web-server';
import { AgentLinkService, setAgentLinkService, type AgentLinkPort } from './agent-links';
import { getPairedStationsStore } from './paired-stations-store';

/** What sharing reads of a stored agent. */
export interface StoredAgent {
	id: string;
	name: string;
	toolType: string;
	groupId?: string;
	peerDescription?: string;
	liftedTo?: unknown;
}

export interface AgentLinkRuntimeDeps {
	getWebServer(): WebServer | null;
	readSessions(): StoredAgent[];
	readGroups(): Group[];
	readEncoreFeatures(): EncoreFeaturesInput;
}

/** What one live station connection needs from the service. */
export interface StationAgentLink {
	receive(frame: Record<string, unknown>): void;
	close(): void;
}

/**
 * The agents this computer shares: those that run here, the ones on an SSH remote included. An
 * agent hosted on another Maestro is left out, so a link never reaches past the computer it names.
 */
export function shareableAgents(
	sessions: StoredAgent[],
	groups: readonly Group[],
	encoreFeatures: EncoreFeaturesInput
): LinkedAgent[] {
	const groupOf = agentGroupLookup(groups);
	return filterLiveAgents(sessions, encoreFeatures)
		.filter((agent) => agent.toolType !== 'terminal' && !readLiftedTo(agent.liftedTo))
		.map((agent) => ({
			id: agent.id,
			name: agent.name,
			toolType: agent.toolType,
			...(agent.peerDescription?.trim() ? { peerDescription: agent.peerDescription } : {}),
			...(groupOf(agent.groupId).groupHidden ? { groupHidden: true } : {}),
		}));
}

/** Create the one service. It holds no timer and reads nothing until a paired computer connects. */
export function startAgentLinks(deps: AgentLinkRuntimeDeps): AgentLinkService {
	const requireServer = (): WebServer => {
		const server = deps.getWebServer();
		if (!server) throw new Error("Maestro's server is still starting. Try again in a moment.");
		return server;
	};
	const service = new AgentLinkService({
		agents: () =>
			shareableAgents(deps.readSessions(), deps.readGroups(), deps.readEncoreFeatures()),
		stored: async () => [
			...((await deps.getWebServer()?.pairedComputers.federationDevices()) ?? []).map((device) => ({
				id: device.id,
				computer: device.name,
				pairedAs: 'device' as const,
				allowed: device.agentLink === true,
			})),
			...getPairedStationsStore()
				.list()
				.map((station) => ({
					id: station.stationId,
					computer: station.displayName,
					pairedAs: 'station' as const,
					allowed: station.agentLink === true,
				})),
		],
		setAllowed: async (id, allowed, byPerson) => {
			const stations = getPairedStationsStore();
			const station = stations.get(id);
			const devices = requireServer().pairedComputers;
			// An agent can run the command, so the command alone must not open this computer's agents.
			if (allowed && !byPerson) {
				const computer =
					station?.displayName ?? devices.federationDevice(id)?.name ?? 'that computer';
				await devices.askOwner({
					title: 'Agent link request',
					message: `Link the agents on this computer with the agents on ${computer}?`,
					detail:
						"A command on this computer asked for this. Once the owner of that computer allows it too, every agent there can consult and delegate to every agent here, and the other way around. If you didn't start this, choose Keep off.",
				});
			}
			if (!station) await devices.setAgentLink(id, allowed);
			else if (!(await stations.setAgentLink(id, allowed)))
				throw new Error('That computer is no longer paired.');
		},
		consult: (params) => requireServer().consultAgentFromMain(params),
		dispatch: ({ agentId, text, consultChain, visible }) =>
			requireServer().newAITabWithPromptFromMain(agentId, text, {
				hidden: visible !== true,
				consultChain,
			}),
	});
	setAgentLinkService(service);
	return service;
}

/** The pairing computer's end: join a connected station to the service. */
export function connectStationAgentLink(
	service: AgentLinkService,
	station: PairedStationConfig,
	send: (frame: AgentLinkFrame) => boolean
): StationAgentLink {
	const { stationId, displayName } = station;
	const port: AgentLinkPort = {
		computer: displayName,
		allowed: () => getPairedStationsStore().get(stationId)?.agentLink === true,
		send,
	};
	const close = service.attach(stationId, port);
	return { receive: (frame) => service.receive(stationId, port, frame), close };
}
