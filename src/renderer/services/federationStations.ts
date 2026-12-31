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
const COLLAPSED_KEY_PREFIX = 'maestro.federation.station.collapsed:';
const GROUP_COLLAPSED_KEY_PREFIX = 'maestro.federation.station.group.collapsed:';
const STATION_GROUP_PREFIX = 'federation-station:';
const HOST_GROUP_PREFIX = 'federation-station-group:';

export function stationGroupId(remoteId: string, hostGroupId?: string): string {
	return hostGroupId === undefined
		? STATION_GROUP_PREFIX + remoteId
		: `${HOST_GROUP_PREFIX}${encodeURIComponent(remoteId)}:${encodeURIComponent(hostGroupId)}`;
}

export function stationRemoteOfGroup(groupId: string | undefined): string | undefined {
	if (groupId?.startsWith(STATION_GROUP_PREFIX)) return groupId.slice(STATION_GROUP_PREFIX.length);
	if (groupId?.startsWith(HOST_GROUP_PREFIX)) {
		try {
			return decodeURIComponent(groupId.slice(HOST_GROUP_PREFIX.length).split(':')[0]);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export interface LinkedStationRecord {
	remoteId: string;
	name: string;
	peerId?: string;
	linked: boolean;
	updatedAt?: number;
}

interface FederationStationsIpc {
	stations?: () => Promise<LinkedStationRecord[]>;
	linkStation?: (input: {
		remoteId: string;
		name: string;
		peerId?: string;
	}) => Promise<LinkedStationRecord[]>;
	unlinkStation?: (remoteId: string) => Promise<LinkedStationRecord[]>;
	migrateStations?: (records: LinkedStationRecord[]) => Promise<LinkedStationRecord[]>;
	onStationsChanged?: (handler: (links: LinkedStationRecord[]) => void) => () => void;
}

export interface StationLink {
	remoteId: string;
	name: string;
	peerId?: string;
	collapsed?: boolean;
	/** Keep an explicit unlink so a restart can finish removing its persisted pointers. */
	linked: boolean;
}

let linkMutationVersion = 0;
let confirmedMainStationRecords: LinkedStationRecord[] | null = null;
const stationMutationVersions = new Map<string, number>();
const pendingStationMutations = new Map<string, StationLink>();
const pendingStationPromises = new Map<string, { linked: boolean; promise: Promise<boolean> }>();
const fallbackRollbackTargets = new Map<string, StationLink | undefined>();

function getStationsIpc(): FederationStationsIpc | undefined {
	if (typeof window === 'undefined') return undefined;
	return window.maestro?.federation as FederationStationsIpc | undefined;
}

function readCollapsedPreference(remoteId: string): boolean {
	const dedicated = safeStorageGet(COLLAPSED_KEY_PREFIX + remoteId);
	if (dedicated === 'true') return true;
	if (dedicated === 'false') return false;
	const legacyRaw = safeStorageGet(STATION_KEY_PREFIX + remoteId);
	if (legacyRaw) {
		try {
			const parsed = JSON.parse(legacyRaw);
			if (parsed?.collapsed === true) return true;
		} catch {
			// Ignore damaged legacy entry.
		}
	}
	return false;
}

function writeCollapsedPreference(remoteId: string, collapsed: boolean): boolean {
	const storage = safeLocalStorage();
	if (!storage) return false;
	try {
		storage.setItem(COLLAPSED_KEY_PREFIX + remoteId, String(collapsed));
		const legacyRaw = safeStorageGet(STATION_KEY_PREFIX + remoteId);
		if (legacyRaw) {
			try {
				const parsed = JSON.parse(legacyRaw);
				if (parsed && typeof parsed === 'object') {
					storage.setItem(STATION_KEY_PREFIX + remoteId, JSON.stringify({ ...parsed, collapsed }));
				}
			} catch {
				// Ignore damaged legacy entry.
			}
		}
		return true;
	} catch (error) {
		logger.warn('[Federation] Could not save station collapsed state', undefined, error);
		return false;
	}
}

function readLegacyStationLinks(): StationLink[] {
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
					collapsed: readCollapsedPreference(remoteId),
				});
			}
		} catch {
			// A damaged setting does not stand for an unlink.
		}
	}
	return links;
}

