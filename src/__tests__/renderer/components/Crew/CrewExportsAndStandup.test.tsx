/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { createMockSession, createMockSessionWithTab } from '../../../helpers/mockSession';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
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
							text: '[CREW-PUSHBACK] Review auth timeout cap <script>alert(1)</script>',
							severity: 'warn',
							agent: 'edgelord',
						},
					],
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

function makeExecutiveReview(overrides: Partial<CrewExecutiveReview> = {}): CrewExecutiveReview {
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
		topContributions: [],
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
		...overrides,
	};
}

function makePassingTask(overrides: Partial<CrewTaskSession> = {}): CrewTaskSession {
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
		...overrides,
	};
}

function makePassingGraph(overrides: Partial<CrewGraphModel> = {}): CrewGraphModel {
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
		...overrides,
	};
}

function makePlaybookReceipt(
	overrides: Partial<CrewPlaybookExportReceipt> = {}
): CrewPlaybookExportReceipt {
	return {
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
		...overrides,
	};
}

describe('CrewExportsAndStandup (Standup, Draft Playbook Review, Yearbook & Security Guards)', () => {
	const origEncore = useSettingsStore.getState().encoreFeatures;

	beforeEach(() => {
		vi.clearAllMocks();
		clearCrewWorkspaceHashCache();
		useSettingsStore.setState({
			colorBlindMode: false,
			encoreFeatures: { ...origEncore, crew: true },
		});
		useSessionStore.setState({ activeSessionId: '', sessions: [] });
		useNotificationStore.setState({ toasts: [] });
		useCrewStore.setState({
			selectedPeerId: null,
			federationPeers: [],
			federationSnapshot: null,
			workspaceScope: 'current',
			workspaceHash: undefined,
			tasks: [],
			selectedTaskId: null,
			graph: null,
			sampleRunActive: false,
		});

		vi.mocked(window.maestro.crew.getStandupDigest).mockResolvedValue(makeStandupDigest());
		vi.mocked(window.maestro.crew.exportDagAsPlaybook).mockResolvedValue(makePlaybookReceipt());
		vi.mocked(window.maestro.crew.exportExecutiveReview).mockResolvedValue(makeExecutiveReview());
		vi.mocked(window.maestro.crew.exportYearbook).mockResolvedValue(makeYearbookCard());
		vi.mocked(window.maestro.crew.resolveWorkspaceHash).mockResolvedValue({
			workspaceHash: 'a1b2c3d4e5f60001',
			canonicalPath: '/tmp/default',
		} as never);
		window.maestro.directorNotes = {
			...(window.maestro.directorNotes ?? ({} as typeof window.maestro.directorNotes)),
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
		} as typeof window.maestro.directorNotes;
	});

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: origEncore });
		useSessionStore.setState({ activeSessionId: '', sessions: [] });
		clearCrewWorkspaceHashCache();
	});

	it('gates CrewStandupCard in RichOverview on Encore, wires Open in Crew HQ, strips raw HTML, and offers opt-in Polish (AI)', async () => {
		expect(MODAL_PRIORITIES.CREW_YEARBOOK).toBe(552);
		expect(MODAL_PRIORITIES.CREW_STANDALONE_STANDUP).toBe(723);

		useSettingsStore.setState({ encoreFeatures: { ...origEncore, crew: false } });
		const { rerender } = renderWithLayerStack(
			<RichOverview theme={mockTheme} stats={null} synopsis="" lookbackDays={7} />
		);
		expect(screen.queryByTestId('crew-standup-card')).toBeNull();

		vi.mocked(window.maestro.crew.getStandupDigest).mockResolvedValue(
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
		useSettingsStore.setState({ encoreFeatures: { ...origEncore, crew: true } });
		useCrewStore.setState({ activeTab: 'roster', focusedPushbackId: null, pushbacks: [] });
		useModalStore.getState().openModal('directorNotes');

		rerender(<RichOverview theme={mockTheme} stats={null} synopsis="" lookbackDays={7} />);

		expect(await screen.findByTestId('crew-standup-card')).toBeTruthy();
		const jumpBtn = await screen.findByTestId('crew-standup-open-crew-hq-btn');
		expect(document.body.innerHTML).not.toContain('<script>');
		expect(screen.getByTestId('crew-standup-mode-badge').textContent).toContain('Deterministic');

		fireEvent.click(screen.getByTestId('crew-standup-polish-ai-btn'));
		await waitFor(
			() => {
				expect(window.maestro.crew.getStandupDigest).toHaveBeenCalledWith(
					expect.objectContaining({ aiPolish: true })
				);
			},
			{ interval: 5 }
		);

		fireEvent.click(jumpBtn);
		expect(useCrewStore.getState().activeTab).toBe('stage');
		expect(useCrewStore.getState().focusedPushbackId).toBe('PB-902');
		expect(useModalStore.getState().isOpen('crewHq')).toBe(true);
		expect(useModalStore.getState().isOpen('directorNotes')).toBe(false);
	});

	it('renders CrewStandupModal with EscCloseButton and forwards onOpenCrewHq', () => {
		const onOpenCrewHq = vi.fn();
		renderWithLayerStack(
			<CrewStandupModal
				theme={mockTheme}
				isOpen={true}
				onClose={vi.fn()}
				onOpenCrewHq={onOpenCrewHq}
				initialDigest={makeStandupDigest({
					openPushbackItems: [
						{
							pushbackId: 'PB-901',
							personaId: 'edgelord',
							title: 'Review auth timeout cap',
							severity: 'blocking',
							safeGateHardBlock: false,
						},
					],
				})}
			/>
		);
		expect(screen.getByTestId('crew-standup-esc')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-standup-open-crew-hq-btn'));
		expect(onOpenCrewHq).toHaveBeenCalledWith('PB-901');
	});

	it('resolves canonical workspace hash via resolveWorkspaceHash for symlinked checkouts and blocks standup fetch/copy on failed hash (CodeRabbit I13)', async () => {
		const resolveWorkspaceHash = vi.mocked(window.maestro.crew.resolveWorkspaceHash);
		const getStandupDigest = vi.mocked(window.maestro.crew.getStandupDigest);

		// 1. Symlinked checkout resolves canonical host hash via window.maestro.crew.resolveWorkspaceHash
		resolveWorkspaceHash.mockResolvedValueOnce({
			workspaceHash: 'deadbeefcafebabe',
			canonicalPath: '/tmp/real-checkout',
		} as never);

		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'sess-symlink-1',
					name: 'Symlink Agent',
					cwd: '/tmp/symlink-checkout',
					projectRoot: '/tmp/symlink-checkout',
				}),
			],
			activeSessionId: 'sess-symlink-1',
		});
		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'stale00000000000',
			tasks: [
				makePassingTask({
					taskId: 'old-task',
					workspaceHash: 'stale00000000000',
					maestroSessionId: 'sess-symlink-1',
				}),
			],
		});

		const richView = render(
			<RichOverview theme={mockTheme} stats={null} synopsis="" lookbackDays={7} />
		);

		await waitFor(
			() => {
				expect(resolveWorkspaceHash).toHaveBeenCalledWith({
					workspacePath: '/tmp/symlink-checkout',
					isRemote: false,
				});
				expect(getStandupDigest).toHaveBeenCalledWith(
					expect.objectContaining({
						workspaceScope: 'current',
						workspaceHash: 'deadbeefcafebabe',
					})
				);
			},
			{ interval: 5 }
		);
		for (const call of getStandupDigest.mock.calls) {
			expect(call[0]?.workspaceHash).not.toBe('stale00000000000');
		}
		richView.unmount();

		// 2. Pending hash waits before fetching; failed hash (I13) blocks fetch & copy and offers Retry
		getStandupDigest.mockClear();
		const onRetry = vi.fn();
		const { rerender } = render(
			<CrewStandupCard
				theme={mockTheme}
				lookbackDays={7}
				workspaceScope="current"
				workspaceHash={undefined}
				workspaceHashPending={true}
				hasActiveWorkspacePath={true}
			/>
		);
		expect(getStandupDigest).not.toHaveBeenCalled();
		expect((screen.getByTestId('crew-standup-copy-btn') as HTMLButtonElement).disabled).toBe(true);

		rerender(
			<CrewStandupCard
				theme={mockTheme}
				lookbackDays={7}
				workspaceScope="current"
				workspaceHash={undefined}
				workspaceHashPending={false}
				workspaceHashError="Host returned an empty workspace hash"
				hasActiveWorkspacePath={true}
				onRetryWorkspaceHash={onRetry}
			/>
		);
		expect(getStandupDigest).not.toHaveBeenCalled();
		expect(screen.getByTestId('crew-standup-hash-error').textContent).toContain(
			'Host returned an empty workspace hash'
		);
		expect((screen.getByTestId('crew-standup-copy-btn') as HTMLButtonElement).disabled).toBe(true);
		expect((screen.getByTestId('crew-standup-polish-ai-btn') as HTMLButtonElement).disabled).toBe(
			true
		);
		fireEvent.click(screen.getByTestId('crew-standup-hash-retry-btn'));
		expect(onRetry).toHaveBeenCalledTimes(1);

		// 'all' scope remains independent of current-workspace hash failure
		rerender(
			<CrewStandupCard
				theme={mockTheme}
				lookbackDays={7}
				workspaceScope="all"
				workspaceHash={undefined}
				workspaceHashPending={false}
				workspaceHashError="Host returned an empty workspace hash"
				hasActiveWorkspacePath={true}
			/>
		);
		await waitFor(
			() => {
				expect(getStandupDigest).toHaveBeenCalledWith(
					expect.objectContaining({ workspaceScope: 'all' })
				);
			},
			{ interval: 5 }
		);
	});

	it('enforces Draft-only Playbook review without Auto Run, invalidates on task switch, and checks expectedContentFingerprint', async () => {
		const previewFingerprint = 'a'.repeat(64);
		const exportMock = vi.mocked(window.maestro.crew.exportDagAsPlaybook);
		exportMock
			.mockResolvedValueOnce(makePlaybookReceipt({ contentFingerprint: previewFingerprint }))
			.mockResolvedValueOnce(
				makePlaybookReceipt({
					ok: false,
					dryRun: false,
					writtenFiles: [],
					totalTasks: 0,
					errorCode: 'CONTENT_CHANGED',
					error: 'Playbook content changed since preview.',
				})
			)
			.mockResolvedValueOnce(makePlaybookReceipt());

		const taskA = makePassingTask();
		const taskB = makePassingTask({ taskId: 'task-pass-b', title: 'Task B' });
		useCrewStore.setState({
			tasks: [taskA, taskB],
			selectedTaskId: taskA.taskId,
			graph: makePassingGraph(),
			sampleRunActive: false,
		});

		renderWithLayerStack(
			<CrewStageView
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				onOpenDossier={vi.fn()}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-save-dag-playbook-btn'));
		fireEvent.click(await screen.findByRole('button', { name: 'Preview Draft' }));
		const reviewBox = await screen.findByTestId('crew-draft-playbook-review');
		expect(reviewBox.textContent).toContain(PLAYBOOK_UNTRUSTED_HEADER);
		expect(screen.queryByRole('button', { name: /auto.?run|run now|start run/i })).toBeNull();

		// Confirm forwards expectedContentFingerprint and clears stale preview on CONTENT_CHANGED
		fireEvent.click(screen.getByTestId('crew-confirm-save-draft-playbook-btn'));
		await waitFor(
			() => {
				expect(exportMock).toHaveBeenNthCalledWith(
					2,
					expect.objectContaining({
						taskId: 'task-pass-ui',
						dryRun: false,
						expectedContentFingerprint: previewFingerprint,
					})
				);
				expect(screen.queryByTestId('crew-draft-playbook-review')).toBeNull();
			},
			{ interval: 5 }
		);

		// Switching selectedTaskId invalidates an open Draft Playbook preview immediately
		fireEvent.click(screen.getByTestId('crew-save-dag-playbook-btn'));
		fireEvent.click(await screen.findByRole('button', { name: 'Preview Draft' }));
		await screen.findByTestId('crew-draft-playbook-review');

		act(() => {
			useCrewStore.setState({ selectedTaskId: taskB.taskId });
		});
		await waitFor(
			() => {
				expect(screen.queryByTestId('crew-draft-playbook-review')).toBeNull();
			},
			{ interval: 5 }
		);
	});

	it('defaults CrewYearbookModal to sanitized ON, resets on reopen, and fails closed when exporting unsanitized offline payload (CodeRabbit I14)', async () => {
		const copySpy = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, 'clipboard', {
			value: { writeText: copySpy },
			configurable: true,
		});

		// 1. CodeRabbit I14: unsanitized payload must fail closed while Sanitized Export is checked
		vi.mocked(window.maestro.crew.exportYearbook).mockResolvedValueOnce(
			makeYearbookCard({ sanitized: false, renderedContent: '# Secret Internal' })
		);
		const offlineView = renderWithLayerStack(
			<CrewYearbookModal
				theme={mockTheme}
				isOpen={true}
				onClose={vi.fn()}
				initialYearbook={makeYearbookCard({
					sanitized: false,
					renderedContent: '# Secret Internal',
				})}
				initialReview={makeExecutiveReview({
					sanitized: false,
					renderedContent: '# Secret Review',
				})}
			/>
		);

		const checkbox = screen.getByTestId('crew-yearbook-sanitized-checkbox') as HTMLInputElement;
		expect(checkbox.checked).toBe(true);
		expect(screen.getByTestId('crew-yearbook-sanitized-unavailable')).toBeTruthy();

		// Attempting to export or copy while sanitized is checked must fail closed
		fireEvent.click(screen.getByTestId('crew-yearbook-export-md'));
		await waitFor(
			() => {
				expect(
					useNotificationStore
						.getState()
						.toasts.some((t) => t.title === 'Sanitized Export Unavailable')
				).toBe(true);
			},
			{ interval: 5 }
		);
		expect(copySpy).not.toHaveBeenCalled();

		// Unchecking Sanitized Export clears the warning and allows copying the unsanitized payload
		fireEvent.click(checkbox);
		expect(checkbox.checked).toBe(false);
		expect(screen.queryByTestId('crew-yearbook-sanitized-unavailable')).toBeNull();

		// Toggle to Executive Review hides Non-VV Blooper badge
		fireEvent.click(screen.getByRole('radio', { name: 'Executive Review' }));
		expect(await screen.findByTestId('crew-executive-review-panel')).toBeTruthy();
		expect(screen.queryByTestId('crew-blooper-non-vv-badge')).toBeNull();
		offlineView.unmount();

		// 2. Mounted modal resets Sanitized Export back to true whenever reopened
		const exportYearbook = vi.mocked(window.maestro.crew.exportYearbook);
		exportYearbook.mockImplementation(async (req) =>
			makeYearbookCard({
				sanitized: req.sanitized,
				renderedContent: req.sanitized ? '# Sanitized Yearbook' : '# Internal Yearbook',
			})
		);

		const mountedView = renderWithLayerStack(
			<CrewYearbookModal theme={mockTheme} isOpen={true} onClose={vi.fn()} workspaceScope="all" />
		);
		const toggle = screen.getByTestId('crew-yearbook-sanitized-checkbox') as HTMLInputElement;
		await waitFor(
			() =>
				expect(exportYearbook).toHaveBeenCalledWith(expect.objectContaining({ sanitized: true })),
			{ interval: 5 }
		);

		fireEvent.click(toggle);
		await waitFor(
			() =>
				expect(exportYearbook).toHaveBeenCalledWith(expect.objectContaining({ sanitized: false })),
			{ interval: 5 }
		);

		exportYearbook.mockClear();
		mountedView.rerender(
			<CrewYearbookModal theme={mockTheme} isOpen={false} onClose={vi.fn()} workspaceScope="all" />
		);
		mountedView.rerender(
			<CrewYearbookModal theme={mockTheme} isOpen={true} onClose={vi.fn()} workspaceScope="all" />
		);

		expect(
			(screen.getByTestId('crew-yearbook-sanitized-checkbox') as HTMLInputElement).checked
		).toBe(true);
		await waitFor(
			() =>
				expect(exportYearbook).toHaveBeenCalledWith(expect.objectContaining({ sanitized: true })),
			{ interval: 5 }
		);
		for (const call of exportYearbook.mock.calls) {
			expect(call[0]?.sanitized).toBe(true);
		}
		mountedView.unmount();
	});

	it('isolates hosted peer task selection from local crewStore and omits Ask Agent to Fix when owning tab is closed', () => {
		const getTaskGraphSpy = vi.mocked(window.maestro.crew.getTaskGraph);
		const peerTask1 = makePassingTask({
			taskId: 'peer-task-1',
			title: 'Peer Task One',
			status: 'running',
		});
		const peerTask2 = makePassingTask({
			taskId: 'peer-task-2',
			title: 'Peer Task Two',
			status: 'running',
		});
		const peerGraph1 = makePassingGraph({
			taskId: 'peer-task-1',
			nodes: [
				{
					...makePassingGraph().nodes[0],
					id: 'peer-node-1',
					displayName: 'NeckBeard Peer',
				},
			],
		});

		useSessionStore.setState({
			activeSessionId: 'local-sess-1',
			sessions: [createMockSession({ id: 'local-sess-1', name: 'Local Session', cwd: '/local' })],
		});
		useCrewStore.setState({
			selectedTaskId: 'local-task-keep',
			selectedNodeId: 'local-node-keep',
			selectedPeerId: 'peer-1',
			federationPeers: [
				{
					peerId: 'peer-1',
					hostLabel: 'Mac Studio',
					connectionState: 'connected',
					stale: false,
					offline: false,
					latencyMs: 10,
					syncedAtMs: 1_750_000_010_000,
					activeTaskCount: 2,
					quarantinedEnclaveCount: 0,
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
					'peer-task-2': { ...peerGraph1, taskId: 'peer-task-2' },
				},
			} as never,
		});

		const hostedView = renderWithLayerStack(
			<CrewStageView
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				onOpenDossier={vi.fn()}
				onParkForTabJump={vi.fn()}
			/>
		);
		expect(screen.queryByTestId('crew-uml-replay-scrubber')).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Peer Task Two' }));
		expect(useCrewStore.getState().selectedTaskId).toBe('local-task-keep');
		expect(getTaskGraphSpy).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId('crew-uml-node-peer-node-1'));
		expect(useCrewStore.getState().selectedNodeId).toBe('local-node-keep');
		expect(screen.queryByRole('button', { name: 'Jump to Tab' })).toBeNull();
		hostedView.unmount();

		// Closed owning tab must not offer Ask Agent to Fix while keeping Copy Fix Prompt available
		const loadAiDraftSpy = vi.spyOn(useComposerInputStore.getState(), 'loadAiDraft');
		try {
			const faultTask = makePassingTask({
				taskId: 'task-fault-closed-tab',
				maestroSessionId: 'local-sess-open',
				maestroTabId: 'tab-closed-99',
				status: 'failed',
				boardAuditGates: {
					disjointOwnership: 'fail',
					verified1to4: 'pass',
					idempotentBoard: 'pass',
				},
				gateLedgerBadge: 'FAULT',
			});
			useSessionStore.setState({
				activeSessionId: 'local-sess-open',
				sessions: [
					createMockSessionWithTab(
						{ id: 'local-sess-open', name: 'Open Session', cwd: '/local-repo' },
						{ id: 'tab-other-1', name: 'Other Tab' }
					),
				],
			});
			useCrewStore.setState({
				selectedPeerId: null,
				federationSnapshot: null,
				tasks: [faultTask],
				selectedTaskId: faultTask.taskId,
				graph: null,
			});

			renderWithLayerStack(
				<CrewStageView
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					onOpenDossier={vi.fn()}
				/>
			);
			fireEvent.click(screen.getByRole('tab', { name: /workflow/i }));
			fireEvent.click(screen.getByTestId('crew-gate-ledger-badge'));
			expect(screen.queryByTestId('crew-fault-stage-fix-btn')).toBeNull();
			expect(screen.getByTestId('crew-fault-copy-fix-btn')).toBeTruthy();
			expect(loadAiDraftSpy).not.toHaveBeenCalled();
		} finally {
			loadAiDraftSpy.mockRestore();
		}
	});
});
