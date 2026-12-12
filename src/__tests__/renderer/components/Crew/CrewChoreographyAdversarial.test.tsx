/**
 * @vitest-environment jsdom
 *
 * Adversarial Security, Full-Theme Contrast, Attribution Isolation, Scale & Pause
 * Regression Suite for Crew HQ Transactions & 4-Way Choreography (TX-05-01).
 *
 * Coverage:
 * 1. Static Guardrail: scans ALL files in `src/renderer/components/Crew/**` asserting
 *    0 hardcoded hex literals, 0 `dangerouslySetInnerHTML`/`innerHTML`, and 0 em/en dashes.
 * 2. Full Theme Matrix Contrast Proof: WCAG AA (>= 4.5:1) for `tokens.text` on `bgMain`,
 *    `bgSidebar`, and `tokens.tint` across all 20+ Maestro `THEMES` in both normal and
 *    `colorBlindMode` for all 15 built-ins plus custom DomainCraft/session IDs.
 * 3. XSS / Bidi / Markdown-Image Sanitization Proof: hostile `<script>`, `\u202E` bidi
 *    overrides, and `![img](https://evil.test/x.png)` fed into `CrewChoreographyStage`,
 *    all 4 SVG stages, `CrewWorkDistributionBar`, and `CrewTransactionsFeed`.
 * 4. Attribution Isolation Proof: shared-tab multi-persona `parentToolUseId` child tools
 *    isolated strictly to their spawning persona across `CrewWorkDistributionBar` and
 *    `CrewTransactionsFeed` with zero cross-persona leakage.
 * 5. Scale & Pause Proof: all 4 visual layouts at N=0, 1, 5, 12 personas and 60 beats,
 *    overview caps (<= 9 foreground stations + overflow badge), zero thrown errors, and
 *    zero active CSS/SVG animation classes when `paused={true}` or `prefers-reduced-motion: reduce`.
 */

import fs from 'node:fs';
import path from 'node:path';
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { THEMES } from '../../../../shared/themes';
import { AA_CONTRAST, contrastRatio, transparentize } from '../../../../shared/colorContrast';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../../../shared/crew/constants';
import type { AITab, Session } from '../../../../renderer/types';
import type {
	CrewGraphModel,
	CrewGraphNode,
	CrewSequenceStep,
} from '../../../../shared/crew/types';
import {
	getCrewEngagementVisual,
	getCrewNodeStatusVisual,
	getCrewPersonaTokens,
	getCrewSemanticTextColor,
	getGateAuditVisual,
} from '../../../../renderer/components/Crew/crewTheme';
import { CrewProgressBar } from '../../../../renderer/components/Crew/CrewProgressBar';
import {
	buildCrewChoreographyModel,
	isBoardHistorical,
	sliceChoreographyAtBeat,
	type CrewChoreographyBeat,
	type CrewChoreographyLayout,
	type CrewChoreographyModel,
	type CrewChoreographyParticipant,
	type CrewWorkloadShare,
} from '../../../../renderer/components/Crew/crewChoreography';
import { extractSessionPromptRuns } from '../../../../renderer/components/Crew/crewLiveActivity';
import { CrewChoreographyStage } from '../../../../renderer/components/Crew/CrewChoreographyStage';
import { CrewWorkDistributionBar } from '../../../../renderer/components/Crew/CrewWorkDistributionBar';
import { CrewTransactionsFeed } from '../../../../renderer/components/Crew/CrewTransactionsFeed';
import {
	buildSampleCrewRoster,
	buildSampleCrewTask,
	useCrewStore,
} from '../../../../renderer/stores/crewStore';

const ALL_THEMES = Object.values(THEMES);
const ALL_LAYOUTS: readonly CrewChoreographyLayout[] = ['atelier', 'pneumatic', 'score', 'diorama'];
const BUILTIN_IDS = CREW_BUILTIN_PERSONA_CATALOG.map((p) => p.id);
const CUSTOM_DOMAINCRAFT_IDS = [
	'domaincraft-quant-01',
	'session:custom-slice',
	'domaincraft:fintech-auditor',
	'plugin:redteam-scanner',
];

const ANIMATION_SELECTOR =
	'.crew-stage-dash, .crew-stage-dash-rev, .crew-stage-pulse, .crew-stage-stamp, .animate-spin, .animate-pulse, .animate-bounce, animate, animateMotion, animateTransform';

function walkFilesRecursive(dir: string): string[] {
	const results: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...walkFilesRecursive(full));
		} else if (/\.(ts|tsx|css)$/.test(entry.name)) {
			results.push(full);
		}
	}
	return results.sort();
}

function mockMatchMedia(reduced: boolean) {
	Object.defineProperty(window, 'matchMedia', {
		writable: true,
		configurable: true,
		value: vi.fn().mockImplementation((query: string) => ({
			matches: query.includes('prefers-reduced-motion') ? reduced : false,
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		})),
	});
}

function makeTab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-shared',
		agentSessionId: 'agent-shared-1',
		name: 'Shared Crew Tab',
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: 1_750_000_000_000,
		state: 'busy',
		...overrides,
	};
}

function makeSession(tabs: AITab[], overrides: Partial<Session> = {}): Session {
	return {
		id: 'sess-adversarial',
		name: 'Adversarial Workspace',
		toolType: 'claude-code',
		state: 'busy',
		cwd: '/Users/dev/repos/crew-adversarial',
		fullPath: '/Users/dev/repos/crew-adversarial',
		projectRoot: '/Users/dev/repos/crew-adversarial',
		createdAt: 1_750_000_000_000,
		aiLogs: [],
		shellLogs: [],
		workLog: [],
		contextUsage: 0,
		inputMode: 'ai',
		aiPid: 0,
		terminalPid: 0,
		port: 0,
		isLive: true,
		changedFiles: [],
		isGitRepo: true,
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		shellCwd: '/Users/dev/repos/crew-adversarial',
		aiCommandHistory: [],
		shellCommandHistory: [],
		executionQueue: [],
		activeTimeMs: 0,
		aiTabs: tabs,
		activeTabId: tabs[0]?.id ?? 'tab-shared',
		closedTabHistory: [],
		filePreviewTabs: [],
		activeFileTabId: null,
		browserTabs: [],
		activeBrowserTabId: null,
		terminalTabs: [],
		activeTerminalTabId: null,
		unifiedTabOrder: tabs.map((t) => ({ type: 'ai' as const, id: t.id })),
		unifiedClosedTabHistory: [],
		tabGroups: [],
		activeGroupId: null,
		...overrides,
	};
}

