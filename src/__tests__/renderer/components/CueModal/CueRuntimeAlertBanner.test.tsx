import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, renderHook, act } from '@testing-library/react';
import { CueRuntimeAlertBanner } from '../../../../renderer/components/CueModal/CueRuntimeAlertBanner';
import { CueSafetyHeaderPill } from '../../../../renderer/components/CueModal/CueSafetyHeaderPill';
import { CueModalHeader } from '../../../../renderer/components/CueModal/CueModalHeader';
import { AA_CONTRAST, contrastRatio, cssColorToHex } from '../../../../shared/colorContrast';
import { THEMES } from '../../../../shared/themes';
import { ActivityLog } from '../../../../renderer/components/CueModal/ActivityLog';
import { useCuePolicyNotifications } from '../../../../renderer/hooks/cue/useCuePolicyNotifications';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { notifyToast } from '../../../../renderer/stores/notificationStore';
import type {
	CuePendingEscalationSummary,
	CueWaiverRecord,
} from '../../../../shared/cue/policy-contracts';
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

describe('CueRuntimeAlertBanner', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('renders nothing when there are no pending escalations and SusFactor is not fail-open', () => {
		const { container } = render(
			<CueRuntimeAlertBanner
				theme={mockTheme}
				escalations={[]}
				onInspectEscalations={vi.fn()}
				onApproveEscalation={vi.fn()}
				onAbortEscalation={vi.fn()}
			/>
		);
		expect(container.firstChild).toBeNull();
	});

	it('offers a dismiss control only when the owner passes onDismiss', () => {
		const onDismiss = vi.fn();
		const { rerender } = render(
			<CueRuntimeAlertBanner
				theme={mockTheme}
				escalations={[makeEscalation()]}
				onInspectEscalations={vi.fn()}
				onApproveEscalation={vi.fn()}
				onAbortEscalation={vi.fn()}
			/>
		);
		expect(screen.queryByTestId('banner-dismiss')).not.toBeInTheDocument();

		rerender(
			<CueRuntimeAlertBanner
				theme={mockTheme}
				escalations={[makeEscalation()]}
				onInspectEscalations={vi.fn()}
				onApproveEscalation={vi.fn()}
				onAbortEscalation={vi.fn()}
				onDismiss={onDismiss}
			/>
		);
		fireEvent.click(screen.getByTestId('banner-dismiss'));
		expect(onDismiss).toHaveBeenCalledTimes(1);
	});

	it('renders single-click [Allow +25] and [Stop Chain] for Tier 1 chain cap hit', async () => {
		const onApprove = vi.fn().mockResolvedValue({ ok: true });
		const onAbort = vi.fn().mockResolvedValue({ ok: true });
		const esc = makeEscalation();

		render(
			<CueRuntimeAlertBanner
				theme={mockTheme}
				escalations={[esc]}
				onInspectEscalations={vi.fn()}
				onApproveEscalation={onApprove}
				onAbortEscalation={onAbort}
				webDesktopOverride={false}
			/>
		);

		const banner = screen.getByTestId('cue-runtime-alert-banner');
		expect(banner).toHaveAttribute('role', 'status');
		expect(banner).toHaveAttribute('aria-live', 'polite');

		fireEvent.click(screen.getByTestId('banner-allow-plus-25'));
		await waitFor(() =>
			expect(onApprove).toHaveBeenCalledWith(
				expect.objectContaining({
					escalationId: 'esc-1',
					correlationToken: 'tok-123',
					overrideValue: { max_chain_runs: 50 },
				})
			)
		);

		fireEvent.click(screen.getByTestId('banner-stop-chain'));
		await waitFor(() =>
			expect(onAbort).toHaveBeenCalledWith(
				expect.objectContaining({
					escalationId: 'esc-1',
					correlationToken: 'tok-123',
				})
			)
		);
	});

	it('escalates to role="alert" + assertive aria-live on SusFactor fail-open and calls onSwitchFailClosed', async () => {
		const onSwitch = vi.fn().mockResolvedValue(undefined);
		render(
			<CueRuntimeAlertBanner
				theme={mockTheme}
				escalations={[]}
				susFactorFailOpen
				onInspectEscalations={vi.fn()}
				onApproveEscalation={vi.fn()}
				onAbortEscalation={vi.fn()}
				onSwitchFailClosed={onSwitch}
				webDesktopOverride={false}
			/>
		);

		const banner = screen.getByTestId('cue-runtime-alert-banner');
		expect(banner).toHaveAttribute('role', 'alert');
		expect(banner).toHaveAttribute('aria-live', 'assertive');

		fireEvent.click(screen.getByTestId('banner-switch-fail-closed'));
		await waitFor(() => expect(onSwitch).toHaveBeenCalledTimes(1));
	});

	it('continues Stop All after an individual abort failure and reports which runs failed', async () => {
		const onAbort = vi
			.fn()
			.mockResolvedValueOnce({ ok: true })
			.mockRejectedValueOnce(new Error('IPC timeout'))
			.mockResolvedValueOnce({ ok: true });
		const escA = makeEscalation({
			escalationId: 'esc-a',
			correlationToken: 'tok-a',
			tier: 3,
			subscriptionName: 'deploy-prod',
			policyId: 'cue.critical.unattended-full-access',
		});
		const escB = makeEscalation({
			escalationId: 'esc-b',
			correlationToken: 'tok-b',
			tier: 2,
			subscriptionName: 'pr-webhook',
			policyId: 'cue.risk.susfactor-bypass',
		});
		const escC = makeEscalation({
			escalationId: 'esc-c',
			correlationToken: 'tok-c',
			tier: 1,
			subscriptionName: 'ci-loop',
			policyId: 'cue.guard.chain-depth',
		});

		render(
			<CueRuntimeAlertBanner
				theme={mockTheme}
				escalations={[escC, escB, escA]}
				onInspectEscalations={vi.fn()}
				onApproveEscalation={vi.fn()}
				onAbortEscalation={onAbort}
				webDesktopOverride={false}
			/>
		);

		fireEvent.click(screen.getByTestId('banner-stop-all-paused'));
		await waitFor(() => {
			expect(onAbort).toHaveBeenCalledTimes(3);
			expect(onAbort).toHaveBeenNthCalledWith(
				1,
				expect.objectContaining({ escalationId: 'esc-a', correlationToken: 'tok-a' })
			);
			expect(onAbort).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({ escalationId: 'esc-b', correlationToken: 'tok-b' })
			);
			expect(onAbort).toHaveBeenNthCalledWith(
				3,
				expect.objectContaining({ escalationId: 'esc-c', correlationToken: 'tok-c' })
			);
		});
		expect(screen.getByText(/Could not stop "pr-webhook" \(IPC timeout\)/)).toBeInTheDocument();
	});

	it('identifies the target chain name on Allow +25 when higher-tier escalations occupy the headline', async () => {
		const onApprove = vi.fn().mockResolvedValue({ ok: true });
		const escA = makeEscalation({
			escalationId: 'esc-a',
			tier: 3,
			subscriptionName: 'deploy-prod',
			policyId: 'cue.critical.unattended-full-access',
		});
		const escB = makeEscalation({
			escalationId: 'esc-b',
			tier: 2,
			subscriptionName: 'pr-webhook',
			policyId: 'cue.risk.susfactor-bypass',
		});
		const escC = makeEscalation({
			escalationId: 'esc-c',
			correlationToken: 'tok-c',
			tier: 1,
			subscriptionName: 'nightly-chain',
			policyId: 'cue.guard.chain-depth',
		});

		render(
			<CueRuntimeAlertBanner
				theme={mockTheme}
				escalations={[escA, escB, escC]}
				onInspectEscalations={vi.fn()}
				onApproveEscalation={onApprove}
				onAbortEscalation={vi.fn()}
				webDesktopOverride={false}
			/>
		);

		const allowBtn = screen.getByTestId('banner-allow-plus-25');
		expect(allowBtn).toHaveTextContent('Allow +25 (nightly-chain)');
		fireEvent.click(allowBtn);
		await waitFor(() => {
			expect(onApprove).toHaveBeenCalledWith(
				expect.objectContaining({ escalationId: 'esc-c', correlationToken: 'tok-c' })
			);
		});
	});
});

