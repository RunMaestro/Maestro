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
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useComposerInputStore } from '../../../../renderer/stores/composerInputStore';
import { clearCrewWorkspaceHashCache } from '../../../../renderer/utils/crewWorkspaceHash';
import {
	CrewStandupCard,
	CrewStandupModal,
} from '../../../../renderer/components/Crew/CrewStandupCard';
import { CrewYearbookModal } from '../../../../renderer/components/Crew/CrewYearbookModal';
import { CrewStageView } from '../../../../renderer/components/Crew/CrewStageView';
import { RichOverview } from '../../../../renderer/components/DirectorNotes/RichOverview';
import { buildCrewCommands } from '../../../../renderer/components/QuickActionsModal/commands/crewCommands';
import {
	PLAYBOOK_UNTRUSTED_HEADER,
	YEARBOOK_WATERCOOLER_BADGE,
} from '../../../../shared/crew/constants';
import type {
	CrewExecutiveReview,
	CrewGraphModel,
	CrewPlaybookExportReceipt,
	CrewStandupDigest,
	CrewTaskSession,
	CrewYearbookCard,
} from '../../../../shared/crew/types';

const PHASE8_COMPONENT_FILES = [
	'src/renderer/components/Crew/CrewStandupCard.tsx',
	'src/renderer/components/Crew/CrewYearbookModal.tsx',
];

function makeStandupDigest(overrides: Partial<CrewStandupDigest> = {}): CrewStandupDigest {
	return {
		days: 7,
		sinceWindow: '7d',
		windowStartMs: 1_700_000_000_000,
		windowEndMs: 1_700_604_800_000,
		workspaceScope: 'current',
		workspaceHash: 'ws-1',
		enclaveId: null,
		enclaveIsolationNotice: null,
		sanitized: false,
		narrativeSource: 'deterministic',
		aiRequested: false,
		aiFallbackReason: null,
		narrative: {
			version: 1,
			sections: [
				{
					kind: 'accomplishments',
					title: 'Shipped & Verified',
					items: [
						{ text: 'Shipped 6 verified slices delivering 42 Audited VV.', severity: 'info' },
					],
				},
				{
					kind: 'challenges',
					title: 'Pushbacks, Risks & Watchdog Flags',
					items: [
						{
							text: '[CREW-PUSHBACK] Review auth timeout cap',
							severity: 'warn',
							agent: 'edgelord',
						},
					],
				},
				{
					kind: 'nextSteps',
					title: 'Next Up for Incoming Shift',
					items: [
						{ text: '[QUEUED] Verify migration tests', severity: 'info', agent: 'neckbeard' },
					],
				},
				{
					kind: 'progress',
					title: 'Shift Handoff Health',
					items: [{ text: 'Decisions: 2 resolved; 1 open.', severity: 'warn' }],
				},
			],
		},
		markdown: '## Crew Shift Handoff (7d)\n\n- Shipped 6 verified slices.',
		stats: {
			auditedVvDelta: 42,
			verifiedSlices: 6,
			completedEfforts: 2,
			openPushbacks: 1,
			resolvedPushbacks: 2,
			activeAnomalies: 0,
			openCriticalRisks: 0,
			queuedSlices: 1,
		},
		topEfforts: [],
		openPushbackItems: [],
		activeWatchdogFlags: [],
		nextUpSlices: [],
		redactionStamp: {
			status: 'REDACTION VERIFIED',
			sanitized: false,
			redactionCount: 0,
			verifiedAtMs: 1_700_604_800_000,
		},
		generatedAtMs: 1_700_604_800_000,
		...overrides,
	};
}

function makeYearbookCard(overrides: Partial<CrewYearbookCard> = {}): CrewYearbookCard {
	return {
		scope: {
			workspaceScope: 'current',
			workspaceHash: null,
			enclaveId: null,
			enclaveIsolationNotice: null,
			regulatedRowsWithheldCount: 0,
			poisonedRowsRejectedCount: 0,
			horizon: '1q',
			windowMode: 'rolling',
			windowStartMs: 1_700_000_000_000,
			windowEndMs: 1_707_776_000_000,
		},
		horizon: '1q',
		windowLabel: 'Last 90 Days (1Q)',
		format: 'md',
		sanitized: true,
		dlpRedactorVersion: 'crew-dlp-v1',
		watermark: 'REDACTION VERIFIED - Sanitized Share Card',
		svgThemePolarity: 'dark',
		headline: {
			verifiedEfforts: 12,
			auditedVv: 310,
			totalCostUsd: 24.5,
			firstPassGateRatePct: 88.5,
			vvPerDollar: 12.65,
			yieldVvPer1mBillableTokens: 214,
			totalBillableTokens: 1_450_000,
		},
		periodDeltas: [
			{
				metricKey: 'totalAuditedVv',
				label: 'Audited VV',
				currentValue: 310,
				previousValue: 200,
				deltaStatus: 'insufficient_baseline',
				deltaAbs: null,
				deltaPct: null,
				currentSampleN: 12,
				previousSampleN: 3,
				displayText: 'Insufficient Baseline (prev n=3, curr n=12; requires n >= 5 in both periods)',
			},
		],
		hallOfFame: [
			{
				awardId: 'hall_of_fame_team_mvp',
				awardTitle: 'Team MVP',
				status: 'awarded',
				personaId: 'hipster',
				displayName: 'Hipster',
				metricSummary: '214 VV / 1M billable tok',
				score: 214,
				proofCanonicalIds: ['receipt-mvp-1'],
				proof: null,
			},
			{
				awardId: 'hall_of_fame_top_contribution',
				awardTitle: 'Most Important Contribution',
				status: 'awarded',
				personaId: 'propellerhead',
				displayName: 'PropellerHead',
				metricSummary: 'Effort #1: +60 VV (CIS 92)',
				score: 92,
				proofCanonicalIds: ['receipt-contrib-01'],
				proof: null,
			},
			{
				awardId: 'hall_of_fame_biggest_scope_cut',
				awardTitle: 'Biggest Scope Cut',
				status: 'awarded',
				personaId: 'rainmaker',
				displayName: 'RainMaker',
				metricSummary: '$42,000 verified scope cut',
				score: 42_000,
				proofCanonicalIds: ['receipt-cut-01'],
				proof: null,
			},
			{
				awardId: 'hall_of_fame_most_brutal_save',
				awardTitle: 'Most Brutal Save',
				status: 'awarded',
				personaId: 'edgelord',
				displayName: 'EdgeLord',
				metricSummary: '5 critical vectors blocked',
				score: 145,
				proofCanonicalIds: ['receipt-save-01'],
				proof: null,
			},
		],
		watercoolerAwards: {
			included: true,
			badge: YEARBOOK_WATERCOOLER_BADGE,
			blooperAward: {
				awardId: 'watercooler_blooper_award',
				badge: YEARBOOK_WATERCOOLER_BADGE,
				sectionKind: 'watercooler_non_vv',
				affectsVv: false,
				affectsRankings: false,
				status: 'awarded',
				personaId: 'neckbeard',
				displayName: 'NeckBeard',
				factKind: 'retry_loop',
				canonicalId: 'receipt-blooper-01',
				retryCount: 4,
				billableTokens: 61_000,
				baselineP50Billable: 12_000,
				wastedCostUsd: 0.42,
				roastLine: 'NeckBeard went 4 retry rounds burning 61k tok on a single slice.',
			},
		},
		renderedContent: '# Maestro Crew Yearbook\n',
		generatedAtMs: 1_707_776_000_000,
		...overrides,
	};
}