function writeLegacyStationLink({ remoteId, ...link }: StationLink): boolean {
	const storage = safeLocalStorage();
	if (!storage) return false;
	try {
		storage.setItem(STATION_KEY_PREFIX + remoteId, JSON.stringify(link));
		return true;
	} catch (error) {
		logger.warn('[Federation] Could not save the station link', undefined, error);
		return false;
	}
}

function removeLegacyStationLink(remoteId: string, collapsed?: boolean): void {
	const storage = safeLocalStorage();
	if (!storage) return;
	try {
		if (collapsed === true && safeStorageGet(COLLAPSED_KEY_PREFIX + remoteId) === null) {
			storage.setItem(COLLAPSED_KEY_PREFIX + remoteId, 'true');
		}
		storage.removeItem(STATION_KEY_PREFIX + remoteId);
	} catch {
		// Best-effort cleanup of migrated legacy keys.
	}
}

function mergeCollapsedFlags(records: readonly LinkedStationRecord[]): StationLink[] {
	return records.map((record) => ({
		remoteId: record.remoteId,
		name: record.name,
		...(record.peerId !== undefined ? { peerId: record.peerId } : {}),
		linked: record.linked,
		collapsed: readCollapsedPreference(record.remoteId),
	}));
}

function projectMainStationLinks(records: readonly LinkedStationRecord[]): StationLink[] {
	const confirmed = mergeCollapsedFlags(records);
	if (pendingStationMutations.size === 0) return confirmed;
	const byRemoteId = new Map(confirmed.map((item) => [item.remoteId, item]));
	const order = confirmed.map((item) => item.remoteId);
	for (const [remoteId, pending] of pendingStationMutations) {
		if (!byRemoteId.has(remoteId)) order.push(remoteId);
		byRemoteId.set(remoteId, {
			...pending,
			collapsed: readCollapsedPreference(remoteId),
		});
	}
	return order.map((remoteId) => byRemoteId.get(remoteId)!);
}

function applyMainStationLinks(records: readonly LinkedStationRecord[]): void {
	confirmedMainStationRecords = [...records];
	useFederationStationStore.setState({
		links: projectMainStationLinks(confirmedMainStationRecords),
	});
}

function getCurrentStationLinks(): StationLink[] {
	const storeLinks = useFederationStationStore.getState().links;
	return storeLinks.length > 0 ? storeLinks : readLegacyStationLinks();
}

function upsertStoreLink(next: StationLink): void {
	const current = getCurrentStationLinks();
	const index = current.findIndex((item) => item.remoteId === next.remoteId);
	const links =
		index >= 0
			? [...current.slice(0, index), next, ...current.slice(index + 1)]
			: [...current, next];
	useFederationStationStore.setState({ links });
}

interface FederationStationState {
	links: StationLink[];
	collapsedGroups: Record<string, boolean>;
}

function readGroupCollapsedPreferences(): Record<string, boolean> {
	const storage = safeLocalStorage();
	const preferences: Record<string, boolean> = {};
	if (!storage) return preferences;
	for (let index = 0; index < storage.length; index++) {
		const key = storage.key(index);
		if (key?.startsWith(GROUP_COLLAPSED_KEY_PREFIX)) {
			preferences[key.slice(GROUP_COLLAPSED_KEY_PREFIX.length)] = safeStorageGet(key) === 'true';
		}
	}
	return preferences;
}

export const useFederationStationStore = create<FederationStationState>()(() => ({
	links: [],
	collapsedGroups: {},
}));

