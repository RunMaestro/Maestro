import { describe, expect, it } from 'vitest';
import {
	collapseAiResponseLogs,
	createCollapseAiLogsCache,
} from '../../../../renderer/components/TerminalOutput/utils/collapseAiResponseLogs';
import {
	computeTurnDurations,
	createTurnDurationsCache,
} from '../../../../renderer/components/TerminalOutput/utils/turnDurations';
import {
	groupSubagentToolLogs,
	createSubagentToolLogsCache,
} from '../../../../renderer/components/TerminalOutput/utils/groupSubagentToolLogs';
import { isSelfContainedCard } from '../../../../renderer/utils/logEntries';
import type { LogEntry } from '../../../../renderer/types';

const entry = (
	id: string,
	source: LogEntry['source'],
	text: string,
	extra: Partial<LogEntry> = {}
): LogEntry => ({
	id,
	timestamp: 0,
	source,
	text,
	...extra,
});

/** Uncached reference implementation for differential verification. */
function referenceCollapse(logs: LogEntry[]): LogEntry[] {
	const result: LogEntry[] = [];
	let group: LogEntry[] = [];
	const flush = () => {
		if (group.length === 0) return;
		let text = '';
		group.forEach((log, index) => {
			const discrete = log.source === 'system' || group[index - 1]?.source === 'system';
			if (index > 0 && discrete && text && !text.endsWith('\n')) text += '\n\n';
			text += log.text;
		});
		const hasTextStream = group.some((l) => l.renderStyle === 'text-stream');
		const turnModel = group.find((l) => l.turnModel)?.turnModel;
		const turnEffort = group.find((l) => l.turnEffort)?.turnEffort;
		result.push({
			...group[0],
			text,
			...(hasTextStream ? { renderStyle: 'text-stream' as const } : {}),
			...(turnModel ? { turnModel } : {}),
			...(turnEffort ? { turnEffort } : {}),
		});
		group = [];
	};
	for (const log of logs) {
		if (
			log.source === 'user' ||
			log.source === 'tool' ||
			log.source === 'thinking' ||
			log.source === 'stderr' ||
			log.source === 'error' ||
			isSelfContainedCard(log) ||
			log.metadata?.crossAgent
		) {
			flush();
			result.push(log);
		} else {
			group.push(log);
		}
	}
	flush();
	return result;
}

describe('collapseAiResponseLogs: discrete system entries (#2306)', () => {
	it('keeps two system errors in one bubble apart instead of running them together', () => {
		const [bubble] = collapseAiResponseLogs([
			entry('a', 'system', 'Error: Failed to spawn agent process - Not submitted.'),
			entry('b', 'system', 'Stop not sent: reconnecting to the host.'),
		]);
		expect(bubble.text).toBe(
			'Error: Failed to spawn agent process - Not submitted.\n\nStop not sent: reconnecting to the host.'
		);
	});

	it('separates a system banner from the reply that follows it', () => {
		const [bubble] = collapseAiResponseLogs([
			entry('a', 'system', 'Adaptive Mode: switched'),
			entry('b', 'stdout', 'Here is the answer'),
		]);
		expect(bubble.text).toBe('Adaptive Mode: switched\n\nHere is the answer');
	});

	it('still joins streamed chunks exactly as they arrived', () => {
		const [bubble] = collapseAiResponseLogs([
			entry('a', 'stdout', 'Hel'),
			entry('b', 'stdout', 'lo'),
			entry('c', 'stdout', ' world'),
		]);
		expect(bubble.text).toBe('Hello world');
	});

	it('adds no extra break after text that already ends a line', () => {
		const [bubble] = collapseAiResponseLogs([
			entry('a', 'stdout', 'Done.\n'),
			entry('b', 'system', 'Canceled by user'),
		]);
		expect(bubble.text).toBe('Done.\nCanceled by user');
	});
});

