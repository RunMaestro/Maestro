/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { createMockSession } from '../../../helpers/mockSession';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { clearCrewWorkspaceHashCache } from '../../../../renderer/utils/crewWorkspaceHash';
import { GitDiffViewer } from '../../../../renderer/components/GitDiffViewer';
import { CrewDiffAttributionPill } from '../../../../renderer/components/Crew/CrewDiffAttributionPill';
import { CrewEfficiencyQuadrant } from '../../../../renderer/components/Crew/CrewEfficiencyQuadrant';
import { CrewChemistryMatrix } from '../../../../renderer/components/Crew/CrewChemistryMatrix';
import { CrewTrophyCase } from '../../../../renderer/components/Crew/CrewTrophyCase';
import { CrewRosterView } from '../../../../renderer/components/Crew/CrewRosterView';
import type {
	CrewChemistryReport,
	CrewDiffAttributionMap,
	CrewQuadrantReport,
	CrewTrophyCase as CrewTrophyCaseData,
} from '../../../../shared/crew/types';

const SAMPLE_DIFF = [
	'diff --git a/src/core/ledger.ts b/src/core/ledger.ts',
	'index 1111111..2222222 100644',
	'--- a/src/core/ledger.ts',
	'+++ b/src/core/ledger.ts',
	'@@ -1,2 +1,3 @@',
	' export const a = 1;',
	'+export const b = 2;',
	' export const c = 3;',
].join('\n');

function makeQuadrantReport(): CrewQuadrantReport {
	return {
		scope: {
			workspaceScope: 'all',
			workspaceHash: null,
			enclaveId: null,
			enclaveIsolationNotice:
				'All Workspaces (commercial compartment only; regulated enclaves excluded)',
			regulatedRowsWithheldCount: 2,
			poisonedRowsRejectedCount: 0,
			horizon: '1m',
			windowMode: 'rolling',
			windowStartMs: 1_700_000_000_000,
			windowEndMs: 1_702_592_000_000,
		},
		xAxisMode: 'vv_per_dollar',
		xAxisFallbackReason: null,
		fleetPricedTurnCoveragePct: 95,
		thresholdMode: 'bounded_fleet_median',
		xThreshold: 8.5,
		yThresholdPct: 80,
		maxPointsCap: 200,
		points: [
			{
				personaId: 'neckbeard',
				displayName: 'NeckBeard',
				squad: 'build',
				nEvaluated: 12,
				scoredVvEligibleSlices: 12,
				sampleTier: 'developing',
				xValue: 14.2,
				vvPerDollar: 14.2,
				vvPer1mBillableTokens: 120,
				firstPassGateRatePct: 91.7,
				firstPassWilson95CiPct: [64.6, 98.5],
				totalAuditedVv: 85,
				scoredCostUsd: 6,
				scoredBillableTokens: 700_000,
				pricedTurnCoveragePct: 100,
				archetype: 'surgical_ace',
				bubbleRadiusPx: 24,
				zeroVvIndicator: false,
			},
		],
		overflowBucket: null,
		lowSampleBench: [
			{
				personaId: 'storyteller',
				displayName: 'StoryTeller',
				squad: 'growth',
				nEvaluated: 2,
				scoredVvEligibleSlices: 2,
				tierCUnverifiedTurns: 4,
				firstPassGateRatePct: 100,
				totalAuditedVv: 10,
				scoredCostUsd: 1,
				benchReason: 'insufficient_verified_runs',
			},
		],
		sanitized: false,
		generatedAtMs: 1_702_592_000_000,
	};
}

