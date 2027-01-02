/**
 * Persistent main-process store for paired (zero-SSH) Federation stations
 * (`paired-federation-stations.json`).
 *
 * Stores only public station metadata and transport routing details. Device
 * credentials are NEVER stored here - they live exclusively in OS-encrypted
 * `DeviceCredentials`.
 */

import * as fs from 'fs';
import path from 'path';
import { generateUUID } from '../../shared/uuid';
import { parseStoreJson } from '../../shared/maestro-lib/store/corrupt-store';
import { getAppUserDataDir } from '../utils/app-user-data';
import { createJsonStoreFile, type JsonStoreFile } from '../utils/json-store-file';
import { logger } from '../utils/logger';
import type {
	PairedStationConfig,
	PairedStationTransport,
	PairedStationTransportKind,
} from '../../shared/federationCommands';

export type { PairedStationConfig, PairedStationTransport, PairedStationTransportKind };

interface PairedStationsFileData {
	version: 1;
	stations: PairedStationConfig[];
}

export interface PairedStationsStoreOptions {
	/** Directory where `paired-federation-stations.json` lives. Defaults to Electron `userData`. */
	userDataDir?: string;
}

export interface PairedStationsStore {
	/** Synchronous snapshot of all stored paired stations (lazy-loaded on first read). */
	list(): PairedStationConfig[];
	get(stationId: string): PairedStationConfig | undefined;
	findByInstanceId(instanceId: string): PairedStationConfig | undefined;
	upsert(station: PairedStationConfig): Promise<PairedStationConfig>;
	remove(stationId: string): Promise<boolean>;
	setEnabled(stationId: string, enabled: boolean): Promise<PairedStationConfig | undefined>;
	/**
	 * Turn this computer's side of the agent link on or off. Off counts at once, before the write.
	 * Undefined when there is no such station.
	 */
	setAgentLink(stationId: string, allowed: boolean): Promise<PairedStationConfig | undefined>;
	watch(listener: () => void): () => void;
}

export const PAIRED_STATION_ID_PREFIX = 'paired:';
const PAIRED_STATIONS_FILENAME = 'paired-federation-stations.json';

export function createPairedStationId(): string {
	return `${PAIRED_STATION_ID_PREFIX}${generateUUID()}`;
}

export function isPairedStationId(id: string): boolean {
	return (
		typeof id === 'string' &&
		id.startsWith(PAIRED_STATION_ID_PREFIX) &&
		id.length > PAIRED_STATION_ID_PREFIX.length
	);
}

function isTransportKind(value: unknown): value is PairedStationTransportKind {
	return value === 'tailscale' || value === 'lan' || value === 'cloudflare';
}

function cloneStation(station: PairedStationConfig): PairedStationConfig {
	return {
		stationId: station.stationId,
		displayName: station.displayName,
		instanceId: station.instanceId,
		transport: {
			kind: station.transport.kind,
			origin: station.transport.origin,
			...(station.transport.tailscaleNodeId
				? { tailscaleNodeId: station.transport.tailscaleNodeId }
				: {}),
		},
		enabled: station.enabled,
		createdAt: station.createdAt,
		...(station.agentLink ? { agentLink: true } : {}),
	};
}

/**
 * Strip any unexpected fields (including anything resembling credentials) and validate
 * the persisted shape.
 */
function parseStation(raw: unknown): PairedStationConfig | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.stationId !== 'string' || !obj.stationId.trim()) return undefined;
	if (typeof obj.displayName !== 'string' || !obj.displayName.trim()) return undefined;
	if (typeof obj.instanceId !== 'string' || !obj.instanceId.trim()) return undefined;
	if (typeof obj.enabled !== 'boolean') return undefined;
	if (typeof obj.createdAt !== 'number' || !Number.isFinite(obj.createdAt)) return undefined;
	const transportRaw = obj.transport;
	if (!transportRaw || typeof transportRaw !== 'object' || Array.isArray(transportRaw)) {
		return undefined;
	}
	const t = transportRaw as Record<string, unknown>;
	if (!isTransportKind(t.kind)) return undefined;
	if (typeof t.origin !== 'string' || !t.origin.trim()) return undefined;
	const tailscaleNodeId =
		typeof t.tailscaleNodeId === 'string' && t.tailscaleNodeId.trim()
			? t.tailscaleNodeId.trim()
			: undefined;
	return {
		stationId: obj.stationId.trim(),
		displayName: obj.displayName.trim(),
		instanceId: obj.instanceId.trim(),
		transport: {
			kind: t.kind,
			origin: t.origin.trim(),
			...(tailscaleNodeId ? { tailscaleNodeId } : {}),
		},
		enabled: obj.enabled,
		createdAt: obj.createdAt,
		...(obj.agentLink === true ? { agentLink: true } : {}),
	};
}

function parsePairedStationsFile(raw: unknown): PairedStationsFileData {
	const items = Array.isArray(raw)
		? raw
		: raw && typeof raw === 'object' && Array.isArray((raw as { stations?: unknown }).stations)
			? (raw as { stations: unknown[] }).stations
			: [];
	const byId = new Map<string, PairedStationConfig>();
	for (const item of items) {
		const parsed = parseStation(item);
		if (parsed) byId.set(parsed.stationId, parsed);
	}
	return { version: 1, stations: [...byId.values()] };
}

