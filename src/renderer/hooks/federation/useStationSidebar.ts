import { useMemo } from 'react';
import { shallow } from 'zustand/shallow';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { readLiftedTo } from '../../../shared/maestro-lib/agents/lift-pointer';
import { useFederationStationStore } from '../../services/federationStations';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { Group, Session } from '../../types';

const STATION_GROUP_PREFIX = 'federation-station:';

export function stationRemoteOfGroup(groupId: string | undefined): string | undefined {
	return groupId?.startsWith(STATION_GROUP_PREFIX)
		? groupId.slice(STATION_GROUP_PREFIX.length)
		: undefined;
}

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
type StationPeers = ReturnType<typeof useStationPeers>;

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
	isSecondaryWindow: boolean
) {
	const byPeerId = new Map(peers.map((peer) => [peer.peerId, peer.remoteId]));
	const stations = describeLinkedStations(links, peers);
	const savedAliases = new Map<string, string | undefined>();
	for (const { linked, peerId, remoteId } of links) {
		if (!linked || !peerId || byPeerId.has(peerId)) continue;
		// A renamed station may still have rows that only know its saved peer ID.
		// Use that alias only when no current peer or other saved station claims it.
		savedAliases.set(peerId, savedAliases.has(peerId) ? undefined : remoteId);
	}
	const remoteIds = new Set(stations.map((station) => station.remoteId));
	const bySessionId = new Map<string, string>();
	const duplicateIds = new Set<string>();
	if (remoteIds.size) {
		const byHostAgent = new Map<string, Map<string, { id: string; createdByStation: boolean }>>();
		for (const session of sessions) {
			const pointer = readLiftedTo(session.liftedTo);
			if (!pointer) continue;
			const ssh = session.sessionSshRemoteConfig;
			const remoteId =
				pointer.stationRemoteId ??
				(ssh?.enabled ? ssh.remoteId : undefined) ??
				byPeerId.get(pointer.peer) ??
				savedAliases.get(pointer.peer);
			if (!remoteId || !remoteIds.has(remoteId)) continue;
			bySessionId.set(session.id, remoteId);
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
	const ownedRemoteIds = new Set(bySessionId.values());
	const stationsByGroupId = new Map(
		stations
			.filter(({ remoteId }) => !isSecondaryWindow || ownedRemoteIds.has(remoteId))
			.map((station) => {
				const { remoteId, label, collapsed, peer } = station;
				const connection = peer?.connection;
				const group: Group = {
					id: STATION_GROUP_PREFIX + remoteId,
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
	return {
		stationsByGroupId,
		groups: stationsByGroupId.size
			? [...groups, ...Array.from(stationsByGroupId.values(), (station) => station.group)]
			: groups,
		sessions: bySessionId.size
			? sessions
					.filter((session) => !duplicateIds.has(session.id))
					.map((session) => {
						const remoteId = bySessionId.get(session.id);
						if (remoteId) {
							return {
								...session,
								groupId: STATION_GROUP_PREFIX + remoteId,
								parentSessionId: undefined,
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
	const peers = useStationPeers();
	const hosting = useSettingsStore((s) => s.federationHostedAgents === true);
	return useMemo(
		() => projectStationSidebar(sessions, groups, links, peers, hosting, isSecondaryWindow),
		[sessions, groups, links, peers, hosting, isSecondaryWindow]
	);
}
