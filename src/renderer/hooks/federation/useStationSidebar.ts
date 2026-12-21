import { useMemo } from 'react';
import { shallow } from 'zustand/shallow';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { normalizeGroupHierarchy } from '../../../shared/groupHierarchy';
import { readLiftedTo } from '../../../shared/maestro-lib/agents/lift-pointer';
import type { MirroredPeer } from '../../../shared/maestro-lib/client/peer-mirror';
import {
	linkedStationRemoteId,
	stationGroupId,
	useFederationStationStore,
} from '../../services/federationStations';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { Group, Session } from '../../types';

export {
	stationRemoteOfGroup,
	stationGroupCollapsed,
	setStationGroupCollapsed,
} from '../../services/federationStations';

/** Ignore roster, queue and turn updates that leave the station controls unchanged. */
export function useStationPeers() {
	return useStoreWithEqualityFn(
		usePeerMirrorStore,
		({ order, peers }) =>
			order.map((id) => {
				const { remoteId, peerId, name, connection } = peers[id];
				return { remoteId, peerId, name, connection };
			}),
		(a, b) => a.length === b.length && a.every((peer, index) => shallow(peer, b[index]))
	);
}

type StationLinks = ReturnType<typeof useFederationStationStore.getState>['links'];
type StationPeer = ReturnType<typeof useStationPeers>[number];
type StationPeers = (StationPeer & Partial<Pick<MirroredPeer, 'agents' | 'groups'>>)[];

/** Subscribe to membership and hierarchy without re-projecting for every streamed turn. */
function useStationPlacementPeers() {
	return useStoreWithEqualityFn(
		usePeerMirrorStore,
		({ order, peers }) => order.map((id) => peers[id]),
		(a, b) =>
			a.length === b.length &&
			a.every((peer, index) => {
				const before = b[index];
				return (
					peer.remoteId === before.remoteId &&
					peer.peerId === before.peerId &&
					peer.name === before.name &&
					peer.connection === before.connection &&
					peer.groups === before.groups &&
					(peer.agents === before.agents ||
						(peer.agents.length === before.agents.length &&
							peer.agents.every((agent, i) => {
								const previous = before.agents[i];
								return (
									agent.id === previous.id &&
									agent.groupId === previous.groupId &&
									agent.parentSessionId === previous.parentSessionId &&
									agent.worktreeBranch === previous.worktreeBranch
								);
							})))
				);
			})
	);
}

export function describeLinkedStations(links: StationLinks, peers: StationPeers) {
	const byRemote = new Map(peers.map((peer) => [peer.remoteId, peer]));
	const stations = links
		.filter((link) => link.linked)
		.map((link) => {
			const peer = byRemote.get(link.remoteId);
			return { ...link, name: peer?.name ?? link.name, peerId: peer?.peerId ?? link.peerId, peer };
		});
	return stations.map((station) => {
		const { name, peer, remoteId } = station;
		const duplicateName = stations.some((other) => other !== station && other.name === name);
		const suffix = peer && peer.peerId !== name ? peer.peerId : remoteId;
		return { ...station, label: duplicateName ? `${name} · ${suffix}` : name };
	});
}

