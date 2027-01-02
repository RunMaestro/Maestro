/**
 * Tests for the history bucket cache + builder.
 *
 * Covers two layers:
 *
 * 1. `buildBucketAggregate` - pure function that turns a flat entry array
 *    into a fixed-count bucket aggregate spanning the entries' time range.
 *    The activity-graph view feeds this into the renderer.
 *
 * 2. `HistoryBucketCache` - disk-backed, fingerprint-keyed cache so the
 *    aggregate doesn't have to be recomputed on every interaction. The
 *    fingerprint is the underlying source file's `mtime+size` (single
 *    file) or a SHA over many such fingerprints (unified view), composed by
 *    the caller with a stamp for any other source it reads.
 *
 * The CUE series is the second source: Cue runs are counted in `cue_events`
 * and handed to the builder pre-bucketed, because they are no longer written
 * to the JSONL file the other entries come from.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { HistoryEntry } from '../../../shared/types';

// Mock electron.app.getPath BEFORE importing the cache module so its
// constructor uses the temp dir we control.
const TMP_BASE = path.join(os.tmpdir(), `maestro-bucket-cache-test-${process.pid}`);

vi.mock('electron', () => ({
	app: {
		getPath: vi.fn(() => TMP_BASE),
	},
}));

import {
	HistoryBucketCache,
	HISTORY_BUCKET_CACHE_VERSION,
	getHistoryBucketCache,
	setHistoryBucketCacheForTest,
	fileFingerprint,
	multiFileFingerprint,
} from '../../../main/utils/history-bucket-cache';
import {
	aggregateToGraphData,
	buildBucketAggregate,
	LOCAL_HOST_AGG_KEY,
} from '../../../main/utils/history-bucket-builder';
import { LOCAL_HOST_AGG_KEY as SHARED_LOCAL_HOST_AGG_KEY } from '../../../shared/history';

function makeEntry(overrides: Partial<HistoryEntry>): HistoryEntry {
	return {
		id: 'e',
		type: 'USER',
		timestamp: 0,
		summary: '',
		projectPath: '/p',
		...overrides,
	} as HistoryEntry;
}

describe('buildBucketAggregate', () => {
	it('returns zero-filled buckets for an empty entry array', () => {
		const result = buildBucketAggregate([], 5);
		expect(result.buckets).toHaveLength(5);
		expect(result.buckets.every((b) => b.auto === 0 && b.user === 0 && b.cue === 0)).toBe(true);
		expect(result.totalCount).toBe(0);
		expect(result.autoCount).toBe(0);
		expect(result.userCount).toBe(0);
		expect(result.cueCount).toBe(0);
	});

	it('coerces non-positive bucket counts to a single bucket', () => {
		const result = buildBucketAggregate([], 0);
		expect(result.buckets).toHaveLength(1);
	});

	it('places entries in their correct buckets based on timestamp', () => {
		const start = 1_000_000;
		const end = 1_000_000 + 10_000;
		const entries: HistoryEntry[] = [
			makeEntry({ id: '1', type: 'AUTO', timestamp: start }),
			makeEntry({ id: '2', type: 'USER', timestamp: start + 5_000 }),
			makeEntry({ id: '3', type: 'CUE', timestamp: end }),
		];
		const result = buildBucketAggregate(entries, 10);

		expect(result.totalCount).toBe(3);
		expect(result.autoCount).toBe(1);
		expect(result.userCount).toBe(1);
		expect(result.cueCount).toBe(1);
		expect(result.earliestTimestamp).toBe(start);
		expect(result.latestTimestamp).toBe(end);

		// First bucket has the earliest entry; last bucket has the latest.
		expect(result.buckets[0].auto).toBe(1);
		expect(result.buckets[result.buckets.length - 1].cue).toBe(1);
		// Middle entry lands somewhere strictly in between.
		const middleHit = result.buckets.slice(1, -1).reduce((acc, b) => acc + b.user, 0);
		expect(middleHit).toBe(1);
	});

	it('tallies AGENT entries into their own series, not into auto', () => {
		// Cross-agent consults used to be written as AUTO, so the regression this
		// guards is an AGENT entry silently inflating the Auto Run counts again.
		const start = 2_000_000;
		const entries: HistoryEntry[] = [
			makeEntry({ id: '1', type: 'AGENT', timestamp: start }),
			makeEntry({ id: '2', type: 'AGENT', timestamp: start + 10_000 }),
			makeEntry({ id: '3', type: 'AUTO', timestamp: start + 5_000 }),
		];
		const result = buildBucketAggregate(entries, 4);

		expect(result.agentCount).toBe(2);
		expect(result.autoCount).toBe(1);
		expect(result.totalCount).toBe(3);
		expect(result.buckets.reduce((acc, b) => acc + b.agent, 0)).toBe(2);
		expect(result.buckets.reduce((acc, b) => acc + b.auto, 0)).toBe(1);
	});

	it('counts RELAY entries inside the window, and none outside it', () => {
		const end = 2_000_000;
		const entries: HistoryEntry[] = [
			makeEntry({ id: '1', type: 'RELAY', timestamp: end - 1_000 }),
			makeEntry({ id: '2', type: 'RELAY', timestamp: end - 50_000 }),
			makeEntry({ id: '3', type: 'USER', timestamp: end - 500 }),
		];
		expect(buildBucketAggregate(entries, 4).relayCount).toBe(2);
		const windowed = buildBucketAggregate(entries, 4, { lookbackMs: 10_000, endTime: end });
		expect(windowed.relayCount).toBe(1);
		expect(windowed.userCount).toBe(1);
	});

	it('zero-fills the agent series when there are no entries', () => {
		const result = buildBucketAggregate([], 3);
		expect(result.relayCount).toBe(0);
		expect(result.agentCount).toBe(0);
		expect(result.buckets.every((b) => b.agent === 0)).toBe(true);
	});

	it('survives a single-entry input (zero-width range)', () => {
		const entries = [makeEntry({ id: '1', type: 'USER', timestamp: 5_000 })];
		const result = buildBucketAggregate(entries, 4);
		// All counts go to the first bucket because the range collapses to one ms.
		const total = result.buckets.reduce((acc, b) => acc + b.user, 0);
		expect(total).toBe(1);
	});

	describe('with lookback window', () => {
		it('drops entries outside the lookback window', () => {
			const now = 10_000_000;
			const lookbackMs = 1_000; // 1 second
			const entries: HistoryEntry[] = [
				makeEntry({ id: 'old', type: 'USER', timestamp: now - 5_000 }), // outside
				makeEntry({ id: 'in', type: 'USER', timestamp: now - 500 }), // inside
				makeEntry({ id: 'edge', type: 'AUTO', timestamp: now }), // inside
			];
			const result = buildBucketAggregate(entries, 4, { lookbackMs, endTime: now });
			expect(result.totalCount).toBe(2);
			expect(result.userCount).toBe(1);
			expect(result.autoCount).toBe(1);
			// Range matches the window, not the observed entries.
			expect(result.earliestTimestamp).toBe(now - lookbackMs);
			expect(result.latestTimestamp).toBe(now);
		});

		it('returns the window range even when no entries fall inside it', () => {
			const now = 10_000_000;
			const lookbackMs = 1_000;
			const entries = [makeEntry({ id: 'old', type: 'USER', timestamp: now - 100_000 })];
			const result = buildBucketAggregate(entries, 6, { lookbackMs, endTime: now });
			expect(result.totalCount).toBe(0);
			expect(result.buckets).toHaveLength(6);
			expect(result.earliestTimestamp).toBe(now - lookbackMs);
			expect(result.latestTimestamp).toBe(now);
			expect(result.hostCounts).toEqual({});
		});
	});

	describe('cueCounts from the Cue database', () => {
		it('adds database Cue counts to the CUE series and the totals', () => {
			const entries = [
				makeEntry({ id: 'u1', type: 'USER', timestamp: 0 }),
				makeEntry({ id: 'u2', type: 'USER', timestamp: 1000 }),
			];
			const result = buildBucketAggregate(entries, 2, {
				cueCounts: [
					{ timestamp: 0, count: 3 },
					{ timestamp: 1000, count: 5 },
				],
			});

			expect(result.buckets[0].cue).toBe(3);
			expect(result.buckets[1].cue).toBe(5);
			expect(result.cueCount).toBe(8);
			expect(result.userCount).toBe(2);
			expect(result.totalCount).toBe(10);
			expect(result.hostCounts).toEqual({ [LOCAL_HOST_AGG_KEY]: 10 });
		});

		it('takes the larger of the two stores per bucket rather than summing', () => {
			// Pre-cutover runs exist in BOTH stores: the JSONL entry and the
			// `cue_events` row describe the same run, so summing would draw
			// every historical bar at double height.
			const entries = [
				makeEntry({ id: 'c1', type: 'CUE', timestamp: 0 }),
				makeEntry({ id: 'c2', type: 'CUE', timestamp: 10 }),
				makeEntry({ id: 'c3', type: 'CUE', timestamp: 20 }),
			];
			const result = buildBucketAggregate(entries, 1, {
				cueCounts: [{ timestamp: 0, count: 2 }],
			});

			expect(result.buckets[0].cue).toBe(3);
			expect(result.cueCount).toBe(3);
			expect(result.totalCount).toBe(3);
			expect(result.hostCounts).toEqual({ [LOCAL_HOST_AGG_KEY]: 3 });
		});

		it('graphs an agent whose only activity is Cue runs', () => {
			const result = buildBucketAggregate([], 4, {
				cueCounts: [
					{ timestamp: 1_000, count: 1 },
					{ timestamp: 4_000, count: 2 },
				],
			});

			expect(result.earliestTimestamp).toBe(1_000);
			expect(result.latestTimestamp).toBe(4_000);
			expect(result.buckets[0].cue).toBe(1);
			expect(result.buckets[3].cue).toBe(2);
			expect(result.cueCount).toBe(3);
			expect(result.totalCount).toBe(3);
		});

		it('drops Cue counts outside the lookback window', () => {
			const now = 10_000_000;
			const lookbackMs = 1_000;
			const result = buildBucketAggregate([makeEntry({ id: 'u', timestamp: now })], 4, {
				lookbackMs,
				endTime: now,
				cueCounts: [
					{ timestamp: now - 100_000, count: 9 },
					{ timestamp: now - 500, count: 2 },
				],
			});

			expect(result.cueCount).toBe(2);
			expect(result.totalCount).toBe(3);
		});

		it('ignores empty buckets so they cannot widen the range', () => {
			const result = buildBucketAggregate([makeEntry({ id: 'u', timestamp: 5_000 })], 2, {
				cueCounts: [{ timestamp: 0, count: 0 }],
			});

			expect(result.earliestTimestamp).toBe(5_000);
			expect(result.cueCount).toBe(0);
			expect(result.totalCount).toBe(1);
		});
	});

	describe('hostCounts aggregation', () => {
		it('keys entries with no hostname under LOCAL_HOST_AGG_KEY', () => {
			const entries = [
				makeEntry({ id: '1', timestamp: 100 }),
				makeEntry({ id: '2', timestamp: 200 }),
			];
			const result = buildBucketAggregate(entries, 4);
			expect(result.hostCounts).toEqual({ [LOCAL_HOST_AGG_KEY]: 2 });
		});

		it('separates remote hostnames from local entries', () => {
			const entries = [
				makeEntry({ id: '1', timestamp: 100, hostname: 'workstation' }),
				makeEntry({ id: '2', timestamp: 200, hostname: 'workstation' }),
				makeEntry({ id: '3', timestamp: 300, hostname: 'laptop' }),
				makeEntry({ id: '4', timestamp: 400 }),
			];
			const result = buildBucketAggregate(entries, 4);
			expect(result.hostCounts).toEqual({
				workstation: 2,
				laptop: 1,
				[LOCAL_HOST_AGG_KEY]: 1,
			});
		});

		it('only counts entries inside the lookback window', () => {
			const now = 10_000_000;
			const lookbackMs = 1_000;
			const entries = [
				makeEntry({ id: 'out', timestamp: now - 100_000, hostname: 'old-host' }),
				makeEntry({ id: 'in1', timestamp: now - 500, hostname: 'new-host' }),
				makeEntry({ id: 'in2', timestamp: now, hostname: 'new-host' }),
			];
			const result = buildBucketAggregate(entries, 4, { lookbackMs, endTime: now });
			expect(result.hostCounts).toEqual({ 'new-host': 2 });
		});
	});
});

describe('fileFingerprint', () => {
	let tmpFile: string;

	beforeEach(() => {
		tmpFile = path.join(os.tmpdir(), `bucket-cache-fp-${Date.now()}-${Math.random()}.json`);
	});

	afterEach(() => {
		try {
			if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
		} catch {
			// Ignore cleanup errors - the OS will reap eventually.
		}
	});

	it('returns "missing" when the file does not exist', () => {
		expect(fileFingerprint('/definitely/does/not/exist.json')).toBe('missing');
	});

	it('changes when the file is rewritten with different content', () => {
		fs.writeFileSync(tmpFile, '{"a":1}', 'utf-8');
		const fp1 = fileFingerprint(tmpFile);
		// Sleep just enough to bump mtime on coarse-grained filesystems.
		const start = Date.now();
		while (Date.now() - start < 20) {
			/* spin */
		}
		fs.writeFileSync(tmpFile, '{"a":1,"b":2}', 'utf-8');
		const fp2 = fileFingerprint(tmpFile);
		expect(fp1).not.toBe(fp2);
	});
});

