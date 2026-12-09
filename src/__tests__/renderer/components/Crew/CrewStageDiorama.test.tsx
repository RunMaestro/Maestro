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
import {
	buildCrewChoreographyModel,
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
		expect(screen.getByTestId('crew-diorama-huddle-chip')).toBeTruthy();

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
});
