import { describe, expect, it } from 'vitest';
import { splitCopilotInput } from '../../shared/copilotTokenUsage';

describe('splitCopilotInput', () => {
	it('takes the cache writes out of the input and leaves the reads in it', () => {
		expect(
			splitCopilotInput({ inputTokens: 100_000, cacheReadTokens: 60_000, cacheWriteTokens: 39_990 })
		).toEqual({
			inputTokens: 60_010,
			cacheReadTokens: 60_000,
			cacheCreationTokens: 39_990,
			inputCacheWriteTokens: 39_990,
		});
	});

	it('changes nothing for a model that writes no cache', () => {
		expect(splitCopilotInput({ inputTokens: 14_786, cacheReadTokens: 1_024 })).toEqual({
			inputTokens: 14_786,
			cacheReadTokens: 1_024,
			cacheCreationTokens: 0,
		});
	});

	it('never yields more tokens than a malformed record reported', () => {
		expect(
			splitCopilotInput({ inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: 200 })
		).toEqual({
			inputTokens: 80,
			cacheReadTokens: 80,
			cacheCreationTokens: 20,
			inputCacheWriteTokens: 20,
		});
		expect(
			splitCopilotInput({ inputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 200 })
		).toEqual({ inputTokens: 100, cacheReadTokens: 800, cacheCreationTokens: 0 });
		expect(splitCopilotInput(undefined)).toEqual({
			inputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
		});
	});
});
