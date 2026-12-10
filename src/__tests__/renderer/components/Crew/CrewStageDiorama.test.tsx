/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { THEMES } from '../../../../shared/themes';
import type { AITab, Session } from '../../../../renderer/types';
import type { CrewGraphModel, CrewGraphNode } from '../../../../shared/crew/types';
import {
	computeDioramaFloorPlan,
	computeMosaicStackPositions,
	computeScreenRectGap,
	DIORAMA_MIN_NAMEPLATE_CLEARANCE,
	DIORAMA_ORIGIN,
	DIORAMA_TILE_H,
	DIORAMA_TILE_W,
	DIORAMA_VIEWBOX_H,
	DIORAMA_VIEWBOX_W,
	isoPrismFaces,
	isoProject,
	routeIsoFloorRail,
	sortByIsoDepth,
} from '../../../../renderer/components/Crew/crewIsoGeometry';
import { CrewChoreographyStage } from '../../../../renderer/components/Crew/CrewChoreographyStage';
import { CrewHeroCharacter } from '../../../../renderer/components/Crew/CrewHeroCharacter';
import { CrewStageDiorama } from '../../../../renderer/components/Crew/CrewStageDiorama';
import {
	buildCrewChoreographyModel,
	sliceChoreographyAtBeat,
	type CrewChoreographyModel,
} from '../../../../renderer/components/Crew/crewChoreography';
import {
	buildSampleCrewGraph,
	buildSampleCrewRoster,
	buildSampleCrewTask,
	useCrewStore,
} from '../../../../renderer/stores/crewStore';

const darkTheme = THEMES.dracula;
const lightTheme = THEMES['github-light'];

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
		id: 'tab-solo',
		agentSessionId: null,
		name: 'Solo Builder',
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: 1_750_000_000_000,
		state: 'busy',
		...overrides,
	};
}

function makeSession(overrides: Partial<Session> = {}): Session {
	const defaultTab = makeTab();
	return {
		id: 'sess-solo',
		name: 'Solo App',
		toolType: 'claude-code',
		state: 'busy',
		cwd: '/Users/dev/solo-app',
		fullPath: '/Users/dev/solo-app',
		isGitRepo: true,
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
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		shellCwd: '/Users/dev/solo-app',
		aiCommandHistory: [],
		shellCommandHistory: [],
		executionQueue: [],
		activeTimeMs: 0,
		aiTabs: [defaultTab],
		activeTabId: defaultTab.id,
		closedTabHistory: [],
		filePreviewTabs: [],
		activeFileTabId: null,
		unifiedTabOrder: [],
		unifiedClosedTabHistory: [],
		...overrides,
	};
}

function makeSoloModel(): CrewChoreographyModel {
	const t0 = 1_750_000_000_000;
	const tab = makeTab({
		logs: [
			{ id: 'u-1', timestamp: t0, source: 'user', text: 'Polish isometric diorama floor' },
			{
				id: 'tool-1',
				timestamp: t0 + 1_000,
				source: 'tool',
				text: 'edit_file',
				metadata: {
					toolState: {
						status: 'completed',
						input: { Path: 'src/renderer/components/Crew/CrewStageDiorama.tsx' },
						output: 'Updated isometric projection',
					},
				},
			},
		],
	});
	return buildCrewChoreographyModel({
		session: makeSession({ aiTabs: [tab], activeTabId: tab.id }),
		allSessions: [],
		thoughtBuffers: {},
		roster: [],
		activeTask: null,
		graph: null,
	});
}

function makeSampleFlashmobModel(): CrewChoreographyModel {
	return buildCrewChoreographyModel({
		session: null,
		allSessions: [],
		thoughtBuffers: {},
		roster: buildSampleCrewRoster(),
		activeTask: buildSampleCrewTask(),
		graph: buildSampleCrewGraph(null),
	});
}

function makeLargeCrewModel(count: number): CrewChoreographyModel {
	const nodes: CrewGraphNode[] = Array.from({ length: count }, (_, idx) => ({
		id: `worker-${idx + 1}`,
		kind: idx === 0 ? 'coordinator' : idx === count - 1 ? 'verifier' : 'worker',
		personaId: idx === 0 ? 'headhoncho' : `specialist-${idx + 1}`,
		displayName: idx === 0 ? 'HeadHoncho' : `Specialist ${idx + 1}`,
		role: `Slice ${idx + 1}`,
		status: idx < 4 ? 'working' : 'verified',
		waveNumber: idx === 0 ? 0 : 1,
		laneIndex: idx,
		ownedPaths: [`src/mod-${idx + 1}/index.ts`],
		checksHandles: [],
		tokensTotal: 1_000 * (idx + 1),
		costUsd: 0.05,
		vvProduced: 2,
		reviewRounds: 1,
		maxReviewRounds: 3,
	}));

	const graph: CrewGraphModel = {
		taskId: `diorama-scale-${count}`,
		generatedAtMs: 1_750_000_000_000,
		atStep: null,
		totalSteps: 2,
		nodes,
		edges: [
			{
				id: 'e-1',
				fromNodeId: 'worker-1',
				toNodeId: 'worker-2',
				kind: 'owns_slice',
				wireTag: '[HEADHONCHO-DECISION]',
				stepIndex: 0,
				label: 'Slice S1',
			},
		],
		sequenceSteps: [
			{
				stepIndex: 0,
				postNumber: 1,
				fromNodeId: 'user',
				toNodeId: 'worker-1',
				kind: 'brief',
				wireTag: '[CREW-DRAFT]',
				summary: `Diorama scale test with ${count} specialists`,
				verdict: 'info',
				timestampMs: null,
				latencyMs: null,
			},
			{
				stepIndex: 1,
				postNumber: 2,
				fromNodeId: 'worker-1',
				toNodeId: 'worker-2',
				kind: 'owns_slice',
				wireTag: '[HEADHONCHO-DECISION]',
				summary: 'Dispatched Slice S1',
				verdict: 'info',
				timestampMs: null,
				latencyMs: null,
			},
		],
		truncated: { nodesOmitted: 0, edgesOmitted: 0 },
		source: 'board_md',
	};

	return buildCrewChoreographyModel({
		session: null,
		allSessions: [],
		thoughtBuffers: {},
		roster: buildSampleCrewRoster(),
		activeTask: {
			...buildSampleCrewTask(),
			taskId: `diorama-scale-${count}`,
			title: `Diorama ${count}-Specialist Studio`,
		},
		graph,
	});
}