function makeChemistryReport(): CrewChemistryReport {
	return {
		scope: {
			workspaceScope: 'all',
			workspaceHash: null,
			enclaveId: null,
			enclaveIsolationNotice:
				'All Workspaces (commercial compartment only; regulated enclaves excluded)',
			regulatedRowsWithheldCount: 1,
			poisonedRowsRejectedCount: 0,
			horizon: '1m',
			windowMode: 'rolling',
			windowStartMs: 1_700_000_000_000,
			windowEndMs: 1_702_592_000_000,
		},
		maxPersonasCap: 32,
		maxCellsCap: 496,
		uiDefaultCap: 16,
		writers: ['neckbeard', 'hipster', 'storyteller'],
		verifiers: ['edgelord', 'rainmaker', 'cloutchaser'],
		omittedPersonaCount: 0,
		omittedCellCount: 0,
		cells: [
			{
				writerPersonaId: 'neckbeard',
				verifierPersonaId: 'edgelord',
				sharedSlices: 16,
				approvedSlices: 16,
				acceptedSlices: 16,
				firstPassSlices: 16,
				rejectedSlices: 0,
				meetsEarlySignal: true,
				meetsMinSample: true,
				sampleTier: 'developing',
				provenanceBreakdown: { tierBExplicitSlices: 16, tierACooccurrenceSlices: 0 },
				pairFirstPassRatePct: 100,
				pairFirstPassWilson95CiPct: [80.6, 100],
				pairRejectionRatePct: 0,
				avgReviewRounds: 1,
				crossFamilySlices: 16,
				crossFamilyDefectCatchRatePct: 0,
				crossFamilyWilson95CiPct: [0, 19.4],
				crossFamilySampleAdequate: true,
				sameFamilySlices: 0,
				sameFamilyDefectCatchRatePct: null,
				unverifiedModelFamilySlices: 0,
				combinedCostPerAcceptedSliceUsd: 1.4,
				combinedBillableTokensPerAcceptedSlice: 18_000,
				costCompleteness: 'writer_and_verifier',
				pairPricedCoveragePct: 100,
				rubberStampStatus: 'confirmed_rubber_stamp',
				rubberStampBadge: 'Rubber-Stamp Alert',
				downstreamDefectCanonicalIds: ['ledger:release:rel-bad-7'],
				sameFamilyEchoChamber: false,
				receiptRefs: ['flashmob:fm-1:slice:s-1'],
			},
			{
				writerPersonaId: 'hipster',
				verifierPersonaId: 'rainmaker',
				sharedSlices: 15,
				approvedSlices: 15,
				acceptedSlices: 15,
				firstPassSlices: 15,
				rejectedSlices: 0,
				meetsEarlySignal: true,
				meetsMinSample: true,
				sampleTier: 'developing',
				provenanceBreakdown: { tierBExplicitSlices: 15, tierACooccurrenceSlices: 0 },
				pairFirstPassRatePct: 100,
				pairFirstPassWilson95CiPct: [79.6, 100],
				pairRejectionRatePct: 0,
				avgReviewRounds: 1,
				crossFamilySlices: 15,
				crossFamilyDefectCatchRatePct: 0,
				crossFamilyWilson95CiPct: [0, 20.4],
				crossFamilySampleAdequate: true,
				sameFamilySlices: 0,
				sameFamilyDefectCatchRatePct: null,
				unverifiedModelFamilySlices: 0,
				combinedCostPerAcceptedSliceUsd: null,
				combinedBillableTokensPerAcceptedSlice: 12_000,
				costCompleteness: 'unpriced',
				pairPricedCoveragePct: 0,
				rubberStampStatus: 'low_friction_check_rigor',
				rubberStampBadge: 'Low-Friction / Check Rigor',
				downstreamDefectCanonicalIds: [],
				sameFamilyEchoChamber: false,
				receiptRefs: ['flashmob:fm-2:slice:s-1'],
			},
			{
				writerPersonaId: 'storyteller',
				verifierPersonaId: 'cloutchaser',
				sharedSlices: 3,
				approvedSlices: 3,
				acceptedSlices: 3,
				firstPassSlices: 2,
				rejectedSlices: 1,
				meetsEarlySignal: true,
				meetsMinSample: false,
				sampleTier: 'early_signal',
				provenanceBreakdown: { tierBExplicitSlices: 3, tierACooccurrenceSlices: 0 },
				pairFirstPassRatePct: 66.7,
				pairFirstPassWilson95CiPct: [20.8, 93.9],
				pairRejectionRatePct: 33.3,
				avgReviewRounds: 1.33,
				crossFamilySlices: 3,
				crossFamilyDefectCatchRatePct: 33.3,
				crossFamilyWilson95CiPct: [6.1, 79.2],
				crossFamilySampleAdequate: false,
				sameFamilySlices: 0,
				sameFamilyDefectCatchRatePct: null,
				unverifiedModelFamilySlices: 0,
				combinedCostPerAcceptedSliceUsd: 0.9,
				combinedBillableTokensPerAcceptedSlice: 9_000,
				costCompleteness: 'writer_only',
				pairPricedCoveragePct: 100,
				rubberStampStatus: 'insufficient_sample',
				rubberStampBadge: null,
				downstreamDefectCanonicalIds: [],
				sameFamilyEchoChamber: false,
				receiptRefs: ['flashmob:fm-3:slice:s-1'],
			},
		],
		verifierRigor: [],
		bestDuo: {
			writerPersonaId: 'hipster',
			verifierPersonaId: 'rainmaker',
			reason: '100% 1st-pass across 15 verified slices',
		},
		highestFrictionPair: null,
		selfChecksExcludedCount: 0,
		unmatchedMultiVerifierMilestones: 0,
		sanitized: false,
		generatedAtMs: 1_702_592_000_000,
	};
}

