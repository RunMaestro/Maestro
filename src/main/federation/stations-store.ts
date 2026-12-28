/**
 * Main-process store for linked Federation stations (`federation-stations.json`).
 *
 * Replaces renderer localStorage as the durable source of truth for which stations
 * are linked to the Left Bar. Unlinking keeps a `{ linked: false }` tombstone so
 * restarts finish removing persisted pointers and renderer migrations never
 * resurrect an unlinked station.
 */

import path from 'path';
import { getAppUserDataDir } from '../utils/app-user-data';
import { createJsonStoreFile, type JsonStoreFile } from '../utils/json-store-file';

export interface LinkedStationRecord {
	remoteId: string;
	name: string;
	peerId?: string;
	linked: boolean;
	updatedAt?: number;
}

interface StationsFileData {
	version: 1;
	stations: LinkedStationRecord[];
}

export interface FederationStationsStoreOptions {
	/** Directory where `federation-stations.json` is stored. Defaults to Electron `userData`. */
	userDataDir?: string;
	/** Clock seam for tests. */
	now?: () => number;
}

export type LinkedStationsListener = (records: LinkedStationRecord[]) => void;

export interface FederationStationsStore {
	list(): Promise<LinkedStationRecord[]>;
	link(record: { remoteId: string; name: string; peerId?: string }): Promise<LinkedStationRecord>;
	unlink(remoteId: string): Promise<LinkedStationRecord>;
	migrateFromRenderer(records: readonly LinkedStationRecord[]): Promise<LinkedStationRecord[]>;
	subscribe(listener: LinkedStationsListener): () => void;
	onChange(listener: LinkedStationsListener): () => void;
}

const STATIONS_FILENAME = 'federation-stations.json';

function cloneRecord(record: LinkedStationRecord): LinkedStationRecord {
	return {
		remoteId: record.remoteId,
		name: record.name,
		...(record.peerId !== undefined ? { peerId: record.peerId } : {}),
		linked: record.linked,
		...(record.updatedAt !== undefined ? { updatedAt: record.updatedAt } : {}),
	};
}

function parseRecord(raw: unknown): LinkedStationRecord | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.remoteId !== 'string' || !obj.remoteId.trim()) return undefined;
	if (typeof obj.linked !== 'boolean') return undefined;
	const remoteId = obj.remoteId.trim();
	const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : remoteId;
	const peerId =
		typeof obj.peerId === 'string' && obj.peerId.trim() ? obj.peerId.trim() : undefined;
	const updatedAt =
		typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : undefined;
	return {
		remoteId,
		name,
		...(peerId !== undefined ? { peerId } : {}),
		linked: obj.linked,
		...(updatedAt !== undefined ? { updatedAt } : {}),
	};
}

function parseStationsFile(raw: unknown): StationsFileData {
	const items = Array.isArray(raw)
		? raw
		: raw && typeof raw === 'object' && Array.isArray((raw as { stations?: unknown }).stations)
			? (raw as { stations: unknown[] }).stations
			: [];
	const byId = new Map<string, LinkedStationRecord>();
	for (const item of items) {
		const parsed = parseRecord(item);
		if (parsed) byId.set(parsed.remoteId, parsed);
	}
	return { version: 1, stations: [...byId.values()] };
}

export function createFederationStationsStore(
	options: FederationStationsStoreOptions = {}
): FederationStationsStore {
	const now = options.now ?? (() => Date.now());
	const listeners = new Set<LinkedStationsListener>();
	const store: JsonStoreFile<StationsFileData> = createJsonStoreFile<StationsFileData>({
		filePath: () => path.join(options.userDataDir ?? getAppUserDataDir(), STATIONS_FILENAME),
		empty: () => ({ version: 1, stations: [] }),
		parse: parseStationsFile,
		logContext: 'FederationStationsStore',
	});

	const notify = (records: LinkedStationRecord[]): void => {
		const snapshot = records.map(cloneRecord);
		for (const listener of [...listeners]) {
			listener(snapshot);
		}
	};

	const subscribe = (listener: LinkedStationsListener): (() => void) => {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	};

	return {
		async list(): Promise<LinkedStationRecord[]> {
			return store.read((data) => data.stations.map(cloneRecord));
		},

		async link(record: {
			remoteId: string;
			name: string;
			peerId?: string;
		}): Promise<LinkedStationRecord> {
			const remoteId = record.remoteId.trim();
			if (!remoteId) throw new Error('Linked station remoteId is required.');
			const name = record.name.trim() || remoteId;
			const peerId = record.peerId?.trim() || undefined;
			const nextRecord: LinkedStationRecord = {
				remoteId,
				name,
				...(peerId !== undefined ? { peerId } : {}),
				linked: true,
				updatedAt: now(),
			};
			const all = await store.update((current) => {
				const index = current.stations.findIndex((item) => item.remoteId === remoteId);
				const stations =
					index >= 0
						? [
								...current.stations.slice(0, index),
								nextRecord,
								...current.stations.slice(index + 1),
							]
						: [...current.stations, nextRecord];
				return { store: { version: 1, stations }, result: stations };
			});
			notify(all);
			return cloneRecord(nextRecord);
		},

		async unlink(remoteId: string): Promise<LinkedStationRecord> {
			const id = remoteId.trim();
			if (!id) throw new Error('Linked station remoteId is required.');
			const { tombstone, all, changed } = await store.update((current) => {
				const index = current.stations.findIndex((item) => item.remoteId === id);
				const existing = index >= 0 ? current.stations[index] : undefined;
				const nextRecord: LinkedStationRecord = {
					remoteId: id,
					name: existing?.name ?? id,
					...(existing?.peerId !== undefined ? { peerId: existing.peerId } : {}),
					linked: false,
					updatedAt: now(),
				};
				const stations =
					index >= 0
						? [
								...current.stations.slice(0, index),
								nextRecord,
								...current.stations.slice(index + 1),
							]
						: [...current.stations, nextRecord];
				return {
					store: { version: 1, stations },
					result: { tombstone: nextRecord, all: stations, changed: true },
				};
			});
			if (changed) notify(all);
			return cloneRecord(tombstone);
		},

		async migrateFromRenderer(
			records: readonly LinkedStationRecord[]
		): Promise<LinkedStationRecord[]> {
			const { all, changed } = await store.update((current) => {
				const existingIds = new Set(current.stations.map((item) => item.remoteId));
				const added: LinkedStationRecord[] = [];
				for (const raw of records) {
					const parsed = parseRecord(raw);
					if (!parsed) continue;
					// Idempotent one-time merge: never overwrite existing main-process records
					// and never resurrect a `{ linked: false }` tombstone.
					if (existingIds.has(parsed.remoteId)) continue;
					existingIds.add(parsed.remoteId);
					added.push({
						...parsed,
						updatedAt: parsed.updatedAt ?? now(),
					});
				}
				if (added.length === 0) {
					return {
						store: null,
						result: { all: current.stations, changed: false },
					};
				}
				const stations = [...current.stations, ...added];
				return {
					store: { version: 1, stations },
					result: { all: stations, changed: true },
				};
			});
			if (changed) notify(all);
			return all.map(cloneRecord);
		},

		subscribe,
		onChange: subscribe,
	};
}

let singleton: FederationStationsStore | null = null;

export function getFederationStationsStore(): FederationStationsStore {
	if (!singleton) {
		singleton = createFederationStationsStore();
	}
	return singleton;
}

/** Test seam for swapping or resetting the module singleton. */
export function setFederationStationsStoreForTests(store: FederationStationsStore | null): void {
	singleton = store;
}