function makeScaledModel(personaCount: number, beatCount: number): CrewChoreographyModel {
	if (personaCount === 0) {
		return buildCrewChoreographyModel({
			session: null,
			allSessions: [],
			thoughtBuffers: {},
			roster: [],
			activeTask: null,
			graph: null,
		});
	}

	if (personaCount === 1) {
		const t0 = 1_750_000_000_000;
		const logs: AITab['logs'] = [
			{ id: 'u-solo', timestamp: t0, source: 'user', text: 'Run solo scale stress check' },
		];
		for (let i = 0; i < beatCount; i += 1) {
			logs.push({
				id: `tool-solo-${i}`,
				timestamp: t0 + (i + 1) * 500,
				source: 'tool',
				text: i % 2 === 0 ? 'Read' : 'Edit',
				metadata: {
					toolState: {
						status: i === beatCount - 1 ? 'running' : 'completed',
						input: { file_path: `src/module-${i}.ts` },
						output: `Processed step ${i + 1}`,
					},
				},
			});
		}
		const tab = makeTab({ id: 'tab-solo', name: 'Solo Agent', logs });
		return buildCrewChoreographyModel({
			session: makeSession([tab]),
			allSessions: [],
			thoughtBuffers: {},
			roster: [],
			activeTask: null,
			graph: null,
		});
	}

	const personaIds = [
		'headhoncho',
		'rainmaker',
		'propellerhead',
		'neckbeard',
		'hipster',
		'edgelord',
		'infrasmith',
		'userchamp',
		'redline',
		'storyteller',
		'domaincraft-quant-01',
		'session:custom-slice',
	];

	const nodes: CrewGraphNode[] = Array.from({ length: personaCount }, (_, idx) => {
		const personaId = personaIds[idx] ?? `specialist-${idx + 1}`;
		const kind = idx === 0 ? 'coordinator' : idx === personaCount - 1 ? 'verifier' : 'worker';
		return {
			id: `node-${idx + 1}`,
			kind,
			personaId,
			displayName:
				idx === 0 ? 'HeadHoncho' : idx === personaCount - 1 ? 'EdgeLord' : `Agent ${idx + 1}`,
			role: kind === 'verifier' ? 'Verification' : `Slice S${idx}`,
			status: idx % 3 === 0 ? 'working' : 'verified',
			progressPct: idx % 3 === 0 ? 60 : 100,
			waveNumber: idx === 0 ? 0 : 1,
			layer: idx === 0 ? 1 : idx === personaCount - 1 ? 3 : 2,
			laneIndex: idx,
			ownedPaths: [`src/slice-${idx + 1}/index.ts`],
			checksHandles: [],
			tokensTotal: 1_500 * (idx + 1),
			costUsd: 0.04 * (idx + 1),
			vvProduced: 2,
			reviewRounds: idx === personaCount - 1 ? 1 : 0,
			maxReviewRounds: 3,
			lastActivityAtMs: 1_750_000_000_000 + idx * 1_000,
			clusterId: null,
		};
	});

	const sequenceSteps: CrewSequenceStep[] = Array.from({ length: beatCount }, (_, idx) => {
		const fromIdx = idx === 0 ? -1 : idx % personaCount;
		const toIdx = (idx + 1) % personaCount;
		const isPushback = idx === beatCount - 3;
		const isFinalGate = idx === beatCount - 1;
		return {
			stepIndex: idx,
			postNumber: idx + 1,
			fromNodeId: fromIdx === -1 ? 'user' : nodes[fromIdx]!.id,
			toNodeId: nodes[toIdx]!.id,
			kind: isPushback ? 'pushback' : isFinalGate ? 'verifies' : idx === 0 ? 'brief' : 'owns_slice',
			wireTag: isPushback
				? '[CREW-PUSHBACK]'
				: isFinalGate
					? '[EDGELORD-REPORT]'
					: '[HEADHONCHO-DECISION]',
			summary: isPushback
				? `Revision requested on beat ${idx + 1}`
				: isFinalGate
					? `Verified final delivery beat ${idx + 1}`
					: `Executed work beat ${idx + 1}`,
			verdict: isPushback ? 'rejected' : isFinalGate ? 'approved' : 'info',
			timestampMs: null,
			latencyMs: 120,
		};
	});

	const graph: CrewGraphModel = {
		taskId: `scale-${personaCount}-${beatCount}`,
		revision: 1,
		generatedAtMs: 1_750_000_000_000,
		overallProgressPct: 80,
		activePhaseLabel: 'Parallel Build',
		atStep: null,
		totalSteps: beatCount,
		boardAuditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
		segments: [],
		nodes,
		edges: nodes.slice(1).map((node, idx) => ({
			id: `edge-${idx + 1}`,
			fromNodeId: nodes[0]!.id,
			toNodeId: node.id,
			kind: idx === nodes.length - 2 ? 'verifies' : 'owns_slice',
			wireTag: '[HEADHONCHO-DECISION]',
			stepIndex: idx + 1,
			label: `S${idx + 1}`,
		})),
		sequenceSteps,
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
	};

	return buildCrewChoreographyModel({
		session: null,
		allSessions: [],
		thoughtBuffers: {},
		roster: buildSampleCrewRoster(),
		activeTask: {
			...buildSampleCrewTask(),
			taskId: graph.taskId,
			title: `Scaled Crew Mission (${personaCount} personas / ${beatCount} beats)`,
		},
		graph,
	});
}

function assertNoHostileDomOrText(container: HTMLElement, label: string) {
	expect(container.querySelectorAll('script').length, `${label}: zero <script> tags`).toBe(0);
	expect(container.querySelectorAll('img').length, `${label}: zero <img> tags`).toBe(0);
	const html = container.innerHTML;
	const text = container.textContent ?? '';
	expect(html, `${label}: no raw <script in HTML`).not.toMatch(/<script/i);
	expect(html, `${label}: no raw </script in HTML`).not.toMatch(/<\/script/i);
	expect(html, `${label}: no bidi override U+202E in HTML`).not.toContain('\u202E');
	expect(html, `${label}: no external evil image URL in HTML`).not.toContain(
		'https://evil.test/x.png'
	);
	expect(html, `${label}: no raw markdown image syntax in HTML`).not.toContain('![img](');
	expect(text, `${label}: no bidi override U+202E in text`).not.toContain('\u202E');
	expect(text, `${label}: no external evil image URL in text`).not.toContain(
		'https://evil.test/x.png'
	);
}

