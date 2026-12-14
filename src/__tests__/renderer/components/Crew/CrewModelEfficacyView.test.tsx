/**
 * @vitest-environment jsdom
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import {
	CrewModelEfficacyView,
	computeQuickPickRecommendation,
	resolveEffectiveModelProfile,
} from '../../../../renderer/components/Crew/CrewModelEfficacyView';
import {
	CrewModelOrchestrationView,
	resolveTopologyCohortCell,
} from '../../../../renderer/components/Crew/CrewModelOrchestrationView';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import { computeModelEfficacyReport } from '../../../../main/crew/model-efficacy-engine';
import type {
	CrewModelEfficacyReport,
	CrewModelProfileMutationReceipt,
	CrewModelRunRecord,
} from '../../../../shared/crew/types';

function makeRun(overrides: Partial<CrewModelRunRecord> = {}): CrewModelRunRecord {
	return {
		runId: `run-${Math.random().toString(36).slice(2, 8)}`,
		recordedAt: '2026-12-10T10:00:00.000Z',
		recordedAtMs: Date.parse('2026-12-10T10:00:00.000Z'),
		modelId: 'claude-sonnet-4-6',
		modelFamily: 'claude-sonnet',
		modelVersion: '4.6',
		provider: 'anthropic',
		tier: 'frontier',
		harness: 'claude',
		taskType: 'single-slice-bugfix',
		topology: 'single-freehand',
		promptWeight: 'lean',
		sliceCount: 1,
		success: true,
		firstPass: true,
		score: 96,
		checksPassed: 8,
		checksTotal: 8,
		vvu: 2.5,
		retries: 0,
		rejections: 0,
		wallClockMs: 75_000,
		inputTokens: 20_000,
		outputTokens: 4_000,
		cachedTokens: 10_000,
		costUsd: 0.28,
		notes: 'Clean verified pass receipt',
		pricingKnown: true,
		tokensKnown: true,
		outcome: 'passed',
		timedOut: false,
		failureReason: '',
		taskLabel: 'Fix auth token refresh',
		benchmarkId: 'bench-1',
		personaId: 'neckbeard',
		lane: 'implement',
		modelFallback: false,
		workDomain: 'software-dev',
		workspaceHash: 'ws-alpha-11111111',
		...overrides,
	};
}

function buildPopulatedReport(
	overrides: Partial<Parameters<typeof computeModelEfficacyReport>[0]> = {}
): CrewModelEfficacyReport {
	const runs: CrewModelRunRecord[] = [
		makeRun({
			runId: 'r-s1',
			modelId: 'claude-sonnet-4-6',
			provider: 'anthropic',
			workDomain: 'software-dev',
			topology: 'single-freehand',
			wallClockMs: 68_000,
			costUsd: 0.22,
			notes: 'Fast clean pass on single-freehand',
		}),
		makeRun({
			runId: 'r-s2',
			modelId: 'claude-sonnet-4-6',
			provider: 'anthropic',
			workDomain: 'software-dev',
			topology: 'single-freehand',
			wallClockMs: 72_000,
			costUsd: 0.24,
		}),
		makeRun({
			runId: 'r-s3',
			modelId: 'claude-sonnet-4-6',
			provider: 'anthropic',
			workDomain: 'software-dev',
			topology: 'flashmob-guided',
			firstPass: false,
			retries: 1,
			wallClockMs: 210_000,
			costUsd: 0.95,
		}),
		makeRun({
			runId: 'r-s4',
			modelId: 'claude-sonnet-4-6',
			provider: 'anthropic',
			workDomain: 'security',
			taskType: 'security-audit',
			topology: 'single-freehand',
			wallClockMs: 90_000,
			costUsd: 0.35,
		}),
		makeRun({
			runId: 'r-s5',
			modelId: 'claude-sonnet-4-6',
			provider: 'anthropic',
			workDomain: 'security',
			taskType: 'security-audit',
			topology: 'flashmob-lean',
			wallClockMs: 110_000,
			costUsd: 0.41,
		}),
		makeRun({
			runId: 'r-g1',
			modelId: 'gpt-5-codex',
			modelFamily: 'gpt-5',
			modelVersion: '5.4',
			provider: 'openai',
			harness: 'codex',
			workDomain: 'software-dev',
			wallClockMs: 42_000,
			costUsd: 0.18,
			vvu: 3.0,
		}),
		makeRun({
			runId: 'r-g2',
			modelId: 'gpt-5-codex',
			modelFamily: 'gpt-5',
			modelVersion: '5.4',
			provider: 'openai',
			harness: 'codex',
			workDomain: 'software-dev',
			wallClockMs: 45_000,
			costUsd: 0.19,
			vvu: 3.0,
		}),
		makeRun({
			runId: 'r-g3',
			modelId: 'gpt-5-codex',
			modelFamily: 'gpt-5',
			modelVersion: '5.4',
			provider: 'openai',
			harness: 'codex',
			workDomain: 'software-dev',
			wallClockMs: 48_000,
			costUsd: 0.2,
			vvu: 3.0,
		}),
		makeRun({
			runId: 'r-g5',
			modelId: 'gpt-5-codex',
			modelFamily: 'gpt-5',
			modelVersion: '5.4',
			provider: 'openai',
			harness: 'codex',
			workDomain: 'marketing',
			taskType: 'custom',
			success: false,
			firstPass: false,
			outcome: 'failed',
			score: 52,
			vvu: 0,
			wallClockMs: 85_000,
			costUsd: 0.22,
			notes: 'Robotic phrasing rejected',
		}),
		makeRun({
			runId: 'r-gem1',
			modelId: 'gemini-4-antigravity',
			modelFamily: 'gemini-4',
			modelVersion: '4',
			provider: 'google',
			harness: 'antigravity',
			workDomain: 'ui-ux',
			taskType: 'ux-polish',
			wallClockMs: 62_000,
			costUsd: 0.1,
			vvu: 3.2,
		}),
		makeRun({
			runId: 'r-gem2',
			modelId: 'gemini-4-antigravity',
			modelFamily: 'gemini-4',
			modelVersion: '4',
			provider: 'google',
			harness: 'antigravity',
			workDomain: 'ui-ux',
			taskType: 'ux-polish',
			wallClockMs: 65_000,
			costUsd: 0.11,
			vvu: 3.2,
		}),
		makeRun({
			runId: 'r-gem3',
			modelId: 'gemini-4-antigravity',
			modelFamily: 'gemini-4',
			modelVersion: '4',
			provider: 'google',
			harness: 'antigravity',
			workDomain: 'ui-ux',
			taskType: 'ux-polish',
			wallClockMs: 60_000,
			costUsd: 0.1,
			vvu: 3.2,
		}),
		makeRun({
			runId: 'r-x1',
			modelId: 'grok-4',
			modelFamily: 'grok-4',
			modelVersion: '4',
			provider: 'xai',
			harness: 'grok',
			workDomain: 'security',
			taskType: 'security-audit',
			success: false,
			firstPass: false,
			outcome: 'timeout',
			timedOut: true,
			score: 90,
			vvu: 0,
			wallClockMs: 600_000,
			costUsd: 0,
			pricingKnown: false,
			notes: 'TIMEOUT during deep audit',
		}),
	];

	return computeModelEfficacyReport({
		runs,
		userProfiles: {
			'claude-sonnet-4-6': {
				promptWeight: 'guided',
				preferSingleBelowSlices: 3,
				boardCeremony: 'full',
			},
		},
		horizon: 'all',
		lens: 'domain',
		groupVersions: true,
		workspaceScope: 'all',
		dataSource: 'sqlite',
		nowMs: Date.parse('2026-12-10T12:00:00.000Z'),
		...overrides,
	});
}

describe('CrewModelEfficacyView (Interactions, Escape, Optimistic Concurrency & Federation)', () => {
	const loadModelEfficacyMock = vi.fn().mockResolvedValue(null);
	const updateModelProfileMock = vi.fn();
	const resetModelProfileMock = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		useNotificationStore.setState({ toasts: [] });
		useCrewStore.setState({
			modelEfficacy: null,
			modelEfficacyFilterKey: null,
			modelEfficacyLoading: false,
			modelEfficacyError: null,
			modelEfficacyLens: 'domain',
			modelEfficacyHorizon: 'all',
			modelEfficacyGroupVersions: true,
			modelEfficacySubView: 'profiles',
			modelEfficacyBucketFilter: 'all',
			modelEfficacyDrawer: null,
			modelProfileSaving: false,
			workspaceScope: 'current',
			workspaceHash: undefined,
			selectedPeerId: null,
			federationPeers: [],
			loadModelEfficacy: loadModelEfficacyMock,
			updateModelProfile: updateModelProfileMock,
			resetModelProfile: resetModelProfileMock,
		});
	});

	it('drives Quick Pick filters/goals, opens Evidence & Tuning drawers, closes on Escape, and handles Matrix/Orchestration keyboard activation', () => {
		const report = buildPopulatedReport();
		useCrewStore.setState({ modelEfficacy: report });
		const { unmount } = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// Expand Quick Pick -> Security picks claude-sonnet-4-6 (never 0/1 timeout grok-4)
		fireEvent.click(screen.getByTestId('crew-models-quickpick-toggle'));
		fireEvent.click(screen.getByTestId('crew-models-bucket-chip-security'));
		expect(screen.getByTestId('crew-models-quickpick-verdict').textContent).toContain(
			'claude-sonnet-4-6'
		);

		// Software Dev + Fastest picks gpt-5-codex; Value picks gemini-4-antigravity
		fireEvent.click(screen.getByTestId('crew-models-bucket-chip-software-dev'));
		fireEvent.click(screen.getByTestId('crew-models-goal-speed'));
		expect(screen.getByTestId('crew-models-quickpick-verdict').textContent).toContain(
			'gpt-5-codex'
		);
		expect(computeQuickPickRecommendation(report, 'all', 'value')?.winner.key).toBe(
			'gemini-4-antigravity'
		);

		// Inspect Runs opens Evidence Drawer -> Escape closes it
		fireEvent.click(screen.getByTestId('crew-models-quickpick-inspect-btn'));
		expect(screen.getByTestId('crew-models-evidence-drawer')).toBeTruthy();
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(screen.queryByTestId('crew-models-evidence-drawer')).toBeNull();

		// Matrix Table sort (SimpleDataTable + toggleSimpleTableSort) + Enter keyboard activation opens Evidence Drawer
		act(() => {
			useCrewStore.setState({ modelEfficacySubView: 'matrix', modelEfficacyBucketFilter: 'all' });
		});
		fireEvent.click(screen.getByTestId('crew-models-matrix-mode-table'));
		const matrixTableWrap = screen.getByTestId('crew-models-matrix-table-wrap');
		const runsHeader = within(matrixTableWrap).getByRole('columnheader', { name: 'Runs' });
		fireEvent.click(runsHeader);
		const ascFirstRow = matrixTableWrap.querySelector('tbody tr td:nth-child(4)')?.textContent;
		fireEvent.click(runsHeader);
		const descFirstRow = matrixTableWrap.querySelector('tbody tr td:nth-child(4)')?.textContent;
		expect(Number(ascFirstRow)).toBeLessThan(Number(descFirstRow));

		fireEvent.keyDown(screen.getByTestId('crew-models-matrix-tablerow-gpt-5-codex-marketing'), {
			key: 'Enter',
		});
		expect(screen.getByTestId('crew-models-evidence-drawer').textContent).toContain(
			'Robotic phrasing rejected'
		);
		unmount();

		// Orchestration shootout marker click + Enter keyboard activation passes cohort bucketId
		const onSelectCell = vi.fn();
		render(
			<CrewModelOrchestrationView
				report={report}
				theme={mockTheme}
				colorBlindMode={false}
				onSelectCell={onSelectCell}
				onOpenTuning={vi.fn()}
			/>
		);
		fireEvent.click(screen.getByTestId('crew-models-dumbbell-pt-claude-sonnet-4-6-single'));
		expect(onSelectCell).toHaveBeenLastCalledWith('claude-sonnet-4-6', 'single-freehand');
		fireEvent.keyDown(screen.getByTestId('crew-models-dumbbell-pt-claude-sonnet-4-6-fm-lean'), {
			key: 'Enter',
		});
		expect(onSelectCell).toHaveBeenLastCalledWith('claude-sonnet-4-6', 'flashmob-lean');
		expect(resolveTopologyCohortCell(report, 'claude-sonnet-4-6', 'flashmob-lean')?.label).toBe(
			'FlashMob-Lean'
		);
	});

	it('supports Profile Diff Copy Patch, Apply Patch, Undo replace:true restore, Escape close, and read-only guard', async () => {
		const copySpy = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, 'clipboard', {
			value: { writeText: copySpy },
			configurable: true,
		});

		const report = buildPopulatedReport();
		const rec = report.recommendations[0];
		const applyReceipt: CrewModelProfileMutationReceipt = {
			ok: true,
			action: 'update',
			modelKey: rec.modelId,
			profile: { ...rec.patch, updatedAt: '2026-12-10T12:05:00.000Z' },
			previousProfile: {
				promptWeight: 'guided',
				preferSingleBelowSlices: 3,
				boardCeremony: 'full',
			},
			updatedAt: '2026-12-10T12:05:00.000Z',
		};
		const undoReceipt: CrewModelProfileMutationReceipt = {
			ok: true,
			action: 'update',
			modelKey: rec.modelId,
			profile: applyReceipt.previousProfile,
			previousProfile: applyReceipt.profile,
			updatedAt: '2026-12-10T12:06:00.000Z',
		};
		updateModelProfileMock.mockResolvedValueOnce(applyReceipt).mockResolvedValueOnce(undoReceipt);

		useCrewStore.setState({ modelEfficacy: report });
		const { rerender } = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		fireEvent.click(screen.getByTestId('crew-models-tuning-btn'));
		fireEvent.click(screen.getByTestId(`crew-models-copy-patch-${rec.id}`));
		await waitFor(() => expect(copySpy).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(copySpy.mock.calls[0][0]).toContain(rec.modelId);

		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		await waitFor(
			() =>
				expect(updateModelProfileMock).toHaveBeenCalledWith({
					modelKey: rec.modelId,
					patch: rec.patch,
					expectedUpdatedAt: null,
				}),
			{ interval: 5 }
		);
		expect(screen.getByTestId('crew-models-undo-banner')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-models-undo-patch-btn'));
		await waitFor(() => expect(updateModelProfileMock).toHaveBeenCalledTimes(2), { interval: 5 });
		expect(updateModelProfileMock.mock.calls[1][0]).toEqual({
			modelKey: rec.modelId,
			patch: { promptWeight: 'guided', preferSingleBelowSlices: 3, boardCeremony: 'full' },
			replace: true,
			expectedUpdatedAt: '2026-12-10T12:05:00.000Z',
		});

		// Read-only mirror disables Apply Patch
		rerender(
			<CrewModelEfficacyView
				theme={mockTheme}
				colorBlindMode={false}
				readOnly
				readOnlyReason="Hosted on studio-mac (read-only mirror)."
			/>
		);
		expect(
			(screen.getByTestId(`crew-models-apply-patch-${rec.id}`) as HTMLButtonElement).disabled
		).toBe(true);

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(screen.queryByTestId('crew-models-tuning-drawer')).toBeNull();
	});

	it('clears stale report/drawer/undo on workspace switch and suppresses Undo banner if workspace changes mid-Apply', async () => {
		const reportA = buildPopulatedReport({
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha-11111111',
		});
		const rec = reportA.recommendations[0];
		let resolveApply!: (receipt: CrewModelProfileMutationReceipt) => void;
		updateModelProfileMock.mockReturnValueOnce(
			new Promise<CrewModelProfileMutationReceipt>((resolve) => {
				resolveApply = resolve;
			})
		);

		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha-11111111',
			modelEfficacy: reportA,
			modelEfficacyDrawer: { kind: 'tuning' },
		});
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		act(() => {
			useCrewStore.setState({
				workspaceHash: 'ws-beta-22222222',
				modelEfficacyLoading: true,
			});
		});

		await waitFor(() => expect(screen.getByTestId('crew-models-state-loading')).toBeTruthy(), {
			interval: 5,
		});
		expect(useCrewStore.getState().modelEfficacy).toBeNull();
		expect(useCrewStore.getState().modelEfficacyDrawer).toBeNull();

		await act(async () => {
			resolveApply({
				ok: true,
				action: 'update',
				modelKey: rec.modelId,
				profile: { promptWeight: 'lean', updatedAt: '2026-12-10T12:20:00.000Z' },
				previousProfile: null,
				updatedAt: '2026-12-10T12:20:00.000Z',
			});
		});
		await waitFor(
			() =>
				expect(
					useNotificationStore.getState().toasts.some((t) => t.title === 'Harness Profile Updated')
				).toBe(true),
			{ interval: 5 }
		);

		// Re-opening drawer in workspace B must NOT show stale workspace A Undo banner
		act(() => {
			useCrewStore.setState({
				modelEfficacy: buildPopulatedReport({ workspaceHash: 'ws-beta-22222222' }),
				modelEfficacyLoading: false,
				modelEfficacyDrawer: { kind: 'tuning' },
			});
		});
		expect(screen.queryByTestId('crew-models-undo-banner')).toBeNull();
	});

	it('enforces optimistic concurrency on Undo update and deletion conflicts without claiming Profile Restored', async () => {
		const report = buildPopulatedReport({ userProfiles: {} });
		const rec = report.recommendations[0];

		// 1. Conflict returned by host resetModelProfile (expectedUpdatedAt mismatch)
		updateModelProfileMock.mockResolvedValueOnce({
			ok: true,
			action: 'update',
			modelKey: rec.modelId,
			profile: { promptWeight: 'lean', updatedAt: '2026-12-10T12:30:00.000Z' },
			previousProfile: null,
			updatedAt: '2026-12-10T12:30:00.000Z',
		});
		resetModelProfileMock.mockResolvedValueOnce({
			ok: false,
			action: 'reset',
			modelKey: rec.modelId,
			profile: { promptWeight: 'lean', effort: 'high', updatedAt: '2026-12-10T12:31:00.000Z' },
			previousProfile: {
				promptWeight: 'lean',
				effort: 'high',
				updatedAt: '2026-12-10T12:31:00.000Z',
			},
			removed: false,
			updatedAt: '2026-12-10T12:31:00.000Z',
			error: 'Profile was modified by another edit',
		});

		useCrewStore.setState({
			modelEfficacy: report,
			modelEfficacyDrawer: { kind: 'tuning' },
		});
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		await waitFor(() => expect(screen.getByTestId('crew-models-undo-banner')).toBeTruthy(), {
			interval: 5,
		});

		fireEvent.click(screen.getByTestId('crew-models-undo-patch-btn'));
		await waitFor(
			() =>
				expect(resetModelProfileMock).toHaveBeenCalledWith({
					modelKey: rec.modelId,
					expectedUpdatedAt: '2026-12-10T12:30:00.000Z',
				}),
			{ interval: 5 }
		);
		await waitFor(
			() =>
				expect(
					useNotificationStore
						.getState()
						.toasts.some(
							(t) =>
								t.type === 'error' &&
								t.title === 'Undo Failed' &&
								/modified by another edit/i.test(t.message)
						)
				).toBe(true),
			{ interval: 5 }
		);
		expect(useNotificationStore.getState().toasts.some((t) => t.title === 'Profile Restored')).toBe(
			false
		);

		// 2. Renderer-detected external edit rejects Undo before calling resetModelProfile
		resetModelProfileMock.mockClear();
		updateModelProfileMock.mockResolvedValueOnce({
			ok: true,
			action: 'update',
			modelKey: rec.modelId,
			profile: { promptWeight: 'lean', updatedAt: '2026-12-10T12:40:00.000Z' },
			previousProfile: null,
			updatedAt: '2026-12-10T12:40:00.000Z',
		});
		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		await waitFor(() => expect(screen.getByTestId('crew-models-undo-banner')).toBeTruthy(), {
			interval: 5,
		});

		act(() => {
			useCrewStore.setState({
				modelEfficacy: buildPopulatedReport({
					userProfiles: {
						[rec.modelId]: {
							promptWeight: 'lean',
							effort: 'high',
							updatedAt: '2026-12-10T12:45:00.000Z',
						},
					},
				}),
			});
		});
		fireEvent.click(screen.getByTestId('crew-models-undo-patch-btn'));
		expect(resetModelProfileMock).not.toHaveBeenCalled();
		expect(screen.queryByTestId('crew-models-undo-banner')).toBeNull();
	});

	it('hides mismatched-filter reports on load/error, resolves inherited global default profiles, and isolates hosted Federation peers', async () => {
		// 1. Inherited global default profile resolution & strict promptWeight update
		const strictDefaultReport = buildPopulatedReport({
			horizon: 'all',
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha-11111111',
			userProfiles: {
				default: {
					promptWeight: 'strict',
					preferSingleBelowSlices: 1,
					boardCeremony: 'full',
					updatedAt: '2026-12-12T10:00:00.000Z',
				},
			},
		});
		const resolved = resolveEffectiveModelProfile(
			strictDefaultReport.userProfiles,
			'claude-sonnet-4-6',
			'claude-sonnet'
		);
		expect(resolved.hasInheritedDefault).toBe(true);
		expect(resolved.effectiveProfile.updatedAt).toBeUndefined();

		useCrewStore.setState({
			modelEfficacy: strictDefaultReport,
			modelEfficacyFilterKey: 'all::domain::grouped::current::ws-alpha-11111111',
			modelEfficacyHorizon: 'all',
			modelEfficacyLens: 'domain',
			modelEfficacyGroupVersions: true,
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha-11111111',
			modelEfficacyLoading: false,
		});
		const { rerender } = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		updateModelProfileMock.mockResolvedValueOnce({
			ok: true,
			action: 'update',
			modelKey: 'default',
			profile: {
				promptWeight: 'strict',
				preferSingleBelowSlices: 1,
				boardCeremony: 'full',
				updatedAt: '2026-12-12T10:05:00.000Z',
			},
			previousProfile: strictDefaultReport.userProfiles.default,
			updatedAt: '2026-12-12T10:05:00.000Z',
		});

		fireEvent.click(screen.getByTestId('crew-models-tuning-btn'));
		const tuningDrawer = screen.getByTestId('crew-models-tuning-drawer');
		fireEvent.change(within(tuningDrawer).getByTestId('crew-models-prompt-weight-target'), {
			target: { value: 'default' },
		});
		fireEvent.change(within(tuningDrawer).getByTestId('crew-models-prompt-weight-select'), {
			target: { value: 'strict' },
		});
		fireEvent.click(within(tuningDrawer).getByTestId('crew-models-prompt-weight-apply-btn'));
		await waitFor(
			() =>
				expect(updateModelProfileMock).toHaveBeenCalledWith({
					modelKey: 'default',
					patch: { promptWeight: 'strict', preferSingleBelowSlices: 1, boardCeremony: 'full' },
					expectedUpdatedAt: '2026-12-12T10:00:00.000Z',
				}),
			{ interval: 5 }
		);

		// 2. Switching horizon hides mismatched report while loading and shows error on failure
		act(() => {
			useCrewStore.setState({ modelEfficacyHorizon: '1w', modelEfficacyLoading: true });
		});
		rerender(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);
		expect(screen.getByTestId('crew-model-efficacy-view').getAttribute('data-ui-state')).toBe(
			'loading'
		);
		expect((screen.getByTestId('crew-models-tuning-btn') as HTMLButtonElement).disabled).toBe(true);

		act(() => {
			useCrewStore.setState({ modelEfficacyLoading: false, modelEfficacyError: '1W query failed' });
		});
		rerender(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);
		expect(screen.getByTestId('crew-model-efficacy-view').getAttribute('data-ui-state')).toBe(
			'error'
		);

		// 3. Hosted Federation peer hides local telemetry and allows switching back to Local Host
		const selectFederationPeerMock = vi.fn().mockResolvedValue(null);
		act(() => {
			useCrewStore.setState({
				modelEfficacyError: null,
				selectedPeerId: 'peer-studio-mac',
				federationPeers: [
					{
						peerId: 'peer-studio-mac',
						hostLabel: 'studio-mac',
						connectionState: 'connected',
						stale: false,
						offline: false,
						latencyMs: 12,
						syncedAtMs: 1_750_000_000_000,
						activeTaskCount: 1,
						quarantinedEnclaveCount: 0,
					},
				],
				selectFederationPeer: selectFederationPeerMock,
			});
		});
		rerender(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);
		expect(screen.getByTestId('crew-model-efficacy-view').getAttribute('data-ui-state')).toBe(
			'hosted-unavailable'
		);
		fireEvent.click(screen.getByTestId('crew-models-switch-local-btn'));
		expect(selectFederationPeerMock).toHaveBeenCalledWith(null);
	});
});
