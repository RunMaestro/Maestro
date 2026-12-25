/**
 * Antigravity Usage Snapshot Store
 *
 * Caches the plan quota `agy usage` reports, under the same two-clock rule as
 * the Claude and Codex stores (`usageSnapshotRetention.ts`): trusted for 24h,
 * kept for display until `SNAPSHOT_RETENTION_MS`.
 */

import type { AntigravityUsageSnapshot } from '../../shared/antigravityUsage';
import { createUsageSnapshotStore } from './usageSnapshotRetention';

export const ANTIGRAVITY_USAGE_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

const usageStore = createUsageSnapshotStore<AntigravityUsageSnapshot>({
	storeName: 'antigravity-usage-snapshots',
	ttlMs: ANTIGRAVITY_USAGE_SNAPSHOT_TTL_MS,
	keyOf: (snapshot) => snapshot.accountKey,
});

export const setAntigravityUsageSnapshot = (snapshot: AntigravityUsageSnapshot): void =>
	usageStore.set(snapshot);

/** Unexpired snapshots only. */
export const getAllAntigravityUsageSnapshots = (): Record<string, AntigravityUsageSnapshot> =>
	usageStore.getAll();

/** Everything still within retention, expired included, for display. */
export const getRetainedAntigravityUsageSnapshots = (): Record<string, AntigravityUsageSnapshot> =>
	usageStore.getRetained();

/** Drop the snapshots stored under `keys` (no-op for keys with no snapshot). */
export const forgetAntigravityUsageSnapshots = (keys: Iterable<string>): void =>
	usageStore.forget(keys);

export const __resetForTests = (): void => usageStore.__resetForTests();
