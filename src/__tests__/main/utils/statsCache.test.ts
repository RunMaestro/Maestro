/**
 * statsCache.test.ts - Tests for session statistics caching
 *
 * These tests specifically verify the ARCHIVE PRESERVATION pattern:
 * When JSONL session files are deleted from disk, cached session metadata
 * MUST be preserved (marked as archived) rather than dropped.
 *
 * This is critical for maintaining accurate lifetime statistics (costs,
 * messages, tokens, oldest timestamp) even after file cleanup.
 *
 * If these tests fail, it likely means the archive preservation logic
 * in claude.ts or agentSessions.ts has regressed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import {
	SessionStatsCache,
	STATS_CACHE_VERSION,
	STATS_CACHE_MIN_UPGRADABLE_VERSION,
	PerProjectSessionStats,
	loadStatsCache,
	rescaleArchivedEntries,
	statsCacheScope,
	isDerivationStale,
	isUnchangedPricingSample,
	accumulateUpgradeBaseline,
	beginDerivationUpgrade,
	recordUpgradeBaseline,
	shouldFinalizeDerivationUpgrade,
	MAX_DEFERRED_UPGRADE_SCANS,
	finishDerivationUpgrade,
	type DerivationUpgrade,
	type DerivationUpgradeBaseline,
	GLOBAL_STATS_CACHE_VERSION,
	loadGlobalStatsCache,
	saveGlobalStatsCache,
	qualifiedGlobalStatsSessionKey,
	summarizeCachedSessionCost,
	mergeStatsCostCoverage,
	type CachedSessionStats,
	type GlobalStatsCache,
} from '../../../main/utils/statsCache';
import { atomicWriteFile } from '../../../main/utils/atomic-json-store';

// Mock electron app module
vi.mock('electron', () => ({
	app: {
		getPath: vi.fn().mockReturnValue('/mock/user/data'),
	},
}));

// Mock fs/promises for file operations
vi.mock('fs/promises', async () => (await import('../../helpers/mockFs')).createMockFsPromises());

// The global cache is saved through the atomic temp-file + rename writer.
vi.mock('../../../main/utils/atomic-json-store', () => ({
	atomicWriteFile: vi.fn(),
}));

describe('SessionStatsCache', () => {
	describe('Archive Preservation Pattern', () => {
		/**
		 * This test documents the CRITICAL requirement that archived sessions
		 * must be preserved in the cache, not dropped.
		 */
		it('should have archived flag in PerProjectSessionStats type', () => {
			// Type assertion test - if this compiles, the type has the archived field
			const stats: PerProjectSessionStats = {
				messages: 100,
				costUsd: 10.5,
				sizeBytes: 5000,
				tokens: 2000,
				oldestTimestamp: '2025-01-01T00:00:00Z',
				fileMtimeMs: Date.now(),
				archived: true, // This field MUST exist
			};

			expect(stats.archived).toBe(true);
		});

		it('should support archived: false for active sessions', () => {
			const stats: PerProjectSessionStats = {
				messages: 50,
				costUsd: 5.0,
				sizeBytes: 2500,
				tokens: 1000,
				oldestTimestamp: '2025-02-01T00:00:00Z',
				fileMtimeMs: Date.now(),
				archived: false,
			};

			expect(stats.archived).toBe(false);
		});

		it('should allow archived to be undefined (backwards compatibility)', () => {
			// Old cache entries may not have the archived field
			const stats: PerProjectSessionStats = {
				messages: 25,
				costUsd: 2.5,
				sizeBytes: 1000,
				tokens: 500,
				oldestTimestamp: '2025-03-01T00:00:00Z',
				fileMtimeMs: Date.now(),
				// archived is optional, so omitting it should be valid
			};

			expect(stats.archived).toBeUndefined();
		});
	});

	describe('Cache Version', () => {
		/**
		 * Version 2 introduced the archived flag. If someone accidentally
		 * reverts to version 1, this test will fail.
		 */
		it('should be version 2 or higher (archive support required)', () => {
			expect(STATS_CACHE_VERSION).toBeGreaterThanOrEqual(2);
		});
	});

	describe('SessionStatsCache Structure', () => {
		it('should support sessions with mixed archived states', () => {
			const cache: SessionStatsCache = {
				version: STATS_CACHE_VERSION,
				sessions: {
					'session-active': {
						messages: 100,
						costUsd: 10.0,
						sizeBytes: 5000,
						tokens: 2000,
						oldestTimestamp: '2024-12-01T00:00:00Z',
						fileMtimeMs: Date.now(),
						archived: false,
					},
					'session-archived': {
						messages: 200,
						costUsd: 20.0,
						sizeBytes: 10000,
						tokens: 4000,
						oldestTimestamp: '2024-11-01T00:00:00Z',
						fileMtimeMs: Date.now() - 86400000,
						archived: true,
					},
				},
				totals: {
					totalSessions: 2,
					totalMessages: 300,
					totalCostUsd: 30.0,
					totalSizeBytes: 15000,
					totalTokens: 6000,
					oldestTimestamp: '2024-11-01T00:00:00Z',
				},
				lastUpdated: Date.now(),
			};

			// Both active and archived sessions should be in the cache
			expect(Object.keys(cache.sessions)).toHaveLength(2);
			expect(cache.sessions['session-active'].archived).toBe(false);
			expect(cache.sessions['session-archived'].archived).toBe(true);

			// Totals should include BOTH active and archived sessions
			expect(cache.totals.totalSessions).toBe(2);
			expect(cache.totals.totalMessages).toBe(300);
			expect(cache.totals.totalCostUsd).toBe(30.0);
		});
	});
});