/** Project local placement for the Left Bar and its keyboard navigation. */
export function projectStationSidebar(
	sessions: Session[],
	groups: Group[],
	links: StationLinks,
	peers: StationPeers,
	hosting: boolean,
	isSecondaryWindow: boolean,
	collapsedGroups: Readonly<Record<string, boolean>> = {}
) {
	const stations = describeLinkedStations(links, peers);
	const remoteIds = new Set(stations.map((station) => station.remoteId));
	const bySessionId = new Map<string, { remoteId: string; agentId: string }>();
	const duplicateIds = new Set<string>();
	const byHostAgent = new Map<string, Map<string, { id: string; createdByStation: boolean }>>();
	if (remoteIds.size) {
		for (const session of sessions) {
			const pointer = readLiftedTo(session.liftedTo);
			if (!pointer) continue;
			const remoteId = linkedStationRemoteId(pointer, links, peers);
			if (!remoteId || !remoteIds.has(remoteId)) continue;
			bySessionId.set(session.id, { remoteId, agentId: pointer.agentId });
			const seen =
				byHostAgent.get(remoteId) ?? new Map<string, { id: string; createdByStation: boolean }>();
			byHostAgent.set(remoteId, seen);
			const prior = seen.get(pointer.agentId);
			const createdByStation = !!pointer.stationRemoteId;
			if (!prior || (prior.createdByStation && !createdByStation)) {
				if (prior) duplicateIds.add(prior.id);
				seen.set(pointer.agentId, { id: session.id, createdByStation });
			} else {
				duplicateIds.add(session.id);
			}
		}
	}
	const ownedRemoteIds = new Set(byHostAgent.keys());
	const visibleStations = stations.filter(
		({ remoteId }) => !isSecondaryWindow || ownedRemoteIds.has(remoteId)
	);
	const stationsByGroupId = new Map(
		visibleStations.map((station) => {
			const { remoteId, label, collapsed, peer } = station;
			const connection = peer?.connection;
			const group: Group = {
				id: stationGroupId(remoteId),
				name: label,
				emoji: '',
				collapsed: collapsed === true,
			};
			const status = !hosting
				? 'Federation off'
				: connection === 'connected'
					? 'Connected'
					: connection === 'reconnecting'
						? 'Reconnecting'
						: connection === 'connecting'
							? 'Connecting'
							: 'Offline';
			return [group.id, { remoteId, group, status }] as const;
		})
	);
	const hostGroupsByRemote = new Map<string, Map<string, Group>>();
	const hostAgentsByRemote = new Map(
		visibleStations.map(({ remoteId, peer }) => [
			remoteId,
			new Map(peer?.agents?.map((agent) => [agent.id, agent])),
		])
	);
	const hostGroups: Group[] = [];
	for (const { remoteId, peer } of visibleStations) {
		const hostGroupRecords = normalizeGroupHierarchy(
			(peer?.groups ?? []).map((group) => ({
				id: group.id,
				name: group.name,
				emoji: typeof group.emoji === 'string' ? group.emoji : '',
				kind: group.kind,
				icon: typeof group.icon === 'string' ? group.icon : undefined,
				color: typeof group.color === 'string' ? group.color : undefined,
				parentGroupId: group.parentGroupId,
				collapsed: false,
			}))
		);
		const byId = new Map<string, Group>();
		for (const group of hostGroupRecords) {
			const id = stationGroupId(remoteId, group.id);
			const projected = {
				...group,
				id,
				parentGroupId: stationGroupId(remoteId, group.parentGroupId),
				collapsed: collapsedGroups[id] === true,
			};
			byId.set(group.id, projected);
			hostGroups.push(projected);
		}
		hostGroupsByRemote.set(remoteId, byId);
	}
	return {
		stationsByGroupId,
		groups: stationsByGroupId.size
			? [
					...groups,
					...Array.from(stationsByGroupId.values(), (station) => station.group),
					...hostGroups,
				]
			: groups,
		sessions: bySessionId.size
			? sessions
					.filter((session) => !duplicateIds.has(session.id))
					.map((session) => {
						const placement = bySessionId.get(session.id);
						if (placement) {
							const { remoteId, agentId } = placement;
							const hostAgents = hostAgentsByRemote.get(remoteId);
							const agent = hostAgents?.get(agentId);
							const hostParent = agent?.parentSessionId && hostAgents?.get(agent.parentSessionId);
							// The sidebar renders a single level of worktrees.
							const parent =
								hostParent && !hostParent.parentSessionId && hostParent.id !== agentId
									? hostParent
									: undefined;
							const localParent = parent ? byHostAgent.get(remoteId)?.get(parent.id) : undefined;
							// Inherit the host group's placement even when the parent row belongs to another window.
							const hostGroupId = parent ? parent.groupId : agent?.groupId;
							const groupId = hostGroupId && hostGroupsByRemote.get(remoteId)?.get(hostGroupId)?.id;
							const worktreeBranch = agent ? agent.worktreeBranch : session.worktreeBranch;
							return {
								...session,
								groupId: groupId || stationGroupId(remoteId),
								parentSessionId: localParent?.id,
								worktreeBranch: typeof worktreeBranch === 'string' ? worktreeBranch : undefined,
							};
						}
						// A local worktree keeps its own placement when its parent is shown at a station.
						if (session.parentSessionId && bySessionId.has(session.parentSessionId)) {
							return { ...session, parentSessionId: undefined };
						}
						return session;
					})
			: sessions,
	};
}

export function useStationSidebar(
	sessions: Session[],
	groups: Group[],
	isSecondaryWindow: boolean
) {
	const links = useFederationStationStore((s) => s.links);
	const collapsedGroups = useFederationStationStore((s) => s.collapsedGroups);
	const peers = useStationPlacementPeers();
	const hosting = useSettingsStore((s) => s.federationHostedAgents === true);
	return useMemo(
		() =>
			projectStationSidebar(
				sessions,
				groups,
				links,
				peers,
				hosting,
				isSecondaryWindow,
				collapsedGroups
			),
		[sessions, groups, links, peers, hosting, isSecondaryWindow, collapsedGroups]
	);
}
