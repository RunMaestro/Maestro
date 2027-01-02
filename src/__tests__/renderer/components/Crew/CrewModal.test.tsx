/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { createMockSession } from '../../../helpers/mockSession';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';
import { CrewModal } from '../../../../renderer/components/Crew/CrewModal';
import { CrewSetupCard } from '../../../../renderer/components/Crew/CrewSetupCard';
import { buildCrewCommands } from '../../../../renderer/components/QuickActionsModal/commands/crewCommands';
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';
import { DEFAULT_SHORTCUTS } from '../../../../renderer/constants/shortcuts';
import {
	availableShortcuts,
	isShortcutAvailable,
} from '../../../../renderer/utils/encoreShortcuts';
import { useKeyboardShortcutHelpers } from '../../../../renderer/hooks/keyboard/useKeyboardShortcutHelpers';
import { openUiSurface } from '../../../../renderer/utils/openUiSurface';
import { HamburgerMenuContent } from '../../../../renderer/components/SessionList/HamburgerMenuContent';
import { SidebarActions } from '../../../../renderer/components/SessionList/SidebarActions';
import { ENCORE_SECTIONS } from '../../../../renderer/components/Settings/tabs/EncoreTab/sections';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { computeCrewWorkspaceHash } from '../../../../renderer/utils/crewWorkspaceHash';
import { CREW_SETUP_PRESETS } from '../../../../shared/crew/constants';
import type {
	CrewSetupInstallPlan,
	CrewSetupProgressEvent,
	CrewSetupReadiness,
	CrewSetupValidationReceipt,
} from '../../../../shared/crew/types';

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

function makeMissingReadiness(overrides: Partial<CrewSetupReadiness> = {}): CrewSetupReadiness {
	return {
		ready: false,
		checkedAtMs: 1_750_000_000_000,
		hasGit: true,
		hasNode18Plus: true,
		nodeVersion: 'v22.10.0',
		cliInstalled: false,
		cliVersion: null,
		repoInstalled: false,
		installedPersonaIds: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
		expectedPersonaCount: 15,
		harnesses: [
			{ harnessId: 'claude', detected: true, synced: true },
			{ harnessId: 'codex', detected: true, synced: false },
			{ harnessId: 'antigravity', detected: true, synced: false, mode: 'agents' },
		],
		antigravityDriftDetected: true,
		missingComponents: [
			{
				id: 'cli',
				kind: 'cli',
				label: 'crew-flashmob CLI not found',
				detail: 'Install crew-flashmob to enable plan/status/doctor commands.',
				required: true,
			},
			{
				id: 'personas',
				kind: 'persona',
				label: 'Missing 10/15 personas',
				detail: 'Only 5 of 15 public personas are currently installed.',
				required: true,
			},
		],
		...overrides,
	};
}

function makeReadyReadiness(): CrewSetupReadiness {
	return {
		ready: true,
		checkedAtMs: 1_750_000_000_000,
		hasGit: true,
		hasNode18Plus: true,
		nodeVersion: 'v22.10.0',
		cliInstalled: true,
		cliVersion: '1.2.0',
		repoInstalled: true,
		installedPersonaIds: Array.from({ length: 15 }, (_, i) => `persona-${i}`),
		expectedPersonaCount: 15,
		harnesses: [
			{ harnessId: 'claude', detected: true, synced: true },
			{ harnessId: 'codex', detected: true, synced: true },
			{ harnessId: 'antigravity', detected: true, synced: true, mode: 'skills' },
		],
		antigravityDriftDetected: false,
		missingComponents: [],
	};
}