describe('CueModalHeader', () => {
	it('keeps Safety and its capped count readable as selection and severity change', () => {
		const props = {
			setActiveTab: vi.fn(),
			isEnabled: true,
			toggling: false,
			handleToggle: vi.fn(),
			onOpenHelp: vi.fn(),
			onClose: vi.fn(),
			safetyAttentionCount: 104,
		};
		const { rerender } = render(
			<CueModalHeader {...props} theme={THEMES.dracula} activeTab="activity" />
		);
		const badge = screen.getByTestId('cue-safety-tab-badge');
		expect(badge).toHaveAccessibleName('104 open safety items');
		fireEvent.click(badge);
		expect(props.setActiveTab).toHaveBeenCalledWith('safety');

		for (const theme of Object.values(THEMES)) {
			for (const critical of [false, true]) {
				rerender(
					<CueModalHeader
						{...props}
						theme={theme}
						activeTab="safety"
						safetyAttentionCritical={critical}
					/>
				);
				const selected = screen.getByRole('tab', { selected: true });
				expect(selected).toContainElement(badge);
				for (const element of [selected, badge]) {
					const { color, backgroundColor } = getComputedStyle(element);
					const fg = cssColorToHex(color);
					const bg = cssColorToHex(backgroundColor);
					expect(fg).toBeTruthy();
					expect(bg).toBeTruthy();
					expect(contrastRatio(fg!, bg!), theme.id).toBeGreaterThanOrEqual(AA_CONTRAST);
				}
			}
		}
	});
});

