import { describe, expect, it } from 'vitest';
import { buildTokensSummary } from '../../../../renderer/components/UsageDashboard/footerSummary';
import type { SessionTokenTotals, StatsAggregation } from '../../../../shared/stats-types';

const summary = (totals: Partial<SessionTokenTotals>) =>
	buildTokensSummary({
		totalQueries: 1,
		bySessionTokens: {
			s1: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheCreationTokens: 0,
				costUsd: null,
				pricedQueries: 1,
				agentType: 'acp',
				...totals,
			},
		},
	} as unknown as StatsAggregation);

describe('buildTokensSummary', () => {
	it('names the figure an ACP agent did not send, and never prints a zero for it', () => {
		const tokensOnly = summary({ inputTokens: 1200 });
		expect(tokensOnly).toContain('cost not reported');
		expect(tokensOnly).not.toContain('$0');

		const costOnly = summary({ costUsd: 0.5 });
		expect(costOnly).toContain('tokens not reported');
		expect(costOnly).toContain('$0.50');
	});
});
