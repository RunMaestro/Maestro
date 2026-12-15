import { describe, it, expect, beforeEach } from 'vitest';
import type { LogEntry } from '../../../../renderer/types';
import {
	resolveTranscriptDerivation,
	TRANSCRIPT_DERIVATION_LRU_MAX,
	__resetTranscriptDerivationCacheForTests,
	__getTranscriptDerivationCacheStatsForTests,
} from '../../../../renderer/components/TerminalOutput/TerminalOutput';

function makeLog(
	id: string,
	source: LogEntry['source'],
	text: string,
	timestamp: number,
	metadata?: LogEntry['metadata']
): LogEntry {
	return {
		id,
		timestamp,
		source,
		text,
		...(metadata ? { metadata } : {}),
	};
}

describe('TerminalOutput transcript derivation LRU cache', () => {
	beforeEach(() => {
		__resetTranscriptDerivationCacheForTests();
	});

	it('returns strictly identical derived references on cache hit across remounts', () => {
		const logs: LogEntry[] = [
			makeLog('u1', 'user', 'Hello', 1000),
			makeLog('a1', 'stdout', 'Part 1 ', 1500),
			makeLog('a2', 'stdout', 'Part 2', 2000),
			makeLog('t1', 'tool', 'Read file', 2200, {
				toolState: { status: 'completed' },
			}),
		];

		const first = resolveTranscriptDerivation('sess-1:tab-1', logs, true);
		expect(__getTranscriptDerivationCacheStatsForTests()).toEqual({
			entries: 1,
			hits: 0,
			misses: 1,
		});
		expect(first.collapsedAll).toHaveLength(3);
		expect(first.collapsedAll[1].text).toBe('Part 1 Part 2');
		expect(first.filteredLogs).toHaveLength(3);

		// Simulate TerminalOutput unmounting and remounting on agent/tab switch.
		const second = resolveTranscriptDerivation('sess-1:tab-1', logs, true);
		expect(second).toBe(first);
		expect(second.collapsedAll).toBe(first.collapsedAll);
		expect(second.responseDurationByLogId).toBe(first.responseDurationByLogId);
		expect(second.filteredLogs).toBe(first.filteredLogs);
		expect(second.childrenByParentId).toBe(first.childrenByParentId);
		expect(__getTranscriptDerivationCacheStatsForTests()).toEqual({
			entries: 1,
			hits: 1,
			misses: 1,
		});

		// Shallow-cloned array with identical entries also hits cleanly.
		const third = resolveTranscriptDerivation('sess-1:tab-1', [...logs], true);
		expect(third).toBe(first);
		expect(__getTranscriptDerivationCacheStatsForTests().hits).toBe(2);
	});

	it('invalidates cleanly on streaming append, tail text growth, tool status update, mid-list edit, and delete', () => {
		const baseLogs: LogEntry[] = [
			makeLog('u1', 'user', 'Prompt', 1000),
			makeLog('a1', 'stdout', 'Hello', 1200),
			makeLog('t1', 'tool', 'Run', 1500, { toolState: { status: 'running' } }),
		];

		const r1 = resolveTranscriptDerivation('sess-1:tab-1', baseLogs, true);
		expect(r1.filteredLogs).toHaveLength(3);

		// 1. Tail append (streaming chunk)
		const appended = [...baseLogs, makeLog('a2', 'stdout', 'Done', 2000)];
		const r2 = resolveTranscriptDerivation('sess-1:tab-1', appended, true);
		expect(r2).not.toBe(r1);
		expect(r2.filteredLogs).toHaveLength(4);
		expect(r2.filteredLogs[3].text).toBe('Done');

		// 2. Tail text replacement (same length, updated last entry)
		const tailEdited = [...baseLogs, makeLog('a2', 'stdout', 'Done with more text', 2100)];
		const r3 = resolveTranscriptDerivation('sess-1:tab-1', tailEdited, true);
		expect(r3).not.toBe(r2);
		expect(r3.filteredLogs[3].text).toBe('Done with more text');

		// 3. In-place mutation of last entry on same array reference
		tailEdited[3].text = 'Mutated in place!';
		const r4 = resolveTranscriptDerivation('sess-1:tab-1', tailEdited, true);
		expect(r4).not.toBe(r3);
		expect(r4.filteredLogs[3].text).toBe('Mutated in place!');

		// 4. Mid-list edit (same length, same first/last, changed middle entry)
		const midEdited = [
			tailEdited[0],
			makeLog('a1', 'stdout', 'Edited middle reply', 1200),
			tailEdited[2],
			tailEdited[3],
		];
		const r5 = resolveTranscriptDerivation('sess-1:tab-1', midEdited, true);
		expect(r5).not.toBe(r4);
		expect(r5.filteredLogs[1].text).toBe('Edited middle reply');

		// 5. Tool status mutation in place on last AND middle entries
		const toolLogs = [
			makeLog('u1', 'user', 'Run', 1000),
			makeLog('t1', 'tool', 'Bash', 1100, { toolState: { status: 'running' } }),
			makeLog('a2', 'stdout', 'Done', 1200),
		];
		const t1 = resolveTranscriptDerivation('sess-2:tab-1', toolLogs, true);
		toolLogs[1].metadata!.toolState!.status = 'completed';
		const t2 = resolveTranscriptDerivation('sess-2:tab-1', toolLogs, true);
		expect(t2).not.toBe(t1);

		// 6. Delete entry
		const deleted = midEdited.slice(0, 2);
		const r6 = resolveTranscriptDerivation('sess-1:tab-1', deleted, true);
		expect(r6.filteredLogs).toHaveLength(2);

		// 7. Clear transcript removes cache entry
		const cleared = resolveTranscriptDerivation('sess-1:tab-1', [], true);
		expect(cleared.filteredLogs).toHaveLength(0);
		expect(__getTranscriptDerivationCacheStatsForTests().entries).toBe(1); // only sess-2:tab-1 remains
	});

	it('recomputes tool filtering when toolsVisible toggles while reusing collapsedAll and durations', () => {
		const logs: LogEntry[] = [
			makeLog('u1', 'user', 'Prompt', 1000),
			makeLog('t1', 'tool', 'Read', 1200),
			makeLog('a1', 'stdout', 'Answer', 1800),
		];

		const withTools = resolveTranscriptDerivation('sess-1:tab-1', logs, true);
		expect(withTools.filteredLogs).toHaveLength(3);

		const withoutTools = resolveTranscriptDerivation('sess-1:tab-1', logs, false);
		expect(withoutTools.filteredLogs).toHaveLength(2);
		expect(withoutTools.filteredLogs.some((l) => l.source === 'tool')).toBe(false);
		// Upstream collapse + turn durations are preserved without recomputation.
		expect(withoutTools.collapsedAll).toBe(withTools.collapsedAll);
		expect(withoutTools.responseDurationByLogId).toBe(withTools.responseDurationByLogId);
	});

	it('bounds cache size to TRANSCRIPT_DERIVATION_LRU_MAX and evicts least-recently-used entries', () => {
		const datasets = Array.from({ length: TRANSCRIPT_DERIVATION_LRU_MAX + 5 }, (_, i) => ({
			key: `sess-${i}:tab-1`,
			logs: [makeLog(`u-${i}`, 'user', `Hello ${i}`, 1000 + i)],
		}));

		// Fill up to capacity.
		for (let i = 0; i < TRANSCRIPT_DERIVATION_LRU_MAX; i++) {
			resolveTranscriptDerivation(datasets[i].key, datasets[i].logs, true);
		}
		expect(__getTranscriptDerivationCacheStatsForTests().entries).toBe(
			TRANSCRIPT_DERIVATION_LRU_MAX
		);

		// Touch key 0 so it becomes MRU (key 1 becomes oldest LRU).
		resolveTranscriptDerivation(datasets[0].key, datasets[0].logs, true);
		expect(__getTranscriptDerivationCacheStatsForTests().hits).toBe(1);

		// Insert 5 more distinct conversations -> evicts keys 1..5, keeps key 0!
		for (let i = TRANSCRIPT_DERIVATION_LRU_MAX; i < datasets.length; i++) {
			resolveTranscriptDerivation(datasets[i].key, datasets[i].logs, true);
		}
		expect(__getTranscriptDerivationCacheStatsForTests().entries).toBe(
			TRANSCRIPT_DERIVATION_LRU_MAX
		);

		const hitsBeforeKey0 = __getTranscriptDerivationCacheStatsForTests().hits;
		resolveTranscriptDerivation(datasets[0].key, datasets[0].logs, true);
		expect(__getTranscriptDerivationCacheStatsForTests().hits).toBe(hitsBeforeKey0 + 1);

		// Key 1 was evicted, so accessing it is a miss.
		const missesBeforeKey1 = __getTranscriptDerivationCacheStatsForTests().misses;
		resolveTranscriptDerivation(datasets[1].key, datasets[1].logs, true);
		expect(__getTranscriptDerivationCacheStatsForTests().misses).toBe(missesBeforeKey1 + 1);
	});

	it('skips cross-tab module LRU for oversized or deeply nested large tool payloads while preserving active mounted cache', () => {
		const activeRef: { current: null } = { current: null };
		const bigNestedLogs: LogEntry[] = [
			makeLog('u1', 'user', 'Apply patch', 1000),
			makeLog('t1', 'tool', 'Edit', 1100, {
				toolState: {
					status: 'completed',
					input: {
						changes: [{ newText: 'x'.repeat(400 * 1024) }],
					},
				},
			}),
		];

		const first = resolveTranscriptDerivation('sess-big:tab-1', bigNestedLogs, true, activeRef);
		// Deeply nested ~800 KB UTF-16 payload is excluded from the cross-tab module LRU
		expect(__getTranscriptDerivationCacheStatsForTests().entries).toBe(0);
		// Active mounted view retains its cache ref until unmount
		expect(activeRef.current).not.toBeNull();

		// Re-evaluating the active mounted view hits activeRef cleanly without recomputing
		const second = resolveTranscriptDerivation('sess-big:tab-1', bigNestedLogs, true, activeRef);
		expect(second).toBe(first);
		expect(__getTranscriptDerivationCacheStatsForTests().entries).toBe(0);
		expect(__getTranscriptDerivationCacheStatsForTests().hits).toBe(1);

		// Streaming append reuses the active mounted incremental caches (same cache objects)
		const prevCollapseCache = (activeRef.current as unknown as { collapseCache: unknown })
			.collapseCache;
		const streamed = [...bigNestedLogs, makeLog('a2', 'stdout', 'Patched', 1200)];
		const third = resolveTranscriptDerivation('sess-big:tab-1', streamed, true, activeRef);
		expect(third.filteredLogs).toHaveLength(3);
		expect((activeRef.current as unknown as { collapseCache: unknown }).collapseCache).toBe(
			prevCollapseCache
		);
		expect(__getTranscriptDerivationCacheStatsForTests().entries).toBe(0);
	});

	it('charges array slot storage so large null-filled tool payloads are excluded from cross-tab LRU', () => {
		const activeRef: { current: null } = { current: null };
		const largeNullArrayLogs: LogEntry[] = [
			makeLog('u1', 'user', 'Inspect items', 1000),
			makeLog('t1', 'tool', 'Query', 1100, {
				toolState: {
					status: 'completed',
					input: {
						items: Array(200_000).fill(null),
					},
				},
			}),
		];

		const first = resolveTranscriptDerivation(
			'sess-null-arr:tab-1',
			largeNullArrayLogs,
			true,
			activeRef
		);
		expect(__getTranscriptDerivationCacheStatsForTests().entries).toBe(0);
		expect(activeRef.current).not.toBeNull();

		const second = resolveTranscriptDerivation(
			'sess-null-arr:tab-1',
			largeNullArrayLogs,
			true,
			activeRef
		);
		expect(second).toBe(first);
		expect(__getTranscriptDerivationCacheStatsForTests().entries).toBe(0);
	});
});