describe('CueSafetyHeaderPill', () => {
	it('shows calm preset pill when clean, amber overrides pill when waivers active, and red pending pill', () => {
		const onOpenSafety = vi.fn();
		const onOpenEscalations = vi.fn();
		const { rerender } = render(
			<CueSafetyHeaderPill
				theme={mockTheme}
				presetLabel="Balanced"
				waivers={[]}
				escalations={[]}
				nowMs={NOW}
				onOpenSafety={onOpenSafety}
				onOpenEscalations={onOpenEscalations}
			/>
		);

		fireEvent.click(screen.getByTestId('cue-safety-preset-pill'));
		expect(onOpenSafety).toHaveBeenCalledTimes(1);

		const waiver: CueWaiverRecord = {
			waiverId: 'w1',
			receiptId: 'r1',
			policyId: 'cue.risk.outbound-webhook-target',
			tier: 2,
			scope: 'duration',
			managedPolicyRevision: null,
			actorSurface: 'desktop-ui',
			reason: 'test',
			confirmPhraseVerified: false,
			anchorKind: 'local-file',
			createdAt: NOW - 1000,
			expiresAt: NOW + 30 * 60_000,
			remainingUses: null,
			revokedAt: null,
		};

		rerender(
			<CueSafetyHeaderPill
				theme={mockTheme}
				presetLabel="Balanced"
				waivers={[waiver]}
				escalations={[makeEscalation()]}
				nowMs={NOW}
				onOpenSafety={onOpenSafety}
				onOpenEscalations={onOpenEscalations}
			/>
		);

		expect(screen.getByTestId('cue-safety-overrides-pill')).toHaveTextContent(
			'1 Active Override · 30m'
		);
		fireEvent.click(screen.getByTestId('cue-safety-pending-pill'));
		expect(onOpenEscalations).toHaveBeenCalledTimes(1);
	});
});

describe('ActivityLog statuses', () => {
	it('keeps run outcomes readable in the table, on hover and in expanded errors', () => {
		const log = (['failed', 'completed', 'stopped', 'gated'] as const).map(
			(status): CueRunResult => ({
				runId: status,
				sessionId: 's1',
				sessionName: 'Showcase',
				subscriptionName: 'review',
				event: {
					id: status,
					type: 'cli.trigger',
					timestamp: new Date(NOW).toISOString(),
					triggerName: 'review',
					payload: {},
				},
				status,
				stdout: '',
				stderr: status === 'failed' ? 'Report unavailable' : '',
				exitCode: status === 'failed' ? 1 : 0,
				durationMs: 45000,
				startedAt: new Date(NOW).toISOString(),
				endedAt: new Date(NOW + 45000).toISOString(),
			})
		);
		const props = {
			log,
			subscriptionPipelineMap: new Map(),
			searchQuery: '',
			setSearchQuery: vi.fn(),
			searchInputRef: { current: null },
		};
		const { rerender } = render(<ActivityLog {...props} theme={THEMES.dracula} />);
		fireEvent.click(screen.getByText(/failed ✗/));
		for (const theme of Object.values(THEMES)) {
			rerender(<ActivityLog {...props} theme={theme} />);
			const { bgActivity, bgMain } = theme.colors;
			const check = (element: HTMLElement, ...surfaces: string[]) => {
				const fg = cssColorToHex(getComputedStyle(element).color);
				expect(fg).toBeTruthy();
				for (const bg of surfaces) {
					expect(
						contrastRatio(fg!, bg),
						`${theme.id} ${element.textContent}`
					).toBeGreaterThanOrEqual(AA_CONTRAST);
				}
			};
			for (const label of [/failed ✗/, /completed in/, 'stopped', 'gated']) {
				check(screen.getByText(label), bgActivity, bgMain);
			}
			check(screen.getByText('1'), bgMain);
			check(screen.getByText('Errors'), bgMain);
			const message = screen.getByText('Report unavailable');
			const fill = cssColorToHex(getComputedStyle(message).backgroundColor);
			expect(fill).toBeTruthy();
			check(message, fill!);
		}
	});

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

	it('emits deduplicated non-intrusive toast with open-surface clickAction when CueModal is closed', () => {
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

		const esc = makeEscalation({ tier: 2, policyId: 'cue.risk.susfactor-bypass' });
		act(() => {
			capturedOpened!(esc);
			// Duplicate within 60s coalesced
			capturedOpened!(esc);
		});

		expect(notifyToast).toHaveBeenCalledTimes(1);
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({
				color: 'red',
				clickAction: {
					kind: 'open-surface',
					surface: 'cue',
					tab: 'safety',
					escalationId: 'esc-1',
				},
			})
		);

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
