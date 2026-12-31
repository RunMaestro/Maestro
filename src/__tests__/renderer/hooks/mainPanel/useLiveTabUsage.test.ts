import { describe, it, expect } from 'vitest';
import {
	liveUsageSliceEqual,
	type LiveUsageSlice,
} from '../../../../renderer/hooks/mainPanel/useLiveTabUsage';

describe('liveUsageSliceEqual', () => {
	const slice = (inputCacheWriteTokens?: number): LiveUsageSlice => ({
		tabUsageStats: {
			inputTokens: 700,
			outputTokens: 50,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 300,
			inputCacheWriteTokens,
			totalCostUsd: 0,
			contextWindow: 200_000,
		},
		sessionUsageStats: undefined,
		sessionContextUsage: 0,
	});

	it('re-renders when only the input the provider reported changed', () => {
		expect(liveUsageSliceEqual(slice(300), slice(300))).toBe(true);
		expect(liveUsageSliceEqual(slice(300), slice())).toBe(false);
	});
});
