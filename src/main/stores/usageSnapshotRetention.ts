/**
 * Usage Snapshot Retention
 *
 * One implementation of the two-clock rule both plan-usage snapshot stores
 * follow, so Claude and Codex cannot drift apart on it:
 *
 *   - TTL (hours): how long a snapshot may be TRUSTED. Past it the snapshot is
 *     no longer returned to the mode selector or the spawner - a day-old quota
 *     reading must never decide a fallback.
 *   - Retention (weeks): how long it is KEPT on disk. Between the two clocks a
 *     snapshot is display-only: the Usage Dashboard still draws the account's
 *     last known bars (with its "stale" badge) instead of dropping the row.
 *
 * Deleting at the TTL is what used to make an account vanish from the dashboard
 * the day after its agents moved away, which is precisely when the user wants
 * to watch it for a reset.
 */

import Store from 'electron-store';

/** Snapshots are display-only past their TTL and pruned past this age. */
export const SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface AgedSnapshot {
	/** ISO timestamp of the sample. Unparseable values count as beyond retention. */
	sampledAt: string;
}

export interface PartitionedSnapshots<T> {
	/** Within TTL: safe to act on. */
	live: Record<string, T>;
	/** Within retention (includes everything in `live`): safe to display. */
	retained: Record<string, T>;
	/** True when at least one entry aged out of retention and should be written back. */
	prunedAny: boolean;
}

/**
 * Split a snapshot map by the two clocks. A snapshot whose `sampledAt` does not
 * parse is treated as beyond retention so corrupted records self-heal.
 */
export function partitionSnapshotsByAge<T extends AgedSnapshot>(
	current: Record<string, T>,
	now: number,
	ttlMs: number,
	retentionMs: number = SNAPSHOT_RETENTION_MS
): PartitionedSnapshots<T> {
	const live: Record<string, T> = {};
	const retained: Record<string, T> = {};
	let prunedAny = false;

	for (const [key, entry] of Object.entries(current)) {
		const sampledAtMs = new Date(entry.sampledAt).getTime();
		if (Number.isNaN(sampledAtMs)) {
			prunedAny = true;
			continue;
		}
		const age = now - sampledAtMs;
		if (age > retentionMs) {
			prunedAny = true;
			continue;
		}
		retained[key] = entry;
		if (age <= ttlMs) {
			live[key] = entry;
		}
	}

	return { live, retained, prunedAny };
}

export interface UsageSnapshotStoreConfig<T extends { sampledAt: string }> {
	storeName: string;
	ttlMs: number;
	keyOf: (snapshot: T) => string;
	retentionMs?: number;
}

export interface UsageSnapshotStore<T extends { sampledAt: string }> {
	set(snapshot: T): void;
	get(key: string): T | null;
	getAll(): Record<string, T>;
	getRetained(): Record<string, T>;
	forget(keys: Iterable<string>): void;
	clear(): void;
	__resetForTests(): void;
}

/**
 * Factory for a lazy-initialized electron-store usage snapshot store following
 * the shared two-clock (TTL + retention) pruning rule.
 */
export function createUsageSnapshotStore<T extends { sampledAt: string }>(
	config: UsageSnapshotStoreConfig<T>
): UsageSnapshotStore<T> {
	const { storeName, ttlMs, keyOf, retentionMs = SNAPSHOT_RETENTION_MS } = config;
	const defaults: { snapshots: Record<string, T> } = { snapshots: {} };

	let store: Store<{ snapshots: Record<string, T> }> | null = null;

	function getStore(): Store<{ snapshots: Record<string, T> }> {
		if (store === null) {
			store = new Store<{ snapshots: Record<string, T> }>({
				name: storeName,
				defaults,
			});
		}
		return store;
	}

	function readPartitioned(now: number): PartitionedSnapshots<T> {
		const backing = getStore();
		const current = backing.get('snapshots', {});
		const partitioned = partitionSnapshotsByAge(current, now, ttlMs, retentionMs);
		if (partitioned.prunedAny) {
			backing.set('snapshots', partitioned.retained);
		}
		return partitioned;
	}

	return {
		set(snapshot: T): void {
			const backing = getStore();
			const { retained } = readPartitioned(Date.now());
			backing.set('snapshots', { ...retained, [keyOf(snapshot)]: snapshot });
		},

		get(key: string): T | null {
			return readPartitioned(Date.now()).live[key] ?? null;
		},

		getAll(): Record<string, T> {
			return readPartitioned(Date.now()).live;
		},

		getRetained(): Record<string, T> {
			return readPartitioned(Date.now()).retained;
		},

		forget(keys: Iterable<string>): void {
			const drop = new Set(keys);
			if (drop.size === 0) return;
			const { retained } = readPartitioned(Date.now());
			if (!Object.keys(retained).some((key) => drop.has(key))) return;
			const next: Record<string, T> = {};
			for (const [key, snapshot] of Object.entries(retained)) {
				if (!drop.has(key)) next[key] = snapshot;
			}
			getStore().set('snapshots', next);
		},

		clear(): void {
			getStore().set('snapshots', {});
		},

		__resetForTests(): void {
			store = null;
		},
	};
}