describe('Crew HQ Transactions & Choreography Adversarial Regression Suite (TX-05-01)', () => {
	beforeEach(() => {
		window.localStorage.clear();
		mockMatchMedia(false);
		useCrewStore.setState({
			txVisualLayout: 'score',
			txVisualCollapsed: false,
			sampleRunActive: false,
		});
	});

	afterEach(() => {
		mockMatchMedia(false);
	});

	// =========================================================================
	// 1. Static Guardrail Test
	// =========================================================================
	describe('1. Static guardrail across all Crew renderer files', () => {
		it('enforces 0 hardcoded hex colors, 0 dangerouslySetInnerHTML/innerHTML, 0 em/en dashes, 0 bare outline-none, 0 ungated motion classes, and keyboard-accessible <tr> rows across Crew & CrewSettingsSection', () => {
			const crewDir = path.resolve(process.cwd(), 'src/renderer/components/Crew');
			const settingsFile = path.resolve(
				process.cwd(),
				'src/renderer/components/Settings/CrewSettingsSection.tsx'
			);
			const files = [...walkFilesRecursive(crewDir), settingsFile];
			expect(files.length).toBeGreaterThan(20);

			for (const file of files) {
				const rel = path.relative(process.cwd(), file);
				const source = fs.readFileSync(file, 'utf8');
				expect(
					/#[0-9a-fA-F]{3,8}\b/.test(source),
					`Hardcoded hex color literal found in ${rel}`
				).toBe(false);
				expect(
					/\bdangerouslySetInnerHTML\b/.test(source),
					`dangerouslySetInnerHTML found in ${rel}`
				).toBe(false);
				expect(/\binnerHTML\b/.test(source), `innerHTML usage found in ${rel}`).toBe(false);
				expect(/[\u2013\u2014]/.test(source), `Forbidden em-dash or en-dash found in ${rel}`).toBe(
					false
				);
				expect(
					/\boutline-none\b/.test(source),
					`Bare outline-none found in ${rel} (use focus-visible outline instead)`
				).toBe(false);
				expect(
					/(?<!motion-safe:)\banimate-(spin|pulse)\b/.test(source),
					`Un-gated animate-spin/animate-pulse found in ${rel} (prefix with motion-safe:)`
				).toBe(false);

				// Every clickable <tr> must support keyboard activation (tabIndex + onKeyDown)
				let pos = 0;
				while ((pos = source.indexOf('<tr', pos)) !== -1) {
					let i = pos + 3;
					let braceDepth = 0;
					while (i < source.length) {
						if (source[i] === '{') braceDepth++;
						else if (source[i] === '}') braceDepth--;
						else if (source[i] === '>' && braceDepth === 0) break;
						i++;
					}
					const tag = source.slice(pos, i + 1);
					if (tag.includes('onClick')) {
						expect(
							tag.includes('tabIndex') && tag.includes('onKeyDown'),
							`Clickable <tr> in ${rel} must include tabIndex and onKeyDown`
						).toBe(true);
					}
					pos = i + 1;
				}
			}
		});
	});

	// =========================================================================
	// 2. Full Theme Matrix Contrast Proof
	// =========================================================================
	describe('2. Full theme matrix WCAG AA contrast proof', () => {
		it('clears WCAG AA >= 4.5:1 for tokens.text on bgMain, bgSidebar, and tokens.tint across all 20+ Maestro THEMES in normal and colorBlindMode', () => {
			expect(ALL_THEMES.length).toBeGreaterThanOrEqual(20);
			expect(BUILTIN_IDS.length).toBe(15);

			const allIds: readonly string[] = [...BUILTIN_IDS, ...CUSTOM_DOMAINCRAFT_IDS];

			for (const theme of ALL_THEMES) {
				for (const colorBlindMode of [false, true]) {
					for (const id of allIds) {
						const tokens = getCrewPersonaTokens(id, theme, colorBlindMode);
						const surfaces: Array<[string, string]> = [
							['bgMain', theme.colors.bgMain],
							['bgSidebar', theme.colors.bgSidebar],
							['tokens.tint', tokens.tint],
						];

						for (const [surfaceName, surfaceColor] of surfaces) {
							const ratio = contrastRatio(tokens.text, surfaceColor);
							expect(
								ratio,
								`Contrast ${ratio.toFixed(2)} < ${AA_CONTRAST} for id=${id} theme=${theme.id} cb=${colorBlindMode} on ${surfaceName} (text=${tokens.text}, bg=${surfaceColor})`
							).toBeGreaterThanOrEqual(AA_CONTRAST);
						}

						if (colorBlindMode) {
							const solidLower = tokens.solid.toLowerCase();
							expect(solidLower).not.toBe('#bbbbbb');
							expect(solidLower).not.toBe('#000000');
							expect(tokens.glyphSymbol.length).toBeGreaterThan(0);
						}
					}
				}
			}
		});

		it('clears WCAG AA >= 4.5:1 for getCrewSemanticTextColor, node/engagement/gate visuals across all 20+ Maestro THEMES in normal and colorBlindMode (AUDIT-05-03)', () => {
			const tones = ['success', 'warning', 'error', 'accent', 'dim'] as const;
			const nodeStatuses = [
				'pending',
				'running',
				'verifying',
				'approved',
				'pushback',
				'blocked',
				'failed',
				'skipped',
			] as const;
			const engagementStatuses = [
				'active',
				'verifying',
				'pushback',
				'idle',
				'uninstalled',
			] as const;
			const gateStates = ['pass', 'fail', 'unknown'] as const;

			for (const theme of ALL_THEMES) {
				const baseSurfaces: Array<[string, string]> = [
					['bgMain', theme.colors.bgMain],
					['bgSidebar', theme.colors.bgSidebar],
					['bgActivity', theme.colors.bgActivity],
				];
				const accentTint = transparentize(theme.colors.accent, theme.colors.bgMain, 0.18);

				for (const colorBlindMode of [false, true]) {
					for (const tone of tones) {
						const fg = getCrewSemanticTextColor(tone, theme, colorBlindMode);
						const surfacesToCheck =
							tone === 'accent'
								? [...baseSurfaces, ['accentTint', accentTint] as [string, string]]
								: baseSurfaces;
						for (const [surfaceName, bg] of surfacesToCheck) {
							const ratio = contrastRatio(fg, bg);
							expect(
								ratio,
								`Semantic text ${tone} contrast ${ratio.toFixed(2)} < ${AA_CONTRAST} on theme=${theme.id} cb=${colorBlindMode} surface=${surfaceName} (fg=${fg}, bg=${bg})`
							).toBeGreaterThanOrEqual(AA_CONTRAST);
						}
					}

					for (const status of nodeStatuses) {
						const vis = getCrewNodeStatusVisual(status, theme, colorBlindMode);
						for (const [surfaceName, bg] of baseSurfaces) {
							expect(
								contrastRatio(vis.color, bg),
								`Node status ${status} contrast < ${AA_CONTRAST} on theme=${theme.id} cb=${colorBlindMode} surface=${surfaceName}`
							).toBeGreaterThanOrEqual(AA_CONTRAST);
						}
					}

					for (const eng of engagementStatuses) {
						const vis = getCrewEngagementVisual(eng, theme, colorBlindMode);
						for (const [surfaceName, bg] of baseSurfaces) {
							expect(
								contrastRatio(vis.color, bg),
								`Engagement ${eng} contrast < ${AA_CONTRAST} on theme=${theme.id} cb=${colorBlindMode} surface=${surfaceName}`
							).toBeGreaterThanOrEqual(AA_CONTRAST);
						}
					}

					for (const gate of gateStates) {
						const vis = getGateAuditVisual(gate, theme, colorBlindMode);
						for (const [surfaceName, bg] of baseSurfaces) {
							expect(
								contrastRatio(vis.color, bg),
								`Gate ${gate} contrast < ${AA_CONTRAST} on theme=${theme.id} cb=${colorBlindMode} surface=${surfaceName}`
							).toBeGreaterThanOrEqual(AA_CONTRAST);
						}
					}
				}
			}
		});

		it('supports keyboard Enter and Space activation on CrewProgressBar slice rows (AUDIT-05-03)', () => {
			const onSelectNode = vi.fn();
			const task = buildSampleCrewTask();
			const graph: CrewGraphModel = {
				taskId: task.taskId,
				revision: 1,
				generatedAtMs: 1_750_000_000_000,
				overallProgressPct: 50,
				activePhaseLabel: 'Wave 1',
				atStep: null,
				totalSteps: 1,
				boardAuditGates: {
					disjointOwnership: 'pass',
					verified1to4: 'pass',
					idempotentBoard: 'pass',
				},
				segments: [
					{
						nodeId: 'slice-a',
						label: 'S1',
						personaId: 'hipster',
						status: 'running',
						progressPct: 50,
						weight: 1,
					},
				],
				nodes: [
					{
						id: 'slice-a',
						kind: 'slice',
						personaId: 'hipster',
						displayName: 'Hipster',
						alterEgoName: 'Slick Sammy',
						squad: 'build',
						roleLabel: 'Slice S1',
						status: 'running',
						progressPct: 50,
						ownedPaths: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
						reviewRound: 1,
						maxReviewRounds: 3,
						tokensTotal: 12_000,
						costUsd: 0.12,
						verifyingNodeIds: [],
						stepIndexFirstSeen: 0,
						stepIndexLastSeen: 0,
					},
				],
				edges: [],
				sequenceSteps: [],
				overflowClusters: [],
				truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
				boardParseWarning: null,
			};

			render(
				<CrewProgressBar
					theme={THEMES['github-light']}
					colorBlindMode={true}
					task={task}
					graph={graph}
					onSelectNode={onSelectNode}
				/>
			);

			fireEvent.click(screen.getByTestId('crew-progress-expand-toggle'));
			const drawer = screen.getByTestId('crew-progress-slice-drawer');
			const row = drawer.querySelector('tbody tr');
			expect(row).not.toBeNull();
			expect(row!.getAttribute('tabindex')).toBe('0');
			expect(row!.getAttribute('role')).toBe('button');
			expect(row!.textContent).toContain('+1 more');

			fireEvent.keyDown(row!, { key: 'Enter' });
			fireEvent.keyDown(row!, { key: ' ' });
			expect(onSelectNode).toHaveBeenCalledTimes(2);
			expect(onSelectNode).toHaveBeenCalledWith('slice-a');
		});
	});

	// =========================================================================
	// 3. XSS / Bidi / Markdown-Image Sanitization Proof
	// =========================================================================
	describe('3. XSS, bidi override, and external Markdown-image sanitization proof', () => {
		const HOSTILE_SCRIPT = '<script>alert("xss")</script>';
		const HOSTILE_IMG_HTML = '<img src="x" onerror="alert(1)" />';
		const HOSTILE_BIDI = 'safe\u202Egpj.exe';
		const HOSTILE_MD_IMG = '![img](https://evil.test/x.png)';
		const COMBINED_PAYLOAD = `${HOSTILE_SCRIPT}${HOSTILE_IMG_HTML} ${HOSTILE_BIDI} ${HOSTILE_MD_IMG} clean-note`;

		it('strips all hostile payloads across buildCrewChoreographyModel -> CrewChoreographyStage (all 4 SVG layouts), CrewWorkDistributionBar, and CrewTransactionsFeed', () => {
			const t0 = 1_750_000_000_000;
			const hostileTab = makeTab({
				id: 'tab-hostile',
				name: `Hostile ${COMBINED_PAYLOAD}`,
				logs: [
					{
						id: 'u-hostile',
						timestamp: t0,
						source: 'user',
						text: `[CREW-DRAFT personas=edgelord,hipster] ${COMBINED_PAYLOAD}`,
					},
					{
						id: 'tool-task-hostile',
						timestamp: t0 + 100,
						source: 'tool',
						text: 'Task',
						metadata: {
							toolState: {
								status: 'completed',
								input: {
									role: `EdgeLord ${COMBINED_PAYLOAD}`,
									description: COMBINED_PAYLOAD,
								},
							},
						},
					},
					{
						id: 'tool-child-hostile',
						timestamp: t0 + 200,
						source: 'tool',
						text: 'Bash',
						metadata: {
							parentToolUseId: 'tool-task-hostile',
							toolState: {
								status: 'completed',
								input: {
									command: `echo "${COMBINED_PAYLOAD}"`,
									description: `Run ${COMBINED_PAYLOAD}`,
								},
								output: `Result ${COMBINED_PAYLOAD}`,
							},
						},
					},
				],
			});

			const hostileGraph: CrewGraphModel = {
				taskId: 'task-hostile',
				revision: 1,
				generatedAtMs: t0,
				overallProgressPct: 50,
				activePhaseLabel: 'Review',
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
						id: 'n-coord',
						personaId: 'headhoncho',
						displayName: `HeadHoncho ${COMBINED_PAYLOAD}`,
						role: `Coord ${COMBINED_PAYLOAD}`,
						kind: 'coordinator',
						status: 'working',
						progressPct: 50,
						ownedPaths: [`src/${COMBINED_PAYLOAD}`],
						checksHandles: [],
						waveNumber: 0,
						layer: 1,
						laneIndex: 0,
						tokensTotal: 1200,
						costUsd: 0.02,
						vvProduced: 1,
						reviewRounds: 0,
						maxReviewRounds: 3,
						lastActivityAtMs: t0,
						clusterId: null,
					},
					{
						id: 'n-ver',
						personaId: 'edgelord',
						displayName: `EdgeLord ${COMBINED_PAYLOAD}`,
						role: `Verifier ${COMBINED_PAYLOAD}`,
						kind: 'verifier',
						status: 'reviewing',
						progressPct: 75,
						ownedPaths: [],
						checksHandles: [],
						waveNumber: 1,
						layer: 3,
						laneIndex: 1,
						tokensTotal: 900,
						costUsd: 0.01,
						vvProduced: 1,
						reviewRounds: 1,
						maxReviewRounds: 3,
						lastActivityAtMs: t0 + 300,
						clusterId: null,
					},
				],
				edges: [
					{
						id: 'e-hostile',
						fromNodeId: 'n-coord',
						toNodeId: 'n-ver',
						kind: 'verifies',
						wireTag: `[CREW-PUSHBACK] ${COMBINED_PAYLOAD}`,
						stepIndex: 1,
						label: `Slice ${COMBINED_PAYLOAD}`,
					},
				],
				sequenceSteps: [
					{
						stepIndex: 0,
						postNumber: 1,
						fromNodeId: 'user',
						toNodeId: 'n-coord',
						kind: 'brief',
						wireTag: `[CREW-DRAFT] ${COMBINED_PAYLOAD}`,
						summary: `Brief ${COMBINED_PAYLOAD}`,
						verdict: 'info',
						timestampMs: null,
						latencyMs: null,
					},
					{
						stepIndex: 1,
						postNumber: 2,
						fromNodeId: 'n-coord',
						toNodeId: 'n-ver',
						kind: 'pushback',
						wireTag: `[CREW-PUSHBACK] ${COMBINED_PAYLOAD}`,
						summary: `Pushback ${COMBINED_PAYLOAD}`,
						verdict: 'rejected',
						timestampMs: null,
						latencyMs: 50,
					},
				],
				overflowClusters: [],
				truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
			};

			const model = buildCrewChoreographyModel({
				session: makeSession([hostileTab]),
				allSessions: [],
				thoughtBuffers: {},
				roster: buildSampleCrewRoster(),
				activeTask: {
					...buildSampleCrewTask(),
					taskId: 'task-hostile',
					title: `Mission ${COMBINED_PAYLOAD}`,
				},
				graph: hostileGraph,
			});

			for (const layout of ALL_LAYOUTS) {
				useCrewStore.setState({ txVisualLayout: layout, txVisualCollapsed: false });
				const { container, unmount } = render(
					<CrewChoreographyStage
						model={model}
						theme={THEMES.dracula}
						colorBlindMode={false}
						paused={false}
						selectedParticipantId={null}
						hoveredParticipantId={null}
						hoveredBeatId={null}
						onSelectParticipant={vi.fn()}
						onHoverParticipant={vi.fn()}
						onHoverBeat={vi.fn()}
						onSelectBeat={vi.fn()}
					/>
				);
				assertNoHostileDomOrText(container, `CrewChoreographyStage (${layout})`);
				expect(container.textContent).toContain('clean-note');
				unmount();
			}

			// Direct defense-in-depth check: feed raw unsanitized beats/shares directly into
			// CrewWorkDistributionBar and CrewTransactionsFeed (bypassing model builder).
			const rawShares: CrewWorkloadShare[] = [
				{
					participantId: 'p-hostile',
					personaId: 'domaincraft-quant-01',
					displayName: `Quant ${COMBINED_PAYLOAD}`,
					actionCount: 3,
					actionPct: 100,
					tokensTotal: 1500,
					vvProduced: 2,
					tokensVvScore: 1500,
					tokensVvPct: 100,
				},
			];
			const barRender = render(
				<CrewWorkDistributionBar
					theme={THEMES['github-light']}
					colorBlindMode={true}
					shares={rawShares}
					hasTokenOrVvMetrics={true}
					totalActionCount={3}
					totalTokens={1500}
					totalVvProduced={2}
					selectedParticipantId={null}
					onSelectParticipant={vi.fn()}
				/>
			);
			assertNoHostileDomOrText(barRender.container, 'CrewWorkDistributionBar (raw)');
			expect(barRender.container.textContent).toContain('clean-note');
			barRender.unmount();

			const rawParticipants: CrewChoreographyParticipant[] = [
				{
					id: 'p-hostile',
					personaId: 'domaincraft-quant-01',
					displayName: `Quant ${COMBINED_PAYLOAD}`,
					mono: 'QU',
					subtitle: `Sub ${COMBINED_PAYLOAD}`,
					roleSummary: `Role ${COMBINED_PAYLOAD}`,
					kind: 'worker',
					status: 'working',
					statusLabel: `Working ${COMBINED_PAYLOAD}`,
					avatarDataUrl: null,
					actionCount: 1,
					tokensTotal: 500,
					vvProduced: 1,
					ownedPaths: [],
					latestVerb: `Cmd ${COMBINED_PAYLOAD}`,
					isOverflow: false,
				},
			];
			const rawBeats: CrewChoreographyBeat[] = [
				{
					id: 'beat-hostile-raw',
					index: 0,
					stepNumber: 1,
					postNumber: 1,
					act: 3,
					phase: 'execute',
					actionType: 'tool',
					fromParticipantId: 'p-hostile',
					fromPersonaId: 'domaincraft-quant-01',
					fromDisplayName: `Quant ${COMBINED_PAYLOAD}`,
					toParticipantId: 'p-hostile',
					toPersonaId: 'domaincraft-quant-01',
					toDisplayName: `Quant ${COMBINED_PAYLOAD}`,
					sliceId: `S1-${COMBINED_PAYLOAD}`,
					wireTag: `[QUANT-REPORT] ${COMBINED_PAYLOAD}`,
					verb: `Bash ${COMBINED_PAYLOAD}`,
					detail: `Detail ${COMBINED_PAYLOAD}`,
					quote: `Quote ${COMBINED_PAYLOAD}`,
					status: 'completed',
					gateStamp: `GATE ${COMBINED_PAYLOAD}`,
					timestampMs: t0,
					attributionConfidence: 'exact',
					toolInvocation: {
						id: 'inv-hostile',
						toolName: 'Bash',
						verb: `Bash ${COMBINED_PAYLOAD}`,
						target: `target ${COMBINED_PAYLOAD}`,
						targetIsCode: true,
						commandOrDetail: `bash -c "${COMBINED_PAYLOAD}"`,
						description: `Desc ${COMBINED_PAYLOAD}`,
						status: 'completed',
						timestamp: t0,
						outputPreview: `Out ${COMBINED_PAYLOAD}`,
						tabId: 'tab-hostile',
						tabName: `Tab ${COMBINED_PAYLOAD}`,
						personaId: 'domaincraft-quant-01',
						attributionConfidence: 'exact',
						parentToolUseId: null,
					},
				},
			];

			const feedRender = render(
				<CrewTransactionsFeed
					theme={THEMES.dracula}
					colorBlindMode={false}
					paused={false}
					beats={rawBeats}
					participants={rawParticipants}
					selectedParticipantId={null}
				/>
			);
			// Open the detail drawer so command, description, output, quote, tabName, and gateStamp all render
			fireEvent.click(screen.getByTestId('crew-tx-row-toggle-beat-hostile-raw'));
			expect(screen.getByTestId('crew-tx-drawer-beat-hostile-raw')).toBeInTheDocument();
			assertNoHostileDomOrText(feedRender.container, 'CrewTransactionsFeed (raw + drawer)');
			expect(feedRender.container.textContent).toContain('clean-note');
			expect(feedRender.container.textContent).toContain('[image omitted: img]');
			feedRender.unmount();

			// Also feed raw unsanitized CrewChoreographyModel directly into all 4 SVG layouts
			const rawModel: CrewChoreographyModel = {
				...model,
				missionTitle: `Raw Mission ${COMBINED_PAYLOAD}`,
				missionSubtitle: `Raw Subtitle ${COMBINED_PAYLOAD}`,
				participants: rawParticipants,
				allParticipants: rawParticipants,
				overflowParticipants: [],
				beats: rawBeats,
				workloadShares: rawShares,
			};
			for (const layout of ALL_LAYOUTS) {
				useCrewStore.setState({ txVisualLayout: layout, txVisualCollapsed: false });
				const { container, unmount } = render(
					<CrewChoreographyStage
						model={rawModel}
						theme={THEMES.dracula}
						colorBlindMode={false}
						paused={false}
						selectedParticipantId={null}
						hoveredParticipantId={null}
						hoveredBeatId={null}
						onSelectParticipant={vi.fn()}
						onHoverParticipant={vi.fn()}
						onHoverBeat={vi.fn()}
						onSelectBeat={vi.fn()}
					/>
				);
				assertNoHostileDomOrText(container, `CrewChoreographyStage raw (${layout})`);
				unmount();
			}
		});
	});

	// =========================================================================
	// 4. Attribution Isolation Proof
	// =========================================================================
	describe('4. Shared-tab multi-persona attribution isolation proof', () => {
		it('attributes parentToolUseId child tools strictly to their spawning persona across CrewWorkDistributionBar and CrewTransactionsFeed with zero cross-persona leakage', () => {
			const t0 = 1_750_000_000_000;
			const sharedTab = makeTab({
				id: 'tab-shared-iso',
				name: 'Shared Multi-Persona Tab',
				logs: [
					{
						id: 'u-iso',
						timestamp: t0,
						source: 'user',
						text: '[CREW-DRAFT personas=edgelord,hipster] Audit crypto boundary and polish button layout.',
					},
					{
						id: 'tool-spawn-edge',
						timestamp: t0 + 100,
						source: 'tool',
						text: 'Task',
						metadata: {
							toolState: {
								status: 'completed',
								input: {
									role: 'EdgeLord Security Reviewer',
									description: 'Audit signature verification',
									prompt: 'You are EdgeLord. Audit token signing.',
								},
							},
						},
					},
					{
						id: 'tool-spawn-hip',
						timestamp: t0 + 120,
						source: 'tool',
						text: 'Subagent',
						metadata: {
							toolState: {
								status: 'completed',
								input: {
									subagent_type: 'hipster',
									description: 'Refine spacing and contrast',
								},
							},
						},
					},
					{
						id: 'tool-edge-grep',
						timestamp: t0 + 200,
						source: 'tool',
						text: 'Grep',
						metadata: {
							parentToolUseId: 'tool-spawn-edge',
							toolState: {
								status: 'completed',
								input: { pattern: 'verifySignature', path: 'src/security/' },
							},
						},
					},
					{
						id: 'tool-edge-read',
						timestamp: t0 + 250,
						source: 'tool',
						text: 'Read',
						metadata: {
							parentToolUseId: 'tool-spawn-edge',
							toolState: {
								status: 'completed',
								input: { file_path: 'src/security/hmac.ts' },
							},
						},
					},
					{
						id: 'tool-hip-edit',
						timestamp: t0 + 300,
						source: 'tool',
						text: 'Edit',
						metadata: {
							parentToolUseId: 'tool-spawn-hip',
							toolState: {
								status: 'completed',
								input: { file_path: 'src/ui/Card.tsx' },
							},
						},
					},
					{
						id: 'tool-shared-status',
						timestamp: t0 + 400,
						source: 'tool',
						text: 'Bash',
						metadata: {
							toolState: {
								status: 'completed',
								input: { command: 'git status --short' },
							},
						},
					},
				],
			});

			const model = buildCrewChoreographyModel({
				session: makeSession([sharedTab]),
				allSessions: [],
				thoughtBuffers: {},
				roster: buildSampleCrewRoster(),
				activeTask: null,
				graph: null,
			});

			const edgeShare = model.workloadShares.find((s) => s.personaId === 'edgelord');
			const hipShare = model.workloadShares.find((s) => s.personaId === 'hipster');
			const sharedShare = model.workloadShares.find((s) => s.personaId === null);

			expect(edgeShare?.actionCount).toBe(2);
			expect(hipShare?.actionCount).toBe(1);
			// Coordinator / Shared owns the 2 parent spawn dispatches (Task, Subagent) + 1 top-level Bash
			expect(sharedShare?.actionCount).toBe(3);

			function IsolatedHarness() {
				const [selectedId, setSelectedId] = useState<string | null>(null);
				return (
					<div>
						<CrewWorkDistributionBar
							theme={THEMES.dracula}
							colorBlindMode={false}
							shares={model.workloadShares}
							hasTokenOrVvMetrics={model.hasTokenOrVvMetrics}
							totalActionCount={model.totalActionCount}
							totalTokens={model.totalTokens}
							totalVvProduced={model.totalVvProduced}
							selectedParticipantId={selectedId}
							onSelectParticipant={setSelectedId}
						/>
						<CrewTransactionsFeed
							theme={THEMES.dracula}
							colorBlindMode={false}
							paused={false}
							beats={model.beats}
							participants={model.allParticipants}
							selectedParticipantId={selectedId}
							onClearParticipantFilter={() => setSelectedId(null)}
						/>
					</div>
				);
			}

			render(<IsolatedHarness />);

			// Filter to EdgeLord -> strictly 2 EdgeLord child tools, 0 Hipster edits, 0 shared git status
			fireEvent.click(screen.getByTestId(`crew-workload-pill-${edgeShare!.participantId}`));
			let list = screen.getByTestId('crew-transactions-feed-list');
			expect(list.querySelectorAll('li').length).toBe(2);
			expect(list.textContent).toContain('verifySignature');
			expect(list.textContent).toContain('hmac.ts');
			expect(list.textContent).not.toContain('Card.tsx');
			expect(list.textContent).not.toContain('git status');

			// Filter to Hipster -> strictly 1 Hipster child tool, 0 EdgeLord tools, 0 shared git status
			fireEvent.click(screen.getByTestId(`crew-workload-pill-${hipShare!.participantId}`));
			list = screen.getByTestId('crew-transactions-feed-list');
			expect(list.querySelectorAll('li').length).toBe(1);
			expect(list.textContent).toContain('Card.tsx');
			expect(list.textContent).not.toContain('verifySignature');
			expect(list.textContent).not.toContain('hmac.ts');
			expect(list.textContent).not.toContain('git status');

			// Filter to Coordinator / Shared -> strictly the 3 top-level coordinator tools (2 spawns + git status)
			fireEvent.click(screen.getByTestId(`crew-workload-pill-${sharedShare!.participantId}`));
			list = screen.getByTestId('crew-transactions-feed-list');
			expect(list.querySelectorAll('li').length).toBe(3);
			expect(list.textContent).toContain('git status');
			expect(list.textContent).not.toContain('verifySignature');
			expect(list.textContent).not.toContain('hmac.ts');
			expect(list.textContent).not.toContain('Card.tsx');
		});
	});

	// =========================================================================
	// 5. Scale & Pause / Reduced-Motion Proof
	// =========================================================================
	describe('5. Scale (N=0, 1, 5, 12 personas & 60 beats) and pause / reduced-motion proof', () => {
		it('renders all 4 visual layouts at N=0, 1, 5, 12 personas and 60 beats with zero errors and overview caps <= 9 + overflow badge', () => {
			// N=0 empty studio across all 4 layouts
			const emptyModel = makeScaledModel(0, 0);
			for (const layout of ALL_LAYOUTS) {
				useCrewStore.setState({ txVisualLayout: layout, txVisualCollapsed: false });
				const { unmount } = render(
					<CrewChoreographyStage
						model={emptyModel}
						theme={THEMES.dracula}
						colorBlindMode={false}
						paused={false}
						selectedParticipantId={null}
						hoveredParticipantId={null}
						hoveredBeatId={null}
						onSelectParticipant={vi.fn()}
						onHoverParticipant={vi.fn()}
						onHoverBeat={vi.fn()}
						onSelectBeat={vi.fn()}
					/>
				);
				expect(screen.getByTestId('crew-choreography-stage-empty')).toBeInTheDocument();
				expect(screen.getByTestId('crew-stage-preview-sample-btn')).toBeInTheDocument();
				unmount();
			}

			// N=1 solo agent with 60 beats across all 4 layouts
			const solo60 = makeScaledModel(1, 60);
			expect(solo60.beats.length).toBe(60);
			for (const layout of ALL_LAYOUTS) {
				useCrewStore.setState({ txVisualLayout: layout, txVisualCollapsed: false });
				const { container, unmount } = render(
					<CrewChoreographyStage
						model={solo60}
						theme={THEMES.dracula}
						colorBlindMode={false}
						paused={false}
						selectedParticipantId={null}
						hoveredParticipantId={null}
						hoveredBeatId={null}
						onSelectParticipant={vi.fn()}
						onHoverParticipant={vi.fn()}
						onHoverBeat={vi.fn()}
						onSelectBeat={vi.fn()}
					/>
				);
				expect(container.querySelector('svg')).not.toBeNull();
				unmount();
			}

			// N=5 personas with 60 beats across all 4 layouts
			const five60 = makeScaledModel(5, 60);
			expect(five60.beats.length).toBe(60);
			for (const layout of ALL_LAYOUTS) {
				useCrewStore.setState({ txVisualLayout: layout, txVisualCollapsed: false });
				const { unmount } = render(
					<CrewChoreographyStage
						model={five60}
						theme={THEMES['github-light']}
						colorBlindMode={true}
						paused={false}
						selectedParticipantId={null}
						hoveredParticipantId={null}
						hoveredBeatId={null}
						onSelectParticipant={vi.fn()}
						onHoverParticipant={vi.fn()}
						onHoverBeat={vi.fn()}
						onSelectBeat={vi.fn()}
					/>
				);
				expect(screen.getByTestId(`crew-stage-svg-${layout}`)).toBeInTheDocument();
				if (layout === 'score') {
					expect(screen.getByTestId('crew-score-window-toggle')).toBeInTheDocument();
				}
				unmount();
			}

			// N=12 personas with 60 beats: overview cap <= 9 foreground stations + overflow badge on all 4 layouts
			const twelve60 = makeScaledModel(12, 60);
			expect(twelve60.allParticipants.length).toBe(12);
			expect(twelve60.beats.length).toBe(60);
			expect(twelve60.participants.length).toBeLessThanOrEqual(9);
			expect(twelve60.overflowParticipants.length).toBeGreaterThan(0);

			const layoutCaps: Record<
				CrewChoreographyLayout,
				{ stationPrefix: string; overflowTestId: string }
			> = {
				atelier: {
					stationPrefix: 'crew-atelier-desk-',
					overflowTestId: 'crew-atelier-bench-pill',
				},
				pneumatic: {
					stationPrefix: 'crew-pneumatic-bay-',
					overflowTestId: 'crew-pneumatic-bench-pill',
				},
				score: {
					stationPrefix: 'crew-score-clef-',
					overflowTestId: 'crew-score-tacet-rail',
				},
				diorama: {
					stationPrefix: 'crew-diorama-desk-',
					overflowTestId: 'crew-diorama-mezzanine',
				},
			};

			for (const layout of ALL_LAYOUTS) {
				useCrewStore.setState({ txVisualLayout: layout, txVisualCollapsed: false });
				const { container, unmount } = render(
					<CrewChoreographyStage
						model={twelve60}
						theme={THEMES.dracula}
						colorBlindMode={false}
						paused={false}
						selectedParticipantId={null}
						hoveredParticipantId={null}
						hoveredBeatId={null}
						onSelectParticipant={vi.fn()}
						onHoverParticipant={vi.fn()}
						onHoverBeat={vi.fn()}
						onSelectBeat={vi.fn()}
					/>
				);
				const spec = layoutCaps[layout];
				const foregroundStations = container.querySelectorAll(
					`[data-testid^="${spec.stationPrefix}"]`
				);
				expect(
					foregroundStations.length,
					`${layout}: foreground stations (${foregroundStations.length}) must stay <= 9`
				).toBeLessThanOrEqual(9);
				expect(screen.getByTestId(spec.overflowTestId)).toBeInTheDocument();
				unmount();
			}
		});

		it('emits zero active CSS/SVG animation classes across all 4 layouts and CrewTransactionsFeed when paused={true} or prefers-reduced-motion: reduce', () => {
			const activeModel = makeScaledModel(5, 12);

			const modes: Array<{ label: string; paused: boolean; reduced: boolean }> = [
				{ label: 'paused={true}', paused: true, reduced: false },
				{ label: 'prefers-reduced-motion: reduce', paused: false, reduced: true },
			];

			for (const mode of modes) {
				mockMatchMedia(mode.reduced);

				for (const layout of ALL_LAYOUTS) {
					useCrewStore.setState({ txVisualLayout: layout, txVisualCollapsed: false });
					const { container, unmount } = render(
						<CrewChoreographyStage
							model={activeModel}
							theme={THEMES.dracula}
							colorBlindMode={false}
							paused={mode.paused}
							selectedParticipantId={null}
							hoveredParticipantId={null}
							hoveredBeatId={null}
							onSelectParticipant={vi.fn()}
							onHoverParticipant={vi.fn()}
							onHoverBeat={vi.fn()}
							onSelectBeat={vi.fn()}
						/>
					);
					const stageRoot = screen.getByTestId('crew-choreography-stage');
					expect(stageRoot.getAttribute('data-crew-stage-animate')).toBe('false');
					expect(
						container.querySelectorAll(ANIMATION_SELECTOR).length,
						`${layout} under ${mode.label} must have 0 active animations`
					).toBe(0);
					unmount();
				}

				// CrewTransactionsFeed with a running beat must also suppress animate-spin
				const runningBeat: CrewChoreographyBeat = {
					...activeModel.beats[0]!,
					id: 'beat-running-check',
					status: 'running',
				};
				const feedRender = render(
					<CrewTransactionsFeed
						theme={THEMES.dracula}
						colorBlindMode={false}
						paused={mode.paused}
						beats={[runningBeat]}
						participants={activeModel.allParticipants}
						selectedParticipantId={null}
					/>
				);
				expect(
					feedRender.container.querySelectorAll(ANIMATION_SELECTOR).length,
					`CrewTransactionsFeed under ${mode.label} must have 0 active animations`
				).toBe(0);
				feedRender.unmount();
			}
		});
	});

	// =========================================================================
	// 6. Adversarial Choreography Edge Cases (AUDIT-04-02)
	// =========================================================================
	describe('6. Adversarial choreography edge cases (AUDIT-04-02)', () => {
		it('renders >=3-node sub-slice cycles and duplicate S1.1 IDs across all 4 layouts with unique slice IDs and valid NaN/beat-N replay states', () => {
			const cycleAndDupGraph: CrewGraphModel = {
				taskId: 'adv-cycle-dup',
				revision: 1,
				generatedAtMs: 1_750_000_000_000,
				overallProgressPct: 60,
				activePhaseLabel: 'Wave 2',
				atStep: null,
				totalSteps: 4,
				boardAuditGates: {
					disjointOwnership: 'pass',
					verified1to4: 'pass',
					idempotentBoard: 'pass',
				},
				segments: [],
				nodes: [
					{
						id: 'coordinator',
						kind: 'coordinator',
						personaId: 'headhoncho',
						displayName: 'HeadHoncho',
						role: 'Coordinator',
						status: 'working',
						progressPct: 100,
						waveNumber: 1,
						layer: 0,
						laneIndex: 0,
						ownedPaths: [],
						checksHandles: [],
						tokensTotal: 1_000,
						costUsd: null,
						vvProduced: 1,
						reviewRounds: 0,
						maxReviewRounds: 3,
						lastActivityAtMs: null,
						clusterId: null,
					},
					{
						id: 'n-a',
						kind: 'worker',
						personaId: 'domaincraft-quant-01',
						displayName: 'Quant Alpha',
						role: 'S1 Core',
						status: 'working',
						progressPct: 50,
						waveNumber: 2,
						layer: 1,
						laneIndex: 1,
						ownedPaths: ['src/quant'],
						checksHandles: [],
						tokensTotal: 500,
						costUsd: null,
						vvProduced: 1,
						reviewRounds: 0,
						maxReviewRounds: 3,
						lastActivityAtMs: null,
						clusterId: null,
					},
					{
						id: 'n-b',
						kind: 'worker',
						personaId: 'domaincraft:fintech-auditor',
						displayName: 'Fintech Beta',
						role: 'S1.1 Duplicate A',
						status: 'working',
						progressPct: 50,
						waveNumber: 3,
						layer: 1,
						laneIndex: 2,
						ownedPaths: ['src/quant/a.ts'],
						checksHandles: [],
						tokensTotal: 400,
						costUsd: null,
						vvProduced: 1,
						reviewRounds: 0,
						maxReviewRounds: 3,
						lastActivityAtMs: null,
						clusterId: null,
					},
					{
						id: 'n-c',
						kind: 'worker',
						personaId: 'plugin:redteam-scanner',
						displayName: 'RedTeam Gamma',
						role: 'S1.1 Duplicate B',
						status: 'working',
						progressPct: 50,
						waveNumber: 3,
						layer: 1,
						laneIndex: 3,
						ownedPaths: ['src/quant/b.ts'],
						checksHandles: [],
						tokensTotal: 300,
						costUsd: null,
						vvProduced: 1,
						reviewRounds: 0,
						maxReviewRounds: 3,
						lastActivityAtMs: null,
						clusterId: null,
					},
				],
				edges: [],
				sequenceSteps: [
					{
						stepIndex: 0,
						postNumber: 1,
						fromNodeId: 'coordinator',
						toNodeId: 'n-a',
						kind: 'owns_slice',
						wireTag: '[HEADHONCHO-DECISION]',
						summary: 'Handed off S1 to Quant Alpha',
						verdict: 'info',
						timestampMs: null,
						latencyMs: null,
					},
					{
						stepIndex: 1,
						postNumber: 2,
						fromNodeId: 'n-a',
						toNodeId: 'n-b',
						kind: 'handoff',
						wireTag: null,
						summary: 'Cycle leg A -> B',
						verdict: 'info',
						timestampMs: null,
						latencyMs: null,
					},
					{
						stepIndex: 2,
						postNumber: 3,
						fromNodeId: 'n-b',
						toNodeId: 'n-c',
						kind: 'handoff',
						wireTag: null,
						summary: 'Cycle leg B -> C',
						verdict: 'info',
						timestampMs: null,
						latencyMs: null,
					},
					{
						stepIndex: 3,
						postNumber: 4,
						fromNodeId: 'n-c',
						toNodeId: 'n-a',
						kind: 'handoff',
						wireTag: null,
						summary: 'Cycle leg C -> A',
						verdict: 'info',
						timestampMs: null,
						latencyMs: null,
					},
				],
				overflowClusters: [],
				truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
				boardParseWarning: null,
			};

			const model = buildCrewChoreographyModel({
				session: null,
				allSessions: [],
				thoughtBuffers: {},
				roster: buildSampleCrewRoster(),
				activeTask: null,
				graph: cycleAndDupGraph,
			});

			expect(new Set(model.slices.map((s) => s.id)).size).toBe(model.slices.length);
			expect(model.slices.map((s) => s.id)).toEqual(['S1', 'S1.1', 'S1.2']);

			const nanSliced = sliceChoreographyAtBeat(model, Number.NaN);
			expect(nanSliced.beats.length).toBe(model.beats.length);
			expect(nanSliced.replayBeatCount).toBe(model.beats.length);
			expect(nanSliced.slices.every((s) => Boolean(s.holderParticipantId))).toBe(true);

			for (const layout of ALL_LAYOUTS) {
				useCrewStore.setState({ txVisualLayout: layout, txVisualCollapsed: false });
				const { unmount } = render(
					<CrewChoreographyStage
						model={nanSliced}
						theme={THEMES.dracula}
						colorBlindMode={false}
						paused={true}
						selectedParticipantId={null}
						hoveredParticipantId={null}
						hoveredBeatId={null}
						onSelectParticipant={vi.fn()}
						onHoverParticipant={vi.fn()}
						onHoverBeat={vi.fn()}
						onSelectBeat={vi.fn()}
					/>
				);
				expect(screen.getByTestId('crew-choreography-stage')).toBeInTheDocument();
				unmount();
			}
		});

		it('preserves nested spawner attribution, failed/verifier sub-slice states, sibling-tab isolation, and isBoardHistorical invariants end-to-end', () => {
			const t0 = 1_750_000_000_000;
			const focusedTab = makeTab({
				id: 'tab-adv-focus',
				name: 'Focused Prompt Tab',
				state: 'busy',
				logs: [
					{ id: 'u-adv', timestamp: t0, source: 'user', text: 'Run nested verification audit' },
					{
						id: 'sp-nb',
						timestamp: t0 + 100,
						source: 'tool',
						text: 'Agent',
						metadata: {
							toolState: {
								status: 'completed',
								input: { subagent_type: 'neckbeard', description: 'Core implementation' },
							},
						},
					},
					{
						id: 'sp-hip',
						timestamp: t0 + 200,
						source: 'tool',
						text: 'Agent',
						metadata: {
							parentToolUseId: 'sp-nb',
							toolState: {
								status: 'completed',
								input: { subagent_type: 'hipster', description: 'UI check' },
							},
						},
					},
					{
						id: 'hip-bash-fail',
						timestamp: t0 + 250,
						source: 'tool',
						text: 'Bash',
						metadata: {
							parentToolUseId: 'sp-hip',
							toolState: { status: 'failed', input: { command: 'npm run lint:css' } },
						},
					},
				],
			});
			const siblingTab = makeTab({
				id: 'tab-adv-sibling',
				name: 'Leaky Sibling Tab',
				state: 'busy',
				logs: [{ id: 'u-sib', timestamp: t0, source: 'user', text: 'Unrelated sibling work' }],
			});
			const session = makeSession([focusedTab, siblingTab], { id: 'sess-adv-iso' });
			const roster = buildSampleCrewRoster();
			const runs = extractSessionPromptRuns({
				session,
				allSessions: [session],
				thoughtBuffers: {},
				roster,
				graph: null,
			});
			const targetRun = runs.find((r) => r.tabId === 'tab-adv-focus')!;
			const model = buildCrewChoreographyModel({
				session,
				allSessions: [session],
				thoughtBuffers: {},
				roster,
				activeTask: null,
				graph: null,
				promptRun: targetRun,
				nowMs: t0 + 500,
			});

			expect(model.allParticipants.some((p) => p.id === 'tab:tab-adv-sibling')).toBe(false);
			expect(model.slices.find((s) => s.ownerPersonaId === 'hipster')?.status).toBe('pushback');

			const nestedHandoff = model.beats.find(
				(b) => b.phase === 'handoff' && b.toParticipantId === 'hipster'
			);
			expect(nestedHandoff?.fromParticipantId).toBe('neckbeard');

			const { unmount } = render(
				<CrewTransactionsFeed
					theme={THEMES.dracula}
					colorBlindMode={false}
					paused={true}
					beats={model.beats}
					participants={model.allParticipants}
					selectedParticipantId={null}
				/>
			);
			expect(screen.getByTestId('crew-handoff-pill-neckbeard-to-hipster')).toBeInTheDocument();
			unmount();

			// Cross-session running board must be marked historical so it never hijacks focusedTab
			const otherTask = {
				...buildSampleCrewTask(),
				status: 'running' as const,
				endedAtMs: null,
				maestroSessionId: 'sess-different',
			};
			expect(
				isBoardHistorical({
					graph: {
						taskId: otherTask.taskId,
						revision: 1,
						generatedAtMs: t0,
						overallProgressPct: 50,
						activePhaseLabel: 'Wave 1',
						atStep: null,
						totalSteps: 1,
						boardAuditGates: {
							disjointOwnership: 'pass',
							verified1to4: 'pass',
							idempotentBoard: 'pass',
						},
						segments: [],
						nodes: [],
						edges: [],
						sequenceSteps: [
							{
								stepIndex: 0,
								postNumber: 1,
								fromNodeId: 'user',
								toNodeId: 'coordinator',
								kind: 'brief',
								wireTag: '[CREW-DRAFT]',
								summary: 'Other session task',
								verdict: 'info',
								timestampMs: null,
								latencyMs: null,
							},
						],
						overflowClusters: [],
						truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
						boardParseWarning: null,
					},
					activeTask: otherTask,
					session,
					livePromptRun: targetRun,
				})
			).toBe(true);
		});
	});
});
