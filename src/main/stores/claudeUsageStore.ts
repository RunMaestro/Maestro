/**
 * Claude Usage Snapshot Store
 *
 * Singleton wrapper around an electron-store namespace that caches the latest
 * `maestro-p --status` snapshot per canonical `CLAUDE_CONFIG_DIR` account. The
 * mode selector consults these snapshots whenever the per-agent Batch Mode
 * toggle is on to decide whether to fall back from interactive (Time Limits)
 * to API (API Limits) when the Max plan quota is exhausted.
 *
 * Snapshots expire 24 hours after `sampledAt`: past that they are no longer
 * returned by `getSnapshot` / `getAllSnapshots`, so no stale reading can decide
 * a fallback. They are still KEPT on disk for `SNAPSHOT_RETENTION_MS` and
 * returned by `getRetainedSnapshots()`, which is what the Usage Dashboard reads
 * - an account whose agents all moved away keeps its row and its last known
 * bars (flagged stale in the UI) instead of vanishing a day later.
 *
 * Pruning (beyond retention) is opportunistic - on read AND write, no
 * background timer - so the on-disk file stays clean even after long-quiet
 * periods, and corrupted records self-heal because an unparseable `sampledAt`
 * reads as beyond retention.
 *
 * The `Store` instance is created lazily on first method call so tests can
 * `vi.mock('electron-store')` before the module is touched.
 */

import type { UsageSnapshot } from '../agents/claude-mode-selector';
import { resolveConfigDirKeyFromEnv } from '../agents/claudeSpawnCore';
import { createUsageSnapshotStore } from './usageSnapshotRetention';

// Re-export so consumers can grab the type from either module.
export type { UsageSnapshot } from '../agents/claude-mode-selector';
export { SNAPSHOT_RETENTION_MS } from './usageSnapshotRetention';

/** TTL after which a snapshot is no longer trusted (but is still retained). */
export const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

const usageStore = createUsageSnapshotStore<UsageSnapshot>({
	storeName: 'claude-usage-snapshots',
	ttlMs: SNAPSHOT_TTL_MS,
	keyOf: (snapshot) => snapshot.configDirKey,
});

/**
 * Write a snapshot, keyed by its `configDirKey`. Concurrently prunes neighbors
 * that aged past retention so the on-disk file doesn't accumulate dead keys
 * after long-quiet periods. Merely-expired neighbors are kept: the dashboard
 * still draws their last known bars.
 */
export const setSnapshot = (snapshot: UsageSnapshot): void => usageStore.set(snapshot);

/**
 * Read a snapshot by canonical config-dir key. Returns null if missing,
 * expired (older than `SNAPSHOT_TTL_MS`), or carrying an unparseable
 * `sampledAt`. Entries past retention are pruned from disk on read.
 */
export const getSnapshot = (configDirKey: string): UsageSnapshot | null =>
	usageStore.get(configDirKey);

/**
 * Return every non-expired snapshot in the store, keyed by `configDirKey`.
 * This is the decision-grade map - the mode selector and the spawner read it.
 */
export const getAllSnapshots = (): Record<string, UsageSnapshot> => usageStore.getAll();

/**
 * Return every snapshot still within retention, including expired ones. This is
 * the display-grade map: the Usage Dashboard keeps an account's row and its
 * last known bars (badged "stale") after the TTL, so an account nobody is
 * running agents on right now does not disappear from the panel.
 */
export const getRetainedSnapshots = (): Record<string, UsageSnapshot> => usageStore.getRetained();

/** Drop the snapshots stored under `keys` (no-op for keys with no snapshot). */
export const forgetSnapshots = (keys: Iterable<string>): void => usageStore.forget(keys);

/**
 * Drop every snapshot. Intended for tests; production code should rely on
 * TTL-based pruning.
 */
export const clear = (): void => usageStore.clear();

/**
 * Canonical key for a `CLAUDE_CONFIG_DIR` account. Falls back to `~/.claude`
 * when the env var is unset or blank, expands a leading `~/`, and
 * `path.resolve()`s the result so two spellings of the same path collapse to
 * one key.
 *
 * `env` is a REQUIRED arg (not defaulted to `process.env`) so callers are
 * forced to pass the env they actually injected into the spawn. This guards
 * against silently keying snapshots against `process.env` when the spawn
 * used a divergent env.
 */
export function resolveConfigDirKey(env: NodeJS.ProcessEnv): string {
	// One rule for the desktop and the CLI; see resolveConfigDirKeyFromEnv for
	// why a blank or `~/` value needs normalizing before it can be a key.
	return resolveConfigDirKeyFromEnv(env);
}

/**
 * Return the stored `explicitConfigDir` mode for `configDirKey` from retained
 * snapshots (surviving the 24h decision TTL), falling back to `true` for
 * non-default dirs and `undefined` for an unknown `~/.claude` dir.
 */
export function getStoredExplicitConfigDir(configDirKey: string): boolean | undefined {
	const stored = getRetainedSnapshots()[configDirKey]?.explicitConfigDir;
	if (stored !== undefined) return stored;
	return configDirKey === resolveConfigDirKey({}) ? undefined : true;
}

/**
 * Test-only hook: reset the cached singleton so the next call constructs a
 * fresh `Store`. Not exported from the module's public API.
 */
export const __resetForTests = (): void => usageStore.__resetForTests();
