import { create } from 'zustand';
import type {
	FederationStationRequest,
	FederationWindowReply,
} from '../../shared/federationCommands';
import { readLiftedTo, type LiftedToPointer } from '../../shared/maestro-lib/agents/lift-pointer';
import {
	hostReportIsCurrent,
	type MirroredPeer,
} from '../../shared/maestro-lib/client/peer-mirror';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import { useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import type { Session } from '../types';
import { logger } from '../utils/logger';
import { safeLocalStorage, safeStorageGet } from '../utils/safeLocalStorage';
import { buildHostedAgentSession } from './hostedAgents';
import { cleanupLocalAgent, removeLocalAgentRows } from './localAgentRemoval';
import { askForHostReport } from './peerMirror';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';

const STATION_KEY_PREFIX = 'maestro.federation.station:';

interface StationLink {
	remoteId: string;
	name: string;
	peerId?: string;
	collapsed?: boolean;
	/** Keep an explicit unlink so a restart can finish removing its persisted pointers. */
	linked: boolean;
}

function readStationLinks(): StationLink[] {
	const storage = safeLocalStorage();
	if (!storage) return [];
	const links: StationLink[] = [];
	for (let i = 0; i < storage.length; i++) {
		const key = storage.key(i);
		if (!key?.startsWith(STATION_KEY_PREFIX)) continue;
		const remoteId = key.slice(STATION_KEY_PREFIX.length);
		const raw = safeStorageGet(key);
		if (!remoteId || !raw) continue;
		try {
			const link = JSON.parse(raw);
			if (typeof link?.name === 'string' && typeof link.linked === 'boolean') {
				links.push({
					remoteId,
					name: link.name,
					linked: link.linked,
					peerId: typeof link.peerId === 'string' ? link.peerId : undefined,
					collapsed: link.collapsed === true,
				});
			}
		} catch {
			// A damaged setting does not stand for an unlink.
		}
	}
	return links;
}

interface FederationStationState {
	links: StationLink[];
}

export const useFederationStationStore = create<FederationStationState>()(() => ({ links: [] }));

/** The exact SSH identity, undefined for ordinary label routing, or null for a conflicting alias. */
export function linkedStationRemoteId(
	pointer: LiftedToPointer,
	ssh: Session['sessionSshRemoteConfig'],
	links: readonly StationLink[] = useFederationStationStore.getState().links,
	peers: readonly Pick<MirroredPeer, 'remoteId' | 'peerId'>[] = Object.values(
		usePeerMirrorStore.getState().peers
	)
): string | null | undefined {
	const boundRemote = pointer.stationRemoteId ?? pointer.hostRemoteId;
	if (boundRemote) return boundRemote;
	const remoteId = ssh?.enabled ? ssh.remoteId : undefined;
	if (remoteId)
		return links.some((link) => link.linked && link.remoteId === remoteId) ? remoteId : undefined;
	if (links.length === 0) return undefined;

	const claims = new Set(
		peers.filter((peer) => peer.peerId === pointer.peer).map((peer) => peer.remoteId)
	);
	for (const link of links) {
		if (link.linked && link.peerId === pointer.peer) claims.add(link.remoteId);
	}
	const station = links.find((link) => link.linked && claims.has(link.remoteId));
	if (!station) return undefined;
	return claims.size === 1 ? station.remoteId : null;
}

/** Every desktop window sees local link changes; the lifecycle owner alone changes sessions. */
export function followFederationStationLinks(): () => void {
	const refresh = () => useFederationStationStore.setState({ links: readStationLinks() });
	const onStorage = (event: StorageEvent) => {
		if (event.key === null || event.key.startsWith(STATION_KEY_PREFIX)) refresh();
	};
	refresh();
	window.addEventListener('storage', onStorage);
	return () => window.removeEventListener('storage', onStorage);
}

function saveLink({ remoteId, ...link }: StationLink): boolean {
	const storage = safeLocalStorage();
	if (!storage) return false;
	try {
		storage.setItem(STATION_KEY_PREFIX + remoteId, JSON.stringify(link));
		useFederationStationStore.setState({ links: readStationLinks() });
		return true;
	} catch (error) {
		logger.warn('[Federation] Could not save the station link', undefined, error);
		return false;
	}
}

/** Link an existing reachable Federation peer by its SSH configuration ID. */
export function linkFederationStation(remoteId: string): boolean {
	if (!remoteId || useSettingsStore.getState().federationHostedAgents !== true) return false;
	if (readStationLinks().some((link) => link.remoteId === remoteId && link.linked)) return true;
	const peer = Object.values(usePeerMirrorStore.getState().peers).find(
		(candidate) => candidate.remoteId === remoteId
	);
	if (!peer || peer.connection !== 'connected') return false;
	return saveLink({ remoteId, name: peer.name, peerId: peer.peerId, linked: true });
}

export function setFederationStationCollapsed(remoteId: string, collapsed: boolean): boolean {
	const link = readStationLinks().find((candidate) => candidate.remoteId === remoteId);
	return !!link?.linked && (link.collapsed === collapsed || saveLink({ ...link, collapsed }));
}

/** Forget this station locally, even while the station is offline. */
export function unlinkFederationStation(remoteId: string): boolean {
	const link = readStationLinks().find((candidate) => candidate.remoteId === remoteId);
	return !!link && (!link.linked || saveLink({ ...link, linked: false }));
}

/** Answer CLI requests with the same link operations the Left Bar uses. */
export function answerFederationStationRequest(
	request: FederationStationRequest
): FederationWindowReply {
	if (request.action !== 'stations') {
		const { action, remoteId } = request;
		const saved =
			action === 'link-station'
				? linkFederationStation(remoteId)
				: action === 'unlink-station'
					? unlinkFederationStation(remoteId)
					: setFederationStationCollapsed(remoteId, action === 'collapse-station');
		if (!saved) {
			return {
				success: false,
				error:
					action === 'link-station'
						? 'Could not link the station. Enable hosted agents and check that the host is reachable.'
						: 'Could not update the station. Check the linked SSH remote ID and try again.',
			};
		}
	}
	const peers = new Map(
		Object.values(usePeerMirrorStore.getState().peers).map((peer) => [peer.remoteId, peer])
	);
	const hosting = useSettingsStore.getState().federationHostedAgents === true;
	return {
		success: true,
		stations: readStationLinks().flatMap((link) => {
			if (!link.linked) return [];
			const peer = peers.get(link.remoteId);
			return [
				{
					remoteId: link.remoteId,
					name: peer?.name ?? link.name,
					peerId: peer?.peerId ?? link.peerId,
					collapsed: link.collapsed === true,
					connection: hosting ? (peer?.connection ?? 'offline') : 'federation-off',
				},
			];
		}),
	};
}

function reconcileStationMembers(): void {
	const store = useSessionStore.getState();
	if (!store.sessionsLoaded || !store.sessionsReadOk) return;
	const { links } = useFederationStationStore.getState();
	if (links.length === 0) return;
	const reports = Object.values(usePeerMirrorStore.getState().peers);
	const peers = new Map(reports.map((peer) => [peer.remoteId, peer]));
	const stationRows = new Map<string, Session[]>();
	const manualRows = new Map<string, Map<string, Session>>();
	for (const session of store.sessions) {
		const pointer = readLiftedTo(session.liftedTo);
		if (!pointer) continue;
		const remoteId = linkedStationRemoteId(pointer, session.sessionSshRemoteConfig, links, reports);
		if (!remoteId) continue;
		if (!pointer.stationRemoteId) {
			const rows = manualRows.get(remoteId) ?? new Map<string, Session>();
			if (!rows.has(pointer.agentId)) rows.set(pointer.agentId, session);
			manualRows.set(remoteId, rows);
			continue;
		}
		const rows = stationRows.get(remoteId);
		if (rows) rows.push(session);
		else stationRows.set(remoteId, [session]);
	}
	const hosting = useSettingsStore.getState().federationHostedAgents === true;
	const remove: Session[] = [];
	const additions: Session[] = [];
	const pointerUpdates = new Map<string, LiftedToPointer>();
	for (const { remoteId, linked } of links) {
		const rows = stationRows.get(remoteId) ?? [];
		if (!linked) {
			remove.push(...rows);
			continue;
		}
		const peer = peers.get(remoteId);
		if (!hosting || !peer) continue;
		if (!hostReportIsCurrent(peer)) {
			if (peer.connection === 'connected') askForHostReport(peer.peerId);
			continue;
		}
		const reusable = manualRows.get(remoteId) ?? new Map<string, Session>();
		// Prefer a manual row so it keeps its ID and original group when a station is unlinked.
		for (const session of rows) {
			const pointer = readLiftedTo(session.liftedTo);
			if (pointer && !reusable.has(pointer.agentId)) {
				reusable.set(pointer.agentId, session);
			}
		}
		const kept = new Set<string>();
		const seen = new Set<string>();
		for (const agent of peer.agents) {
			if (seen.has(agent.id) || readLiftedTo(agent.liftedTo)) continue;
			seen.add(agent.id);
			const existing = reusable.get(agent.id);
			if (!existing) {
				additions.push(buildHostedAgentSession(peer, agent, { station: true }));
				continue;
			}
			kept.add(existing.id);
			const pointer = readLiftedTo(existing.liftedTo);
			if (!pointer || pointer.stationRemoteId) continue;
			// Once the roster confirms a legacy match, remember the SSH ID across later renames.
			const ssh = existing.sessionSshRemoteConfig;
			const needsBinding = !pointer.hostRemoteId && !(ssh?.enabled && ssh.remoteId);
			if (needsBinding || pointer.peer !== peer.peerId) {
				pointerUpdates.set(existing.id, {
					...pointer,
					peer: peer.peerId,
					...(needsBinding ? { hostRemoteId: remoteId } : {}),
				});
			}
		}
		for (const row of rows) if (!kept.has(row.id)) remove.push(row);
	}
	if (!additions.length && !remove.length && !pointerUpdates.size) return;
	if (additions.length || pointerUpdates.size) {
		store.setSessions((sessions) => [
			...sessions.map((session) => {
				const liftedTo = pointerUpdates.get(session.id);
				return liftedTo ? { ...session, liftedTo } : session;
			}),
			...additions,
		]);
	}
	if (remove.length) removeLocalAgentRows(new Set(remove.map((session) => session.id)));
	void flushSessionPersistenceNow(useSessionStore.getState().sessions).catch((error: unknown) =>
		logger.warn('[Federation] Could not persist station members', undefined, error)
	);
	for (const row of remove) void cleanupLocalAgent(row);
}

/** Start membership reconciliation beside hosted-state sync, in the lifecycle owner only. */
export function startFederationStationSync(): () => void {
	let scheduled = false;
	let stopped = false;
	const schedule = () => {
		if (scheduled) return;
		scheduled = true;
		queueMicrotask(() => {
			scheduled = false;
			if (!stopped) reconcileStationMembers();
		});
	};
	const offMirror = usePeerMirrorStore.subscribe((state, prev) => {
		if (
			state.order !== prev.order ||
			state.order.some((id) => {
				const peer = state.peers[id];
				const before = prev.peers[id];
				return (
					!before ||
					peer.remoteId !== before.remoteId ||
					peer.agents !== before.agents ||
					peer.connection !== before.connection ||
					peer.reportedSinceLink !== before.reportedSinceLink
				);
			})
		)
			schedule();
	});
	const offLinks = useFederationStationStore.subscribe(schedule);
	const offSettings = useSettingsStore.subscribe((state, prev) => {
		if (state.federationHostedAgents !== prev.federationHostedAgents) schedule();
	});
	const offSessions = useSessionStore.subscribe((state, prev) => {
		if (
			state.sessionsLoaded !== prev.sessionsLoaded ||
			state.sessionsReadOk !== prev.sessionsReadOk ||
			state.sessions.length !== prev.sessions.length ||
			(state.sessions !== prev.sessions &&
				useFederationStationStore.getState().links.length > 0 &&
				state.sessions.some((row, index) => {
					const before = prev.sessions[index];
					return (
						row.id !== before.id ||
						row.liftedTo !== before.liftedTo ||
						row.sessionSshRemoteConfig !== before.sessionSshRemoteConfig
					);
				}))
		)
			schedule();
	});
	schedule();
	return () => {
		stopped = true;
		offMirror();
		offLinks();
		offSettings();
		offSessions();
	};
}
