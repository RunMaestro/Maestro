import { describe, it, expect } from 'vitest';
import { mergeExternalTailLogs } from '../../shared/externalTranscriptMerge';
import type { LogEntry } from '../../shared/types';

function msg(id: string, source: LogEntry['source'], text: string, timestamp: number): LogEntry {
	return { id, source, text, timestamp };
}

describe('mergeExternalTailLogs', () => {
	it('appends newer messages matched by stable ID without dropping local tool/thinking cards', () => {
		const prev: LogEntry[] = [
			msg('u1', 'user', 'Check the build', 1000),
			msg('t1', 'tool', 'Running tsc...', 1500),
			msg('a1', 'stdout', 'Build passed.', 2000),
		];
		const incoming: LogEntry[] = [
			msg('u1', 'user', 'Check the build', 1000),
			msg('a1', 'stdout', 'Build passed.', 2000),
			msg('u2', 'user', 'Run tests', 3000),
			msg('a2', 'stdout', 'All green.', 4000),
		];

		const result = mergeExternalTailLogs(prev, incoming);
		expect(result.ambiguous).toBe(false);
		expect(result.changed).toBe(true);
		expect(result.merged.map((l) => l.id)).toEqual(['u1', 't1', 'a1', 'u2', 'a2']);
	});

	it('never truncates earlier history when repeated identical prompts appear', () => {
		const prev: LogEntry[] = [
			msg('local-1', 'user', 'continue', 1000),
			msg('local-2', 'stdout', 'Step 1 done.', 2000),
			msg('local-3', 'user', 'continue', 3000),
			msg('local-4', 'stdout', 'Step 2 done.', 4000),
		];
		const incoming: LogEntry[] = [
			msg('ext-3', 'user', 'continue', 3000),
			msg('ext-4', 'stdout', 'Step 2 done.', 4000),
			msg('ext-5', 'user', 'continue', 5000),
			msg('ext-6', 'stdout', 'Step 3 done.', 6000),
		];

		const result = mergeExternalTailLogs(prev, incoming);
		expect(result.ambiguous).toBe(false);
		expect(result.changed).toBe(true);
		expect(result.merged).toHaveLength(6);
		expect(result.merged[0].id).toBe('local-1');
		expect(result.merged[5].text).toBe('Step 3 done.');
	});

	it('does not falsely match messages that share an identical 160-char prefix but differ in suffix', () => {
		const sharedPrefix = 'A'.repeat(180);
		const prev: LogEntry[] = [
			msg('local-1', 'user', `${sharedPrefix} FIRST_SUFFIX`, 1000),
			msg('local-2', 'stdout', 'First answer', 2000),
		];
		const incoming: LogEntry[] = [
			msg('ext-1', 'user', `${sharedPrefix} SECOND_SUFFIX`, 5000),
			msg('ext-2', 'stdout', 'Second answer', 6000),
		];

		const result = mergeExternalTailLogs(prev, incoming);
		expect(result.ambiguous).toBe(false);
		expect(result.changed).toBe(true);
		expect(result.merged).toHaveLength(4);
		expect(result.merged[0].text).toContain('FIRST_SUFFIX');
		expect(result.merged[2].text).toContain('SECOND_SUFFIX');
	});

	it('flags ambiguous overlapping histories without truncating existing logs', () => {
		const prev: LogEntry[] = [
			msg('local-1', 'user', 'First prompt', 1000),
			msg('local-2', 'stdout', 'Local divergent reply', 5000),
		];
		const incoming: LogEntry[] = [
			msg('ext-1', 'user', 'Different prompt', 2000),
			msg('ext-2', 'stdout', 'External reply', 3000),
		];

		const result = mergeExternalTailLogs(prev, incoming);
		expect(result.ambiguous).toBe(true);
		expect(result.changed).toBe(false);
		expect(result.merged).toEqual(prev);
	});
});
