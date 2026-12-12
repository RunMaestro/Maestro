/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { THEMES } from '../../../../shared/themes';
import { AA_CONTRAST, contrastRatio } from '../../../../shared/colorContrast';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../../../shared/crew/constants';
import {
	CrewAvatar,
	CrewPersonaBadge,
	CrewPersonaGlyph,
	getCrewPersonaColor,
	getCrewPersonaTokens,
	isSafeAvatarDataUrl,
	resolvePersonaColorSlot,
	sanitizeBoardDisplayText,
	type CrewPersonaGlyphKind,
} from '../../../../renderer/components/Crew/crewTheme';
import { computeCrewDiagramLayout } from '../../../../renderer/components/Crew/crewDagLayout';
import type { CrewGraphModel, CrewGraphNode } from '../../../../shared/crew/types';

const ALL_THEMES = Object.values(THEMES);
const BUILTIN_IDS = CREW_BUILTIN_PERSONA_CATALOG.map((p) => p.id);
const FOUNDING_SIX = [
	'rainmaker',
	'propellerhead',
	'neckbeard',
	'hipster',
	'edgelord',
	'headhoncho',
];
const CUSTOM_OPEN_IDS = [
	'cipherpunk',
	'domaincraft:fintech-auditor',
	'plugin:acme-qa-bot',
	'node:slice-alpha',
	'tab:main-agent-01',
	'session-ephemeral-worker-99',
];

