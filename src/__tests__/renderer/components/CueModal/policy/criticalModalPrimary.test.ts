import { describe, it, expect } from 'vitest';
import { criticalModalPrimary } from '../../../../../renderer/components/CueModal/policy/CuePolicyCriticalModal';
import type { CuePolicyViolation } from '../../../../../shared/cue/policy-contracts';

function makeViolation(overrides: Partial<CuePolicyViolation> = {}): CuePolicyViolation {
	return {
		policyId: 'cue.risk.shell-untrusted-payload',
		tier: 2,
		outcome: 'escalate',
		code: 'CUE_RISK_POLICY_ESCALATION',
		message: 'Shell command runs on external trigger.',
		overridable: true,
		allowedScopes: ['once'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		enterpriseLocked: false,
		blastRadius: {
			summary: 'Shell execution.',
			affectedAgents: [],
			affectedSubscriptions: ['sub-1'],
		},
		remediation: {
			summary: 'Review shell command.',
		},
		...overrides,
	};
}

describe('criticalModalPrimary', () => {
	// The editor offers the modal's 1-click fix only when THIS violation can be
	// fixed, so it must be the same one the modal applies, not violations[0].
	it('picks the tier-3 violation even when a tier-2 one comes first', () => {
		const tier2 = makeViolation({ tier: 2, policyId: 'cue.risk.cost-or-rate-cap-bypass' });
		const tier3 = makeViolation({ tier: 3, policyId: 'cue.critical.unattended-full-access' });
		expect(criticalModalPrimary([tier2, tier3])).toBe(tier3);
	});

	it('falls back to the first violation when none is tier 3', () => {
		const first = makeViolation({ tier: 2 });
		const second = makeViolation({ tier: 1 });
		expect(criticalModalPrimary([first, second])).toBe(first);
	});
});
