/**
 * Cue Cleanup Service - periodic sweep of stale fan-in trackers and
 * time.scheduled dedup keys.
 *
 * Designed to be called on every heartbeat tick via an `onTick` callback
 * passed to `createCueHeartbeat`. Actually sweeps every CLEANUP_INTERVAL_TICKS
 * ticks (≈5 minutes at 30s heartbeat). Evicts:
 *   1. Fan-in trackers whose owner session is no longer registered
 *   2. Fan-in trackers open longer than 2× their session's timeout_minutes
 *   3. time.scheduled dedup keys whose time component differs from the current minute
 */

import type { MainLogLevel } from '../../shared/logger-types';
import { parseFanInKey, type CueFanInTracker } from './cue-fan-in-tracker';
import type { CueSessionRegistry } from './cue-session-registry';

/** Number of heartbeat ticks between sweeps (10 × 30 s = 5 minutes). */
export const CLEANUP_INTERVAL_TICKS = 10;

export interface CueCleanupServiceDeps {
	fanInTracker: CueFanInTracker;
	registry: CueSessionRegistry;
	/** Returns active session IDs used to detect orphaned fan-in trackers. */
	getSessions: () => { id: string }[];
	/** Returns the configured timeout in milliseconds for a session. */
	getSessionTimeoutMs: (sessionId: string) => number;
	/** Optional per-subscription fan-in timeout override (`sub.fan_in_timeout_minutes`, F-12). */
	getFanInTimeoutMs?: (ownerSessionId: string, subscriptionName: string) => number | undefined;
	/** Returns the current wall-clock minute as "HH:MM". */
	getCurrentMinute: () => string;
	/** Optional CP5 escalation expiry sweep (`PM-03`). Called every 10 ticks (~5m). */
	sweepExpiredEscalations?: () => number;
	onLog: (level: MainLogLevel, message: string) => void;
}

export interface CueCleanupSweepResult {
	fanInEvicted: number;
	scheduledKeysEvicted: number;
	escalationsExpired?: number;
}

export interface CueCleanupService {
	/** Increment tick counter; triggers a sweep every CLEANUP_INTERVAL_TICKS ticks. */
	onTick(): void;
	/** Run a sweep immediately (useful for testing or on-demand maintenance). */
	sweep(): CueCleanupSweepResult;
}

export function createCueCleanupService(deps: CueCleanupServiceDeps): CueCleanupService {
	let tickCount = 0;
	/**
	 * Remembers the effective timeout recorded for each live tracker `(key, createdAt)`
	 * when the tracker itself does not expose `getTrackerTimeoutMs(key)` so a config
	 * reload reducing the timeout cannot prematurely evict a still-armed tracker.
	 */
	const observedTrackerTimeouts = new Map<string, { createdAt: number; timeoutMs: number }>();

	function sweep(): CueCleanupSweepResult {
		let fanInEvicted = 0;
		const activeSessions = new Set(deps.getSessions().map((s) => s.id));
		const activeKeys = deps.fanInTracker.getActiveTrackerKeys();
		const activeKeySet = new Set(activeKeys);
		for (const trackedKey of observedTrackerTimeouts.keys()) {
			if (!activeKeySet.has(trackedKey)) {
				observedTrackerTimeouts.delete(trackedKey);
			}
		}

		const trackerWithTimeout = deps.fanInTracker as CueFanInTracker & {
			getTrackerTimeoutMs?: (key: string) => number | undefined;
		};

		for (const key of activeKeys) {
			// key format: "${ownerSessionId}\u0000${subName}" (with legacy ":" fallback)
			const { ownerSessionId, subscriptionName } = parseFanInKey(key);

			// Evict if the owning session is no longer registered
			if (!activeSessions.has(ownerSessionId)) {
				deps.fanInTracker.expireTracker(key);
				observedTrackerTimeouts.delete(key);
				fanInEvicted++;
				deps.onLog('warn', `[CUE] Evicted stale fan-in tracker for removed session: ${key}`);
				continue;
			}

			// Evict if the tracker has been open longer than 2x its armed fan-in timeout.
			// Prefer the tracker's own recorded armed timeout (so config reloads lowering
			// the timeout cannot evict an active tracker mid-window).
			const createdAt = deps.fanInTracker.getTrackerCreatedAt(key);
			if (createdAt !== undefined) {
				let timeoutMs = trackerWithTimeout.getTrackerTimeoutMs?.(key);
				if (timeoutMs === undefined) {
					const observed = observedTrackerTimeouts.get(key);
					if (observed && observed.createdAt === createdAt) {
						timeoutMs = observed.timeoutMs;
					} else {
						timeoutMs =
							deps.getFanInTimeoutMs?.(ownerSessionId, subscriptionName) ??
							deps.getSessionTimeoutMs(ownerSessionId);
						observedTrackerTimeouts.set(key, { createdAt, timeoutMs });
					}
				}
				const ageMs = Date.now() - createdAt;
				if (ageMs > 2 * timeoutMs) {
					deps.fanInTracker.expireTracker(key);
					observedTrackerTimeouts.delete(key);
					fanInEvicted++;
					deps.onLog(
						'warn',
						`[CUE] Evicted stale fan-in tracker (age ${Math.round(ageMs / 60000)}m > 2× timeout): ${key}`
					);
				}
			}
		}

		// Sweep time.scheduled dedup keys that no longer match the current minute
		const scheduledKeysEvicted = deps.registry.sweepStaleScheduledKeys(deps.getCurrentMinute());
		if (scheduledKeysEvicted > 0) {
			deps.onLog('info', `[CUE] Swept ${scheduledKeysEvicted} stale scheduled key(s)`);
		}

		// Sweep expired CP5 pending escalations (PM-03) alongside read-time expiry checks.
		if (deps.sweepExpiredEscalations) {
			try {
				const escalationsExpired = deps.sweepExpiredEscalations();
				if (escalationsExpired > 0) {
					deps.onLog('info', `[CUE] Swept ${escalationsExpired} expired policy escalation(s)`);
				}
				return { fanInEvicted, scheduledKeysEvicted, escalationsExpired };
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				deps.onLog('warn', `[CUE] Failed to sweep expired policy escalations: ${message}`);
				return { fanInEvicted, scheduledKeysEvicted };
			}
		}

		return { fanInEvicted, scheduledKeysEvicted };
	}

	return {
		onTick(): void {
			tickCount++;
			if (tickCount % CLEANUP_INTERVAL_TICKS === 0) {
				sweep();
			}
		},
		sweep,
	};
}