function makeTrophyCase(unlocked: boolean): CrewTrophyCaseData {
	return {
		personaId: 'edgelord',
		scope: {
			workspaceScope: 'current',
			workspaceHash: 'ws-1',
			enclaveId: null,
			enclaveIsolationNotice: null,
			regulatedRowsWithheldCount: 0,
			poisonedRowsRejectedCount: 0,
			horizon: 'all',
			windowMode: 'rolling',
			windowStartMs: null,
			windowEndMs: 1_702_592_000_000,
		},
		unlockedCount: unlocked ? 2 : 0,
		totalCount: 5,
		sanitized: false,
		generatedAtMs: 1_702_592_000_000,
		trophies: [
			{
				trophyId: 'clean_sweep_streak',
				title: 'Clean Sweep Streak',
				description: '10+ consecutive first-pass verified gates',
				unlocked,
				unlockedAtMs: unlocked ? 1_702_000_000_000 : null,
				currentValue: unlocked ? 12 : 3,
				targetValue: 10,
				unit: 'slices',
				progressPct: unlocked ? 100 : 30,
				proofIds: unlocked ? ['ledger:stat:11', 'ledger:stat:12'] : [],
				totalQualifyingReceipts: unlocked ? 12 : 3,
				proofHash: unlocked ? 'abc123def456' : null,
				projectNames: ['maestro'],
				summaryLine: unlocked ? '12 consecutive 1st-pass verified gates' : '3/10 gates',
				winningCanonicalId: unlocked ? 'ledger:stat:12' : null,
			},
			{
				trophyId: 'shield_wall',
				title: 'Shield Wall',
				description: '>= 10 verified critical attack vectors blocked',
				unlocked,
				unlockedAtMs: unlocked ? 1_702_100_000_000 : null,
				currentValue: unlocked ? 14 : 0,
				targetValue: 10,
				unit: 'vectors',
				progressPct: unlocked ? 100 : 0,
				proofIds: unlocked ? ['ledger:stat:99'] : [],
				totalQualifyingReceipts: unlocked ? 14 : 0,
				proofHash: unlocked ? 'deadbeef1234' : null,
				projectNames: ['maestro'],
				summaryLine: unlocked ? '14 verified critical attack vectors blocked' : '0 vectors',
				winningCanonicalId: unlocked ? 'ledger:stat:99' : null,
			},
		],
	};
}

function makeAttrMap(filePath = 'src/core/ledger.ts'): CrewDiffAttributionMap {
	return {
		workspaceHash: 'ws-1',
		workspaceLabel: 'demo',
		ref: null,
		headSha: 'abc1234',
		generatedAtMs: 1_750_000_000_000,
		sanitized: false,
		fileCap: 200,
		totalFilesInspected: 1,
		truncatedCount: 0,
		files: {
			[filePath]: {
				relPath: filePath,
				provenance: 'ledger_verified',
				authorPersonaId: 'neckbeard',
				verifierPersonaId: 'edgelord',
				verifierVerdict: 'pass',
				receiptRef: 'ledger:stat:42+flashmob:demo#post-5',
				flashmobSlug: 'demo',
				boardPostNumber: 5,
			},
		},
	};
}