function makeExecutiveReview(): CrewExecutiveReview {
	return {
		scope: {
			workspaceScope: 'current',
			workspaceHash: null,
			enclaveId: null,
			enclaveIsolationNotice: null,
			regulatedRowsWithheldCount: 0,
			poisonedRowsRejectedCount: 0,
			horizon: '1q',
			windowMode: 'rolling',
			windowStartMs: 1_700_000_000_000,
			windowEndMs: 1_707_776_000_000,
		},
		horizon: '1q',
		windowLabel: 'Last 90 Days (1Q)',
		sanitized: true,
		dlpRedactorVersion: 'crew-dlp-v1',
		watermark: 'REDACTION VERIFIED',
		headline: {
			totalAuditedVv: 310,
			crossTeamVvGiven: 12,
			crossTeamVvReceived: 8,
			verifiedEfforts: 12,
			verifiedSlices: 48,
			scoredSlices: 45,
			firstPassGateRatePct: 88.5,
			firstPassWilson95CiPct: [76, 95],
			totalCostUsd: 24.5,
			vvPerDollar: 12.65,
			yieldVvPer1mBillableTokens: 214,
			costPerVerifiedSliceUsd: 0.51,
			cacheSavingsUsd: 18.4,
			retryTokenWastePct: 6.2,
			pricedTurnCoveragePct: 95,
			totalBillableTokens: 1_450_000,
			openCriticalRisks: 0,
		},
		periodDeltas: [
			{
				metricKey: 'totalAuditedVv',
				label: 'Audited VV',
				currentValue: 310,
				previousValue: 200,
				deltaStatus: 'insufficient_baseline',
				deltaAbs: null,
				deltaPct: null,
				currentSampleN: 45,
				previousSampleN: 3,
				displayText: 'Insufficient Baseline (prev n=3, curr n=45; requires n >= 5 in both periods)',
			},
		],
		scorecard: [],
		topContributions: [
			{
				personaId: 'propellerhead',
				displayName: 'PropellerHead',
				title: 'Effort #1',
				projectName: 'Project-Cobalt',
				vvDelivered: 60,
				cisScore: 92,
				receiptIds: ['receipt-top-1'],
			},
		],
		quadrantSummary: {
			xAxisMode: 'vv_per_dollar',
			totalEligible: 4,
			benchCount: 1,
			archetypes: { surgical_ace: 2, heavy_lifter: 1, volatile_bargain: 1, retry_burner: 0 },
		},
		topChemistryDuos: [],
		reconciliation: {
			tierATokens: 1_450_000,
			tierBUnmatchedTokens: 0,
			tierCUnmatchedTokens: 0,
			unattributedDirectHarnessCostUsd: 0,
			suppressedDupTokens: 0,
			enclaveCompartment: 'commercial',
		},
		format: 'md',
		renderedContent: '# Maestro Crew Executive Impact Review\n',
		generatedAtMs: 1_707_776_000_000,
	};
}

function makePassingTask(): CrewTaskSession {
	return {
		taskId: 'task-pass-ui',
		workspaceHash: 'ws-1',
		workspaceLabel: 'maestro',
		maestroSessionId: 'session-ui-1',
		maestroTabId: 'tab-1',
		flashmobSlug: 'phase-8-ui',
		effortId: 'effort-1',
		provenance: 'merged',
		title: 'Ship Phase 8 Exports',
		promptPreview: 'Ship Phase 8',
		status: 'completed',
		progressPct: 100,
		engagedPersonaIds: ['hipster'],
		hiredPersonaIds: ['hipster'],
		tokensInput: 10_000,
		tokensOutput: 4_000,
		tokensCacheRead: 1_000,
		tokensCacheWrite: 500,
		costUsd: 0.25,
		vvProduced: 20,
		startedAtMs: 1_700_000_000_000,
		updatedAtMs: 1_700_000_100_000,
		endedAtMs: 1_700_000_100_000,
		boardAuditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
		gateLedgerBadge: 'BULLETPROOF',
	};
}

