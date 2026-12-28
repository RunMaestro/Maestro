import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, renderHook, act } from '@testing-library/react';
import { ActivityLog } from '../../../../renderer/components/CueModal/ActivityLog';
import { useCuePolicyNotifications } from '../../../../renderer/hooks/cue/useCuePolicyNotifications';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { notifyToast } from '../../../../renderer/stores/notificationStore';
import type { CuePendingEscalationSummary } from '../../../../shared/cue/policy-contracts';
import type { CueRunResult } from '../../../../shared/cue/contracts';
import type { EncoreFeatureFlags } from '../../../../renderer/types';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('../../../../renderer/stores/notificationStore', () => ({
	notifyToast: vi.fn(),
}));

const NOW = 1_760_000_000_000;

function makeEscalation(
	overrides: Partial<CuePendingEscalationSummary> = {}
): CuePendingEscalationSummary {
	return {
		escalationId: 'esc-1',
		correlationToken: 'tok-123',
		policyId: 'cue.guard.chain-depth',
		tier: 1,
		chokePoint: 'dispatch',
		sessionId: 'sess-1',
		subscriptionName: 'ci-loop',
		pipelineName: 'ci-loop',
		status: 'pending',
		violation: {
			policyId: 'cue.guard.chain-depth',
			tier: 1,
			outcome: 'escalate',
			code: 'CUE_POLICY_BLOCKED',
			message: 'Pipeline "ci-loop" hit its 25-run chain cap.',
			overridable: true,
			allowedScopes: ['once', 'duration'],
			maxDurationMs: 86_400_000,
			requireConfirmPhrase: false,
			requireReason: false,
			currentValue: 25,
			limitValue: 25,
			enterpriseLocked: false,
			blastRadius: {
				summary: 'Chain run cap reached.',
				affectedAgents: ['repo-agent'],
				affectedSubscriptions: ['ci-loop'],
			},
			remediation: {
				summary: 'Allow +25 more runs or stop the chain.',
				cliCommand: 'maestro-cli cue policy resolve esc-1 --approve --token tok-123',
			},
		},
		createdAt: NOW - 5_000,
		expiresAt: NOW + 895_000,
		...overrides,
	};
}

describe('ActivityLog policy statuses', () => {
	it('renders paused_policy ("Paused by Guardrail") and blocked_policy ("Blocked by Policy") with linked policyReceiptId', () => {
		const onOpenReceipt = vi.fn();
		const baseEvent = {
			id: 'e1',
			type: 'github.pull_request' as const,
			timestamp: new Date(NOW).toISOString(),
			triggerName: 'pr-triage',
			payload: { number: 418, title: 'Untrusted PR' },
		};
		const log: CueRunResult[] = [
			{
				runId: 'run-paused',
				sessionId: 's1',
				sessionName: 'Agent A',
				subscriptionName: 'ci-loop',
				event: baseEvent,
				status: 'paused_policy',
				stdout: '',
				stderr: '',
				exitCode: null,
				durationMs: 0,
				startedAt: new Date(NOW).toISOString(),
				endedAt: '',
				policyReceiptId: 'rcpt_pause_01',
				policyId: 'cue.guard.chain-depth',
			},
			{
				runId: 'run-blocked',
				sessionId: 's1',
				sessionName: 'Agent A',
				subscriptionName: 'pr-triage',
				event: baseEvent,
				status: 'blocked_policy',
				stdout: '',
				stderr: '',
				exitCode: null,
				durationMs: 0,
				startedAt: new Date(NOW - 5000).toISOString(),
				endedAt: new Date(NOW - 4000).toISOString(),
				policyReceiptId: 'rcpt_block_99',
				policyId: 'cue.risk.susfactor-bypass',
			},
		];

		render(
			<ActivityLog
				log={log}
				theme={mockTheme}
				subscriptionPipelineMap={new Map()}
				searchQuery=""
				setSearchQuery={vi.fn()}
				searchInputRef={{ current: null }}
				onOpenPolicyReceipt={onOpenReceipt}
			/>
		);

		expect(screen.getByTestId('activity-status-paused-policy')).toHaveTextContent(
			'Paused by Guardrail'
		);
		expect(screen.getByTestId('activity-status-blocked-policy')).toHaveTextContent(
			'Blocked by Policy'
		);

		// Expand blocked row to inspect receipt and jump to Safety Audit
		fireEvent.click(screen.getByTestId('activity-status-blocked-policy'));
		expect(screen.getByTestId('activity-policy-receipt-id')).toHaveTextContent('rcpt_block_99');
		fireEvent.click(screen.getByRole('button', { name: 'View in Safety Audit' }));
		expect(onOpenReceipt).toHaveBeenCalledWith('rcpt_block_99');
	});
});

describe('useCuePolicyNotifications', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useSettingsStore.setState({
			encoreFeatures: { maestroCue: true } as unknown as EncoreFeatureFlags,
		});
		useModalStore.setState({ modals: new Map() });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('toasts a waiting job once a day while CueModal is closed, and opens the Dashboard', () => {
		let capturedOpened: ((esc: CuePendingEscalationSummary) => void) | null = null;
		const existing = (window as unknown as Record<string, unknown>).maestro as
			| Record<string, unknown>
			| undefined;
		(window as unknown as Record<string, unknown>).maestro = {
			...existing,
			cuePolicy: {
				...(existing?.cuePolicy as Record<string, unknown> | undefined),
				onEscalationOpened: (cb: (esc: CuePendingEscalationSummary) => void) => {
					capturedOpened = cb;
					return () => {};
				},
			},
		};

		renderHook(() => useCuePolicyNotifications());
		expect(capturedOpened).toBeTruthy();

		vi.useFakeTimers({ now: NOW });
		const full = { tier: 3 as const, policyId: 'cue.critical.unattended-full-access' };
		act(() => {
			capturedOpened!(makeEscalation(full));
			vi.setSystemTime(NOW + 23 * 3_600_000);
			capturedOpened!(makeEscalation({ ...full, escalationId: 'esc-next-run' }));
		});

		expect(notifyToast).toHaveBeenCalledTimes(1);
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({
				title: '"ci-loop" needs full access',
				clickAction: { kind: 'open-surface', surface: 'cue', tab: 'dashboard' },
			})
		);

		act(() => {
			vi.setSystemTime(NOW + 25 * 3_600_000);
			capturedOpened!(makeEscalation({ ...full, escalationId: 'esc-day-two' }));
		});
		expect(notifyToast).toHaveBeenCalledTimes(2);

		// Suppressed while CueModal is open
		vi.mocked(notifyToast).mockClear();
		useModalStore.setState({
			modals: new Map([['cueModal', { open: true, data: undefined }]]),
		});
		act(() => {
			capturedOpened!(makeEscalation({ escalationId: 'esc-2', subscriptionName: 'other-sub' }));
		});
		expect(notifyToast).not.toHaveBeenCalled();
	});
});
