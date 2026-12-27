import { describe, expect, it } from 'vitest';
import { buildRefusalsSummary } from '../../../../renderer/components/UsageDashboard/footerSummary';
import { summarizeRefusals } from '../../../../shared/refusalStats';

const DAY_MS = 86_400_000;
const NOW = new Date(2026, 10, 14, 12).getTime();

const summary = (since: number) =>
	buildRefusalsSummary(
		summarizeRefusals({
			range: 'week',
			events: [
				{
					id: 'r1',
					reason: 'model-declined',
					outcome: 'recovered',
					sessionId: 'a1',
					agentType: 'claude-code',
					surface: 'chat',
					turnStartedAt: NOW,
				},
			],
			turns: [{ date: '2026-11-14', sessionId: 'a1', count: 10 }],
			since,
			agentName: () => null,
			now: NOW,
		})
	);

describe('buildRefusalsSummary', () => {
	it('names a rate only when it covers the same days as the count', () => {
		expect(summary(NOW - 30 * DAY_MS)).toContain('10% of turns');
		expect(summary(NOW - 2 * DAY_MS)).not.toContain('of turns');
	});
});
