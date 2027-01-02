/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { createMockSession } from '../../../helpers/mockSession';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';
import { swipeHorizontally } from '../../../helpers/touchSwipe';
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { buildSampleCrewGraph } from '../../../../renderer/stores/crewDemoFixtures';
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
import { PromptComposerModal } from '../../../../renderer/components/PromptComposerModal';
import type {
	CrewBurnAnomalyAlert,
	CrewLiveMeter,
	CrewPostureConfig,
	CrewPushbackItem,
	CrewSquadDraft,
} from '../../../../shared/crew/types';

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
		invLlm07Reason: 'Retry loop: attempt 4 passed the limit of 3 attempts with no verified value',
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

function makeDraftReply(
	workspaceHash: string,
	overrides: Partial<CrewSquadDraft> = {}
): CrewSquadDraft {
	return {
		presetId: 'fast-spike',
		personas: ['neckbeard', 'edgelord'],
		preamble: `[CREW-DRAFT preset=fast-spike ws=${workspaceHash}]`,
		autonomy: 'critical-only',
		verificationMode: 'single_verifier',
		expectedWaves: 1,
		targetMode: 'autorun',
		workspaceHash,
		generatedAtMs: Date.now(),
		weightEstimate: {
			label: 'Estimated Relative Weight',
			relativeWeight: 1.8,
			weightTier: 'moderate',
			confidence: 'heuristic_prior',
			verificationMode: 'single_verifier',
			verificationMultiplier: 1.15,
			expectedWaves: 1,
			waveMultiplier: 1,
			historicalMedianTokensPerSlice: null,
			personas: [],
			historicalCostBandNote: null,
			disclaimer: 'Prior',
		},
		...overrides,
	};
}