describe('collapseAiResponseLogs: incremental cache parity & identity preservation', () => {
	it('matches full rebuild across append, multi-append, tail-update, source-change, delete, prepend, mid-list edit, and clear', () => {
		const cache = createCollapseAiLogsCache();
		const u1 = entry('u1', 'user', 'Question 1', { timestamp: 100 });
		const a1 = entry('a1', 'stdout', 'Answer ', { timestamp: 200, turnModel: 'sonnet' });
		const a2 = entry('a2', 'stdout', 'one.', { timestamp: 300, turnEffort: 'high' });
		const u2 = entry('u2', 'user', 'Question 2', { timestamp: 400 });
		const s1 = entry('s1', 'system', 'Banner', { timestamp: 500 });
		const b1 = entry('b1', 'stdout', 'Part 1', {
			timestamp: 600,
			renderStyle: 'text-stream',
			turnModel: 'opus',
		});

		const step1 = [u1, a1, a2, u2, s1];
		const out1 = collapseAiResponseLogs(step1, cache);
		expect(out1).toEqual(referenceCollapse(step1));

		// Tail append into open response group (system -> stdout)
		const step2 = [...step1, b1];
		const out2 = collapseAiResponseLogs(step2, cache);
		expect(out2).toEqual(referenceCollapse(step2));
		// Earlier collapsed response bubble keeps identical object reference
		expect(out2[1]).toBe(out1[1]);

		// Tail replace (streaming chunk appended to last entry text)
		const b1Updated = { ...b1, text: 'Part 1 + Part 2' };
		const step3 = [...step1, b1Updated];
		const out3 = collapseAiResponseLogs(step3, cache);
		expect(out3).toEqual(referenceCollapse(step3));
		expect(out3[1]).toBe(out1[1]);

		// Multi-entry append (tool + new stdout chunk in one flush)
		const tool1 = entry('tool-1', 'tool', 'Read', { timestamp: 700 });
		const c1 = entry('c1', 'stdout', 'After tool', { timestamp: 800 });
		const step4 = [...step3, tool1, c1];
		const out4 = collapseAiResponseLogs(step4, cache);
		expect(out4).toEqual(referenceCollapse(step4));
		expect(out4[1]).toBe(out1[1]);
		expect(out4[3]).toBe(out3[3]);

		// Tail replace changing last entry from stdout to standalone tool
		const tool2 = entry('tool-2', 'tool', 'Edit', { timestamp: 850 });
		const step5 = [...step3, tool1, tool2];
		const out5 = collapseAiResponseLogs(step5, cache);
		expect(out5).toEqual(referenceCollapse(step5));
		expect(out5[1]).toBe(out1[1]);

		// Tail replace changing last entry from standalone tool back to stdout
		const step6 = [...step3, tool1, entry('c2', 'stdout', 'Back to text', { timestamp: 900 })];
		const out6 = collapseAiResponseLogs(step6, cache);
		expect(out6).toEqual(referenceCollapse(step6));

		// Mid-list edit (modifying interior entry a2) must invalidate prefix and match full rebuild
		const step7 = [u1, a1, { ...a2, text: 'ONE EDITED.' }, u2, s1, b1Updated, tool1, step6[7]];
		const out7 = collapseAiResponseLogs(step7, cache);
		expect(out7).toEqual(referenceCollapse(step7));
		expect(out7[1].text).toBe('Answer ONE EDITED.');

		// Prepend (history backfill)
		const olderUser = entry('u0', 'user', 'Earlier', { timestamp: 10 });
		const step8 = [olderUser, ...step7];
		const out8 = collapseAiResponseLogs(step8, cache);
		expect(out8).toEqual(referenceCollapse(step8));

		// Delete interior entry
		const step9 = step8.filter((l) => l.id !== 's1');
		const out9 = collapseAiResponseLogs(step9, cache);
		expect(out9).toEqual(referenceCollapse(step9));

		// Clear to empty drops strong reference in caller-owned cache
		const outEmpty = collapseAiResponseLogs([], cache);
		expect(outEmpty).toEqual([]);
		expect(cache.last).toBeNull();
	});

	it('preserves tail bubble ref on single standalone append and merges if that tail is replaced with stdout', () => {
		const cache = createCollapseAiLogsCache();
		const u1 = entry('st-u1', 'user', 'Hi', { timestamp: 100 });
		const r1 = entry('st-r1', 'stdout', 'Hello', { timestamp: 200 });
		const base = [u1, r1];
		const outBase = collapseAiResponseLogs(base, cache);
		expect(outBase).toEqual(referenceCollapse(base));

		const tool = entry('st-tool', 'tool', 'Read', { timestamp: 300 });
		const withTool = [...base, tool];
		const outWithTool = collapseAiResponseLogs(withTool, cache);
		expect(outWithTool).toEqual(referenceCollapse(withTool));
		expect(outWithTool[1]).toBe(outBase[1]);

		const replacedWithStdout = [...base, entry('st-r2', 'stdout', ' world', { timestamp: 310 })];
		const outMerged = collapseAiResponseLogs(replacedWithStdout, cache);
		expect(outMerged).toEqual(referenceCollapse(replacedWithStdout));
		expect(outMerged[1].text).toBe('Hello world');
	});

	it('handles interleaved streaming across two tabs with separate per-view caches without cross-contamination', () => {
		const cacheA = createCollapseAiLogsCache();
		const cacheB = createCollapseAiLogsCache();
		const tabA1 = [entry('a-u1', 'user', 'A?'), entry('a-r1', 'stdout', 'A1')];
		const tabB1 = [entry('b-u1', 'user', 'B?'), entry('b-r1', 'stdout', 'B1')];
		expect(collapseAiResponseLogs(tabA1, cacheA)).toEqual(referenceCollapse(tabA1));
		expect(collapseAiResponseLogs(tabB1, cacheB)).toEqual(referenceCollapse(tabB1));

		const tabA2 = [tabA1[0], { ...tabA1[1], text: 'A1+A2' }];
		const tabB2 = [tabB1[0], { ...tabB1[1], text: 'B1+B2' }];
		expect(collapseAiResponseLogs(tabA2, cacheA)).toEqual(referenceCollapse(tabA2));
		expect(collapseAiResponseLogs(tabB2, cacheB)).toEqual(referenceCollapse(tabB2));
	});

	it('supports exact WeakMap caching without a caller-owned cache and retains no cross-array state', () => {
		const u1 = entry('nc-u1', 'user', 'Hi', { timestamp: 100 });
		const r1 = entry('nc-r1', 'stdout', 'Hel', { timestamp: 200 });
		const logs1 = [u1, r1];
		const out1 = collapseAiResponseLogs(logs1);
		// Exact same array reference hits WeakMap
		expect(collapseAiResponseLogs(logs1)).toBe(out1);
		// New array without cache rebuilds cleanly with no module-level strong MRU
		const logs2 = [u1, { ...r1, text: 'Hello' }];
		const out2 = collapseAiResponseLogs(logs2);
		expect(out2).toEqual(referenceCollapse(logs2));
		expect(out2[1]).not.toBe(out1[1]);
	});
});

