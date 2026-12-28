import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
	migrateLegacyHandsOnTime,
	LEGACY_HANDS_ON_TIME_MIGRATION_MARKER,
} from '../../../../main/stores/migrations/legacy-hands-on-time';

/**
 * In-memory electron-store double. `set` takes a key and value or an object of
 * them, as electron-store does, and counts writes so the one-write rule shows.
 */
function makeStore(initial: Record<string, any> = {}) {
	const data: Record<string, any> = { ...initial };
	const set = vi.fn((keyOrObject: string | Record<string, any>, value?: any) => {
		if (typeof keyOrObject === 'string') data[keyOrObject] = value;
		else Object.assign(data, keyOrObject);
	});
	return {
		data,
		set,
		get: vi.fn((key: string) => data[key]),
	};
}

describe('migrateLegacyHandsOnTime', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('adds the pre-split time to the counter that grew since, in one write', () => {
		// The real shape: defaults put 0 in the new key, so the old renderer copy
		// never ran and both spans hold real, non-overlapping time.
		const store = makeStore({
			totalActiveTimeMs: 141_744_000,
			globalStats: { totalSessions: 84, totalActiveTimeMs: 1_450_810_000 },
		});

		migrateLegacyHandsOnTime(store as any);

		expect(store.data.totalActiveTimeMs).toBe(1_592_554_000);
		expect(store.data[LEGACY_HANDS_ON_TIME_MIGRATION_MARKER]).toBe(true);
		expect(store.set).toHaveBeenCalledTimes(1);
		// The legacy object is left as it was.
		expect(store.data.globalStats.totalActiveTimeMs).toBe(1_450_810_000);
	});

	it('never adds the old time twice', () => {
		const store = makeStore({
			totalActiveTimeMs: 1000,
			globalStats: { totalActiveTimeMs: 5000 },
		});

		migrateLegacyHandsOnTime(store as any);
		migrateLegacyHandsOnTime(store as any);

		expect(store.data.totalActiveTimeMs).toBe(6000);
	});

	it('sets only the marker when there is no legacy time', () => {
		const store = makeStore({ totalActiveTimeMs: 1000, globalStats: { totalSessions: 3 } });

		migrateLegacyHandsOnTime(store as any);

		expect(store.data.totalActiveTimeMs).toBe(1000);
		expect(store.data[LEGACY_HANDS_ON_TIME_MIGRATION_MARKER]).toBe(true);
	});

	it('ignores a legacy value that is not a positive finite number', () => {
		const store = makeStore({ totalActiveTimeMs: 1000, globalStats: { totalActiveTimeMs: 'x' } });

		migrateLegacyHandsOnTime(store as any);

		expect(store.data.totalActiveTimeMs).toBe(1000);
	});

	it('treats a missing counter as zero', () => {
		const store = makeStore({ globalStats: { totalActiveTimeMs: 5000 } });

		migrateLegacyHandsOnTime(store as any);

		expect(store.data.totalActiveTimeMs).toBe(5000);
	});
});
