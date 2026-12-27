import { describe, it, expect } from 'vitest';
import {
	groupPendingCueEscalations,
	pendingCueEscalations,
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

	it('puts the full-access runs of one job in one group, and every other run in its own', () => {
		const full = { policyId: 'cue.critical.unattended-full-access', tier: 3 as const };
		const groups = groupPendingCueEscalations([
			escalation('a1', { ...full, subscriptionName: 'job-a', createdAt: 10 }),
			escalation('a2', { ...full, subscriptionName: 'job-a', createdAt: 20 }),
			escalation('a-elsewhere', {
				...full,
				subscriptionName: 'job-a',
				sessionId: 'sess-2',
				createdAt: 5,
			}),
			escalation('d1', { subscriptionName: 'job-d', createdAt: 2 }),
			escalation('d2', { subscriptionName: 'job-d', createdAt: 1 }),
		]);
		expect(groups.map((g) => [g.coversJob, g.escalations.map((e) => e.escalationId)])).toEqual([
			[true, ['a2', 'a1']],
			[true, ['a-elsewhere']],
			[false, ['d1']],
			[false, ['d2']],
		]);
	});
});