describe('CrewModal, App Wiring & Setup Card', () => {
	const setVisibilityMock = vi.fn().mockResolvedValue(undefined);
	const loadSnapshotMock = vi.fn().mockResolvedValue(undefined);
	const forceRefreshMock = vi.fn().mockResolvedValue(undefined);
	const loadSetupStatusMock = vi.fn().mockResolvedValue(null);
	const loadPushbacksMock = vi.fn().mockResolvedValue([]);
	const loadPostureMock = vi.fn().mockResolvedValue(null);
	const loadMeterMock = vi.fn().mockResolvedValue(null);
	const loadModelEfficacyMock = vi.fn().mockResolvedValue(null);
	const loadFederationPeersMock = vi.fn().mockResolvedValue([]);
	const loadDossierMock = vi.fn().mockResolvedValue(null);
	const unsubEvents = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		useModalStore.getState().closeModal('crewHq');
		useSettingsStore.setState((prev) => ({
			encoreFeatures: { ...prev.encoreFeatures, crew: false },
		}));
		useCrewStore.setState({
			activeTab: 'stage',
			workspaceScope: 'current',
			workspaceHash: undefined,
			floating: false,
			floatingPosition: null,
			selectedNodeId: null,
			selectedLiveSessionId: null,
			selectedSessionRosterMemberId: null,
			selectedPersonaId: null,
			dossierModalPersonaId: null,
			standupModalOpen: false,
			yearbookModalOpen: false,
			setupBannerDismissed: false,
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
			loadDossier: loadDossierMock,
			subscribeToEvents: () => unsubEvents,
		});
	});

	afterEach(() => {
		useSessionStore.setState({ activeSessionId: '', sessions: [] });
	});

	it('switches tabs, toggles floating mode, opens Standup/Yearbook, and refreshes telemetry', () => {
		const onClose = vi.fn();
		renderWithLayerStack(
			<CrewModal
				theme={mockTheme}
				isOpen
				onClose={onClose}
				setupBannerSlot={<div data-testid="mock-setup-banner" />}
				rosterTabSlot={<div data-testid="mock-roster-slot" />}
				watercoolerTabSlot={<div data-testid="mock-watercooler-slot" />}
				dossierDetailModalSlot={<div data-testid="mock-dossier-slot" />}
			/>
		);

		expect(screen.getByTestId('mock-crew-stage-view')).toBeTruthy();
		expect(loadSetupStatusMock).toHaveBeenCalledTimes(1);
		expect(loadPushbacksMock).toHaveBeenCalledTimes(1);
		expect(loadPostureMock).toHaveBeenCalledTimes(1);
		expect(loadMeterMock).toHaveBeenCalledTimes(1);
		expect(loadFederationPeersMock).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByTestId('crew-modal-tabs-roster'));
		expect(screen.getByTestId('mock-roster-slot')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-modal-tabs-watercooler'));
		expect(screen.getByTestId('mock-watercooler-slot')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-open-standup-btn'));
		expect(screen.getByTestId('mock-standup-modal')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-open-yearbook-btn'));
		expect(screen.getByTestId('mock-yearbook-modal')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-float-toggle'));
		expect(useCrewStore.getState().floating).toBe(true);

		fireEvent.click(screen.getByTestId('crew-refresh-btn'));
		expect(forceRefreshMock).toHaveBeenCalledTimes(1);
	});

	it.each(['docked', 'floating'])(
		'closes Workspace Posture before parking %s Crew HQ on Escape',
		(mode) => {
			const onClose = vi.fn();
			useCrewStore.setState({
				posture: {
					workspaceId: 'ws-posture',
					rigor: 'full',
					autonomy: 'strategic',
					personaRigorOverrides: {},
					persistenceTarget: 'maestro-cache',
					source: 'default',
					updatedAtMs: null,
					updatedBy: null,
				},
				postureLoading: false,
			});
			renderWithLayerStack(
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={onClose}
					rosterTabSlot={<div>Roster content</div>}
				/>
			);
			if (mode === 'floating') fireEvent.click(screen.getByTestId('crew-float-toggle'));
			fireEvent.click(screen.getByTestId('crew-modal-tabs-roster'));

			const trigger = screen.getByTestId('crew-posture-compact-trigger');
			fireEvent.click(trigger);
			const autonomyOption = screen.getByTestId('crew-posture-autonomy-control-strategic');
			autonomyOption.focus();
			fireEvent.keyDown(autonomyOption, { key: 'Escape' });

			expect(screen.queryByTestId('crew-posture-compact-popover')).toBeNull();
			expect(screen.getByText('Roster content')).toBeTruthy();
			expect(document.activeElement).toBe(trigger);
			expect(onClose).not.toHaveBeenCalled();

			fireEvent.keyDown(trigger, { key: 'Escape' });
			expect(onClose).toHaveBeenCalledTimes(1);
		}
	);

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

		renderWithLayerStack(
			<CrewModal
				theme={mockTheme}
				isOpen
				onClose={onClose}
				setupBannerSlot={<div />}
				dossierDetailModalSlot={<div />}
			/>
		);

		// Rung 1: Dismiss Desk Poke bubble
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

		fireEvent.click(screen.getByTestId('crew-modal-esc'));
		expect(onClose).toHaveBeenCalledTimes(2);
	});

	it('clears roster filter on Escape and pauses/resumes visibility on window blur/focus', () => {
		const onClose = vi.fn();
		useCrewStore.setState({
			activeTab: 'roster',
			rosterFilterQuery: 'edgelord',
		});

		renderWithLayerStack(
			<CrewModal
				theme={mockTheme}
				isOpen
				onClose={onClose}
				setupBannerSlot={<div />}
				rosterTabSlot={<div />}
				dossierDetailModalSlot={<div />}
			/>
		);

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().rosterFilterQuery).toBe('');
		expect(onClose).not.toHaveBeenCalled();

		fireEvent(window, new Event('blur'));
		expect(setVisibilityMock).toHaveBeenCalledWith(true);
		fireEvent(window, new Event('focus'));
		expect(setVisibilityMock).toHaveBeenCalledWith(false);
	});

	it('syncs crewStore.workspaceHash from the active session cwd when CrewModal opens', async () => {
		const expectedHash = await computeCrewWorkspaceHash('/tmp/crew-modal-active-ws');
		vi.mocked(window.maestro.crew.resolveWorkspaceHash).mockResolvedValueOnce({
			workspaceHash: expectedHash ?? 'a1b2c3d4e5f60001',
			canonicalPath: '/tmp/crew-modal-active-ws',
		} as never);
		useSessionStore.setState({
			activeSessionId: 'sess-active-1',
			sessions: [
				createMockSession({
					id: 'sess-active-1',
					cwd: '/tmp/crew-modal-active-ws',
					projectRoot: '/tmp/crew-modal-active-ws',
				}),
			],
		});

		renderWithLayerStack(
			<CrewModal
				theme={mockTheme}
				isOpen
				onClose={vi.fn()}
				setupBannerSlot={<div />}
				rosterTabSlot={<div />}
				watercoolerTabSlot={<div />}
				dossierDetailModalSlot={<div />}
			/>
		);

		await waitFor(
			() => {
				expect(useCrewStore.getState().workspaceHash).toBe(expectedHash);
			},
			{ interval: 5 }
		);
	});

	it('forwards sanitizedShareMode, copies exported dossier with toast feedback, and handles Standup Open in Crew HQ', async () => {
		const copySpy = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, 'clipboard', {
			value: { writeText: copySpy },
			configurable: true,
		});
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

		renderWithLayerStack(
			<CrewModal
				theme={mockTheme}
				isOpen
				onClose={vi.fn()}
				setupBannerSlot={<div />}
				rosterTabSlot={<div />}
				watercoolerTabSlot={<div />}
			/>
		);

		expect(screen.getByTestId('mock-standup-modal').getAttribute('data-sanitized')).toBe('true');
		fireEvent.click(screen.getByTestId('mock-standup-open-hq'));
		expect(useCrewStore.getState().standupModalOpen).toBe(false);
		expect(useCrewStore.getState().activeTab).toBe('stage');
		expect(useCrewStore.getState().focusedPushbackId).toBe('PB-777');
		expect(useCrewStore.getState().selectedTaskId).toBe('task-pb-777');

		const exportBtn = screen.getByTestId('crew-dossier-export-btn');
		expect(exportBtn.textContent).toContain('Export Sanitized');
		fireEvent.click(exportBtn);
		await waitFor(
			() => {
				expect(copySpy).toHaveBeenCalledWith('# Sanitized Dossier Content');
				expect(
					useNotificationStore.getState().toasts.some((t) => t.title === 'Dossier Exported')
				).toBe(true);
				expect((exportBtn as HTMLButtonElement).disabled).toBe(false);
			},
			{ interval: 5 }
		);

		fireEvent.click(exportBtn);
		await waitFor(
			() => {
				expect(
					useNotificationStore.getState().toasts.some((t) => t.title === 'Dossier Export Failed')
				).toBe(true);
			},
			{ interval: 5 }
		);
	});

	it('lets the user hide and recover the compact setup banner from Crew HQ header', () => {
		useCrewStore.setState({
			setupBannerDismissed: false,
			setupReadiness: makeMissingReadiness({ installedPersonaIds: [] }),
			setupError: null,
			setupInstalling: false,
			setupLoading: false,
		});

		renderWithLayerStack(
			<CrewModal
				theme={mockTheme}
				isOpen
				onClose={vi.fn()}
				rosterTabSlot={<div />}
				watercoolerTabSlot={<div />}
				dossierDetailModalSlot={<div />}
			/>
		);

		expect(screen.getByTestId('crew-setup-card')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-setup-hide-btn'));
		expect(screen.queryByTestId('crew-setup-card')).toBeNull();

		fireEvent.click(screen.getByTestId('crew-restore-setup-banner-btn'));
		expect(screen.getByTestId('crew-setup-card')).toBeTruthy();
	});

	it('loads Model Efficacy on tab switch & scope change and unwinds drawer/filter via Escape', async () => {
		const onClose = vi.fn();
		renderWithLayerStack(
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
		);

		expect(loadModelEfficacyMock).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId('crew-modal-tabs-models'));
		expect(screen.getByTestId('mock-models-slot')).toBeTruthy();
		await waitFor(
			() => {
				expect(loadModelEfficacyMock).toHaveBeenCalledTimes(1);
			},
			{ interval: 5 }
		);

		fireEvent.click(screen.getByTestId('crew-workspace-scope-all'));
		await waitFor(
			() => {
				expect(loadModelEfficacyMock).toHaveBeenCalledTimes(2);
			},
			{ interval: 5 }
		);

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

	it('ignores Escape while parked, avoids duplicate open-hydration on reopen, and unwinds soloed roster member first', async () => {
		const onClose = vi.fn();
		const realSetVisibility = useCrewStore.getInitialState().setVisibility;
		const bridgeSetVisibility = vi.mocked(window.maestro.crew.setVisibility);
		bridgeSetVisibility.mockResolvedValue({ ok: true });

		useCrewStore.setState({
			activeTab: 'stage',
			visibilityPaused: false,
			selectedLiveSessionId: 'sess-1',
			selectedSessionRosterMemberId: 'neckbeard',
			setVisibility: realSetVisibility,
		});

		const { rerender } = renderWithLayerStack(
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
		);

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().selectedSessionRosterMemberId).toBe('neckbeard');
		expect(onClose).not.toHaveBeenCalled();

		loadSnapshotMock.mockClear();
		loadPushbacksMock.mockClear();
		loadMeterMock.mockClear();
		loadModelEfficacyMock.mockClear();

		rerender(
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
		);

		await waitFor(
			() => {
				expect(bridgeSetVisibility).toHaveBeenCalledWith({ paused: false });
			},
			{ interval: 5 }
		);
		expect(loadSnapshotMock).toHaveBeenCalledTimes(1);
		expect(loadPushbacksMock).toHaveBeenCalledTimes(1);
		expect(loadMeterMock).toHaveBeenCalledTimes(1);

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().selectedSessionRosterMemberId).toBeNull();
		expect(useCrewStore.getState().selectedLiveSessionId).toBe('sess-1');
		expect(onClose).not.toHaveBeenCalled();

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().selectedLiveSessionId).toBeNull();
		expect(onClose).not.toHaveBeenCalled();

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('isolates hosted Federation peer views from local dossier/efficacy/watercooler actions', () => {
		const selectFederationPeerMock = vi.fn().mockResolvedValue(null);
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
			selectFederationPeer: selectFederationPeerMock,
		});

		renderWithLayerStack(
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
		);

		expect(screen.getByTestId('mock-crew-stage-view').getAttribute('data-has-open-dossier')).toBe(
			'false'
		);
		expect(useCrewStore.getState().dossierModalPersonaId).toBeNull();

		loadModelEfficacyMock.mockClear();
		fireEvent.click(screen.getByTestId('crew-modal-tabs-models'));
		expect(loadModelEfficacyMock).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId('crew-modal-tabs-watercooler'));
		expect(screen.getByTestId('crew-watercooler-hosted-unavailable').textContent).toContain(
			'studio-mac'
		);
		fireEvent.click(screen.getByTestId('crew-watercooler-switch-local-btn'));
		expect(selectFederationPeerMock).toHaveBeenCalledWith(null);
	});

	it('enforces Encore gating across shortcuts, commands, openUiSurface, LayerStack priorities, and app triggers', async () => {
		expect(MODAL_PRIORITIES.CREW_DOSSIER_DETAIL).toBeGreaterThan(MODAL_PRIORITIES.CREW_HQ);
		expect(ENCORE_SECTIONS.find((s) => s.flag === 'crew')?.settingIds).toEqual(
			expect.arrayContaining(['encore-crew', 'encore-crew-setup', 'encore-crew-chaos-drill'])
		);

		// Control+Meta+c matches openCrew without hijacking Cmd+C or Ctrl+C
		const { result } = renderHook(() =>
			useKeyboardShortcutHelpers({ shortcuts: DEFAULT_SHORTCUTS, tabShortcuts: {} })
		);
		expect(
			result.current.isPaneShortcut(
				new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', metaKey: true }),
				'openCrew'
			)
		).toBe(false);
		expect(
			result.current.isPaneShortcut(
				new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true }),
				'openCrew'
			)
		).toBe(false);
		expect(
			result.current.isPaneShortcut(
				new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, metaKey: true }),
				'openCrew'
			)
		).toBe(true);

		expect(isShortcutAvailable('openCrew', { crew: false })).toBe(false);
		expect(availableShortcuts(DEFAULT_SHORTCUTS, { crew: false }).openCrew).toBeUndefined();
		expect(isShortcutAvailable('openCrew', { crew: true })).toBe(true);

		// buildCrewCommands gated on crewEnabled and wires all 8 commands + fallbacks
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
		const cmds = buildCrewCommands({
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
		expect(cmds).toHaveLength(8);
		for (const cmd of cmds) cmd.action();
		expect(openCrewStandup).toHaveBeenCalledTimes(1);
		expect(openCrewYearbook).toHaveBeenCalledTimes(1);
		expect(runCrewChaosDrill).toHaveBeenCalledTimes(1);

		// openUiSurface refuses when off, deep-links when on
		expect(openUiSurface('crew', 'roster', { persona: 'hipster' }).ok).toBe(false);

		// The hamburger menu's footer prints the version, a build-time constant.
		vi.stubGlobal('__APP_VERSION__', '1.0.0');
		const setMenuOpen = vi.fn();
		const origLoadSettings = useCrewStore.getInitialState().loadSettings;
		const origLoadStatus = useCrewStore.getInitialState().loadStatus;
		const origLoadMeter = useCrewStore.getInitialState().loadMeter;
		const loadSettingsStub = vi.fn().mockResolvedValue(null);
		const loadStatusStub = vi.fn().mockResolvedValue(null);
		const loadMeterStub = vi.fn().mockResolvedValue(null);

		try {
			useCrewStore.setState({
				settings: null,
				status: null,
				meterSnapshot: null,
				loadSettings: loadSettingsStub,
				loadStatus: loadStatusStub,
				loadMeter: loadMeterStub,
			});

			const { rerender } = render(
				<>
					<HamburgerMenuContent theme={mockTheme} setMenuOpen={setMenuOpen} />
					<SidebarActions
						theme={mockTheme}
						leftSidebarOpen={true}
						hasNoSessions={false}
						shortcuts={DEFAULT_SHORTCUTS}
						showUnreadAgentsOnly={false}
						hasUnreadAgents={false}
						addNewSession={vi.fn()}
						toggleShowUnreadAgentsOnly={vi.fn()}
					/>
				</>
			);
			expect(screen.queryByTestId('hamburger-crew-hq')).toBeNull();
			expect(screen.queryByTestId('sidebar-footer-crew-trigger')).toBeNull();

			act(() => {
				useSettingsStore.setState((prev) => ({
					encoreFeatures: { ...prev.encoreFeatures, crew: true },
				}));
			});

			expect(openUiSurface('crew', 'roster', { persona: 'hipster' }).ok).toBe(true);
			expect(useCrewStore.getState().activeTab).toBe('roster');
			expect(useCrewStore.getState().selectedPersonaId).toBe('hipster');
			useModalStore.getState().closeModal('crewHq');

			rerender(
				<>
					<HamburgerMenuContent theme={mockTheme} setMenuOpen={setMenuOpen} />
					<SidebarActions
						theme={mockTheme}
						leftSidebarOpen={true}
						hasNoSessions={false}
						shortcuts={DEFAULT_SHORTCUTS}
						showUnreadAgentsOnly={false}
						hasUnreadAgents={false}
						addNewSession={vi.fn()}
						toggleShowUnreadAgentsOnly={vi.fn()}
					/>
				</>
			);

			fireEvent.click(screen.getByTestId('hamburger-crew-hq'));
			expect(useModalStore.getState().modals.get('crewHq')?.open).toBe(true);
			expect(setMenuOpen).toHaveBeenCalledWith(false);
			expect(await screen.findByTestId('sidebar-footer-crew-trigger')).toBeTruthy();

			await waitFor(
				() => {
					expect(loadSettingsStub).toHaveBeenCalledTimes(1);
					expect(loadStatusStub).toHaveBeenCalledTimes(1);
					expect(loadMeterStub).toHaveBeenCalledTimes(1);
				},
				{ interval: 5 }
			);
		} finally {
			useCrewStore.setState({
				loadSettings: origLoadSettings,
				loadStatus: origLoadStatus,
				loadMeter: origLoadMeter,
			});
		}
	});
});

