/**
 * Tests for useCuePolicy hook: initial IPC load, live escalation subscriptions,
 * error surfacing, and conditional 1-second TTL ticker.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { CuePendingEscalationSummary } from '../../../../shared/cue/policy-contracts';
import type { CueEscalationResolvedEvent } from '../../../../main/preload/cuePolicy';
import type { CueLogPayload } from '../../../../shared/cue-log-types';
import { useCuePolicy } from '../../../../renderer/hooks/cue/useCuePolicy';

const SCREEN_STATUS = {
	injection: { state: 'ready', detail: 'Runs on every installed classifier.' },
	susFactor: { enabledAgents: 0, required: false, failMode: 'open' },
};

describe('useCuePolicy', () => {
	let escalationOpenedCb: ((esc: CuePendingEscalationSummary) => void) | null = null;
	let escalationResolvedCb: ((evt: CueEscalationResolvedEvent) => void) | null = null;
	let activityUpdateCb: ((payload: CueLogPayload) => void) | null = null;

	const mockPolicyApi = {
		getPreset: vi.fn(),
		listRules: vi.fn(),
		listWaivers: vi.fn(),
		listEscalations: vi.fn(),
		listAudit: vi.fn(),
		evaluateConfig: vi.fn(),
		setPreset: vi.fn(),
		grantTier1Waiver: vi.fn(),
		grantWaiver: vi.fn(),
		batchGrantWaivers: vi.fn(),
		revokeWaiver: vi.fn(),
		revokeAllWaivers: vi.fn(),
		approveEscalation: vi.fn(),
		abortEscalation: vi.fn(),
		onEscalationOpened: vi.fn((cb: (esc: CuePendingEscalationSummary) => void) => {
			escalationOpenedCb = cb;
			return () => {
				escalationOpenedCb = null;
			};
		}),
		onEscalationResolved: vi.fn((cb: (evt: CueEscalationResolvedEvent) => void) => {
			escalationResolvedCb = cb;
			return () => {
				escalationResolvedCb = null;
			};
		}),
	};

	const mockSusFactorApi = {
		listBlocks: vi.fn(),
		allowBlock: vi.fn(),
		dismissBlock: vi.fn(),
	};

	const mockCueApi = {
		getScreenStatus: vi.fn(),
		onActivityUpdate: vi.fn((cb: (payload: CueLogPayload) => void) => {
			activityUpdateCb = cb;
			return () => {
				activityUpdateCb = null;
			};
		}),
	};

	beforeEach(() => {
		vi.clearAllMocks();
		escalationOpenedCb = null;
		escalationResolvedCb = null;
		activityUpdateCb = null;

		mockPolicyApi.getPreset.mockResolvedValue({
			preset: 'balanced',
			requestedPreset: 'balanced',
			enterpriseMaxPreset: 'power-user',
			clamped: false,
			config: { label: 'Balanced' },
			managedPolicyRevision: null,
		});
		mockPolicyApi.listRules.mockResolvedValue([]);
		mockPolicyApi.listWaivers.mockResolvedValue([]);
		mockPolicyApi.listEscalations.mockResolvedValue([]);
		mockPolicyApi.listAudit.mockResolvedValue({ events: [], nextCursor: null });
		mockSusFactorApi.listBlocks.mockResolvedValue([]);
		mockCueApi.getScreenStatus.mockResolvedValue(SCREEN_STATUS);

		(window as unknown as Record<string, unknown>).maestro = {
			...(window.maestro ?? {}),
			cue: mockCueApi,
			cuePolicy: mockPolicyApi,
			cueSusFactor: mockSusFactorApi,
		};
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('loads initial policy state and reacts to live escalationOpened / escalationResolved / policyEscalation events', async () => {
		const { result } = renderHook(() => useCuePolicy());

		await waitFor(() => {
			expect(result.current.loading).toBe(false);
		});
		expect(result.current.presetState?.preset).toBe('balanced');
		expect(result.current.escalations).toEqual([]);

		const incoming: CuePendingEscalationSummary = {
			escalationId: 'esc-live-1',
			correlationToken: 'tok-live-1',
			policyId: 'cue.risk.susfactor-bypass',
			tier: 2,
			chokePoint: 'trigger-admit',
			sessionId: 'sess-1',
			subscriptionName: 'pr-triage',
			status: 'pending',
			createdAt: Date.now(),
			expiresAt: Date.now() + 60_000,
			violation: {
				policyId: 'cue.risk.susfactor-bypass',
				tier: 2,
				outcome: 'escalate',
				code: 'CUE_POLICY_BLOCKED',
				message: 'SusFactor flagged PR.',
				overridable: true,
				allowedScopes: ['once'],
				maxDurationMs: null,
				requireConfirmPhrase: false,
				requireReason: false,
				enterpriseLocked: false,
				blastRadius: {
					summary: 'PR #418',
					affectedAgents: ['agent-1'],
					affectedSubscriptions: ['pr-triage'],
				},
				remediation: { summary: 'Review SusFactor block.' },
			},
		};

		act(() => {
			escalationOpenedCb?.(incoming);
		});
		expect(result.current.escalations).toHaveLength(1);
		expect(result.current.escalations[0].escalationId).toBe('esc-live-1');

		act(() => {
			activityUpdateCb?.({
				type: 'policyEscalation',
				escalation: { ...incoming, escalationId: 'esc-live-2' },
			});
		});
		expect(result.current.escalations).toHaveLength(2);

		act(() => {
			escalationResolvedCb?.({
				escalationId: 'esc-live-1',
				status: 'approved',
				policyReceiptId: 'rcpt-123',
			});
		});
		expect(result.current.resolvedEscalations['esc-live-1']).toEqual({
			escalationId: 'esc-live-1',
			status: 'approved',
			policyReceiptId: 'rcpt-123',
		});
	});

	it('surfaces IPC ledger errors instead of silently masking as empty overrides', async () => {
		mockPolicyApi.listWaivers.mockRejectedValueOnce(new Error('Policy receipt ledger locked'));

		const { result } = renderHook(() => useCuePolicy());

		await waitFor(() => {
			expect(result.current.loading).toBe(false);
		});
		expect(result.current.error).toBe('Policy receipt ledger locked');
	});

	it('reconciles live escalationOpened events arriving while refresh() is in flight without dropping them or hiding initial-load escalations', async () => {
		let resolveListEscalations: ((list: CuePendingEscalationSummary[]) => void) | null = null;
		mockPolicyApi.listEscalations.mockImplementationOnce(
			() =>
				new Promise<CuePendingEscalationSummary[]>((resolve) => {
					resolveListEscalations = resolve;
				})
		);

		const makeEsc = (id: string): CuePendingEscalationSummary => ({
			escalationId: id,
			correlationToken: `tok-${id}`,
			policyId: 'cue.risk.susfactor-bypass',
			tier: 2,
			chokePoint: 'trigger-admit',
			sessionId: 'sess-1',
			subscriptionName: `sub-${id}`,
			status: 'pending',
			createdAt: Date.now(),
			expiresAt: Date.now() + 60_000,
			violation: {
				policyId: 'cue.risk.susfactor-bypass',
				tier: 2,
				outcome: 'escalate',
				code: 'CUE_POLICY_BLOCKED',
				message: `Escalation ${id}`,
				overridable: true,
				allowedScopes: ['once'],
				maxDurationMs: null,
				requireConfirmPhrase: false,
				requireReason: false,
				enterpriseLocked: false,
				blastRadius: {
					summary: 'PR #418',
					affectedAgents: ['agent-1'],
					affectedSubscriptions: [`sub-${id}`],
				},
				remediation: { summary: 'Review SusFactor block.' },
			},
		});

		const { result } = renderHook(() => useCuePolicy());

		// Wait until subscriptions are attached while initial refresh() is still in flight
		await waitFor(() => {
			expect(escalationOpenedCb).toBeTruthy();
		});

		const liveEsc = makeEsc('esc-live-in-flight');
		act(() => {
			escalationOpenedCb?.(liveEsc);
		});
		expect(result.current.escalations.map((e) => e.escalationId)).toEqual(['esc-live-in-flight']);

		// Now the initial refresh snapshot resolves without liveEsc (predating it), containing only esc-initial
		const initialEsc = makeEsc('esc-initial');
		await act(async () => {
			resolveListEscalations!([initialEsc]);
		});

		await waitFor(() => {
			expect(result.current.loading).toBe(false);
		});

		// Both the live-opened escalation AND the initial-load escalation remain visible!
		const ids = result.current.escalations.map((e) => e.escalationId).sort();
		expect(ids).toEqual(['esc-initial', 'esc-live-in-flight']);
	});
});
