/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { buildSampleCrewGraph, useCrewStore } from '../../../../renderer/stores/crewStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import {
	activateNotification,
	openNotificationLink,
} from '../../../../renderer/services/notificationInbox';
import {
	applyCrewDraftPreamble,
	CrewSquadDraftPicker,
	stripCrewDraftPreamble,
} from '../../../../renderer/components/Crew/CrewSquadDraftPicker';
import {
	clearCrewWorkspaceHashCache,
	computeCrewWorkspaceHash,
} from '../../../../renderer/utils/crewWorkspaceHash';
import { CrewPushbackStrip } from '../../../../renderer/components/Crew/CrewPushbackStrip';
import { CrewPostureControls } from '../../../../renderer/components/Crew/CrewPostureControls';
import { CrewWatchdogBadge } from '../../../../renderer/components/Crew/CrewWatchdogBadge';
import type {
	CrewBurnAnomalyAlert,
	CrewLiveMeter,
	CrewPostureConfig,
	CrewPushbackItem,
} from '../../../../shared/crew/types';

const PHASE6_COMPONENT_FILES = [
	'src/renderer/components/Crew/CrewSquadDraftPicker.tsx',
	'src/renderer/components/Crew/CrewPushbackStrip.tsx',
	'src/renderer/components/Crew/CrewPostureControls.tsx',
	'src/renderer/components/Crew/CrewWatchdogBadge.tsx',
];

function makePushback(overrides: Partial<CrewPushbackItem> = {}): CrewPushbackItem {
	return {
		pushbackId: 'PB-101',
		taskId: 'flashmob:ws1:auth',
		effortId: 'auth-refresh',
		workspaceHash: 'ws1',
		workspaceLabel: 'maestro',
		personaId: 'edgelord',
		severity: 'critical',
		safeGateHardBlock: false,
		title: 'edgelord pushback (auth #14)',
		askSummary: 'JWT refresh rotation lacks replay invalidation.',
		recommendedCall: 'Approve block or document override rationale.',
		status: 'open',
		resolutionReason: null,
		resolutionSource: null,
		createdAtMs: 1_750_000_000_000,
		resolvedAtMs: null,
		...overrides,
	};
}

function makeMeter(overrides: Partial<CrewLiveMeter> = {}): CrewLiveMeter {
	return {
		runOrSliceKey: 'slice-1',
		personaId: 'neckbeard',
		workspaceId: 'ws1',
		kTurns: 4,
		elapsedActiveMs: 120_000,
		observedBillableTokens: 48_000,
		billableTokensPerMin: 24_000,
		projectedNext3TurnsBillable: 84_000,
		pricingStatus: 'unpriced_model',
		estimatedCostUsd: null,
		observedCostUsd: null,
		costBurnRateUsdPerHr: null,
		projectedNext3TurnsCostUsd: null,
		updatedAtMs: 1_750_000_000_000,
		...overrides,
	};
}

function makeAlert(overrides: Partial<CrewBurnAnomalyAlert> = {}): CrewBurnAnomalyAlert {
	const meter = overrides.meter ?? makeMeter();
	return {
		alertId: 'wd_1',
		runOrSliceKey: meter.runOrSliceKey,
		personaId: meter.personaId,
		workspaceId: meter.workspaceId,
		severity: 'critical',
		triggeredRules: ['inv_llm_07_retry_loop'],
		invLlm07Reason: 'INV-LLM-07 retry loop: attempt 4 exceeded max 3 attempts with 0.0 VV',
		baselineN: 24,
		baselineP50Billable: 10_000,
		baselineEffectiveIqr: 5_000,
		iqrThresholdBillable: 25_000,
		p95ThresholdBillable: 35_000,
		observedTurnBillable: 48_000,
		attemptCount: 4,
		stallDurationMs: null,
		meter,
		acknowledged: false,
		emittedAtMs: 1_750_000_000_000,
		...overrides,
	};
}

