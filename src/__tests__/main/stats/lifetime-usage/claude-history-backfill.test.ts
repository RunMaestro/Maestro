/**
 * Recovering the Claude sessions the lifetime cache lost from the per-project
 * caches: added archived and once, current-derivation numbers taken as they
 * are, older ones rescaled by the sessions both caches hold.
 */

import { describe, expect, it } from 'vitest';
import { backfillClaudeHistory } from '../../../../main/stats/lifetime-usage/claude-history-backfill';
import type { CachedSessionStats, ProjectStatsCacheFile } from '../../../../main/utils/statsCache';

function live(costUsd: number, tokens: number): CachedSessionStats {
	return {
		messages: 10,
		inputTokens: tokens,
		outputTokens: tokens,
		cacheReadTokens: tokens,
		cacheCreationTokens: tokens,
		cachedInputTokens: 0,
		sizeBytes: 1,
		costUsd,
		fileMtimeMs: 1,
	};
}

function file(
	version: number,
	sessions: ProjectStatsCacheFile['sessions'],
	stem = '-Users-a'
): ProjectStatsCacheFile {
	return { stem, version, sessions };
}

describe('backfillClaudeHistory', () => {
	it('adds a current-derivation session as stored, archived, under the scan key', () => {
		const sessions: Record<string, CachedSessionStats> = {};
		const report = backfillClaudeHistory(sessions, [
			file(
				6,
				{
					gone: {
						messages: 4,
						costUsd: 2.5,
						fileMtimeMs: 123,
						tokenSplit: {
							inputTokens: 1,
							outputTokens: 2,
							cacheReadTokens: 3,
							cacheCreationTokens: 4,
						},
					},
				},
				'-Users-a--0123456789ab'
			),
		] as ProjectStatsCacheFile[]);

		expect(report.added).toBe(1);
		expect(sessions['-Users-a/gone']).toMatchObject({
			messages: 4,
			costUsd: 2.5,
			inputTokens: 1,
			cacheCreationTokens: 4,
			fileMtimeMs: 123,
			archived: true,
			backfilled: true,
		});
	});

	it('rescales an older derivation by the sessions both caches hold', () => {
		// The old cache read the shared session at 2x its current cost.
		const sessions: Record<string, CachedSessionStats> = { '-Users-a/shared': live(5, 100) };
		backfillClaudeHistory(sessions, [
			file(2, {
				shared: { messages: 20, costUsd: 10, tokens: 200 },
				gone: { messages: 6, costUsd: 4, tokens: 80, fileMtimeMs: 9 },
			} as never),
		]);

		const recovered = sessions['-Users-a/gone'];
		expect(recovered.costUsd).toBeCloseTo(2, 10);
		expect(recovered.messages).toBe(3);
		expect(recovered.inputTokens).toBe(40);
		expect(recovered.archived).toBe(true);
	});

	it('never replaces or duplicates a session the lifetime cache holds, under any folder', () => {
		const sessions: Record<string, CachedSessionStats> = { '-Users-b/held': live(5, 100) };
		const report = backfillClaudeHistory(sessions, [
			file(6, { held: { messages: 1, costUsd: 99 } } as never),
		]);
		expect(report.added).toBe(0);
		expect(Object.keys(sessions)).toEqual(['-Users-b/held']);
		expect(sessions['-Users-b/held'].costUsd).toBe(5);
	});

	it('takes the newest derivation when two caches hold the same lost session', () => {
		const sessions: Record<string, CachedSessionStats> = {};
		backfillClaudeHistory(sessions, [
			file(1, { gone: { messages: 1, costUsd: 50, fileMtimeMs: 1 } } as never),
			file(6, { gone: { messages: 1, costUsd: 3, fileMtimeMs: 1 } } as never),
		]);
		expect(sessions['-Users-a/gone'].costUsd).toBe(3);
	});
});