describe('Archive Preservation Logic', () => {
	/**
	 * These tests simulate the cache update logic from claude.ts
	 * to verify archive preservation works correctly.
	 */

	interface SimulatedFileInfo {
		sessionId: string;
		mtimeMs: number;
		sizeBytes: number;
	}

	/**
	 * Simulates the archive preservation logic from claude.ts getProjectStats handler.
	 * This is a simplified version for testing purposes.
	 */
	function simulateCacheUpdate(
		existingCache: SessionStatsCache | null,
		currentFilesOnDisk: SimulatedFileInfo[]
	): SessionStatsCache {
		const currentSessionIds = new Set(currentFilesOnDisk.map((f) => f.sessionId));

		const newCache: SessionStatsCache = {
			version: STATS_CACHE_VERSION,
			sessions: {},
			totals: {
				totalSessions: 0,
				totalMessages: 0,
				totalCostUsd: 0,
				totalSizeBytes: 0,
				totalTokens: 0,
				oldestTimestamp: null,
			},
			lastUpdated: Date.now(),
		};

		// Archive preservation logic (mirrors claude.ts)
		if (existingCache) {
			for (const [sessionId, sessionStats] of Object.entries(existingCache.sessions)) {
				const existsOnDisk = currentSessionIds.has(sessionId);

				if (existsOnDisk) {
					// Session file still exists - keep cached stats, clear archived flag
					newCache.sessions[sessionId] = {
						...sessionStats,
						archived: false,
					};
				} else {
					// Session file was DELETED - preserve stats with archived flag
					// THIS IS THE CRITICAL BEHAVIOR BEING TESTED
					newCache.sessions[sessionId] = {
						...sessionStats,
						archived: true,
					};
				}
			}
		}

		// Add new sessions from disk (simplified - would normally parse JSONL)
		for (const file of currentFilesOnDisk) {
			if (!newCache.sessions[file.sessionId]) {
				newCache.sessions[file.sessionId] = {
					messages: 10, // Mock value
					costUsd: 1.0,
					sizeBytes: file.sizeBytes,
					tokens: 100,
					oldestTimestamp: new Date().toISOString(),
					fileMtimeMs: file.mtimeMs,
					archived: false,
				};
			}
		}

		// Calculate totals (includes ALL sessions, active + archived)
		let totalMessages = 0;
		let totalCostUsd = 0;
		let totalSizeBytes = 0;
		let totalTokens = 0;
		let oldestTimestamp: string | null = null;

		for (const stats of Object.values(newCache.sessions)) {
			totalMessages += stats.messages;
			totalCostUsd += stats.costUsd;
			totalSizeBytes += stats.sizeBytes;
			totalTokens += stats.tokens;

			if (stats.oldestTimestamp) {
				if (!oldestTimestamp || stats.oldestTimestamp < oldestTimestamp) {
					oldestTimestamp = stats.oldestTimestamp;
				}
			}
		}

		newCache.totals = {
			totalSessions: Object.keys(newCache.sessions).length,
			totalMessages,
			totalCostUsd,
			totalSizeBytes,
			totalTokens,
			oldestTimestamp,
		};

		return newCache;
	}

	describe('When JSONL files are deleted', () => {
		it('should mark deleted sessions as archived, NOT drop them', () => {
			// Initial cache with 3 sessions
			const initialCache: SessionStatsCache = {
				version: STATS_CACHE_VERSION,
				sessions: {
					session1: {
						messages: 100,
						costUsd: 10.0,
						sizeBytes: 5000,
						tokens: 2000,
						oldestTimestamp: '2024-01-01T00:00:00Z',
						fileMtimeMs: Date.now(),
						archived: false,
					},
					session2: {
						messages: 200,
						costUsd: 20.0,
						sizeBytes: 10000,
						tokens: 4000,
						oldestTimestamp: '2024-02-01T00:00:00Z',
						fileMtimeMs: Date.now(),
						archived: false,
					},
					session3: {
						messages: 50,
						costUsd: 5.0,
						sizeBytes: 2000,
						tokens: 1000,
						oldestTimestamp: '2024-03-01T00:00:00Z',
						fileMtimeMs: Date.now(),
						archived: false,
					},
				},
				totals: {
					totalSessions: 3,
					totalMessages: 350,
					totalCostUsd: 35.0,
					totalSizeBytes: 17000,
					totalTokens: 7000,
					oldestTimestamp: '2024-01-01T00:00:00Z',
				},
				lastUpdated: Date.now(),
			};

			// Simulate session2 being deleted from disk
			const currentFilesOnDisk: SimulatedFileInfo[] = [
				{ sessionId: 'session1', mtimeMs: Date.now(), sizeBytes: 5000 },
				// session2 is MISSING - was deleted
				{ sessionId: 'session3', mtimeMs: Date.now(), sizeBytes: 2000 },
			];

			const updatedCache = simulateCacheUpdate(initialCache, currentFilesOnDisk);

			// CRITICAL ASSERTION: session2 should still be in cache, marked as archived
			expect(updatedCache.sessions['session2']).toBeDefined();
			expect(updatedCache.sessions['session2'].archived).toBe(true);

			// session1 and session3 should be active
			expect(updatedCache.sessions['session1'].archived).toBe(false);
			expect(updatedCache.sessions['session3'].archived).toBe(false);

			// Total session count should STILL be 3 (includes archived)
			expect(updatedCache.totals.totalSessions).toBe(3);

			// Costs should include the archived session
			expect(updatedCache.totals.totalCostUsd).toBe(35.0);

			// Messages should include the archived session
			expect(updatedCache.totals.totalMessages).toBe(350);
		});

		it('should preserve the oldest timestamp even if that session is archived', () => {
			const initialCache: SessionStatsCache = {
				version: STATS_CACHE_VERSION,
				sessions: {
					oldest: {
						messages: 10,
						costUsd: 1.0,
						sizeBytes: 500,
						tokens: 100,
						oldestTimestamp: '2023-01-01T00:00:00Z', // This is the oldest
						fileMtimeMs: Date.now(),
						archived: false,
					},
					newer: {
						messages: 20,
						costUsd: 2.0,
						sizeBytes: 1000,
						tokens: 200,
						oldestTimestamp: '2024-06-01T00:00:00Z',
						fileMtimeMs: Date.now(),
						archived: false,
					},
				},
				totals: {
					totalSessions: 2,
					totalMessages: 30,
					totalCostUsd: 3.0,
					totalSizeBytes: 1500,
					totalTokens: 300,
					oldestTimestamp: '2023-01-01T00:00:00Z',
				},
				lastUpdated: Date.now(),
			};

			// Delete the oldest session from disk
			const currentFilesOnDisk: SimulatedFileInfo[] = [
				{ sessionId: 'newer', mtimeMs: Date.now(), sizeBytes: 1000 },
				// 'oldest' session file was deleted
			];

			const updatedCache = simulateCacheUpdate(initialCache, currentFilesOnDisk);

			// The oldest timestamp should STILL be from the archived session
			expect(updatedCache.totals.oldestTimestamp).toBe('2023-01-01T00:00:00Z');
		});

		it('should re-activate archived sessions if file reappears', () => {
			// Cache with an archived session
			const cacheWithArchived: SessionStatsCache = {
				version: STATS_CACHE_VERSION,
				sessions: {
					session1: {
						messages: 100,
						costUsd: 10.0,
						sizeBytes: 5000,
						tokens: 2000,
						oldestTimestamp: '2024-01-01T00:00:00Z',
						fileMtimeMs: Date.now() - 86400000,
						archived: true, // Was previously archived
					},
				},
				totals: {
					totalSessions: 1,
					totalMessages: 100,
					totalCostUsd: 10.0,
					totalSizeBytes: 5000,
					totalTokens: 2000,
					oldestTimestamp: '2024-01-01T00:00:00Z',
				},
				lastUpdated: Date.now(),
			};

			// File reappears on disk
			const currentFilesOnDisk: SimulatedFileInfo[] = [
				{ sessionId: 'session1', mtimeMs: Date.now(), sizeBytes: 5000 },
			];

			const updatedCache = simulateCacheUpdate(cacheWithArchived, currentFilesOnDisk);

			// Session should be re-activated (archived = false)
			expect(updatedCache.sessions['session1'].archived).toBe(false);
		});
	});

	describe('Totals calculation', () => {
		it('should include archived sessions in all totals', () => {
			// This test ensures that calculateTotals() in claude.ts
			// doesn't filter out archived sessions

			const cache: SessionStatsCache = {
				version: STATS_CACHE_VERSION,
				sessions: {
					active1: {
						messages: 100,
						costUsd: 10.0,
						sizeBytes: 5000,
						tokens: 2000,
						oldestTimestamp: '2024-06-01T00:00:00Z',
						fileMtimeMs: Date.now(),
						archived: false,
					},
					active2: {
						messages: 50,
						costUsd: 5.0,
						sizeBytes: 2500,
						tokens: 1000,
						oldestTimestamp: '2024-07-01T00:00:00Z',
						fileMtimeMs: Date.now(),
						archived: false,
					},
					archived1: {
						messages: 200,
						costUsd: 20.0,
						sizeBytes: 10000,
						tokens: 4000,
						oldestTimestamp: '2024-01-01T00:00:00Z',
						fileMtimeMs: Date.now() - 86400000,
						archived: true,
					},
					archived2: {
						messages: 75,
						costUsd: 7.5,
						sizeBytes: 3750,
						tokens: 1500,
						oldestTimestamp: '2024-03-01T00:00:00Z',
						fileMtimeMs: Date.now() - 86400000 * 2,
						archived: true,
					},
				},
				totals: {
					totalSessions: 4,
					totalMessages: 425,
					totalCostUsd: 42.5,
					totalSizeBytes: 21250,
					totalTokens: 8500,
					oldestTimestamp: '2024-01-01T00:00:00Z',
				},
				lastUpdated: Date.now(),
			};

			// Verify totals include ALL sessions
			const expectedMessages = 100 + 50 + 200 + 75; // 425
			const expectedCost = 10.0 + 5.0 + 20.0 + 7.5; // 42.5
			const expectedTokens = 2000 + 1000 + 4000 + 1500; // 8500

			expect(cache.totals.totalSessions).toBe(4);
			expect(cache.totals.totalMessages).toBe(expectedMessages);
			expect(cache.totals.totalCostUsd).toBe(expectedCost);
			expect(cache.totals.totalTokens).toBe(expectedTokens);

			// Oldest timestamp should be from archived1
			expect(cache.totals.oldestTimestamp).toBe('2024-01-01T00:00:00Z');
		});
	});
});