describe('CP-07-04: Phase 6 Control Loop & Watchdog UI', () => {
	beforeEach(() => {
		useCrewStore.setState({
			activeDraft: null,
			draftLoading: false,
			draftError: null,
			pushbacks: [],
			lastPushbackReceipt: null,
			posture: null,
			meterSnapshot: null,
		});
		useSettingsStore.setState((state) => ({
			encoreFeatures: { ...state.encoreFeatures, crew: false },
		}));
	});

	it('has zero hardcoded hex colors and zero dangerouslySetInnerHTML across all Phase 6 Crew components', () => {
		const hexRe = /#[0-9a-fA-F]{3,8}\b/;
		for (const relPath of PHASE6_COMPONENT_FILES) {
			const fullPath = path.resolve(process.cwd(), relPath);
			const source = fs.readFileSync(fullPath, 'utf8');
			expect(hexRe.test(source), `Found hardcoded hex color in ${relPath}`).toBe(false);
			expect(
				source.includes('dangerouslySetInnerHTML'),
				`Found dangerouslySetInnerHTML in ${relPath}`
			).toBe(false);
		}
	});

	it('registers unique MODAL_PRIORITIES (CREW_DRAFT_POPOVER=146, CREW_PROMPT_DRAFT_POPOVER=726 > PROMPT_COMPOSER=725)', () => {
		expect(MODAL_PRIORITIES.CREW_DRAFT_POPOVER).toBe(146);
		expect(MODAL_PRIORITIES.CREW_PROMPT_DRAFT_POPOVER).toBe(726);
		expect(MODAL_PRIORITIES.CREW_PROMPT_DRAFT_POPOVER).toBeGreaterThan(
			MODAL_PRIORITIES.PROMPT_COMPOSER
		);

		const values = Object.values(MODAL_PRIORITIES);
		expect(values.filter((v) => v === 146)).toHaveLength(1);
		expect(values.filter((v) => v === 726)).toHaveLength(1);
	});

	it('enforces Encore gating on ToolbarControls and BatchRunnerModal surfaces and attaches Crew squad seamlessly (hiding raw prompt editor unless Power User Mode is enabled)', async () => {
		// Off by default => renders nothing on both toolbar and batch-section
		const offToolbar = render(<CrewSquadDraftPicker theme={mockTheme} surface="toolbar" />);
		expect(offToolbar.container.firstChild).toBeNull();
		offToolbar.unmount();

		const offBatch = render(<CrewSquadDraftPicker theme={mockTheme} surface="batch-section" />);
		expect(offBatch.container.firstChild).toBeNull();
		offBatch.unmount();

		// Turn Crew Encore on
		act(() => {
			useSettingsStore.setState((state) => ({
				encoreFeatures: { ...state.encoreFeatures, crew: true },
			}));
		});

		const applied: string[] = [];
		render(
			<LayerStackProvider>
				<CrewSquadDraftPicker
					theme={mockTheme}
					surface="toolbar"
					onApplyPreamble={(p) => applied.push(p)}
				/>
			</LayerStackProvider>
		);

		fireEvent.click(screen.getByTestId('crew-draft-pill-toolbar'));
		fireEvent.click(screen.getByTestId('crew-draft-preset-founding-5'));

		await waitFor(() => {
			expect(screen.getByTestId('crew-draft-weight-badge')).toBeTruthy();
		});

		// Normal mode hides raw prompt textareas and attaches seamlessly on send
		expect(screen.queryByTestId('crew-draft-preamble-preview')).toBeNull();
		expect(screen.getByTestId('crew-draft-power-user-link')).toBeTruthy();
		expect(screen.getByTestId('crew-draft-weight-badge').textContent).toContain(
			'Estimated Relative Weight:'
		);

		// Power User Mode exposes the read-only preview inside the popover
		act(() => {
			useCrewStore.setState((state) => ({
				settings: {
					...(state.settings ?? ({} as never)),
					powerUserMode: true,
					customDraftDirectiveTemplate: null,
				},
			}));
		});
		expect(screen.getByTestId('crew-draft-preamble-preview').textContent).toContain(
			'[CREW-DRAFT preset=founding-5'
		);

		fireEvent.click(screen.getByTestId('crew-draft-apply-btn'));
		expect(applied).toHaveLength(1);
		expect(applied[0]).toContain('[CREW-DRAFT ');

		// BatchRunnerModal collapsible section renders when Crew is enabled
		render(<CrewSquadDraftPicker theme={mockTheme} surface="batch-section" />);
		expect(screen.getByTestId('crew-batch-squad-section')).toBeTruthy();

		// Phone ComposerOptionsSheet PhoneSheetRows surface renders cleanly
		render(<CrewSquadDraftPicker theme={mockTheme} surface="phone-sheet" />);
		expect(screen.getByTestId('crew-draft-phone-section')).toBeTruthy();

		// Preamble helper round-trip
		const combined = applyCrewDraftPreamble('Build feature X', applied[0]);
		expect(combined.startsWith('[CREW-DRAFT ')).toBe(true);
		expect(stripCrewDraftPreamble(combined)).toBe('Build feature X');
	});

	it('supports Auto squad selection so Crew analyzes the prompt and dynamically picks the minimal team', async () => {
		act(() => {
			useSettingsStore.setState((state) => ({
				encoreFeatures: { ...state.encoreFeatures, crew: true },
			}));
			useCrewStore.setState((state) => ({
				settings: {
					...(state.settings ?? ({} as never)),
					powerUserMode: true,
					customDraftDirectiveTemplate: null,
				},
			}));
		});

		const applied: string[] = [];
		render(
			<LayerStackProvider>
				<CrewSquadDraftPicker
					theme={mockTheme}
					surface="toolbar"
					onApplyPreamble={(p) => applied.push(p)}
				/>
			</LayerStackProvider>
		);

		fireEvent.click(screen.getByTestId('crew-draft-pill-toolbar'));
		fireEvent.click(screen.getByTestId('crew-draft-preset-auto'));

		await waitFor(() => {
			expect(screen.getByTestId('crew-draft-auto-summary')).toBeTruthy();
		});

		expect(screen.getByTestId('crew-draft-pill-toolbar').textContent).toContain('Crew: Auto');
		expect(screen.queryByTestId('crew-draft-lineup-chips')).toBeNull();
		expect(screen.getByTestId('crew-draft-preamble-preview').textContent).toContain(
			'[CREW-DRAFT preset=auto personas=auto'
		);

		fireEvent.click(screen.getByTestId('crew-draft-apply-btn'));
		expect(applied).toHaveLength(1);
		expect(applied[0]).toContain('dynamically select and lazily load');

		const combined = applyCrewDraftPreamble('Refactor the auth flow', applied[0]);
		expect(stripCrewDraftPreamble(combined)).toBe('Refactor the auth flow');
	});

	it('renders zero steady-state height when 0 open pushbacks, locks Override on safeGateHardBlock, and submits non-SafeGate Override with reason', async () => {
		const onResolve = vi.fn(async (req) => ({
			ok: true,
			journalId: 'dec_1',
			pushbackId: req.pushbackId,
			action: req.action,
			status: req.action === 'approve' ? ('approved' as const) : ('overridden' as const),
			persistedTo: 'maestro_local_journal' as const,
			crewCliSynced: false,
			cliExitCode: null,
			reasonRedacted: req.reason ?? null,
			actor: 'human-desktop',
			resolvedAtMs: 1_750_000_000_000,
			item: null,
		}));

		// 0 open pushbacks => null (0px steady-state height)
		const { container: emptyContainer } = render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[]}
				resolvingPushbackId={null}
				onResolve={onResolve}
			/>
		);
		expect(emptyContainer.firstChild).toBeNull();

		// SafeGate hard-block => Override locked/hidden, Approve still available
		const { unmount } = render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[makePushback({ safeGateHardBlock: true, severity: 'hard-block' })]}
				resolvingPushbackId={null}
				onResolve={onResolve}
			/>
		);
		expect(screen.getByTestId('crew-pushback-safegate-badge')).toBeTruthy();
		expect(screen.getByTestId('crew-pushback-override-locked-note')).toBeTruthy();
		expect(screen.queryByTestId('crew-pushback-override-toggle')).toBeNull();
		fireEvent.click(screen.getByTestId('crew-pushback-approve-btn'));
		await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
		unmount();

		// Non-SafeGate card => inline Override requires non-empty reason
		render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[makePushback({ pushbackId: 'PB-102', safeGateHardBlock: false })]}
				resolvingPushbackId={null}
				onResolve={onResolve}
			/>
		);
		fireEvent.click(screen.getByTestId('crew-pushback-override-toggle'));
		const confirmBtn = screen.getByTestId('crew-pushback-override-confirm') as HTMLButtonElement;
		expect(confirmBtn.disabled).toBe(true);

		fireEvent.change(screen.getByTestId('crew-pushback-override-input'), {
			target: { value: 'Ship behind feature flag for beta' },
		});
		expect(confirmBtn.disabled).toBe(false);
		fireEvent.click(confirmBtn);

		await waitFor(() =>
			expect(onResolve).toHaveBeenCalledWith(
				expect.objectContaining({
					pushbackId: 'PB-102',
					action: 'override',
					reason: 'Ship behind feature flag for beta',
				})
			)
		);
	});

	it('renders [crew-meter] null-USD cleanly as "Unpriced model" (never $0.00) with Inspect & Dismiss actions', () => {
		const onAck = vi.fn();
		const alert = makeAlert();

		render(
			<CrewWatchdogBadge
				theme={mockTheme}
				colorBlindMode={false}
				meters={[alert.meter]}
				alerts={[alert]}
				onAcknowledge={onAck}
			/>
		);

		const costLabel = screen.getByTestId('crew-meter-cost-label');
		expect(costLabel.textContent).toBe('Unpriced model');
		expect(costLabel.textContent).not.toContain('$0.00');

		fireEvent.click(screen.getByTestId('crew-watchdog-inspect-btn'));
		expect(screen.getByTestId('crew-watchdog-inspect-panel').textContent).toContain(
			'Unpriced model'
		);

		fireEvent.click(screen.getByTestId('crew-watchdog-ack-btn'));
		expect(onAck).toHaveBeenCalledWith(alert);
	});

	it('requires inline confirmation in CrewPostureControls when escalating Autonomy above critical-only (autopilot)', async () => {
		const initialPosture: CrewPostureConfig = {
			workspaceId: 'ws-1',
			rigor: 'full',
			autonomy: 'critical-only',
			personaRigorOverrides: {},
			persistenceTarget: 'maestro-cache',
			source: 'default',
			updatedAtMs: null,
			updatedBy: null,
		};
		const onUpdatePosture = vi.fn(async (req) => ({
			...initialPosture,
			...(req.rigor ? { rigor: req.rigor } : {}),
			...(req.autonomy ? { autonomy: req.autonomy } : {}),
		}));

		render(
			<CrewPostureControls
				theme={mockTheme}
				colorBlindMode={false}
				posture={initialPosture}
				variant="panel"
				onUpdatePosture={onUpdatePosture}
			/>
		);

		// Click Autopilot -> must NOT mutate immediately; shows inline confirmation
		fireEvent.click(screen.getByTestId('crew-settings-autonomy-control-autopilot'));
		expect(onUpdatePosture).not.toHaveBeenCalled();
		expect(screen.getByTestId('crew-posture-autonomy-confirm')).toBeTruthy();

		// Confirm escalation
		fireEvent.click(screen.getByTestId('crew-posture-autonomy-confirm-btn'));
		await waitFor(() =>
			expect(onUpdatePosture).toHaveBeenCalledWith(
				expect.objectContaining({ autonomy: 'autopilot', confirmedEscalation: true })
			)
		);

		// Rigor Off also requires inline confirmation before committing
		fireEvent.click(screen.getByTestId('crew-settings-rigor-control-off'));
		expect(onUpdatePosture).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId('crew-posture-rigor-off-confirm')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-posture-rigor-off-confirm-btn'));
		await waitFor(() =>
			expect(onUpdatePosture).toHaveBeenCalledWith(expect.objectContaining({ rigor: 'off' }))
		);
	});

	it('propagates batch-section persona customization and preamble edits, enforces <= 8 persona cap, and resets pushback override form on pager switch', async () => {
		act(() => {
			useSettingsStore.setState((state) => ({
				encoreFeatures: { ...state.encoreFeatures, crew: true },
			}));
		});

		const applied: string[] = [];
		const batch = render(
			<CrewSquadDraftPicker
				theme={mockTheme}
				surface="batch-section"
				onApplyPreamble={(p) => applied.push(p)}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-batch-squad-toggle'));
		fireEvent.click(screen.getByTestId('crew-draft-preset-all'));
		await waitFor(() => expect(applied.length).toBeGreaterThanOrEqual(1));

		// Expand custom persona list: preset 'all' has 8 personas (the cap), so a 9th persona is disabled
		fireEvent.click(screen.getByTestId('crew-draft-customize-toggle'));
		const storyBtn = screen.getByTestId('crew-draft-persona-storyteller') as HTMLButtonElement;
		expect(storyBtn.disabled).toBe(true);

		// Removing one persona unlocks the 9th and propagates the updated preamble immediately in batch-section
		fireEvent.click(screen.getByTestId('crew-draft-persona-measureup'));
		await waitFor(() => expect(applied.length).toBeGreaterThanOrEqual(2));
		expect(storyBtn.disabled).toBe(false);

		// Remove clears the active draft seamlessly
		fireEvent.click(screen.getByTestId('crew-draft-remove-preamble'));
		expect(useCrewStore.getState().activeDraft).toBeNull();
		batch.unmount();

		// Pushback pager switch resets inline override state + local-journal notice exposes Open Setup & dismiss
		const onOpenSetup = vi.fn();
		const pb1 = makePushback({ pushbackId: 'PB-201', safeGateHardBlock: false });
		const pb2 = makePushback({
			pushbackId: 'PB-202',
			safeGateHardBlock: true,
			severity: 'hard-block',
		});
		const strip = render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[pb1, pb2]}
				resolvingPushbackId={null}
				onResolve={vi.fn(async () => null)}
				onOpenSetup={onOpenSetup}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-pushback-override-toggle'));
		expect(screen.getByTestId('crew-pushback-override-form')).toBeTruthy();
		fireEvent.click(screen.getByLabelText('Next pushback'));
		expect(screen.queryByTestId('crew-pushback-override-form')).toBeNull();
		expect(screen.getByTestId('crew-pushback-override-locked-note')).toBeTruthy();

		// Re-render with 0 open pushbacks + local journal receipt -> shows notice, Open Setup, and dismisses to null
		strip.rerender(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[]}
				resolvingPushbackId={null}
				lastReceipt={{
					ok: true,
					journalId: 'dec_offline_1',
					pushbackId: 'PB-201',
					action: 'approve',
					status: 'approved',
					persistedTo: 'maestro_local_journal',
					crewCliSynced: false,
					cliExitCode: null,
					reasonRedacted: null,
					actor: 'human-desktop',
					resolvedAtMs: 1_750_000_000_001,
					item: null,
				}}
				onResolve={vi.fn(async () => null)}
				onOpenSetup={onOpenSetup}
			/>
		);
		expect(screen.getByTestId('crew-pushback-local-journal-notice')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-pushback-open-setup'));
		expect(onOpenSetup).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByTestId('crew-pushback-dismiss-journal-notice'));
		expect(strip.container.firstChild).toBeNull();
	});

	it('flips blocked UML node optimistically on resolvePushback, renders compact Watchdog pill cleanly, and deep-links Notification Center pushbacks to Crew Stage', async () => {
		// Optimistic UML node flip in crewStore
		const graph = buildSampleCrewGraph();
		graph.nodes = graph.nodes.map((n) =>
			n.personaId === 'edgelord' ? { ...n, status: 'blocked' as const } : n
		);
		useCrewStore.setState({
			graph,
			pushbacks: [
				makePushback({ pushbackId: 'PB-301', personaId: 'edgelord', taskId: graph.taskId }),
			],
		});

		const origWindowMaestro = (window as unknown as { maestro?: unknown }).maestro;
		(window as unknown as { maestro: unknown }).maestro = {
			...(typeof origWindowMaestro === 'object' && origWindowMaestro ? origWindowMaestro : {}),
			crew: {
				resolvePushback: vi.fn(
					async (req: { pushbackId: string; action: 'approve' | 'override' }) => ({
						ok: true,
						journalId: 'dec_301',
						pushbackId: req.pushbackId,
						action: req.action,
						status: 'approved',
						persistedTo: 'crew_cli',
						crewCliSynced: true,
						cliExitCode: 0,
						reasonRedacted: null,
						actor: 'human-desktop',
						resolvedAtMs: 1_750_000_000_000,
						item: null,
					})
				),
			},
		};

		try {
			await useCrewStore.getState().resolvePushback({
				pushbackId: 'PB-301',
				action: 'approve',
				expectedStatus: 'open',
				personaId: 'edgelord',
			});
			const updatedNode = useCrewStore
				.getState()
				.graph?.nodes.find((n) => n.personaId === 'edgelord');
			expect(updatedNode?.status).toBe('verified');
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = origWindowMaestro;
		}

		// Compact Watchdog badge: null when empty, "Unpriced model" when unpriced meter without alerts
		const emptyBadge = render(
			<CrewWatchdogBadge theme={mockTheme} colorBlindMode={false} meters={[]} alerts={[]} compact />
		);
		expect(emptyBadge.container.firstChild).toBeNull();
		emptyBadge.unmount();

		const compactUnpriced = render(
			<CrewWatchdogBadge
				theme={mockTheme}
				colorBlindMode={false}
				meters={[makeMeter({ estimatedCostUsd: null })]}
				alerts={[]}
				compact
			/>
		);
		expect(screen.getByTestId('crew-watchdog-badge-compact').textContent).toBe('Unpriced model');
		compactUnpriced.unmount();

		// Notification Center mirror deep-link via both activateNotification and openNotificationLink
		useCrewStore.setState({ activeTab: 'roster', focusedPushbackId: null });
		useNotificationStore.setState({ notificationCenterOpen: true });
		useModalStore.getState().closeModal('crewHq');

		const record = {
			id: 'crew-pushback-PB-404',
			color: 'orange' as const,
			title: 'Crew Pushback: edgelord',
			message: 'JWT replay check missing',
			timestamp: 1_750_000_000_000,
			read: false,
			actionUrl: 'maestro://crew/stage?pushback=PB-404',
			actionLabel: 'Review Pushback',
		};
		const activated = await activateNotification(record);
		expect(activated).toBe(true);
		expect(useCrewStore.getState().activeTab).toBe('stage');
		expect(useCrewStore.getState().focusedPushbackId).toBe('PB-404');
		expect(useNotificationStore.getState().notificationCenterOpen).toBe(false);
		expect(useModalStore.getState().modals.get('crewHq')?.open).toBe(true);

		useCrewStore.setState({ activeTab: 'watercooler', focusedPushbackId: null });
		openNotificationLink({ ...record, actionUrl: 'maestro://crew/stage?pushback=PB-405' });
		expect(useCrewStore.getState().activeTab).toBe('stage');
		expect(useCrewStore.getState().focusedPushbackId).toBe('PB-405');
	});

	it('prevents cleared or superseded draftSquad replies from restoring activeDraft and isolates batch drafts', async () => {
		act(() => {
			useSettingsStore.setState((state) => ({
				encoreFeatures: { ...state.encoreFeatures, crew: true },
			}));
		});

		let resolveDraft: ((value: unknown) => void) | null = null;
		const origWindowMaestro = (window as unknown as { maestro?: unknown }).maestro;
		(window as unknown as { maestro: unknown }).maestro = {
			...(typeof origWindowMaestro === 'object' && origWindowMaestro ? origWindowMaestro : {}),
			crew: {
				draftSquad: vi.fn(
					() =>
						new Promise((resolve) => {
							resolveDraft = resolve;
						})
				),
			},
		};

		try {
			const onApply = vi.fn();
			const toolbar = render(
				<LayerStackProvider>
					<CrewSquadDraftPicker theme={mockTheme} surface="toolbar" onApplyPreamble={onApply} />
				</LayerStackProvider>
			);
			fireEvent.click(screen.getByTestId('crew-draft-pill-toolbar'));
			fireEvent.click(screen.getByTestId('crew-draft-preset-founding-5'));
			// Click Off while draftSquad is still in flight
			fireEvent.click(screen.getByTestId('crew-draft-preset-off'));

			resolveDraft?.({
				presetId: 'founding-5',
				personas: ['rainmaker', 'edgelord'],
				preamble: '[CREW-DRAFT preset=founding-5]',
				autonomy: 'critical-only',
				verificationMode: 'full_3_gate_flashmob',
				expectedWaves: 1,
				targetMode: 'composer',
				generatedAtMs: Date.now(),
				weightEstimate: {
					label: 'Estimated Relative Weight',
					relativeWeight: 2.0,
					weightTier: 'moderate',
					confidence: 'heuristic_prior',
					verificationMode: 'full_3_gate_flashmob',
					verificationMultiplier: 1.35,
					expectedWaves: 1,
					waveMultiplier: 1,
					historicalMedianTokensPerSlice: null,
					personas: [],
					historicalCostBandNote: null,
					disclaimer: 'Prior',
				},
			});
			await Promise.resolve();
			await Promise.resolve();

			expect(useCrewStore.getState().activeDraft).toBeNull();
			expect(onApply).not.toHaveBeenCalled();
			toolbar.unmount();

			// Isolated batch picker never mutates shared composer activeDraft
			(window as unknown as { maestro: unknown }).maestro = origWindowMaestro;
			const onDraftChange = vi.fn();
			const isolatedBatch = render(
				<CrewSquadDraftPicker
					theme={mockTheme}
					surface="batch-section"
					isolated
					onDraftChange={onDraftChange}
				/>
			);
			fireEvent.click(screen.getByTestId('crew-batch-squad-toggle'));
			fireEvent.click(screen.getByTestId('crew-draft-preset-fast-spike'));
			await waitFor(() => expect(onDraftChange).toHaveBeenCalled());
			expect(useCrewStore.getState().activeDraft).toBeNull();
			isolatedBatch.unmount();
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = origWindowMaestro;
		}
	});

	it('binds isolated and shared CrewSquadDraftPicker requests to the target workspace, invalidates on scope switch, and exposes pending state', async () => {
		act(() => {
			useSettingsStore.setState((state) => ({
				encoreFeatures: { ...state.encoreFeatures, crew: true },
			}));
			useCrewStore.setState({ workspaceHash: 'ws-stale-a' });
		});

		let resolveDraft: ((value: unknown) => void) | null = null;
		const draftSquadMock = vi.fn(
			() =>
				new Promise((resolve) => {
					resolveDraft = resolve;
				})
		);
		const origWindowMaestro = (window as unknown as { maestro?: unknown }).maestro;
		(window as unknown as { maestro: unknown }).maestro = {
			...(typeof origWindowMaestro === 'object' && origWindowMaestro ? origWindowMaestro : {}),
			crew: {
				draftSquad: draftSquadMock,
			},
		};

		const makeDraftReply = (workspaceHash: string) => ({
			presetId: 'fast-spike' as const,
			personas: ['neckbeard', 'edgelord'],
			preamble: `[CREW-DRAFT preset=fast-spike ws=${workspaceHash}]`,
			autonomy: 'critical-only' as const,
			verificationMode: 'single_verifier' as const,
			expectedWaves: 1,
			targetMode: 'autorun' as const,
			workspaceHash,
			generatedAtMs: Date.now(),
			weightEstimate: {
				label: 'Estimated Relative Weight' as const,
				relativeWeight: 1.8,
				weightTier: 'moderate' as const,
				confidence: 'heuristic_prior' as const,
				verificationMode: 'single_verifier' as const,
				verificationMultiplier: 1.15,
				expectedWaves: 1,
				waveMultiplier: 1,
				historicalMedianTokensPerSlice: null,
				personas: [],
				historicalCostBandNote: null,
				disclaimer: 'Prior',
			},
		});

		try {
			// 1. Isolated batch picker uses explicit target workspaceHash (never stale store hash),
			//    reports pending state immediately, and clears pending + draft when scope switches.
			const onDraftChange = vi.fn();
			const onPendingChange = vi.fn();
			const batch = render(
				<CrewSquadDraftPicker
					theme={mockTheme}
					surface="batch-section"
					isolated
					workspaceHash="ws-worktree-b"
					workspaceScopeKey="existing-open:wt-b"
					onDraftChange={onDraftChange}
					onPendingChange={onPendingChange}
				/>
			);

			fireEvent.click(screen.getByTestId('crew-batch-squad-toggle'));
			fireEvent.click(screen.getByTestId('crew-draft-preset-fast-spike'));

			await waitFor(() => expect(draftSquadMock).toHaveBeenCalledTimes(1));
			expect(draftSquadMock).toHaveBeenLastCalledWith(
				expect.objectContaining({
					workspaceHash: 'ws-worktree-b',
					presetId: 'fast-spike',
					targetMode: 'autorun',
				})
			);
			expect(onPendingChange).toHaveBeenCalledWith(true);

			// Switching worktree target while request is in flight invalidates pending draft immediately
			batch.rerender(
				<CrewSquadDraftPicker
					theme={mockTheme}
					surface="batch-section"
					isolated
					workspaceHash={null}
					workspacePath="/tmp/maestro-worktree-c"
					workspaceScopeKey="existing-closed:/tmp/maestro-worktree-c"
					onDraftChange={onDraftChange}
					onPendingChange={onPendingChange}
				/>
			);
			expect(onPendingChange).toHaveBeenLastCalledWith(false);
			expect(onDraftChange).toHaveBeenLastCalledWith(null);

			// Stale response from ws-worktree-b must be ignored after target switch
			resolveDraft?.(makeDraftReply('ws-worktree-b'));
			await Promise.resolve();
			await Promise.resolve();
			expect(onDraftChange).toHaveBeenLastCalledWith(null);

			// Selecting a preset when workspaceHash is null resolves from workspacePath before calling host
			const expectedHashC = await computeCrewWorkspaceHash('/tmp/maestro-worktree-c');
			fireEvent.click(screen.getByTestId('crew-draft-preset-fast-spike'));
			await waitFor(() => expect(draftSquadMock).toHaveBeenCalledTimes(2));
			expect(draftSquadMock).toHaveBeenLastCalledWith(
				expect.objectContaining({
					workspaceHash: expectedHashC,
					presetId: 'fast-spike',
				})
			);

			// Resolving clears pending state and publishes draft
			resolveDraft?.(makeDraftReply(expectedHashC ?? 'ws-c'));
			await waitFor(() =>
				expect(onDraftChange).toHaveBeenLastCalledWith(
					expect.objectContaining({ workspaceHash: expectedHashC ?? 'ws-c' })
				)
			);
			await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(false));
			batch.unmount();

			// 2. Shared composer picker clears stale activeDraft from workspace A and sends workspace B
			act(() => {
				useCrewStore.getState().setActiveDraft(makeDraftReply('ws-stale-a'));
			});
			expect(useCrewStore.getState().activeDraft?.workspaceHash).toBe('ws-stale-a');

			const composer = render(
				<LayerStackProvider>
					<CrewSquadDraftPicker
						theme={mockTheme}
						surface="toolbar"
						workspaceHash="ws-composer-b"
						workspaceScopeKey="sess-b::/repo/b"
					/>
				</LayerStackProvider>
			);

			await waitFor(() => expect(useCrewStore.getState().activeDraft).toBeNull());

			fireEvent.click(screen.getByTestId('crew-draft-pill-toolbar'));
			fireEvent.click(screen.getByTestId('crew-draft-preset-fast-spike'));
			await waitFor(() => expect(draftSquadMock).toHaveBeenCalledTimes(3));
			expect(draftSquadMock).toHaveBeenLastCalledWith(
				expect.objectContaining({
					workspaceHash: 'ws-composer-b',
					presetId: 'fast-spike',
					targetMode: 'composer',
				})
			);

			resolveDraft?.(makeDraftReply('ws-composer-b'));
			await waitFor(() =>
				expect(useCrewStore.getState().activeDraft?.workspaceHash).toBe('ws-composer-b')
			);

			// Switching composer session scope clears the active draft immediately
			composer.rerender(
				<LayerStackProvider>
					<CrewSquadDraftPicker
						theme={mockTheme}
						surface="toolbar"
						workspaceHash="ws-composer-c"
						workspaceScopeKey="sess-c::/repo/c"
					/>
				</LayerStackProvider>
			);
			await waitFor(() => expect(useCrewStore.getState().activeDraft).toBeNull());
			composer.unmount();

			// 3. Verify BatchRunnerModal and InputArea wire workspace scope and pending launch guards
			const batchSource = fs.readFileSync(
				path.resolve(process.cwd(), 'src/renderer/components/BatchRunnerModal.tsx'),
				'utf8'
			);
			expect(batchSource).toContain('onPendingChange={setBatchCrewDraftPending}');
			expect(batchSource).toContain('workspaceHash={batchTargetWorkspaceHash}');
			expect(batchSource).toContain('workspaceScopeKey={batchTargetScopeKey}');
			expect(batchSource).toContain('batchCrewDraftPending ||');

			const inputAreaSource = fs.readFileSync(
				path.resolve(process.cwd(), 'src/renderer/components/InputArea/InputArea.tsx'),
				'utf8'
			);
			expect(inputAreaSource).toContain('workspaceHash={composerWorkspaceHash}');
			expect(inputAreaSource).toContain('workspaceScopeKey={composerWorkspaceScopeKey}');
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = origWindowMaestro;
		}
	});

	it('returns null in read-only hosted mirror mode instead of presenting local pushbacks or journal notices', async () => {
		const onResolve = vi.fn(async () => null);
		const localPushback = makePushback({ pushbackId: 'PB-LOCAL-1' });
		const localReceipt = {
			ok: true,
			journalId: 'dec_local_1',
			pushbackId: 'PB-LOCAL-0',
			action: 'approve' as const,
			status: 'approved' as const,
			persistedTo: 'maestro_local_journal' as const,
			crewCliSynced: false,
			cliExitCode: null,
			reasonRedacted: null,
			actor: 'human-desktop',
			resolvedAtMs: 1_750_000_000_001,
			item: null,
		};

		const { container, rerender } = render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[localPushback]}
				resolvingPushbackId={null}
				lastReceipt={localReceipt}
				onResolve={onResolve}
				readOnly={true}
				readOnlyReason="Hosted on studio-mac (read-only mirror)."
			/>
		);

		expect(container.firstChild).toBeNull();
		expect(screen.queryByTestId('crew-pushback-strip')).toBeNull();
		expect(screen.queryByTestId('crew-pushback-local-journal-notice')).toBeNull();

		// Even with 0 open pushbacks and a local-journal receipt, readOnly mirror renders null
		rerender(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[]}
				resolvingPushbackId={null}
				lastReceipt={localReceipt}
				onResolve={onResolve}
				readOnly={true}
				readOnlyReason="Hosted on studio-mac (read-only mirror)."
			/>
		);
		expect(container.firstChild).toBeNull();

		// Switching back to local mode restores the strip and scopes async results to originating card
		let resolveCardA: ((val: unknown) => void) | null = null;
		const onResolveScoped = vi.fn(
			() =>
				new Promise((resolve) => {
					resolveCardA = resolve;
				})
		);
		const pbA = makePushback({ pushbackId: 'PB-A', title: 'Card A' });
		const pbB = makePushback({ pushbackId: 'PB-B', title: 'Card B' });
		rerender(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[pbA, pbB]}
				resolvingPushbackId={null}
				onResolve={onResolveScoped as never}
				readOnly={false}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-pushback-approve-btn'));
		fireEvent.click(screen.getByLabelText('Next pushback'));
		fireEvent.click(screen.getByTestId('crew-pushback-override-toggle'));
		fireEvent.change(screen.getByTestId('crew-pushback-override-input'), {
			target: { value: 'Card B rationale' },
		});

		await act(async () => {
			resolveCardA?.({
				ok: false,
				error: 'Card A failed',
			});
		});

		expect(screen.queryByTestId('crew-pushback-error')).toBeNull();
		expect((screen.getByTestId('crew-pushback-override-input') as HTMLInputElement).value).toBe(
			'Card B rationale'
		);
	});

	it('includes card workspaceHash in CrewPushbackStrip onResolve calls and guards CrewPostureControls against mismatched workspace posture', async () => {
		const onResolve = vi.fn(async () => ({
			ok: true,
			journalId: 'j-1',
			pushbackId: 'PB-WS-1',
			action: 'approve' as const,
			status: 'approved' as const,
			persistedTo: 'crew_cli' as const,
			crewCliSynced: true,
			cliExitCode: 0,
			reasonRedacted: null,
			actor: 'human-desktop',
			resolvedAtMs: 1_750_000_000_000,
			item: null,
		}));

		const pbWithWs = makePushback({
			pushbackId: 'PB-WS-1',
			workspaceHash: 'ws-card-999',
			safeGateHardBlock: false,
		});
		const strip = render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[pbWithWs]}
				resolvingPushbackId={null}
				onResolve={onResolve}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-pushback-approve-btn'));
		await waitFor(() =>
			expect(onResolve).toHaveBeenCalledWith(
				expect.objectContaining({
					pushbackId: 'PB-WS-1',
					action: 'approve',
					workspaceHash: 'ws-card-999',
				})
			)
		);

		fireEvent.click(screen.getByTestId('crew-pushback-override-toggle'));
		fireEvent.change(screen.getByTestId('crew-pushback-override-input'), {
			target: { value: 'Explicit override scoped to ws-card-999' },
		});
		fireEvent.click(screen.getByTestId('crew-pushback-override-confirm'));
		await waitFor(() =>
			expect(onResolve).toHaveBeenCalledWith(
				expect.objectContaining({
					pushbackId: 'PB-WS-1',
					action: 'override',
					workspaceHash: 'ws-card-999',
				})
			)
		);
		strip.unmount();

		// CrewPostureControls must NOT display or edit workspace A posture while workspace B is active
		const postureA: CrewPostureConfig = {
			workspaceId: 'ws-a',
			rigor: 'full',
			autonomy: 'critical-only',
			personaRigorOverrides: {},
			persistenceTarget: 'maestro-cache',
			source: 'override',
			updatedAtMs: 1_750_000_000_000,
			updatedBy: 'human',
		};
		const onUpdatePosture = vi.fn(async () => null);
		const onRetry = vi.fn(async () => null);

		act(() => {
			useCrewStore.setState({ workspaceHash: 'ws-b', postureLoading: false });
		});

		const postureView = render(
			<CrewPostureControls
				theme={mockTheme}
				colorBlindMode={false}
				posture={postureA}
				error="Failed to read workspace B posture"
				variant="panel"
				onUpdatePosture={onUpdatePosture}
				onRetry={onRetry}
			/>
		);

		expect(screen.queryByTestId('crew-settings-rigor-control')).toBeNull();
		expect(screen.getByTestId('crew-posture-loading-state')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-posture-retry-btn'));
		expect(onRetry).toHaveBeenCalledTimes(1);
		expect(onUpdatePosture).not.toHaveBeenCalled();
		postureView.unmount();

		// Verify PromptComposerModal and InputArea scope/invalidation wiring
		const inputAreaSource = fs.readFileSync(
			path.resolve(process.cwd(), 'src/renderer/components/InputArea/InputArea.tsx'),
			'utf8'
		);
		expect(inputAreaSource).not.toContain(
			'if (crewEnabled && useCrewStore.getState().activeDraft)'
		);
		const promptComposerSource = fs.readFileSync(
			path.resolve(process.cwd(), 'src/renderer/components/PromptComposerModal.tsx'),
			'utf8'
		);
		expect(promptComposerSource).toContain('workspaceHash: composerWorkspaceHash');
		expect(promptComposerSource).toContain('workspaceScopeKey: composerWorkspaceScopeKey');

		const batchSource = fs.readFileSync(
			path.resolve(process.cwd(), 'src/renderer/components/BatchRunnerModal.tsx'),
			'utf8'
		);
		expect(batchSource).toContain("worktreeTarget.mode === 'create-new'");
		expect(batchSource).not.toContain('batchTargetHostHash');
	});

	it('invalidates open Autopilot confirmation and blocks editing in CrewPostureControls while switching to an uncached workspace B', async () => {
		clearCrewWorkspaceHashCache();
		const hashA = await computeCrewWorkspaceHash('/repo/workspace-a');
		expect(hashA).toBeTruthy();

		const origDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
		let releaseHashB: (() => void) | null = null;
		const digestSpy = vi
			.spyOn(globalThis.crypto.subtle, 'digest')
			.mockImplementation(async (alg, data) => {
				const decoded = new TextDecoder().decode(data as BufferSource);
				if (decoded.includes('workspace-b-uncached')) {
					await new Promise<void>((resolve) => {
						releaseHashB = resolve;
					});
				}
				return origDigest(alg, data);
			});

		try {
			act(() => {
				useSessionStore.setState({
					activeSessionId: 'sess-a',
					sessions: [
						{ id: 'sess-a', name: 'Workspace A', cwd: '/repo/workspace-a', aiTabs: [] } as never,
						{
							id: 'sess-b',
							name: 'Workspace B',
							cwd: '/repo/workspace-b-uncached',
							aiTabs: [],
						} as never,
					],
				});
				useCrewStore.setState({ workspaceHash: hashA, postureLoading: false });
			});

			const postureA: CrewPostureConfig = {
				workspaceId: hashA!,
				rigor: 'full',
				autonomy: 'critical-only',
				personaRigorOverrides: {},
				persistenceTarget: 'maestro-cache',
				source: 'override',
				updatedAtMs: 1_750_000_000_000,
				updatedBy: 'human',
			};
			const onUpdatePosture = vi.fn(async () => postureA);

			const view = render(
				<CrewPostureControls
					theme={mockTheme}
					colorBlindMode={false}
					posture={postureA}
					variant="panel"
					onUpdatePosture={onUpdatePosture}
				/>
			);

			// Open Enable Autopilot confirmation while workspace A is active and resolved
			fireEvent.click(screen.getByTestId('crew-settings-autonomy-control-autopilot'));
			expect(screen.getByTestId('crew-posture-autonomy-confirm')).toBeTruthy();

			// Switch active session to uncached workspace B while storeWorkspaceHash still holds A
			act(() => {
				useSessionStore.setState({ activeSessionId: 'sess-b' });
			});

			// Confirmation dialog must close immediately and editing must be blocked while B hashes
			await waitFor(() => {
				expect(screen.queryByTestId('crew-posture-autonomy-confirm')).toBeNull();
				expect(screen.getByTestId('crew-posture-loading-state')).toBeTruthy();
			});
			expect(onUpdatePosture).not.toHaveBeenCalled();

			releaseHashB?.();
			await Promise.resolve();
			view.unmount();
		} finally {
			digestSpy.mockRestore();
			act(() => {
				useSessionStore.setState({ activeSessionId: '', sessions: [] });
			});
		}
	});

	it('preserves error without installing a heuristic fallback when host draftSquad rejects in isolated and shared pickers', async () => {
		const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
		const draftSquadMock = vi
			.fn()
			.mockRejectedValueOnce(new Error('Host draft RPC failed (isolated)'))
			.mockResolvedValueOnce({
				presetId: 'founding-5',
				personas: ['neckbeard', 'edgelord'],
				preamble: '[HOST-DRAFT-RETRY-OK]',
				autonomy: 'critical-only',
				verificationMode: 'full_3_gate_flashmob',
				expectedWaves: 1,
				targetMode: 'autorun',
				generatedAtMs: 1_750_000_000_000,
				weightEstimate: {
					label: 'Estimated Relative Weight',
					relativeWeight: 2.1,
					weightTier: 'moderate',
					confidence: 'historical',
					verificationMode: 'full_3_gate_flashmob',
					verificationMultiplier: 1.35,
					expectedWaves: 1,
					waveMultiplier: 1,
					historicalMedianTokensPerSlice: null,
					personas: [],
					historicalCostBandNote: null,
					disclaimer: 'Estimated',
				},
			})
			.mockRejectedValueOnce(new Error('Host draft RPC failed (shared)'));

		(window as unknown as { maestro?: unknown }).maestro = {
			crew: { draftSquad: draftSquadMock },
		};

		try {
			act(() => {
				useSettingsStore.setState((state) => ({
					encoreFeatures: { ...state.encoreFeatures, crew: true },
				}));
				useCrewStore.setState({ activeDraft: null, draftError: null, draftLoading: false });
			});

			// 1. Isolated batch-section path: rejection must show error, NOT apply Auto Run preamble, and allow Retry
			const onApplyBatch = vi.fn();
			const onClearBatch = vi.fn();
			const onDraftBatch = vi.fn();
			const batchView = render(
				<CrewSquadDraftPicker
					theme={mockTheme}
					surface="batch-section"
					isolated
					onApplyPreamble={onApplyBatch}
					onClearPreamble={onClearBatch}
					onDraftChange={onDraftBatch}
				/>
			);

			fireEvent.click(screen.getByTestId('crew-batch-squad-toggle'));
			fireEvent.click(screen.getByTestId('crew-draft-preset-founding-5'));

			await waitFor(() => {
				expect(screen.getByTestId('crew-draft-error').textContent).toContain(
					'Host draft RPC failed (isolated)'
				);
			});
			expect(onApplyBatch).not.toHaveBeenCalled();
			expect(onClearBatch).toHaveBeenCalled();
			expect(onDraftBatch).toHaveBeenLastCalledWith(null);
			expect(screen.queryByTestId('crew-draft-lineup-chips')).toBeNull();

			// Clicking Retry re-submits the failed preset and applies the host response
			fireEvent.click(screen.getByTestId('crew-draft-retry-btn'));
			await waitFor(() => {
				expect(onApplyBatch).toHaveBeenCalledWith(
					'[HOST-DRAFT-RETRY-OK]',
					expect.objectContaining({ presetId: 'founding-5' })
				);
			});
			expect(screen.queryByTestId('crew-draft-error')).toBeNull();
			batchView.unmount();

			// 2. Shared toolbar path: rejection must keep draftError in crewStore and NOT install a heuristic draft
			const onApplyShared = vi.fn();
			const sharedView = render(
				<LayerStackProvider>
					<CrewSquadDraftPicker
						theme={mockTheme}
						surface="toolbar"
						onApplyPreamble={onApplyShared}
					/>
				</LayerStackProvider>
			);

			fireEvent.click(screen.getByTestId('crew-draft-pill-toolbar'));
			fireEvent.click(screen.getByTestId('crew-draft-preset-founding-5'));

			await waitFor(() => {
				expect(screen.getByTestId('crew-draft-error').textContent).toContain(
					'Host draft RPC failed (shared)'
				);
			});
			expect(useCrewStore.getState().activeDraft).toBeNull();
			expect(useCrewStore.getState().draftError).toContain('Host draft RPC failed (shared)');
			expect(onApplyShared).not.toHaveBeenCalled();

			// Continue without draft explicitly clears the error state
			fireEvent.click(screen.getByTestId('crew-draft-dismiss-error-btn'));
			expect(useCrewStore.getState().draftError).toBeNull();
			expect(useCrewStore.getState().activeDraft).toBeNull();
			sharedView.unmount();
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
		}
	});

	it('isolates CrewPushbackStrip override drafts and busy state by composite workspaceHash:pushbackId when two workspaces share a pushbackId', () => {
		const pbWsA = makePushback({
			pushbackId: 'PB-DUP-1',
			workspaceHash: 'ws-alpha',
			title: 'Alpha workspace decision',
			safeGateHardBlock: false,
		});
		const pbWsB = makePushback({
			pushbackId: 'PB-DUP-1',
			workspaceHash: 'ws-beta',
			title: 'Beta workspace decision',
			safeGateHardBlock: false,
		});
		const onResolve = vi.fn(async () => null);

		const { rerender } = render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[pbWsA, pbWsB]}
				resolvingPushbackId={'ws-alpha:PB-DUP-1'}
				onResolve={onResolve}
			/>
		);

		// Alpha card is busy; paging to Beta card must not inherit Alpha's busy state
		expect(screen.getByTestId('crew-pushback-strip').textContent).toContain(
			'Alpha workspace decision'
		);
		expect((screen.getByTestId('crew-pushback-approve-btn') as HTMLButtonElement).disabled).toBe(
			true
		);

		// Clear busy so we can open override form on Alpha and enter rationale
		rerender(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[pbWsA, pbWsB]}
				resolvingPushbackId={null}
				onResolve={onResolve}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-pushback-override-toggle'));
		fireEvent.change(screen.getByTestId('crew-pushback-override-input'), {
			target: { value: 'Alpha-only rationale' },
		});
		expect((screen.getByTestId('crew-pushback-override-input') as HTMLInputElement).value).toBe(
			'Alpha-only rationale'
		);

		// Page to Beta card sharing the same pushbackId -> override form must reset closed
		fireEvent.click(screen.getByLabelText('Next pushback'));
		expect(screen.getByTestId('crew-pushback-strip').textContent).toContain(
			'Beta workspace decision'
		);
		expect(screen.queryByTestId('crew-pushback-override-form')).toBeNull();

		// While Alpha is resolving, Beta card stays interactive (not falsely busy)
		rerender(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[pbWsA, pbWsB]}
				resolvingPushbackId={'ws-alpha:PB-DUP-1'}
				onResolve={onResolve}
			/>
		);
		expect((screen.getByTestId('crew-pushback-approve-btn') as HTMLButtonElement).disabled).toBe(
			false
		);
	});
});
