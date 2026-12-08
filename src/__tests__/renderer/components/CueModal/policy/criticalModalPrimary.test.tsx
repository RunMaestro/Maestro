import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LayerStackProvider } from '../../../../../renderer/contexts/LayerStackContext';
import {
	CuePolicyCriticalModal,
	criticalModalPrimary,
} from '../../../../../renderer/components/CueModal/policy/CuePolicyCriticalModal';
import type { CuePolicyViolation } from '../../../../../shared/cue/policy-contracts';
import { mockTheme } from '../../../../helpers/mockTheme';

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
	it('picks the tier-3 violation when an unfixable tier-2 violation appears first, so the critical modal still offers the fix', () => {
		const tier2Unfixable = makeViolation({
			tier: 2,
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			safeFix: undefined,
		});
		const tier3Fixable = makeViolation({
			tier: 3,
			policyId: 'cue.critical.unattended-full-access',
			nodeKey: 'agent-key-1',
			requireConfirmPhrase: true,
			expectedConfirmPhrase: 'ALLOW FULL ACCESS sub-1',
			safeFix: {
				label: "Switch permission_mode to 'standard'",
				patch: { permission_mode: 'standard' },
			},
		});

		const violations = [tier2Unfixable, tier3Fixable];
		const primary = criticalModalPrimary(violations);
		expect(primary).toBe(tier3Fixable);

		const canFix = (v: CuePolicyViolation) => Boolean(v.safeFix);
		expect(canFix(violations[0])).toBe(false);
		expect(canFix(primary)).toBe(true);

		render(
			<LayerStackProvider>
				<CuePolicyCriticalModal
					theme={mockTheme}
					violations={violations}
					targetLabel="Pipeline 1"
					onApplySaferAlternative={canFix(primary) ? vi.fn() : undefined}
					onConfirm={vi.fn(async () => undefined)}
					onClose={vi.fn()}
				/>
			</LayerStackProvider>
		);

		expect(screen.getByTestId('critical-modal-safer-alternative-btn')).toHaveTextContent(
			"Switch permission_mode to 'standard'"
		);
	});
});