/** The exact remote identity, undefined for ordinary label routing, or null for a conflicting alias. */
export function linkedStationRemoteId(
	pointer: LiftedToPointer,
	links: readonly StationLink[] = useFederationStationStore.getState().links,
	peers: readonly Pick<MirroredPeer, 'remoteId' | 'peerId'>[] = Object.values(
		usePeerMirrorStore.getState().peers
	)
): string | null | undefined {
	const boundRemote = pointer.stationRemoteId ?? pointer.hostRemoteId;
	if (boundRemote) return boundRemote;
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

/** Reload linked stations from main-process storage and merge local collapsed preferences. */
export async function refreshFederationStationLinks(options?: {
	throwOnError?: boolean;
}): Promise<void> {
	const api = getStationsIpc();
	if (!api?.stations) {
		useFederationStationStore.setState({ links: readLegacyStationLinks() });
		return;
	}
	const startVersion = linkMutationVersion;
	try {
		const mainLinks = await api.stations();
		if (startVersion !== linkMutationVersion || !Array.isArray(mainLinks)) return;
		applyMainStationLinks(mainLinks);
	} catch (error) {
		logger.warn('[Federation] Could not refresh station links from main', undefined, error);
		if (options?.throwOnError) throw error;
	}
}

/** Every desktop window and web-desktop client follows main-process station links; collapsed stays local. */
export function followFederationStationLinks(): () => void {
	let disposed = false;
	const api = getStationsIpc();
	useFederationStationStore.setState({ collapsedGroups: readGroupCollapsedPreferences() });

	// Synchronously seed from any localStorage entries so immediate reads and localStorage-only
	// tests see links without waiting for IPC.
	const initialLegacyLinks = readLegacyStationLinks();
	if (initialLegacyLinks.length > 0 || !api?.stations) {
		useFederationStationStore.setState({ links: initialLegacyLinks });
	}

	const onStorage = (event: StorageEvent) => {
		if (event.key === null || event.key.startsWith(GROUP_COLLAPSED_KEY_PREFIX)) {
			useFederationStationStore.setState({ collapsedGroups: readGroupCollapsedPreferences() });
			if (event.key !== null) return;
		}
		if (event.key === null) {
			if (!api?.stations) {
				useFederationStationStore.setState({ links: readLegacyStationLinks() });
				return;
			}
			const current = useFederationStationStore.getState().links;
			if (current.length > 0) {
				useFederationStationStore.setState({
					links: current.map((link) => ({
						...link,
						collapsed: readCollapsedPreference(link.remoteId),
					})),
				});
			}
			return;
		}
		if (event.key.startsWith(COLLAPSED_KEY_PREFIX)) {
			const current = useFederationStationStore.getState().links;
			if (current.length > 0) {
				useFederationStationStore.setState({
					links: current.map((link) => ({
						...link,
						collapsed: readCollapsedPreference(link.remoteId),
					})),
				});
			}
			return;
		}
		if (!api?.stations && event.key.startsWith(STATION_KEY_PREFIX)) {
			useFederationStationStore.setState({ links: readLegacyStationLinks() });
		}
	};

	const offStationsChanged = api?.onStationsChanged?.((links) => {
		if (disposed || !Array.isArray(links)) return;
		linkMutationVersion++;
		applyMainStationLinks(links);
	});

	if (api?.stations) {
		const startVersion = linkMutationVersion;
		const runInitialSync = async () => {
			const legacyLinks = readLegacyStationLinks();
			const hadLegacy = legacyLinks.length > 0;
			let migratedLegacy = false;
			if (hadLegacy && api.migrateStations) {
				try {
					await api.migrateStations(
						legacyLinks.map(({ remoteId, name, peerId, linked }) => ({
							remoteId,
							name,
							...(peerId !== undefined ? { peerId } : {}),
							linked,
						}))
					);
					migratedLegacy = true;
				} catch (error) {
					logger.warn(
						'[Federation] Could not migrate local station links to main',
						undefined,
						error
					);
				}
			}
			if (disposed || startVersion !== linkMutationVersion) return;
			try {
				const mainLinks = await api.stations?.();
				if (disposed || startVersion !== linkMutationVersion || !Array.isArray(mainLinks)) return;
				// If non-empty legacy links were just sent to migrateStations and stations() still
				// returned empty, keep the localStorage fallback (e.g., default no-op test stubs).
				if (hadLegacy && mainLinks.length === 0) return;
				if (hadLegacy && migratedLegacy) {
					for (const legacy of legacyLinks) {
						removeLegacyStationLink(legacy.remoteId, legacy.collapsed);
					}
				}
				applyMainStationLinks(mainLinks);
			} catch (error) {
				logger.warn('[Federation] Could not load station links from main', undefined, error);
			}
		};
		void runInitialSync();
	}

	window.addEventListener('storage', onStorage);
	return () => {
		disposed = true;
		offStationsChanged?.();
		window.removeEventListener('storage', onStorage);
	};
}

function beginPendingStationMutation(
	remoteId: string,
	nextLink: StationLink
): { stationVersion: number } {
	linkMutationVersion++;
	const stationVersion = (stationMutationVersions.get(remoteId) ?? 0) + 1;
	stationMutationVersions.set(remoteId, stationVersion);
	if (!pendingStationMutations.has(remoteId)) {
		const previousEntry = useFederationStationStore
			.getState()
			.links.find((item) => item.remoteId === remoteId);
		fallbackRollbackTargets.set(remoteId, previousEntry);
	}
	pendingStationMutations.set(remoteId, nextLink);
	if (confirmedMainStationRecords !== null) {
		useFederationStationStore.setState({
			links: projectMainStationLinks(confirmedMainStationRecords),
		});
	} else {
		upsertStoreLink(nextLink);
	}
	return { stationVersion };
}

function settlePendingStationSuccess(
	remoteId: string,
	stationVersion: number,
	mainLinks: readonly LinkedStationRecord[]
): void {
	if (stationMutationVersions.get(remoteId) === stationVersion) {
		pendingStationMutations.delete(remoteId);
		pendingStationPromises.delete(remoteId);
		fallbackRollbackTargets.delete(remoteId);
	}
	applyMainStationLinks(mainLinks);
}

function rollbackPendingStationFailure(remoteId: string, stationVersion: number): void {
	if (stationMutationVersions.get(remoteId) !== stationVersion) return;
	const fallbackTarget = fallbackRollbackTargets.get(remoteId);
	pendingStationMutations.delete(remoteId);
	pendingStationPromises.delete(remoteId);
	fallbackRollbackTargets.delete(remoteId);
	if (confirmedMainStationRecords !== null) {
		useFederationStationStore.setState({
			links: projectMainStationLinks(confirmedMainStationRecords),
		});
		return;
	}
	const current = useFederationStationStore.getState().links;
	const index = current.findIndex((item) => item.remoteId === remoteId);
	if (fallbackTarget) {
		const links =
			index >= 0
				? [...current.slice(0, index), fallbackTarget, ...current.slice(index + 1)]
				: [...current, fallbackTarget];
		useFederationStationStore.setState({ links });
	} else if (index >= 0) {
		useFederationStationStore.setState({
			links: [...current.slice(0, index), ...current.slice(index + 1)],
		});
	}
}

function startLinkFederationStation(
	remoteId: string
): { started: false } | { started: true; persisted: Promise<boolean> } {
	if (!remoteId || useSettingsStore.getState().federationHostedAgents !== true) {
		return { started: false };
	}
	const current = getCurrentStationLinks();
	const inflight = pendingStationPromises.get(remoteId);
	if (inflight?.linked === true) {
		return { started: true, persisted: inflight.promise };
	}
	if (current.some((link) => link.remoteId === remoteId && link.linked)) {
		return { started: true, persisted: Promise.resolve(true) };
	}
	const peer = Object.values(usePeerMirrorStore.getState().peers).find(
		(candidate) => candidate.remoteId === remoteId
	);
	if (!peer || peer.connection !== 'connected') return { started: false };
	const collapsed = readCollapsedPreference(remoteId);
	const nextLink: StationLink = {
		remoteId,
		name: peer.name,
		peerId: peer.peerId,
		linked: true,
		collapsed,
	};
	const api = getStationsIpc();
	if (!api?.linkStation) {
		if (!writeLegacyStationLink(nextLink)) return { started: false };
		linkMutationVersion++;
		upsertStoreLink(nextLink);
		return { started: true, persisted: Promise.resolve(true) };
	}

	const { stationVersion } = beginPendingStationMutation(remoteId, nextLink);

	const persisted = api
		.linkStation({ remoteId, name: peer.name, peerId: peer.peerId })
		.then((mainLinks) => {
			if (
				Array.isArray(mainLinks) &&
				mainLinks.some((item) => item.remoteId === remoteId && item.linked)
			) {
				removeLegacyStationLink(remoteId, collapsed);
				settlePendingStationSuccess(remoteId, stationVersion, mainLinks);
				return true;
			}
			rollbackPendingStationFailure(remoteId, stationVersion);
			return false;
		})
		.catch((error: unknown) => {
			logger.warn('[Federation] Could not persist linked station to main', undefined, error);
			rollbackPendingStationFailure(remoteId, stationVersion);
			return false;
		});

	pendingStationPromises.set(remoteId, { linked: true, promise: persisted });
	return { started: true, persisted };
}

/** Link an existing reachable Federation peer (SSH or paired station) by its remote ID. */
export function linkFederationStation(remoteId: string): boolean {
	const result = startLinkFederationStation(remoteId);
	return result.started;
}

/** Link an existing reachable Federation peer and wait for main-process persistence confirmation. */
export async function linkFederationStationAsync(remoteId: string): Promise<boolean> {
	const result = startLinkFederationStation(remoteId);
	if (!result.started) return false;
	return result.persisted;
}

export function setFederationStationCollapsed(remoteId: string, collapsed: boolean): boolean {
	const link = getCurrentStationLinks().find((candidate) => candidate.remoteId === remoteId);
	if (!link?.linked) return false;
	if (link.collapsed === collapsed) return true;
	if (!writeCollapsedPreference(remoteId, collapsed)) return false;
	upsertStoreLink({ ...link, collapsed });
	return true;
}

/** Host group expansion is a conductor preference keyed by the exact remote and group IDs. */
export function stationGroupCollapsed(groupId: string): boolean | undefined {
	const remoteId = stationRemoteOfGroup(groupId);
	const link = getCurrentStationLinks().find((candidate) => candidate.remoteId === remoteId);
	if (!link?.linked) return undefined;
	if (groupId === stationGroupId(link.remoteId)) return link.collapsed === true;
	return useFederationStationStore.getState().collapsedGroups[groupId] === true;
}

export function setStationGroupCollapsed(groupId: string, collapsed: boolean): boolean {
	const remoteId = stationRemoteOfGroup(groupId);
	if (!remoteId) return false;
	if (groupId === stationGroupId(remoteId))
		return setFederationStationCollapsed(remoteId, collapsed);
	const current = stationGroupCollapsed(groupId);
	const peer = Object.values(usePeerMirrorStore.getState().peers).find(
		(candidate) => candidate.remoteId === remoteId
	);
	if (
		current === undefined ||
		!peer?.groups.some((group) => stationGroupId(remoteId, group.id) === groupId)
	) {
		return false;
	}
	const storage = safeLocalStorage();
	if (!storage) return false;
	try {
		// Another window may have changed the preference before its storage event
		// reaches this window. Acknowledge only what storage actually contains.
		const key = GROUP_COLLAPSED_KEY_PREFIX + groupId;
		if ((storage.getItem(key) === 'true') !== collapsed) {
			storage.setItem(key, String(collapsed));
		}
	} catch (error) {
		logger.warn('[Federation] Could not save station group collapsed state', undefined, error);
		return false;
	}
	if (current !== collapsed) {
		useFederationStationStore.setState((state) => ({
			collapsedGroups: { ...state.collapsedGroups, [groupId]: collapsed },
		}));
	}
	return true;
}

function startUnlinkFederationStation(
	remoteId: string
): { started: false } | { started: true; persisted: Promise<boolean> } {
	const link = getCurrentStationLinks().find((candidate) => candidate.remoteId === remoteId);
	if (!link) return { started: false };
	const inflight = pendingStationPromises.get(remoteId);
	if (inflight?.linked === false) {
		return { started: true, persisted: inflight.promise };
	}
	if (!link.linked) return { started: true, persisted: Promise.resolve(true) };
	const nextLink: StationLink = { ...link, linked: false };
	const api = getStationsIpc();
	if (!api?.unlinkStation) {
		if (!writeLegacyStationLink(nextLink)) return { started: false };
		linkMutationVersion++;
		upsertStoreLink(nextLink);
		return { started: true, persisted: Promise.resolve(true) };
	}

	const { stationVersion } = beginPendingStationMutation(remoteId, nextLink);

	const persisted = api
		.unlinkStation(remoteId)
		.then((mainLinks) => {
			if (
				Array.isArray(mainLinks) &&
				mainLinks.some((item) => item.remoteId === remoteId && !item.linked)
			) {
				removeLegacyStationLink(remoteId, link.collapsed);
				settlePendingStationSuccess(remoteId, stationVersion, mainLinks);
				return true;
			}
			rollbackPendingStationFailure(remoteId, stationVersion);
			return false;
		})
		.catch((error: unknown) => {
			logger.warn('[Federation] Could not persist station unlink to main', undefined, error);
			rollbackPendingStationFailure(remoteId, stationVersion);
			return false;
		});

	pendingStationPromises.set(remoteId, { linked: false, promise: persisted });
	return { started: true, persisted };
}

/** Forget this station, even while the station is offline. */
export function unlinkFederationStation(remoteId: string): boolean {
	const result = startUnlinkFederationStation(remoteId);
	return result.started;
}

/** Forget this station and wait for main-process persistence confirmation. */
export async function unlinkFederationStationAsync(remoteId: string): Promise<boolean> {
	const result = startUnlinkFederationStation(remoteId);
	if (!result.started) return false;
	return result.persisted;
}

/** Answer CLI requests with the same link operations the Left Bar uses. */
export async function answerFederationStationRequest(
	request: FederationStationRequest
): Promise<FederationWindowReply> {
	if (request.action !== 'stations') {
		const { action, remoteId, group } = request;
		const saved =
			action === 'link-station'
				? await linkFederationStationAsync(remoteId)
				: action === 'unlink-station'
					? await unlinkFederationStationAsync(remoteId)
					: setStationGroupCollapsed(
							stationGroupId(remoteId, group),
							action === 'collapse-station'
						);
		if (!saved) {
			return {
				success: false,
				error:
					action === 'link-station'
						? 'Could not link the station. Enable hosted agents and check that the host is reachable.'
						: group !== undefined
							? 'Could not update the station group. Check the linked remote ID and host group ID.'
							: 'Could not update the station. Check the linked remote ID and try again.',
			};
		}
	}
	const peers = new Map(
		Object.values(usePeerMirrorStore.getState().peers).map((peer) => [peer.remoteId, peer])
	);
	const hosting = useSettingsStore.getState().federationHostedAgents === true;
	return {
		success: true,
		stations: getCurrentStationLinks().flatMap((link) => {
			if (!link.linked) return [];
			const peer = peers.get(link.remoteId);
			return [
				{
					remoteId: link.remoteId,
					name: peer?.name ?? link.name,
					peerId: peer?.peerId ?? link.peerId,
					collapsed: link.collapsed === true,
					connection: hosting ? (peer?.connection ?? 'offline') : 'federation-off',
					groups: (peer?.groups ?? []).map((group) => ({
						id: group.id,
						name: group.name,
						parentGroupId: group.parentGroupId,
						collapsed: stationGroupCollapsed(stationGroupId(link.remoteId, group.id)) === true,
					})),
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
		const remoteId = linkedStationRemoteId(pointer, links, reports);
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
		// Wait for main-process persistence confirmation before adding or removing station rows.
		if (pendingStationMutations.has(remoteId)) continue;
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
			if (!pointer.hostRemoteId || pointer.peer !== peer.peerId) {
				pointerUpdates.set(existing.id, {
					...pointer,
					peer: peer.peerId,
					hostRemoteId: remoteId,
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