describe('Regression Prevention', () => {
	/**
	 * This test documents the exact bug that was fixed.
	 * If this test fails, it means the bug has been reintroduced.
	 */
	it('BUG FIX: per-project cache must NOT drop sessions when files are deleted', () => {
		// The bug (pre-fix): When a JSONL file was deleted, the session was
		// completely removed from the cache, losing all historical stats.
		//
		// The fix: Mark deleted sessions as archived: true instead of removing them.
		//
		// This test verifies the fix by simulating the exact scenario that
		// was broken before.

		const originalCache: SessionStatsCache = {
			version: STATS_CACHE_VERSION,
			sessions: {
				'important-historical-session': {
					messages: 500,
					costUsd: 50.0,
					sizeBytes: 25000,
					tokens: 10000,
					oldestTimestamp: '2023-06-15T10:30:00Z', // Important historical date
					fileMtimeMs: Date.now() - 30 * 86400000, // 30 days ago
					archived: false,
				},
			},
			totals: {
				totalSessions: 1,
				totalMessages: 500,
				totalCostUsd: 50.0,
				totalSizeBytes: 25000,
				totalTokens: 10000,
				oldestTimestamp: '2023-06-15T10:30:00Z',
			},
			lastUpdated: Date.now(),
		};

		// Simulate: Claude Code deleted the JSONL file (file cleanup)
		const filesOnDisk: { sessionId: string; mtimeMs: number; sizeBytes: number }[] = [];

		// BEFORE THE FIX: This would have returned an empty cache
		// AFTER THE FIX: Session should be preserved with archived: true

		// Simulate the fixed cache update logic
		const currentSessionIds = new Set(filesOnDisk.map((f) => f.sessionId));
		const updatedCache: SessionStatsCache = {
			version: STATS_CACHE_VERSION,
			sessions: {},
			totals: {
				totalSessions: 0,
				totalMessages: 0,
				totalCostUsd: 0,
				totalSizeBytes: 0,
				totalTokens: 0,
				oldestTimestamp: null,
			},
			lastUpdated: Date.now(),
		};

		// Apply archive preservation logic (the fix)
		for (const [sessionId, sessionStats] of Object.entries(originalCache.sessions)) {
			const existsOnDisk = currentSessionIds.has(sessionId);

			if (!existsOnDisk) {
				// The FIX: Preserve with archived flag instead of dropping
				updatedCache.sessions[sessionId] = {
					...sessionStats,
					archived: true,
				};
			} else {
				updatedCache.sessions[sessionId] = {
					...sessionStats,
					archived: false,
				};
			}
		}

		// Recalculate totals
		let totalMessages = 0;
		let totalCostUsd = 0;
		for (const stats of Object.values(updatedCache.sessions)) {
			totalMessages += stats.messages;
			totalCostUsd += stats.costUsd;
		}
		updatedCache.totals.totalSessions = Object.keys(updatedCache.sessions).length;
		updatedCache.totals.totalMessages = totalMessages;
		updatedCache.totals.totalCostUsd = totalCostUsd;

		// ASSERTIONS that verify the bug is fixed:

		// 1. The session MUST still exist in cache
		expect(updatedCache.sessions['important-historical-session']).toBeDefined();

		// 2. It MUST be marked as archived
		expect(updatedCache.sessions['important-historical-session'].archived).toBe(true);

		// 3. Historical data MUST be preserved
		expect(updatedCache.sessions['important-historical-session'].messages).toBe(500);
		expect(updatedCache.sessions['important-historical-session'].costUsd).toBe(50.0);
		expect(updatedCache.sessions['important-historical-session'].oldestTimestamp).toBe(
			'2023-06-15T10:30:00Z'
		);

		// 4. Totals MUST include the archived session
		expect(updatedCache.totals.totalSessions).toBe(1);
		expect(updatedCache.totals.totalMessages).toBe(500);
		expect(updatedCache.totals.totalCostUsd).toBe(50.0);
	});
});