describe('CrewControlLoop (Draft Picker, Pushback SafeGate, Posture, Watchdog & PromptComposer)', () => {
	const origEncore = useSettingsStore.getState().encoreFeatures;

	beforeEach(() => {
		vi.clearAllMocks();
		clearCrewWorkspaceHashCache();
		vi.mocked(window.maestro.crew.draftSquad).mockImplementation(async (req) => {
			const presetId = req.presetId ?? 'founding-5';
			const personas =
				req.personas ??
				(presetId === 'auto'
					? []
					: presetId === 'all'
						? [
								'rainmaker',
								'propellerhead',
								'neckbeard',
								'hipster',
								'edgelord',
								'infrasmith',
								'userchamp',
								'measureup',
							]
						: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord']);
			return makeDraftReply(req.workspaceHash ?? 'ws-default', {
				presetId,
				personas,
				targetMode: req.targetMode ?? 'composer',
				preamble:
					presetId === 'auto'
						? '[CREW-DRAFT preset=auto personas=auto mode=composer]\nAnalyze the request and use Crew (/crew) to dynamically select and lazily load only the minimal installed Crew persona skills needed.'
						: `[CREW-DRAFT preset=${presetId} personas=${personas.join(',')}]`,
			});
		});
		vi.mocked(window.maestro.crew.resolvePushback).mockResolvedValue(null);
		vi.mocked(window.maestro.crew.resolveWorkspaceHash).mockImplementation(
			async (req) =>
				({
					workspaceHash: 'a1b2c3d4e5f60001',
					canonicalPath: req.workspacePath,
				}) as never
		);
		useCrewStore.setState({
			activeDraft: null,
			activeDraftScopeKey: null,
			inactiveComposerDrafts: new Map(),
			draftLoading: false,
			draftError: null,
			pushbacks: [],
			lastPushbackReceipt: null,
			posture: null,
			postureLoading: false,
			meterSnapshot: null,
			workspaceHash: undefined,
		});
		useSettingsStore.setState({
			encoreFeatures: { ...origEncore, crew: false },
		});
		useSessionStore.setState({ activeSessionId: '', sessions: [] });
	});

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: origEncore });
		useCrewStore.setState({ activeDraft: null });
		clearCrewWorkspaceHashCache();
	});

	it('registers unique LayerStack priorities with prompt draft popover above PromptComposer', () => {
		expect(MODAL_PRIORITIES.CREW_DRAFT_POPOVER).toBe(146);
		expect(MODAL_PRIORITIES.CREW_PROMPT_DRAFT_POPOVER).toBe(726);
		expect(MODAL_PRIORITIES.CREW_PROMPT_DRAFT_POPOVER).toBeGreaterThan(
			MODAL_PRIORITIES.PROMPT_COMPOSER
		);
		const values = Object.values(MODAL_PRIORITIES);
		expect(values.filter((v) => v === 146)).toHaveLength(1);
		expect(values.filter((v) => v === 726)).toHaveLength(1);
	});

	it('enforces Encore gating, lazy-loads draft popover, supports Auto & Power User Mode, and caps personas at 8', async () => {
		const offToolbar = render(<CrewSquadDraftPicker theme={mockTheme} surface="toolbar" />);
		expect(offToolbar.container.firstChild).toBeNull();
		offToolbar.unmount();

		act(() => {
			useSettingsStore.setState({ encoreFeatures: { ...origEncore, crew: true } });
		});

		const applied: string[] = [];
		const toolbar = renderWithLayerStack(
			<CrewSquadDraftPicker
				theme={mockTheme}
				surface="toolbar"
				onApplyPreamble={(p) => applied.push(p)}
			/>
		);

		fireEvent.click(await screen.findByTestId('crew-draft-pill-toolbar'));
		fireEvent.click(screen.getByTestId('crew-draft-preset-founding-5'));

		await waitFor(
			() => {
				expect(screen.getByTestId('crew-draft-weight-badge')).toBeTruthy();
			},
			{ interval: 5 }
		);

		// Normal mode hides raw prompt preview; Power User Mode exposes it
		expect(screen.queryByTestId('crew-draft-preamble-preview')).toBeNull();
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

		// Auto squad mode
		fireEvent.click(screen.getByTestId('crew-draft-preset-auto'));
		await waitFor(
			() => {
				expect(screen.getByTestId('crew-draft-auto-summary')).toBeTruthy();
			},
			{ interval: 5 }
		);
		expect(screen.queryByTestId('crew-draft-lineup-chips')).toBeNull();

		fireEvent.click(screen.getByTestId('crew-draft-apply-btn'));
		expect(applied).toHaveLength(1);
		const combined = applyCrewDraftPreamble('Build feature X', applied[0]);
		expect(combined.startsWith('[CREW-DRAFT ')).toBe(true);
		expect(stripCrewDraftPreamble(combined)).toBe('Build feature X');
		toolbar.unmount();

		// Batch-section enforces <= 8 persona cap and removes active draft cleanly
		const batchApplied: string[] = [];
		const batch = render(
			<CrewSquadDraftPicker
				theme={mockTheme}
				surface="batch-section"
				onApplyPreamble={(p) => batchApplied.push(p)}
			/>
		);
		fireEvent.click(await screen.findByTestId('crew-batch-squad-toggle'));
		fireEvent.click(screen.getByTestId('crew-draft-preset-all'));
		await waitFor(() => expect(batchApplied.length).toBeGreaterThanOrEqual(1), { interval: 5 });

		fireEvent.click(screen.getByTestId('crew-draft-customize-toggle'));
		const storyBtn = screen.getByTestId('crew-draft-persona-storyteller') as HTMLButtonElement;
		expect(storyBtn.disabled).toBe(true);
		fireEvent.click(screen.getByTestId('crew-draft-persona-measureup'));
		await waitFor(() => expect(batchApplied.length).toBeGreaterThanOrEqual(2), { interval: 5 });
		expect(storyBtn.disabled).toBe(false);

		fireEvent.click(screen.getByTestId('crew-draft-remove-preamble'));
		expect(useCrewStore.getState().activeDraft).toBeNull();
		batch.unmount();
	});

	it('enforces SafeGate hard-block lock, non-SafeGate Override rationale, workspace scoping, read-only hiding, and composite key isolation', async () => {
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

		// 0 open pushbacks => null
		const empty = render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[]}
				resolvingPushbackId={null}
				onResolve={onResolve}
			/>
		);
		expect(empty.container.firstChild).toBeNull();
		empty.unmount();

		// Read-only hosted mirror => null even with open pushbacks
		const ro = render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[makePushback()]}
				resolvingPushbackId={null}
				onResolve={onResolve}
				readOnly
			/>
		);
		expect(ro.container.firstChild).toBeNull();
		ro.unmount();

		// SafeGate hard-block locks Override; Approve passes workspaceHash
		const safeGate = render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[
					makePushback({
						pushbackId: 'PB-SG',
						workspaceHash: 'ws-card-999',
						safeGateHardBlock: true,
						severity: 'hard-block',
					}),
				]}
				resolvingPushbackId={null}
				onResolve={onResolve}
			/>
		);
		expect(screen.getByTestId('crew-pushback-safegate-badge')).toBeTruthy();
		expect(screen.queryByTestId('crew-pushback-override-toggle')).toBeNull();
		fireEvent.click(screen.getByTestId('crew-pushback-approve-btn'));
		await waitFor(
			() =>
				expect(onResolve).toHaveBeenCalledWith(
					expect.objectContaining({
						pushbackId: 'PB-SG',
						action: 'approve',
						workspaceHash: 'ws-card-999',
					})
				),
			{ interval: 5 }
		);
		safeGate.unmount();

		// Composite workspaceHash:pushbackId isolates busy state and override draft across workspaces sharing an ID
		const pbWsA = makePushback({
			pushbackId: 'PB-DUP-1',
			workspaceHash: 'ws-alpha',
			title: 'Alpha decision',
		});
		const pbWsB = makePushback({
			pushbackId: 'PB-DUP-1',
			workspaceHash: 'ws-beta',
			title: 'Beta decision',
		});
		const onOpenSetup = vi.fn();
		const { rerender } = render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[pbWsA, pbWsB]}
				resolvingPushbackId="ws-alpha:PB-DUP-1"
				onResolve={onResolve}
				onOpenSetup={onOpenSetup}
			/>
		);
		expect((screen.getByTestId('crew-pushback-approve-btn') as HTMLButtonElement).disabled).toBe(
			true
		);

		// Page to Beta: not falsely busy
		fireEvent.click(screen.getByLabelText('Next pushback'));
		expect((screen.getByTestId('crew-pushback-approve-btn') as HTMLButtonElement).disabled).toBe(
			false
		);

		// Non-SafeGate Override requires non-empty reason and submits with workspaceHash
		fireEvent.click(screen.getByTestId('crew-pushback-override-toggle'));
		const confirmBtn = screen.getByTestId('crew-pushback-override-confirm') as HTMLButtonElement;
		expect(confirmBtn.disabled).toBe(true);
		fireEvent.change(screen.getByTestId('crew-pushback-override-input'), {
			target: { value: 'Ship behind feature flag' },
		});
		expect(confirmBtn.disabled).toBe(false);
		fireEvent.click(confirmBtn);
		await waitFor(
			() =>
				expect(onResolve).toHaveBeenCalledWith(
					expect.objectContaining({
						pushbackId: 'PB-DUP-1',
						workspaceHash: 'ws-beta',
						action: 'override',
						reason: 'Ship behind feature flag',
					})
				),
			{ interval: 5 }
		);

		// Local-journal notice exposes Open Setup and dismisses cleanly
		rerender(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[]}
				resolvingPushbackId={null}
				lastReceipt={{
					ok: true,
					journalId: 'dec_offline',
					pushbackId: 'PB-DUP-1',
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
				onResolve={onResolve}
				onOpenSetup={onOpenSetup}
			/>
		);
		fireEvent.click(screen.getByTestId('crew-pushback-open-setup'));
		expect(onOpenSetup).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByTestId('crew-pushback-dismiss-journal-notice'));
		expect(screen.queryByTestId('crew-pushback-local-journal-notice')).toBeNull();
	});

	it('requires inline confirmation for Autopilot/Rigor-Off and blocks editing on mismatched or switching workspaces', async () => {
		const hashA = await computeCrewWorkspaceHash('/repo/workspace-a');
		let releaseHashB: (() => void) | null = null;
		vi.mocked(window.maestro.crew.resolveWorkspaceHash).mockImplementation(async (req) => {
			if (req.workspacePath.includes('workspace-b-uncached')) {
				await new Promise<void>((resolve) => {
					releaseHashB = resolve;
				});
				return { workspaceHash: '1234567890abcdef', canonicalPath: req.workspacePath } as never;
			}
			return {
				workspaceHash: hashA ?? 'abcdef1234567890',
				canonicalPath: req.workspacePath,
			} as never;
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
		const onUpdatePosture = vi.fn(async (req) => ({
			...postureA,
			...(req.rigor ? { rigor: req.rigor } : {}),
			...(req.autonomy ? { autonomy: req.autonomy } : {}),
		}));
		const onRetry = vi.fn(async () => null);

		act(() => {
			useSessionStore.setState({
				activeSessionId: 'sess-a',
				sessions: [
					createMockSession({
						id: 'sess-a',
						name: 'Workspace A',
						cwd: '/repo/workspace-a',
						projectRoot: '/repo/workspace-a',
					}),
					createMockSession({
						id: 'sess-b',
						name: 'Workspace B',
						cwd: '/repo/workspace-b-uncached',
						projectRoot: '/repo/workspace-b-uncached',
					}),
				],
			});
			useCrewStore.setState({ workspaceHash: hashA, postureLoading: false });
		});

		const view = renderWithLayerStack(
			<CrewPostureControls
				theme={mockTheme}
				colorBlindMode={false}
				posture={postureA}
				variant="panel"
				onUpdatePosture={onUpdatePosture}
				onRetry={onRetry}
			/>
		);

		// Wait for workspace A host hash revalidation, then escalate to Autopilot (requires inline confirmation)
		await waitFor(
			() => {
				expect(screen.getByTestId('crew-settings-autonomy-control-autopilot')).toBeTruthy();
			},
			{ interval: 5 }
		);
		fireEvent.click(screen.getByTestId('crew-settings-autonomy-control-autopilot'));
		expect(onUpdatePosture).not.toHaveBeenCalled();
		expect(screen.getByTestId('crew-posture-autonomy-confirm')).toBeTruthy();

		// Switching active session to uncached workspace B immediately closes confirmation & blocks editing
		act(() => {
			useSessionStore.setState({ activeSessionId: 'sess-b' });
		});
		await waitFor(
			() => {
				expect(screen.queryByTestId('crew-posture-autonomy-confirm')).toBeNull();
				expect(screen.getByTestId('crew-posture-loading-state')).toBeTruthy();
			},
			{ interval: 5 }
		);
		expect(onUpdatePosture).not.toHaveBeenCalled();

		releaseHashB?.();

		// Switch back to workspace A and confirm Autopilot + Rigor Off escalations
		act(() => {
			useSessionStore.setState({ activeSessionId: 'sess-a' });
		});
		await waitFor(
			() => {
				expect(screen.getByTestId('crew-settings-autonomy-control-autopilot')).toBeTruthy();
			},
			{ interval: 5 }
		);

		fireEvent.click(screen.getByTestId('crew-settings-autonomy-control-autopilot'));
		fireEvent.click(screen.getByTestId('crew-posture-autonomy-confirm-btn'));
		await waitFor(
			() =>
				expect(onUpdatePosture).toHaveBeenCalledWith(
					expect.objectContaining({ autonomy: 'autopilot', confirmedEscalation: true })
				),
			{ interval: 5 }
		);

		fireEvent.click(screen.getByTestId('crew-settings-rigor-control-off'));
		fireEvent.click(screen.getByTestId('crew-posture-rigor-off-confirm-btn'));
		await waitFor(
			() => expect(onUpdatePosture).toHaveBeenCalledWith(expect.objectContaining({ rigor: 'off' })),
			{ interval: 5 }
		);
		view.unmount();
	});

	it('flips blocked UML node optimistically on resolvePushback, renders Watchdog Unpriced model honestly, and deep-links Notification Center', async () => {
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

		vi.mocked(window.maestro.crew.resolvePushback).mockResolvedValueOnce({
			ok: true,
			journalId: 'dec_301',
			pushbackId: 'PB-301',
			action: 'approve',
			status: 'approved',
			persistedTo: 'crew_cli',
			crewCliSynced: true,
			cliExitCode: 0,
			reasonRedacted: null,
			actor: 'human-desktop',
			resolvedAtMs: 1_750_000_000_000,
			item: null,
		});

		await useCrewStore.getState().resolvePushback({
			pushbackId: 'PB-301',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'edgelord',
		});
		expect(
			useCrewStore.getState().graph?.nodes.find((n) => n.personaId === 'edgelord')?.status
		).toBe('verified');

		// Watchdog null-USD -> "Unpriced model" (never $0.00) + Inspect & Acknowledge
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
		expect(screen.getByTestId('crew-meter-cost-label').textContent).toBe('Unpriced model');
		fireEvent.click(screen.getByTestId('crew-watchdog-inspect-btn'));
		expect(screen.getByTestId('crew-watchdog-inspect-panel').textContent).toContain(
			'Unpriced model'
		);
		fireEvent.click(screen.getByTestId('crew-watchdog-ack-btn'));
		expect(onAck).toHaveBeenCalledWith(alert);

		// Notification Center mirror deep-link: refused when Crew Encore is off, deep-links when enabled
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
		expect(await activateNotification(record)).toBe(false);
		act(() => {
			useSettingsStore.setState({ encoreFeatures: { ...origEncore, crew: true } });
		});
		expect(await activateNotification(record)).toBe(true);
		expect(useCrewStore.getState().activeTab).toBe('stage');
		expect(useCrewStore.getState().focusedPushbackId).toBe('PB-404');
		expect(useModalStore.getState().modals.get('crewHq')?.open).toBe(true);

		openNotificationLink({ ...record, actionUrl: 'maestro://crew/stage?pushback=PB-405' });
		await waitFor(
			() => {
				expect(useCrewStore.getState().focusedPushbackId).toBe('PB-405');
			},
			{ interval: 5 }
		);
	});

	it('ignores stale/superseded draftSquad replies, binds requests to target workspace, and preserves host errors without heuristic fallback', async () => {
		act(() => {
			useSettingsStore.setState({ encoreFeatures: { ...origEncore, crew: true } });
			useCrewStore.setState({ workspaceHash: 'ws-stale-a' });
		});

		let resolveDraft: ((value: CrewSquadDraft | null) => void) | null = null;
		const draftSquadMock = vi.mocked(window.maestro.crew.draftSquad);
		draftSquadMock.mockImplementation(
			() =>
				new Promise<CrewSquadDraft | null>((resolve) => {
					resolveDraft = resolve;
				})
		);

		// 1. Clicking Off while draftSquad is in flight prevents stale reply from restoring activeDraft
		const onApply = vi.fn();
		const toolbar = renderWithLayerStack(
			<CrewSquadDraftPicker theme={mockTheme} surface="toolbar" onApplyPreamble={onApply} />
		);
		fireEvent.click(await screen.findByTestId('crew-draft-pill-toolbar'));
		fireEvent.click(screen.getByTestId('crew-draft-preset-founding-5'));
		await waitFor(() => expect(draftSquadMock).toHaveBeenCalledTimes(1), { interval: 5 });
		fireEvent.click(screen.getByTestId('crew-draft-preset-off'));

		await act(async () => {
			resolveDraft?.(makeDraftReply('ws-stale-a', { presetId: 'founding-5' }));
		});
		expect(useCrewStore.getState().activeDraft).toBeNull();
		expect(onApply).not.toHaveBeenCalled();
		toolbar.unmount();

		// 2. Isolated batch picker scopes to target workspaceHash & invalidates on scope switch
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
		fireEvent.click(await screen.findByTestId('crew-batch-squad-toggle'));
		fireEvent.click(screen.getByTestId('crew-draft-preset-fast-spike'));
		await waitFor(() => expect(draftSquadMock).toHaveBeenCalledTimes(2), { interval: 5 });
		expect(draftSquadMock).toHaveBeenLastCalledWith(
			expect.objectContaining({ workspaceHash: 'ws-worktree-b', targetMode: 'autorun' })
		);
		expect(onPendingChange).toHaveBeenCalledWith(true);

		batch.rerender(
			<CrewSquadDraftPicker
				theme={mockTheme}
				surface="batch-section"
				isolated
				workspaceHash="ws-worktree-c"
				workspaceScopeKey="existing-open:wt-c"
				onDraftChange={onDraftChange}
				onPendingChange={onPendingChange}
			/>
		);
		expect(onPendingChange).toHaveBeenLastCalledWith(false);
		expect(onDraftChange).toHaveBeenLastCalledWith(null);

		await act(async () => {
			resolveDraft?.(makeDraftReply('ws-worktree-b'));
		});
		expect(onDraftChange).toHaveBeenLastCalledWith(null);
		batch.unmount();

		// 3. Rejection preserves error without heuristic fallback and supports Retry
		draftSquadMock.mockReset();
		draftSquadMock
			.mockRejectedValueOnce(new Error('Host draft RPC failed (isolated)'))
			.mockResolvedValueOnce(
				makeDraftReply('ws-retry', {
					presetId: 'founding-5',
					preamble: '[HOST-DRAFT-RETRY-OK]',
				})
			);

		const onApplyRetry = vi.fn();
		const onClearRetry = vi.fn();
		const retryView = render(
			<CrewSquadDraftPicker
				theme={mockTheme}
				surface="batch-section"
				isolated
				onApplyPreamble={onApplyRetry}
				onClearPreamble={onClearRetry}
			/>
		);
		fireEvent.click(await screen.findByTestId('crew-batch-squad-toggle'));
		fireEvent.click(screen.getByTestId('crew-draft-preset-founding-5'));
		await waitFor(
			() => {
				expect(screen.getByTestId('crew-draft-error').textContent).toContain(
					'Host draft RPC failed (isolated)'
				);
			},
			{ interval: 5 }
		);
		expect(onApplyRetry).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId('crew-draft-retry-btn'));
		await waitFor(
			() => {
				expect(onApplyRetry).toHaveBeenCalledWith(
					'[HOST-DRAFT-RETRY-OK]',
					expect.objectContaining({ presetId: 'founding-5' })
				);
			},
			{ interval: 5 }
		);
		retryView.unmount();
	});

	it('restores each agent and workspace selection when returning to its composer', async () => {
		useSettingsStore.setState({ encoreFeatures: { ...origEncore, crew: true } });
		const draftSquad = vi.mocked(window.maestro.crew.draftSquad);
		draftSquad
			.mockResolvedValueOnce(
				makeDraftReply('shared', { presetId: 'auto', personas: [], targetMode: 'composer' })
			)
			.mockResolvedValueOnce(
				makeDraftReply('shared', { presetId: 'founding-5', targetMode: 'composer' })
			);
		const picker = (workspaceScopeKey: string, workspaceHash = 'shared') => (
			<CrewSquadDraftPicker
				theme={mockTheme}
				surface="toolbar"
				workspaceScopeKey={workspaceScopeKey}
				workspaceHash={workspaceHash}
			/>
		);
		const { rerender } = renderWithLayerStack(picker('agent-a::/shared'));
		const pill = await screen.findByTestId('crew-draft-pill-toolbar');

		fireEvent.click(pill);
		fireEvent.click(screen.getByTestId('crew-draft-preset-auto'));
		await screen.findByText(/Crew: Auto/);

		rerender(picker('agent-b::/shared'));
		expect(pill).toHaveTextContent('Crew: Off');
		fireEvent.click(screen.getByTestId('crew-draft-preset-founding-5'));
		await screen.findByText(/founding-5 \(/);

		rerender(picker('agent-a::/another', 'another'));
		expect(pill).toHaveTextContent('Crew: Off');
		rerender(picker('agent-a::/shared'));
		expect(pill).toHaveTextContent('Crew: Auto');
		fireEvent.click(screen.getByTestId('crew-draft-preset-off'));

		rerender(picker('agent-b::/shared'));
		expect(pill).toHaveTextContent('founding-5');
		rerender(picker('agent-a::/shared'));
		expect(pill).toHaveTextContent('Crew: Off');
	});

	it('PromptComposerModal waits for pending canonical workspace hash before sending and clears mismatched drafts', async () => {
		act(() => {
			useSettingsStore.setState({ encoreFeatures: { ...origEncore, crew: true } });
		});

		let resolveHostHash: ((val: { workspaceHash: string; canonicalPath: string }) => void) | null =
			null;
		vi.mocked(window.maestro.crew.resolveWorkspaceHash).mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveHostHash = resolve as never;
				})
		);

		// 1. Matching canonical hash preserves draft for send
		const canonicalHash = 'a1b2c3d4e5f60718';
		useCrewStore.setState({
			activeDraftScopeKey: 'sess-symlink-modal::/tmp/symlink-modal-repo',
			activeDraft: makeDraftReply(canonicalHash, {
				presetId: 'core-build',
				targetMode: 'composer',
			}),
		});
		const onSend = vi.fn();
		const onClose = vi.fn();

		const matchView = renderWithLayerStack(
			<PromptComposerModal
				isOpen={true}
				onClose={onClose}
				theme={mockTheme}
				initialValue="Ship this cleanly"
				onSubmit={vi.fn()}
				onSend={onSend}
				activeSession={createMockSession({
					id: 'sess-symlink-modal',
					name: 'Symlink Agent',
					cwd: '/tmp/symlink-modal-repo',
					projectRoot: '/tmp/symlink-modal-repo',
				})}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: /Send/i }));
		expect(useCrewStore.getState().activeDraft?.workspaceHash).toBe(canonicalHash);
		expect(onSend).not.toHaveBeenCalled();

		await act(async () => {
			resolveHostHash?.({
				workspaceHash: canonicalHash,
				canonicalPath: '/tmp/symlink-modal-repo',
			});
		});
		await waitFor(
			() => {
				expect(onSend).toHaveBeenCalledWith('Ship this cleanly');
				expect(onClose).toHaveBeenCalledTimes(1);
			},
			{ interval: 5 }
		);
		expect(useCrewStore.getState().activeDraft?.workspaceHash).toBe(canonicalHash);
		matchView.unmount();

		// 2. Mismatched canonical hash clears stale draft before send
		clearCrewWorkspaceHashCache();
		useCrewStore.setState({
			activeDraftScopeKey: 'sess-mismatch-modal::/tmp/workspace-b-modal',
			activeDraft: makeDraftReply('1111222233334444', {
				presetId: 'core-build',
				targetMode: 'composer',
			}),
		});
		const onSendMismatch = vi.fn();
		const onCloseMismatch = vi.fn();

		const mismatchView = renderWithLayerStack(
			<PromptComposerModal
				isOpen={true}
				onClose={onCloseMismatch}
				theme={mockTheme}
				initialValue="Send to workspace B"
				onSubmit={vi.fn()}
				onSend={onSendMismatch}
				activeSession={createMockSession({
					id: 'sess-mismatch-modal',
					name: 'Workspace B Agent',
					cwd: '/tmp/workspace-b-modal',
					projectRoot: '/tmp/workspace-b-modal',
				})}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: /Send/i }));
		expect(onSendMismatch).not.toHaveBeenCalled();

		await act(async () => {
			resolveHostHash?.({
				workspaceHash: '9999888877776666',
				canonicalPath: '/tmp/workspace-b-modal',
			});
		});
		await waitFor(
			() => {
				expect(onSendMismatch).toHaveBeenCalledWith('Send to workspace B');
				expect(onCloseMismatch).toHaveBeenCalledTimes(1);
			},
			{ interval: 5 }
		);
		expect(useCrewStore.getState().activeDraft).toBeNull();
		mismatchView.unmount();
	});

	it('pages open pushbacks with a swipe, and holds still while an override is being written', () => {
		render(
			<CrewPushbackStrip
				theme={mockTheme}
				colorBlindMode={false}
				pushbacks={[
					makePushback({ pushbackId: 'PB-1' }),
					makePushback({ pushbackId: 'PB-2' }),
					makePushback({ pushbackId: 'PB-3' }),
				]}
				resolvingPushbackId={null}
				onResolve={vi.fn(async () => null)}
			/>
		);
		const strip = screen.getByTestId('crew-pushback-strip');
		expect(screen.getByText('1 of 3')).toBeTruthy();

		// Swipe left is next, swipe right is previous, wrapping like the chevrons.
		swipeHorizontally(strip, 'left');
		expect(screen.getByText('2 of 3')).toBeTruthy();
		swipeHorizontally(strip, 'right');
		swipeHorizontally(strip, 'right');
		expect(screen.getByText('3 of 3')).toBeTruthy();

		// An open override confirmation lives inside the strip: a swipe must not
		// page its card away from under the reason being typed.
		fireEvent.click(screen.getByTestId('crew-pushback-override-toggle'));
		swipeHorizontally(strip, 'left');
		expect(screen.getByText('3 of 3')).toBeTruthy();
	});

	it('clamps compact posture popover horizontally inside an overflow-hidden card when wrapped to the left edge', () => {
		const posture: CrewPostureConfig = {
			workspaceId: 'ws-clamp',
			rigor: 'full',
			autonomy: 'strategic',
			personaRigorOverrides: {},
			persistenceTarget: 'maestro-cache',
			source: 'default',
			updatedAtMs: null,
			updatedBy: null,
		};
		act(() => {
			useCrewStore.setState({ workspaceHash: 'ws-clamp', postureLoading: false });
		});

		const { container, rerender } = renderWithLayerStack(
			<div style={{ overflow: 'hidden' }} data-testid="mock-card">
				<CrewPostureControls
					theme={mockTheme}
					colorBlindMode={false}
					posture={posture}
					variant="compact"
					onUpdatePosture={vi.fn(async () => posture)}
				/>
			</div>
		);

		const card = container.querySelector('[data-testid="mock-card"]') as HTMLElement;
		const compact = container.querySelector('[data-testid="crew-posture-compact"]') as HTMLElement;
		const makeRect = (left: number, width: number): DOMRect =>
			({
				x: left,
				y: 0,
				left,
				top: 0,
				right: left + width,
				bottom: 40,
				width,
				height: 40,
				toJSON: () => ({}),
			}) as DOMRect;

		// Simulate wrapped desktop toolbar: card spans [100, 900], trigger sits at the left edge [116, 256].
		vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(makeRect(100, 800));
		const compactRectSpy = vi
			.spyOn(compact, 'getBoundingClientRect')
			.mockReturnValue(makeRect(116, 140));

		fireEvent.click(screen.getByTestId('crew-posture-compact-trigger'));
		const popover = screen.getByTestId('crew-posture-compact-popover');
		// Right-aligning 340px to x=256 would land at x=-84 (outside card.left=100); clamped left stays at card.left+16=116 -> offset 0px.
		expect(popover.style.left).toBe('0px');
		expect(popover.style.maxWidth).toBe('768px');

		// Close and move trigger near the right edge [744, 884]; right-aligning keeps the 340px menu inside the card at x=544 -> offset -200px.
		fireEvent.click(screen.getByTestId('crew-posture-compact-trigger'));
		compactRectSpy.mockReturnValue(makeRect(744, 140));
		rerender(
			<div style={{ overflow: 'hidden' }} data-testid="mock-card">
				<CrewPostureControls
					theme={mockTheme}
					colorBlindMode={false}
					posture={posture}
					variant="compact"
					onUpdatePosture={vi.fn(async () => posture)}
				/>
			</div>
		);
		fireEvent.click(screen.getByTestId('crew-posture-compact-trigger'));
		const reopened = screen.getByTestId('crew-posture-compact-popover');
		expect(reopened.style.left).toBe('-200px');
	});
});
