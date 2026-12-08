/**
 * Component tests for CueEscalationDrawer (MODAL_PRIORITIES.CUE_ESCALATION_DRAWER = 471).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { CuePendingEscalationSummary } from '../../../../../shared/cue/policy-contracts';
import { CueEscalationDrawer } from '../../../../../renderer/components/CueModal/policy';
import { MODAL_PRIORITIES } from '../../../../../renderer/constants/modalPriorities';
import { mockTheme } from '../../../../helpers/mockTheme';

const mockRegisterLayer = vi.fn(() => 'layer-escalation-drawer');
const mockUnregisterLayer = vi.fn();
const mockUpdateLayerHandler = vi.fn();

vi.mock('../../../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: mockRegisterLayer,
		unregisterLayer: mockUnregisterLayer,
		updateLayerHandler: mockUpdateLayerHandler,
	}),
}));

const mockSafeClipboardWrite = vi.fn().mockResolvedValue(true);
vi.mock('../../../../../renderer/utils/clipboard', () => ({
	safeClipboardWrite: (...args: unknown[]) => mockSafeClipboardWrite(...args),
}));

vi.mock('../../../../../renderer/stores/notificationStore', () => ({
	notifyToast: vi.fn(),
}));

const NOW = 1_700_000_000_000;

function makeEscalation(
	overrides: Partial<CuePendingEscalationSummary> = {}
): CuePendingEscalationSummary {
	const tier = overrides.tier ?? 1;
	const policyId =
		overrides.policyId ??
		(tier === 1
			? 'cue.guard.chain-depth'
			: tier === 2
				? 'cue.risk.susfactor-bypass'
				: 'cue.critical.unattended-full-access');
	return {
		escalationId: overrides.escalationId ?? `esc-${tier}`,
		correlationToken: overrides.correlationToken ?? `tok-${tier}-secret`,
		policyId,
		tier,
		chokePoint: 'dispatch',
		sessionId: 'sess-1',
		subscriptionName: overrides.subscriptionName ?? `sub-${tier}`,
		pipelineName: 'ci-loop',
		status: 'pending',
		createdAt: NOW - 10_000,
		expiresAt: NOW + 10 * 60 * 1000,
		violation: {
			policyId,
			tier,
			outcome: 'escalate',
			code: 'CUE_POLICY_BLOCKED',
			message: `Hit ${policyId} boundary.`,
			overridable: true,
			allowedScopes: tier === 3 ? ['once', 'duration'] : ['once', 'duration', 'subscription'],
			maxDurationMs: 24 * 60 * 60 * 1000,
			requireConfirmPhrase: tier === 3,
			expectedConfirmPhrase: tier === 3 ? 'ALLOW FULL ACCESS sub-3' : undefined,
			requireReason: tier === 3,
			minReasonLength: tier === 3 ? 8 : undefined,
			currentValue: tier === 1 ? 25 : undefined,
			limitValue: tier === 1 ? 25 : undefined,
			enterpriseLocked: false,
			blastRadius: {
				summary: 'Paused pending human review.',
				affectedAgents: ['agent-1'],
				affectedSubscriptions: [overrides.subscriptionName ?? `sub-${tier}`],
			},
			remediation: {
				summary: 'Approve or abort the paused escalation.',
				cliCommand: `maestro-cli cue policy resolve ${overrides.escalationId ?? `esc-${tier}`} --approve --token ${overrides.correlationToken ?? `tok-${tier}-secret`}`,
			},
		},
		...overrides,
	};
}

describe('CueEscalationDrawer', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('registers at CUE_ESCALATION_DRAWER priority (471) and renders empty state', () => {
		const onClose = vi.fn();
		const onOpenAuditTrail = vi.fn();

		render(
			<CueEscalationDrawer
				theme={mockTheme}
				escalations={[]}
				nowMs={NOW}
				onApproveEscalation={vi.fn()}
				onAbortEscalation={vi.fn()}
				onOpenAuditTrail={onOpenAuditTrail}
				onClose={onClose}
				webDesktopOverride={false}
			/>
		);

		expect(mockRegisterLayer).toHaveBeenCalledWith(
			expect.objectContaining({
				priority: MODAL_PRIORITIES.CUE_ESCALATION_DRAWER,
				ariaLabel: 'Pending Escalations',
			})
		);
		expect(screen.getByTestId('escalation-drawer-empty')).toBeInTheDocument();
		fireEvent.click(screen.getByTestId('escalation-drawer-close'));
		expect(onClose).toHaveBeenCalled();
	});

	it('threads correlationToken and overrideValue (+25 runs) on Tier 1 Allow +25 Runs', async () => {
		const onApprove = vi.fn().mockResolvedValue({
			ok: true,
			escalationId: 'esc-1',
			status: 'approved',
		});
		const esc = makeEscalation({
			escalationId: 'esc-1',
			correlationToken: 'tok-chain-999',
			tier: 1,
			policyId: 'cue.guard.chain-depth',
		});

		render(
			<CueEscalationDrawer
				theme={mockTheme}
				escalations={[esc]}
				nowMs={NOW}
				onApproveEscalation={onApprove}
				onAbortEscalation={vi.fn()}
				onClose={vi.fn()}
				webDesktopOverride={false}
			/>
		);

		fireEvent.click(screen.getByTestId('escalation-flex-esc-1'));
		await waitFor(() => {
			expect(onApprove).toHaveBeenCalledWith(
				expect.objectContaining({
					escalationId: 'esc-1',
					correlationToken: 'tok-chain-999',
					scope: 'once',
					overrideValue: { max_chain_runs: 50 },
				})
			);
		});
	});

	it('sorts escalations by severity (Tier 3 -> Tier 2 -> Tier 1) and supports Stop All Paused', async () => {
		const onAbort = vi.fn().mockResolvedValue({ ok: true, status: 'aborted' });
		const t1 = makeEscalation({ escalationId: 'esc-t1', tier: 1, correlationToken: 'tok-1' });
		const t2 = makeEscalation({ escalationId: 'esc-t2', tier: 2, correlationToken: 'tok-2' });
		const t3 = makeEscalation({ escalationId: 'esc-t3', tier: 3, correlationToken: 'tok-3' });

		render(
			<CueEscalationDrawer
				theme={mockTheme}
				escalations={[t1, t2, t3]}
				nowMs={NOW}
				onApproveEscalation={vi.fn()}
				onAbortEscalation={onAbort}
				onClose={vi.fn()}
				webDesktopOverride={false}
			/>
		);

		const cards = screen.getAllByTestId(/^escalation-card-/);
		expect(cards.map((el) => el.getAttribute('data-testid'))).toEqual([
			'escalation-card-esc-t3',
			'escalation-card-esc-t2',
			'escalation-card-esc-t1',
		]);

		fireEvent.click(screen.getByTestId('escalation-drawer-stop-all'));
		await waitFor(() => {
			expect(onAbort).toHaveBeenCalledTimes(3);
			expect(onAbort).toHaveBeenCalledWith(
				expect.objectContaining({ escalationId: 'esc-t3', correlationToken: 'tok-3' })
			);
			expect(onAbort).toHaveBeenCalledWith(
				expect.objectContaining({ escalationId: 'esc-t2', correlationToken: 'tok-2' })
			);
			expect(onAbort).toHaveBeenCalledWith(
				expect.objectContaining({ escalationId: 'esc-t1', correlationToken: 'tok-1' })
			);
		});
	});

	it('on web-desktop keeps Abort, Tier 1 escalation resolution, and Copy CLI active while disabling Tier 2/3 review', async () => {
		const onApprove = vi.fn().mockResolvedValue({ ok: true, status: 'approved' });
		const onAbort = vi.fn().mockResolvedValue({ ok: true, status: 'aborted' });
		const onGrantTier1 = vi.fn().mockResolvedValue({ waiverId: 'w-t1' });
		const t1 = makeEscalation({ escalationId: 'esc-t1', tier: 1, correlationToken: 'tok-1' });
		const t2 = makeEscalation({ escalationId: 'esc-t2', tier: 2, correlationToken: 'tok-2' });

		render(
			<CueEscalationDrawer
				theme={mockTheme}
				escalations={[t1, t2]}
				nowMs={NOW}
				onApproveEscalation={onApprove}
				onAbortEscalation={onAbort}
				onGrantTier1Waiver={onGrantTier1}
				onClose={vi.fn()}
				webDesktopOverride={true}
			/>
		);

		// Tier 2 review disabled with desktop/CLI banner
		expect(screen.getByTestId('escalation-web-notice-esc-t2')).toHaveTextContent(
			'Grant on Desktop or via local maestro-cli'
		);
		expect(screen.getByTestId('escalation-review-esc-t2')).toBeDisabled();

		// Tier 2 Copy CLI and Keep Blocked remain active
		expect(screen.getByTestId('escalation-copy-cli-esc-t2')).not.toBeDisabled();
		fireEvent.click(screen.getByTestId('escalation-copy-cli-esc-t2'));
		await waitFor(() => {
			expect(mockSafeClipboardWrite).toHaveBeenCalledWith(t2.violation.remediation.cliCommand);
		});

		fireEvent.click(screen.getByTestId('escalation-abort-esc-t2'));
		await waitFor(() => {
			expect(onAbort).toHaveBeenCalledWith(
				expect.objectContaining({ escalationId: 'esc-t2', correlationToken: 'tok-2' })
			);
		});

		// Tier 1 Allow Once resolves the exact escalation via remote-safe onGrantTier1Waiver
		// WITH escalationId + correlationToken so the server resolves the card without opening approveEscalation to web
		fireEvent.click(screen.getByTestId('escalation-flex-esc-t1'));
		await waitFor(() => {
			expect(onGrantTier1).toHaveBeenCalledWith(
				expect.objectContaining({
					policyId: 'cue.guard.chain-depth',
					escalationId: 'esc-t1',
					correlationToken: 'tok-1',
					scope: 'once',
					overrideValue: { max_chain_runs: 50 },
				})
			);
		});
		expect(onApprove).not.toHaveBeenCalled();
	});

	it('disables Allow Once on pending cards while Stop All Paused is running and re-enables on completion', async () => {
		let resolveFirstAbort: ((value: { ok: boolean; status: string }) => void) | null = null;
		const onAbort = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveFirstAbort = resolve;
					})
			)
			.mockRejectedValueOnce(new Error('Second abort failed'));
		const onApprove = vi.fn().mockResolvedValue({ ok: true, status: 'approved' });
		const t1A = makeEscalation({
			escalationId: 'esc-a',
			tier: 1,
			correlationToken: 'tok-a',
			createdAt: NOW - 1_000,
		});
		const t1B = makeEscalation({
			escalationId: 'esc-b',
			tier: 1,
			correlationToken: 'tok-b',
			createdAt: NOW - 2_000,
		});

		render(
			<CueEscalationDrawer
				theme={mockTheme}
				escalations={[t1A, t1B]}
				nowMs={NOW}
				onApproveEscalation={onApprove}
				onAbortEscalation={onAbort}
				onClose={vi.fn()}
				webDesktopOverride={false}
			/>
		);

		fireEvent.click(screen.getByTestId('escalation-drawer-stop-all'));

		// While Stop All waits on card A, card B's Allow Once must be disabled
		await waitFor(() => {
			expect(screen.getByTestId('escalation-flex-esc-b')).toBeDisabled();
			expect(screen.getByTestId('escalation-flex-esc-a')).toBeDisabled();
		});
		fireEvent.click(screen.getByTestId('escalation-flex-esc-b'));
		expect(onApprove).not.toHaveBeenCalled();

		// Finish Stop All: failed card B re-enables its Allow Once button once the batch ends
		resolveFirstAbort!({ ok: true, status: 'aborted' });
		await waitFor(() => {
			expect(screen.getByTestId('escalation-error-esc-b')).toHaveTextContent('Second abort failed');
			expect(screen.getByTestId('escalation-flex-esc-b')).not.toBeDisabled();
		});
	});

	it('renders externally resolved CLI escalations with receipt ID and keeps drawer open on errors', async () => {
		const onAbort = vi.fn().mockRejectedValue(new Error('Correlation token already consumed'));
		const esc = makeEscalation({ escalationId: 'esc-err', tier: 1 });

		render(
			<CueEscalationDrawer
				theme={mockTheme}
				escalations={[esc]}
				resolvedEscalations={{
					'esc-cli': {
						escalationId: 'esc-cli',
						status: 'approved',
						policyReceiptId: 'rcpt_8f2a',
					},
				}}
				nowMs={NOW}
				onApproveEscalation={vi.fn()}
				onAbortEscalation={onAbort}
				onClose={vi.fn()}
				webDesktopOverride={false}
			/>
		);

		expect(screen.getByTestId('escalation-resolved-esc-cli')).toHaveTextContent('rcpt_8f2a');

		fireEvent.click(screen.getByTestId('escalation-abort-esc-err'));
		await waitFor(() => {
			expect(screen.getByTestId('escalation-error-esc-err')).toHaveTextContent(
				'Correlation token already consumed'
			);
		});
	});
});