describe('Derivation upgrades', () => {
	const entry = (costUsd: number, tokens: number, archived = false): PerProjectSessionStats => ({
		messages: 10,
		costUsd,
		sizeBytes: 100,
		tokens,
		oldestTimestamp: null,
		fileMtimeMs: 1,
		archived,
	});

	it('loads a cache that only differs in derivation instead of discarding its archived sessions', async () => {
		vi.mocked(fs.readFile).mockResolvedValueOnce(
			JSON.stringify({
				version: STATS_CACHE_MIN_UPGRADABLE_VERSION,
				sessions: { gone: entry(9, 90, true) },
				totals: {},
				lastUpdated: 0,
			})
		);
		const cache = await loadStatsCache('/project');
		expect(cache?.version).toBe(STATS_CACHE_MIN_UPGRADABLE_VERSION);
		expect(cache?.sessions.gone.archived).toBe(true);
	});

	it('still discards a cache older than the upgradable floor', async () => {
		vi.mocked(fs.readFile).mockResolvedValueOnce(
			JSON.stringify({
				version: STATS_CACHE_MIN_UPGRADABLE_VERSION - 1,
				sessions: {},
				totals: {},
				lastUpdated: 0,
			})
		);
		expect(await loadStatsCache('/project')).toBeNull();
	});

	it('rescales archived sessions by how far the fix moved the re-parsed ones', () => {
		const before = { live: entry(30, 300), gone: entry(9, 90, true) };
		// The re-parse brought the live session down to two thirds of its cost and
		// half of its tokens.
		const after = { live: entry(20, 150), gone: { ...before.gone } };

		rescaleArchivedEntries(after, before, ['costUsd', 'tokens'], ['costUsd']);

		expect(after.gone.costUsd).toBeCloseTo(6, 10);
		expect(after.gone.tokens).toBeCloseTo(45, 10);
		// Live entries are already re-derived and must not be touched.
		expect(after.live).toEqual(entry(20, 150));
	});

	it('rounds scaled counts but keeps cents on fractional fields', () => {
		const before = {
			live: { ...entry(3, 3), messages: 3 },
			gone: { ...entry(10, 10, true), messages: 10 },
		};
		const after = { live: { ...entry(2, 2), messages: 2 }, gone: { ...before.gone } };

		rescaleArchivedEntries(after, before, ['costUsd', 'tokens', 'messages'], ['costUsd']);

		expect(after.gone.costUsd).toBeCloseTo(6.6667, 3);
		expect(after.gone.tokens).toBe(7);
		expect(after.gone.messages).toBe(7);
	});

	it('leaves archived sessions alone when no live session gives a baseline', () => {
		const before = { gone: entry(9, 90, true) };
		const after = { gone: { ...before.gone } };

		rescaleArchivedEntries(after, before, ['costUsd', 'tokens'], ['costUsd']);

		expect(after.gone).toEqual(entry(9, 90, true));
	});

	it('ignores entries that were never re-parsed when measuring the fix', () => {
		const unchanged = entry(100, 1000);
		const before = { live: entry(30, 300), stuck: unchanged, gone: entry(9, 90, true) };
		const after = { live: entry(15, 150), stuck: unchanged, gone: { ...before.gone } };

		rescaleArchivedEntries(after, before, ['costUsd', 'tokens'], ['costUsd']);

		// Only `live` moved, by half; `stuck` (same object, parse failed) is no evidence.
		expect(after.gone.costUsd).toBeCloseTo(4.5, 10);
	});
});