function makePassingGraph(): CrewGraphModel {
	return {
		taskId: 'task-pass-ui',
		revision: 1,
		generatedAtMs: 1_700_000_100_000,
		overallProgressPct: 100,
		activePhaseLabel: 'Completed',
		atStep: null,
		totalSteps: 2,
		boardAuditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
		segments: [],
		nodes: [
			{
				id: 'ui-worker',
				personaId: 'hipster',
				displayName: 'Hipster',
				role: 'experience',
				kind: 'worker',
				status: 'verified',
				progressPct: 100,
				ownedPaths: ['src/renderer/components/Crew/CrewYearbookModal.tsx'],
				checksHandles: [],
				waveNumber: 1,
				layer: 1,
				laneIndex: 0,
				tokensTotal: 14_000,
				costUsd: 0.25,
				vvProduced: 20,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: 1_700_000_100_000,
				clusterId: null,
			},
		],
		edges: [],
		sequenceSteps: [],
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
		boardParseWarning: null,
	};
}

describe('CP-09-03 (P8-C): Crew Phase 8 UI (Standup, Draft Playbook Review, Yearbook & Commands)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useSettingsStore.setState({
			colorBlindMode: false,
			encoreFeatures: {
				...useSettingsStore.getState().encoreFeatures,
				crew: true,
			},
		});
		(window as unknown as { maestro: Record<string, unknown> }).maestro = {
			crew: {
				getStandupDigest: vi.fn(async () => makeStandupDigest()),
				exportDagAsPlaybook: vi.fn(
					async (): Promise<CrewPlaybookExportReceipt> => ({
						ok: true,
						draftOnly: true,
						autoRunBlocked: true,
						untrustedBanner: PLAYBOOK_UNTRUSTED_HEADER,
						dryRun: true,
						taskId: 'task-pass-ui',
						sessionId: 'session-ui-1',
						playbookId: null,
						playbookName: 'Ship Phase 8 Exports',
						targetFolder: null,
						writtenFiles: [
							{
								filename: '01-wave-1.md',
								relativePath: 'ship-phase-8-exports/01-wave-1.md',
								taskCount: 1,
								strippedMarkersCount: 1,
								neutralizedCheckboxesCount: 0,
								previewMarkdown: `> **${PLAYBOOK_UNTRUSTED_HEADER}**\n\n- [ ] **W1-T01: Hipster (experience)**`,
							},
						],
						totalTasks: 1,
						strippedMarkersCount: 1,
						neutralizedCheckboxesCount: 0,
						redactedCount: 0,
						generatedAtMs: 1_700_000_100_000,
					})
				),
				exportExecutiveReview: vi.fn(async () => makeExecutiveReview()),
				exportYearbook: vi.fn(async () => makeYearbookCard()),
			},
			directorNotes: {
				getRichOverviewStats: vi.fn(async () => ({
					totalEntries: 10,
					autoCount: 6,
					userCount: 4,
					cueCount: 0,
					successCount: 9,
					failureCount: 1,
					totalElapsedTimeMs: 60_000,
					buckets: [],
					agents: [],
				})),
			},
		};
	});

	it('enforces 0 hardcoded hex colors, 0 dangerouslySetInnerHTML, 0 em/en dashes, and unique MODAL_PRIORITIES', () => {
		const hexRe = /#[0-9a-fA-F]{3,8}\b/g;
		for (const relPath of PHASE8_COMPONENT_FILES) {
			const fullPath = path.resolve(process.cwd(), relPath);
			const content = fs.readFileSync(fullPath, 'utf-8');
			expect(content.match(hexRe), `hardcoded hex found in ${relPath}`).toBeNull();
			expect(content).not.toContain('dangerouslySetInnerHTML');
			expect(/[\u2013\u2014]/.test(content), `em/en dash found in ${relPath}`).toBe(false);
		}

		expect(MODAL_PRIORITIES.CREW_YEARBOOK).toBe(552);
		expect(MODAL_PRIORITIES.CREW_STANDALONE_STANDUP).toBe(723);
		expect(MODAL_PRIORITIES.PLAYBOOK_NAME).toBe(940);
	});

	it('gates CrewStandupCard inside Director Notes RichOverview strictly on encoreFeatures.crew and offers opt-in Polish (AI)', async () => {
		// Encore flag OFF -> zero Crew Standup rendered in RichOverview
		useSettingsStore.setState({
			encoreFeatures: {
				...useSettingsStore.getState().encoreFeatures,
				crew: false,
			},
		});
		const { rerender } = render(
			<LayerStackProvider>
				<RichOverview theme={mockTheme} stats={null} synopsis="" lookbackDays={7} />
			</LayerStackProvider>
		);
		expect(screen.queryByTestId('crew-standup-card')).toBeNull();

		// Encore flag ON -> CrewStandupCard renders with $0 Deterministic badge & Polish (AI) button
		useSettingsStore.setState({
			encoreFeatures: {
				...useSettingsStore.getState().encoreFeatures,
				crew: true,
			},
		});
		rerender(
			<LayerStackProvider>
				<RichOverview theme={mockTheme} stats={null} synopsis="" lookbackDays={7} />
			</LayerStackProvider>
		);

		await waitFor(() => {
			expect(screen.getByTestId('crew-standup-card')).toBeTruthy();
		});
		expect(screen.getByTestId('crew-standup-mode-badge').textContent).toContain('Deterministic');

		fireEvent.click(screen.getByTestId('crew-standup-polish-ai-btn'));
		await waitFor(() => {
			expect(window.maestro.crew.getStandupDigest).toHaveBeenCalledWith(
				expect.objectContaining({ aiPolish: true })
			);
		});
	});

	it('renders CrewStandupModal at standalone priority 721 with EscCloseButton and forwards onOpenCrewHq', () => {
		const onClose = vi.fn();
		const onOpenCrewHq = vi.fn();
		const digest = makeStandupDigest({
			openPushbackItems: [
				{
					pushbackId: 'PB-901',
					personaId: 'edgelord',
					title: 'Review auth timeout cap',
					severity: 'blocking',
					safeGateHardBlock: false,
				},
			],
		});
		render(
			<LayerStackProvider>
				<CrewStandupModal
					theme={mockTheme}
					isOpen={true}
					onClose={onClose}
					onOpenCrewHq={onOpenCrewHq}
					initialDigest={digest}
				/>
			</LayerStackProvider>
		);
		expect(screen.getByTestId('crew-standup-modal')).toBeTruthy();
		expect(screen.getByTestId('crew-standup-esc')).toBeTruthy();
		const openBtn = screen.getByTestId('crew-standup-open-crew-hq-btn');
		fireEvent.click(openBtn);
		expect(onOpenCrewHq).toHaveBeenCalledWith('PB-901');
	});

	it('wires Open in Crew HQ from RichOverview CrewStandupCard to open Crew HQ focused on the pushback', async () => {
		(window.maestro.crew.getStandupDigest as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
			makeStandupDigest({
				openPushbackItems: [
					{
						pushbackId: 'PB-902',
						personaId: 'edgelord',
						title: 'Review auth timeout cap',
						severity: 'blocking',
						safeGateHardBlock: false,
					},
				],
			})
		);
		useSettingsStore.setState({
			encoreFeatures: {
				...useSettingsStore.getState().encoreFeatures,
				crew: true,
			},
		});
		useCrewStore.setState({
			activeTab: 'roster',
			focusedPushbackId: null,
			pushbacks: [],
		});
		useModalStore.getState().openModal('directorNotes');

		render(
			<LayerStackProvider>
				<RichOverview theme={mockTheme} stats={null} synopsis="" lookbackDays={7} />
			</LayerStackProvider>
		);

		const jumpBtn = await screen.findByTestId('crew-standup-open-crew-hq-btn');
		fireEvent.click(jumpBtn);

		expect(useCrewStore.getState().activeTab).toBe('stage');
		expect(useCrewStore.getState().focusedPushbackId).toBe('PB-902');
		expect(useModalStore.getState().isOpen('crewHq')).toBe(true);
		expect(useModalStore.getState().isOpen('directorNotes')).toBe(false);
	});

	it('shows mandatory Draft-only Playbook review with UNTRUSTED REPO SOURCE notice and NEVER offers 1-click Auto Run', async () => {
		useCrewStore.setState({
			tasks: [makePassingTask()],
			selectedTaskId: 'task-pass-ui',
			graph: makePassingGraph(),
			sampleRunActive: false,
			roster: [],
			pushbacks: [],
			meterSnapshot: null,
			loading: false,
			graphLoading: false,
			error: null,
			graphError: null,
		});

		render(
			<LayerStackProvider>
				<CrewStageView
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					onOpenDossier={vi.fn()}
				/>
			</LayerStackProvider>
		);

		const saveBtn = screen.getByTestId('crew-save-dag-playbook-btn');
		expect(saveBtn.textContent).toContain('Save DAG as Draft Playbook');

		fireEvent.click(saveBtn);
		// Reuses PlaybookNameModal (940) -> submit "Preview Draft"
		const previewBtn = await screen.findByRole('button', { name: 'Preview Draft' });
		fireEvent.click(previewBtn);

		await waitFor(() => {
			expect(screen.getByTestId('crew-draft-playbook-review')).toBeTruthy();
		});

		const reviewBox = screen.getByTestId('crew-draft-playbook-review');
		expect(reviewBox.textContent).toContain(PLAYBOOK_UNTRUSTED_HEADER);
		expect(reviewBox.textContent).toContain('Draft only');
		// Strictly NEVER offers an auto-run / run-now launch button!
		expect(screen.queryByRole('button', { name: /auto.?run|run now|start run/i })).toBeNull();
	});

	it('defaults CrewYearbookModal to --sanitized ON, renders declarative SVG + Watercooler Non-VV Blooper badge, and supports Review toggle', async () => {
		render(
			<LayerStackProvider>
				<CrewYearbookModal
					theme={mockTheme}
					isOpen={true}
					onClose={vi.fn()}
					initialYearbook={makeYearbookCard()}
					initialReview={makeExecutiveReview()}
				/>
			</LayerStackProvider>
		);

		const sanitizedCheckbox = screen.getByTestId(
			'crew-yearbook-sanitized-checkbox'
		) as HTMLInputElement;
		expect(sanitizedCheckbox.checked).toBe(true);
		expect(screen.getByTestId('crew-yearbook-redaction-badge').textContent).toContain(
			'REDACTION VERIFIED'
		);
		expect(screen.getByTestId('crew-yearbook-svg')).toBeTruthy();
		expect(screen.getByTestId('crew-blooper-non-vv-badge').textContent).toBe(
			YEARBOOK_WATERCOOLER_BADGE
		);

		// Toggle to Executive Review -> Blooper section disappears (strictly audited)
		fireEvent.click(screen.getByRole('radio', { name: 'Executive Review' }));
		await waitFor(() => {
			expect(screen.getByTestId('crew-executive-review-panel')).toBeTruthy();
		});
		expect(screen.queryByTestId('crew-blooper-non-vv-badge')).toBeNull();
		expect(screen.getByTestId('crew-executive-review-panel').textContent).toContain(
			'Insufficient Baseline'
		);
	});

	it('registers Crew: Shift Handoff Standup and Crew: Executive Review & Yearbook in the contiguous Crew: Command Palette family', () => {
		const openCrewHq = vi.fn();
		const openCrewStandup = vi.fn();
		const openCrewYearbook = vi.fn();
		const setQuickActionOpen = vi.fn();

		expect(
			buildCrewCommands({
				crewEnabled: false,
				crewFloating: false,
				openCrewHq,
				openCrewStandup,
				openCrewYearbook,
				toggleCrewFloating: vi.fn(),
				runCrewChaosDrill: vi.fn(),
				setQuickActionOpen,
				shortcuts: {},
			})
		).toEqual([]);

		const cmds = buildCrewCommands({
			crewEnabled: true,
			crewFloating: false,
			openCrewHq,
			openCrewStandup,
			openCrewYearbook,
			toggleCrewFloating: vi.fn(),
			runCrewChaosDrill: vi.fn(),
			setQuickActionOpen,
			shortcuts: {},
		});

		const labels = cmds.map((c) => c.label);
		expect(labels.every((l) => l.startsWith('Crew: '))).toBe(true);
		expect(labels).toContain('Crew: Shift Handoff Standup');
		expect(labels).toContain('Crew: Executive Review & Yearbook');

		cmds.find((c) => c.label === 'Crew: Shift Handoff Standup')?.action();
		expect(openCrewStandup).toHaveBeenCalledTimes(1);

		cmds.find((c) => c.label === 'Crew: Executive Review & Yearbook')?.action();
		expect(openCrewYearbook).toHaveBeenCalledTimes(1);
	});

	it('invalidates Draft Playbook preview when selected task switches so confirmation cannot save an unreviewed task', async () => {
		const taskA = makePassingTask();
		const taskB = {
			...makePassingTask(),
			taskId: 'task-pass-b',
			title: 'Second Completed Task B',
		};
		useCrewStore.setState({
			tasks: [taskA, taskB],
			selectedTaskId: taskA.taskId,
			graph: makePassingGraph(),
			sampleRunActive: false,
			roster: [],
			pushbacks: [],
			meterSnapshot: null,
			loading: false,
			graphLoading: false,
			error: null,
			graphError: null,
		});

		render(
			<LayerStackProvider>
				<CrewStageView
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					onOpenDossier={vi.fn()}
				/>
			</LayerStackProvider>
		);

		fireEvent.click(screen.getByTestId('crew-save-dag-playbook-btn'));
		fireEvent.click(await screen.findByRole('button', { name: 'Preview Draft' }));
		await waitFor(() => {
			expect(screen.getByTestId('crew-draft-playbook-review')).toBeTruthy();
		});

		// Switching to task B immediately clears task A's preview so it cannot be saved for B
		act(() => {
			useCrewStore.setState({ selectedTaskId: taskB.taskId });
		});
		await waitFor(() => {
			expect(screen.queryByTestId('crew-draft-playbook-review')).toBeNull();
		});
	});

	it('forwards expectedContentFingerprint from Draft Playbook preview to confirm save and clears stale preview on mismatch', async () => {
		const previewFingerprint = 'a'.repeat(64);
		const exportMock = window.maestro.crew.exportDagAsPlaybook as ReturnType<typeof vi.fn>;
		exportMock
			.mockResolvedValueOnce({
				ok: true,
				draftOnly: true,
				autoRunBlocked: true,
				untrustedBanner: PLAYBOOK_UNTRUSTED_HEADER,
				dryRun: true,
				taskId: 'task-pass-ui',
				sessionId: 'session-ui-1',
				playbookId: null,
				playbookName: 'Ship Phase 8 Exports',
				targetFolder: null,
				writtenFiles: [
					{
						filename: '01-wave-1.md',
						relativePath: 'ship-phase-8-exports/01-wave-1.md',
						taskCount: 1,
						strippedMarkersCount: 0,
						neutralizedCheckboxesCount: 0,
						previewMarkdown: `> **${PLAYBOOK_UNTRUSTED_HEADER}**\n\n- [ ] **W1-T01: Hipster (experience)**`,
					},
				],
				totalTasks: 1,
				strippedMarkersCount: 0,
				neutralizedCheckboxesCount: 0,
				redactedCount: 0,
				contentFingerprint: previewFingerprint,
				generatedAtMs: 1_700_000_100_000,
			})
			.mockResolvedValueOnce({
				ok: false,
				draftOnly: true,
				autoRunBlocked: true,
				untrustedBanner: PLAYBOOK_UNTRUSTED_HEADER,
				dryRun: false,
				taskId: 'task-pass-ui',
				sessionId: 'session-ui-1',
				playbookId: null,
				playbookName: 'Ship Phase 8 Exports',
				targetFolder: null,
				writtenFiles: [],
				totalTasks: 0,
				strippedMarkersCount: 0,
				neutralizedCheckboxesCount: 0,
				redactedCount: 0,
				generatedAtMs: 1_700_000_105_000,
				errorCode: 'CONTENT_CHANGED',
				error: 'Playbook content changed since preview. Please preview again before saving.',
			});

		useCrewStore.setState({
			tasks: [makePassingTask()],
			selectedTaskId: 'task-pass-ui',
			graph: makePassingGraph(),
			sampleRunActive: false,
			roster: [],
			pushbacks: [],
			meterSnapshot: null,
			loading: false,
			graphLoading: false,
			error: null,
			graphError: null,
		});

		render(
			<LayerStackProvider>
				<CrewStageView
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					onOpenDossier={vi.fn()}
				/>
			</LayerStackProvider>
		);

		fireEvent.click(screen.getByTestId('crew-save-dag-playbook-btn'));
		fireEvent.click(await screen.findByRole('button', { name: 'Preview Draft' }));
		await waitFor(() => {
			expect(screen.getByTestId('crew-draft-playbook-review')).toBeTruthy();
		});

		fireEvent.click(screen.getByTestId('crew-confirm-save-draft-playbook-btn'));
		await waitFor(() => {
			expect(exportMock).toHaveBeenCalledTimes(2);
		});

		expect(exportMock).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				taskId: 'task-pass-ui',
				dryRun: false,
				expectedContentFingerprint: previewFingerprint,
			})
		);

		// Stale preview clears on CONTENT_CHANGED so the user re-previews before saving again
		await waitFor(() => {
			expect(screen.queryByTestId('crew-draft-playbook-review')).toBeNull();
		});
	});

	it('waits for current workspace hash resolution before requesting standup digest while keeping all scope independent', async () => {
		const getStandupDigestMock = vi.fn(async () => makeStandupDigest());
		(
			window as unknown as { maestro: { crew: { getStandupDigest: typeof getStandupDigestMock } } }
		).maestro = { crew: { getStandupDigest: getStandupDigestMock } };

		const { rerender } = render(
			<CrewStandupCard
				theme={mockTheme}
				lookbackDays={7}
				workspaceScope="current"
				workspaceHash={undefined}
				workspaceHashPending={true}
			/>
		);

		await Promise.resolve();
		expect(getStandupDigestMock).not.toHaveBeenCalled();
		expect((screen.getByTestId('crew-standup-copy-btn') as HTMLButtonElement).disabled).toBe(true);
		expect((screen.getByTestId('crew-standup-polish-ai-btn') as HTMLButtonElement).disabled).toBe(
			true
		);

		// Once workspace hash resolves, current-scope standup request fires with that hash
		rerender(
			<CrewStandupCard
				theme={mockTheme}
				lookbackDays={7}
				workspaceScope="current"
				workspaceHash="hash-session-b"
				workspaceHashPending={false}
			/>
		);

		await waitFor(() => {
			expect(getStandupDigestMock).toHaveBeenCalledWith(
				expect.objectContaining({
					workspaceScope: 'current',
					workspaceHash: 'hash-session-b',
				})
			);
		});

		// 'all' scope stays independent of hash resolution even when workspaceHashPending is true
		getStandupDigestMock.mockClear();
		rerender(
			<CrewStandupCard
				theme={mockTheme}
				lookbackDays={7}
				workspaceScope="all"
				workspaceHash={undefined}
				workspaceHashPending={true}
			/>
		);

		await waitFor(() => {
			expect(getStandupDigestMock).toHaveBeenCalledWith(
				expect.objectContaining({
					workspaceScope: 'all',
				})
			);
		});
	});

	it('uses canonical host-resolved workspace identity in RichOverview Standup for symlinked checkouts instead of symlink lexical hash or stale session tasks', async () => {
		const origEncore = useSettingsStore.getState().encoreFeatures;
		const origMaestro = (window as unknown as { maestro?: unknown }).maestro;
		const origSessions = useSessionStore.getState().sessions;
		const origActiveSessionId = useSessionStore.getState().activeSessionId;

		const getStandupDigestMock = vi.fn(async () => makeStandupDigest());
		const getDiffAttributionMock = vi.fn(async () => ({
			workspaceHash: 'deadbeefcafebabe',
			workspaceLabel: 'real-checkout',
			ref: null,
			headSha: null,
			files: {},
			totalFilesInspected: 0,
			truncatedCount: 0,
			generatedAtMs: Date.now(),
		}));
		const getRichOverviewStatsMock = vi.fn(async () => ({
			totalEntries: 1,
			agentCount: 1,
			autoCount: 0,
			userCount: 1,
			cueCount: 0,
			agentEntryCount: 0,
			successCount: 1,
			failureCount: 0,
			successRate: 1,
			totalElapsedMs: 1000,
			timelineBuckets: [],
			perAgent: [],
		}));

		try {
			clearCrewWorkspaceHashCache();
			useSettingsStore.setState({
				encoreFeatures: { ...origEncore, crew: true },
			});
			useSessionStore.setState({
				sessions: [
					{
						id: 'sess-symlink-1',
						name: 'Symlink Agent',
						cwd: '/tmp/symlink-checkout',
						projectRoot: '/tmp/symlink-checkout',
					} as never,
				],
				activeSessionId: 'sess-symlink-1',
			});
			useCrewStore.setState({
				workspaceScope: 'current',
				workspaceHash: 'stale00000000000',
				tasks: [
					{
						taskId: 'old-task',
						workspaceHash: 'stale00000000000',
						workspaceLabel: 'old-dir',
						maestroSessionId: 'sess-symlink-1',
					} as never,
				],
			});
			(window as unknown as { maestro: unknown }).maestro = {
				crew: {
					getStandupDigest: getStandupDigestMock,
					getDiffAttribution: getDiffAttributionMock,
				},
				directorNotes: {
					getRichOverviewStats: getRichOverviewStatsMock,
				},
			};

			render(<RichOverview theme={mockTheme} stats={null} synopsis="" lookbackDays={7} />);

			await waitFor(() => {
				expect(getDiffAttributionMock).toHaveBeenCalledWith({
					cwd: '/tmp/symlink-checkout',
					files: [],
				});
				expect(getStandupDigestMock).toHaveBeenCalledWith(
					expect.objectContaining({
						workspaceScope: 'current',
						workspaceHash: 'deadbeefcafebabe',
					})
				);
			});

			// Must never send the stale task hash matched only by sessionId
			for (const call of getStandupDigestMock.mock.calls) {
				expect(call[0]?.workspaceHash).not.toBe('stale00000000000');
			}
		} finally {
			useSettingsStore.setState({ encoreFeatures: origEncore });
			useSessionStore.setState({
				sessions: origSessions,
				activeSessionId: origActiveSessionId,
			});
			(window as unknown as { maestro?: unknown }).maestro = origMaestro;
			clearCrewWorkspaceHashCache();
		}
	});

	it('isolates hosted peer task selection/replay from local crewStore and omits local tab jumps in hosted mode', () => {
		const peerTask1: CrewTaskSession = {
			taskId: 'peer-task-1',
			workspaceHash: 'peer-ws',
			workspaceLabel: 'peer-repo',
			maestroSessionId: 'remote-sess-999',
			maestroTabId: 'remote-tab-999',
			flashmobSlug: 'peer-mob-1',
			effortId: null,
			provenance: 'live',
			title: 'Peer Task One',
			promptPreview: 'Peer work 1',
			status: 'running',
			progressPct: 50,
			engagedPersonaIds: ['neckbeard'],
			hiredPersonaIds: ['neckbeard'],
			tokensInput: 100,
			tokensOutput: 50,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			costUsd: null,
			vvProduced: 1,
			startedAtMs: 1_750_000_000_000,
			updatedAtMs: 1_750_000_010_000,
			endedAtMs: null,
			boardAuditGates: {
				disjointOwnership: 'pass',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			gateLedgerBadge: 'BULLETPROOF',
		};
		const peerTask2: CrewTaskSession = {
			...peerTask1,
			taskId: 'peer-task-2',
			title: 'Peer Task Two',
		};
		const peerGraph1: CrewGraphModel = {
			taskId: 'peer-task-1',
			revision: 1,
			generatedAtMs: 1_750_000_010_000,
			overallProgressPct: 50,
			activePhaseLabel: 'Peer Phase 1',
			atStep: null,
			totalSteps: 3,
			boardAuditGates: {
				disjointOwnership: 'pass',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			segments: [],
			nodes: [
				{
					id: 'peer-node-1',
					personaId: 'neckbeard',
					displayName: 'NeckBeard Peer',
					role: 'Engineer',
					kind: 'worker',
					status: 'working',
					progressPct: 50,
					ownedPaths: ['src/peer.ts'],
					checksHandles: [],
					waveNumber: 1,
					layer: 1,
					laneIndex: 0,
					tokensTotal: 150,
					costUsd: null,
					vvProduced: 1,
					reviewRounds: 0,
					maxReviewRounds: 3,
					lastActivityAtMs: 1_750_000_010_000,
					clusterId: null,
				},
			],
			edges: [],
			sequenceSteps: [
				{
					stepIndex: 1,
					postNumber: 1,
					fromNodeId: 'peer-node-1',
					toNodeId: 'peer-node-1',
					kind: 'handoff',
					wireTag: '[PEER-1]',
					summary: 'Peer step 1',
					verdict: 'info',
					timestampMs: 1_750_000_005_000,
					latencyMs: 50,
				},
			],
			overflowClusters: [],
			truncated: { nodesOmitted: 0, edgesOmitted: 0 },
		};
		const peerGraph2: CrewGraphModel = {
			...peerGraph1,
			taskId: 'peer-task-2',
			activePhaseLabel: 'Peer Phase 2',
		};

		const origMaestro = (window as unknown as { maestro?: unknown }).maestro;
		const getTaskGraphSpy = vi.fn(async () => peerGraph2);
		(window as unknown as { maestro?: unknown }).maestro = {
			crew: { getTaskGraph: getTaskGraphSpy },
		};
		const onParkForTabJump = vi.fn();

		try {
			act(() => {
				useSessionStore.setState({
					activeSessionId: 'local-sess-1',
					sessions: [
						{ id: 'local-sess-1', name: 'Local Session', cwd: '/local', aiTabs: [] } as never,
					],
				});
				useCrewStore.setState({
					selectedTaskId: 'local-task-keep',
					selectedNodeId: 'local-node-keep',
					atStep: null,
					sampleRunActive: false,
					selectedPeerId: 'peer-1',
					federationPeers: [
						{
							peerId: 'peer-1',
							hostLabel: 'Mac Studio',
							connected: true,
							stale: false,
							lastSeenAtMs: 1_750_000_010_000,
							activeTaskCount: 2,
							openPushbackCount: 0,
						},
					],
					federationSnapshot: {
						peerId: 'peer-1',
						hostLabel: 'Mac Studio',
						fetchedAtMs: 1_750_000_010_000,
						stale: false,
						offline: false,
						tasks: [peerTask1, peerTask2],
						roster: [],
						graphsByTaskId: {
							'peer-task-1': peerGraph1,
							'peer-task-2': peerGraph2,
						},
					},
					federationLoading: false,
				});
			});

			const view = render(
				<LayerStackProvider>
					<CrewStageView
						theme={mockTheme}
						colorBlindMode={false}
						paused={false}
						onOpenDossier={vi.fn()}
						onParkForTabJump={onParkForTabJump}
					/>
				</LayerStackProvider>
			);

			// Hosted replay scrubber is disabled so it cannot mutate local atStep/graph
			expect(screen.queryByTestId('crew-uml-replay-scrubber')).toBeNull();

			// Clicking Peer Task Two updates hosted view without mutating local crewStore.selectedTaskId or firing local getTaskGraph
			fireEvent.click(screen.getByRole('button', { name: 'Peer Task Two' }));
			expect(useCrewStore.getState().selectedTaskId).toBe('local-task-keep');
			expect(getTaskGraphSpy).not.toHaveBeenCalled();

			// Clicking a peer node opens detail drawer using hosted selection and omits Jump to Tab
			fireEvent.click(screen.getByTestId('crew-uml-node-peer-node-1'));
			expect(useCrewStore.getState().selectedNodeId).toBe('local-node-keep');
			expect(screen.getByTestId('crew-node-detail-drawer')).toBeTruthy();
			expect(screen.queryByRole('button', { name: 'Jump to Tab' })).toBeNull();
			expect(useSessionStore.getState().activeSessionId).toBe('local-sess-1');
			expect(onParkForTabJump).not.toHaveBeenCalled();

			view.unmount();
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = origMaestro;
			act(() => {
				useCrewStore.setState({ selectedPeerId: null, federationSnapshot: null });
				useSessionStore.setState({ activeSessionId: '', sessions: [] });
			});
		}
	});

	it('does not offer or claim staged fix prompt when the owning task tab was closed, keeping Copy Fix Prompt available', () => {
		const faultTask: CrewTaskSession = {
			taskId: 'task-fault-closed-tab',
			workspaceHash: 'ws-local',
			workspaceLabel: 'local-repo',
			maestroSessionId: 'local-sess-open',
			maestroTabId: 'tab-closed-99',
			flashmobSlug: 'fault-mob',
			effortId: null,
			provenance: 'live',
			title: 'Fault Task With Closed Tab',
			promptPreview: 'Fix something',
			status: 'failed',
			progressPct: 30,
			engagedPersonaIds: ['neckbeard'],
			hiredPersonaIds: ['neckbeard'],
			tokensInput: 100,
			tokensOutput: 50,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			costUsd: null,
			vvProduced: 0,
			startedAtMs: 1_750_000_000_000,
			updatedAtMs: 1_750_000_010_000,
			endedAtMs: null,
			boardAuditGates: {
				disjointOwnership: 'fail',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			gateLedgerBadge: 'FAULT',
		};

		const onParkForTabJump = vi.fn();
		const loadAiDraftSpy = vi.spyOn(useComposerInputStore.getState(), 'loadAiDraft');

		try {
			act(() => {
				useSessionStore.setState({
					activeSessionId: 'local-sess-open',
					sessions: [
						{
							id: 'local-sess-open',
							name: 'Open Session',
							cwd: '/local-repo',
							activeTabId: 'tab-other-1',
							aiTabs: [{ id: 'tab-other-1', name: 'Other Tab', inputValue: '', logs: [] }],
						} as never,
					],
				});
				useCrewStore.setState({
					selectedPeerId: null,
					sampleRunActive: false,
					selectedLiveSessionId: null,
					tasks: [faultTask],
					selectedTaskId: faultTask.taskId,
					graph: null,
					pushbacks: [],
					meterSnapshot: null,
					loading: false,
					graphLoading: false,
					error: null,
					graphError: null,
				});
			});

			const view = render(
				<LayerStackProvider>
					<CrewStageView
						theme={mockTheme}
						colorBlindMode={false}
						paused={false}
						onOpenDossier={vi.fn()}
						onParkForTabJump={onParkForTabJump}
					/>
				</LayerStackProvider>
			);

			fireEvent.click(screen.getByRole('tab', { name: /workflow/i }));
			fireEvent.click(screen.getByTestId('crew-gate-ledger-badge'));

			// Closed task tab must NOT offer Ask Agent to Fix, while Copy Fix Prompt remains available
			expect(screen.queryByTestId('crew-fault-stage-fix-btn')).toBeNull();
			expect(screen.getByTestId('crew-fault-copy-fix-btn')).toBeTruthy();
			expect(loadAiDraftSpy).not.toHaveBeenCalled();
			expect(onParkForTabJump).not.toHaveBeenCalled();

			view.unmount();
		} finally {
			loadAiDraftSpy.mockRestore();
			act(() => {
				useSessionStore.setState({ activeSessionId: '', sessions: [] });
			});
		}
	});

	it('resets CrewYearbookModal Sanitized Export back to true whenever the mounted modal reopens', async () => {
		const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
		const exportYearbook = vi.fn(async (req: { sanitized: boolean }) =>
			makeYearbookCard({
				sanitized: req.sanitized,
				renderedContent: req.sanitized ? '# Sanitized Yearbook' : '# Internal Yearbook',
			})
		);
		(window as unknown as { maestro: unknown }).maestro = {
			...(typeof originalMaestro === 'object' && originalMaestro ? originalMaestro : {}),
			crew: {
				exportYearbook,
				exportExecutiveReview: vi.fn(),
			},
		};

		try {
			const { rerender } = render(
				<LayerStackProvider>
					<CrewYearbookModal
						theme={mockTheme}
						isOpen={true}
						onClose={vi.fn()}
						workspaceScope="all"
					/>
				</LayerStackProvider>
			);

			const toggle = screen.getByTestId('crew-yearbook-sanitized-checkbox') as HTMLInputElement;
			expect(toggle.checked).toBe(true);
			await waitFor(() => {
				expect(exportYearbook).toHaveBeenCalledWith(expect.objectContaining({ sanitized: true }));
			});

			// User opts out for an internal report
			fireEvent.click(toggle);
			expect(toggle.checked).toBe(false);
			await waitFor(() => {
				expect(exportYearbook).toHaveBeenCalledWith(expect.objectContaining({ sanitized: false }));
			});

			exportYearbook.mockClear();

			// Close and reopen the same mounted modal instance
			rerender(
				<LayerStackProvider>
					<CrewYearbookModal
						theme={mockTheme}
						isOpen={false}
						onClose={vi.fn()}
						workspaceScope="all"
					/>
				</LayerStackProvider>
			);
			rerender(
				<LayerStackProvider>
					<CrewYearbookModal
						theme={mockTheme}
						isOpen={true}
						onClose={vi.fn()}
						workspaceScope="all"
					/>
				</LayerStackProvider>
			);

			const reopenedToggle = screen.getByTestId(
				'crew-yearbook-sanitized-checkbox'
			) as HTMLInputElement;
			expect(reopenedToggle.checked).toBe(true);
			await waitFor(() => {
				expect(exportYearbook).toHaveBeenCalledWith(expect.objectContaining({ sanitized: true }));
			});
			// Never fires an unsanitized fetch on reopen
			for (const call of exportYearbook.mock.calls) {
				expect(call[0]?.sanitized).toBe(true);
			}
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
		}
	});
});
