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
} from '../../../../renderer/components/Crew/CrewModelEfficacyView';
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

		// Click claude-sonnet-4-6 card to open Evidence Drawer
		fireEvent.click(screen.getByTestId('crew-models-card-claude-sonnet-4-6'));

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

		// Apply Patch calls updateModelProfile and enables Undo restore
		fireEvent.click(screen.getByTestId(`crew-models-apply-patch-${rec.id}`));
		await waitFor(() => {
			expect(updateModelProfileMock).toHaveBeenCalledWith({
				modelKey: rec.modelId,
				patch: rec.patch,
			});
		});
		expect(screen.getByTestId('crew-models-undo-banner')).toBeTruthy();

		// Undo restores previousProfile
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

	it('enforces zero hardcoded hex colors and zero dangerouslySetInnerHTML in CrewModelEfficacyView source', () => {
		const srcPath = path.resolve(
			process.cwd(),
			'src/renderer/components/Crew/CrewModelEfficacyView.tsx'
		);
		const source = fs.readFileSync(srcPath, 'utf8');
		expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
		expect(source).not.toContain('dangerouslySetInnerHTML');
	});
});
