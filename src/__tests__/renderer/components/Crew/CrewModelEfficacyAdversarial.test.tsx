/**
 * @vitest-environment jsdom
 *
 * Adversarial Security, Full 20-Theme Contrast, XSS/Bidi/DLP, Trust-Boundary,
 * Scale & Data-Honesty Regression Suite for Crew HQ Model Efficacy (ME-05-01).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { THEMES } from '../../../../shared/themes';
import {
	AA_CONTRAST,
	contrastRatio,
	readableTextOn,
	transparentize,
} from '../../../../shared/colorContrast';
import { getColorBlindHeatmapColor } from '../../../../renderer/constants/colorblindPalettes';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../../../shared/crew/constants';
import {
	CREW_AGENT_BLOCKED_WS_ACTIONS,
	CREW_IPC_CHANNELS,
	CREW_WS_RESULT_TYPE,
} from '../../../../shared/crew/ipc';
import type { CrewModelEfficacyReport, CrewModelRunRecord } from '../../../../shared/crew/types';
import {
	getCrewPersonaTokens,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
} from '../../../../renderer/components/Crew/crewTheme';
import {
	getCrewModelSeriesColor,
	getCrewProviderVisual,
} from '../../../../renderer/components/Crew/crewModelVisuals';
import { CrewModelEfficacyView } from '../../../../renderer/components/Crew/CrewModelEfficacyView';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { computeModelEfficacyReport } from '../../../../main/crew/model-efficacy-engine';
import {
	readCrewModelRuns,
	readUserModelProfiles,
	resetUserModelProfile,
	validateModelProfilePatch,
	writeUserModelProfilePatch,
} from '../../../../main/crew/ingestors/model-efficacy-reader';
import { CrewService, setCrewService } from '../../../../main/crew/crew-service';
import { hostCallerRuns } from '../../../../main/agent-run/caller-identity';
import { handleCrewCommand } from '../../../../main/web-server/handlers/messageHandlers/crew';
import type {
	MessageHandlerContext,
	WebClient,
} from '../../../../main/web-server/handlers/messageHandlers/types';
import { isRemoteMethodAllowed } from '../../../../main/web-server/handlers/bridgeDenyList';
import { runOfflineCrewAction } from '../../../../cli/commands/crew';

const { settingsData } = vi.hoisted(() => ({
	settingsData: new Map<string, unknown>([['encoreFeatures', { crew: true }]]),
}));

vi.mock('../../../../main/stores', () => ({
	getSettingsStore: () => ({
		get: (key: string) => settingsData.get(key),
		set: (key: string, value: unknown) => {
			settingsData.set(key, value);
		},
	}),
	getSessionsStore: () => ({ get: () => [], set: () => {} }),
}));

const ALL_THEMES = Object.values(THEMES);
const BUILTIN_PERSONA_IDS = CREW_BUILTIN_PERSONA_CATALOG.map((p) => p.id);
const NOW_MS = Date.parse('2026-12-10T12:00:00.000Z');

// Construct synthetic secrets via concatenation so static secret scanners never
// misclassify adversarial test fixtures as real credentials.
const SYNTHETIC_ANTHROPIC_KEY = [
	'sk',
	'ant',
	'api03',
	'FakeFixtureSecretToken0123456789abcdef',
].join('-');
const SYNTHETIC_GOOGLE_KEY = ['AIza', 'SyFakeFixtureKey0123456789abcdefghi'].join('');

const LEGACY_26_COL_DDL = `
CREATE TABLE model_runs (
	run_id TEXT PRIMARY KEY NOT NULL,
	recorded_at TEXT NOT NULL,
	model_id TEXT NOT NULL,
	model_family TEXT NOT NULL,
	model_version TEXT NOT NULL,
	provider TEXT NOT NULL,
	tier TEXT NOT NULL,
	harness TEXT NOT NULL,
	task_type TEXT NOT NULL,
	topology TEXT NOT NULL,
	prompt_weight TEXT NOT NULL,
	slice_count INTEGER NOT NULL,
	success INTEGER NOT NULL,
	first_pass INTEGER NOT NULL,
	score REAL NOT NULL,
	checks_passed INTEGER NOT NULL,
	checks_total INTEGER NOT NULL,
	vvu REAL NOT NULL,
	retries INTEGER NOT NULL,
	rejections INTEGER NOT NULL,
	wall_clock_ms INTEGER NOT NULL,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	cached_tokens INTEGER NOT NULL,
	cost_usd REAL NOT NULL,
	notes TEXT NOT NULL
);
`;

function makeRun(overrides: Partial<CrewModelRunRecord> = {}): CrewModelRunRecord {
	const recordedAt = overrides.recordedAt ?? '2026-12-10T10:00:00.000Z';
	return {
		runId: overrides.runId ?? `mr-adv-${Math.random().toString(36).slice(2, 10)}`,
		recordedAt,
		recordedAtMs: overrides.recordedAtMs ?? Date.parse(recordedAt),
		modelId: overrides.modelId ?? 'claude-sonnet-4-6',
		modelFamily: overrides.modelFamily ?? 'claude-sonnet',
		modelVersion: overrides.modelVersion ?? '4.6',
		provider: overrides.provider ?? 'anthropic',
		tier: overrides.tier ?? 'frontier',
		harness: overrides.harness ?? 'claude',
		taskType: overrides.taskType ?? 'single-slice-bugfix',
		topology: overrides.topology ?? 'single-freehand',
		promptWeight: overrides.promptWeight ?? 'lean',
		sliceCount: overrides.sliceCount ?? 1,
		success: overrides.success ?? true,
		firstPass: overrides.firstPass ?? true,
		score: overrides.score ?? 96,
		checksPassed: overrides.checksPassed ?? 8,
		checksTotal: overrides.checksTotal ?? 8,
		vvu: overrides.vvu ?? 2.4,
		retries: overrides.retries ?? 0,
		rejections: overrides.rejections ?? 0,
		wallClockMs: overrides.wallClockMs ?? 65_000,
		inputTokens: overrides.inputTokens ?? 18_000,
		outputTokens: overrides.outputTokens ?? 3_200,
		cachedTokens: overrides.cachedTokens ?? 9_000,
		costUsd: overrides.costUsd ?? 0.28,
		notes: overrides.notes ?? 'clean adversarial fixture run',
		pricingKnown: overrides.pricingKnown ?? true,
		tokensKnown: overrides.tokensKnown ?? true,
		outcome: overrides.outcome ?? 'passed',
		timedOut: overrides.timedOut ?? false,
		failureReason: overrides.failureReason ?? '',
		taskLabel: overrides.taskLabel ?? 'Fixture slice',
		benchmarkId: overrides.benchmarkId ?? 'bench-adv',
		personaId: overrides.personaId ?? 'neckbeard',
		lane: overrides.lane ?? 'implement',
		modelFallback: overrides.modelFallback ?? false,
		workDomain: overrides.workDomain ?? 'software-dev',
	};
}

function buildScaleRuns(count: number): CrewModelRunRecord[] {
	const models = [
		{
			modelId: 'claude-fable-5-2',
			modelFamily: 'claude-fable',
			versions: ['5.2', 'claude-fable-5-2'],
			provider: 'anthropic',
			tier: 'frontier',
			harness: 'claude',
			pricingKnown: true,
		},
		{
			modelId: 'gpt-5-codex',
			modelFamily: 'gpt-5',
			versions: ['5.4', '5.4-preview'],
			provider: 'openai',
			tier: 'frontier',
			harness: 'codex',
			pricingKnown: true,
		},
		{
			modelId: 'qwen3-coder-32b',
			modelFamily: 'qwen3',
			versions: ['32b'],
			provider: 'local',
			tier: 'local',
			harness: 'ollama',
			pricingKnown: false,
		},
		{
			modelId: 'timeout-trap-v1',
			modelFamily: 'timeout-trap',
			versions: ['1.0'],
			provider: 'xai',
			tier: 'experimental',
			harness: 'xai',
			pricingKnown: true,
		},
	];
	const domains = [
		'software-dev',
		'ui-ux',
		'security',
		'architecture',
		'marketing',
		'research',
		'ops-docs',
		'domaincraft-quant',
		'unclassified',
	];
	const taskTypes = [
		'single-slice-bugfix',
		'single-slice-feature',
		'multi-slice-feature',
		'security-audit',
		'refactor',
		'ux-polish',
		'research',
		'custom',
	];
	const topologies = ['single-freehand', 'flashmob-lean', 'flashmob-guided'];

	const out: CrewModelRunRecord[] = [];
	for (let i = 0; i < count; i += 1) {
		const m = models[i % models.length];
		const isTimeoutModel = m.modelId === 'timeout-trap-v1';
		const isUnpriced = !m.pricingKnown;
		const passed = isTimeoutModel ? false : i % 5 !== 0;
		const timedOut = isTimeoutModel || (!passed && i % 10 === 0);
		const firstPass = passed && i % 3 !== 0;
		const recordedAtMs = NOW_MS - (i + 1) * 60_000;
		out.push(
			makeRun({
				runId: `scale-${count}-${i}`,
				recordedAt: new Date(recordedAtMs).toISOString(),
				recordedAtMs,
				modelId: m.modelId,
				modelFamily: m.modelFamily,
				modelVersion: m.versions[Math.floor(i / models.length) % m.versions.length],
				provider: m.provider,
				tier: m.tier,
				harness: m.harness,
				workDomain: domains[i % domains.length],
				taskType: taskTypes[i % taskTypes.length],
				topology: topologies[i % topologies.length],
				promptWeight: i % 2 === 0 ? 'lean' : 'guided',
				sliceCount: (i % 6) + 1,
				success: passed,
				firstPass,
				outcome: timedOut ? 'timeout' : passed ? 'passed' : 'failed',
				timedOut,
				score: isTimeoutModel ? 100 : passed ? 92 + (i % 8) : 45,
				vvu: passed ? 2.2 : 0,
				retries: passed && !firstPass ? 1 : 0,
				wallClockMs: timedOut ? 360_000 : 48_000 + (i % 7) * 14_000,
				costUsd: isUnpriced ? 0 : 0.14 + (i % 5) * 0.09,
				pricingKnown: !isUnpriced,
				tokensKnown: !isUnpriced,
				failureReason: timedOut ? 'timeout (exit=143)' : passed ? '' : 'checks_failed',
				notes: `Scale fixture #${i} domain=${domains[i % domains.length]}`,
			})
		);
	}
	return out;
}

describe('ME-05-01: Model Efficacy Adversarial Security, Contrast, Data-Honesty & Scale Suite', () => {
	const activeServices: CrewService[] = [];
	const tempDirs: string[] = [];

	beforeEach(() => {
		settingsData.set('encoreFeatures', { crew: true });
		useCrewStore.setState({
			activeTab: 'models',
			modelEfficacy: null,
			modelEfficacyLoading: false,
			modelEfficacyError: null,
			modelEfficacyLens: 'domain',
			modelEfficacySubView: 'profiles',
			modelEfficacyGroupVersions: true,
			modelEfficacyHorizon: 'all',
			modelEfficacySelectedCell: null,
			modelEfficacyDrawerMode: 'closed',
			modelEfficacyProfileBusy: false,
		});
	});

	afterEach(() => {
		for (const svc of activeServices.splice(0)) {
			try {
				svc.stopAll();
			} catch {
				// Best-effort cleanup
			}
		}
		setCrewService(null);
		vi.restoreAllMocks();
		for (const dir of tempDirs.splice(0)) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup
			}
		}
		delete (window as unknown as Record<string, unknown>).__CREW_XSS__;
	});

	// -----------------------------------------------------------------------
	// 1. Static Guardrail Scan across EVERY CrewModel*.tsx + crewModelVisuals.tsx
	// -----------------------------------------------------------------------

	it('Static Guardrail: 0 hardcoded hexes, 0 raw HTML sinks, 0 bare outline-none, 0 un-gated animate-spin/pulse, and 0 em/en dashes', () => {
		const crewDir = path.resolve(process.cwd(), 'src/renderer/components/Crew');
		const modelFiles = fs
			.readdirSync(crewDir)
			.filter((name) => /^CrewModel.*\.tsx$|^crewModelVisuals\.tsx$/.test(name))
			.sort();

		expect(modelFiles.length).toBeGreaterThanOrEqual(7);

		for (const filename of modelFiles) {
			const fullPath = path.join(crewDir, filename);
			const source = fs.readFileSync(fullPath, 'utf8');
			const lines = source.split('\n');

			expect(source, `${filename}: hardcoded hex color`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
			expect(source, `${filename}: dangerouslySetInnerHTML`).not.toContain(
				'dangerouslySetInnerHTML'
			);
			expect(source, `${filename}: innerHTML`).not.toMatch(/\binnerHTML\b/);
			expect(source, `${filename}: em-dash or en-dash`).not.toMatch(/[\u2013\u2014]/);

			lines.forEach((line, idx) => {
				if (/\boutline-none\b/.test(line)) {
					expect(
						line,
						`${filename}:${idx + 1} bare outline-none must pair with focus-visible`
					).toMatch(/focus-visible/);
				}
				if (/\banimate-(?:spin|pulse)\b/.test(line)) {
					expect(
						line,
						`${filename}:${idx + 1} animate-spin/pulse must be gated by motion-safe:`
					).toMatch(/motion-safe:animate-(?:spin|pulse)\b/);
				}
			});
		}
	});

	// -----------------------------------------------------------------------
	// 2. Full 20-Theme WCAG AA (>= 4.5:1) Contrast Proof
	// -----------------------------------------------------------------------

	it('Full 20-Theme Contrast Proof: all text, pill, badge, matrix cell, and persona tokens clear WCAG AA >= 4.5:1 in normal and colorBlindMode', () => {
		expect(ALL_THEMES.length).toBeGreaterThanOrEqual(20);
		expect(ALL_THEMES.some((t) => t.id === 'dracula')).toBe(true);
		expect(ALL_THEMES.some((t) => t.id === 'github-light')).toBe(true);
		expect(ALL_THEMES.some((t) => t.id === 'solarized-light')).toBe(true);

		const semanticTones = ['success', 'warning', 'error', 'accent'] as const;
		const providers = ['anthropic', 'openai', 'google', 'xai', 'local'] as const;

		for (const theme of ALL_THEMES) {
			for (const colorBlindMode of [false, true]) {
				const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);
				const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);

				// Primary CTA pill text on accent fill
				const primaryBtnText = readableTextOn(theme.colors.bgMain, [accentColor], AA_CONTRAST);
				expect(
					contrastRatio(primaryBtnText, accentColor),
					`${theme.id} cb=${colorBlindMode} primaryBtnText on accentColor`
				).toBeGreaterThanOrEqual(AA_CONTRAST);

				// SVG axis / subtle label text on bgMain & bgSidebar
				const svgDimText = readableTextOn(
					theme.colors.textDim,
					[theme.colors.bgMain, theme.colors.bgSidebar],
					AA_CONTRAST
				);
				expect(
					contrastRatio(svgDimText, theme.colors.bgMain),
					`${theme.id} cb=${colorBlindMode} svgDimText on bgMain`
				).toBeGreaterThanOrEqual(AA_CONTRAST);
				expect(
					contrastRatio(svgDimText, theme.colors.bgSidebar),
					`${theme.id} cb=${colorBlindMode} svgDimText on bgSidebar`
				).toBeGreaterThanOrEqual(AA_CONTRAST);

				// Semantic tones across bgMain, bgSidebar, bgActivity, and 14%/16%/18% pill tints
				for (const tone of semanticTones) {
					const raw = getCrewSemanticColor(tone, theme, colorBlindMode);
					const text = getCrewSemanticTextColor(tone, theme, colorBlindMode);
					for (const surface of [
						theme.colors.bgMain,
						theme.colors.bgSidebar,
						theme.colors.bgActivity,
					]) {
						expect(
							contrastRatio(text, surface),
							`${theme.id} cb=${colorBlindMode} ${tone} on surface`
						).toBeGreaterThanOrEqual(AA_CONTRAST);
					}
					for (const alpha of [0.14, 0.16, 0.18]) {
						const tint = transparentize(raw, theme.colors.bgMain, alpha);
						expect(
							contrastRatio(text, tint),
							`${theme.id} cb=${colorBlindMode} ${tone} on tint(${alpha})`
						).toBeGreaterThanOrEqual(AA_CONTRAST);
					}
				}

				// Matrix heatmap cell surfaces (normal semantic tints & colorblind 5-step palette)
				const cellBackgrounds: string[] = colorBlindMode
					? [0, 1, 2, 3, 4].map((level) =>
							transparentize(getColorBlindHeatmapColor(level), theme.colors.bgMain, 0.28)
						)
					: semanticTones.map((tone) =>
							transparentize(getCrewSemanticColor(tone, theme, false), theme.colors.bgMain, 0.18)
						);
				for (const bg of cellBackgrounds) {
					const fg = readableTextOn(theme.colors.textMain, [bg], AA_CONTRAST);
					const meta = readableTextOn(theme.colors.textDim, [bg], AA_CONTRAST);
					const warn = readableTextOn(errorColor, [bg], AA_CONTRAST);
					const crown = readableTextOn(accentColor, [bg], AA_CONTRAST);
					expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_CONTRAST);
					expect(contrastRatio(meta, bg)).toBeGreaterThanOrEqual(AA_CONTRAST);
					expect(contrastRatio(warn, bg)).toBeGreaterThanOrEqual(AA_CONTRAST);
					expect(contrastRatio(crown, bg)).toBeGreaterThanOrEqual(AA_CONTRAST);
				}

				// Provider visuals have distinct shapes and valid readable overlay pills
				const seenShapes = new Set<string>();
				for (let idx = 0; idx < providers.length; idx += 1) {
					const vis = getCrewProviderVisual(providers[idx], theme, colorBlindMode);
					seenShapes.add(vis.shape);
					const seriesColor = getCrewModelSeriesColor(idx, theme, colorBlindMode);
					const chipTint = transparentize(seriesColor, theme.colors.bgMain, 0.16);
					const chipText = readableTextOn(theme.colors.textMain, [chipTint], AA_CONTRAST);
					expect(contrastRatio(chipText, chipTint)).toBeGreaterThanOrEqual(AA_CONTRAST);
				}
				expect(seenShapes.size).toBe(5);

				// All 15 built-in Crew persona tokens (Persona Lanes view)
				for (const personaId of BUILTIN_PERSONA_IDS) {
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
	});

	// -----------------------------------------------------------------------
	// 3. XSS / Bidi / DLP Injection Proof (CrewService -> CrewModelEfficacyView)
	// -----------------------------------------------------------------------

	it('XSS / Bidi / DLP Injection Proof: redacts sk-ant-... & AIza... secrets, strips U+202E bidi, and renders hostile HTML strictly as plain text', () => {
		const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-me-adv-xss-'));
		tempDirs.push(tempRoot);
		const configDir = path.join(tempRoot, 'crew-config');
		const telemetryDir = path.join(configDir, 'telemetry');
		const workspaceDir = path.join(tempRoot, 'workspace');
		fs.mkdirSync(telemetryDir, { recursive: true });
		fs.mkdirSync(workspaceDir, { recursive: true });

		const hostileNotes = [
			'<script>window.__CREW_XSS__=1</script>',
			'<img src=x onerror="window.__CREW_XSS__=2">',
			`bidi\u202Eoverride`,
			`anthropic=${SYNTHETIC_ANTHROPIC_KEY}`,
			`google=${SYNTHETIC_GOOGLE_KEY}`,
			'CUI//RESTRICTED-PAYLOAD',
		].join(' ');

		const hostileFailureReason = `<svg onload="window.__CREW_XSS__=3">fail\u202E ${SYNTHETIC_ANTHROPIC_KEY}`;
		const hostileModelId = `<script>alert(1)</script>evil\u202E-model-1`;
		const hostileWorkDomain = `<img src=x onerror=alert(1)>domaincraft\u202E-quant`;

		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify({
				schema: 'crew-flashmob.model-runs.v1',
				runs: [
					{
						run_id: 'mr-hostile-1',
						recorded_at: new Date(NOW_MS - 120_000).toISOString(),
						model_id: hostileModelId,
						model_family: 'evil-family',
						model_version: '1.0',
						provider: 'anthropic',
						tier: 'frontier',
						harness: 'claude',
						task_type: 'security-audit',
						topology: 'single-freehand',
						prompt_weight: 'lean',
						slice_count: 1,
						success: 0,
						first_pass: 0,
						score: 100,
						checks_passed: 5,
						checks_total: 5,
						vvu: 0,
						retries: 1,
						rejections: 1,
						wall_clock_ms: 360_000,
						input_tokens: 10_000,
						output_tokens: 2_000,
						cached_tokens: 1_000,
						cost_usd: 0.45,
						pricing_known: 1,
						tokens_known: 1,
						outcome: 'timeout',
						timed_out: 1,
						failure_reason: hostileFailureReason,
						task_label: `<b onmouseover="window.__CREW_XSS__=4">Audit\u202E ${SYNTHETIC_GOOGLE_KEY}</b>`,
						work_domain: hostileWorkDomain,
						notes: hostileNotes,
					},
					{
						run_id: 'mr-safe-1',
						recorded_at: new Date(NOW_MS - 60_000).toISOString(),
						model_id: 'claude-sonnet-4-6',
						model_family: 'claude-sonnet',
						model_version: '4.6',
						provider: 'anthropic',
						tier: 'frontier',
						harness: 'claude',
						task_type: 'single-slice-bugfix',
						topology: 'single-freehand',
						prompt_weight: 'lean',
						slice_count: 1,
						success: 1,
						first_pass: 1,
						score: 98,
						checks_passed: 8,
						checks_total: 8,
						vvu: 2.5,
						retries: 0,
						rejections: 0,
						wall_clock_ms: 55_000,
						input_tokens: 12_000,
						output_tokens: 2_400,
						cached_tokens: 6_000,
						cost_usd: 0.22,
						pricing_known: 1,
						tokens_known: 1,
						outcome: 'passed',
						timed_out: 0,
						work_domain: 'software-dev',
						notes: `Verified with ${SYNTHETIC_GOOGLE_KEY} and ${SYNTHETIC_ANTHROPIC_KEY}`,
					},
				],
			}),
			'utf8'
		);

		const service = new CrewService({
			settingsStore: {
				get: (k) => settingsData.get(k),
				set: (k, v) => settingsData.set(k, v),
			},
			cacheDbPath: path.join(tempRoot, 'crew-cache.sqlite'),
			configDirOverride: configDir,
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			now: () => NOW_MS,
		});
		activeServices.push(service);

		const report = service.getModelEfficacyReport({ workspaceScope: 'all', lens: 'domain' });
		const serialized = JSON.stringify(report);

		// Secrets, regulated markings, and bidi overrides MUST be scrubbed before leaving CrewService
		expect(serialized).not.toContain(SYNTHETIC_ANTHROPIC_KEY);
		expect(serialized).not.toContain(SYNTHETIC_GOOGLE_KEY);
		expect(serialized).not.toContain('RESTRICTED-PAYLOAD');
		expect(serialized).not.toContain('\u202E');
		expect(serialized).toContain('[REDACTED_API_KEY]');
		expect(serialized).toContain('[REDACTED_REGULATED]');
		expect(report.enclaveNotice).toBe(
			'All Workspaces (commercial compartment only; regulated enclaves excluded)'
		);

		// Render across ALL 5 sub-views + Cell Evidence Drawer on the hostile run
		const hostileCell = Object.values(report.cells).find((c) =>
			c.runs.some((r) => r.runId === 'mr-hostile-1')
		);
		expect(hostileCell).toBeDefined();

		for (const subView of ['profiles', 'worktypes', 'matrix', 'efficiency', 'ops'] as const) {
			useCrewStore.setState({
				modelEfficacy: report,
				modelEfficacySubView: subView,
				modelEfficacySelectedCell: {
					modelKey: hostileCell!.modelKey,
					bucketId: hostileCell!.bucketId,
				},
				modelEfficacyDrawerMode: 'cell',
			});

			const { container, unmount } = render(
				<CrewModelEfficacyView theme={THEMES.dracula} colorBlindMode={false} />
			);

			expect(container.querySelectorAll('script').length).toBe(0);
			expect(container.querySelectorAll('[onerror], [onload], [onmouseover]').length).toBe(0);
			expect((window as unknown as Record<string, unknown>).__CREW_XSS__).toBeUndefined();

			const renderedText = container.textContent ?? '';
			expect(renderedText).not.toContain(SYNTHETIC_ANTHROPIC_KEY);
			expect(renderedText).not.toContain(SYNTHETIC_GOOGLE_KEY);
			expect(renderedText).not.toContain('RESTRICTED-PAYLOAD');
			expect(renderedText).not.toContain('\u202E');

			unmount();
		}
	});

	// -----------------------------------------------------------------------
	// 4. Trust-Boundary Proof (Symlinks, Key/Patch Validation, Agent WS & CLI)
	// -----------------------------------------------------------------------

	it('Trust-Boundary Proof: symlinks, invalid modelKey, out-of-range preferSingleBelowSlices, and agent-spawned WS/CLI mutations all fail closed', async () => {
		const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-me-adv-trust-'));
		tempDirs.push(tempRoot);
		const configDir = path.join(tempRoot, 'crew-config');
		const telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });

		// 4a. Symlinked crew-hq.sqlite fails closed
		const outsideDbPath = path.join(tempRoot, 'outside.sqlite');
		const db = new Database(outsideDbPath);
		db.exec(LEGACY_26_COL_DDL);
		db.close();
		const linkedDbPath = path.join(telemetryDir, 'crew-hq.sqlite');
		fs.symlinkSync(outsideDbPath, linkedDbPath);

		const dbSnap = readCrewModelRuns(configDir);
		expect(dbSnap.status).toBe('unsafe_path');
		expect(dbSnap.runs).toEqual([]);
		fs.unlinkSync(linkedDbPath);

		// 4b. Symlinked model-profiles.json fails closed on read, write, and reset
		const outsideProfiles = path.join(tempRoot, 'outside-profiles.json');
		fs.writeFileSync(outsideProfiles, JSON.stringify({ profiles: {} }), 'utf8');
		const linkedProfiles = path.join(configDir, 'model-profiles.json');
		fs.symlinkSync(outsideProfiles, linkedProfiles);

		expect(readUserModelProfiles(configDir).status).toBe('unsafe_path');
		expect(() =>
			writeUserModelProfilePatch(configDir, 'claude-sonnet-4-6', { promptWeight: 'lean' })
		).toThrow(/symlink|unsafe/i);
		expect(() => resetUserModelProfile(configDir, 'claude-sonnet-4-6')).toThrow(/symlink|unsafe/i);
		fs.unlinkSync(linkedProfiles);

		// 4c. Invalid modelKey & out-of-range preferSingleBelowSlices (0..12) fail closed
		for (const badKey of [
			'',
			'../escape',
			'-leading',
			'foo..bar',
			'a'.repeat(81),
			'bad\\key',
			'bad key',
			'bad$key',
		]) {
			expect(() => writeUserModelProfilePatch(configDir, badKey, { promptWeight: 'lean' })).toThrow(
				/Invalid model profile key/i
			);
			expect(() => resetUserModelProfile(configDir, badKey)).toThrow(/Invalid model profile key/i);
		}
		for (const badSlices of [-1, -5, 13, 99, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => validateModelProfilePatch({ preferSingleBelowSlices: badSlices })).toThrow(
				/preferSingleBelowSlices/i
			);
		}

		// 4d. Static IPC / WS / Bridge trust-boundary invariants
		expect(CREW_AGENT_BLOCKED_WS_ACTIONS).toContain('modelProfileUpdate');
		expect(CREW_AGENT_BLOCKED_WS_ACTIONS).toContain('modelProfileReset');
		expect(isRemoteMethodAllowed(CREW_IPC_CHANNELS.modelProfileUpdate)).toBe(false);
		expect(isRemoteMethodAllowed(CREW_IPC_CHANNELS.modelProfileReset)).toBe(false);

		// 4e. Agent-spawned WS mutation calls fail closed with 403 POLICY_DENIED
		const service = new CrewService({
			settingsStore: {
				get: (k) => settingsData.get(k),
				set: (k, v) => settingsData.set(k, v),
			},
			cacheDbPath: path.join(tempRoot, 'crew-cache.sqlite'),
			configDirOverride: configDir,
			watchLedgerWal: false,
			now: () => NOW_MS,
		});
		activeServices.push(service);
		setCrewService(service);

		const sentPayloads: Record<string, unknown>[] = [];
		const ctx = {
			send: (_client: WebClient, payload: Record<string, unknown>) => {
				sentPayloads.push(payload);
			},
		} as unknown as MessageHandlerContext;

		const agentCliClient: WebClient = {
			socket: {} as WebClient['socket'],
			id: 'agent-ws-client',
			connectedAt: 0,
			cli: true,
		};
		const isRunSpy = vi.spyOn(hostCallerRuns, 'isRunClient').mockReturnValue(true);

		for (const action of ['modelProfileUpdate', 'modelProfileReset'] as const) {
			sentPayloads.length = 0;
			await handleCrewCommand(ctx, agentCliClient, {
				type: 'crew_command',
				action,
				requestId: `req-agent-${action}`,
				params: { modelKey: 'claude-sonnet-4-6', patch: { promptWeight: 'lean' } },
			});
			expect(sentPayloads).toHaveLength(1);
			expect(sentPayloads[0]).toMatchObject({
				type: CREW_WS_RESULT_TYPE,
				success: false,
				status: 403,
				code: 'POLICY_DENIED',
			});
		}

		// Non-CLI web client also blocked from profile mutations (CliOnlyAction)
		isRunSpy.mockReturnValue(false);
		const webClient: WebClient = {
			socket: {} as WebClient['socket'],
			id: 'web-browser-client',
			connectedAt: 0,
			cli: false,
		};
		for (const action of ['modelProfileUpdate', 'modelProfileReset'] as const) {
			sentPayloads.length = 0;
			await handleCrewCommand(ctx, webClient, {
				type: 'crew_command',
				action,
				requestId: `req-web-${action}`,
				params: { modelKey: 'claude-sonnet-4-6', patch: { promptWeight: 'lean' } },
			});
			expect(sentPayloads).toHaveLength(1);
			expect(sentPayloads[0]).toMatchObject({
				type: CREW_WS_RESULT_TYPE,
				success: false,
				code: 'CliOnlyAction',
			});
		}

		// 4f. Agent-spawned CLI offline mutation calls fail closed with 403 POLICY_DENIED
		const prevCallerAgentId = process.env.MAESTRO_CALLER_AGENT_ID;
		const prevMaestroRunId = process.env.MAESTRO_RUN_ID;
		process.env.MAESTRO_CALLER_AGENT_ID = 'agent-subproc-1';
		process.env.MAESTRO_RUN_ID = 'run-subproc-1';
		try {
			await expect(
				runOfflineCrewAction('modelProfileUpdate', {
					modelKey: 'claude-sonnet-4-6',
					patch: { promptWeight: 'lean' },
				})
			).rejects.toThrow(/POLICY_DENIED/);
			await expect(
				runOfflineCrewAction('modelProfileReset', { modelKey: 'claude-sonnet-4-6' })
			).rejects.toThrow(/POLICY_DENIED/);
		} finally {
			if (prevCallerAgentId === undefined) delete process.env.MAESTRO_CALLER_AGENT_ID;
			else process.env.MAESTRO_CALLER_AGENT_ID = prevCallerAgentId;
			if (prevMaestroRunId === undefined) delete process.env.MAESTRO_RUN_ID;
			else process.env.MAESTRO_RUN_ID = prevMaestroRunId;
		}
	});

	// -----------------------------------------------------------------------
	// 5. Scale & Data-Honesty Proof (N = 0, 1, 39, 500)
	// -----------------------------------------------------------------------

	it('Scale & Data-Honesty Proof: N=0, 1, 39, 500 with 100% timeouts, $0 unpriced harnesses, split versions, custom domaincraft-quant, and clean lens switching', () => {
		const refreshSpy = vi.fn().mockResolvedValue(undefined);

		// N = 0 -> clean empty state, zero errors
		const emptyReport = computeModelEfficacyReport({ runs: [], nowMs: NOW_MS });
		expect(emptyReport.totalRuns).toBe(0);
		useCrewStore.setState({ modelEfficacy: emptyReport, modelEfficacySubView: 'profiles' });
		const emptyView = render(
			<CrewModelEfficacyView theme={THEMES.dracula} colorBlindMode={false} />
		);
		expect(screen.getByTestId('crew-models-state-empty')).toBeTruthy();
		emptyView.unmount();

		// N = 1 -> early small-sample state, renders without errors
		const singleRunReport = computeModelEfficacyReport({
			runs: [
				makeRun({
					runId: 'only-one',
					modelId: 'claude-sonnet-4-6',
					workDomain: 'domaincraft-quant',
					taskType: 'custom',
				}),
			],
			nowMs: NOW_MS,
		});
		expect(singleRunReport.totalRuns).toBe(1);
		expect(singleRunReport.buckets.some((b) => b.id === 'domaincraft-quant')).toBe(true);
		useCrewStore.setState({ modelEfficacy: singleRunReport, modelEfficacySubView: 'matrix' });
		const oneView = render(
			<CrewModelEfficacyView theme={THEMES['github-light']} colorBlindMode={true} />
		);
		expect(screen.getByTestId('crew-models-subview-panel-matrix')).toBeTruthy();
		oneView.unmount();

		// N = 39 and N = 500 -> full data-honesty + bench quarantine + version split + lens switch
		for (const scaleN of [39, 500] as const) {
			const runs = buildScaleRuns(scaleN);
			const groupedDomain = computeModelEfficacyReport({
				runs,
				lens: 'domain',
				groupVersions: true,
				nowMs: NOW_MS,
			});
			const splitTask = computeModelEfficacyReport({
				runs,
				lens: 'taskShape',
				groupVersions: false,
				nowMs: NOW_MS,
			});

			expect(groupedDomain.totalRuns).toBe(scaleN);
			expect(groupedDomain.buckets.some((b) => b.id === 'domaincraft-quant')).toBe(true);
			expect(groupedDomain.buckets[groupedDomain.buckets.length - 1].id).toBe('unclassified');

			// Grouped merges version tags on claude-fable-5-2; split separates them
			const groupedFable = groupedDomain.byModel.find((m) => m.modelId === 'claude-fable-5-2')!;
			expect(groupedFable.versions.length).toBeGreaterThanOrEqual(2);
			expect(groupedFable.versionBreakdowns.length).toBeGreaterThanOrEqual(2);
			const splitFables = splitTask.byModel.filter((m) => m.modelId === 'claude-fable-5-2');
			expect(splitFables.length).toBeGreaterThanOrEqual(2);

			// Honest bench quarantine: $0 unpriced qwen3-coder-32b and 100%-timeout timeout-trap-v1
			const costPareto = groupedDomain.paretoByAxis.costPerPass;
			expect(costPareto.points.some((p) => p.modelId === 'qwen3-coder-32b')).toBe(false);
			expect(costPareto.points.some((p) => p.modelId === 'timeout-trap-v1')).toBe(false);
			expect(costPareto.bench.find((b) => b.modelId === 'qwen3-coder-32b')?.reason).toBe(
				'Unpriced harness ($0)'
			);
			expect(costPareto.bench.find((b) => b.modelId === 'timeout-trap-v1')?.reason).toMatch(
				/No verified pass \(0\/\d+\)/
			);

			// Timeout trap with score=100% still has passRate=0 and composite<=25
			const timeoutModel = groupedDomain.byModel.find((m) => m.modelId === 'timeout-trap-v1')!;
			expect(timeoutModel.overall.passRate).toBe(0);
			expect(timeoutModel.overall.avgScore).toBe(100);
			expect(timeoutModel.overall.hasTimeoutOrFail).toBe(true);
			expect(timeoutModel.overall.composite).toBeLessThanOrEqual(25);

			// Render ALL 5 sub-views + lens switching (`domain` <-> `taskShape`) with zero errors
			const setLensSpy = vi.fn().mockImplementation(async (nextLens: 'domain' | 'taskShape') => {
				const nextReport: CrewModelEfficacyReport =
					nextLens === 'domain' ? groupedDomain : splitTask;
				useCrewStore.setState({ modelEfficacyLens: nextLens, modelEfficacy: nextReport });
			});
			useCrewStore.setState({
				modelEfficacy: groupedDomain,
				modelEfficacyLens: 'domain',
				modelEfficacySubView: 'profiles',
				setModelEfficacyLens: setLensSpy,
				refreshModelEfficacy: refreshSpy,
			});

			const { unmount } = render(
				<CrewModelEfficacyView theme={THEMES.dracula} colorBlindMode={false} />
			);

			for (const subView of ['profiles', 'worktypes', 'matrix', 'efficiency', 'ops'] as const) {
				act(() => {
					useCrewStore.setState({ modelEfficacySubView: subView });
				});
				expect(screen.getByTestId(`crew-models-subview-panel-${subView}`)).toBeTruthy();
			}

			// Verify Pareto Bench tray renders both quarantined models cleanly
			act(() => {
				useCrewStore.setState({ modelEfficacySubView: 'efficiency' });
			});
			const benchTray = screen.getByTestId('crew-models-pareto-bench');
			expect(benchTray.textContent).toContain('qwen3-coder-32b');
			expect(benchTray.textContent).toContain('timeout-trap-v1');

			// Switch lens Work Domain -> Task Shape -> Work Domain cleanly
			fireEvent.click(screen.getByTestId('crew-models-lens-taskShape'));
			expect(setLensSpy).toHaveBeenCalledWith('taskShape');
			fireEvent.click(screen.getByTestId('crew-models-lens-domain'));
			expect(setLensSpy).toHaveBeenCalledWith('domain');

			unmount();
		}
	});
});