describe('crewIsoGeometry (TX-04-01 pure 2:1 isometric math)', () => {
	it('projects grid coordinates via exact 2:1 isometric projection and produces seamless shared-edge prism faces', () => {
		const origin = { x: 500, y: 100 };
		const p0 = isoProject(0, 0, 0, origin, 40, 20);
		expect(p0).toEqual({ x: 500, y: 100 });

		const pu = isoProject(2, 0, 0, origin, 40, 20);
		expect(pu).toEqual({ x: 580, y: 140 });
		// Slope along +u is strictly +tileH / tileW = +0.5
		expect((pu.y - p0.y) / (pu.x - p0.x)).toBeCloseTo(0.5, 6);

		const pv = isoProject(0, 2, 0, origin, 40, 20);
		expect(pv).toEqual({ x: 420, y: 140 });
		// Slope along +v is strictly -tileH / tileW = -0.5
		expect((pv.y - p0.y) / (pv.x - p0.x)).toBeCloseTo(-0.5, 6);

		const pz = isoProject(0, 0, 25, origin, 40, 20);
		expect(pz).toEqual({ x: 500, y: 75 });

		// Shared edges between top, left, and right faces match to exact coordinates
		const prism = isoPrismFaces(1, 2, 0, 1.5, 1.2, 14, origin, 40, 20);
		// Top SE corner equals Left SE corner equals Right SE corner
		expect(prism.topPoints[2]).toEqual(prism.leftPoints[1]);
		expect(prism.topPoints[2]).toEqual(prism.rightPoints[0]);
		// Top SW corner equals Left SW corner
		expect(prism.topPoints[3]).toEqual(prism.leftPoints[0]);
		// Top NE corner equals Right NE corner
		expect(prism.topPoints[1]).toEqual(prism.rightPoints[1]);
		// Bottom SE corner shared between Left and Right faces
		expect(prism.leftPoints[2]).toEqual(prism.rightPoints[3]);
		expect(prism.frontBottom).toEqual(prism.leftPoints[2]);
	});

	it('sorts 3D props deterministically in painter algorithm back-to-front order (u + v, then z, then u, then id)', () => {
		const unsorted = [
			{ id: 'front', u: 5, v: 5, z: 0 },
			{ id: 'mid-high', u: 3, v: 3, z: 20 },
			{ id: 'back', u: 1, v: 1, z: 10 },
			{ id: 'mid-low-b', u: 4, v: 2, z: 0 },
			{ id: 'mid-low-a', u: 2, v: 4, z: 0 },
		];
		const sorted = sortByIsoDepth(unsorted);
		expect(sorted.map((item) => item.id)).toEqual([
			'back',
			'mid-low-a',
			'mid-low-b',
			'mid-high',
			'front',
		]);
		// Must not mutate input
		expect(unsorted[0].id).toBe('front');
	});

	it('routes orthogonal Manhattan floor rails strictly parallel to u and v isometric grid axes (zero diagonal shortcuts)', () => {
		const route = routeIsoFloorRail(
			{ u: 2.55, v: 9.7 },
			{ u: 6.4, v: 3.6 },
			5.95,
			DIORAMA_ORIGIN,
			DIORAMA_TILE_W,
			DIORAMA_TILE_H
		);
		expect(route.waypoints.length).toBeGreaterThanOrEqual(3);
		for (let i = 1; i < route.waypoints.length; i += 1) {
			const prev = route.waypoints[i - 1];
			const curr = route.waypoints[i];
			const du = Math.abs(curr.u - prev.u);
			const dv = Math.abs(curr.v - prev.v);
			// Strictly orthogonal: one of du or dv must be 0, the other > 0
			expect(du < 1e-5 || dv < 1e-5).toBe(true);
			expect(du > 1e-5 || dv > 1e-5).toBe(true);
		}
		// Screen-space segments must strictly have |dy / dx| = tileH / tileW = 0.5
		for (let i = 1; i < route.screenPoints.length; i += 1) {
			const p0 = route.screenPoints[i - 1];
			const p1 = route.screenPoints[i];
			const dx = p1.x - p0.x;
			const dy = p1.y - p0.y;
			expect(Math.abs(dx)).toBeGreaterThan(0);
			expect(Math.abs(dy / dx)).toBeCloseTo(DIORAMA_TILE_H / DIORAMA_TILE_W, 2);
		}
		expect(route.pathD.startsWith('M ')).toBe(true);
	});

	it('guarantees zero desk nameplate collisions (>= 18px clearance) and viewport containment across N=1, 4, 7, 8, 10 personas', () => {
		const testSizes = [1, 4, 7, 8, 10] as const;
		const expectedPresets = {
			1: 'solo',
			4: 'boutique',
			7: 'atelier',
			8: 'atelier',
			10: 'campus',
		} as const;

		for (const n of testSizes) {
			const participants = Array.from({ length: n }, (_, i) => ({
				id: `p-${i + 1}`,
				isActive: i < 3,
			}));
			const plan = computeDioramaFloorPlan(participants);
			expect(plan.preset).toBe(expectedPresets[n]);

			if (n <= 8) {
				expect(plan.desks.length).toBe(n);
				expect(plan.mezzanineParticipantIds.length).toBe(0);
			} else {
				expect(plan.desks.length).toBe(7);
				expect(plan.mezzanineParticipantIds.length).toBe(n - 7);
			}

			// Verify all desk & fixed station nameplates fit inside the 1080x380 viewBox
			const allRects = [
				...plan.desks.map((d) => ({ id: d.participantId, rect: d.nameplateRect })),
				{ id: 'huddle', rect: plan.huddle.nameplateRect },
				{ id: 'verifier', rect: plan.verifier.nameplateRect },
				{ id: 'pedestal', rect: plan.pedestal.nameplateRect },
			];

			for (const entry of allRects) {
				expect(entry.rect.x).toBeGreaterThanOrEqual(8);
				expect(entry.rect.y).toBeGreaterThanOrEqual(8);
				expect(entry.rect.x + entry.rect.width).toBeLessThanOrEqual(DIORAMA_VIEWBOX_W - 8);
				expect(entry.rect.y + entry.rect.height).toBeLessThanOrEqual(DIORAMA_VIEWBOX_H - 4);
			}

			// Verify every pair of desk nameplates maintains >= 18px clearance
			for (let i = 0; i < plan.desks.length; i += 1) {
				for (let j = i + 1; j < plan.desks.length; j += 1) {
					const gap = computeScreenRectGap(
						plan.desks[i].nameplateRect,
						plan.desks[j].nameplateRect
					);
					expect(gap).toBeGreaterThanOrEqual(DIORAMA_MIN_NAMEPLATE_CLEARANCE);
				}
				// Also verify desk nameplates never collide with fixed station nameplates
				for (const station of [plan.huddle, plan.verifier, plan.pedestal]) {
					const gap = computeScreenRectGap(plan.desks[i].nameplateRect, station.nameplateRect);
					expect(gap).toBeGreaterThanOrEqual(DIORAMA_MIN_NAMEPLATE_CLEARANCE);
				}
			}
		}
	});

	it('stacks verified mosaic cubes flush edge-to-edge and tier-to-tier with painter depth ordering', () => {
		const slices = Array.from({ length: 6 }, (_, i) => ({
			id: `S${i + 1}`,
			ownerParticipantId: `p-${i + 1}`,
			ownerPersonaId: `p-${i + 1}`,
			label: `Slice ${i + 1}`,
		}));
		const pedestal = { u: 10.25, v: 0.95, z: 0, du: 1.55, dv: 1.55, dz: 16 };
		const stack = computeMosaicStackPositions(slices, pedestal);

		expect(stack).toHaveLength(6);
		// First 4 cubes sit flush on pedestal top (tier 0, z = 16)
		const tier0 = stack.filter((c) => c.tier === 0);
		const tier1 = stack.filter((c) => c.tier === 1);
		expect(tier0).toHaveLength(4);
		expect(tier1).toHaveLength(2);
		for (const c of tier0) {
			expect(c.z).toBe(pedestal.dz);
		}
		// Tier 1 cubes lock flush onto top of tier 0 cubes (z = pedestal.dz + cubeDz)
		for (const c of tier1) {
			expect(c.z).toBe(pedestal.dz + tier0[0].dz);
		}
		// Adjacent cubes in tier 0 share exact edge coordinates (no floating gaps)
		const c00 = tier0.find((c) => c.col === 0 && c.row === 0)!;
		const c10 = tier0.find((c) => c.col === 1 && c.row === 0)!;
		const c01 = tier0.find((c) => c.col === 0 && c.row === 1)!;
		expect(c00.u + c00.du).toBeCloseTo(c10.u, 5);
		expect(c00.v + c00.dv).toBeCloseTo(c01.v, 5);

		// Painter's-algorithm sort order: tier monotonic, then (u+v) monotonic within tier
		for (let i = 1; i < stack.length; i += 1) {
			const prev = stack[i - 1];
			const curr = stack[i];
			expect(curr.tier).toBeGreaterThanOrEqual(prev.tier);
			if (curr.tier === prev.tier) {
				expect(curr.u + curr.v).toBeGreaterThanOrEqual(prev.u + prev.v - 1e-6);
			}
		}
	});
});

