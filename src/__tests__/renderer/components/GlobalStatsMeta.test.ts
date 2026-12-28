/**
 * The tooltip beside Global Statistics names every agent the lifetime totals
 * leave out or hold only in part, and is absent when they count everything.
 */

import { describe, expect, it } from 'vitest';
import { uncountedTooltip } from '../../../renderer/components/GlobalStatsMeta';
import type { GlobalAgentStats } from '../../../shared/types';

function stats(uncounted?: GlobalAgentStats['uncounted']): GlobalAgentStats {
	return {
		totalSessions: 0,
		totalMessages: 0,
		totalInputTokens: 0,
		totalOutputTokens: 0,
		totalCacheReadTokens: 0,
		totalCacheCreationTokens: 0,
		totalCostUsd: 0,
		hasCostData: false,
		totalSizeBytes: 0,
		isComplete: true,
		byProvider: {},
		...(uncounted ? { uncounted } : {}),
	};
}

describe('uncountedTooltip', () => {
	it('is absent when every agent is counted', () => {
		expect(uncountedTooltip(null)).toBeNull();
		expect(uncountedTooltip(stats())).toBeNull();
		expect(uncountedTooltip(stats({ notCounted: [], lastKnown: [], pending: [] }))).toBeNull();
	});

	it('names the agents not counted, held at their last numbers, and still counting', () => {
		const text = uncountedTooltip(
			stats({ notCounted: ['Build box'], lastKnown: ['Lab'], pending: ['New one'] })
		);
		expect(text).toContain('Not counted, their computer did not answer: Build box');
		expect(text).toContain('Last known numbers, their computer did not answer: Lab');
		expect(text).toContain('Still counting: New one');
	});
});