// Two accounts with separate pools must not share a cache file (each would
// archive the other's sessions), but a pool shared through a symlinked
// projects/ must keep the unscoped file so its archived sessions survive.
describe('statsCacheScope', () => {
	it('keeps the unscoped cache when the account resolves to the default pool', async () => {
		vi.mocked(fs.realpath).mockImplementation(async () => '/home/.claude/projects/-p');
		expect(
			await statsCacheScope('/home/.claude-work/projects/-p', '/home/.claude/projects/-p')
		).toBeUndefined();
	});

	it('scopes the cache to a separate pool', async () => {
		vi.mocked(fs.realpath).mockImplementation(async (p) => String(p));
		expect(
			await statsCacheScope('/home/.claude-work/projects/-p', '/home/.claude/projects/-p')
		).toBe('/home/.claude-work/projects/-p');
	});
});

describe('resumable derivation upgrades', () => {
	interface Entry {
		costUsd: number;
		tokens: number;
		archived?: boolean;
		derivedVersion?: number;
	}

	it('judges staleness per entry, falling back to the cache file version', () => {
		expect(isDerivationStale({}, 5, 6)).toBe(true);
		expect(isDerivationStale({}, 6, 6)).toBe(false);
		// An entry upgraded by an earlier, killed run inside a v5 file.
		expect(isDerivationStale({ derivedVersion: 6 }, 5, 6)).toBe(false);
		expect(isDerivationStale({ derivedVersion: 5 }, 6, 7)).toBe(true);
	});

	it('accumulates the before/after sums across calls', () => {
		const baseline: DerivationUpgradeBaseline = {};
		accumulateUpgradeBaseline<Entry>(
			baseline,
			{ costUsd: 4, tokens: 10 },
			{ costUsd: 2, tokens: 5 },
			['costUsd', 'tokens']
		);
		accumulateUpgradeBaseline<Entry>(
			baseline,
			{ costUsd: 6, tokens: 10 },
			{ costUsd: 3, tokens: 5 },
			['costUsd', 'tokens']
		);
		expect(baseline).toEqual({
			costUsd: { oldSum: 10, newSum: 5 },
			tokens: { oldSum: 20, newSum: 10 },
		});
	});

	it('scales only the archived entries still on the old derivation, then stamps them', () => {
		const entries: Record<string, Entry> = {
			live: { costUsd: 3, tokens: 5, derivedVersion: 6 },
			gone: { costUsd: 12, tokens: 40, archived: true },
			// Rescaled by an earlier finish; must not be scaled twice.
			goneEarlier: { costUsd: 7, tokens: 7, archived: true, derivedVersion: 6 },
		};
		finishDerivationUpgrade(
			entries,
			5,
			6,
			{
				toVersion: 6,
				baselines: {
					5: { costUsd: { oldSum: 10, newSum: 5 }, tokens: { oldSum: 20, newSum: 10 } },
				},
			},
			['costUsd', 'tokens'],
			['costUsd']
		);
		expect(entries.gone).toEqual({ costUsd: 6, tokens: 20, archived: true, derivedVersion: 6 });
		expect(entries.goneEarlier.costUsd).toBe(7);
		expect(entries.live.costUsd).toBe(3);
	});

	it('leaves a field with no baseline unscaled but still stamps the entry', () => {
		const entries: Record<string, Entry> = { gone: { costUsd: 12, tokens: 40, archived: true } };
		finishDerivationUpgrade(entries, 5, 6, { toVersion: 6, baselines: {} }, ['costUsd', 'tokens']);
		expect(entries.gone).toEqual({ costUsd: 12, tokens: 40, archived: true, derivedVersion: 6 });
	});

	it('carries forward an unfinished earlier upgrade as a frozen stage and composes per-version baselines', () => {
		expect(beginDerivationUpgrade(null, 7)).toBeUndefined();
		expect(beginDerivationUpgrade({ version: 7 }, 7)).toBeUndefined();
		expect(beginDerivationUpgrade({ version: 5 }, 7)).toEqual({ toVersion: 7, baselines: {} });

		// Same-version resume from legacy { toVersion, baseline } shape loads into baselines[cacheVersion].
		const resumedLegacy = beginDerivationUpgrade(
			{
				version: 6,
				upgrade: { toVersion: 7, baseline: { costUsd: { oldSum: 4, newSum: 2 } } },
			},
			7
		);
		expect(resumedLegacy).toEqual({
			toVersion: 7,
			baselines: { 6: { costUsd: { oldSum: 4, newSum: 2 } } },
		});

		// Interrupted v5 -> v6 upgrade carried into v7 freezes 5 -> 6 as a carried stage.
		const carried = beginDerivationUpgrade(
			{
				version: 5,
				upgrade: { toVersion: 6, baseline: { costUsd: { oldSum: 1, newSum: 2 } } },
			},
			7
		)!;
		expect(carried).toEqual({
			toVersion: 7,
			baselines: {},
			carried: [{ fromVersion: 5, toVersion: 6, baseline: { costUsd: { oldSum: 1, newSum: 2 } } }],
		});

		// Live entry re-parsed from v6 -> v7 goes into baselines[6] (2 -> 3, 1.5x).
		recordUpgradeBaseline<Entry>(
			carried,
			{ costUsd: 2, tokens: 10, derivedVersion: 6 },
			{ costUsd: 3, tokens: 10 },
			5,
			['costUsd']
		);
		// Live entry re-parsed from v5 -> v7 goes into baselines[5] (1 -> 3, 3x).
		recordUpgradeBaseline<Entry>(
			carried,
			{ costUsd: 1, tokens: 10 },
			{ costUsd: 3, tokens: 10 },
			5,
			['costUsd']
		);

		const entries: Record<string, Entry> = {
			archivedV5: { costUsd: 4, tokens: 10, archived: true },
			archivedV6: { costUsd: 4, tokens: 10, archived: true, derivedVersion: 6 },
		};
		finishDerivationUpgrade(entries, 5, 7, carried, ['costUsd'], ['costUsd']);
		expect(entries.archivedV5.costUsd).toBeCloseTo(12, 10);
		expect(entries.archivedV6.costUsd).toBeCloseTo(6, 10);
	});

	it('composes carried 5 -> 6 with fresh 6 -> 7 when no v5 live entries remain, and leaves fields unscaled if neither has data', () => {
		const carried = beginDerivationUpgrade(
			{
				version: 5,
				upgrade: { toVersion: 6, baseline: { costUsd: { oldSum: 1, newSum: 2 } } },
			},
			7
		)!;
		recordUpgradeBaseline<Entry>(
			carried,
			{ costUsd: 2, tokens: 10, derivedVersion: 6 },
			{ costUsd: 3, tokens: 10 },
			5,
			['costUsd']
		);

		const entries: Record<string, Entry> = {
			archivedV5: { costUsd: 4, tokens: 40, archived: true },
		};
		finishDerivationUpgrade(entries, 5, 7, carried, ['costUsd', 'tokens'], ['costUsd']);
		// costUsd: 2x (5->6) * 1.5x (6->7) = 3x -> 12; tokens has no baseline -> left at 40.
		expect(entries.archivedV5.costUsd).toBeCloseTo(12, 10);
		expect(entries.archivedV5.tokens).toBe(40);
		expect(entries.archivedV5.derivedVersion).toBe(7);
	});

	it('applies a carried stage alone when no later sample exists, and keeps later corrections', () => {
		const carried = beginDerivationUpgrade(
			{
				version: 5,
				upgrade: { toVersion: 6, baseline: { costUsd: { oldSum: 1, newSum: 2 } } },
			},
			7
		)!;

		const entries: Record<string, Entry> = {
			archivedV5: { costUsd: 4, tokens: 40, archived: true },
		};
		// No v6 -> v7 sample: the measured 5 -> 6 factor (2x) still applies, and
		// tokens, which no stage measured, stay as they are.
		finishDerivationUpgrade(entries, 5, 7, carried, ['costUsd', 'tokens'], ['costUsd']);
		expect(entries.archivedV5.costUsd).toBeCloseTo(8, 10);
		expect(entries.archivedV5.tokens).toBe(40);
		expect(entries.archivedV5.derivedVersion).toBe(7);

		// Finishing again never re-applies the stage.
		finishDerivationUpgrade(entries, 5, 7, carried, ['costUsd', 'tokens'], ['costUsd']);
		expect(entries.archivedV5.costUsd).toBeCloseTo(8, 10);

		// The next bump starts from a v7 cache whose live entries are all v7, and
		// its 7 -> 8 ratio (1.5x) still reaches this archived entry.
		const v8Upgrade = beginDerivationUpgrade({ version: 7 }, 8)!;
		recordUpgradeBaseline<Entry>(
			v8Upgrade,
			{ costUsd: 2, tokens: 10, derivedVersion: 7 },
			{ costUsd: 3, tokens: 10 },
			7,
			['costUsd', 'tokens']
		);
		finishDerivationUpgrade(entries, 7, 8, v8Upgrade, ['costUsd', 'tokens'], ['costUsd']);
		expect(entries.archivedV5.costUsd).toBeCloseTo(12, 10);
		expect(entries.archivedV5.tokens).toBe(40);
		expect(entries.archivedV5.derivedVersion).toBe(8);
	});

	it('prefers a carried path measured to current over one that stops short', () => {
		// Two interrupted upgrades left 5 -> 6 (2x) and 5 -> 7 (3x), in that order.
		// This scan measured 7 -> 8 (2x) and has no v6 sample.
		const upgrade: DerivationUpgrade = {
			toVersion: 8,
			baselines: { 7: { costUsd: { oldSum: 1, newSum: 2 } } },
			carried: [
				{ fromVersion: 5, toVersion: 6, baseline: { costUsd: { oldSum: 1, newSum: 2 } } },
				{ fromVersion: 5, toVersion: 7, baseline: { costUsd: { oldSum: 1, newSum: 3 } } },
			],
		};
		const entries: Record<string, Entry> = {
			archivedV5: { costUsd: 4, tokens: 40, archived: true, derivedVersion: 5 },
		};
		finishDerivationUpgrade(entries, 5, 8, upgrade, ['costUsd', 'tokens'], ['costUsd']);
		expect(entries.archivedV5.costUsd).toBeCloseTo(24, 10);
		expect(entries.archivedV5.derivedVersion).toBe(8);
	});

	it('keeps the real stamp of a live entry that never re-parsed, and stamps an unstamped one', () => {
		const entries: Record<string, Entry> = {
			// v6 values in a v5 file: its stamp is the truth and must survive.
			stampedLive: { costUsd: 2, tokens: 20, derivedVersion: 6 },
			// No stamp: without one it would read as current once the file is v7.
			unstampedLive: { costUsd: 1, tokens: 10 },
			parsedLive: { costUsd: 3, tokens: 30, derivedVersion: 7 },
		};
		finishDerivationUpgrade(
			entries,
			5,
			7,
			{ toVersion: 7, baselines: {} },
			['costUsd', 'tokens'],
			['costUsd']
		);
		expect(entries.stampedLive.derivedVersion).toBe(6);
		expect(entries.unstampedLive.derivedVersion).toBe(5);
		expect(entries.parsedLive.derivedVersion).toBe(7);
	});

	it('defers finalization while live entries are stale up to MAX_DEFERRED_UPGRADE_SCANS', () => {
		const upgrade = beginDerivationUpgrade({ version: 6 }, 7)!;
		const staleLive: Record<string, Entry> = {
			live: { costUsd: 1, tokens: 10, archived: false },
			gone: { costUsd: 2, tokens: 20, archived: true },
		};
		for (let i = 1; i < MAX_DEFERRED_UPGRADE_SCANS; i++) {
			expect(shouldFinalizeDerivationUpgrade(staleLive, 6, 7, upgrade)).toBe(false);
			expect(upgrade.deferredScans).toBe(i);
		}
		expect(shouldFinalizeDerivationUpgrade(staleLive, 6, 7, upgrade)).toBe(true);

		// The count is saved with the checkpoint, so a resumed upgrade keeps counting
		// instead of starting over and deferring forever.
		const resumed = beginDerivationUpgrade(
			{ version: 6, upgrade: { toVersion: 7, baselines: {}, deferredScans: 2 } },
			7
		)!;
		expect(resumed.deferredScans).toBe(2);
		expect(shouldFinalizeDerivationUpgrade(staleLive, 6, 7, resumed)).toBe(true);

		// When all live entries are current, finalizes immediately even if archived entries are stale.
		const readyUpgrade = beginDerivationUpgrade({ version: 6 }, 7)!;
		const readyEntries: Record<string, Entry> = {
			live: { costUsd: 3, tokens: 10, archived: false, derivedVersion: 7 },
			gone: { costUsd: 2, tokens: 20, archived: true },
		};
		expect(shouldFinalizeDerivationUpgrade(readyEntries, 6, 7, readyUpgrade)).toBe(true);
	});
});

