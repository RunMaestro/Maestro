/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import {
	CrewModelEfficacyView,
	computeQuickPickRecommendation,
	formatPromptWeightLabel,
	getPromptWeightDescription,
	resolveEffectiveModelProfile,
} from '../../../../renderer/components/Crew/CrewModelEfficacyView';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import { computeModelEfficacyReport } from '../../../../main/crew/model-efficacy-engine';
import { THEMES } from '../../../../shared/themes';
import { AA_CONTRAST, contrastRatio, transparentize } from '../../../../shared/colorContrast';
import {
	getCrewPersonaTokens,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
} from '../../../../renderer/components/Crew/crewTheme';
import type {
	CrewModelEfficacyReport,
	CrewModelProfileMutationReceipt,
	CrewModelRunRecord,
	CrewWaveTelemetryEvent,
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
		// Anthropic claude-sonnet-4-6: strong on software-dev & security, also slower flashmob-guided comparison
		makeRun({
			runId: 'r-s1',
			modelId: 'claude-sonnet-4-6',
			provider: 'anthropic',
			workDomain: 'software-dev',
			taskType: 'single-slice-bugfix',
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
			taskType: 'single-slice-bugfix',
			topology: 'single-freehand',
			wallClockMs: 72_000,
			costUsd: 0.24,
			notes: 'Second clean pass',
		}),
		makeRun({
			runId: 'r-s3',
			modelId: 'claude-sonnet-4-6',
			provider: 'anthropic',
			workDomain: 'software-dev',
			taskType: 'single-slice-bugfix',
			topology: 'flashmob-guided',
			firstPass: false,
			retries: 1,
			wallClockMs: 210_000,
			costUsd: 0.95,
			notes: 'Retried once on flashmob-guided',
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
			notes: 'Caught CSRF edge case',
		}),
		makeRun({
			runId: 'r-s5',
			modelId: 'claude-sonnet-4-6',
			provider: 'anthropic',
			workDomain: 'security',
			taskType: 'security-audit',
			topology: 'single-freehand',
			wallClockMs: 95_000,
			costUsd: 0.32,
			notes: 'Clean red-team pass',
		}),
		makeRun({
			runId: 'r-s6',
			modelId: 'claude-sonnet-4-6',
			provider: 'anthropic',
			workDomain: 'security',
			taskType: 'security-audit',
			topology: 'flashmob-lean',
			wallClockMs: 110_000,
			costUsd: 0.41,
			notes: 'Passed security gate',
		}),
		// OpenAI gpt-5-codex: super fast on software-dev & ops-docs, weak on marketing
		makeRun({
			runId: 'r-g1',
			modelId: 'gpt-5-codex',
			modelFamily: 'gpt-5',
			modelVersion: '5.4',
			provider: 'openai',
			harness: 'codex',
			workDomain: 'software-dev',
			taskType: 'single-slice-bugfix',
			wallClockMs: 42_000,
			costUsd: 0.18,
			vvu: 3.0,
			notes: 'Blazing fast bugfix',
		}),
		makeRun({
			runId: 'r-g2',
			modelId: 'gpt-5-codex',
			modelFamily: 'gpt-5',
			modelVersion: '5.4',
			provider: 'openai',
			harness: 'codex',
			workDomain: 'software-dev',
			taskType: 'single-slice-bugfix',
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
			taskType: 'single-slice-bugfix',
			wallClockMs: 48_000,
			costUsd: 0.2,
			vvu: 3.0,
		}),
		makeRun({
			runId: 'r-g4',
			modelId: 'gpt-5-codex',
			modelFamily: 'gpt-5',
			modelVersion: '5.4',
			provider: 'openai',
			harness: 'codex',
			workDomain: 'ops-docs',
			taskType: 'single-slice-feature',
			wallClockMs: 50_000,
			costUsd: 0.15,
			vvu: 2.5,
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
		// Google gemini-4-antigravity: strong value & UI/UX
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
		// xAI grok-4: zero-pass timeout cell in security (must never win Quick Pick!)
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
		// Local model: unpriced $0 pass on ops-docs
		makeRun({
			runId: 'r-loc1',
			modelId: 'qwen3-coder-32b',
			modelFamily: 'local',
			modelVersion: '32b',
			provider: 'local',
			harness: 'ollama',
			workDomain: 'ops-docs',
			taskType: 'custom',
			wallClockMs: 112_000,
			costUsd: 0,
			pricingKnown: false,
			vvu: 1.4,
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

function buildSparseReport(): CrewModelEfficacyReport {
	const runs: CrewModelRunRecord[] = [
		makeRun({
			runId: 'sp-1',
			workDomain: 'unclassified',
			taskType: 'custom',
			personaId: '',
			lane: '',
		}),
		makeRun({
			runId: 'sp-2',
			workDomain: 'unclassified',
			taskType: 'custom',
			personaId: '',
			lane: '',
		}),
		makeRun({
			runId: 'sp-3',
			workDomain: 'software-dev',
			taskType: 'single-slice-bugfix',
		}),
	];
	return computeModelEfficacyReport({
		runs,
		horizon: 'all',
		lens: 'domain',
		groupVersions: true,
		workspaceScope: 'current',
		workspaceHash: 'ws-alpha-11111111',
		dataSource: 'sqlite',
		nowMs: Date.parse('2026-12-10T12:00:00.000Z'),
	});
}

describe('CrewModelEfficacyView', () => {
	const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
	const loadModelEfficacyMock = vi.fn().mockResolvedValue(null);
	const updateModelProfileMock = vi.fn();
	const resetModelProfileMock = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		useNotificationStore.setState({ toasts: [] });
		useCrewStore.setState({
			modelEfficacy: null,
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
			selectedPeerId: null,
			federationPeers: [],
			loadModelEfficacy: loadModelEfficacyMock,
			updateModelProfile: updateModelProfileMock,
			resetModelProfile: resetModelProfileMock,
		});
	});

	afterEach(() => {
		(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
	});

	it('renders loading state with geometry-matched SkeletonBox grid', () => {
		useCrewStore.setState({ modelEfficacyLoading: true, modelEfficacy: null });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		expect(screen.getByTestId('crew-models-state-loading')).toBeTruthy();
		expect(screen.getAllByTestId('skeleton-box').length).toBeGreaterThanOrEqual(7);
	});

	it('renders error recovery state with Retry and Inspect Active Profiles actions', () => {
		useCrewStore.setState({
			modelEfficacyLoading: false,
			modelEfficacyError: 'SQLITE_BUSY: database is locked',
			modelEfficacy: null,
		});
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		const errCard = screen.getByTestId('crew-models-state-error');
		expect(errCard.textContent).toContain('SQLITE_BUSY: database is locked');

		fireEvent.click(screen.getByTestId('crew-models-retry-btn'));
		expect(loadModelEfficacyMock).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByTestId('crew-models-error-inspect-profiles-btn'));
		expect(screen.getByTestId('crew-models-tuning-drawer')).toBeTruthy();
	});

	it('renders empty state with zero-run guidance and Inspect model-profiles.json action', () => {
		const emptyReport = computeModelEfficacyReport({
			runs: [],
			workspaceScope: 'current',
			dataSource: 'empty',
		});
		useCrewStore.setState({ modelEfficacy: emptyReport });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		const emptyCard = screen.getByTestId('crew-models-state-empty');
		expect(emptyCard.textContent).toContain(
			'Run a Crew FlashMob wave or benchmark to record model efficacy'
		);
		expect(screen.queryByTestId('crew-models-enclave-notice')).toBeNull();

		fireEvent.click(screen.getByTestId('crew-models-empty-inspect-profiles-btn'));
		expect(screen.getByTestId('crew-models-tuning-drawer')).toBeTruthy();
	});

	it('renders partial sparse-coverage banner when untagged >= 25% or < 3 domains populated', () => {
		useCrewStore.setState({ modelEfficacy: buildSparseReport() });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		const partialBanner = screen.getByTestId('crew-models-state-partial');
		expect(partialBanner.textContent).toContain('Sparse coverage');
		expect(screen.getByTestId('crew-models-quickpick')).toBeTruthy();
	});

	it('renders populated state, verbatim Enclave Notice on All Workspaces, toolbar controls, and provider shapes', () => {
		const report = buildPopulatedReport({ workspaceScope: 'all' });
		useCrewStore.setState({
			modelEfficacy: report,
			workspaceScope: 'all',
		});
		const { container } = render(
			<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />
		);

		expect(screen.getByTestId('crew-models-state-populated')).toBeTruthy();
		expect(screen.getByTestId('crew-models-footer-legend')).toBeTruthy();
		expect(screen.getByTestId('crew-models-enclave-notice').textContent).toBe(
			'All Workspaces (commercial compartment only; regulated enclaves excluded)'
		);

		// All 5 provider SVG shapes present in legend/cards
		for (const shape of ['circle', 'diamond', 'square', 'triangle', 'hex']) {
			expect(container.querySelector(`[data-provider-shape="${shape}"]`)).toBeTruthy();
		}

		// Sub-view switching
		fireEvent.click(screen.getByTestId('crew-models-subview-matrix'));
		expect(useCrewStore.getState().modelEfficacySubView).toBe('matrix');
		expect(screen.getByTestId('crew-models-subview-panel-matrix')).toBeTruthy();

		// Lens switch (Work Domain -> Task Shape) resets bucket filter and reloads
		act(() => {
			useCrewStore.setState({ modelEfficacyBucketFilter: 'security' });
		});
		fireEvent.click(screen.getByTestId('crew-models-lens-taskShape'));
		expect(useCrewStore.getState().modelEfficacyLens).toBe('taskShape');
		expect(useCrewStore.getState().modelEfficacyBucketFilter).toBe('all');
		expect(loadModelEfficacyMock).toHaveBeenCalledWith({ lens: 'taskShape' });

		// Horizon switch
		fireEvent.click(screen.getByTestId('crew-models-horizon-1m'));
		expect(useCrewStore.getState().modelEfficacyHorizon).toBe('1m');
		expect(loadModelEfficacyMock).toHaveBeenCalledWith({ horizon: '1m' });

		// Versions Grouped/Split toggle
		const verBtn = screen.getByTestId('crew-models-versions-toggle');
		expect(verBtn.textContent).toContain('Versions: Grouped');
		fireEvent.click(verBtn);
		expect(useCrewStore.getState().modelEfficacyGroupVersions).toBe(false);
		expect(loadModelEfficacyMock).toHaveBeenCalledWith({ groupVersions: false });
	});

	it('drives collapsible Quick Pick recommender across work filters & goals and opens Evidence / Profile Diff drawers', () => {
		const report = buildPopulatedReport();
		useCrewStore.setState({ modelEfficacy: report });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// Collapsed by default with Top Pick pill
		const collapsedPill = screen.getByTestId('crew-models-quickpick-pill');
		expect(collapsedPill.textContent).toContain('Top Pick:');
		expect(screen.queryByTestId('crew-models-quickpick-verdict')).toBeNull();

		// Expand Quick Pick
		fireEvent.click(screen.getByTestId('crew-models-quickpick-toggle'));
		const verdict = screen.getByTestId('crew-models-quickpick-verdict');
		expect(verdict.textContent).toContain('Recommended Worker');
		expect(verdict.textContent).toContain('Cross-Family Verifier');
		expect(verdict.textContent).toContain('Suggested Topology');

		// Filter to Security: claude-sonnet-4-6 wins (grok-4 has 0/1 timeout and must never win)
		fireEvent.click(screen.getByTestId('crew-models-bucket-chip-security'));
		expect(screen.getByTestId('crew-models-quickpick-verdict').textContent).toContain(
			'claude-sonnet-4-6'
		);

		// Filter to Software Dev + Fastest goal: gpt-5-codex (45s) beats claude-sonnet-4-6 (72s)
		fireEvent.click(screen.getByTestId('crew-models-bucket-chip-software-dev'));
		fireEvent.click(screen.getByTestId('crew-models-goal-speed'));
		expect(screen.getByTestId('crew-models-quickpick-verdict').textContent).toContain(
			'gpt-5-codex'
		);

		// Pure recommender check for Value goal on All Work -> gemini-4-antigravity (high VVU/$)
		const valuePick = computeQuickPickRecommendation(report, 'all', 'value');
		expect(valuePick?.winner.key).toBe('gemini-4-antigravity');

		// Inspect Runs opens Cell Evidence Drawer
		fireEvent.click(screen.getByTestId('crew-models-quickpick-inspect-btn'));
		expect(screen.getByTestId('crew-models-evidence-drawer')).toBeTruthy();

		// Diff Profile opens Harness Profile Diff Drawer
		fireEvent.click(screen.getByTestId('crew-models-quickpick-diff-btn'));
		expect(screen.getByTestId('crew-models-tuning-drawer')).toBeTruthy();
	});

	it('renders Cell Evidence Drawer with 3-way outcome bar, CI, Retry Tax, Cost/Pass, Receipts and closes on Esc', () => {
		const report = buildPopulatedReport();
		useCrewStore.setState({ modelEfficacy: report });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// Focus claude-sonnet-4-6 capability card and open All Runs Evidence Drawer
		fireEvent.click(screen.getByTestId('crew-models-capability-card-claude-sonnet-4-6'));
		fireEvent.click(screen.getByTestId('crew-models-diverging-all-runs-btn'));

		const drawer = screen.getByTestId('crew-models-evidence-drawer');
		expect(drawer.getAttribute('role')).toBe('complementary');
		expect(within(drawer).getByTestId('crew-models-outcome-bar').textContent).toContain(
			'1st-Pass: 5'
		);
		expect(within(drawer).getByTestId('crew-models-outcome-bar').textContent).toContain(
			'Retried Pass: 1'
		);
		expect(within(drawer).getByTestId('crew-models-outcome-bar').textContent).toContain(
			'Fail / TO: 0'
		);
		expect(within(drawer).getByTestId('crew-models-retry-tax').textContent).toContain('+');
		expect(within(drawer).getByTestId('crew-models-cost-per-pass').textContent).toContain(
			'6/6 priced'
		);
		expect(within(drawer).getByTestId('crew-models-receipts-list').textContent).toContain(
			'Fast clean pass on single-freehand'
		);

		// Press Escape to close drawer
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(screen.queryByTestId('crew-models-evidence-drawer')).toBeNull();
	});

	it('supports Harness Profile Diff Drawer Copy Patch, Apply Patch, Undo restore, Esc close, and Federation read-only guard', async () => {
		const copySpy = vi.fn().mockResolvedValue(undefined);
		(window as unknown as { maestro?: unknown }).maestro = {
			shell: { copyTextToClipboard: copySpy },
		};

		const report = buildPopulatedReport();
		expect(report.recommendations.length).toBeGreaterThan(0);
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

		// Open Tuning Drawer via persistent Tuning (N) pill button
		const tuningBtn = screen.getByTestId('crew-models-tuning-btn');
		expect(tuningBtn.textContent).toContain(
			`Tuning (${report.recommendations.filter((r) => r.hasDiff).length})`
		);
		fireEvent.click(tuningBtn);

		const drawer = screen.getByTestId('crew-models-tuning-drawer');
		expect(drawer.getAttribute('role')).toBe('complementary');

		// Line-by-line JSON diff renders - and + lines
		const diffBox = screen.getByTestId(`crew-models-diff-${rec.id}`);
		expect(diffBox.textContent).toContain('- "promptWeight": "guided"');
		expect(diffBox.textContent).toContain('+ "promptWeight": "lean"');

		// Copy Patch writes JSON to clipboard and fires toast
		fireEvent.click(screen.getByTestId(`crew-models-copy-patch-${rec.id}`));
		await waitFor(() => {
			expect(copySpy).toHaveBeenCalledTimes(1);
		});
		expect(copySpy.mock.calls[0][0]).toContain(rec.modelId);
		expect(
			useNotificationStore.getState().toasts.some((t) => t.title === 'Profile Patch Copied')
		).toBe(true);

		// Apply Patch calls updateModelProfile with expectedUpdatedAt revision guard and enables Undo restore
		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		await waitFor(() => {
			expect(updateModelProfileMock).toHaveBeenCalledWith({
				modelKey: rec.modelId,
				patch: rec.patch,
				expectedUpdatedAt: null,
			});
		});
		expect(screen.getByTestId('crew-models-undo-banner')).toBeTruthy();

		// Undo restores previousProfile using true replacement + optimistic concurrency guard
		fireEvent.click(screen.getByTestId('crew-models-undo-patch-btn'));
		await waitFor(() => {
			expect(updateModelProfileMock).toHaveBeenCalledTimes(2);
		});
		expect(updateModelProfileMock.mock.calls[1][0]).toEqual({
			modelKey: rec.modelId,
			patch: {
				promptWeight: 'guided',
				preferSingleBelowSlices: 3,
				boardCeremony: 'full',
			},
			replace: true,
			expectedUpdatedAt: '2026-12-10T12:05:00.000Z',
		});

		// Federation read-only mirror disables Apply Patch with clear reason
		rerender(
			<CrewModelEfficacyView
				theme={mockTheme}
				colorBlindMode={false}
				readOnly
				readOnlyReason="Hosted on studio-mac (read-only mirror)."
			/>
		);
		expect(screen.getByTestId('crew-models-tuning-readonly-notice').textContent).toContain(
			'Hosted on studio-mac (read-only mirror).'
		);
		expect(
			(screen.getByTestId(`crew-models-apply-patch-${rec.id}`) as HTMLButtonElement).disabled
		).toBe(true);

		// Esc closes Tuning Drawer
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(screen.queryByTestId('crew-models-tuning-drawer')).toBeNull();
	});

	it('renders Multi-Model Capability Radar with active Work Domain axes, max 3 overlays, metric switcher, and clickable vertices', () => {
		const report = buildPopulatedReport();
		useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: 'profiles' });
		const { container } = render(
			<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />
		);

		const radarSvg = screen.getByTestId('crew-models-radar-svg');
		// All 7 canonical Work Domain axes rendered
		const axisNodes = radarSvg.querySelectorAll('[data-radar-axis]');
		expect(axisNodes.length).toBe(7);
		expect(radarSvg.textContent).toContain('Software Dev');
		expect(radarSvg.textContent).toContain('UI / UX');
		expect(radarSvg.textContent).toContain('Security & QA');

		// Dashed Fleet Average polygon present
		expect(screen.getByTestId('crew-models-radar-fleet')).toBeTruthy();

		// Initially up to 3 model overlays are active (out of 5 tracked models)
		const activeOverlaysBefore = container.querySelectorAll('[data-overlay-active="true"]');
		expect(activeOverlaysBefore.length).toBe(3);

		// Toggling a 4th model keeps overlay count capped at 3
		const fourthModel = report.byModel[3];
		fireEvent.click(screen.getByTestId(`crew-models-radar-overlay-${fourthModel.key}`));
		const activeOverlaysAfter = container.querySelectorAll('[data-overlay-active="true"]');
		expect(activeOverlaysAfter.length).toBe(3);
		expect(
			screen
				.getByTestId(`crew-models-radar-overlay-${fourthModel.key}`)
				.getAttribute('data-overlay-active')
		).toBe('true');

		// Switching metric updates radar metric state and vertex metric values
		fireEvent.click(screen.getByTestId('crew-models-radar-metric-passRate'));
		expect(
			screen.getByTestId('crew-models-subview-panel-profiles').getAttribute('data-radar-metric')
		).toBe('passRate');

		// Clicking a radar vertex opens Cell Evidence Drawer for that (Model, Work Domain)
		const sonnetVertex = screen.getByTestId(
			'crew-models-radar-vertex-claude-sonnet-4-6-software-dev'
		);
		fireEvent.click(sonnetVertex);
		const drawer = screen.getByTestId('crew-models-evidence-drawer');
		expect(drawer.textContent).toContain('claude-sonnet-4-6');
		expect(drawer.textContent).toContain('Software Dev');
	});

	it('renders Diverging Good At vs Weak At bars (right positive, left negative, empty rows) and opens Evidence Drawer on click and Enter', () => {
		const report = buildPopulatedReport();
		useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: 'profiles' });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// Focus gpt-5-codex which beats fleet on software-dev (+) and fails on marketing (-)
		fireEvent.click(screen.getByTestId('crew-models-capability-card-gpt-5-codex'));
		const divergingPanel = screen.getByTestId('crew-models-diverging-panel');
		expect(divergingPanel.getAttribute('data-focused-model')).toBe('gpt-5-codex');

		// Positive right-shooting bar on software-dev
		const devRow = screen.getByTestId('crew-models-diverging-row-software-dev');
		expect(devRow.getAttribute('data-direction')).toBe('positive');
		expect(
			screen.getByTestId('crew-models-diverging-bar-software-dev').getAttribute('data-bar-side')
		).toBe('right');
		expect(devRow.textContent).toContain('vs fleet');
		expect(devRow.textContent).toContain('NeckBeard');

		// Negative left-shooting bar on marketing with explicit failure reason
		const mktgRow = screen.getByTestId('crew-models-diverging-row-marketing');
		expect(mktgRow.getAttribute('data-direction')).toBe('negative');
		expect(
			screen.getByTestId('crew-models-diverging-bar-marketing').getAttribute('data-bar-side')
		).toBe('left');
		expect(mktgRow.textContent).toContain('0/1 pass');
		expect(mktgRow.textContent).toContain('CloutChaser');

		// Untested domain renders clean muted "No runs recorded" track
		const emptyRow = screen.getByTestId('crew-models-diverging-empty-research');
		expect(emptyRow.textContent).toContain('No runs recorded');

		// Pressing Enter on a diverging row opens Cell Evidence Drawer
		fireEvent.keyDown(mktgRow, { key: 'Enter' });
		const drawer = screen.getByTestId('crew-models-evidence-drawer');
		expect(drawer.textContent).toContain('gpt-5-codex');
		expect(drawer.textContent).toContain('Robotic phrasing rejected');
	});

	it('renders Model Capability Cards with 7-bar spark profiles, Good At / Weak At pills, and focuses/overlays clicked card', () => {
		const report = buildPopulatedReport();
		useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: 'profiles' });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// Every tracked model has a capability card with a 7-bar mini work-domain spark profile
		const codexCard = screen.getByTestId('crew-models-capability-card-gpt-5-codex');
		expect(codexCard.textContent).toContain('Good At');
		expect(codexCard.textContent).toContain('Weak At');
		expect(codexCard.textContent).toContain('0/1 pass');

		const sparkProfile = screen.getByTestId('crew-models-spark-profile-gpt-5-codex');
		expect(sparkProfile.querySelectorAll('[data-spark-state]').length).toBe(7);
		expect(sparkProfile.querySelectorAll('[data-spark-state="filled"]').length).toBe(3);
		expect(sparkProfile.querySelectorAll('[data-spark-state="hollow"]').length).toBe(4);

		// Clicking a card outside the initial top 3 focuses it AND overlays it on the radar
		const grokCard = screen.getByTestId('crew-models-capability-card-grok-4');
		expect(grokCard.textContent).toContain('1 timeout');
		fireEvent.click(grokCard);

		expect(grokCard.getAttribute('data-focused')).toBe('true');
		expect(
			screen.getByTestId('crew-models-diverging-panel').getAttribute('data-focused-model')
		).toBe('grok-4');
		expect(
			screen.getByTestId('crew-models-radar-overlay-grok-4').getAttribute('data-overlay-active')
		).toBe('true');
	});

	it('renders By Work Type tracks with Risk/Strong zones, zig-zag trace polyline, Best/Caution callouts, and clickable markers', () => {
		const report = buildPopulatedReport();
		useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: 'worktypes' });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		const panel = screen.getByTestId('crew-models-subview-panel-worktypes');
		expect(panel).toBeTruthy();

		// Risk (< 50) and Strong (>= 80) shaded zone rects rendered
		expect(screen.getByTestId('crew-models-worktracks-risk-zone')).toBeTruthy();
		expect(screen.getByTestId('crew-models-worktracks-strong-zone')).toBeTruthy();

		// Trace Model pill updates bold zig-zag polyline across rows
		fireEvent.click(screen.getByTestId('crew-models-trace-pill-gpt-5-codex'));
		const tracePoly = screen.getByTestId('crew-models-worktracks-trace-polyline');
		expect(tracePoly.getAttribute('data-traced-model')).toBe('gpt-5-codex');
		expect(
			(tracePoly.getAttribute('points') ?? '').trim().split(/\s+/).length
		).toBeGreaterThanOrEqual(3);

		// ★ Best and ! Caution callouts rendered on Security (claude-sonnet-4-6 vs grok-4 timeout)
		expect(screen.getByTestId('crew-models-track-best-security').textContent).toContain(
			'★ Best: claude-sonnet-4-6'
		);
		expect(screen.getByTestId('crew-models-track-caution-security').textContent).toContain(
			'! Caution: grok-4 (1 timeout)'
		);

		// Clicking a dot opens Cell Evidence Drawer
		const grokSecurityDot = screen.getByTestId('crew-models-track-dot-grok-4-security');
		fireEvent.click(grokSecurityDot);
		const drawer = screen.getByTestId('crew-models-evidence-drawer');
		expect(drawer.textContent).toContain('grok-4');
		expect(drawer.textContent).toContain('TIMEOUT during deep audit');
	});

	it('adapts radar axes cleanly to >= 3 axes in sparse live coverage mode', () => {
		useCrewStore.setState({
			modelEfficacy: buildSparseReport(),
			modelEfficacySubView: 'profiles',
		});
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		const radarSvg = screen.getByTestId('crew-models-radar-svg');
		expect(radarSvg.querySelectorAll('[data-radar-axis]').length).toBeGreaterThanOrEqual(3);
	});

	it('renders Matrix Heatmap with n=1..2 dashed k/n grammar, Check Score* timeout guardrail barring solid green, multi-version expansion, and pinned Untagged column', () => {
		const multiVersionRuns: CrewModelRunRecord[] = [
			// claude-fable-5-2 with 2 version tags (5.2 and 5.2-rc1) and n=5 ranked leader on software-dev
			...Array.from({ length: 3 }, (_, i) =>
				makeRun({
					runId: `mv-a-${i}`,
					modelId: 'claude-fable-5-2',
					modelFamily: 'claude-fable',
					modelVersion: '5.2',
					provider: 'anthropic',
					workDomain: 'software-dev',
					wallClockMs: 64_000,
					costUsd: 0.3,
				})
			),
			...Array.from({ length: 2 }, (_, i) =>
				makeRun({
					runId: `mv-b-${i}`,
					modelId: 'claude-fable-5-2',
					modelFamily: 'claude-fable',
					modelVersion: '5.2-rc1',
					provider: 'anthropic',
					workDomain: 'software-dev',
					wallClockMs: 70_000,
					costUsd: 0.34,
				})
			),
			// Early n=1..2 cell on ui-ux (1/2 pass)
			makeRun({
				runId: 'mv-ui-1',
				modelId: 'claude-fable-5-2',
				modelFamily: 'claude-fable',
				modelVersion: '5.2',
				provider: 'anthropic',
				workDomain: 'ui-ux',
				success: true,
				firstPass: true,
				score: 94,
			}),
			makeRun({
				runId: 'mv-ui-2',
				modelId: 'claude-fable-5-2',
				modelFamily: 'claude-fable',
				modelVersion: '5.2-rc1',
				provider: 'anthropic',
				workDomain: 'ui-ux',
				success: false,
				firstPass: false,
				outcome: 'failed',
				score: 68,
			}),
			// High raw score (92%) but TIMED OUT on security (must NEVER render solid green under Check Score*)
			makeRun({
				runId: 'to-sec-1',
				modelId: 'grok-4',
				modelFamily: 'grok-4',
				modelVersion: '4',
				provider: 'xai',
				workDomain: 'security',
				success: false,
				firstPass: false,
				outcome: 'timeout',
				timedOut: true,
				score: 92,
				costUsd: 0,
				pricingKnown: false,
				notes: 'Timed out on deep security pass',
			}),
			// Untagged run to verify rightmost pinned column with share %
			makeRun({
				runId: 'untagged-1',
				modelId: 'claude-fable-5-2',
				modelFamily: 'claude-fable',
				modelVersion: '5.2',
				provider: 'anthropic',
				workDomain: 'unclassified',
				taskType: 'custom',
				personaId: '',
				lane: '',
			}),
		];

		const report = computeModelEfficacyReport({
			runs: multiVersionRuns,
			horizon: 'all',
			lens: 'domain',
			groupVersions: true,
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha-11111111',
			dataSource: 'sqlite',
			nowMs: Date.parse('2026-12-10T12:00:00.000Z'),
		});

		useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: 'matrix' });
		const { rerender } = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// Matrix grid present + Untagged pinned rightmost
		const grid = screen.getByTestId('crew-models-matrix-grid');
		expect(grid.getAttribute('role')).toBe('grid');
		const colHeaders = Array.from(
			grid.querySelectorAll('thead th[data-testid^="crew-models-matrix-col-"]')
		);
		expect(colHeaders[colHeaders.length - 1].getAttribute('data-tail-column')).toBe('true');
		expect(colHeaders[colHeaders.length - 1].textContent).toContain('%');

		// n>=5 solid border + column leader crown (★)
		const rankedCell = screen.getByTestId('crew-models-matrix-cell-claude-fable-5-2-software-dev');
		expect(rankedCell.style.borderStyle).toBe('solid');
		expect(rankedCell.getAttribute('data-confidence')).toBe('ranked');
		expect(
			screen.getByTestId('crew-models-matrix-crown-claude-fable-5-2-software-dev').textContent
		).toBe('★');

		// n=1..2 dashed border + exact k/n fraction
		const earlyCell = screen.getByTestId('crew-models-matrix-cell-claude-fable-5-2-ui-ux');
		expect(earlyCell.style.borderStyle).toBe('dashed');
		expect(earlyCell.textContent).toContain('1/2');

		// Colorblind mode adds diagonal hatch pattern on n=1..2 cells
		rerender(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={true} />);
		expect(
			screen
				.getByTestId('crew-models-matrix-cell-claude-fable-5-2-ui-ux')
				.getAttribute('data-hatch')
		).toBe('true');

		// Multi-version ▸/▾ disclosure expands inline sub-rows
		expect(
			screen.getByTestId('crew-models-matrix-tags-pill-claude-fable-5-2').textContent
		).toContain('2 tags');
		const expandBtn = screen.getByTestId('crew-models-matrix-expand-claude-fable-5-2');
		expect(expandBtn.getAttribute('aria-expanded')).toBe('false');
		fireEvent.click(expandBtn);
		expect(expandBtn.getAttribute('aria-expanded')).toBe('true');
		expect(screen.getByTestId('crew-models-matrix-subrow-claude-fable-5-2-5.2')).toBeTruthy();
		expect(screen.getByTestId('crew-models-matrix-subrow-claude-fable-5-2-5.2-rc1')).toBeTruthy();

		// Switch to Check Score*: timed-out cell renders `*` + `!` and is barred from solid green (`tone !== 'high'`)
		fireEvent.click(screen.getByTestId('crew-models-matrix-metric-checkScore'));
		expect(screen.getByTestId('crew-models-checkscore-guardrail-banner')).toBeTruthy();
		const timedOutCell = screen.getByTestId('crew-models-matrix-cell-grok-4-security');
		expect(timedOutCell.textContent).toContain('92%*');
		expect(timedOutCell.getAttribute('data-timeout-guarded')).toBe('true');
		expect(timedOutCell.getAttribute('data-tone')).not.toBe('high');
		expect(screen.getByTestId('crew-models-matrix-warn-grok-4-security').textContent).toBe('!');

		// Clicking cell opens Cell Evidence Drawer
		fireEvent.click(timedOutCell);
		const drawer = screen.getByTestId('crew-models-evidence-drawer');
		expect(drawer.textContent).toContain('grok-4');
		expect(drawer.textContent).toContain('Timed out on deep security pass');
	});

	it('supports Matrix Table sorting with SortableTh and opens Cell Evidence Drawer on keyboard Enter', () => {
		const report = buildPopulatedReport();
		useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: 'matrix' });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		fireEvent.click(screen.getByTestId('crew-models-matrix-mode-table'));
		const table = screen.getByTestId('crew-models-matrix-table');
		expect(table).toBeTruthy();

		// Sort by Runs (descending by default on click, then ascending on second click)
		const runsHeader = screen.getByTestId('crew-models-matrix-sort-n');
		const runsBtn = within(runsHeader).getByRole('button');
		fireEvent.click(runsBtn);
		expect(runsHeader.getAttribute('aria-sort')).toBe('descending');
		fireEvent.click(runsBtn);
		expect(runsHeader.getAttribute('aria-sort')).toBe('ascending');

		// Press Enter on a table row to open Cell Evidence Drawer
		const row = screen.getByTestId('crew-models-matrix-tablerow-gpt-5-codex-marketing');
		fireEvent.keyDown(row, { key: 'Enter' });
		const drawer = screen.getByTestId('crew-models-evidence-drawer');
		expect(drawer.textContent).toContain('gpt-5-codex');
		expect(drawer.textContent).toContain('Robotic phrasing rejected');
	});

	it('renders Efficiency Pareto Scatter with frontier polyline, provider shapes, and quarantines $0 unpriced & 0-pass models in the Bench tray', () => {
		const report = buildPopulatedReport();
		useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: 'efficiency' });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		const panel = screen.getByTestId('crew-models-subview-panel-efficiency');
		expect(panel.getAttribute('data-pareto-xaxis')).toBe('costPerPass');
		expect(screen.getByTestId('crew-models-pareto-sweet-spot').textContent).toBe(
			'PARETO SWEET SPOT'
		);

		// Priced passing models are plotted on Cost / Pass scatter
		expect(screen.getByTestId('crew-models-pareto-point-claude-sonnet-4-6')).toBeTruthy();
		expect(screen.getByTestId('crew-models-pareto-point-gpt-5-codex')).toBeTruthy();
		expect(screen.getByTestId('crew-models-pareto-point-gemini-4-antigravity')).toBeTruthy();

		// $0 unpriced (qwen3-coder-32b) and 0-pass timed-out (grok-4) MUST NOT be plotted at $0
		expect(screen.queryByTestId('crew-models-pareto-point-qwen3-coder-32b')).toBeNull();
		expect(screen.queryByTestId('crew-models-pareto-point-grok-4')).toBeNull();

		// Both are quarantined in the Unpriced & Zero-Pass Bench tray with explicit reason pills
		const bench = screen.getByTestId('crew-models-pareto-bench');
		const localBench = within(bench).getByTestId('crew-models-pareto-bench-item-qwen3-coder-32b');
		expect(localBench.textContent).toContain('Unpriced harness ($0)');
		const grokBench = within(bench).getByTestId('crew-models-pareto-bench-item-grok-4');
		expect(grokBench.textContent).toContain('No verified pass (0/1)');

		// Clicking a bench item opens Cell Evidence Drawer
		fireEvent.click(localBench);
		expect(screen.getByTestId('crew-models-evidence-drawer').textContent).toContain(
			'qwen3-coder-32b'
		);

		// Keyboard Enter on an SVG scatter point opens Cell Evidence Drawer
		const codexPt = screen.getByTestId('crew-models-pareto-point-gpt-5-codex');
		fireEvent.keyDown(codexPt, { key: 'Enter' });
		expect(screen.getByTestId('crew-models-evidence-drawer').textContent).toContain('gpt-5-codex');

		// Switching X-axis to Median Speed moves qwen3-coder-32b and grok-4 onto the scatter
		fireEvent.click(screen.getByTestId('crew-models-pareto-xaxis-medianSpeed'));
		expect(screen.getByTestId('crew-models-pareto-point-qwen3-coder-32b')).toBeTruthy();
		expect(
			screen
				.getByTestId('crew-models-pareto-point-qwen3-coder-32b')
				.getAttribute('data-early-dashed')
		).toBe('true');

		// Switching to Table mode renders sortable Efficiency table
		fireEvent.click(screen.getByTestId('crew-models-pareto-mode-table'));
		expect(screen.getByTestId('crew-models-pareto-table')).toBeTruthy();
		const tableRow = screen.getByTestId('crew-models-pareto-tablerow-gemini-4-antigravity');
		fireEvent.keyDown(tableRow, { key: 'Enter' });
		expect(screen.getByTestId('crew-models-evidence-drawer').textContent).toContain(
			'gemini-4-antigravity'
		);
	});

	it('renders Orchestration & Pairings across all 3 inner tabs: Topology & Slice Size, Cross-Family Verifiers (-- Self N/A + RS!), and Persona Lanes & Volume (sessions_cache)', () => {
		const waveEvents: CrewWaveTelemetryEvent[] = [
			// Cross-family claude-sonnet -> gpt-5: high rigor
			...Array.from({ length: 6 }, (_, i) => ({
				eventId: `ev-cs-gpt-${i}`,
				workspaceId: 'ws-1',
				flashmobSlug: 'slug-1',
				waveNumber: 1,
				sliceId: `slice-a-${i}`,
				personaId: 'neckbeard',
				lane: 'implement',
				workerModelFamily: 'claude-sonnet',
				checkerModelFamily: 'gpt-5',
				checkerVerdict: (i === 0 ? 'reject' : 'pass') as 'pass' | 'reject',
				retryCount: i === 0 ? 1 : 0,
				latencyMs: 92_000,
				estimatedCostUsd: 0.38,
				filesOwnedCount: 2,
				recordedAtMs: Date.parse('2026-12-10T10:00:00.000Z') + i * 1000,
			})),
			// Same-family echo pair: claude-sonnet -> claude-fable (both normalize to 'claude' => diagonal -- Self N/A + RS!)
			...Array.from({ length: 6 }, (_, i) => ({
				eventId: `ev-self-${i}`,
				workspaceId: 'ws-1',
				flashmobSlug: 'slug-2',
				waveNumber: 1,
				sliceId: `slice-self-${i}`,
				personaId: 'hipster',
				lane: 'experience',
				workerModelFamily: 'claude-sonnet',
				checkerModelFamily: 'claude-fable',
				checkerVerdict: 'pass' as const,
				retryCount: 0,
				latencyMs: 110_000,
				estimatedCostUsd: 0.72,
				filesOwnedCount: 2,
				recordedAtMs: Date.parse('2026-12-10T10:05:00.000Z') + i * 1000,
			})),
			// Off-diagonal rubber-stamp pair: gpt-5 -> gemini-4 (15 approved, 0 rejected => RS!)
			...Array.from({ length: 15 }, (_, i) => ({
				eventId: `ev-rs-${i}`,
				workspaceId: 'ws-1',
				flashmobSlug: 'slug-3',
				waveNumber: 1,
				sliceId: `slice-rs-${i}`,
				personaId: 'tinfoil',
				lane: 'audit',
				workerModelFamily: 'gpt-5',
				checkerModelFamily: 'gemini-4',
				checkerVerdict: 'pass' as const,
				retryCount: 0,
				latencyMs: 88_000,
				estimatedCostUsd: 0.25,
				filesOwnedCount: 2,
				recordedAtMs: Date.parse('2026-12-10T10:10:00.000Z') + i * 1000,
			})),
		];

		const report = buildPopulatedReport({
			waveTelemetry: waveEvents,
			sessionFootprint: [
				{
					harness: 'claude',
					model: 'claude-sonnet-4-6',
					sessions: 24,
					turns: 1420,
					inputTokens: 920_000,
					outputTokens: 120_000,
					cacheReadTokens: 640_000,
					costUsd: 18.42,
					cacheSavingsUsd: 11.25,
					agentComputeMs: 5_400_000,
				},
				{
					harness: 'codex',
					model: '/Users/secret/path/gpt-5-codex',
					sessions: 12,
					turns: 480,
					inputTokens: 410_000,
					outputTokens: 54_000,
					cacheReadTokens: 280_000,
					costUsd: 6.15,
					cacheSavingsUsd: 4.1,
					agentComputeMs: 2_100_000,
				},
			],
		});

		useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: 'ops' });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// Tab 1: Topology & Slice Size (default)
		expect(screen.getByTestId('crew-models-ops-orchestration')).toBeTruthy();
		expect(screen.getByTestId('crew-models-topology-svg')).toBeTruthy();
		expect(screen.getByTestId('crew-models-slice-degradation')).toBeTruthy();

		// Slice degradation displays active preferSingleBelowSlices threshold from model-profiles.json
		const thresholdBtn = screen.getByTestId('crew-models-slice-threshold-claude-sonnet-4-6');
		expect(thresholdBtn.textContent).toContain('preferSingle < 3');
		fireEvent.click(thresholdBtn);
		expect(screen.getByTestId('crew-models-tuning-drawer')).toBeTruthy();
		fireEvent.keyDown(window, { key: 'Escape' });

		// Switch shootout to Prompt Weight and activate SVG point with Enter
		fireEvent.click(screen.getByTestId('crew-models-shootout-mode-promptWeight'));
		const leanPt = screen.getByTestId('crew-models-dumbbell-pt-claude-sonnet-4-6-lean');
		fireEvent.keyDown(leanPt, { key: 'Enter' });
		expect(screen.getByTestId('crew-models-evidence-drawer').textContent).toContain(
			'claude-sonnet-4-6'
		);
		fireEvent.keyDown(window, { key: 'Escape' });

		// Tab 2: Cross-Family Verifiers (-- Self N/A diagonal, RS! alert, Cross-Family Lift)
		fireEvent.click(screen.getByTestId('crew-models-ops-tabs-verifiers'));
		expect(screen.getByTestId('crew-models-ops-verifiers')).toBeTruthy();
		expect(screen.getByTestId('crew-models-verifier-self-claude').textContent).toContain(
			'-- Self N/A'
		);
		expect(screen.getByTestId('crew-models-verifier-rs-claude-claude').textContent).toContain(
			'RS!'
		);
		expect(screen.getByTestId('crew-models-verifier-rs-openai-gemini').textContent).toContain(
			'RS!'
		);
		expect(
			screen
				.getByTestId('crew-models-verifier-cell-openai-gemini')
				.getAttribute('data-rubber-stamp')
		).toBe('true');
		expect(screen.getByTestId('crew-models-cross-family-lift').textContent).toContain(
			'Cross-Family Lift'
		);

		// Tab 3: Persona Lanes & Volume (Sortable table + CrewPersonaGlyph + sessions_cache strip)
		fireEvent.click(screen.getByTestId('crew-models-ops-tabs-personas'));
		const personasTab = screen.getByTestId('crew-models-ops-personas');
		expect(personasTab).toBeTruthy();

		const personaTable = screen.getByTestId('crew-models-persona-lanes-table');
		expect(personaTable.querySelectorAll('[data-glyph]').length).toBeGreaterThanOrEqual(2);
		const firstPassHeader = screen.getByTestId('crew-models-personas-sort-firstPass');
		fireEvent.click(within(firstPassHeader).getByRole('button'));
		expect(firstPassHeader.getAttribute('aria-sort')).toBe('descending');

		// Live Multi-Harness Volume & Cache Savings strip (zero raw file paths!)
		const sessionsStrip = screen.getByTestId('crew-models-sessions-cache-strip');
		expect(sessionsStrip.textContent).toContain('claude-sonnet-4-6');
		expect(sessionsStrip.textContent).toContain('1,420 turns');
		expect(sessionsStrip.textContent).toContain('Saved $11.25');
		expect(sessionsStrip.textContent).toContain('gpt-5-codex');
		expect(sessionsStrip.textContent).not.toContain('/Users/secret/path');
	});

	it('passes WCAG AA >= 4.5:1 contrast across light themes (github-light, solarized-light), dark themes, and colorblind mode', () => {
		const themeList = Object.values(THEMES);
		expect(themeList.some((t) => t.id === 'github-light')).toBe(true);
		expect(themeList.some((t) => t.id === 'solarized-light')).toBe(true);

		const tones = ['success', 'warning', 'error', 'accent'] as const;
		const personas = ['neckbeard', 'hipster', 'tinfoil', 'propellerhead', 'cloutchaser'];

		for (const theme of themeList) {
			for (const colorBlindMode of [false, true]) {
				for (const tone of tones) {
					const text = getCrewSemanticTextColor(tone, theme, colorBlindMode);
					const raw = getCrewSemanticColor(tone, theme, colorBlindMode);
					const tint = transparentize(raw, theme.colors.bgMain, 0.16);

					expect(
						contrastRatio(text, theme.colors.bgMain),
						`${theme.id} cb=${colorBlindMode} ${tone} on bgMain`
					).toBeGreaterThanOrEqual(AA_CONTRAST);
					expect(
						contrastRatio(text, theme.colors.bgSidebar),
						`${theme.id} cb=${colorBlindMode} ${tone} on bgSidebar`
					).toBeGreaterThanOrEqual(AA_CONTRAST);
					expect(
						contrastRatio(text, tint),
						`${theme.id} cb=${colorBlindMode} ${tone} on tint`
					).toBeGreaterThanOrEqual(AA_CONTRAST);
				}

				for (const personaId of personas) {
					const tokens = getCrewPersonaTokens(personaId, theme, colorBlindMode);
					expect(
						contrastRatio(tokens.text, tokens.tint),
						`${theme.id} cb=${colorBlindMode} persona ${personaId} text on tint`
					).toBeGreaterThanOrEqual(AA_CONTRAST);
					expect(
						contrastRatio(tokens.text, theme.colors.bgMain),
						`${theme.id} cb=${colorBlindMode} persona ${personaId} text on bgMain`
					).toBeGreaterThanOrEqual(AA_CONTRAST);
				}
			}
		}

		// Smoke-render all 5 sub-views under github-light + colorBlindMode without errors
		const report = buildPopulatedReport();
		for (const subView of ['profiles', 'worktypes', 'matrix', 'efficiency', 'ops'] as const) {
			useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: subView });
			const { unmount } = render(
				<CrewModelEfficacyView theme={THEMES['github-light']} colorBlindMode={true} />
			);
			expect(screen.getByTestId(`crew-models-subview-panel-${subView}`)).toBeTruthy();
			unmount();
		}
	});

	it('enforces zero hardcoded hex colors, zero dangerouslySetInnerHTML, and zero em/en dashes across Model Efficacy components', () => {
		const files = [
			'src/renderer/components/Crew/CrewModelEfficacyView.tsx',
			'src/renderer/components/Crew/CrewModelCapabilityRadar.tsx',
			'src/renderer/components/Crew/CrewModelWorkTypeTracks.tsx',
			'src/renderer/components/Crew/CrewModelEfficacyMatrix.tsx',
			'src/renderer/components/Crew/CrewModelParetoScatter.tsx',
			'src/renderer/components/Crew/CrewModelOrchestrationView.tsx',
			'src/renderer/components/Crew/crewModelVisuals.tsx',
		];
		for (const relPath of files) {
			const srcPath = path.resolve(process.cwd(), relPath);
			const source = fs.readFileSync(srcPath, 'utf8');
			expect(source, `${relPath} must not contain hardcoded hex colors`).not.toMatch(
				/#[0-9a-fA-F]{3,8}\b/
			);
			expect(source, `${relPath} must not use dangerouslySetInnerHTML`).not.toContain(
				'dangerouslySetInnerHTML'
			);
			expect(source, `${relPath} must not contain em-dash or en-dash`).not.toMatch(
				/[\u2013\u2014]/
			);
		}
	});

	it('renders in_progress-only models honestly across Radar, Work Type Tracks, Scoped Pareto Scatter, Matrix, Evidence Drawer, and Orchestration without 0/0 pass or false red failures', () => {
		const runs: CrewModelRunRecord[] = [
			// Settled baseline models so fleet averages, tracks, and Pareto frontier are populated
			makeRun({
				runId: 'settled-1',
				modelId: 'claude-sonnet-4-6',
				provider: 'anthropic',
				workDomain: 'software-dev',
				taskType: 'single-slice-bugfix',
				topology: 'single-freehand',
				promptWeight: 'lean',
				sliceCount: 1,
				wallClockMs: 70_000,
				costUsd: 0.24,
			}),
			makeRun({
				runId: 'settled-2',
				modelId: 'claude-sonnet-4-6',
				provider: 'anthropic',
				workDomain: 'security',
				taskType: 'security-audit',
				topology: 'single-freehand',
				promptWeight: 'lean',
				sliceCount: 1,
				wallClockMs: 85_000,
				costUsd: 0.3,
			}),
			makeRun({
				runId: 'settled-3',
				modelId: 'gpt-5-codex',
				modelFamily: 'gpt-5',
				modelVersion: '5.4',
				provider: 'openai',
				harness: 'codex',
				workDomain: 'software-dev',
				taskType: 'single-slice-bugfix',
				topology: 'single-freehand',
				promptWeight: 'lean',
				sliceCount: 1,
				wallClockMs: 52_000,
				costUsd: 0.18,
			}),
			makeRun({
				runId: 'settled-4',
				modelId: 'gemini-4-antigravity',
				modelFamily: 'gemini-4',
				modelVersion: '4',
				provider: 'google',
				harness: 'antigravity',
				workDomain: 'ui-ux',
				taskType: 'ux-polish',
				topology: 'single-freehand',
				promptWeight: 'lean',
				sliceCount: 1,
				wallClockMs: 60_000,
				costUsd: 0.12,
			}),
			// In-progress-only model: n=0, inProgressCount=2, medianMs=12000, pricedCount=1, 2 version tags
			makeRun({
				runId: 'live-only-1',
				modelId: 'live-only-model',
				modelFamily: 'live-only',
				modelVersion: '1.0',
				provider: 'openai',
				harness: 'codex',
				workDomain: 'software-dev',
				taskType: 'single-slice-bugfix',
				topology: 'single-freehand',
				promptWeight: 'lean',
				sliceCount: 1,
				success: false,
				firstPass: false,
				outcome: 'in_progress',
				score: 0,
				vvu: 0,
				wallClockMs: 12_000,
				costUsd: 0.15,
				pricingKnown: true,
				runSource: 'live_session',
				notes: 'Actively running live slice 1',
			}),
			makeRun({
				runId: 'live-only-2',
				modelId: 'live-only-model',
				modelFamily: 'live-only',
				modelVersion: '1.1',
				provider: 'openai',
				harness: 'codex',
				workDomain: 'software-dev',
				taskType: 'single-slice-bugfix',
				topology: 'single-freehand',
				promptWeight: 'lean',
				sliceCount: 1,
				success: false,
				firstPass: false,
				outcome: 'in_progress',
				score: 0,
				vvu: 0,
				wallClockMs: 12_000,
				costUsd: 0,
				pricingKnown: false,
				runSource: 'live_flashmob',
				notes: 'Actively running live slice 2',
			}),
			// Second in-progress-only cell with pricedCount=0 to verify N/A guard in drawer
			makeRun({
				runId: 'live-unpriced-1',
				modelId: 'live-only-model',
				modelFamily: 'live-only',
				modelVersion: '1.1',
				provider: 'openai',
				harness: 'codex',
				workDomain: 'research',
				taskType: 'research',
				topology: 'flashmob-lean',
				promptWeight: 'guided',
				sliceCount: 3,
				success: false,
				firstPass: false,
				outcome: 'in_progress',
				score: 0,
				vvu: 0,
				wallClockMs: 15_000,
				costUsd: 0,
				pricingKnown: false,
				runSource: 'live_flashmob',
				notes: 'Active unpriced research run',
			}),
		];

		const report = computeModelEfficacyReport({
			runs,
			horizon: 'all',
			lens: 'domain',
			groupVersions: true,
			workspaceScope: 'all',
			dataSource: 'sqlite',
			nowMs: Date.parse('2026-12-10T12:00:00.000Z'),
		});

		// Sanity-check engine output for live-only-model||software-dev
		const liveDevCell = report.cells['live-only-model||software-dev'];
		expect(liveDevCell).toBeTruthy();
		expect(liveDevCell.n).toBe(0);
		expect(liveDevCell.inProgressCount).toBe(2);
		expect(liveDevCell.medianMs).toBe(12_000);
		expect(liveDevCell.pricedCount).toBe(1);

		// 1. Radar + Diverging Bar + Capability Cards + Spark Profile
		useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: 'profiles' });
		const { unmount } = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		const liveCard = screen.getByTestId('crew-models-capability-card-live-only-model');
		expect(liveCard.textContent).toContain('LIVE · 3 active');
		expect(liveCard.textContent).toContain('3 active');
		expect(liveCard.textContent).not.toContain('0 idx');
		expect(liveCard.textContent).not.toContain('n=0');
		expect(liveCard.textContent).toContain('Awaiting settled runs');

		const liveSpark = screen.getByTestId('crew-models-spark-profile-live-only-model');
		expect(liveSpark.querySelectorAll('[data-spark-state="in-progress"]').length).toBe(2);
		expect(liveSpark.querySelectorAll('[data-spark-state="filled"]').length).toBe(0);

		// Focus live-only-model to inspect Diverging Bar Chart & Radar vertex
		fireEvent.click(liveCard);
		const divergingPanel = screen.getByTestId('crew-models-diverging-panel');
		expect(divergingPanel.getAttribute('data-focused-model')).toBe('live-only-model');
		expect(screen.getByTestId('crew-models-diverging-all-runs-btn').textContent).toBe(
			'3 Active Runs'
		);
		expect(divergingPanel.textContent).toContain('Awaiting settled runs');
		expect(divergingPanel.textContent).not.toContain('No major weak spots in tested work types');
		expect(divergingPanel.textContent).not.toContain('0/0 pass');
		expect(divergingPanel.textContent).not.toContain('n=0');

		const devDivergingRow = screen.getByTestId('crew-models-diverging-row-software-dev');
		expect(devDivergingRow.getAttribute('data-direction')).toBe('in-progress');
		expect(devDivergingRow.textContent).toContain('In progress (2 active)');
		expect(devDivergingRow.textContent).toContain('LIVE');
		expect(screen.queryByTestId('crew-models-diverging-bar-software-dev')).toBeNull();

		const radarVertex = screen.getByTestId('crew-models-radar-vertex-live-only-model-software-dev');
		expect(radarVertex.getAttribute('data-vertex-state')).toBe('in-progress');
		expect(radarVertex.getAttribute('aria-label')).toContain('In progress (2 active)');
		unmount();

		// 2. By Work Type Tracks (no x=0 dot, no ! Caution, neutral In progress chip strip)
		useCrewStore.setState({ modelEfficacy: report, modelEfficacySubView: 'worktypes' });
		const wt = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		expect(screen.queryByTestId('crew-models-track-dot-live-only-model-software-dev')).toBeNull();
		const devCaution = screen.queryByTestId('crew-models-track-caution-software-dev');
		expect(devCaution?.textContent ?? '').not.toContain('live-only-model');
		expect(screen.getByTestId('crew-models-subview-panel-worktypes').textContent).not.toContain(
			'0/0 pass'
		);
		const inProgressStrip = screen.getByTestId('crew-models-worktracks-inprogress-strip');
		const liveChip = within(inProgressStrip).getByTestId(
			'crew-models-worktracks-inprogress-live-only-model-software-dev'
		);
		expect(liveChip.textContent).toContain('In progress (2 active)');
		wt.unmount();

		// 3. Scoped Pareto Scatter (quarantined to bench on costPerPass AND medianSpeed, LIVE in table)
		useCrewStore.setState({
			modelEfficacy: report,
			modelEfficacySubView: 'efficiency',
			modelEfficacyBucketFilter: 'software-dev',
		});
		const pareto = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// costPerPass (default): bench reason is In progress (2 active), never No verified pass (0/0)
		expect(screen.queryByTestId('crew-models-pareto-point-live-only-model')).toBeNull();
		const benchCost = screen.getByTestId('crew-models-pareto-bench-item-live-only-model');
		expect(benchCost.textContent).toContain('In progress (2 active)');
		expect(benchCost.textContent).toContain('2 active');
		expect(benchCost.textContent).not.toContain('No verified pass (0/0)');
		expect(benchCost.textContent).not.toContain('n=0');

		// Switch X-axis to medianSpeed: active-only model MUST stay quarantined in bench (NOT plotted at Y=0%)
		fireEvent.click(screen.getByTestId('crew-models-pareto-xaxis-medianSpeed'));
		expect(screen.queryByTestId('crew-models-pareto-point-live-only-model')).toBeNull();
		const benchSpeed = screen.getByTestId('crew-models-pareto-bench-item-live-only-model');
		expect(benchSpeed.textContent).toContain('In progress (2 active)');

		// Switch Pareto to Table mode: displays LIVE and 2 active instead of 0% and 0
		fireEvent.click(screen.getByTestId('crew-models-pareto-mode-table'));
		const paretoRow = screen.getByTestId('crew-models-pareto-tablerow-live-only-model');
		expect(paretoRow.textContent).toContain('LIVE');
		expect(paretoRow.textContent).toContain('2 active');
		expect(paretoRow.textContent).not.toContain('0%');
		pareto.unmount();

		// 4. Matrix (Heatmap + Version Sub-rows + Table) + 5. Evidence Drawer
		useCrewStore.setState({
			modelEfficacy: report,
			modelEfficacySubView: 'matrix',
			modelEfficacyBucketFilter: 'all',
			modelEfficacyDrawer: null,
		});
		const matrix = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		const liveMatrixRow = screen.getByTestId('crew-models-matrix-row-live-only-model');
		expect(liveMatrixRow.textContent).toContain('3 active');
		expect(liveMatrixRow.textContent).not.toContain('n=0');

		const liveOverallCell = screen.getByTestId('crew-models-matrix-cell-live-only-model-ALL');
		expect(liveOverallCell.textContent).toContain('LIVE');
		expect(liveOverallCell.textContent).toContain('3 active');
		expect(liveOverallCell.getAttribute('aria-label')).toContain('3 active');

		// Expand version sub-rows
		fireEvent.click(screen.getByTestId('crew-models-matrix-expand-live-only-model'));
		const subRow1 = screen.getByTestId('crew-models-matrix-subrow-live-only-model-1.0');
		expect(subRow1.textContent).toContain('1 active');
		expect(subRow1.textContent).toContain('LIVE (1 active)');
		expect(subRow1.textContent).not.toContain('n=0');

		// Open Evidence Drawer for live-only-model||software-dev (pricedCount=1, n=0)
		fireEvent.click(screen.getByTestId('crew-models-matrix-cell-live-only-model-software-dev'));
		const drawer = screen.getByTestId('crew-models-evidence-drawer');
		expect(drawer.textContent).toContain('In progress (2 active)');
		expect(drawer.textContent).toContain('Pending verification');
		expect(drawer.textContent).toContain('1 active priced');
		expect(drawer.textContent).not.toContain('0% [0..0%]');
		expect(drawer.textContent).not.toContain('0 / 100');
		expect(drawer.textContent).not.toContain('0/0 priced');
		expect(drawer.textContent).not.toContain('1/0 priced');
		expect(drawer.textContent).not.toContain('Score: 0%');

		// Open Evidence Drawer for live-only-model||research (pricedCount=0, n=0) -> N/A
		fireEvent.click(screen.getByTestId('crew-models-matrix-cell-live-only-model-research'));
		const costCard = screen.getByTestId('crew-models-cost-per-pass');
		expect(costCard.textContent).toContain('N/A');
		expect(costCard.textContent).not.toContain('0/0 priced');

		// Switch Matrix to Table mode
		fireEvent.click(screen.getByTestId('crew-models-matrix-mode-table'));
		const matrixTableRow = screen.getByTestId(
			'crew-models-matrix-tablerow-live-only-model-software-dev'
		);
		expect(matrixTableRow.getAttribute('aria-label')).toContain('In progress (2 active)');
		expect(matrixTableRow.textContent).toContain('2 active');
		expect(matrixTableRow.textContent).toContain('LIVE');
		expect(matrixTableRow.textContent).toContain('In progress');
		expect(matrixTableRow.textContent).toContain('Active');
		expect(matrixTableRow.textContent).not.toContain('0/0');
		matrix.unmount();

		// 6. Orchestration & Pairings (Topology dumbbell, Prompt Weight dumbbell, Slice-Size bars)
		// Verify both engine-computed report AND direct n=0/inProgressCount>0 cells in topology/slice slots
		const opsReport: CrewModelEfficacyReport = {
			...report,
			topologyComparisons: report.topologyComparisons.map((tc) =>
				tc.modelKey === 'live-only-model'
					? {
							...tc,
							singleFreehand: liveDevCell,
							promptLean: liveDevCell,
						}
					: tc
			),
			sliceDegradation: report.sliceDegradation.map((sd) =>
				sd.modelKey === 'live-only-model'
					? {
							...sd,
							bucket1to2: liveDevCell,
						}
					: sd
			),
		};

		useCrewStore.setState({
			modelEfficacy: opsReport,
			modelEfficacySubView: 'ops',
			modelEfficacyDrawer: null,
		});
		const ops = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		expect(screen.queryByTestId('crew-models-dumbbell-pt-live-only-model-single')).toBeNull();
		const topoInProgress = screen.getByTestId('crew-models-dumbbell-inprogress-live-only-model');
		expect(topoInProgress.textContent).toContain('In progress (2 active)');

		fireEvent.click(screen.getByTestId('crew-models-shootout-mode-promptWeight'));
		expect(screen.queryByTestId('crew-models-dumbbell-pt-live-only-model-lean')).toBeNull();
		expect(
			screen.getByTestId('crew-models-dumbbell-inprogress-live-only-model').textContent
		).toContain('In progress (2 active)');

		const sliceRow = screen.getByTestId('crew-models-slice-row-live-only-model');
		expect(sliceRow.textContent).toContain('In progress');
		expect(sliceRow.textContent).toContain('2 active');
		expect(sliceRow.textContent).not.toContain('0%');
		expect(sliceRow.textContent).not.toContain('n=0');
		ops.unmount();

		// Also verify engine-computed report (where topology/slice slots are null for active-only models)
		useCrewStore.setState({
			modelEfficacy: report,
			modelEfficacySubView: 'ops',
			modelEfficacyDrawer: null,
		});
		const opsEngine = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);
		expect(screen.queryByTestId('crew-models-dumbbell-pt-live-only-model-single')).toBeNull();
		expect(
			screen.getByTestId('crew-models-dumbbell-inprogress-live-only-model').textContent
		).toContain('In progress (3 active)');
		const engineSliceRow = screen.getByTestId('crew-models-slice-row-live-only-model');
		expect(engineSliceRow.textContent).not.toContain('0%');
		expect(engineSliceRow.textContent).not.toContain('n=0');
		opsEngine.unmount();
	});

	it('clears stale report, evidence drawer, and undo state when selected workspace changes', async () => {
		const reportA = buildPopulatedReport({
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha-11111111',
		});
		const rec = reportA.recommendations[0];
		updateModelProfileMock.mockResolvedValueOnce({
			ok: true,
			action: 'update',
			modelKey: rec.modelId,
			profile: { ...rec.patch, updatedAt: '2026-12-10T12:05:00.000Z' },
			previousProfile: { promptWeight: 'guided', updatedAt: '2026-12-10T12:00:00.000Z' },
			updatedAt: '2026-12-10T12:05:00.000Z',
		});

		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha-11111111',
			modelEfficacy: reportA,
			modelEfficacyLoading: false,
			modelEfficacyDrawer: { kind: 'tuning' },
		});
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// Apply patch so Undo banner is visible
		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		await waitFor(() => {
			expect(screen.getByTestId('crew-models-undo-banner')).toBeTruthy();
		});
		expect(screen.getByTestId('crew-models-tuning-drawer')).toBeTruthy();

		// Switch workspace while loading (old reportA still in store initially) -> must clear stale report, drawer, and undo state
		act(() => {
			useCrewStore.setState({
				workspaceHash: 'ws-beta-22222222',
				modelEfficacyLoading: true,
			});
		});

		await waitFor(() => {
			expect(screen.getByTestId('crew-models-state-loading')).toBeTruthy();
		});
		expect(screen.queryByTestId('crew-models-tuning-drawer')).toBeNull();
		expect(screen.queryByTestId('crew-models-undo-banner')).toBeNull();
		expect(useCrewStore.getState().modelEfficacy).toBeNull();
		expect(useCrewStore.getState().modelEfficacyDrawer).toBeNull();
	});

	it('sends replace: true on Undo for partial previousProfile and rejects stale Undo when another edit modified the saved profile', async () => {
		const report = buildPopulatedReport({
			userProfiles: {
				'claude-sonnet-4-6': {
					promptWeight: 'guided',
					updatedAt: '2026-12-10T12:00:00.000Z',
				},
			},
		});
		const rec = report.recommendations[0];
		expect(rec).toBeDefined();

		const applyReceipt: CrewModelProfileMutationReceipt = {
			ok: true,
			action: 'update',
			modelKey: rec.modelId,
			profile: {
				promptWeight: 'lean',
				boardCeremony: 'minimal',
				updatedAt: '2026-12-10T12:05:00.000Z',
			},
			previousProfile: {
				promptWeight: 'guided',
				updatedAt: '2026-12-10T12:00:00.000Z',
			},
			updatedAt: '2026-12-10T12:05:00.000Z',
		};
		const undoOkReceipt: CrewModelProfileMutationReceipt = {
			ok: true,
			action: 'update',
			modelKey: rec.modelId,
			profile: { promptWeight: 'guided', updatedAt: '2026-12-10T12:06:00.000Z' },
			previousProfile: applyReceipt.profile,
			updatedAt: '2026-12-10T12:06:00.000Z',
		};

		updateModelProfileMock.mockResolvedValueOnce(applyReceipt).mockResolvedValueOnce(undoOkReceipt);

		useCrewStore.setState({
			modelEfficacy: report,
			modelEfficacyDrawer: { kind: 'tuning' },
		});
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// 1. Apply adds boardCeremony; Undo sends replace: true with ONLY previousProfile's promptWeight + expectedUpdatedAt
		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		await waitFor(() => {
			expect(screen.getByTestId('crew-models-undo-banner')).toBeTruthy();
		});

		fireEvent.click(screen.getByTestId('crew-models-undo-patch-btn'));
		await waitFor(() => {
			expect(updateModelProfileMock).toHaveBeenCalledTimes(2);
		});
		expect(updateModelProfileMock.mock.calls[1][0]).toEqual({
			modelKey: rec.modelId,
			patch: { promptWeight: 'guided' },
			replace: true,
			expectedUpdatedAt: '2026-12-10T12:05:00.000Z',
		});

		// 2. Stale Undo rejection when another edit (e.g. CLI) changed userProfiles[modelKey].updatedAt after Apply
		const applyReceipt2: CrewModelProfileMutationReceipt = {
			ok: true,
			action: 'update',
			modelKey: rec.modelId,
			profile: {
				promptWeight: 'lean',
				updatedAt: '2026-12-10T12:10:00.000Z',
			},
			previousProfile: null,
			updatedAt: '2026-12-10T12:10:00.000Z',
		};
		updateModelProfileMock.mockResolvedValueOnce(applyReceipt2);

		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		await waitFor(() => {
			expect(screen.getByTestId('crew-models-undo-banner')).toBeTruthy();
		});

		// Simulate external CLI edit updating the report's saved profile revision
		const modifiedReport = buildPopulatedReport({
			userProfiles: {
				[rec.modelId]: {
					promptWeight: 'lean',
					effort: 'high',
					updatedAt: '2026-12-10T12:15:00.000Z',
				},
			},
		});
		act(() => {
			useCrewStore.setState({ modelEfficacy: modifiedReport });
		});

		fireEvent.click(screen.getByTestId('crew-models-undo-patch-btn'));
		await waitFor(() => {
			expect(
				useNotificationStore
					.getState()
					.toasts.some((t) => t.type === 'error' && t.title === 'Undo Failed')
			).toBe(true);
		});
		// resetModelProfile MUST NOT be called when external edit modified the saved profile
		expect(resetModelProfileMock).not.toHaveBeenCalled();
		expect(screen.queryByTestId('crew-models-undo-banner')).toBeNull();
	});

	it('does not publish Undo banner when workspace scope changes while Apply Patch is in flight', async () => {
		const reportA = buildPopulatedReport();
		const reportB = buildPopulatedReport({
			generatedAtMs: Date.now() + 1000,
			totalRuns: 50,
		});
		const rec = reportA.recommendations[0];
		expect(rec).toBeDefined();

		let resolveApply!: (receipt: CrewModelProfileMutationReceipt) => void;
		const applyPromise = new Promise<CrewModelProfileMutationReceipt>((resolve) => {
			resolveApply = resolve;
		});
		updateModelProfileMock.mockReturnValueOnce(applyPromise);

		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha-11111111',
			selectedPeerId: null,
			modelEfficacy: reportA,
			modelEfficacyDrawer: { kind: 'tuning' },
		});
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// Start Apply Patch in workspace A
		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		expect(updateModelProfileMock).toHaveBeenCalledTimes(1);

		// Switch workspace while Apply is still pending
		act(() => {
			useCrewStore.setState({
				workspaceHash: 'ws-beta-22222222',
				modelEfficacy: reportB,
			});
		});

		// Resolve the earlier Apply after scope already changed
		await act(async () => {
			resolveApply({
				ok: true,
				action: 'update',
				modelKey: rec.modelId,
				profile: {
					promptWeight: 'lean',
					updatedAt: '2026-12-10T12:20:00.000Z',
				},
				previousProfile: null,
				updatedAt: '2026-12-10T12:20:00.000Z',
			});
			await Promise.resolve();
		});

		// Save success notification is still emitted
		await waitFor(() => {
			expect(
				useNotificationStore
					.getState()
					.toasts.some((t) => t.type === 'success' && t.title === 'Harness Profile Updated')
			).toBe(true);
		});

		// Re-open tuning drawer in workspace B: stale Undo banner from workspace A must NOT appear
		act(() => {
			useCrewStore.setState({ modelEfficacyDrawer: { kind: 'tuning' } });
		});
		expect(screen.getByTestId('crew-models-tuning-drawer')).toBeTruthy();
		expect(screen.queryByTestId('crew-models-undo-banner')).toBeNull();
	});

	it('passes expectedUpdatedAt on Undo deletion and surfaces conflict rejection without claiming Profile Restored', async () => {
		const report = buildPopulatedReport({
			userProfiles: {},
		});
		const rec = report.recommendations[0];
		expect(rec).toBeDefined();

		const applyReceipt: CrewModelProfileMutationReceipt = {
			ok: true,
			action: 'update',
			modelKey: rec.modelId,
			profile: {
				promptWeight: 'lean',
				updatedAt: '2026-12-10T12:30:00.000Z',
			},
			previousProfile: null,
			updatedAt: '2026-12-10T12:30:00.000Z',
		};
		const conflictReceipt: CrewModelProfileMutationReceipt = {
			ok: false,
			action: 'reset',
			modelKey: rec.modelId,
			profile: {
				promptWeight: 'lean',
				effort: 'high',
				updatedAt: '2026-12-10T12:31:00.000Z',
			},
			previousProfile: {
				promptWeight: 'lean',
				effort: 'high',
				updatedAt: '2026-12-10T12:31:00.000Z',
			},
			removed: false,
			updatedAt: '2026-12-10T12:31:00.000Z',
			error: 'Profile was modified by another edit',
		};

		updateModelProfileMock.mockResolvedValueOnce(applyReceipt);
		resetModelProfileMock.mockResolvedValueOnce(conflictReceipt);

		useCrewStore.setState({
			modelEfficacy: report,
			modelEfficacyDrawer: { kind: 'tuning' },
		});
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		await waitFor(() => {
			expect(screen.getByTestId('crew-models-undo-banner')).toBeTruthy();
		});

		// Renderer report has NOT refreshed yet, so write boundary receives expectedUpdatedAt and rejects conflict
		fireEvent.click(screen.getByTestId('crew-models-undo-patch-btn'));
		await waitFor(() => {
			expect(resetModelProfileMock).toHaveBeenCalledTimes(1);
		});
		expect(resetModelProfileMock).toHaveBeenCalledWith({
			modelKey: rec.modelId,
			expectedUpdatedAt: '2026-12-10T12:30:00.000Z',
		});

		await waitFor(() => {
			const toasts = useNotificationStore.getState().toasts;
			expect(
				toasts.some(
					(t) =>
						t.type === 'error' &&
						t.title === 'Undo Failed' &&
						/modified by another edit/i.test(t.message)
				)
			).toBe(true);
		});
		expect(useNotificationStore.getState().toasts.some((t) => t.title === 'Profile Restored')).toBe(
			false
		);
		expect(screen.queryByTestId('crew-models-undo-banner')).toBeNull();
	});

	it('hides local model telemetry when a hosted Federation peer is selected and lets the user switch back to Local Host', async () => {
		const localReport = buildPopulatedReport();
		const selectFederationPeerMock = vi.fn().mockResolvedValue(null);
		useCrewStore.setState({
			modelEfficacy: localReport,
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

		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		expect(screen.getByTestId('crew-model-efficacy-view').getAttribute('data-ui-state')).toBe(
			'hosted-unavailable'
		);
		const notice = screen.getByTestId('crew-models-hosted-unavailable');
		expect(notice.textContent).toContain('Model Efficacy is local-only');
		expect(notice.textContent).toContain('studio-mac');
		expect(screen.queryByTestId('crew-models-toolbar')).toBeNull();
		expect(screen.queryByTestId('crew-models-radar-svg')).toBeNull();
		expect(screen.queryByTestId('crew-models-tuning-btn')).toBeNull();

		fireEvent.click(screen.getByTestId('crew-models-switch-local-btn'));
		expect(selectFederationPeerMock).toHaveBeenCalledWith(null);
	});

	it('hides mismatched-filter reports while loading or on error, retains same-filter reports during refresh, and passes displayed expectedUpdatedAt on Apply', async () => {
		const allReport = buildPopulatedReport({
			horizon: 'all',
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha-11111111',
			userProfiles: {
				'claude-sonnet-4-6': {
					promptWeight: 'guided',
					preferSingleBelowSlices: 3,
					boardCeremony: 'full',
					updatedAt: '2026-12-10T11:00:00.000Z',
				},
			},
		});
		const rec = allReport.recommendations.find(
			(r) => r.hasDiff && r.modelId === 'claude-sonnet-4-6'
		)!;
		expect(rec).toBeTruthy();

		// Same-filter refresh keeps report visible while loading
		useCrewStore.setState({
			modelEfficacy: allReport,
			modelEfficacyFilterKey: 'all::domain::grouped::current::ws-alpha-11111111',
			modelEfficacyHorizon: 'all',
			modelEfficacyLens: 'domain',
			modelEfficacyGroupVersions: true,
			workspaceScope: 'current',
			workspaceHash: 'ws-alpha-11111111',
			modelEfficacyLoading: true,
		});
		const { rerender } = render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);
		expect(screen.getByTestId('crew-model-efficacy-view').getAttribute('data-ui-state')).toBe(
			'populated'
		);

		// Apply Patch passes the displayed profile revision as expectedUpdatedAt
		updateModelProfileMock.mockResolvedValueOnce({
			ok: true,
			action: 'update',
			modelKey: rec.modelId,
			profile: { ...rec.patch, updatedAt: '2026-12-10T12:05:00.000Z' },
			previousProfile: allReport.userProfiles[rec.modelId],
			updatedAt: '2026-12-10T12:05:00.000Z',
		});
		useCrewStore.setState({ modelEfficacyLoading: false });
		fireEvent.click(screen.getByTestId('crew-models-tuning-btn'));
		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		await waitFor(() => {
			expect(updateModelProfileMock).toHaveBeenCalledWith({
				modelKey: rec.modelId,
				patch: rec.patch,
				expectedUpdatedAt: '2026-12-10T11:00:00.000Z',
			});
		});

		// Switching horizon to 1W hides the mismatched All report while loading and disables Tuning
		act(() => {
			useCrewStore.setState({
				modelEfficacyHorizon: '1w',
				modelEfficacyLoading: true,
				modelEfficacyError: null,
			});
		});
		rerender(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);
		expect(screen.getByTestId('crew-model-efficacy-view').getAttribute('data-ui-state')).toBe(
			'loading'
		);
		expect(screen.queryByTestId('crew-models-tuning-drawer')).toBeNull();
		expect((screen.getByTestId('crew-models-tuning-btn') as HTMLButtonElement).disabled).toBe(true);

		// If 1W request fails, show error state instead of falling back to stale All report
		act(() => {
			useCrewStore.setState({
				modelEfficacyLoading: false,
				modelEfficacyError: '1W query failed',
			});
		});
		rerender(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);
		expect(screen.getByTestId('crew-model-efficacy-view').getAttribute('data-ui-state')).toBe(
			'error'
		);
		expect(screen.getByTestId('crew-models-state-error').textContent).toContain('1W query failed');
	});

	it('formats strict promptWeight and resolves inherited global default profiles cleanly across Quick Pick, Evidence, and Tuning drawers', async () => {
		expect(formatPromptWeightLabel('auto')).toBe('Auto');
		expect(formatPromptWeightLabel('lean')).toBe('Lean');
		expect(formatPromptWeightLabel('guided')).toBe('Guided');
		expect(formatPromptWeightLabel('strict')).toBe('Strict');
		expect(getPromptWeightDescription('strict')).toContain('<= 1');

		const strictDefaultReport = buildPopulatedReport({
			userProfiles: {
				default: {
					promptWeight: 'strict',
					preferSingleBelowSlices: 1,
					boardCeremony: 'full',
					updatedAt: '2026-12-12T10:00:00.000Z',
				},
			},
		});

		// Inject a strict promptWeight run receipt on claude-sonnet-4-6 so receipt formatting is verified too
		const sonnetCell = strictDefaultReport.byModel.find((m) => m.key === 'claude-sonnet-4-6');
		expect(sonnetCell).toBeTruthy();
		if (sonnetCell && sonnetCell.overall.runs.length > 0) {
			sonnetCell.overall.runs[0] = {
				...sonnetCell.overall.runs[0],
				promptWeight: 'strict',
			};
		}

		// Pure resolver inherits default profile without poisoning model-specific updatedAt
		const resolved = resolveEffectiveModelProfile(
			strictDefaultReport.userProfiles,
			'claude-sonnet-4-6',
			'claude-sonnet'
		);
		expect(resolved.hasInheritedDefault).toBe(true);
		expect(resolved.hasDirectOverride).toBe(false);
		expect(resolved.effectiveProfile.promptWeight).toBe('strict');
		expect(resolved.effectiveProfile.preferSingleBelowSlices).toBe(1);
		expect(resolved.effectiveProfile.updatedAt).toBeUndefined();

		// Quick Pick inherits global default strict profile (single-slice threshold <= 1)
		const quickPick = computeQuickPickRecommendation(strictDefaultReport, 'all', 'quality');
		expect(quickPick).toBeTruthy();
		expect(quickPick?.promptWeight).toBe('strict');
		expect(quickPick?.inheritedDefault).toBe(true);
		expect(quickPick?.topology).toContain('strict');
		expect(quickPick?.topology).toContain('<= 1');

		useCrewStore.setState({ modelEfficacy: strictDefaultReport });
		render(<CrewModelEfficacyView theme={mockTheme} colorBlindMode={false} />);

		// Expanded Quick Pick reflects inherited default profile
		fireEvent.click(screen.getByTestId('crew-models-quickpick-toggle'));
		expect(screen.getByTestId('crew-models-quickpick-verdict').textContent).toContain(
			'Inherited from default profile (Strict)'
		);

		// Cell Evidence Drawer shows inherited default profile badge & Strict receipt badge
		fireEvent.click(screen.getByTestId('crew-models-capability-card-claude-sonnet-4-6'));
		fireEvent.click(screen.getByTestId('crew-models-diverging-all-runs-btn'));
		const evidenceDrawer = screen.getByTestId('crew-models-evidence-drawer');
		const profileBadge = within(evidenceDrawer).getByTestId('crew-models-evidence-profile-badge');
		expect(profileBadge.textContent).toContain('Prompt: Strict');
		expect(profileBadge.textContent).toContain('single-slice <= 1');
		expect(profileBadge.textContent).toContain('Inherited from default');
		expect(within(evidenceDrawer).getByTestId('crew-models-receipts-list').textContent).toContain(
			'Strict'
		);

		// Open Tuning Drawer: Active model-profiles.json must display global default badge, never "none"
		fireEvent.click(screen.getByTestId('crew-models-tuning-btn'));
		const tuningDrawer = screen.getByTestId('crew-models-tuning-drawer');
		const activeProfilesBox = within(tuningDrawer).getByTestId('crew-models-active-profiles');
		expect(activeProfilesBox.textContent).not.toContain('No custom model profile overrides');
		expect(
			within(activeProfilesBox).getByTestId('crew-models-default-profile-badge').textContent
		).toContain('Global default profile active');
		expect(
			within(activeProfilesBox).getByTestId('crew-models-default-profile-badge').textContent
		).toContain('Prompt: Strict');

		// Tuning diffs reflect inherited default promptWeight instead of claiming "default"
		const firstRec = strictDefaultReport.recommendations.find((r) => r.patch.promptWeight);
		if (firstRec) {
			const diffBox = screen.getByTestId(`crew-models-diff-${firstRec.id}`);
			expect(diffBox.textContent).toContain('- "promptWeight": "strict" /* inherited default */');
		}

		// Quick Prompt Weight editor lists all 4 canonical weights including strict & applies strict patch
		const weightSelect = within(tuningDrawer).getByTestId(
			'crew-models-prompt-weight-select'
		) as HTMLSelectElement;
		const optionValues = Array.from(weightSelect.options).map((o) => o.value);
		expect(optionValues).toEqual(['auto', 'lean', 'guided', 'strict']);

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

		fireEvent.change(within(tuningDrawer).getByTestId('crew-models-prompt-weight-target'), {
			target: { value: 'default' },
		});
		fireEvent.change(weightSelect, { target: { value: 'strict' } });
		fireEvent.click(within(tuningDrawer).getByTestId('crew-models-prompt-weight-apply-btn'));

		await waitFor(() => {
			expect(updateModelProfileMock).toHaveBeenCalledWith({
				modelKey: 'default',
				patch: {
					promptWeight: 'strict',
					preferSingleBelowSlices: 1,
					boardCeremony: 'full',
				},
				expectedUpdatedAt: '2026-12-12T10:00:00.000Z',
			});
		});
	});

	it('CrewModelOrchestrationView passes cohort bucketId on shootout marker click and keyboard activation and resolves cohort cells', async () => {
		const { CrewModelOrchestrationView, resolveTopologyCohortCell } =
			await import('../../../../renderer/components/Crew/CrewModelOrchestrationView');
		const report = buildPopulatedReport();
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

		const singlePt = screen.getByTestId('crew-models-dumbbell-pt-claude-sonnet-4-6-single');
		const fmLeanPt = screen.getByTestId('crew-models-dumbbell-pt-claude-sonnet-4-6-fm-lean');

		fireEvent.click(singlePt);
		expect(onSelectCell).toHaveBeenLastCalledWith('claude-sonnet-4-6', 'single-freehand');

		fireEvent.keyDown(fmLeanPt, { key: 'Enter' });
		expect(onSelectCell).toHaveBeenLastCalledWith('claude-sonnet-4-6', 'flashmob-lean');

		const resolvedSingle = resolveTopologyCohortCell(
			report,
			'claude-sonnet-4-6',
			'single-freehand'
		);
		expect(resolvedSingle?.label).toBe('Single');
		expect(resolvedSingle?.cell.bucketId).toBe('single-freehand');

		const resolvedFmLean = resolveTopologyCohortCell(report, 'claude-sonnet-4-6', 'flashmob-lean');
		expect(resolvedFmLean?.label).toBe('FlashMob-Lean');
		expect(resolvedFmLean?.cell.bucketId).toBe('flashmob-lean');
	});
});
