/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { CrewModal } from '../../../../renderer/components/Crew/CrewModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { buildCrewCommands } from '../../../../renderer/components/QuickActionsModal/commands/crewCommands';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { computeCrewWorkspaceHash } from '../../../../renderer/utils/crewWorkspaceHash';

vi.mock('../../../../renderer/components/Crew/CrewStageView', () => ({
	CrewStageView: ({
		boardFilterInputRef,
		onOpenDossier,
	}: {
		boardFilterInputRef?: React.RefObject<HTMLInputElement>;
		onOpenDossier?: (id: string) => void;
	}) => (
		<div data-testid="mock-crew-stage-view" data-has-open-dossier={String(Boolean(onOpenDossier))}>
			<input ref={boardFilterInputRef} aria-label="Filter board posts" />
			{onOpenDossier && (
				<button type="button" onClick={() => onOpenDossier('hipster')}>
					Open Mock Dossier
				</button>
			)}
		</div>
	),
}));

vi.mock('../../../../renderer/components/Crew/CrewStandupCard', () => ({
	CrewStandupModal: ({
		isOpen,
		onClose,
		sanitized,
		onOpenCrewHq,
	}: {
		isOpen: boolean;
		onClose: () => void;
		sanitized?: boolean;
		onOpenCrewHq?: (pushbackId?: string) => void;
	}) =>
		isOpen ? (
			<div data-testid="mock-standup-modal" data-sanitized={String(Boolean(sanitized))}>
				<button type="button" onClick={onClose}>
					Close Standup
				</button>
				{onOpenCrewHq && (
					<button
						type="button"
						data-testid="mock-standup-open-hq"
						onClick={() => onOpenCrewHq('PB-777')}
					>
						Open in Crew HQ
					</button>
				)}
			</div>
		) : null,
}));

vi.mock('../../../../renderer/components/Crew/CrewYearbookModal', () => ({
	CrewYearbookModal: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) =>
		isOpen ? (
			<div data-testid="mock-yearbook-modal">
				<button type="button" onClick={onClose}>
					Close Yearbook
				</button>
			</div>
		) : null,
}));