describe('crewTheme deterministic per-persona color & glyph tokens', () => {
	it('has zero hardcoded hex literals and zero em/en dashes in Crew theme/layout/roster files', () => {
		const files = [
			'src/renderer/components/Crew/crewTheme.tsx',
			'src/renderer/components/Crew/crewDagLayout.ts',
			'src/renderer/components/Crew/CrewRosterView.tsx',
			'src/renderer/components/Crew/CrewSessionRosterTab.tsx',
		];
		for (const rel of files) {
			const source = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
			expect(/#[0-9a-fA-F]{3,8}\b/.test(source), `Unexpected hex literal in ${rel}`).toBe(false);
			expect(/[\u2013\u2014]/.test(source), `Unexpected em/en dash in ${rel}`).toBe(false);
		}
	});

	it('resolves deterministic, ordering-independent slots for all 15 built-ins and open-string IDs', () => {
		expect(BUILTIN_IDS.length).toBe(15);

		// Founding 5 + headhoncho occupy the 6 maximally distinct slots 0..5
		expect(FOUNDING_SIX.map((id) => resolvePersonaColorSlot(id))).toEqual([0, 1, 2, 3, 4, 5]);

		// Case-insensitive and whitespace-tolerant normalization
		expect(resolvePersonaColorSlot('  RainMaker  ')).toBe(0);
		expect(resolvePersonaColorSlot('EDGELORD')).toBe(4);
		expect(resolvePersonaColorSlot(null)).toBe(0);
		expect(resolvePersonaColorSlot('')).toBe(0);

		// Deterministic regardless of evaluation order
		const forward = [...BUILTIN_IDS, ...CUSTOM_OPEN_IDS].map((id) => [
			id,
			resolvePersonaColorSlot(id),
		]);
		const reversed = [...BUILTIN_IDS, ...CUSTOM_OPEN_IDS]
			.reverse()
			.map((id) => [id, resolvePersonaColorSlot(id)])
			.reverse();
		expect(reversed).toEqual(forward);

		// Custom open-string IDs resolve non-negative integers and spread across slots
		const customSlots = CUSTOM_OPEN_IDS.map((id) => resolvePersonaColorSlot(id));
		for (const slot of customSlots) {
			expect(Number.isInteger(slot) && slot >= 0).toBe(true);
		}
		expect(new Set(customSlots).size).toBeGreaterThan(1);
	});

	it('maintains WCAG AA contrast (>= 4.5:1) across all 20 Maestro themes in normal and colorblind modes', () => {
		expect(ALL_THEMES.length).toBeGreaterThanOrEqual(20);
		const testIds: Array<string | null> = [...BUILTIN_IDS, ...CUSTOM_OPEN_IDS, null];

		for (const theme of ALL_THEMES) {
			for (const colorBlindMode of [false, true]) {
				for (const id of testIds) {
					const tokens = getCrewPersonaTokens(id, theme, colorBlindMode);
					for (const surface of [theme.colors.bgMain, theme.colors.bgSidebar, tokens.tint]) {
						const ratio = contrastRatio(tokens.text, surface);
						expect(
							ratio,
							`Low contrast (${ratio.toFixed(2)}) for persona=${String(id)} theme=${theme.id} cb=${colorBlindMode} text=${tokens.text} surface=${surface}`
						).toBeGreaterThanOrEqual(AA_CONTRAST);
					}
				}
			}
		}
	});

	it('never emits gray (#BBBBBB) or pure black (#000000) in colorblind mode', () => {
		const forbidden = new Set(['#bbbbbb', '#000000']);
		const theme = THEMES.dracula;
		const ids = [
			...BUILTIN_IDS,
			...CUSTOM_OPEN_IDS,
			...Array.from({ length: 40 }, (_, i) => `custom-persona-${i}`),
		];

		for (const id of ids) {
			const tokens = getCrewPersonaTokens(id, theme, true);
			expect(forbidden.has(tokens.solid.toLowerCase())).toBe(false);
		}
		for (let i = 0; i < 30; i += 1) {
			expect(forbidden.has(getCrewPersonaColor(i, theme, true).toLowerCase())).toBe(false);
		}

		// Founding 6 map to 6 distinct Wong/Okabe-Ito colors in colorblind mode
		const foundingCbSolids = FOUNDING_SIX.map((id) =>
			getCrewPersonaTokens(id, theme, true).solid.toLowerCase()
		);
		expect(new Set(foundingCbSolids).size).toBe(6);
	});

	it('shifts aliased ansiBright tokens on themes like Monokai so bright slots remain distinct', () => {
		const monokai = THEMES.monokai;
		const propellerTokens = getCrewPersonaTokens('propellerhead', monokai, false);
		const userchampTokens = getCrewPersonaTokens('userchamp', monokai, false);
		expect(propellerTokens.solid.toLowerCase()).not.toBe(userchampTokens.solid.toLowerCase());
	});

	it('renders CrewAvatar, CrewPersonaBadge, and all 10 CrewPersonaGlyph shapes with persona tokens', () => {
		const theme = THEMES.dracula;
		const { container } = render(
			React.createElement(
				'div',
				null,
				React.createElement(CrewAvatar, {
					profile: {
						id: 'edgelord',
						displayName: 'EdgeLord',
						squad: 'build',
						avatarDataUrl: null,
					},
					theme,
					colorBlindMode: false,
				}),
				React.createElement(CrewAvatar, {
					profile: {
						id: 'hipster',
						displayName: 'Hipster',
						squad: 'build',
						avatarDataUrl: null,
					},
					theme,
					colorBlindMode: false,
				}),
				React.createElement(CrewPersonaBadge, {
					personaId: 'rainmaker',
					displayName: 'RainMaker',
					theme,
					colorBlindMode: true,
				})
			)
		);

		// Same squad ('build'), different personas -> distinct accent bars on CrewAvatar
		const edgelordSvg = screen.getByTestId('crew-monogram-edgelord');
		const hipsterSvg = screen.getByTestId('crew-monogram-hipster');
		const edgelordBar = edgelordSvg.querySelectorAll('rect')[1]?.getAttribute('fill');
		const hipsterBar = hipsterSvg.querySelectorAll('rect')[1]?.getAttribute('fill');
		expect(edgelordBar).toBe(getCrewPersonaTokens('edgelord', theme, false).solid);
		expect(hipsterBar).toBe(getCrewPersonaTokens('hipster', theme, false).solid);
		expect(edgelordBar).not.toBe(hipsterBar);

		const badge = screen.getByTestId('crew-persona-badge-rainmaker');
		expect(badge.textContent).toContain('RainMaker');
		expect(container.querySelector('[data-glyph="star"]')).not.toBeNull();

		const allKinds: CrewPersonaGlyphKind[] = [
			'star',
			'diamond',
			'hex',
			'square',
			'triangle',
			'spark',
			'circle',
			'ring',
			'plus',
			'bar',
		];
		const { container: glyphContainer } = render(
			React.createElement(
				'div',
				null,
				...allKinds.map((kind) =>
					React.createElement(CrewPersonaGlyph, {
						key: kind,
						kind,
						color: theme.colors.accent,
					})
				)
			)
		);
		for (const kind of allKinds) {
			expect(glyphContainer.querySelector(`[data-glyph="${kind}"]`)).not.toBeNull();
		}
	});

	it('assigns deterministic persona colors in crewDagLayout independent of laneIndex or node order', () => {
		const theme = THEMES.dracula;
		const makeNode = (id: string, personaId: string, laneIndex: number): CrewGraphNode => ({
			id,
			personaId,
			displayName: personaId,
			role: 'Build',
			kind: 'worker',
			status: 'working',
			progressPct: 50,
			ownedPaths: [],
			checksHandles: [],
			waveNumber: 1,
			layer: 2,
			laneIndex,
			tokensTotal: 100,
			costUsd: 0.01,
			vvProduced: 1,
			reviewRounds: 0,
			maxReviewRounds: 3,
			lastActivityAtMs: 1_750_000_000_000,
			clusterId: null,
		});

		const nodeA = makeNode('n-edgelord', 'edgelord', 0);
		const nodeB = makeNode('n-hipster', 'hipster', 1);
		const graph: CrewGraphModel = {
			taskId: 't1',
			revision: 1,
			generatedAtMs: 1_750_000_000_000,
			overallProgressPct: 50,
			activePhaseLabel: 'Build',
			atStep: null,
			totalSteps: 2,
			boardAuditGates: {
				disjointOwnership: 'pass',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			segments: [],
			nodes: [nodeA, nodeB],
			edges: [],
			sequenceSteps: [],
			overflowClusters: [],
			truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
		};

		const dag1 = computeCrewDiagramLayout({
			view: 'activity',
			graph,
			visibleNodes: [nodeA, nodeB],
			visibleEdges: [],
			focalNodeIds: new Set(),
			theme,
			colorBlindMode: false,
		});
		const dag2 = computeCrewDiagramLayout({
			view: 'activity',
			graph,
			visibleNodes: [
				{ ...nodeB, laneIndex: 0 },
				{ ...nodeA, laneIndex: 1 },
			],
			visibleEdges: [],
			focalNodeIds: new Set(),
			theme,
			colorBlindMode: false,
		});

		const colorA1 = dag1.positionedNodes.find((n) => n.node.id === 'n-edgelord')?.color;
		const colorA2 = dag2.positionedNodes.find((n) => n.node.id === 'n-edgelord')?.color;
		expect(colorA1).toBe(getCrewPersonaTokens('edgelord', theme, false).solid);
		expect(colorA2).toBe(colorA1);

		const seq = computeCrewDiagramLayout({
			view: 'sequence',
			graph,
			visibleNodes: [nodeB, nodeA],
			visibleEdges: [],
			focalNodeIds: new Set(),
			theme,
			colorBlindMode: false,
		});
		const seqA = seq.positionedNodes.find((n) => n.node.id === 'n-edgelord')?.color;
		expect(seqA).toBe(colorA1);
	});

	it('sanitizes 60 KB ReDoS payloads in linear time (< 250ms under load) and strips >600-char tags, nested tags, and dangerous Markdown URLs', () => {
		const repeatedImg = '!['.repeat(30_000);
		const t0 = performance.now();
		sanitizeBoardDisplayText(repeatedImg);
		expect(performance.now() - t0).toBeLessThan(250);

		const repeatedTag = '<a'.repeat(30_000);
		const t1 = performance.now();
		sanitizeBoardDisplayText(repeatedTag);
		expect(performance.now() - t1).toBeLessThan(250);

		// Repeated Markdown openers sharing an unterminated destination with long whitespace
		const unterminatedDest = `${'['.repeat(10_000)}](${' '.repeat(10_000)}end`;
		const t2 = performance.now();
		const unterminatedOut = sanitizeBoardDisplayText(unterminatedDest);
		expect(performance.now() - t2).toBeLessThan(250);
		expect(unterminatedOut.length).toBe(unterminatedDest.length);

		const longImgTag = `<img src="x" data-pad="${'z'.repeat(650)}" onerror="alert(1)">`;
		const nested = '<scr<script>ipt>hi</scr</script>ipt>';
		const md =
			'![pic](https://evil.example/x.png) ![ang](<https://evil.example/y.png>) [x](javascript:alert(1))\n[r]: //evil.example/z.png';
		const out = sanitizeBoardDisplayText(`${longImgTag} ${nested} ${md}`);
		expect(out).not.toContain('<img');
		expect(out).not.toContain('<script');
		expect(out).not.toContain('</script');
		expect(out).not.toContain('evil.example');
		expect(out).not.toContain('javascript:');
		expect(out).toContain('[image omitted: pic]');
	});

	it('accepts only strictly validated raster data URLs or host-generated base64 monogram SVGs in isSafeAvatarDataUrl (SEC-07)', () => {
		const validPng = 'data:image/png;base64,iVBORw0KGgo=';
		const validWebp = 'data:image/webp;base64,UklGRhIAAABXRUJQ';
		const hostMonogramSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">' +
			'<rect x="2" y="2" width="60" height="60" rx="14" fill="#18181B" stroke="#2563EB" stroke-width="3"/>' +
			'<text x="32" y="39" text-anchor="middle">EL</text></svg>';
		const validMonogram = `data:image/svg+xml;base64,${Buffer.from(hostMonogramSvg, 'utf8').toString('base64')}`;

		expect(isSafeAvatarDataUrl(validPng)).toBe(true);
		expect(isSafeAvatarDataUrl(validWebp)).toBe(true);
		expect(isSafeAvatarDataUrl(validMonogram)).toBe(true);

		// Reject raw unencoded SVG, malicious base64 SVG, GIF, external URLs, and unanchored strings
		const xssSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><script>alert(1)</script></svg>';
		const xssMonogram = `data:image/svg+xml;base64,${Buffer.from(xssSvg, 'utf8').toString('base64')}`;
		expect(isSafeAvatarDataUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBe(false);
		expect(isSafeAvatarDataUrl(xssMonogram)).toBe(false);
		expect(isSafeAvatarDataUrl('data:image/gif;base64,R0lGODlhAQABAAAAACw=')).toBe(false);
		expect(isSafeAvatarDataUrl('data:image/png;base64,iVBORw0KGgo= trailing')).toBe(false);
		expect(isSafeAvatarDataUrl('https://evil.example/a.png')).toBe(false);
	});
});
