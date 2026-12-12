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
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import {
	clearCrewWorkspaceHashCache,
	computeCrewWorkspaceHash,
} from '../../../../renderer/utils/crewWorkspaceHash';
import {
	GitDiffViewer,
	validateDiffRelPathLexical,
} from '../../../../renderer/components/GitDiffViewer';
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

const PHASE7_COMPONENT_FILES = [
	'src/renderer/components/Crew/CrewDiffAttributionPill.tsx',
	'src/renderer/components/Crew/CrewEfficiencyQuadrant.tsx',
	'src/renderer/components/Crew/CrewChemistryMatrix.tsx',
	'src/renderer/components/Crew/CrewTrophyCase.tsx',
];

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

const TRAVERSAL_DIFF = [
	'diff --git a/../secret.txt b/../secret.txt',
	'index 1111111..2222222 100644',
	'--- a/../secret.txt',
	'+++ b/../secret.txt',
	'@@ -1 +1,2 @@',
	' line1',
	'+line2',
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

describe('Phase 7 UI: GitDiffViewer Attribution, Quadrant, Chemistry & Trophy Case (CP-08-04)', () => {
	beforeEach(() => {
		useSettingsStore.setState({
			encoreFeatures: { crew: true },
			colorBlindMode: false,
		});
	});

	it('enforces zero hardcoded hex colors, zero dangerouslySetInnerHTML, and zero em/en dashes across all Phase 7 components', () => {
		for (const relPath of PHASE7_COMPONENT_FILES) {
			const fullPath = path.resolve(process.cwd(), relPath);
			const content = fs.readFileSync(fullPath, 'utf8');
			expect(content, `${relPath} must not contain hardcoded hex colors`).not.toMatch(
				/#[0-9a-fA-F]{3,8}\b/
			);
			expect(content, `${relPath} must not use dangerouslySetInnerHTML`).not.toContain(
				'dangerouslySetInnerHTML'
			);
			expect(content, `${relPath} must not use em-dash`).not.toContain('\u2014');
			expect(content, `${relPath} must not use en-dash`).not.toContain('\u2013');
		}
	});

	it('registers unique MODAL_PRIORITIES.CREW_DIFF_ATTRIBUTION_POPOVER = 201 (> GIT_DIFF: 200)', () => {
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

	it('GitDiffViewer Floor #11 rejects traversal/absolute/URL paths and renders sibling provenance badges + popover', () => {
		expect(validateDiffRelPathLexical('../secret.txt').ok).toBe(false);
		expect(validateDiffRelPathLexical('/etc/passwd').ok).toBe(false);
		expect(validateDiffRelPathLexical('file:///etc/passwd').ok).toBe(false);
		expect(validateDiffRelPathLexical('src/core/ledger.ts\0.png').ok).toBe(false);
		expect(validateDiffRelPathLexical('src/core/ledger.ts')).toEqual({
			ok: true,
			relPath: 'src/core/ledger.ts',
		});

		const onOpenFile = vi.fn();
		const onClose = vi.fn();
		const { unmount } = render(
			<LayerStackProvider>
				<GitDiffViewer
					diffText={TRAVERSAL_DIFF}
					cwd="/repo/demo"
					theme={mockTheme}
					onClose={onClose}
					onOpenFile={onOpenFile}
				/>
			</LayerStackProvider>
		);
		// Clicking file header with `../secret.txt` MUST NOT invoke onOpenFile
		const headerBtn = screen.getByTitle('Open ../secret.txt in a preview tab');
		fireEvent.click(headerBtn);
		expect(onOpenFile).not.toHaveBeenCalled();
		unmount();

		// When Encore Crew is OFF, toggle button is hidden
		useSettingsStore.setState({ encoreFeatures: { crew: false } });
		const { unmount: unmountOff } = render(
			<LayerStackProvider>
				<GitDiffViewer
					diffText={SAMPLE_DIFF}
					cwd="/repo/demo"
					theme={mockTheme}
					onClose={onClose}
					onOpenFile={onOpenFile}
				/>
			</LayerStackProvider>
		);
		expect(screen.queryByTestId('git-diff-crew-attribution-toggle')).toBeNull();
		unmountOff();

		// When Encore Crew is ON, sibling CrewDiffAttributionPill renders with Ledger Verified badge & portaled popover
		useSettingsStore.setState({ encoreFeatures: { crew: true } });
		const onOpenDossier = vi.fn();
		const onJumpBoard = vi.fn();
		const attrMap: CrewDiffAttributionMap = {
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
				'src/core/ledger.ts': {
					relPath: 'src/core/ledger.ts',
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

		render(
			<LayerStackProvider>
				<GitDiffViewer
					diffText={SAMPLE_DIFF}
					cwd="/repo/demo"
					theme={mockTheme}
					onClose={onClose}
					onOpenFile={onOpenFile}
					crewAttributionMap={attrMap}
					onOpenCrewDossier={onOpenDossier}
					onJumpToCrewBoardPost={onJumpBoard}
				/>
			</LayerStackProvider>
		);

		const pill = screen.getByTestId('crew-diff-attribution-pill');
		expect(pill.closest('button')).toBe(pill); // strictly NOT nested inside GitFilePathHeader <button>
		expect(screen.getByTestId('crew-diff-provenance-badge').textContent).toBe('Ledger Verified');

		fireEvent.click(pill);
		expect(screen.getByTestId('crew-diff-attribution-popover')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-diff-open-dossier-btn'));
		expect(onOpenDossier).toHaveBeenCalledWith('neckbeard');

		// Also verify Board Slice and Git Trailer (Unverified) badges directly
		const { rerender } = render(
			<LayerStackProvider>
				<CrewDiffAttributionPill
					theme={mockTheme}
					colorBlindMode={false}
					attribution={{
						relPath: 'src/a.ts',
						provenance: 'board_slice',
						authorPersonaId: 'hipster',
					}}
				/>
			</LayerStackProvider>
		);
		expect(screen.getAllByTestId('crew-diff-provenance-badge').at(-1)?.textContent).toBe(
			'Board Slice'
		);

		rerender(
			<LayerStackProvider>
				<CrewDiffAttributionPill
					theme={mockTheme}
					colorBlindMode={false}
					attribution={{
						relPath: 'src/b.ts',
						provenance: 'git_trailer_unverified',
						authorPersonaId: 'rainmaker',
					}}
				/>
			</LayerStackProvider>
		);
		expect(screen.getAllByTestId('crew-diff-provenance-badge').at(-1)?.textContent).toBe(
			'Git Trailer (Unverified)'
		);
	});

	it('renders Quadrant SVG, Low-Sample Bench (n<5), Enclave notice, and accessible Table toggle inside Roster sub-tabs', () => {
		const onSelect = vi.fn();
		render(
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

		expect(screen.getByTestId('crew-quadrant-svg')).toBeTruthy();
		expect(screen.getByTestId('crew-quadrant-enclave-notice').textContent).toContain(
			'regulated enclaves excluded'
		);
		expect(screen.getByTestId('crew-quadrant-low-sample-bench')).toBeTruthy();
		expect(screen.getByTestId('crew-quadrant-bench-storyteller').textContent).toContain(
			'n < 5 verified runs'
		);

		fireEvent.click(screen.getByTestId('crew-quadrant-node-neckbeard'));
		expect(onSelect).toHaveBeenCalledWith('neckbeard');

		// Toggle to accessible Table view
		fireEvent.click(screen.getByRole('radio', { name: /table/i }));
		expect(screen.getByTestId('crew-quadrant-table')).toBeTruthy();

		// Verify Roster sub-tab switcher (`Roster | Quadrant | Chemistry`)
		render(
			<CrewRosterView
				theme={mockTheme}
				colorBlindMode={false}
				initialSubTab="roster"
				initialQuadrantReport={makeQuadrantReport()}
				initialChemistryReport={makeChemistryReport()}
			/>
		);
		expect(screen.getByTestId('crew-roster-subtab')).toBeTruthy();
	});

	it('renders Chemistry Matrix early_signal (n>=3), Rubber-Stamp (n>=15) badges, Pair Drawer Watercooler action, and Table toggle', () => {
		const onRoast = vi.fn();
		render(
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

		expect(screen.getByTestId('crew-chemistry-enclave-notice').textContent).toContain(
			'regulated enclaves excluded'
		);
		// early_signal cell (n=3) displays k/n = 2/3
		expect(screen.getByTestId('crew-chemistry-cell-storyteller-cloutchaser').textContent).toContain(
			'2/3'
		);
		// Rubber-Stamp Alert cell (n=16 + downstream defect receipt)
		fireEvent.click(screen.getByTestId('crew-chemistry-cell-neckbeard-edgelord'));
		expect(screen.getByTestId('crew-chemistry-pair-drawer')).toBeTruthy();
		expect(screen.getByTestId('crew-chemistry-drawer-rs-badge').textContent).toBe(
			'Rubber-Stamp Alert'
		);
		fireEvent.click(screen.getByTestId('crew-chemistry-watercooler-roast-btn'));
		expect(onRoast).toHaveBeenCalledWith('neckbeard', 'edgelord');

		// Low-Friction / Check Rigor cell (n=15 + zero downstream defects)
		fireEvent.click(screen.getByTestId('crew-chemistry-cell-hipster-rainmaker'));
		expect(screen.getByTestId('crew-chemistry-drawer-rs-badge').textContent).toBe(
			'Low-Friction / Check Rigor'
		);

		// Toggle to accessible Table view
		fireEvent.click(screen.getByRole('radio', { name: /table/i }));
		expect(screen.getByTestId('crew-chemistry-table')).toBeTruthy();
	});

	it('renders Trophy Case empty state when unearned and clickable receipt links when unlocked', () => {
		const onInspect = vi.fn();
		const { rerender } = render(
			<CrewTrophyCase
				theme={mockTheme}
				colorBlindMode={false}
				trophyCase={makeTrophyCase(false)}
				onInspectReceipt={onInspect}
			/>
		);

		expect(screen.getByTestId('crew-trophy-empty-state')).toBeTruthy();
		expect(screen.getByTestId('crew-trophy-unlocked-count').textContent).toContain('0/5');

		rerender(
			<CrewTrophyCase
				theme={mockTheme}
				colorBlindMode={false}
				trophyCase={makeTrophyCase(true)}
				onInspectReceipt={onInspect}
			/>
		);

		// Expand if it started collapsed from the empty state mount
		if (!screen.queryByTestId('crew-trophy-card-clean_sweep_streak')) {
			fireEvent.click(screen.getByTestId('crew-trophy-case-toggle'));
		}
		expect(screen.getByTestId('crew-trophy-card-clean_sweep_streak')).toBeTruthy();
		expect(screen.getByTestId('crew-trophy-card-shield_wall')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-trophy-receipt-shield_wall'));
		expect(onInspect).toHaveBeenCalledWith('ledger:stat:99', 'shield_wall');
		expect(screen.getByTestId('crew-trophy-selected-receipt').textContent).toContain(
			'ledger:stat:99'
		);
	});

	it('activates clickable table rows with Enter and Space in CrewEfficiencyQuadrant and CrewChemistryMatrix (AUDIT-05-03)', () => {
		const onSelectPersona = vi.fn();
		const { unmount } = render(
			<CrewEfficiencyQuadrant
				theme={mockTheme}
				colorBlindMode={true}
				report={makeQuadrantReport()}
				horizon="1m"
				onHorizonChange={vi.fn()}
				workspaceScope="all"
				onWorkspaceScopeChange={vi.fn()}
				onSelectPersona={onSelectPersona}
			/>
		);

		fireEvent.click(screen.getByRole('radio', { name: /table/i }));
		const effTable = screen.getByTestId('crew-quadrant-table');
		const firstEffRow = effTable.querySelector('tbody tr');
		expect(firstEffRow).not.toBeNull();
		expect(firstEffRow?.getAttribute('tabindex')).toBe('0');
		fireEvent.keyDown(firstEffRow!, { key: 'Enter' });
		fireEvent.keyDown(firstEffRow!, { key: ' ' });
		expect(onSelectPersona).toHaveBeenCalledTimes(2);
		unmount();

		render(
			<CrewChemistryMatrix
				theme={mockTheme}
				colorBlindMode={true}
				report={makeChemistryReport()}
				horizon="1m"
				onHorizonChange={vi.fn()}
				workspaceScope="all"
				onWorkspaceScopeChange={vi.fn()}
				banterEnabled={true}
			/>
		);
		fireEvent.click(screen.getByRole('radio', { name: /table/i }));
		const chemTable = screen.getByTestId('crew-chemistry-table');
		const firstChemRow = chemTable.querySelector('tbody tr');
		expect(firstChemRow).not.toBeNull();
		expect(firstChemRow?.getAttribute('tabindex')).toBe('0');
		fireEvent.keyDown(firstChemRow!, { key: 'Enter' });
		expect(screen.getByTestId('crew-chemistry-pair-drawer')).toBeTruthy();
	});

	it('syncs CrewRosterView analyticsScope with store workspaceScope and ignores stale Quadrant responses', async () => {
		let resolveOldQuad!: (r: CrewQuadrantReport) => void;
		let resolveNewQuad!: (r: CrewQuadrantReport) => void;
		const getEfficiencyQuadrant = vi
			.fn()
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
		const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
		(window as unknown as { maestro?: unknown }).maestro = {
			crew: { getEfficiencyQuadrant },
		};

		try {
			useCrewStore.setState({ workspaceScope: 'current', workspaceHash: 'ws-a' });
			render(<CrewRosterView theme={mockTheme} colorBlindMode={false} initialSubTab="quadrant" />);

			expect(getEfficiencyQuadrant).toHaveBeenCalledTimes(1);
			expect(getEfficiencyQuadrant).toHaveBeenLastCalledWith(
				expect.objectContaining({ workspaceScope: 'current', allWorkspaces: false })
			);

			// Header workspaceScope switches to 'all' -> CrewRosterView syncs analyticsScope and triggers fresh request
			act(() => {
				useCrewStore.setState({ workspaceScope: 'all' });
			});

			await waitFor(() => {
				expect(getEfficiencyQuadrant).toHaveBeenCalledTimes(2);
			});
			expect(getEfficiencyQuadrant).toHaveBeenLastCalledWith(
				expect.objectContaining({ workspaceScope: 'all', allWorkspaces: true })
			);

			// Newer response resolves first, then stale prior-scope response resolves later -> stale response is ignored
			const freshReport = makeQuadrantReport();
			freshReport.points = [
				{
					...freshReport.points[0],
					personaId: 'edgelord',
					displayName: 'EdgeLord Fresh',
				},
			];
			const staleReport = makeQuadrantReport();
			staleReport.points = [
				{
					...staleReport.points[0],
					personaId: 'rainmaker',
					displayName: 'RainMaker Stale',
				},
			];

			await act(async () => {
				resolveNewQuad(freshReport);
			});
			await waitFor(() => {
				expect(screen.getByTestId('crew-quadrant-node-edgelord')).toBeTruthy();
			});

			await act(async () => {
				resolveOldQuad(staleReport);
			});
			expect(screen.getByTestId('crew-quadrant-node-edgelord')).toBeTruthy();
			expect(screen.queryByTestId('crew-quadrant-node-rainmaker')).toBeNull();
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
		}
	});

	it('isolates CrewRosterView to hosted peer snapshot data, blocks local analytics fetches, and disables local mutations in read-only mode', async () => {
		const getEfficiencyQuadrant = vi.fn();
		const getChemistryMatrix = vi.fn();
		const triggerBanterMock = vi.fn().mockResolvedValue(null);
		const refreshHighlightMock = vi.fn().mockResolvedValue(undefined);
		const applyRosterActionMock = vi.fn().mockResolvedValue(null);
		const selectFederationPeerMock = vi.fn().mockResolvedValue(null);

		const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
		(window as unknown as { maestro: unknown }).maestro = {
			...(typeof originalMaestro === 'object' && originalMaestro ? originalMaestro : {}),
			crew: {
				getEfficiencyQuadrant,
				getChemistryMatrix,
			},
		};

		const localOnlyProfile = {
			id: 'local-only-persona',
			handle: 'localonly',
			displayName: 'LocalOnly',
			version: '1.0.0',
			kind: 'universal' as const,
			squad: 'build' as const,
			roleSummary: 'Only exists on local machine.',
			wireEnvelope: '[LOCAL]',
			storeFile: 'local.md',
			skills: ['local'],
			gates: ['Gate A'],
			pushbackDomain: 'build',
			alterEgos: [{ id: 'loc', name: 'Local Lou' }],
			activeAlterEgoId: 'loc',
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

		const peerProfile = {
			...localOnlyProfile,
			id: 'peer-persona',
			handle: 'peerbot',
			displayName: 'PeerPersona',
			roleSummary: 'Mirrored from studio-mac.',
		};

		try {
			useCrewStore.setState({
				roster: [localOnlyProfile],
				selectedPeerId: 'peer-studio-mac',
				selectedPersonaId: 'local-only-persona',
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
				triggerBanter: triggerBanterMock,
				refreshHighlight: refreshHighlightMock,
				applyRosterAction: applyRosterActionMock,
			});

			const { rerender } = render(
				<CrewRosterView theme={mockTheme} colorBlindMode={false} readOnly={true} />
			);

			// Renders ONLY peer roster (never local roster, never opens local dossier)
			expect(screen.getByTestId('crew-roster-hosted-banner')).toBeTruthy();
			expect(screen.getByTestId('crew-roster-card-peer-persona')).toBeTruthy();
			expect(screen.queryByTestId('crew-roster-card-local-only-persona')).toBeNull();
			expect(screen.queryByTestId('crew-open-dossier-peer-persona')).toBeNull();
			expect((screen.getByTestId('crew-hire-btn-peer-persona') as HTMLButtonElement).disabled).toBe(
				true
			);

			// Quadrant and Chemistry tabs show local-only unavailable notice and NEVER fire local fetches
			fireEvent.click(screen.getByTestId('crew-roster-subtab-quadrant'));
			expect(screen.getByTestId('crew-roster-hosted-analytics-unavailable').textContent).toContain(
				'Efficiency Quadrant is local-only'
			);
			expect(getEfficiencyQuadrant).not.toHaveBeenCalled();

			fireEvent.click(screen.getByTestId('crew-roster-subtab-chemistry'));
			expect(screen.getByTestId('crew-roster-hosted-analytics-unavailable').textContent).toContain(
				'Chemistry Matrix is local-only'
			);
			expect(getChemistryMatrix).not.toHaveBeenCalled();

			fireEvent.click(screen.getByTestId('crew-roster-analytics-switch-local-btn'));
			expect(selectFederationPeerMock).toHaveBeenCalledWith(null);

			// In local read-only mode (selectedPeerId === null, readOnly === true), Chemistry hides Send to Watercooler
			act(() => {
				useCrewStore.setState({ selectedPeerId: null, selectedPersonaId: null });
			});
			rerender(
				<CrewRosterView
					theme={mockTheme}
					colorBlindMode={false}
					readOnly={true}
					initialSubTab="chemistry"
					initialChemistryReport={makeChemistryReport()}
				/>
			);
			fireEvent.click(screen.getByTestId('crew-chemistry-cell-neckbeard-edgelord'));
			expect(screen.queryByTestId('crew-chemistry-send-watercooler')).toBeNull();
			expect(triggerBanterMock).not.toHaveBeenCalled();
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
		}
	});

	it('GitDiffViewer passes sshRemoteId to validateRepoFilePath when opening a remote SSH diff file', async () => {
		const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
		const validateRepoFilePath = vi.fn(async () => ({
			ok: true,
			resolvedPath: '/remote/repo/src/app.ts',
		}));
		const onOpenFile = vi.fn();
		const onClose = vi.fn();

		(window as unknown as { maestro?: unknown }).maestro = {
			...(typeof originalMaestro === 'object' && originalMaestro ? originalMaestro : {}),
			crew: {
				validateRepoFilePath,
				getDiffAttribution: vi.fn(async () => ({ byPath: {}, totalAttributedFiles: 0 })),
			},
		};

		try {
			useSettingsStore.setState({
				encoreFeatures: {
					...useSettingsStore.getState().encoreFeatures,
					crew: true,
				},
			});

			const sampleDiff = [
				'diff --git a/src/app.ts b/src/app.ts',
				'index 1111111..2222222 100644',
				'--- a/src/app.ts',
				'+++ b/src/app.ts',
				'@@ -1,1 +1,2 @@',
				' const a = 1;',
				'+const b = 2;',
			].join('\n');

			render(
				<LayerStackProvider>
					<GitDiffViewer
						diffText={sampleDiff}
						cwd="/remote/repo"
						pinnedSshRemoteId="ssh-host-1"
						theme={mockTheme}
						onClose={onClose}
						onOpenFile={onOpenFile}
					/>
				</LayerStackProvider>
			);

			const openBtn = await screen.findByTitle('Open src/app.ts in a preview tab');
			fireEvent.click(openBtn);

			await waitFor(() => {
				expect(validateRepoFilePath).toHaveBeenCalledWith({
					repoRoot: '/remote/repo',
					relPath: 'src/app.ts',
					sshRemoteId: 'ssh-host-1',
				});
			});
			expect(onOpenFile).toHaveBeenCalledWith('/remote/repo/src/app.ts', 'app.ts');
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
		}
	});

	it('hides Crew diff attribution and never calls local getDiffAttribution for SSH diffs even when cwd matches a local path', async () => {
		const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
		const localAttrMap: CrewDiffAttributionMap = {
			workspaceHash: 'ws-local-1',
			workspaceLabel: 'shared',
			ref: null,
			headSha: 'abc1234',
			generatedAtMs: 1_750_000_000_000,
			sanitized: false,
			fileCap: 200,
			totalFilesInspected: 1,
			truncatedCount: 0,
			files: {
				'src/auth/token.ts': {
					relPath: 'src/auth/token.ts',
					provenance: 'ledger_verified',
					authorPersonaId: 'neckbeard',
					verifierPersonaId: 'edgelord',
					verifierVerdict: 'pass',
					receiptRef: 'ledger:stat:42',
				},
			},
		};
		const getDiffAttribution = vi.fn(async () => localAttrMap);
		const onClose = vi.fn();

		(window as unknown as { maestro?: unknown }).maestro = {
			...(typeof originalMaestro === 'object' && originalMaestro ? originalMaestro : {}),
			crew: {
				getDiffAttribution,
			},
		};

		try {
			useSettingsStore.setState({
				encoreFeatures: {
					...useSettingsStore.getState().encoreFeatures,
					crew: true,
				},
			});

			const sampleDiff = [
				'diff --git a/src/auth/token.ts b/src/auth/token.ts',
				'index 1111111..2222222 100644',
				'--- a/src/auth/token.ts',
				'+++ b/src/auth/token.ts',
				'@@ -1,1 +1,2 @@',
				' const a = 1;',
				'+const b = 2;',
			].join('\n');

			const sshView = render(
				<LayerStackProvider>
					<GitDiffViewer
						diffText={sampleDiff}
						cwd="/shared/repo/path"
						pinnedSshRemoteId="ssh-prod-1"
						crewAttributionMap={localAttrMap}
						theme={mockTheme}
						onClose={onClose}
					/>
				</LayerStackProvider>
			);

			expect(screen.queryByTestId('git-diff-crew-attribution-toggle')).toBeNull();
			expect(screen.queryByTestId('crew-diff-attribution-pill')).toBeNull();
			expect(getDiffAttribution).not.toHaveBeenCalled();
			sshView.unmount();

			// Explicitly local diff keeps the toggle and calls getDiffAttribution when enabled
			render(
				<LayerStackProvider>
					<GitDiffViewer
						diffText={sampleDiff}
						cwd="/shared/repo/path"
						theme={mockTheme}
						onClose={onClose}
					/>
				</LayerStackProvider>
			);

			const toggle = screen.getByTestId('git-diff-crew-attribution-toggle');
			fireEvent.click(toggle);
			await waitFor(() => {
				expect(getDiffAttribution).toHaveBeenCalledWith({
					cwd: '/shared/repo/path',
					files: ['src/auth/token.ts'],
				});
			});
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
		}
	});

	it('waits for current workspace hash resolution before requesting Quadrant or Chemistry analytics while keeping All Workspaces available', async () => {
		clearCrewWorkspaceHashCache();
		const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
		const getEfficiencyQuadrant = vi.fn(async () => makeQuadrantReport());
		const getChemistryMatrix = vi.fn(async () => makeChemistryReport());

		const origDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
		let holdHash = true;
		let releaseHash: (() => void) | null = null;
		const digestSpy = vi
			.spyOn(globalThis.crypto.subtle, 'digest')
			.mockImplementation(async (alg, data) => {
				const decoded = new TextDecoder().decode(data as BufferSource);
				if (holdHash && decoded.includes('analytics-pending-ws')) {
					await new Promise<void>((resolve) => {
						releaseHash = resolve;
					});
				}
				return origDigest(alg, data);
			});

		(window as unknown as { maestro?: unknown }).maestro = {
			crew: {
				getEfficiencyQuadrant,
				getChemistryMatrix,
			},
		};

		try {
			act(() => {
				useSessionStore.setState({
					activeSessionId: 'sess-analytics',
					sessions: [
						{
							id: 'sess-analytics',
							name: 'Pending Workspace',
							cwd: '/repo/analytics-pending-ws',
							aiTabs: [],
						} as never,
					],
				});
				useCrewStore.setState({
					selectedPeerId: null,
					workspaceScope: 'current',
					workspaceHash: 'stale-prev-hash',
				});
			});

			const view = render(
				<CrewRosterView theme={mockTheme} colorBlindMode={false} initialSubTab="quadrant" />
			);

			await Promise.resolve();
			await Promise.resolve();
			// Must NOT fire with stale-prev-hash or undefined while active workspace hash is pending
			expect(getEfficiencyQuadrant).not.toHaveBeenCalled();

			// Switching to Chemistry while still pending also waits
			fireEvent.click(screen.getByTestId('crew-roster-subtab-chemistry'));
			await Promise.resolve();
			expect(getChemistryMatrix).not.toHaveBeenCalled();

			// All Workspaces stays immediately available while hashing
			fireEvent.click(screen.getByTestId('crew-chemistry-scope-all'));
			await waitFor(() => {
				expect(getChemistryMatrix).toHaveBeenCalledWith(
					expect.objectContaining({
						workspaceScope: 'all',
						allWorkspaces: true,
						workspaceHash: undefined,
					})
				);
			});

			// Switch back to Current Workspace and release hash resolution
			getChemistryMatrix.mockClear();
			fireEvent.click(screen.getByTestId('crew-chemistry-scope-current'));
			await Promise.resolve();
			expect(getChemistryMatrix).not.toHaveBeenCalled();

			holdHash = false;
			releaseHash?.();
			const expectedHash = await computeCrewWorkspaceHash('/repo/analytics-pending-ws');
			await waitFor(() => {
				expect(getChemistryMatrix).toHaveBeenCalledWith(
					expect.objectContaining({
						workspaceScope: 'current',
						allWorkspaces: false,
						workspaceHash: expectedHash,
					})
				);
			});

			view.unmount();
		} finally {
			digestSpy.mockRestore();
			(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
			act(() => {
				useSessionStore.setState({ activeSessionId: '', sessions: [] });
			});
		}
	});

	it('prevents an older slower CrewRosterView dossier export from overwriting a newer persona clipboard result', async () => {
		const writeText = vi.fn(async () => undefined);
		const origClipboard = navigator.clipboard;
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
		const exportDossierMock = vi.fn((personaId: string) => {
			if (personaId === 'neckbeard') {
				return new Promise((resolve) => {
					resolveExportA = resolve;
				});
			}
			return new Promise((resolve) => {
				resolveExportB = resolve;
			});
		});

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

		try {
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

			// Start export for persona A (NeckBeard)
			fireEvent.click(screen.getByTestId('crew-dossier-export-btn'));
			expect(exportDossierMock).toHaveBeenCalledWith('neckbeard', 'md', false);

			// Switch to persona B (EdgeLord) and start export B
			act(() => {
				useCrewStore.setState({
					selectedPersonaId: 'edgelord',
					dossier: makeDossierFor(profileB) as never,
				});
			});
			fireEvent.click(screen.getByTestId('crew-dossier-export-btn'));
			expect(exportDossierMock).toHaveBeenCalledWith('edgelord', 'md', false);

			// Export B finishes first
			await act(async () => {
				resolveExportB?.({ content: '# EdgeLord Dossier', format: 'md', sanitized: false });
				await Promise.resolve();
			});
			expect(writeText).toHaveBeenCalledTimes(1);
			expect(writeText).toHaveBeenLastCalledWith('# EdgeLord Dossier');

			// Older export A finishes late -> must NOT overwrite clipboard
			await act(async () => {
				resolveExportA?.({ content: '# NeckBeard Stale Dossier', format: 'md', sanitized: false });
				await Promise.resolve();
			});
			expect(writeText).toHaveBeenCalledTimes(1);
			expect(writeText).toHaveBeenLastCalledWith('# EdgeLord Dossier');
		} finally {
			Object.defineProperty(navigator, 'clipboard', {
				value: origClipboard,
				configurable: true,
			});
		}
	});

	it('GitDiffViewer clears stale attribution immediately on diff change/failure and aborts onOpenFile when viewer context changes during validation', async () => {
		const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
		const origEncore = useSettingsStore.getState().encoreFeatures;
		let resolveValidate: ((res: { ok: boolean; resolvedPath: string }) => void) | null = null;
		const validateRepoFilePath = vi.fn(
			() =>
				new Promise<{ ok: boolean; resolvedPath: string }>((resolve) => {
					resolveValidate = resolve;
				})
		);
		const getDiffAttribution = vi
			.fn()
			.mockResolvedValueOnce({
				workspaceHash: 'ws-a',
				workspaceLabel: 'repo-a',
				ref: null,
				headSha: 'abc1234',
				generatedAtMs: 1_750_000_000_000,
				sanitized: false,
				fileCap: 200,
				totalFilesInspected: 1,
				truncatedCount: 0,
				files: {
					'src/shared.ts': {
						relPath: 'src/shared.ts',
						provenance: 'ledger_verified',
						authorPersonaId: 'neckbeard',
						verifierPersonaId: 'edgelord',
						verifierVerdict: 'pass',
						receiptRef: 'ledger:stat:1',
						flashmobSlug: 'mob-a',
						boardPostNumber: 1,
					},
				},
			})
			.mockRejectedValueOnce(new Error('Attribution IPC failed'));
		const onOpenFile = vi.fn();
		const onClose = vi.fn();

		(window as unknown as { maestro: unknown }).maestro = {
			...(typeof originalMaestro === 'object' && originalMaestro ? originalMaestro : {}),
			crew: {
				validateRepoFilePath,
				getDiffAttribution,
			},
		};

		const diffText = [
			'diff --git a/src/shared.ts b/src/shared.ts',
			'index 1111111..2222222 100644',
			'--- a/src/shared.ts',
			'+++ b/src/shared.ts',
			'@@ -1 +1 @@',
			'-const a = 1;',
			'+const a = 2;',
		].join('\n');

		try {
			useSettingsStore.setState({
				encoreFeatures: { ...origEncore, crew: true },
			});
			useSessionStore.setState({ activeSessionId: 'sess-a', sessions: [] });

			const { rerender } = render(
				<LayerStackProvider>
					<GitDiffViewer
						diffText={diffText}
						cwd="/repo/a"
						theme={mockTheme}
						onClose={onClose}
						onOpenFile={onOpenFile}
						sessionId="sess-a"
					/>
				</LayerStackProvider>
			);

			// Enable Crew attribution overlay -> fetches repo A provenance
			fireEvent.click(screen.getByTestId('git-diff-crew-attribution-toggle'));
			await waitFor(() => {
				expect(screen.getByTestId('crew-diff-provenance-badge').textContent).toBe(
					'Ledger Verified'
				);
			});

			// Switch diff to repo B where attribution fetch fails -> old repo A provenance must NOT linger
			rerender(
				<LayerStackProvider>
					<GitDiffViewer
						diffText={diffText}
						cwd="/repo/b"
						theme={mockTheme}
						onClose={onClose}
						onOpenFile={onOpenFile}
						sessionId="sess-b"
					/>
				</LayerStackProvider>
			);

			await waitFor(() => {
				expect(getDiffAttribution).toHaveBeenCalledTimes(2);
			});
			expect(screen.queryByTestId('crew-diff-provenance-badge')).toBeNull();

			// Click open file in preview on repo B, then switch cwd/remote before validation resolves
			const openBtn = screen.getByTitle('Open src/shared.ts in a preview tab');
			fireEvent.click(openBtn);
			expect(validateRepoFilePath).toHaveBeenCalledTimes(1);

			rerender(
				<LayerStackProvider>
					<GitDiffViewer
						diffText={diffText}
						cwd="/repo/c"
						pinnedSshRemoteId="remote-c"
						theme={mockTheme}
						onClose={onClose}
						onOpenFile={onOpenFile}
						sessionId="sess-c"
					/>
				</LayerStackProvider>
			);

			await act(async () => {
				resolveValidate?.({ ok: true, resolvedPath: '/repo/b/src/shared.ts' });
				await Promise.resolve();
			});

			expect(onOpenFile).not.toHaveBeenCalled();
			expect(onClose).not.toHaveBeenCalled();
		} finally {
			useSettingsStore.setState({ encoreFeatures: origEncore });
			(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
		}
	});
});