describe('CrewModal & buildCrewCommands', () => {
	const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
	const setVisibilityMock = vi.fn().mockResolvedValue(undefined);
	const loadSnapshotMock = vi.fn().mockResolvedValue(undefined);
	const forceRefreshMock = vi.fn().mockResolvedValue(undefined);
	const loadSetupStatusMock = vi.fn().mockResolvedValue(null);
	const loadPushbacksMock = vi.fn().mockResolvedValue([]);
	const loadPostureMock = vi.fn().mockResolvedValue(null);
	const loadMeterMock = vi.fn().mockResolvedValue(null);
	const loadModelEfficacyMock = vi.fn().mockResolvedValue(null);
	const loadFederationPeersMock = vi.fn().mockResolvedValue([]);
	const unsubEvents = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		useCrewStore.setState({
			activeTab: 'stage',
			workspaceScope: 'current',
			floating: false,
			floatingPosition: null,
			selectedNodeId: null,
			selectedLiveSessionId: null,
			selectedSessionRosterMemberId: null,
			dossierModalPersonaId: null,
			standupModalOpen: false,
			yearbookModalOpen: false,
			activePokeBubble: null,
			boardFilterQuery: '',
			rosterFilterQuery: '',
			modelEfficacyBucketFilter: 'all',
			modelEfficacyDrawer: null,
			loading: false,
			federationPeers: [],
			selectedPeerId: null,
			posture: null,
			postureSaving: false,
			postureError: null,
			setVisibility: setVisibilityMock,
			loadSnapshot: loadSnapshotMock,
			forceRefresh: forceRefreshMock,
			loadSetupStatus: loadSetupStatusMock,
			loadPushbacks: loadPushbacksMock,
			loadPosture: loadPostureMock,
			loadMeter: loadMeterMock,
			loadModelEfficacy: loadModelEfficacyMock,
			loadFederationPeers: loadFederationPeersMock,
			subscribeToEvents: () => unsubEvents,
		});
	});

	afterEach(() => {
		(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
	});

	it('renders tabs, toggles floating pop-out, opens Standup/Yearbook, and refreshes telemetry', () => {
		const onClose = vi.fn();
		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={onClose}
					setupBannerSlot={<div data-testid="mock-setup-banner" />}
					rosterTabSlot={<div data-testid="mock-roster-slot" />}
					watercoolerTabSlot={<div data-testid="mock-watercooler-slot" />}
					dossierDetailModalSlot={<div data-testid="mock-dossier-slot" />}
				/>
			</LayerStackProvider>
		);

		expect(screen.getByTestId('mock-crew-stage-view')).toBeTruthy();
		expect(loadSetupStatusMock).toHaveBeenCalledTimes(1);
		expect(loadPushbacksMock).toHaveBeenCalledTimes(1);
		expect(loadPostureMock).toHaveBeenCalledTimes(1);
		expect(loadMeterMock).toHaveBeenCalledTimes(1);
		expect(loadFederationPeersMock).toHaveBeenCalledTimes(1);

		// Switch tabs
		fireEvent.click(screen.getByTestId('crew-modal-tabs-roster'));
		expect(screen.getByTestId('mock-roster-slot')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-modal-tabs-watercooler'));
		expect(screen.getByTestId('mock-watercooler-slot')).toBeTruthy();

		// Open Standup & Yearbook modals
		fireEvent.click(screen.getByTestId('crew-open-standup-btn'));
		expect(screen.getByTestId('mock-standup-modal')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-open-yearbook-btn'));
		expect(screen.getByTestId('mock-yearbook-modal')).toBeTruthy();

		// Toggle floating pop-out
		fireEvent.click(screen.getByTestId('crew-float-toggle'));
		expect(useCrewStore.getState().floating).toBe(true);

		// Refresh button
		fireEvent.click(screen.getByTestId('crew-refresh-btn'));
		expect(forceRefreshMock).toHaveBeenCalledTimes(1);
	});

	it('executes the 5-rung capture-phase Escape ladder before parking Crew HQ', () => {
		const onClose = vi.fn();
		useCrewStore.setState({
			activeTab: 'stage',
			activePokeBubble: {
				personaId: 'hipster',
				displayName: 'Hipster',
				text: 'Nice spacing.',
				createdAtMs: 1,
			},
			boardFilterQuery: 'pkce',
			selectedNodeId: 'node-1',
			selectedLiveSessionId: 'sess-1',
			dossierModalPersonaId: 'hipster',
		});

		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={onClose}
					setupBannerSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		// Rung 1: Dismiss Desk Poke bubble via Escape key
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().activePokeBubble).toBeNull();
		expect(onClose).not.toHaveBeenCalled();

		// Rung 2: Blur focused filter input while preserving query
		const filterInput = screen.getByLabelText('Filter board posts');
		filterInput.focus();
		expect(document.activeElement).toBe(filterInput);
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().boardFilterQuery).toBe('pkce');

		// Rung 3: Clear board filter query
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().boardFilterQuery).toBe('');
		expect(onClose).not.toHaveBeenCalled();

		// Rung 4a -> 4b -> 4c: Close selected node -> live session -> dossier modal
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().selectedNodeId).toBeNull();

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().selectedLiveSessionId).toBeNull();

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().dossierModalPersonaId).toBeNull();
		expect(onClose).not.toHaveBeenCalled();

		// Rung 5: Park Crew HQ
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(onClose).toHaveBeenCalledTimes(1);

		// Explicit EscCloseButton closes directly
		fireEvent.click(screen.getByTestId('crew-modal-esc'));
		expect(onClose).toHaveBeenCalledTimes(2);
	});

	it('clears roster filter on Rung 3 when activeTab is roster and pauses on window blur', () => {
		const onClose = vi.fn();
		useCrewStore.setState({
			activeTab: 'roster',
			rosterFilterQuery: 'edgelord',
		});

		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={onClose}
					setupBannerSlot={<div />}
					rosterTabSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().rosterFilterQuery).toBe('');
		expect(onClose).not.toHaveBeenCalled();

		fireEvent(window, new Event('blur'));
		expect(setVisibilityMock).toHaveBeenCalledWith(true);
		fireEvent(window, new Event('focus'));
		expect(setVisibilityMock).toHaveBeenCalledWith(false);
	});

	it('wires every buildCrewCommands action and returns [] when disabled', () => {
		const openCrewHq = vi.fn();
		const openCrewStandup = vi.fn();
		const openCrewYearbook = vi.fn();
		const toggleCrewFloating = vi.fn();
		const runCrewChaosDrill = vi.fn();
		const setQuickActionOpen = vi.fn();

		expect(
			buildCrewCommands({
				crewEnabled: false,
				crewFloating: false,
				openCrewHq,
				toggleCrewFloating,
				runCrewChaosDrill,
				setQuickActionOpen,
				shortcuts: {},
			})
		).toEqual([]);

		const actions = buildCrewCommands({
			crewEnabled: true,
			crewFloating: true,
			openCrewHq,
			openCrewStandup,
			openCrewYearbook,
			toggleCrewFloating,
			runCrewChaosDrill,
			setQuickActionOpen,
			shortcuts: {},
		});
		expect(actions).toHaveLength(8);
		for (const cmd of actions) {
			cmd.action();
		}
		expect(openCrewHq).toHaveBeenCalledWith();
		expect(openCrewHq).toHaveBeenCalledWith('stage');
		expect(openCrewHq).toHaveBeenCalledWith('roster');
		expect(openCrewHq).toHaveBeenCalledWith('watercooler');
		expect(openCrewStandup).toHaveBeenCalledTimes(1);
		expect(openCrewYearbook).toHaveBeenCalledTimes(1);
		expect(toggleCrewFloating).toHaveBeenCalledTimes(1);
		expect(runCrewChaosDrill).toHaveBeenCalledTimes(1);
		expect(setQuickActionOpen).toHaveBeenCalledTimes(8);

		// Fallback paths when optional Standup/Yearbook callbacks are omitted
		const fallbackActions = buildCrewCommands({
			crewEnabled: true,
			crewFloating: false,
			openCrewHq,
			toggleCrewFloating,
			runCrewChaosDrill,
			setQuickActionOpen,
			shortcuts: {},
		});
		fallbackActions.find((a) => a.id === 'crew-shift-handoff-standup')?.action();
		fallbackActions.find((a) => a.id === 'crew-executive-review-yearbook')?.action();
		expect(openCrewHq).toHaveBeenCalledWith('stage');
		expect(openCrewHq).toHaveBeenCalledWith('roster');
	});

	it('syncs crewStore.workspaceHash from the active session cwd when CrewModal opens', async () => {
		const expectedHash = await computeCrewWorkspaceHash('/tmp/crew-modal-active-ws');
		useSessionStore.setState({
			activeSessionId: 'sess-active-1',
			sessions: [
				{
					id: 'sess-active-1',
					cwd: '/tmp/crew-modal-active-ws',
					projectRoot: '/tmp/crew-modal-active-ws',
				} as never,
			],
		});
		useCrewStore.setState({ workspaceHash: undefined });

		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={vi.fn()}
					setupBannerSlot={<div />}
					rosterTabSlot={<div />}
					watercoolerTabSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		await waitFor(() => {
			expect(useCrewStore.getState().workspaceHash).toBe(expectedHash);
		});

		useSessionStore.setState({ activeSessionId: '', sessions: [] });
	});

	it('forwards sanitizedShareMode, copies exported dossier with toast feedback, and handles Standup Open in Crew HQ', async () => {
		const copySpy = vi.fn().mockResolvedValue(undefined);
		(window as unknown as { maestro?: unknown }).maestro = {
			shell: { copyTextToClipboard: copySpy },
		};
		const exportDossierMock = vi
			.fn()
			.mockResolvedValueOnce({
				format: 'md',
				content: '# Sanitized Dossier Content',
				sanitized: true,
			})
			.mockResolvedValueOnce(null);
		useNotificationStore.setState({ toasts: [] });
		useCrewStore.setState({
			activeTab: 'roster',
			sanitizedShareMode: true,
			standupModalOpen: true,
			dossierModalPersonaId: 'hipster',
			dossierError: 'Disk read failed',
			exportDossier: exportDossierMock,
			pushbacks: [
				{
					pushbackId: 'PB-777',
					taskId: 'task-pb-777',
					personaId: 'edgelord',
					personaName: 'EdgeLord',
					title: 'Missing edge case test',
					severity: 'blocking',
					status: 'open',
					safeGateHardBlock: false,
					summary: 'Verify retry loop',
					createdAtMs: 1_750_000_000_000,
				} as never,
			],
			dossier: {
				profile: {
					id: 'hipster',
					handle: '@hipster',
					displayName: 'Hipster',
					version: '1.0.0',
					kind: 'builtin',
					squad: 'build',
					roleSummary: 'UX lead',
					wireEnvelope: '[HIPSTER-UX]',
					storeFile: 'hipster.json',
					skills: ['hipster'],
					gates: ['Gate 1'],
					pushbackDomain: 'UX',
					alterEgos: [{ id: 'pixel-pete', name: 'Pixel Pete', polarity: 'masculine' }],
					activeAlterEgoId: 'pixel-pete',
					avatarDataUrl: null,
					accentColor: '1',
					installed: true,
					hired: true,
					engagementStatus: 'engaged',
					rigorLevel: 'full',
					banterLevel: 'playful',
					nickname: null,
					source: 'builtin_fallback',
				},
				auditedMetrics: {
					runsCount: 1,
					verifiedRunsCount: 1,
					unverifiedRunsCount: 0,
					totalAuditedVv: 10,
					firstPassGatePassedCount: 1,
					firstPassGateEvaluatedCount: 1,
					firstPassGateRatePct: 100,
					wilson95Ci: null,
					vvPerUsd: 10,
					vvPerMillionBillableTokens: 100,
					vvPerMillionGrossTokens: 90,
					grossTokens: 10_000,
					billableTokens: 8_000,
					cacheHitPct: 40,
					totalCostUsd: 1,
					totalTurnsCount: 2,
					pricedTurnsCount: 2,
					pricedTurnCoveragePct: 100,
					avgReviewRounds: 1,
					retryChurnRatePct: 0,
					retryTokenWastePct: 0,
					openCriticalRisks: 0,
					slicesOwned: 1,
					verificationsPerformed: 1,
					distinctEfforts: 1,
					sampleTier: 'early_signal',
					latencyDistribution: { sampleCount: 1, p50Ms: 500, iqrMs: 50, p95Ms: null },
					specialtyCounters: {
						bloatCutUsd: 0,
						slicesVerified: 1,
						frictionRemoved: 0,
						vectorsBlocked: 0,
						invariantsLocked: 0,
						rootCausesResolved: 0,
						liveGlassProofs: 0,
					},
				},
				socialStats: {
					kudosCount: 0,
					roastsSurvivedCount: 0,
					banterCount: 0,
					managerStamp: null,
					commendations: [],
				},
				highlights: {
					day: {
						horizon: 'day',
						windowMode: 'rolling',
						status: 'no_activity',
						candidateId: null,
						cisScore: null,
						receipt: null,
						runnersUp: [],
						unverifiedRunsCount: 0,
						unverifiedTokens: 0,
						nearestVerifiedHorizon: null,
					},
					week: {
						horizon: 'week',
						windowMode: 'rolling',
						status: 'no_activity',
						candidateId: null,
						cisScore: null,
						receipt: null,
						runnersUp: [],
						unverifiedRunsCount: 0,
						unverifiedTokens: 0,
						nearestVerifiedHorizon: null,
					},
					month: {
						horizon: 'month',
						windowMode: 'rolling',
						status: 'no_activity',
						candidateId: null,
						cisScore: null,
						receipt: null,
						runnersUp: [],
						unverifiedRunsCount: 0,
						unverifiedTokens: 0,
						nearestVerifiedHorizon: null,
					},
					quarter: {
						horizon: 'quarter',
						windowMode: 'rolling',
						status: 'no_activity',
						candidateId: null,
						cisScore: null,
						receipt: null,
						runnersUp: [],
						unverifiedRunsCount: 0,
						unverifiedTokens: 0,
						nearestVerifiedHorizon: null,
					},
					year: {
						horizon: 'year',
						windowMode: 'rolling',
						status: 'no_activity',
						candidateId: null,
						cisScore: null,
						receipt: null,
						runnersUp: [],
						unverifiedRunsCount: 0,
						unverifiedTokens: 0,
						nearestVerifiedHorizon: null,
					},
				},
				recentEfforts: [],
				sanitized: true,
			} as never,
		});

		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={vi.fn()}
					setupBannerSlot={<div />}
					rosterTabSlot={<div />}
					watercoolerTabSlot={<div />}
				/>
			</LayerStackProvider>
		);

		// Standup modal received sanitizedShareMode=true and onOpenCrewHq callback
		expect(screen.getByTestId('mock-standup-modal').getAttribute('data-sanitized')).toBe('true');
		fireEvent.click(screen.getByTestId('mock-standup-open-hq'));
		expect(useCrewStore.getState().standupModalOpen).toBe(false);
		expect(useCrewStore.getState().activeTab).toBe('stage');
		expect(useCrewStore.getState().focusedPushbackId).toBe('PB-777');
		expect(useCrewStore.getState().selectedTaskId).toBe('task-pb-777');

		// Dossier modal received sanitizedShareMode=true ("Export Sanitized") and copies with toast
		const exportBtn = screen.getByTestId('crew-dossier-export-btn');
		expect(exportBtn.textContent).toContain('Export Sanitized');
		fireEvent.click(exportBtn);
		await waitFor(() => {
			expect(copySpy).toHaveBeenCalledWith('# Sanitized Dossier Content');
		});
		expect(useNotificationStore.getState().toasts.some((t) => t.title === 'Dossier Exported')).toBe(
			true
		);

		// Failed export emits explicit error toast instead of silently succeeding
		fireEvent.click(exportBtn);
		await waitFor(() => {
			expect(
				useNotificationStore.getState().toasts.some((t) => t.title === 'Dossier Export Failed')
			).toBe(true);
		});
	});

	it('lets the user recover a hidden compact setup banner via the Crew HQ header button', () => {
		useCrewStore.setState({
			setupBannerDismissed: false,
			setupReadiness: {
				ready: false,
				checkedAtMs: 1_750_000_000_000,
				hasGit: true,
				hasNode18Plus: true,
				nodeVersion: 'v22.10.0',
				cliInstalled: false,
				cliVersion: null,
				repoInstalled: false,
				installedPersonaIds: [],
				expectedPersonaCount: 15,
				harnesses: [],
				antigravityDriftDetected: false,
				ledgerDbPresent: false,
				missingComponents: [
					{
						id: 'cli',
						kind: 'cli',
						label: 'crew-flashmob CLI not found',
						detail: 'Install CLI',
						required: true,
					},
				],
			},
			setupError: null,
			setupInstalling: false,
			setupLoading: false,
		});

		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={vi.fn()}
					rosterTabSlot={<div />}
					watercoolerTabSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		expect(screen.getByTestId('crew-setup-card')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-setup-hide-btn'));
		expect(screen.queryByTestId('crew-setup-card')).toBeNull();

		// Header exposes recoverable Show Setup button
		const restoreBtn = screen.getByTestId('crew-restore-setup-banner-btn');
		fireEvent.click(restoreBtn);
		expect(screen.getByTestId('crew-setup-card')).toBeTruthy();
	});

	it('wires Model Efficacy as 3rd tab, triggers loadModelEfficacy on tab switch & scope change, and integrates Escape ladder', async () => {
		const onClose = vi.fn();
		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={onClose}
					setupBannerSlot={<div />}
					rosterTabSlot={<div />}
					modelsTabSlot={<div data-testid="mock-models-slot" />}
					watercoolerTabSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		// Verify 4 tabs in exact order: Live Stage | Team Roster | Model Efficacy | Watercooler
		const tabGroup = screen.getByTestId('crew-modal-tabs');
		const tabButtons = Array.from(tabGroup.querySelectorAll('button')).map((b) =>
			b.getAttribute('data-testid')
		);
		expect(tabButtons).toEqual([
			'crew-modal-tabs-stage',
			'crew-modal-tabs-roster',
			'crew-modal-tabs-models',
			'crew-modal-tabs-watercooler',
		]);

		expect(loadModelEfficacyMock).not.toHaveBeenCalled();

		// Switch to Model Efficacy tab
		fireEvent.click(screen.getByTestId('crew-modal-tabs-models'));
		expect(screen.getByTestId('mock-models-slot')).toBeTruthy();
		await waitFor(() => {
			expect(loadModelEfficacyMock).toHaveBeenCalledTimes(1);
		});

		// Changing workspaceScope while on Model Efficacy reloads efficacy telemetry exactly once (no duplicate fetch)
		fireEvent.click(screen.getByTestId('crew-workspace-scope-all'));
		await waitFor(() => {
			expect(loadModelEfficacyMock).toHaveBeenCalledTimes(2);
		});

		// Escape ladder on Model Efficacy tab:
		// First Escape closes open drawer -> second clears background bucket filter -> third parks Crew HQ
		useCrewStore.setState({
			modelEfficacyBucketFilter: 'security',
			modelEfficacyDrawer: { kind: 'tuning' },
		});

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().modelEfficacyDrawer).toBeNull();
		expect(useCrewStore.getState().modelEfficacyBucketFilter).toBe('security');
		expect(onClose).not.toHaveBeenCalled();

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().modelEfficacyBucketFilter).toBe('all');
		expect(onClose).not.toHaveBeenCalled();

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('clears soloed session roster member on Escape without double-firing onClose or firing while parked, and avoids duplicate fetches on reopen', async () => {
		const onClose = vi.fn();
		const realSetVisibility = useCrewStore.getInitialState().setVisibility;
		const bridgeSetVisibility = vi.fn().mockResolvedValue(undefined);
		(window as unknown as { maestro?: unknown }).maestro = {
			crew: { setVisibility: bridgeSetVisibility },
		};

		useCrewStore.setState({
			activeTab: 'stage',
			visibilityPaused: false,
			selectedLiveSessionId: 'sess-1',
			selectedSessionRosterMemberId: 'neckbeard',
			setVisibility: realSetVisibility,
		});

		const { rerender } = render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen={false}
					onClose={onClose}
					setupBannerSlot={<div />}
					rosterTabSlot={<div />}
					modelsTabSlot={<div />}
					watercoolerTabSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		// While parked (isOpen=false), Escape must NOT clear selectedSessionRosterMemberId or fire onClose
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().selectedSessionRosterMemberId).toBe('neckbeard');
		expect(onClose).not.toHaveBeenCalled();

		// Reopen from parked state -> each open-hydration IPC runs strictly ONCE (no duplicate from setVisibility(false))
		loadSnapshotMock.mockClear();
		loadPushbacksMock.mockClear();
		loadMeterMock.mockClear();
		loadModelEfficacyMock.mockClear();

		rerender(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen={true}
					onClose={onClose}
					setupBannerSlot={<div />}
					rosterTabSlot={<div />}
					modelsTabSlot={<div />}
					watercoolerTabSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		await waitFor(() => {
			expect(bridgeSetVisibility).toHaveBeenCalledWith({ paused: false });
		});
		expect(loadSnapshotMock).toHaveBeenCalledTimes(1);
		expect(loadPushbacksMock).toHaveBeenCalledTimes(1);
		expect(loadMeterMock).toHaveBeenCalledTimes(1);

		// First Escape clears selectedSessionRosterMemberId ONLY (live session & modal remain open)
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().selectedSessionRosterMemberId).toBeNull();
		expect(useCrewStore.getState().selectedLiveSessionId).toBe('sess-1');
		expect(onClose).not.toHaveBeenCalled();

		// Second Escape clears selectedLiveSessionId
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().selectedLiveSessionId).toBeNull();
		expect(onClose).not.toHaveBeenCalled();

		// Third Escape parks Crew HQ
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('omits local dossier actions and skips local Model Efficacy fetch when a hosted Federation peer is selected', () => {
		useCrewStore.setState({
			activeTab: 'stage',
			selectedPeerId: 'peer-studio-mac',
			federationPeers: [
				{
					peerId: 'peer-studio-mac',
					hostLabel: 'studio-mac',
					connectionState: 'connected',
					stale: false,
					offline: false,
					latencyMs: 14,
					syncedAtMs: 1_750_000_000_000,
					activeTaskCount: 1,
					quarantinedEnclaveCount: 0,
				},
			],
			dossierModalPersonaId: 'hipster',
		});

		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen={true}
					onClose={vi.fn()}
					setupBannerSlot={<div />}
					rosterTabSlot={<div />}
					modelsTabSlot={<div data-testid="mock-models-slot" />}
					watercoolerTabSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		// Hosted Stage receives no local onOpenDossier handler and clears any open local dossier modal
		expect(screen.getByTestId('mock-crew-stage-view').getAttribute('data-has-open-dossier')).toBe(
			'false'
		);
		expect(screen.queryByText('Open Mock Dossier')).toBeNull();
		expect(useCrewStore.getState().dossierModalPersonaId).toBeNull();

		// Switching to Models tab while inspecting a hosted peer does NOT fire local loadModelEfficacy
		loadModelEfficacyMock.mockClear();
		fireEvent.click(screen.getByTestId('crew-modal-tabs-models'));
		expect(screen.getByTestId('mock-models-slot')).toBeTruthy();
		expect(loadModelEfficacyMock).not.toHaveBeenCalled();

		// Switching to Watercooler tab while inspecting a hosted peer renders local-only notice
		// and NEVER mounts the local Watercooler view or slot
		const selectFederationPeerMock = vi.fn().mockResolvedValue(null);
		useCrewStore.setState({ selectFederationPeer: selectFederationPeerMock });
		fireEvent.click(screen.getByTestId('crew-modal-tabs-watercooler'));
		const notice = screen.getByTestId('crew-watercooler-hosted-unavailable');
		expect(notice.textContent).toContain('Watercooler is local-only');
		expect(notice.textContent).toContain('studio-mac');
		expect(screen.queryByTestId('crew-watercooler-view')).toBeNull();

		fireEvent.click(screen.getByTestId('crew-watercooler-switch-local-btn'));
		expect(selectFederationPeerMock).toHaveBeenCalledWith(null);
	});
});
