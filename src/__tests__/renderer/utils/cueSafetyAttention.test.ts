import { describe, it, expect } from 'vitest';
import {
	CUE_FAIL_OPEN_ATTENTION_KEY,
	countCueSafetyAttention,
	cueBannerAttentionKeys,
	escalationAttentionKey,
	hasUnacknowledgedAttention,
	parseAcknowledgedKeys,
	pendingCueEscalations,
	pruneAcknowledgedKeys,
} from '../../../renderer/utils/cueSafetyAttention';
import type { CuePendingEscalationSummary } from '../../../shared/cue/policy-contracts';

function escalation(
	id: string,
	overrides: Partial<CuePendingEscalationSummary> = {}
): CuePendingEscalationSummary {
	return {
		escalationId: id,
		correlationToken: `tok-${id}`,
		policyId: 'cue.guard.chain-depth',
		tier: 1,
		chokePoint: 'dispatch',
		sessionId: 'sess-1',
		subscriptionName: `sub-${id}`,
		status: 'pending',
		violation: {} as CuePendingEscalationSummary['violation'],
		createdAt: 1_000,
		expiresAt: 2_000,
		...overrides,
	};
}

describe('cueSafetyAttention', () => {
	it('lists pending escalations most severe first, then newest first', () => {
		const sorted = pendingCueEscalations([
			escalation('old-guardrail', { createdAt: 10 }),
			escalation('resolved', { status: 'approved', tier: 3 }),
			escalation('critical', { tier: 3, createdAt: 5 }),
			escalation('new-guardrail', { createdAt: 20 }),
		]);
		expect(sorted.map((e) => e.escalationId)).toEqual([
			'critical',
			'new-guardrail',
			'old-guardrail',
		]);
	});

	it('keeps a dismissed banner hidden until a NEW item appears', () => {
		const first = cueBannerAttentionKeys({
			escalations: [escalation('a'), escalation('b')],
			susFactorFailOpen: true,
		});
		expect(first).toEqual([
			escalationAttentionKey('a'),
			escalationAttentionKey('b'),
			CUE_FAIL_OPEN_ATTENTION_KEY,
		]);

		const acknowledged = new Set(first);
		expect(hasUnacknowledgedAttention(first, acknowledged)).toBe(false);

		const withNew = cueBannerAttentionKeys({
			escalations: [escalation('a'), escalation('b'), escalation('c')],
			susFactorFailOpen: true,
		});
		expect(hasUnacknowledgedAttention(withNew, acknowledged)).toBe(true);
		expect(hasUnacknowledgedAttention([], acknowledged)).toBe(false);
	});

	it('forgets an acknowledgement once its cause is gone, so the warning returns next time', () => {
		const acknowledged = [escalationAttentionKey('a'), CUE_FAIL_OPEN_ATTENTION_KEY];
		// Fail-open switched off, escalation "a" still parked.
		expect(pruneAcknowledgedKeys(acknowledged, [escalationAttentionKey('a')])).toEqual([
			escalationAttentionKey('a'),
		]);
		expect(pruneAcknowledgedKeys(acknowledged, [])).toEqual([]);
	});

	it('reads a damaged stored value as no acknowledgements', () => {
		expect(parseAcknowledgedKeys(null)).toEqual([]);
		expect(parseAcknowledgedKeys('not json')).toEqual([]);
		expect(parseAcknowledgedKeys('{"a":1}')).toEqual([]);
		expect(parseAcknowledgedKeys('["x", 3, "y"]')).toEqual(['x', 'y']);
	});

	it('counts every open item for the Safety tab badge, minus an accepted fail-open posture', () => {
		const escalations = [escalation('a'), escalation('crit', { tier: 3 })];
		expect(
			countCueSafetyAttention({
				escalations,
				quarantinedDeliveries: 2,
				susFactorFailOpen: true,
				failOpenAcknowledged: false,
			})
		).toEqual({ count: 5, critical: true, failOpen: true });

		expect(
			countCueSafetyAttention({
				escalations: [escalation('a')],
				quarantinedDeliveries: 0,
				susFactorFailOpen: true,
				failOpenAcknowledged: true,
			})
		).toEqual({ count: 1, critical: false, failOpen: false });
	});
});