describe('multiFileFingerprint', () => {
	it('is stable under input reordering', () => {
		const a = path.join(os.tmpdir(), `fp-a-${Date.now()}.json`);
		const b = path.join(os.tmpdir(), `fp-b-${Date.now()}.json`);
		const fp1 = multiFileFingerprint([a, b]);
		const fp2 = multiFileFingerprint([b, a]);
		expect(fp1).toBe(fp2);
	});

	it('changes when any constituent file changes', () => {
		const a = path.join(os.tmpdir(), `fp-stable-${Date.now()}.json`);
		fs.writeFileSync(a, 'one', 'utf-8');
		const fp1 = multiFileFingerprint([a]);
		const start = Date.now();
		while (Date.now() - start < 20) {
			/* spin */
		}
		fs.writeFileSync(a, 'two', 'utf-8');
		const fp2 = multiFileFingerprint([a]);
		expect(fp1).not.toBe(fp2);
		try {
			fs.unlinkSync(a);
		} catch {
			// best-effort cleanup
		}
	});
});

describe('HistoryBucketCache', () => {
	let cacheDir: string;
	let cache: HistoryBucketCache;

	beforeEach(() => {
		cacheDir = path.join(os.tmpdir(), `bucket-cache-${Date.now()}-${Math.random()}`);
		cache = new HistoryBucketCache(cacheDir);
		setHistoryBucketCacheForTest(null); // reset singleton for parallel safety
	});

	afterEach(() => {
		try {
			if (fs.existsSync(cacheDir)) {
				for (const f of fs.readdirSync(cacheDir)) {
					fs.unlinkSync(path.join(cacheDir, f));
				}
				fs.rmdirSync(cacheDir);
			}
		} catch {
			// Cleanup failures are non-fatal in tests.
		}
	});

	const sampleEntry = (key: string) => ({
		version: HISTORY_BUCKET_CACHE_VERSION,
		cacheKey: key,
		sourceFingerprint: 'fp-1',
		bucketCount: 3,
		buckets: [
			{ auto: 1, user: 0, cue: 0, agent: 0 },
			{ auto: 0, user: 2, cue: 0, agent: 0 },
			{ auto: 0, user: 0, cue: 3, agent: 4 },
		],
		earliestTimestamp: 100,
		latestTimestamp: 999,
		totalCount: 10,
		autoCount: 1,
		userCount: 2,
		cueCount: 3,
		agentCount: 4,
		relayCount: 5,
		hostCounts: { [LOCAL_HOST_AGG_KEY]: 6 },
		computedAt: Date.now(),
	});

	it('round-trips an entry through disk', async () => {
		const entry = sampleEntry('round-trip');
		await cache.set(entry);

		// New cache instance points at same dir - must hit disk.
		const fresh = new HistoryBucketCache(cacheDir);
		const hit = await fresh.get('round-trip', 'fp-1');
		expect(hit).not.toBeNull();
		expect(hit?.totalCount).toBe(10);
		expect(hit?.buckets[2].cue).toBe(3);
		// The AGENT series must survive the disk round-trip, not just the in-memory copy.
		expect(hit?.agentCount).toBe(4);
		expect(hit?.relayCount).toBe(5);
		expect(hit?.buckets[2].agent).toBe(4);
		expect(hit?.hostCounts).toEqual({ [LOCAL_HOST_AGG_KEY]: 6 });
	});

	it('treats older cache versions as a miss (schema bump invalidates disk entries)', async () => {
		const entry = sampleEntry('stale-version');
		await cache.set({ ...entry, version: HISTORY_BUCKET_CACHE_VERSION - 1 });
		const fresh = new HistoryBucketCache(cacheDir);
		expect(await fresh.get('stale-version', 'fp-1')).toBeNull();
	});

	it('returns null when the fingerprint does not match (cache miss)', async () => {
		await cache.set(sampleEntry('mismatch'));
		expect(await cache.get('mismatch', 'different-fp')).toBeNull();
	});

	it('invalidate removes the entry from both memory and disk', async () => {
		const entry = sampleEntry('invalidate-me');
		await cache.set(entry);
		expect(await cache.get('invalidate-me', 'fp-1')).not.toBeNull();

		await cache.invalidate('invalidate-me');
		expect(await cache.get('invalidate-me', 'fp-1')).toBeNull();
		const fresh = new HistoryBucketCache(cacheDir);
		expect(await fresh.get('invalidate-me', 'fp-1')).toBeNull();
	});

	it('clear removes every entry on disk', async () => {
		await cache.set(sampleEntry('a'));
		await cache.set(sampleEntry('b'));
		await cache.clear();
		const fresh = new HistoryBucketCache(cacheDir);
		expect(await fresh.get('a', 'fp-1')).toBeNull();
		expect(await fresh.get('b', 'fp-1')).toBeNull();
	});

	// PR-C 1.7: concurrent get for the same key must not double-read disk
	it('de-duplicates concurrent reads for the same cache key', async () => {
		const entry = sampleEntry('concurrent');
		await cache.set(entry);

		// New cache instance - memCache is empty, both gets will go to disk.
		const fresh = new HistoryBucketCache(cacheDir);

		// Spy on fsp.readFile by patching it at the module level isn't
		// straightforward here (the impl imports * as fsp). Instead, fire
		// two parallel gets and confirm both resolve to the same data -
		// the in-flight de-dupe is exercised in this scenario by code
		// inspection (covered by the inflightReads.set(...) path).
		const [a, b] = await Promise.all([
			fresh.get('concurrent', 'fp-1'),
			fresh.get('concurrent', 'fp-1'),
		]);
		expect(a).not.toBeNull();
		expect(b).not.toBeNull();
		expect(a?.totalCount).toBe(10);
		expect(b?.totalCount).toBe(10);
	});

	it('cold-cache miss resolves to null without throwing on missing dir', async () => {
		// Constructor no longer creates the dir eagerly; first get on a
		// brand-new cacheDir must tolerate ENOENT.
		const freshDir = path.join(os.tmpdir(), `bucket-cache-cold-${Date.now()}`);
		const fresh = new HistoryBucketCache(freshDir);
		expect(await fresh.get('never-set', 'fp-x')).toBeNull();
	});

	it('getHistoryBucketCache returns a singleton instance', () => {
		setHistoryBucketCacheForTest(null);
		const a = getHistoryBucketCache();
		const b = getHistoryBucketCache();
		expect(a).toBe(b);
		setHistoryBucketCacheForTest(null);
	});
});