describe('computeTurnDurations and groupSubagentToolLogs incremental fast paths', () => {
	it('reuses duration Map reference on text-only tail streaming and stays accurate on new turns', () => {
		const cache = createTurnDurationsCache();
		const u1 = entry('u1', 'user', 'Q1', { timestamp: 1000 });
		const a1 = entry('a1', 'stdout', 'Hel', { timestamp: 2500 });
		const logs1 = [u1, a1];
		const d1 = computeTurnDurations(logs1, cache);
		expect(d1.get('a1')).toBe(1500);

		// Same timestamp, updated text (typical batched streaming flush) -> exact same Map ref
		const logs2 = [u1, { ...a1, text: 'Hello' }];
		const d2 = computeTurnDurations(logs2, cache);
		expect(d2).toBe(d1);
		expect(d2.get('a1')).toBe(1500);

		// Closing turn with a new user message + second answer
		const u2 = entry('u2', 'user', 'Q2', { timestamp: 4000 });
		const a2 = entry('a2', 'stdout', 'World', { timestamp: 6000 });
		const logs3 = [...logs2, u2];
		const d3 = computeTurnDurations(logs3, cache);
		expect(d3.get('a1')).toBe(1500);
		expect(d3.has('a2')).toBe(false);

		const logs4 = [...logs3, a2];
		const d4 = computeTurnDurations(logs4, cache);
		expect(d4.get('a1')).toBe(1500);
		expect(d4.get('a2')).toBe(2000);

		// Replacing tail user message after a closed turn must not leak stale closed turns
		const cacheForReplace = createTurnDurationsCache();
		computeTurnDurations(logs3, cacheForReplace);
		const logs3Replaced = [...logs2, entry('a1b', 'stdout', ' more', { timestamp: 3000 })];
		const d3Replaced = computeTurnDurations(logs3Replaced, cacheForReplace);
		expect(d3Replaced.get('a1')).toBe(2000);

		// Clear to empty releases cache reference
		expect(computeTurnDurations([], cache).size).toBe(0);
		expect(cache.last).toBeNull();
	});

	it('preserves childrenByParentId Map reference during non-tool text streaming', () => {
		const cache = createSubagentToolLogsCache();
		const parent = entry('tool-p1', 'tool', 'Task');
		const child = entry('tool-c1', 'tool', 'Read', { metadata: { parentToolUseId: 'p1' } });
		const reply1 = entry('r1', 'stdout', 'Hel');

		const g1 = groupSubagentToolLogs([parent, child, reply1], cache);
		expect(g1.logs.map((l) => l.id)).toEqual(['tool-p1', 'r1']);
		expect(g1.childrenByParentId.get('tool-p1')).toEqual([child]);

		const g2 = groupSubagentToolLogs([parent, child, { ...reply1, text: 'Hello' }], cache);
		expect(g2.logs.map((l) => l.text)).toEqual(['Task', 'Hello']);
		expect(g2.childrenByParentId).toBe(g1.childrenByParentId);

		// Clear to empty releases cache reference
		expect(groupSubagentToolLogs([], cache).logs).toEqual([]);
		expect(cache.last).toBeNull();
	});
});