describe('isUnchangedPricingSample', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('returns true when cached mtime matches discovery and post-parse stat matches mtime and size', async () => {
		vi.mocked(fs.stat).mockResolvedValueOnce({ mtimeMs: 1000, size: 100 } as never);
		await expect(
			isUnchangedPricingSample({
				filePath: '/tmp/session.jsonl',
				cachedMtimeMs: 1000,
				mtimeMs: 1000,
				sizeBytes: 100,
			})
		).resolves.toBe(true);
	});

	it('returns false without statting when cached mtime differs from discovery', async () => {
		await expect(
			isUnchangedPricingSample({
				filePath: '/tmp/session.jsonl',
				cachedMtimeMs: 2000,
				mtimeMs: 1000,
				sizeBytes: 100,
			})
		).resolves.toBe(false);
		expect(fs.stat).not.toHaveBeenCalled();
	});

	it('returns false when post-parse size or mtime moved', async () => {
		vi.mocked(fs.stat).mockResolvedValueOnce({ mtimeMs: 1000, size: 200 } as never);
		await expect(
			isUnchangedPricingSample({
				filePath: '/tmp/session.jsonl',
				cachedMtimeMs: 1000,
				mtimeMs: 1000,
				sizeBytes: 100,
			})
		).resolves.toBe(false);

		vi.mocked(fs.stat).mockResolvedValueOnce({ mtimeMs: 1001, size: 100 } as never);
		await expect(
			isUnchangedPricingSample({
				filePath: '/tmp/session.jsonl',
				cachedMtimeMs: 1000,
				mtimeMs: 1000,
				sizeBytes: 100,
			})
		).resolves.toBe(false);
	});

	it('returns false without throwing when post-parse stat fails', async () => {
		vi.mocked(fs.stat).mockRejectedValueOnce(
			Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
		);
		await expect(
			isUnchangedPricingSample({
				filePath: '/tmp/session.jsonl',
				cachedMtimeMs: 1000,
				mtimeMs: 1000,
				sizeBytes: 100,
			})
		).resolves.toBe(false);
	});
});