describe('CrewSetupCard Flows & Repair Preservation', () => {
	beforeEach(() => {
		useCrewStore.setState({ setupBannerDismissed: false });
	});

	it('triggers One-Click Install, dry-run preview across all presets, progress cancel, and ready receipt actions', () => {
		const onInstall = vi.fn();
		const onPreview = vi.fn();
		const onCancel = vi.fn();
		const onValidate = vi.fn();
		const onUpdate = vi.fn();
		const plan: CrewSetupInstallPlan = {
			options: {
				preset: 'founding-5',
				harnesses: ['claude', 'codex', 'antigravity'],
				antigravityMode: 'skills',
				dryRun: true,
			},
			repoTargetLabel: '~/.local/share/crew-flashmob/repos/CrewFlashMob',
			personasToInstall: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
			harnessesToConfigure: ['claude', 'codex', 'antigravity'],
			steps: ['git clone https://github.com/openasocket/CrewFlashMob.git'],
			dryRun: true,
		};

		const { rerender } = render(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={makeMissingReadiness()}
				planOverride={plan}
				installingOverride={false}
				onInstall={onInstall}
				onPreview={onPreview}
				onCancel={onCancel}
				onValidate={onValidate}
				onUpdate={onUpdate}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-setup-install-btn'));
		expect(onInstall).toHaveBeenCalledWith(
			expect.objectContaining({ preset: 'all', antigravityMode: 'skills', dryRun: false })
		);

		fireEvent.click(screen.getByTestId('crew-setup-customize-toggle'));
		for (const presetId of CREW_SETUP_PRESETS) {
			expect(screen.getByTestId(`crew-setup-preset-${presetId}`)).toBeTruthy();
		}
		fireEvent.click(screen.getByTestId('crew-setup-preset-founding-5'));
		fireEvent.click(screen.getByTestId('crew-setup-preview-btn'));
		expect(onPreview).toHaveBeenCalledWith(
			expect.objectContaining({ preset: 'founding-5', dryRun: true })
		);

		const progress: CrewSetupProgressEvent = {
			phase: 'installing_personas',
			percent: 55,
			stepLabel: 'Installing 15 public personas...',
			logTail: ['Synced hipster'],
			timestampMs: 1_750_000_000_000,
		};
		rerender(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={makeMissingReadiness()}
				progressOverride={progress}
				installingOverride={true}
				onCancel={onCancel}
			/>
		);
		fireEvent.click(screen.getByTestId('crew-setup-log-toggle'));
		expect(screen.getByTestId('crew-setup-log-drawer').textContent).toContain('Synced hipster');
		fireEvent.click(screen.getByTestId('crew-setup-cancel-btn'));
		expect(onCancel).toHaveBeenCalledTimes(1);

		const warnValidation: CrewSetupValidationReceipt = {
			passed: false,
			validatedAtMs: 1_750_000_000_000,
			checks: [{ id: 'doctor', label: 'crew-flashmob doctor', passed: false, detail: '1 warning' }],
			readiness: makeReadyReadiness(),
			chaosDrill: null,
			summary: 'doctor reported warning',
		};
		rerender(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={makeReadyReadiness()}
				validationOverride={warnValidation}
				installingOverride={false}
				onValidate={onValidate}
				onUpdate={onUpdate}
			/>
		);
		expect(screen.getByTestId('crew-setup-ready').textContent).toContain('doctor WARN');
		fireEvent.click(screen.getByTestId('crew-setup-revalidate-btn'));
		expect(onValidate).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByTestId('crew-setup-update-btn'));
		expect(onUpdate).toHaveBeenCalledTimes(1);
	});

	it('routes Retry after failed Update back to Update and keeps ready-state errors inline', () => {
		const onInstall = vi.fn();
		const onUpdate = vi.fn();
		const onProbe = vi.fn();

		const { rerender } = render(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={makeReadyReadiness()}
				installingOverride={false}
				errorOverride="Transient check timeout"
				onInstall={onInstall}
				onUpdate={onUpdate}
				onProbeStatus={onProbe}
			/>
		);

		expect(screen.getByTestId('crew-setup-ready-error').textContent).toContain(
			'Transient check timeout'
		);
		expect(screen.queryByTestId('crew-setup-retry-btn')).toBeNull();
		fireEvent.click(screen.getByTestId('crew-setup-ready-recheck-btn'));
		expect(onProbe).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByTestId('crew-setup-update-btn'));
		const initialUpdateOpts = onUpdate.mock.calls[0][0];

		rerender(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={makeMissingReadiness()}
				installingOverride={false}
				errorOverride="Post-update validation failed"
				onInstall={onInstall}
				onUpdate={onUpdate}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-setup-retry-btn'));
		expect(onUpdate).toHaveBeenCalledTimes(2);
		expect(onUpdate).toHaveBeenLastCalledWith(initialUpdateOpts);
		expect(onInstall).not.toHaveBeenCalled();
	});

	it('preserves savedPreset and expectedPersonaIds when repairing a partial install (CodeRabbit I11)', () => {
		const onInstall = vi.fn();
		const customRepairReadiness = makeMissingReadiness({
			cliInstalled: true,
			cliVersion: '1.2.0',
			repoInstalled: true,
			savedPreset: 'custom',
			installedPersonaIds: ['rainmaker'],
			expectedPersonaIds: ['rainmaker', 'neckbeard', 'edgelord'],
			expectedPersonaCount: 3,
			harnesses: [
				{ harnessId: 'claude', detected: true, synced: true },
				{ harnessId: 'codex', detected: true, synced: false },
			],
		});

		const { rerender } = render(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={customRepairReadiness}
				installingOverride={false}
				onInstall={onInstall}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-setup-install-btn'));
		expect(onInstall).toHaveBeenCalledWith(
			expect.objectContaining({
				preset: 'custom',
				personas: ['rainmaker', 'neckbeard', 'edgelord'],
				dryRun: false,
			})
		);

		// Also preserves explicit named savedPreset (e.g. founding-5) when partial personas are missing
		onInstall.mockClear();
		const namedRepairReadiness = makeMissingReadiness({
			cliInstalled: true,
			repoInstalled: true,
			savedPreset: 'founding-5',
			installedPersonaIds: ['rainmaker', 'neckbeard'],
			expectedPersonaIds: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
			expectedPersonaCount: 5,
		});
		rerender(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={namedRepairReadiness}
				installingOverride={false}
				onInstall={onInstall}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-setup-install-btn'));
		expect(onInstall).toHaveBeenCalledWith(
			expect.objectContaining({
				preset: 'founding-5',
				dryRun: false,
			})
		);
	});
});