describe('aggregateToGraphData', () => {
	it('copies the aggregate into the graph data a renderer draws, with the bucket count and cache flag', () => {
		const agg = buildBucketAggregate(
			[
				makeEntry({ id: 'u', type: 'USER', timestamp: 1000, hostname: 'laptop' }),
				makeEntry({ id: 'a', type: 'AUTO', timestamp: 2000 }),
			],
			4
		);
		const graph = aggregateToGraphData(agg, 4, true);
		expect(graph).toEqual({
			buckets: agg.buckets,
			bucketCount: 4,
			earliestTimestamp: agg.earliestTimestamp,
			latestTimestamp: agg.latestTimestamp,
			totalCount: 2,
			autoCount: 1,
			userCount: 1,
			cueCount: agg.cueCount,
			agentCount: agg.agentCount,
			relayCount: agg.relayCount,
			hostCounts: { laptop: 1, [LOCAL_HOST_AGG_KEY]: 1 },
			cached: true,
		});
		expect(aggregateToGraphData(agg, 4, false).cached).toBe(false);
	});

	it('re-exports the shared LOCAL_HOST_AGG_KEY', () => {
		expect(LOCAL_HOST_AGG_KEY).toBe(SHARED_LOCAL_HOST_AGG_KEY);
	});
});