describe('CrewAnalyticsAndDiff (GitDiffViewer Attribution, Quadrant, Chemistry & Trophy Case)', () => {
	const origEncore = useSettingsStore.getState().encoreFeatures;

	beforeEach(() => {
		vi.clearAllMocks();
		clearCrewWorkspaceHashCache();
		vi.mocked(window.maestro.crew.getDiffAttribution).mockResolvedValue({ files: {} } as never);
		vi.mocked(window.maestro.crew.getEfficiencyQuadrant).mockResolvedValue(null);
		vi.mocked(window.maestro.crew.getChemistryMatrix).mockResolvedValue(null);
		vi.mocked(window.maestro.crew.resolveWorkspaceHash).mockImplementation(
			async (req) =>
				({
					workspaceHash: 'a1b2c3d4e5f60001',
					canonicalPath: req.workspacePath,
				}) as never
		);
		useSettingsStore.setState({
			encoreFeatures: { ...origEncore, crew: true },
			colorBlindMode: false,
		});
		useSessionStore.setState({ activeSessionId: '', sessions: [] });
		useCrewStore.setState({
			selectedPeerId: null,
			federationPeers: [],
			federationSnapshot: null,
			workspaceScope: 'all',
			workspaceHash: undefined,
		});
	});

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: origEncore });
		useSessionStore.setState({ activeSessionId: '', sessions: [] });
	});

	it('registers unique MODAL_PRIORITIES.CREW_DIFF_ATTRIBUTION_POPOVER = 201 (> GIT_DIFF)', () => {
		expect(MODAL_PRIORITIES.CREW_DIFF_ATTRIBUTION_POPOVER).toBe(201);
		expect(MODAL_PRIORITIES.CREW_DIFF_ATTRIBUTION_POPOVER).toBeGreaterThan(
			MODAL_PRIORITIES.GIT_DIFF
		);
		const owners = Object.keys(MODAL_PRIORITIES).filter(
			(k) =>
				MODAL_PRIORITIES[k as keyof typeof MODAL_PRIORITIES] ===
				MODAL_PRIORITIES.CREW_DIFF_ATTRIBUTION_POPOVER
		);
		expect(owners).toEqual(['CREW_DIFF_ATTRIBUTION_POPOVER']);
	});

	it('lazy-loads sibling CrewDiffAttributionPill with popover navigation, gates on Encore & SSH, and clears stale attribution on diff change/failure', async () => {
		// 1. Encore OFF hides attribution toggle
		useSettingsStore.setState({ encoreFeatures: { ...origEncore, crew: false } });
		const offView = renderWithLayerStack(
			<GitDiffViewer diffText={SAMPLE_DIFF} cwd="/repo/demo" theme={mockTheme} onClose={vi.fn()} />
		);
		expect(screen.queryByTestId('git-diff-crew-attribution-toggle')).toBeNull();
		offView.unmount();

		// 2. Encore ON + preloaded attribution map -> lazy pill renders as sibling button & opens popover
		useSettingsStore.setState({ encoreFeatures: { ...origEncore, crew: true } });
		const onOpenDossier = vi.fn();
		const attrView = renderWithLayerStack(
			<GitDiffViewer
				diffText={SAMPLE_DIFF}
				cwd="/repo/demo"
				theme={mockTheme}
				onClose={vi.fn()}
				crewAttributionMap={makeAttrMap()}
				onOpenCrewDossier={onOpenDossier}
			/>
		);

		const pill = await screen.findByTestId('crew-diff-attribution-pill');
		expect(pill.closest('button')).toBe(pill);
		expect(screen.getByTestId('crew-diff-provenance-badge').textContent).toBe('Ledger Verified');
		fireEvent.click(pill);
		expect(screen.getByTestId('crew-diff-attribution-popover')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-diff-open-dossier-btn'));
		expect(onOpenDossier).toHaveBeenCalledWith('neckbeard');
		attrView.unmount();

		// Direct pill provenance variants (Board Slice & Git Trailer Unverified)
		const directPill = renderWithLayerStack(
			<CrewDiffAttributionPill
				theme={mockTheme}
				colorBlindMode={false}
				attribution={{
					relPath: 'src/a.ts',
					provenance: 'board_slice',
					authorPersonaId: 'hipster',
				}}
			/>
		);
		expect(screen.getByTestId('crew-diff-provenance-badge').textContent).toBe('Board Slice');
		directPill.rerender(
			<CrewDiffAttributionPill
				theme={mockTheme}
				colorBlindMode={false}
				attribution={{
					relPath: 'src/b.ts',
					provenance: 'git_trailer_unverified',
					authorPersonaId: 'rainmaker',
				}}
			/>
		);
		expect(screen.getByTestId('crew-diff-provenance-badge').textContent).toBe(
			'Git Trailer (Unverified)'
		);
		directPill.unmount();

		// 3. SSH diff hides Crew attribution and never calls local getDiffAttribution
		const getDiffAttribution = vi.mocked(window.maestro.crew.getDiffAttribution);
		const sshView = renderWithLayerStack(
			<GitDiffViewer
				diffText={SAMPLE_DIFF}
				cwd="/shared/repo/path"
				pinnedSshRemoteId="ssh-prod-1"
				crewAttributionMap={makeAttrMap()}
				theme={mockTheme}
				onClose={vi.fn()}
			/>
		);
		expect(screen.queryByTestId('git-diff-crew-attribution-toggle')).toBeNull();
		expect(screen.queryByTestId('crew-diff-attribution-pill')).toBeNull();
		expect(getDiffAttribution).not.toHaveBeenCalled();
		sshView.unmount();

		// 4. Local diff fetches attribution on toggle and clears stale provenance when switching to a failing repo
		getDiffAttribution
			.mockResolvedValueOnce(makeAttrMap('src/core/ledger.ts'))
			.mockRejectedValueOnce(new Error('Attribution IPC failed'));

		const localView = renderWithLayerStack(
			<GitDiffViewer
				diffText={SAMPLE_DIFF}
				cwd="/repo/a"
				theme={mockTheme}
				onClose={vi.fn()}
				sessionId="sess-a"
			/>
		);
		fireEvent.click(screen.getByTestId('git-diff-crew-attribution-toggle'));
		expect((await screen.findByTestId('crew-diff-provenance-badge')).textContent).toBe(
			'Ledger Verified'
		);

		localView.rerender(
			<GitDiffViewer
				diffText={SAMPLE_DIFF}
				cwd="/repo/b"
				theme={mockTheme}
				onClose={vi.fn()}
				sessionId="sess-b"
			/>
		);
		await waitFor(() => expect(getDiffAttribution).toHaveBeenCalledTimes(2), { interval: 5 });
		expect(screen.queryByTestId('crew-diff-provenance-badge')).toBeNull();
		localView.unmount();
	});

	it('supports Quadrant, Chemistry Matrix, and Trophy Case interactions including keyboard table activation', () => {
		const onSelect = vi.fn();
		const quadView = render(
			<CrewEfficiencyQuadrant
				theme={mockTheme}
				colorBlindMode={false}
				report={makeQuadrantReport()}
				horizon="1m"
				onHorizonChange={vi.fn()}
				workspaceScope="all"
				onWorkspaceScopeChange={vi.fn()}
				onSelectPersona={onSelect}
			/>
		);
		expect(screen.getByTestId('crew-quadrant-low-sample-bench')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-quadrant-node-neckbeard'));
		expect(onSelect).toHaveBeenCalledWith('neckbeard');

		fireEvent.click(screen.getByRole('radio', { name: /table/i }));
		const effRow = screen.getByTestId('crew-quadrant-table').querySelector('tbody tr')!;
		fireEvent.keyDown(effRow, { key: 'Enter' });
		fireEvent.keyDown(effRow, { key: ' ' });
		expect(onSelect).toHaveBeenCalledTimes(3);
		quadView.unmount();

		const onRoast = vi.fn();
		const chemView = render(
			<CrewChemistryMatrix
				theme={mockTheme}
				colorBlindMode={false}
				report={makeChemistryReport()}
				horizon="1m"
				onHorizonChange={vi.fn()}
				workspaceScope="all"
				onWorkspaceScopeChange={vi.fn()}
				banterEnabled={true}
				onSendToWatercooler={onRoast}
			/>
		);
		fireEvent.click(screen.getByTestId('crew-chemistry-cell-neckbeard-edgelord'));
		expect(screen.getByTestId('crew-chemistry-drawer-rs-badge').textContent).toBe(
			'Rubber-Stamp Alert'
		);
		fireEvent.click(screen.getByTestId('crew-chemistry-watercooler-roast-btn'));
		expect(onRoast).toHaveBeenCalledWith('neckbeard', 'edgelord');

		fireEvent.click(screen.getByTestId('crew-chemistry-cell-hipster-rainmaker'));
		expect(screen.getByTestId('crew-chemistry-drawer-rs-badge').textContent).toBe(
			'Low-Friction / Check Rigor'
		);

		fireEvent.click(screen.getByRole('radio', { name: /table/i }));
		const chemRow = screen.getByTestId('crew-chemistry-table').querySelector('tbody tr')!;
		fireEvent.keyDown(chemRow, { key: 'Enter' });
		expect(screen.getByTestId('crew-chemistry-pair-drawer')).toBeTruthy();
		chemView.unmount();

		const onInspect = vi.fn();
		const trophyView = render(
			<CrewTrophyCase
				theme={mockTheme}
				colorBlindMode={false}
				trophyCase={makeTrophyCase(false)}
				onInspectReceipt={onInspect}
			/>
		);
		expect(screen.getByTestId('crew-trophy-empty-state')).toBeTruthy();
		trophyView.rerender(
			<CrewTrophyCase
				theme={mockTheme}
				colorBlindMode={false}
				trophyCase={makeTrophyCase(true)}
				onInspectReceipt={onInspect}
			/>
		);
		if (!screen.queryByTestId('crew-trophy-card-clean_sweep_streak')) {
			fireEvent.click(screen.getByTestId('crew-trophy-case-toggle'));
		}
		fireEvent.click(screen.getByTestId('crew-trophy-receipt-shield_wall'));
		expect(onInspect).toHaveBeenCalledWith('ledger:stat:99', 'shield_wall');
		trophyView.unmount();
	});

	it('syncs CrewRosterView analyticsScope with workspaceScope and ignores stale Quadrant responses', async () => {
		let resolveOldQuad!: (r: CrewQuadrantReport) => void;
		let resolveNewQuad!: (r: CrewQuadrantReport) => void;
		const getEfficiencyQuadrant = vi.mocked(window.maestro.crew.getEfficiencyQuadrant);
		getEfficiencyQuadrant
			.mockImplementationOnce(
				() =>
					new Promise<CrewQuadrantReport>((r) => {
						resolveOldQuad = r;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<CrewQuadrantReport>((r) => {
						resolveNewQuad = r;
					})
			);

		useCrewStore.setState({ workspaceScope: 'current', workspaceHash: 'ws-a' });
		render(<CrewRosterView theme={mockTheme} colorBlindMode={false} initialSubTab="quadrant" />);

		expect(getEfficiencyQuadrant).toHaveBeenCalledTimes(1);
		act(() => {
			useCrewStore.setState({ workspaceScope: 'all' });
		});
		await waitFor(() => expect(getEfficiencyQuadrant).toHaveBeenCalledTimes(2), { interval: 5 });

		const freshReport = makeQuadrantReport();
		freshReport.points = [
			{ ...freshReport.points[0], personaId: 'edgelord', displayName: 'EdgeLord Fresh' },
		];
		const staleReport = makeQuadrantReport();
		staleReport.points = [
			{ ...staleReport.points[0], personaId: 'rainmaker', displayName: 'RainMaker Stale' },
		];

		await act(async () => resolveNewQuad(freshReport));
		await waitFor(() => expect(screen.getByTestId('crew-quadrant-node-edgelord')).toBeTruthy(), {
			interval: 5,
		});

		await act(async () => resolveOldQuad(staleReport));
		expect(screen.getByTestId('crew-quadrant-node-edgelord')).toBeTruthy();
		expect(screen.queryByTestId('crew-quadrant-node-rainmaker')).toBeNull();
	});

	it('waits for workspace hash resolution before requesting current-scope analytics while keeping All Workspaces available', async () => {
		const getEfficiencyQuadrant = vi.mocked(window.maestro.crew.getEfficiencyQuadrant);
		const getChemistryMatrix = vi.mocked(window.maestro.crew.getChemistryMatrix);
		getEfficiencyQuadrant.mockResolvedValue(makeQuadrantReport());
		getChemistryMatrix.mockResolvedValue(makeChemistryReport());

		const expectedHash = 'b2c3d4e5f6a70002';
		let releaseHash: (() => void) | null = null;
		vi.mocked(window.maestro.crew.resolveWorkspaceHash).mockImplementation(async (req) => {
			if (req.workspacePath.includes('analytics-pending-ws')) {
				await new Promise<void>((resolve) => {
					releaseHash = resolve;
				});
			}
			return { workspaceHash: expectedHash, canonicalPath: req.workspacePath } as never;
		});

		act(() => {
			useSessionStore.setState({
				activeSessionId: 'sess-analytics',
				sessions: [
					createMockSession({
						id: 'sess-analytics',
						name: 'Pending Workspace',
						cwd: '/repo/analytics-pending-ws',
						projectRoot: '/repo/analytics-pending-ws',
					}),
				],
			});
			useCrewStore.setState({
				selectedPeerId: null,
				workspaceScope: 'current',
				workspaceHash: 'stale-prev-hash',
			});
		});

		render(<CrewRosterView theme={mockTheme} colorBlindMode={false} initialSubTab="quadrant" />);
		await Promise.resolve();
		expect(getEfficiencyQuadrant).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId('crew-roster-subtab-chemistry'));
		await Promise.resolve();
		expect(getChemistryMatrix).not.toHaveBeenCalled();

		// All Workspaces works immediately while hashing
		fireEvent.click(screen.getByTestId('crew-chemistry-scope-all'));
		await waitFor(
			() =>
				expect(getChemistryMatrix).toHaveBeenCalledWith(
					expect.objectContaining({ workspaceScope: 'all', allWorkspaces: true })
				),
			{ interval: 5 }
		);

		getChemistryMatrix.mockClear();
		fireEvent.click(screen.getByTestId('crew-chemistry-scope-current'));
		expect(getChemistryMatrix).not.toHaveBeenCalled();

		releaseHash?.();
		await waitFor(
			() =>
				expect(getChemistryMatrix).toHaveBeenCalledWith(
					expect.objectContaining({
						workspaceScope: 'current',
						allWorkspaces: false,
						workspaceHash: expectedHash,
					})
				),
			{ interval: 5 }
		);
	});

	it('isolates hosted Federation peer roster/analytics and guards clipboard export ordering across persona switches', async () => {
		const getEfficiencyQuadrant = vi.mocked(window.maestro.crew.getEfficiencyQuadrant);
		const getChemistryMatrix = vi.mocked(window.maestro.crew.getChemistryMatrix);
		const selectFederationPeerMock = vi.fn().mockResolvedValue(null);

		const baseProfile = {
			id: 'neckbeard',
			handle: 'neckbeard',
			displayName: 'NeckBeard',
			version: '1.0.0',
			kind: 'core' as const,
			squad: 'build' as const,
			roleSummary: 'Engineering',
			wireEnvelope: '[NECKBEARD]',
			storeFile: 'nb.json',
			skills: ['neckbeard'],
			gates: ['Done'],
			pushbackDomain: 'build',
			alterEgos: [{ id: 'ashy', name: 'Ashy Larry' }],
			activeAlterEgoId: 'ashy',
			avatarDataUrl: null,
			accentColor: '0',
			installed: true,
			hired: true,
			engagementStatus: 'engaged' as const,
			rigorLevel: 'full' as const,
			banterLevel: 'playful' as const,
			nickname: null,
			source: 'registry' as const,
		};
		const peerProfile = { ...baseProfile, id: 'peer-persona', displayName: 'PeerPersona' };

		useCrewStore.setState({
			roster: [baseProfile],
			selectedPeerId: 'peer-studio-mac',
			selectedPersonaId: 'neckbeard',
			federationPeers: [
				{
					peerId: 'peer-studio-mac',
					hostLabel: 'studio-mac',
					connectionState: 'connected',
					stale: false,
					offline: false,
					latencyMs: 11,
					syncedAtMs: 1_750_000_000_000,
					activeTaskCount: 0,
					quarantinedEnclaveCount: 0,
				},
			],
			federationSnapshot: {
				peerId: 'peer-studio-mac',
				hostLabel: 'studio-mac',
				connectionState: 'connected',
				stale: false,
				offline: false,
				readOnly: true,
				latencyMs: 11,
				syncedAtMs: 1_750_000_000_000,
				tasks: [],
				roster: [peerProfile],
				alerts: [],
				graphsByTaskId: {},
				quarantinedEnclaveCount: 0,
			},
			federationLoading: false,
			selectFederationPeer: selectFederationPeerMock,
		});

		const hostedView = render(
			<CrewRosterView theme={mockTheme} colorBlindMode={false} readOnly={true} />
		);
		expect(screen.getByTestId('crew-roster-card-peer-persona')).toBeTruthy();
		expect(screen.queryByTestId('crew-roster-card-neckbeard')).toBeNull();
		expect((screen.getByTestId('crew-hire-btn-peer-persona') as HTMLButtonElement).disabled).toBe(
			true
		);

		fireEvent.click(screen.getByTestId('crew-roster-subtab-quadrant'));
		expect(getEfficiencyQuadrant).not.toHaveBeenCalled();
		fireEvent.click(screen.getByTestId('crew-roster-subtab-chemistry'));
		expect(getChemistryMatrix).not.toHaveBeenCalled();
		fireEvent.click(screen.getByTestId('crew-roster-analytics-switch-local-btn'));
		expect(selectFederationPeerMock).toHaveBeenCalledWith(null);
		hostedView.unmount();

		// Dossier export ordering: slower persona A export must not overwrite newer persona B clipboard write
		const writeText = vi.fn(async () => undefined);
		Object.defineProperty(navigator, 'clipboard', {
			value: { writeText },
			configurable: true,
		});
		let resolveExportA:
			| ((res: { content: string; format: 'md'; sanitized: boolean }) => void)
			| null = null;
		let resolveExportB:
			| ((res: { content: string; format: 'md'; sanitized: boolean }) => void)
			| null = null;
		const exportDossierMock = vi.fn(
			(personaId: string) =>
				new Promise((resolve) => {
					if (personaId === 'neckbeard') resolveExportA = resolve;
					else resolveExportB = resolve;
				})
		);
		const profileB = {
			...baseProfile,
			id: 'edgelord',
			handle: 'edgelord',
			displayName: 'EdgeLord',
		};
		const makeDossierFor = (profile: typeof baseProfile) => ({
			profile,
			provenanceSources: ['crew_ledger'],
			auditedMetrics: {
				runsCount: 5,
				verifiedRunsCount: 5,
				runsByTier: { tierA: 5, tierB: 0, tierC: 0 },
				slicesOwned: 5,
				verificationsPerformed: 4,
				distinctEfforts: 2,
				milestonesTouched: 2,
				activeHours: 2.5,
				tokensInput: 300_000,
				tokensOutput: 200_000,
				tokensCacheRead: 50_000,
				tokensCacheWrite: 10_000,
				grossTokens: 560_000,
				billableTokens: 500_000,
				cacheHitPct: 10,
				cacheSavingsUsd: 0.05,
				totalCostUsd: 2,
				totalAuditedVv: 10,
				vvPerUsd: 5,
				vvPerMillionBillableTokens: 20,
				vvPerMillionGrossTokens: 17.8,
				deliveryPaceVvPerHr: 4,
				firstPassGateRatePct: 90,
				firstPassGatePassedCount: 4,
				firstPassGateEvaluatedCount: 5,
				wilson95Ci: [50, 99],
				sampleTier: 'developing',
				pricedTurnCoveragePct: 100,
				pricedTurnsCount: 10,
				totalTurnsCount: 10,
				retryChurnRunsCount: 1,
				retryChurnRatePct: 20,
				retryTokenWastePct: 5,
				avgReviewRounds: 1.2,
				maxReviewRounds: 2,
				openCriticalRisks: 0,
				latencyDistribution: {
					sampleCount: 5,
					p50Ms: 1000,
					p25Ms: 800,
					p75Ms: 1200,
					iqrMs: 400,
					p95Ms: null,
					minMs: 700,
					maxMs: 1500,
					source: 'raw_turns',
				},
				unverifiedRunsCount: 0,
				unverifiedCostUsd: 0,
				specialtyCounters: {
					bloatCutUsd: 0,
					slicesVerified: 5,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					invariantsLocked: 1,
					rootCausesResolved: 2,
					liveGlassProofs: 0,
				},
				firstSeenAtMs: 1_749_000_000_000,
				lastActiveAtMs: 1_750_000_000_000,
			},
			socialStats: {
				kudosCount: 0,
				roastsSurvivedCount: 0,
				banterCount: 0,
				managerStamp: null,
				commendations: [],
				recentBanter: [],
			},
			highlights: {},
			recentEfforts: [],
			topTeammates: [],
			windowMode: 'rolling',
			horizon: 'week',
			workspaceScope: 'all',
			sanitized: false,
			computedAtMs: 1_750_000_000_000,
		});

		useCrewStore.setState({
			roster: [baseProfile, profileB],
			selectedPeerId: null,
			selectedPersonaId: 'neckbeard',
			sanitizedShareMode: false,
			workspaceScope: 'all',
			dossier: makeDossierFor(baseProfile) as never,
			exportDossier: exportDossierMock as never,
		});

		render(<CrewRosterView theme={mockTheme} colorBlindMode={false} />);
		fireEvent.click(screen.getByTestId('crew-dossier-export-btn'));
		act(() => {
			useCrewStore.setState({
				selectedPersonaId: 'edgelord',
				dossier: makeDossierFor(profileB) as never,
			});
		});
		fireEvent.click(screen.getByTestId('crew-dossier-export-btn'));

		await act(async () => {
			resolveExportB?.({ content: '# EdgeLord Dossier', format: 'md', sanitized: false });
		});
		expect(writeText).toHaveBeenCalledTimes(1);
		expect(writeText).toHaveBeenLastCalledWith('# EdgeLord Dossier');

		await act(async () => {
			resolveExportA?.({ content: '# NeckBeard Stale Dossier', format: 'md', sanitized: false });
		});
		expect(writeText).toHaveBeenCalledTimes(1);
	});
});