export function createPairedStationsStore(
	options: PairedStationsStoreOptions = {}
): PairedStationsStore {
	const filePath = (): string =>
		path.join(options.userDataDir ?? getAppUserDataDir(), PAIRED_STATIONS_FILENAME);
	const store: JsonStoreFile<PairedStationsFileData> = createJsonStoreFile<PairedStationsFileData>({
		filePath,
		empty: () => ({ version: 1, stations: [] }),
		parse: parsePairedStationsFile,
		logContext: 'PairedStationsStore',
	});

	let cache: PairedStationConfig[] | null = null;
	const watchers = new Set<() => void>();

	const ensureLoadedSync = (): PairedStationConfig[] => {
		if (cache !== null) return cache;
		try {
			const text = fs.readFileSync(filePath(), 'utf8');
			const parsed = parseStoreJson<unknown>(text);
			cache = parsed.ok ? parsePairedStationsFile(parsed.value).stations : [];
		} catch {
			cache = [];
		}
		return cache;
	};

	const notify = (): void => {
		for (const listener of [...watchers]) {
			try {
				listener();
			} catch (error) {
				logger.warn('PairedStationsStore watcher threw during notify', 'Federation', {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	};

	const patchStation = async (
		stationId: string,
		patch: Partial<Pick<PairedStationConfig, 'enabled' | 'agentLink'>>
	): Promise<PairedStationConfig | undefined> => {
		const { updated, stations, changed } = await store.update<{
			updated: PairedStationConfig | undefined;
			stations: PairedStationConfig[];
			changed: boolean;
		}>((current) => {
			const index = current.stations.findIndex((item) => item.stationId === stationId);
			if (index < 0) {
				return {
					store: null,
					result: { updated: undefined, stations: current.stations, changed: false },
				};
			}
			const existing = current.stations[index];
			const nextRecord = cloneStation({ ...existing, ...patch });
			if (JSON.stringify(nextRecord) === JSON.stringify(cloneStation(existing))) {
				return {
					store: null,
					result: { updated: existing, stations: current.stations, changed: false },
				};
			}
			const nextStations = [
				...current.stations.slice(0, index),
				nextRecord,
				...current.stations.slice(index + 1),
			];
			return {
				store: { version: 1, stations: nextStations },
				result: { updated: nextRecord, stations: nextStations, changed: true },
			};
		});
		cache = stations;
		if (changed) notify();
		return updated ? cloneStation(updated) : undefined;
	};

	return {
		list(): PairedStationConfig[] {
			return ensureLoadedSync().map(cloneStation);
		},

		get(stationId: string): PairedStationConfig | undefined {
			const found = ensureLoadedSync().find((station) => station.stationId === stationId);
			return found ? cloneStation(found) : undefined;
		},

		findByInstanceId(instanceId: string): PairedStationConfig | undefined {
			const found = ensureLoadedSync().find((station) => station.instanceId === instanceId);
			return found ? cloneStation(found) : undefined;
		},

		async upsert(station: PairedStationConfig): Promise<PairedStationConfig> {
			const sanitized = parseStation(station);
			if (!sanitized) {
				throw new Error('Invalid paired station configuration.');
			}
			const { stations: nextStations, saved } = await store.update((current) => {
				const byInstance = current.stations.findIndex(
					(item) => item.instanceId === sanitized.instanceId
				);
				const index =
					byInstance >= 0
						? byInstance
						: current.stations.findIndex((item) => item.stationId === sanitized.stationId);
				const merged: PairedStationConfig =
					index >= 0
						? {
								...sanitized,
								stationId: current.stations[index].stationId,
								createdAt: current.stations[index].createdAt,
							}
						: sanitized;
				const stations =
					index >= 0
						? [...current.stations.slice(0, index), merged, ...current.stations.slice(index + 1)]
						: [...current.stations, merged];
				return { store: { version: 1, stations }, result: { stations, saved: merged } };
			});
			cache = nextStations;
			notify();
			return cloneStation(saved);
		},

		async remove(stationId: string): Promise<boolean> {
			const { removed, stations } = await store.update((current) => {
				const filtered = current.stations.filter((item) => item.stationId !== stationId);
				if (filtered.length === current.stations.length) {
					return { store: null, result: { removed: false, stations: current.stations } };
				}
				return {
					store: { version: 1, stations: filtered },
					result: { removed: true, stations: filtered },
				};
			});
			cache = stations;
			if (removed) notify();
			return removed;
		},

		setEnabled(stationId, enabled) {
			return patchStation(stationId, { enabled });
		},

		setAgentLink(stationId, allowed) {
			if (!allowed) {
				cache = ensureLoadedSync().map((station) =>
					station.stationId === stationId ? { ...station, agentLink: false } : station
				);
			}
			return patchStation(stationId, { agentLink: allowed });
		},

		watch(listener: () => void): () => void {
			watchers.add(listener);
			return () => {
				watchers.delete(listener);
			};
		},
	};
}

let singleton: PairedStationsStore | null = null;

export function getPairedStationsStore(): PairedStationsStore {
	if (!singleton) {
		singleton = createPairedStationsStore();
	}
	return singleton;
}

/** Test seam for swapping or resetting the module singleton. */
export function setPairedStationsStoreForTests(store: PairedStationsStore | null): void {
	singleton = store;
}