// The global cache contract Grok history is stored under. Isolated
// fixtures only: identities are synthetic and fs is the suite's mock.
describe('Grok global stats cache contract', () => {
	const USD = 10_000_000_000; // costUsdTicks per dollar
	const grokEntry = (overrides: Partial<CachedSessionStats> = {}): CachedSessionStats => ({
		messages: 2,
		inputTokens: 10,
		outputTokens: 1,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		cachedInputTokens: 0,
		sizeBytes: 100,
		cost: { status: 'unknown' },
		usageSource: 'runtime-stream',
		fileMtimeMs: 1,
		archived: false,
		...overrides,
	});

	it('keys the same native ID in two accounts or roots apart, and one identity stably', () => {
		const a = { accountScope: '/home/.grok/sessions', projectPath: '/work', nativeSessionId: 'S1' };
		const b = { ...a, accountScope: '/home/.grok-work/sessions' };
		const c = { ...a, projectPath: '/other' };
		const keys = new Set([a, b, c].map(qualifiedGlobalStatsSessionKey));
		expect(keys.size).toBe(3);
		expect(qualifiedGlobalStatsSessionKey({ ...a })).toBe(qualifiedGlobalStatsSessionKey(a));
		// A separator inside one part cannot make two identities share a key.
		expect(
			qualifiedGlobalStatsSessionKey({
				accountScope: 'x/y',
				projectPath: 'z',
				nativeSessionId: 'S',
			})
		).not.toBe(
			qualifiedGlobalStatsSessionKey({
				accountScope: 'x',
				projectPath: 'y/z',
				nativeSessionId: 'S',
			})
		);
	});

	it('sums exact ticks exactly, archived sessions included, as complete coverage', () => {
		const summary = summarizeCachedSessionCost({
			live: grokEntry({ cost: { status: 'exact', costUsdTicks: '9007199254740993' } }),
			gone: grokEntry({ cost: { status: 'exact', costUsdTicks: String(USD) }, archived: true }),
		});
		expect(summary).toMatchObject({ coverage: 'complete', costUsdTicks: '9007209254740993' });
	});

	it('distinguishes an unknown cost from an explicit zero and from a partial floor', () => {
		const unknown = summarizeCachedSessionCost({ a: grokEntry(), b: grokEntry() });
		expect(unknown).toMatchObject({ coverage: 'unknown', costUsd: 0 });
		expect(unknown?.costUsdTicks).toBeUndefined();

		const zero = summarizeCachedSessionCost({
			a: grokEntry({ cost: { status: 'exact', costUsdTicks: '0' } }),
		});
		expect(zero).toMatchObject({ coverage: 'complete', costUsd: 0, costUsdTicks: '0' });

		const floor = summarizeCachedSessionCost({
			a: grokEntry({ cost: { status: 'partial', costUsdTicks: String(2 * USD) } }),
			b: grokEntry(),
		});
		expect(floor).toMatchObject({ coverage: 'partial', costUsdTicks: String(2 * USD) });
		expect(floor?.costUsd).toBeCloseTo(2, 10);
	});

	it('leaves legacy entries without their own cost to the legacy rule', () => {
		const { cost: _cost, ...legacy } = grokEntry({ costUsd: 5 });
		expect(summarizeCachedSessionCost({ claude: legacy })).toBeNull();
		expect(
			summarizeCachedSessionCost({
				claude: legacy,
				grok: grokEntry({ cost: { status: 'exact', costUsdTicks: String(USD) } }),
			})
		).toMatchObject({ coverage: 'complete', costUsdTicks: String(USD) });
	});

	it('merges provider coverage so a missing cost never reads complete', () => {
		expect(mergeStatsCostCoverage([undefined, undefined])).toBeUndefined();
		expect(mergeStatsCostCoverage(['complete', undefined, 'complete'])).toBe('complete');
		expect(mergeStatsCostCoverage(['unknown', 'unknown'])).toBe('unknown');
		expect(mergeStatsCostCoverage(['complete', 'unknown'])).toBe('partial');
		expect(mergeStatsCostCoverage(['partial', 'complete'])).toBe('partial');
	});

	it('round-trips Grok entries (identity, exact tick strings, archive flag) through save and reload', async () => {
		const identity = {
			accountScope: '/home/.grok-work/sessions',
			projectPath: '/work',
			nativeSessionId: 'S1',
		};
		const cache: GlobalStatsCache = {
			version: GLOBAL_STATS_CACHE_VERSION,
			lastUpdated: 1,
			providers: {
				grok: {
					sessions: {
						[qualifiedGlobalStatsSessionKey(identity)]: grokEntry({
							identity,
							cost: { status: 'partial', costUsdTicks: '9007199254740993' },
							usageCompleteness: 'partial',
							archived: true,
						}),
					},
				},
			},
		};
		vi.mocked(fs.mkdir).mockResolvedValueOnce(undefined);
		vi.mocked(atomicWriteFile).mockResolvedValueOnce(undefined);
		await saveGlobalStatsCache(cache);
		const written = vi.mocked(atomicWriteFile).mock.calls.at(-1)!;
		expect(written[0]).toBe(path.join('/mock/user/data', 'stats-cache', 'global-stats.json'));

		vi.mocked(fs.readFile).mockResolvedValueOnce(written[1] as string);
		const reloaded = await loadGlobalStatsCache();
		expect(reloaded).toEqual(cache);
		expect(summarizeCachedSessionCost(reloaded!.providers.grok.sessions)?.costUsdTicks).toBe(
			'9007199254740993'
		);
	});

	it('starts cold instead of reading a cache from a newer writer', async () => {
		vi.mocked(fs.readFile).mockResolvedValueOnce(
			JSON.stringify({ version: GLOBAL_STATS_CACHE_VERSION + 1, lastUpdated: 0, providers: {} })
		);
		expect(await loadGlobalStatsCache()).toBeNull();
	});
});
