/**
 * @file codexLastCallUsage.test.ts
 * @description Reading the last model call's usage from a real session log on disk.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readCodexLastCallUsage } from '../../../../main/process-manager/utils/codexLastCallUsage';

/** A thread id whose first 48 bits are its creation time, as Codex makes them. */
function threadIdAt(ms: number): string {
	const time = ms.toString(16).padStart(12, '0');
	return `${time.slice(0, 8)}-${time.slice(8)}-79a2-a04b-f23b4ca41bae`;
}

function tokenCount(last: number | null, total: number): string {
	return JSON.stringify({
		type: 'event_msg',
		payload: {
			type: 'token_count',
			info: last && {
				total_token_usage: { input_tokens: total, output_tokens: 130 },
				last_token_usage: {
					input_tokens: last,
					cached_input_tokens: 100,
					output_tokens: 5,
					reasoning_output_tokens: 2,
				},
			},
		},
	});
}

describe('readCodexLastCallUsage', () => {
	const createdAt = new Date(2026, 11, 31, 9, 24, 3).getTime();
	const threadId = threadIdAt(createdAt);
	let home: string;

	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-last-call-'));
	});

	afterEach(() => {
		fs.rmSync(home, { recursive: true, force: true });
	});

	function writeLog(lines: string[], day = ['2026', '12', '31']): void {
		const dir = path.join(home, 'sessions', ...day);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, `rollout-2026-12-31T09-24-03-${threadId}.jsonl`),
			lines.join('\n') + '\n'
		);
	}

	it('returns the last call, not the running total', () => {
		writeLog([tokenCount(16_523, 16_523), tokenCount(16_692, 33_215)]);
		expect(readCodexLastCallUsage(threadId, home)).toEqual({
			inputTokens: 16_692,
			outputTokens: 5,
			cacheReadInputTokens: 100,
			cacheCreationInputTokens: 0,
			reasoningTokens: 2,
		});
	});

	it('reports what is left after a compaction, not the full call before it', () => {
		// As Codex writes it: only `total_tokens` is set.
		const compacted = JSON.stringify({
			type: 'event_msg',
			payload: {
				type: 'token_count',
				info: { last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 42_119 } },
			},
		});
		writeLog([tokenCount(249_969, 900_000), compacted]);
		expect(readCodexLastCallUsage(threadId, home)).toMatchObject({
			inputTokens: 42_119,
			outputTokens: 0,
		});
	});

	it('skips records with no usage, text that only quotes one, and a half-written line', () => {
		writeLog([
			tokenCount(16_692, 33_215),
			tokenCount(null, 0),
			JSON.stringify({ type: 'event_msg', payload: { message: 'the "token_count" event' } }),
			'{"type":"event_msg","payload":{"type":"token_count","info":{"last_tok',
		]);
		expect(readCodexLastCallUsage(threadId, home)?.inputTokens).toBe(16_692);
	});

	it('finds the record behind a long final answer without reading the whole log', () => {
		const filler = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(1000) } });
		writeLog([
			...Array.from({ length: 500 }, () => filler),
			tokenCount(16_692, 33_215),
			JSON.stringify({ type: 'event_msg', payload: { message: 'y'.repeat(100_000) } }),
		]);
		expect(readCodexLastCallUsage(threadId, home)?.inputTokens).toBe(16_692);
	});

	it('looks one day either side, for a clock that has changed time zone', () => {
		writeLog([tokenCount(16_692, 33_215)], ['2027', '01', '01']);
		expect(readCodexLastCallUsage(threadId, home)?.inputTokens).toBe(16_692);
	});

	it('returns null when there is no log, no thread, or an id that carries no time', () => {
		expect(readCodexLastCallUsage(threadId, home)).toBeNull();
		expect(readCodexLastCallUsage(undefined, home)).toBeNull();
		expect(readCodexLastCallUsage('../../etc/passwd', home)).toBeNull();
	});
});