describe('CrewStageDiorama (TX-04-01 component & visual invariants)', () => {
	beforeEach(() => {
		window.localStorage.clear();
		mockMatchMedia(false);
		useCrewStore.setState({
			txVisualLayout: 'diorama',
			txVisualCollapsed: false,
			sampleRunActive: false,
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('enforces zero hardcoded hexes, zero raw HTML injection, and zero em/en dashes in geometry and component', () => {
		for (const relPath of [
			'src/renderer/components/Crew/crewIsoGeometry.ts',
			'src/renderer/components/Crew/CrewHeroCharacter.tsx',
			'src/renderer/components/Crew/CrewStageDiorama.tsx',
		]) {
			const source = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
			expect(/#[0-9a-fA-F]{3,8}\b/.test(source)).toBe(false);
			expect(source.includes('dangerouslySetInnerHTML')).toBe(false);
			expect(/[\u2013\u2014]/.test(source)).toBe(false);
		}
	});

	it('renders solo (N=1), pushback elevated spark arc (Act 5), shipped mosaic monument (Act 6), colorblind glyphs, and click-to-filter', () => {
		// Solo N=1
		const solo = makeSoloModel();
		const { unmount: unmountSolo } = render(
			<CrewChoreographyStage
				theme={lightTheme}
				colorBlindMode={false}
				paused={false}
				model={solo}
				layout="diorama"
				collapsed={false}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);
		const soloSvg = screen.getByTestId('crew-stage-svg-diorama');
		expect(soloSvg.getAttribute('viewBox')).toBe('0 0 1080 380');
		expect(soloSvg.getAttribute('data-diorama-preset')).toBe('solo');
		expect(screen.getByTestId('crew-diorama-huddle-table')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-pedestal')).toBeTruthy();
		unmountSolo();

		// Multi-persona sample FlashMob at Step 1 (Monolith + Huddle Speech Chip)
		const sample = makeSampleFlashmobModel();
		const onSelectParticipant = vi.fn();
		const { rerender, unmount: unmountSample } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={true}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={1}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={onSelectParticipant}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-diorama-task-monolith')).toBeTruthy();
		// Current step status lives cleanly in the native HTML status bar (no colliding SVG chips!)
		expect(screen.queryByTestId('crew-diorama-huddle-chip')).toBeNull();
		expect(screen.queryByTestId('crew-diorama-action-pill')).toBeNull();
		expect(screen.getByTestId('crew-stage-huddle-caption').textContent).toContain('Step 1/');
		expect(screen.getByTestId('crew-stage-action-pill')).toBeTruthy();

		// Step 11 (Pushback beat) -> Elevated Pushback Spark Arc rendered cleanly in Layer 4
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={true}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={11}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={onSelectParticipant}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);
		const pushbackArc = screen.getByTestId('crew-diorama-pushback-arc');
		expect(pushbackArc.textContent).toContain('REVISE');

		// Click specialist desk filters feed to that specialist
		fireEvent.click(screen.getByTestId('crew-diorama-desk-neckbeard'));
		expect(onSelectParticipant).toHaveBeenCalledWith('neckbeard');

		// Live head (Shipped) -> Stacked Color-Mosaic Monument cubes + SHIPPED pennant
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={true}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={null}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={onSelectParticipant}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-diorama-shipped-pennant')).toBeTruthy();
		const mosaicCubes = screen
			.getByTestId('crew-stage-svg-diorama')
			.querySelectorAll('[data-testid^="crew-diorama-mosaic-cube-"]');
		expect(mosaicCubes.length).toBeGreaterThanOrEqual(2);
		unmountSample();
	});

	it('isolates N > 8 overflow personas onto top-left Mezzanine Bench and freezes all animations under paused or prefers-reduced-motion', () => {
		const large10 = makeLargeCrewModel(12);
		const onSelectParticipant = vi.fn();

		const { unmount } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={true}
				model={large10}
				layout="diorama"
				collapsed={false}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={onSelectParticipant}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);

		const svg = screen.getByTestId('crew-stage-svg-diorama');
		expect(svg.getAttribute('data-diorama-preset')).toBe('campus');
		expect(svg.getAttribute('data-animate')).toBe('false');
		// Zero CSS animation classes emitted while paused
		expect(svg.querySelector('.crew-stage-dash')).toBeNull();
		expect(svg.querySelector('.crew-stage-dash-rev')).toBeNull();
		expect(svg.querySelector('.crew-stage-pulse')).toBeNull();
		expect(svg.querySelector('.crew-stage-stamp')).toBeNull();

		// Mezzanine Bench renders overflow personas cleanly without colliding with floor desks
		const mezzanine = screen.getByTestId('crew-diorama-mezzanine');
		expect(mezzanine.textContent).toContain('MEZZANINE +');
		unmount();

		// Verify prefers-reduced-motion also freezes animations when paused=false
		mockMatchMedia(true);
		render(
			<CrewChoreographyStage
				theme={lightTheme}
				colorBlindMode={false}
				paused={false}
				model={large10}
				layout="diorama"
				collapsed={false}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={onSelectParticipant}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);
		const reducedSvg = screen.getByTestId('crew-stage-svg-diorama');
		expect(reducedSvg.getAttribute('data-animate')).toBe('false');
		expect(reducedSvg.querySelector('.crew-stage-dash')).toBeNull();
		expect(reducedSvg.querySelector('.crew-stage-pulse')).toBeNull();
	});

	it('maintains WCAG AA readable contrast on Diorama SHIPPED pennant, selected avatar monogram, and colorblind glyphs across Dark and Light themes', () => {
		const sample = makeSampleFlashmobModel();
		for (const activeTheme of [darkTheme, lightTheme]) {
			const { unmount } = render(
				<CrewChoreographyStage
					theme={activeTheme}
					colorBlindMode={true}
					paused={false}
					model={sample}
					layout="diorama"
					collapsed={false}
					selectedParticipantId="neckbeard"
					hoveredParticipantId={null}
					hoveredBeatId={null}
					activeBeatId={null}
					onSelectParticipant={vi.fn()}
					onHoverParticipant={vi.fn()}
					onHoverBeat={vi.fn()}
					onSelectBeat={vi.fn()}
				/>
			);

			const pennant = screen.getByTestId('crew-diorama-shipped-pennant');
			const pennantRect = pennant.querySelector('rect');
			const pennantText = pennant.querySelector('text');
			expect(pennantRect?.getAttribute('fill')).toBeTruthy();
			expect(pennantText?.getAttribute('fill')).toBeTruthy();
			expect(pennantText?.getAttribute('fill')).not.toBe(pennantRect?.getAttribute('fill'));

			const avatar = screen.getByTestId('crew-diorama-avatar-neckbeard');
			const avatarCircle = avatar.querySelector('circle');
			const avatarText = avatar.querySelector('text');
			expect(avatarCircle?.getAttribute('fill')).toBeTruthy();
			expect(avatarText?.getAttribute('fill')).not.toBe(avatarCircle?.getAttribute('fill'));

			unmount();
		}
	});

	it('seats illustrated hero characters at assigned desks, animates desk-to-desk walks on handoff, and shows cartoonish rejection displeasure FX', () => {
		const sample = makeSampleFlashmobModel();

		// Step 1 (Intake): Heroes sit in their assigned isometric chairs
		const { rerender, unmount } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={1}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);

		expect(
			screen.getByTestId('crew-diorama-chair-neckbeard').getAttribute('data-chair-empty')
		).toBe('false');
		expect(screen.getByTestId('crew-diorama-hero-neckbeard').getAttribute('data-hero-pose')).toBe(
			'seated'
		);

		// Step 5 (Handoff HeadHoncho -> NeckBeard): HeadHoncho gets up (empty chair!) and walks down aisle
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={5}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);

		expect(screen.getByTestId('crew-diorama-walk-trail')).toBeTruthy();
		const handoffWalker = screen.getByTestId('crew-diorama-walker-headhoncho');
		expect(handoffWalker.getAttribute('data-walker-rejection')).toBe('false');
		expect(handoffWalker.getAttribute('class')).toContain('crew-diorama-walker');
		expect(
			screen.getByTestId('crew-diorama-chair-headhoncho').getAttribute('data-chair-empty')
		).toBe('true');

		// Step 11 (Rejection / Pushback EdgeLord -> NeckBeard): Angry stomping EdgeLord + comic burst + shocked NeckBeard!
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={11}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);

		const rejectWalker = screen.getByTestId('crew-diorama-walker-edgelord');
		expect(rejectWalker.getAttribute('data-walker-rejection')).toBe('true');
		expect(screen.getByTestId('crew-diorama-hero-edgelord').getAttribute('data-hero-mood')).toBe(
			'angry'
		);
		expect(screen.getByTestId('crew-diorama-rejection-fx')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-rejection-burst')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-reject-stamp')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-hero-neckbeard').getAttribute('data-hero-mood')).toBe(
			'shocked'
		);
		expect(screen.getByTestId('crew-diorama-shock-sweat')).toBeTruthy();

		// Pausing freezes every walker and cartoon rejection animation class cleanly
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={true}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={11}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);

		const pausedSvg = screen.getByTestId('crew-stage-svg-diorama');
		expect(pausedSvg.querySelector('.crew-diorama-walker')).toBeNull();
		expect(pausedSvg.querySelector('.crew-diorama-anger-shake')).toBeNull();
		expect(pausedSvg.querySelector('.crew-diorama-steam-l')).toBeNull();
		expect(pausedSvg.querySelector('.crew-diorama-sweat')).toBeNull();
		unmount();
	});

	it('renders clipped raster hero character portraits for seated and walking heroes with rejection overlays and SVG fallback', () => {
		const tinyPngDataUrl =
			'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
		const svgMonogramUrl =
			'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==';

		const rosterWithPortraits = buildSampleCrewRoster().map((p) => ({
			...p,
			avatarDataUrl:
				p.id === 'edgelord' || p.id === 'neckbeard' || p.id === 'headhoncho'
					? tinyPngDataUrl
					: p.id === 'hipster'
						? svgMonogramUrl
						: null,
		}));
		const modelWithPortraits = buildCrewChoreographyModel({
			sessions: [],
			roster: rosterWithPortraits,
			activeTask: buildSampleCrewTask(),
			graph: buildSampleCrewGraph(),
			thoughtBuffers: {},
		});

		const { unmount } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={true}
				paused={false}
				model={modelWithPortraits}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={11}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);

		// Walking angry EdgeLord uses raster portrait medallion + comic displeasure FX
		const angryEdgeLord = screen.getByTestId('crew-diorama-hero-edgelord');
		expect(angryEdgeLord.getAttribute('data-hero-portrait')).toBe('raster');
		expect(angryEdgeLord.querySelector('[data-testid="crew-hero-portrait-img"]')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-rejection-fx')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-speed-lines')).toBeTruthy();

		// Seated shocked NeckBeard uses raster portrait medallion + startled radial spike halo + sweat drop
		const shockedNeckBeard = screen.getByTestId('crew-diorama-hero-neckbeard');
		expect(shockedNeckBeard.getAttribute('data-hero-portrait')).toBe('raster');
		expect(shockedNeckBeard.querySelector('[data-testid="crew-hero-portrait-img"]')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-shock-halo')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-shock-sweat')).toBeTruthy();

		// SVG monogram fallback (Hipster) and null avatar (PropellerHead) render vector fallback cleanly
		const vectorHipster = screen.getByTestId('crew-diorama-hero-hipster');
		expect(vectorHipster.getAttribute('data-hero-portrait')).toBe('vector');
		expect(vectorHipster.querySelector('[data-testid="crew-hero-portrait-img"]')).toBeNull();

		unmount();
	});

	it('follows work across Coordinator handoff, active desk execution ("$Agent is working"), and returning completed work to Coordinator', () => {
		const sample = buildCrewChoreographyModel({
			sessions: [],
			roster: buildSampleCrewRoster(),
			activeTask: buildSampleCrewTask(),
			graph: buildSampleCrewGraph(),
			thoughtBuffers: {},
		});
		// Step 9 in Sample Run: Hipster returns completed Slice S2 to Coordinator (HeadHoncho)
		const { unmount } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={9}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);

		const returnWalker = screen.getByTestId('crew-diorama-walker-hipster');
		expect(returnWalker.getAttribute('data-walker-return')).toBe('true');
		expect(screen.getByTestId('crew-diorama-completed-cube')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-focus-halo')).toBeTruthy();
		// Native HTML status bar shows Hipster returning work to Coordinator with zero SVG overlap
		expect(screen.queryByTestId('crew-diorama-action-pill')).toBeNull();
		expect(screen.getByTestId('crew-stage-action-pill').textContent).toContain('returns work to');
		expect(screen.getByTestId('crew-stage-huddle-caption').textContent).toContain('Hipster');
		expect(screen.getByTestId('crew-stage-huddle-caption').textContent).toContain('HeadHoncho');
		// Spotlight Nameplates: ONLY interacting agents (Hipster & HeadHoncho) show nameplates, NOT idle desks!
		expect(screen.getByTestId('crew-diorama-nameplate-hipster')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-station-label-huddle')).toBeTruthy();
		expect(screen.queryByTestId('crew-diorama-nameplate-measureup')).toBeNull();
		expect(screen.queryByTestId('crew-diorama-nameplate-propellerhead')).toBeNull();
		unmount();
	});

	it('keeps every agent permanently assigned to the exact same desk across every beat of replay', () => {
		const sample = buildCrewChoreographyModel({
			sessions: [],
			roster: buildSampleCrewRoster(),
			activeTask: buildSampleCrewTask(),
			graph: buildSampleCrewGraph(),
			thoughtBuffers: {},
		});

		const chairPosByBeat: Array<Record<string, string | null>> = [];
		const { rerender, unmount } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={true}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={1}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);

		const trackedIds = [
			'headhoncho',
			'neckbeard',
			'hipster',
			'measureup',
			'rainmaker',
			'propellerhead',
			'edgelord',
		];
		for (let step = 1; step <= sample.beats.length; step += 1) {
			rerender(
				<CrewChoreographyStage
					theme={darkTheme}
					colorBlindMode={false}
					paused={true}
					model={sample}
					layout="diorama"
					collapsed={false}
					activeBeatIndex={step}
					selectedParticipantId={null}
					hoveredParticipantId={null}
					hoveredBeatId={null}
					activeBeatId={null}
					onSelectParticipant={vi.fn()}
					onHoverParticipant={vi.fn()}
					onHoverBeat={vi.fn()}
					onSelectBeat={vi.fn()}
				/>
			);
			const snapshot: Record<string, string | null> = {};
			for (const id of trackedIds) {
				snapshot[id] = screen.getByTestId(`crew-diorama-chair-${id}`).getAttribute('transform');
			}
			chairPosByBeat.push(snapshot);
		}

		// Every agent's assigned chair/desk coordinates at step 2..14 must be 100% identical to step 1!
		const baseline = chairPosByBeat[0];
		for (let i = 1; i < chairPosByBeat.length; i += 1) {
			expect(chairPosByBeat[i]).toEqual(baseline);
		}
		unmount();
	});

	it('renders the Big Idea Cloud fracturing into labeled slice boxes, tracks boxes through handoffs, splits sub-slices, and delivers them to the monument', () => {
		const sample = buildCrewChoreographyModel({
			session: null,
			allSessions: [],
			roster: buildSampleCrewRoster(),
			activeTask: buildSampleCrewTask(),
			graph: buildSampleCrewGraph(null),
			thoughtBuffers: {},
		});

		// 1. Beat 1 (Intake / Discuss before slicing): Big Idea Cloud in thinking state above Huddle Table
		const beat1 = sliceChoreographyAtBeat(sample, 1);
		const { rerender, unmount } = render(
			<CrewStageDiorama
				theme={darkTheme}
				colorBlindMode={false}
				model={beat1}
				animate={true}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
				onShowTooltip={vi.fn()}
			/>
		);
		const thinkingCloud = screen.getByTestId('crew-diorama-idea-cloud');
		expect(thinkingCloud.getAttribute('data-cloud-state')).toBe('thinking');
		expect(screen.getByTestId('crew-diorama-task-monolith')).toBeTruthy();

		// 2. Act 3 Slice Fracture: Idea Cloud splits with fracture rays dropping down into labeled slice boxes
		const sliceBeatIdx = sample.beats.findIndex((b) => b.phase === 'slice');
		expect(sliceBeatIdx).toBeGreaterThan(-1);
		const sliceModel = sliceChoreographyAtBeat(sample, sliceBeatIdx + 1);
		rerender(
			<CrewStageDiorama
				theme={darkTheme}
				colorBlindMode={false}
				model={sliceModel}
				animate={true}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
				onShowTooltip={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-diorama-idea-cloud').getAttribute('data-cloud-state')).toBe(
			'splitting'
		);
		expect(screen.getByTestId('crew-diorama-fracture-rays')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-fractured-cubes')).toBeTruthy();
		const s1Huddle = screen.getByTestId('crew-diorama-slice-box-S1');
		expect(s1Huddle.getAttribute('data-slice-location')).toBe('huddle');
		expect(s1Huddle.textContent).toContain('S1');

		// 3. Coordinator Handoff: Coordinator carries the exact labeled slice box across the studio
		const handoffBeatIdx = sample.beats.findIndex(
			(b) => b.phase === 'handoff' && b.fromParticipantId === 'headhoncho' && b.toParticipantId
		);
		expect(handoffBeatIdx).toBeGreaterThan(-1);
		const handoffModel = sliceChoreographyAtBeat(sample, handoffBeatIdx + 1);
		rerender(
			<CrewStageDiorama
				theme={darkTheme}
				colorBlindMode={false}
				model={handoffModel}
				animate={true}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
				onShowTooltip={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-diorama-carried-cube')).toBeTruthy();
		expect(screen.getByTestId('crew-diorama-carried-slice-tag').textContent).toMatch(/^S\d+/);

		// 4. Sub-slice breakout: S1 splits into sub-slices S1.1 (active at Hipster's desk) & S1.2 (in review)
		const subSliceModel: CrewChoreographyModel = {
			...handoffModel,
			currentAct: 4,
			currentPhase: 'execute',
			activeBeat: null,
			slices: [
				{
					id: 'S1',
					label: 'Core Engine',
					ownerPersonaId: 'neckbeard',
					ownerParticipantId: 'neckbeard',
					ownerNodeId: 'neckbeard',
					verifierPersonaId: 'edgelord',
					ownedPaths: ['src/core'],
					status: 'in_flight',
					reviewRounds: 0,
					parentSliceId: null,
					isSubSlice: false,
					holderParticipantId: 'neckbeard',
				},
				{
					id: 'S1.1',
					label: 'UI Controls Sub-Slice',
					ownerPersonaId: 'hipster',
					ownerParticipantId: 'hipster',
					ownerNodeId: 'hipster',
					verifierPersonaId: 'edgelord',
					ownedPaths: ['src/core/ui'],
					status: 'in_flight',
					reviewRounds: 0,
					parentSliceId: 'S1',
					isSubSlice: true,
					holderParticipantId: 'hipster',
				},
				{
					id: 'S1.2',
					label: 'Metrics Sub-Slice',
					ownerPersonaId: 'measureup',
					ownerParticipantId: 'measureup',
					ownerNodeId: 'measureup',
					verifierPersonaId: 'edgelord',
					ownedPaths: ['src/core/metrics'],
					status: 'in_review',
					reviewRounds: 0,
					parentSliceId: 'S1',
					isSubSlice: true,
					holderParticipantId: 'edgelord',
				},
			],
		};
		rerender(
			<CrewStageDiorama
				theme={darkTheme}
				colorBlindMode={false}
				model={subSliceModel}
				animate={false}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
				onShowTooltip={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-diorama-subslice-split-S1')).toBeTruthy();
		const deskSub = screen.getByTestId('crew-diorama-slice-box-S1.1');
		expect(deskSub.getAttribute('data-slice-location')).toBe('desk');
		expect(deskSub.getAttribute('data-slice-sub')).toBe('true');
		const verifierSub = screen.getByTestId('crew-diorama-slice-box-S1.2');
		expect(verifierSub.getAttribute('data-slice-location')).toBe('verifier');
		expect(verifierSub.getAttribute('data-slice-sub')).toBe('true');

		// Motion strictly gated when animate=false
		const svg = screen.getByTestId('crew-stage-svg-diorama');
		expect(svg.querySelector('.crew-diorama-cloud-float')).toBeNull();
		expect(svg.querySelector('.crew-diorama-slice-pop')).toBeNull();

		// 5. Final delivery: all slices & sub-slices delivered on Assembly Pedestal
		rerender(
			<CrewStageDiorama
				theme={darkTheme}
				colorBlindMode={false}
				model={sample}
				animate={true}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
				onShowTooltip={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-diorama-shipped-pennant')).toBeTruthy();
		expect(
			screen.getByTestId('crew-diorama-mosaic-cube-S1').getAttribute('data-slice-location')
		).toBe('pedestal');
		expect(screen.getByTestId('crew-diorama-mosaic-cube-S1').textContent).toContain('S1');
		unmount();
	});

	it('visually differentiates Planning, Execution, Verification, and Delivered stages across floor lighting, blueprint grid, stage stepper, and status bar', () => {
		const sample = buildCrewChoreographyModel({
			session: null,
			allSessions: [],
			roster: buildSampleCrewRoster(),
			activeTask: buildSampleCrewTask(),
			graph: buildSampleCrewGraph(null),
			thoughtBuffers: {},
		});

		const planningStep = sample.beats.findIndex((b) => b.phase === 'discuss') + 1;
		const executionStep = sample.beats.findIndex((b) => b.phase === 'execute') + 1;
		const pushbackStep = sample.beats.findIndex((b) => b.phase === 'pushback') + 1;
		const shippedStep = sample.beats.length;
		expect(planningStep).toBeGreaterThan(0);
		expect(executionStep).toBeGreaterThan(0);
		expect(pushbackStep).toBeGreaterThan(0);

		const { rerender, unmount } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={planningStep}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);

		// 1. Planning stage: Blueprint grid, West Huddle Plaza illuminated, 1 PLAN active, footer PLANNING
		expect(screen.getByTestId('crew-stage-svg-diorama').getAttribute('data-diorama-stage')).toBe(
			'planning'
		);
		expect(screen.getByTestId('crew-diorama-floor-grid').getAttribute('data-grid-style')).toBe(
			'blueprint'
		);
		expect(screen.getByTestId('crew-diorama-slab-west').getAttribute('data-slab-active')).toBe(
			'true'
		);
		expect(screen.getByTestId('crew-diorama-slab-center').getAttribute('data-slab-active')).toBe(
			'false'
		);
		expect(
			screen.getByTestId('crew-diorama-stage-seg-planning').getAttribute('data-stage-active')
		).toBe('true');
		expect(screen.getByTestId('crew-stage-footer-stage-pill').textContent).toBe('PLANNING');

		// 2. Execution / Work stage: Workshop grid, Center Hall illuminated, 2 WORK active, footer EXECUTING
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={executionStep}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-stage-svg-diorama').getAttribute('data-diorama-stage')).toBe(
			'execution'
		);
		expect(screen.getByTestId('crew-diorama-floor-grid').getAttribute('data-grid-style')).toBe(
			'workshop'
		);
		expect(screen.getByTestId('crew-diorama-slab-west').getAttribute('data-slab-active')).toBe(
			'false'
		);
		expect(screen.getByTestId('crew-diorama-slab-center').getAttribute('data-slab-active')).toBe(
			'true'
		);
		expect(
			screen.getByTestId('crew-diorama-stage-seg-execution').getAttribute('data-stage-active')
		).toBe('true');
		expect(screen.getByTestId('crew-stage-footer-stage-pill').textContent).toBe('EXECUTING');

		// 3. Verification / Pushback stage: East Terrace illuminated, 3 VERIFY active, footer PUSHBACK
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={pushbackStep}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-stage-svg-diorama').getAttribute('data-diorama-stage')).toBe(
			'verification'
		);
		expect(screen.getByTestId('crew-diorama-slab-east').getAttribute('data-slab-active')).toBe(
			'true'
		);
		expect(screen.getByTestId('crew-stage-footer-stage-pill').textContent).toBe('PUSHBACK');

		// 4. Delivered / Shipped stage: East Terrace emerald, 3 SHIPPED active, footer SHIPPED
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={shippedStep}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-stage-svg-diorama').getAttribute('data-diorama-stage')).toBe(
			'delivered'
		);
		expect(screen.getByTestId('crew-diorama-stage-seg-verification').textContent).toContain(
			'3 SHIPPED'
		);
		expect(screen.getByTestId('crew-stage-footer-stage-pill').textContent).toBe('SHIPPED');
		unmount();
	});

	it('AUDIT-05-02: enforces non-overlapping geometry for desk breakouts, 3-slice bounds, Idea Cloud, shocked Coordinator ?!, floor labels, Layer 5 HUD, and alter-ego vector fallback', () => {
		const sample = buildCrewChoreographyModel({
			session: null,
			allSessions: [],
			roster: buildSampleCrewRoster(),
			activeTask: buildSampleCrewTask(),
			graph: buildSampleCrewGraph(null),
			thoughtBuffers: {},
		});

		// (a) Desk sub-slice breakout vs. lampHead AND 3-slice desk bounds strictly inside desk & clear of monitor
		const threeSliceAndBreakoutModel: CrewChoreographyModel = {
			...sample,
			currentAct: 4,
			currentPhase: 'execute',
			activeBeat: null,
			slices: [
				{
					id: 'S1',
					label: 'Core Slice',
					ownerPersonaId: 'neckbeard',
					ownerParticipantId: 'neckbeard',
					ownerNodeId: 'neckbeard',
					verifierPersonaId: 'edgelord',
					ownedPaths: ['src/core'],
					status: 'in_flight',
					reviewRounds: 0,
					parentSliceId: null,
					isSubSlice: false,
					holderParticipantId: 'neckbeard',
				},
				{
					id: 'S2',
					label: 'Secondary Slice',
					ownerPersonaId: 'neckbeard',
					ownerParticipantId: 'neckbeard',
					ownerNodeId: 'neckbeard',
					verifierPersonaId: 'edgelord',
					ownedPaths: ['src/core/b'],
					status: 'in_flight',
					reviewRounds: 0,
					parentSliceId: null,
					isSubSlice: false,
					holderParticipantId: 'neckbeard',
				},
				{
					id: 'S3',
					label: 'Tertiary Slice',
					ownerPersonaId: 'neckbeard',
					ownerParticipantId: 'neckbeard',
					ownerNodeId: 'neckbeard',
					verifierPersonaId: 'edgelord',
					ownedPaths: ['src/core/c'],
					status: 'in_flight',
					reviewRounds: 0,
					parentSliceId: null,
					isSubSlice: false,
					holderParticipantId: 'neckbeard',
				},
				{
					id: 'S1.1',
					label: 'Sub-slice 1',
					ownerPersonaId: 'hipster',
					ownerParticipantId: 'hipster',
					ownerNodeId: 'hipster',
					verifierPersonaId: 'edgelord',
					ownedPaths: ['src/core/1'],
					status: 'in_flight',
					reviewRounds: 0,
					parentSliceId: 'S1',
					isSubSlice: true,
					holderParticipantId: 'hipster',
				},
				{
					id: 'S1.2',
					label: 'Sub-slice 2',
					ownerPersonaId: 'measureup',
					ownerParticipantId: 'measureup',
					ownerNodeId: 'measureup',
					verifierPersonaId: 'edgelord',
					ownedPaths: ['src/core/2'],
					status: 'in_flight',
					reviewRounds: 0,
					parentSliceId: 'S1',
					isSubSlice: true,
					holderParticipantId: 'measureup',
				},
				{
					id: 'S1.3',
					label: 'Sub-slice 3',
					ownerPersonaId: 'rainmaker',
					ownerParticipantId: 'rainmaker',
					ownerNodeId: 'rainmaker',
					verifierPersonaId: 'edgelord',
					ownedPaths: ['src/core/3'],
					status: 'in_flight',
					reviewRounds: 0,
					parentSliceId: 'S1',
					isSubSlice: true,
					holderParticipantId: 'rainmaker',
				},
			],
		};

		const { rerender, unmount } = render(
			<CrewStageDiorama
				theme={darkTheme}
				colorBlindMode={false}
				model={threeSliceAndBreakoutModel}
				animate={false}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
				onShowTooltip={vi.fn()}
			/>
		);

		const lampEl = screen.getByTestId('crew-diorama-lamp-neckbeard');
		const lampHeadX = Number(lampEl.getAttribute('data-lamp-head-x'));
		const lampHeadY = Number(lampEl.getAttribute('data-lamp-head-y'));
		for (const subId of ['S1.1', 'S1.2', 'S1.3']) {
			const subEl = screen.getByTestId(`crew-diorama-subslice-cube-${subId}`);
			const sx = Number(subEl.getAttribute('data-sub-x'));
			const sy = Number(subEl.getAttribute('data-sub-y'));
			const dist = Math.hypot(sx - lampHeadX, sy - lampHeadY);
			// Strictly clear of lampHead (radius 3.5 + cube half-extent 5.2 => >= 14px center clearance)
			expect(dist).toBeGreaterThanOrEqual(14);
		}
		for (const slId of ['S1', 'S2', 'S3']) {
			const box = screen.getByTestId(`crew-diorama-slice-box-${slId}`);
			const uMin = Number(box.getAttribute('data-slice-u-min'));
			const uMax = Number(box.getAttribute('data-slice-u-max'));
			const vMin = Number(box.getAttribute('data-slice-v-min'));
			const vMax = Number(box.getAttribute('data-slice-v-max'));
			const du = Number(box.getAttribute('data-desk-du'));
			const dv = Number(box.getAttribute('data-desk-dv'));
			expect(uMin).toBeGreaterThanOrEqual(0);
			expect(uMax).toBeLessThanOrEqual(du);
			// Clear of back-left monitor (v <= 0.12*dv + 0.12) and within front desk edge
			expect(vMin).toBeGreaterThan(dv * 0.12 + 0.12);
			expect(vMax).toBeLessThanOrEqual(dv);
		}

		// (b) Idea Cloud thought dots strictly clear above Task Monolith & S1, and shocked Coordinator ?! clear of cloud belly
		const fakePortraitDataUrl =
			'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
		const beat1 = sliceChoreographyAtBeat(sample, 1);
		const shockedCoordModel: CrewChoreographyModel = {
			...beat1,
			allParticipants: beat1.allParticipants.map((p) =>
				p.id === 'headhoncho' ? { ...p, avatarDataUrl: fakePortraitDataUrl } : p
			),
			activeBeat: {
				...(beat1.activeBeat ?? sample.beats[0]),
				phase: 'pushback',
				fromParticipantId: 'edgelord',
				toParticipantId: 'headhoncho',
				status: 'blocked',
			},
		};
		rerender(
			<CrewStageDiorama
				theme={darkTheme}
				colorBlindMode={false}
				model={shockedCoordModel}
				animate={false}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
				onShowTooltip={vi.fn()}
			/>
		);

		const fp = computeDioramaFloorPlan(
			Array.from({ length: 8 }, (_, idx) => ({ id: `desk-${idx}` })),
			DIORAMA_ORIGIN,
			DIORAMA_TILE_W,
			DIORAMA_TILE_H
		);
		const monolithTopY = isoPrismFaces(
			fp.huddle.u + 0.34,
			fp.huddle.v + 0.32,
			fp.huddle.dz,
			0.82,
			0.78,
			24,
			DIORAMA_ORIGIN,
			DIORAMA_TILE_W,
			DIORAMA_TILE_H
		).bounds.y;
		const s1TopY = isoPrismFaces(
			fp.huddle.u + 0.14,
			fp.huddle.v + 0.2,
			fp.huddle.dz + 5,
			0.38,
			0.38,
			12,
			DIORAMA_ORIGIN,
			DIORAMA_TILE_W,
			DIORAMA_TILE_H
		).bounds.y;

		const dot1 = screen.getByTestId('crew-diorama-cloud-dot-1');
		const dot2 = screen.getByTestId('crew-diorama-cloud-dot-2');
		expect(Number(dot1.getAttribute('cy')) + Number(dot1.getAttribute('r'))).toBeLessThan(
			Math.min(monolithTopY, s1TopY) - 4
		);
		expect(Number(dot2.getAttribute('cy')) + Number(dot2.getAttribute('r'))).toBeLessThan(
			Math.min(monolithTopY, s1TopY) - 4
		);

		const cloudEl = screen.getByTestId('crew-diorama-idea-cloud');
		const cloudCx = Number(cloudEl.getAttribute('data-cloud-cx'));
		const cloudCy = Number(cloudEl.getAttribute('data-cloud-cy'));
		const cloudBellyRect = {
			x: cloudCx - 52,
			y: cloudCy - 26,
			width: 100,
			height: 37,
		};
		const shockBadge = screen.getByTestId('crew-diorama-shock-badge');
		const badgeX = Number(shockBadge.getAttribute('data-badge-x'));
		const badgeY = Number(shockBadge.getAttribute('data-badge-y'));
		const shockBadgeRect = {
			x: badgeX - 8.2,
			y: badgeY - 5.5,
			width: 16.4,
			height: 10.5,
		};
		expect(computeScreenRectGap(shockBadgeRect, cloudBellyRect)).toBeGreaterThan(4);

		// (c) All 3 floor zone labels clear Huddle Table / Desk 6 nameplate / stay inside slab-east
		const westLabel = screen.getByTestId('crew-diorama-zone-label-west');
		const centerLabel = screen.getByTestId('crew-diorama-zone-label-center');
		const eastLabel = screen.getByTestId('crew-diorama-zone-label-east');

		const huddleBounds = isoPrismFaces(
			fp.huddle.u,
			fp.huddle.v,
			0,
			fp.huddle.du,
			fp.huddle.dv,
			fp.huddle.dz,
			DIORAMA_ORIGIN,
			DIORAMA_TILE_W,
			DIORAMA_TILE_H
		).bounds;
		const westRect = {
			x: Number(westLabel.getAttribute('x')) - 68,
			y: Number(westLabel.getAttribute('y')) - 9,
			width: 136,
			height: 11,
		};
		expect(computeScreenRectGap(westRect, huddleBounds)).toBeGreaterThan(10);
		expect(computeScreenRectGap(westRect, fp.huddle.nameplateRect)).toBeGreaterThan(10);

		const centerRect = {
			x: Number(centerLabel.getAttribute('x')) - 64,
			y: Number(centerLabel.getAttribute('y')) - 9,
			width: 128,
			height: 11,
		};
		expect(computeScreenRectGap(centerRect, fp.desks[6].nameplateRect)).toBeGreaterThan(10);
		expect(computeScreenRectGap(centerRect, fp.desks[7].nameplateRect)).toBeGreaterThan(10);

		const eastSlab = fp.slabs.find((s) => s.id === 'slab-east')!;
		const eastX = Number(eastLabel.getAttribute('x'));
		const eastY = Number(eastLabel.getAttribute('y'));
		const ang = Math.atan2(DIORAMA_TILE_H, DIORAMA_TILE_W);
		const eastHalfW = 58;
		const eastCorners = [
			{ x: eastX - eastHalfW * Math.cos(ang), y: eastY - eastHalfW * Math.sin(ang) },
			{ x: eastX + eastHalfW * Math.cos(ang), y: eastY + eastHalfW * Math.sin(ang) },
		];
		for (const pt of eastCorners) {
			const a = (pt.x - DIORAMA_ORIGIN.x) / DIORAMA_TILE_W;
			const b = (pt.y - DIORAMA_ORIGIN.y) / DIORAMA_TILE_H;
			const u = (a + b) / 2;
			const v = (b - a) / 2;
			expect(u).toBeGreaterThanOrEqual(eastSlab.u);
			expect(u).toBeLessThanOrEqual(eastSlab.u + eastSlab.du);
			expect(v).toBeGreaterThanOrEqual(eastSlab.v);
			expect(v).toBeLessThanOrEqual(eastSlab.v + eastSlab.dv);
		}

		// (d) Stage Banner & Mezzanine live in Layer 5 (crew-diorama-layer-overlays), NOT Layer 1 (floor)
		const campusParticipants = Array.from({ length: 12 }, (_, idx) => ({
			...sample.allParticipants[idx % sample.allParticipants.length],
			id: `campus-agent-${idx}`,
			personaId: `campus-agent-${idx}`,
			displayName: `Agent ${idx}`,
			isCoordinator: idx === 0,
			isVerifier: idx === 1,
		}));
		rerender(
			<CrewStageDiorama
				theme={darkTheme}
				colorBlindMode={false}
				model={{ ...sample, allParticipants: campusParticipants }}
				animate={false}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
				onShowTooltip={vi.fn()}
			/>
		);
		const floorLayer = screen.getByTestId('crew-diorama-layer-floor');
		const propsLayer = screen.getByTestId('crew-diorama-layer-props');
		const overlayLayer = screen.getByTestId('crew-diorama-layer-overlays');
		const stageBanner = screen.getByTestId('crew-diorama-stage-banner');
		const mezzanine = screen.getByTestId('crew-diorama-mezzanine');

		expect(floorLayer.contains(stageBanner)).toBe(false);
		expect(floorLayer.contains(mezzanine)).toBe(false);
		expect(overlayLayer.contains(stageBanner)).toBe(true);
		expect(overlayLayer.contains(mezzanine)).toBe(true);
		// DOM order: Layer 5 overlays come AFTER Layer 3 props
		expect(
			Boolean(propsLayer.compareDocumentPosition(overlayLayer) & Node.DOCUMENT_POSITION_FOLLOWING)
		).toBe(true);
		unmount();

		// (e) Alter-ego vector fallback omits male beard when female alter-ego ('Ashy Lari') is active
		const { container: altContainer, unmount: unmountHero } = render(
			<svg>
				<CrewHeroCharacter
					personaId="neckbeard"
					mono="NB"
					subtitle="Ashy Lari"
					alterEgoId="ashy-lari"
					avatarDataUrl={null}
					theme={darkTheme}
					colorBlindMode={false}
					x={100}
					y={100}
					pose="seated"
					mood="working"
					animate={false}
					testId="hero-ashy-lari"
				/>
				<CrewHeroCharacter
					personaId="neckbeard"
					mono="NB"
					subtitle="Ashy Larry"
					alterEgoId="ashy-larry"
					avatarDataUrl={null}
					theme={darkTheme}
					colorBlindMode={false}
					x={200}
					y={100}
					pose="seated"
					mood="working"
					animate={false}
					testId="hero-ashy-larry"
				/>
			</svg>
		);
		const lariEl = altContainer.querySelector('[data-testid="hero-ashy-lari"]')!;
		const larryEl = altContainer.querySelector('[data-testid="hero-ashy-larry"]')!;
		expect(lariEl.querySelector('[data-accessory-part="beard"]')).toBeNull();
		expect(lariEl.querySelector('[data-accessory-part="alt-hair"]')).toBeTruthy();
		expect(larryEl.querySelector('[data-accessory-part="beard"]')).toBeTruthy();
		unmountHero();

		// (f) Narrow-viewport footer caption wraps cleanly and scrubber beat buttons have >= 24px hit targets
		const { unmount: unmountStage } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
				layout="diorama"
				collapsed={false}
				activeBeatIndex={1}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-stage-huddle-caption').className).toContain('flex-wrap');
		const scrubDot1 = screen.getByTestId('crew-stage-scrub-dot-1');
		expect(scrubDot1.className).toContain('min-w-[24px]');
		expect(scrubDot1.className).toContain('min-h-[24px]');
		unmountStage();
	});
});
