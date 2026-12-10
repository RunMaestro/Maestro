/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { THEMES } from '../../../../shared/themes';
import type { AITab, Session } from '../../../../renderer/types';
import type { CrewGraphModel, CrewGraphNode } from '../../../../shared/crew/types';
import {
	CrewChoreographyStage,
	type CrewStageCanvasProps,
} from '../../../../renderer/components/Crew/CrewChoreographyStage';
import { CrewSessionRosterTab } from '../../../../renderer/components/Crew/CrewSessionRosterTab';
import {
	buildCrewChoreographyModel,
	type CrewChoreographyModel,
} from '../../../../renderer/components/Crew/crewChoreography';
import {
	buildSampleCrewGraph,
	buildSampleCrewRoster,
	buildSampleCrewTask,
	CREW_TX_VISUAL_COLLAPSED_KEY,
	CREW_TX_VISUAL_LAYOUT_KEY,
	useCrewStore,
} from '../../../../renderer/stores/crewStore';
import { getElevatedSurfaceColors } from '../../../../renderer/utils/elevatedSurface';

const darkTheme = THEMES.dracula;
const lightTheme = THEMES['github-light'];

function makeTab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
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

function makeSoloModel(): CrewChoreographyModel {
	const t0 = 1_750_000_000_000;
	const tab = makeTab({
		id: 'tab-solo',
		logs: [
			{ id: 'u-1', timestamp: t0, source: 'user', text: 'Fix login redirect bug' },
			{
				id: 'tool-1',
				timestamp: t0 + 1_000,
				source: 'tool',
				text: 'edit_file',
				metadata: {
					toolState: {
						status: 'completed',
						input: { Path: 'src/auth/redirect.ts' },
						output: 'Updated redirect guard',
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

function makeEmptyModel(): CrewChoreographyModel {
	return buildCrewChoreographyModel({
		session: null,
		allSessions: [],
		thoughtBuffers: {},
		roster: [],
		activeTask: null,
		graph: null,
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
		taskId: 'stress-12',
		generatedAtMs: 1_750_000_000_000,
		atStep: null,
		totalSteps: 4,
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
				summary: 'Large crew mission across 12 specialists',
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
				summary: 'Dispatched Slice S1 to Specialist 2',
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
			taskId: 'stress-12',
			title: 'Large 12-Specialist Orchestration',
		},
		graph,
	});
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

describe('CrewChoreographyStage (TX-03-01)', () => {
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
		vi.useRealTimers();
	});

	it('enforces zero hardcoded hexes, zero dangerouslySetInnerHTML, and zero em/en dashes', () => {
		const source = fs.readFileSync(
			path.resolve(process.cwd(), 'src/renderer/components/Crew/CrewChoreographyStage.tsx'),
			'utf8'
		);
		expect(/#[0-9a-fA-F]{3,8}\b/.test(source)).toBe(false);
		expect(source.includes('dangerouslySetInnerHTML')).toBe(false);
		expect(/[\u2013\u2014]/.test(source)).toBe(false);
	});

	it('renders compact 1-line standby banner in empty mode with 1-click Preview Sample Run CTA', () => {
		const onPreview = vi.fn();
		render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={makeEmptyModel()}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={vi.fn()}
				onPreviewSampleRun={onPreview}
			/>
		);

		const banner = screen.getByTestId('crew-choreography-stage-empty');
		expect(banner.querySelector('svg[viewBox="0 0 1080 356"]')).toBeNull();
		fireEvent.click(screen.getByTestId('crew-stage-preview-sample-btn'));
		expect(onPreview).toHaveBeenCalledTimes(1);
	});

	it('switches across all 4 layouts, persists layout & collapse state in crewStore, and renders solo & flashmob states', () => {
		const model = makeSampleFlashmobModel();
		render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={model}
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

		const stage = screen.getByTestId('crew-choreography-stage');
		expect(stage.getAttribute('data-layout')).toBe('score');
		expect(screen.getByTestId('crew-stage-phase-pill').textContent).toBe('Verified Ship');
		expect(screen.getByTestId('crew-stage-pushback-pill').textContent).toContain('1 pushback');

		// Switch through all 4 layouts via SegmentedControl and verify persistence
		fireEvent.click(screen.getByTestId('crew-stage-layout-switcher-atelier'));
		expect(useCrewStore.getState().txVisualLayout).toBe('atelier');
		expect(window.localStorage.getItem(CREW_TX_VISUAL_LAYOUT_KEY)).toBe('atelier');
		expect(screen.getByTestId('crew-stage-svg-atelier')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-stage-layout-switcher-pneumatic'));
		expect(useCrewStore.getState().txVisualLayout).toBe('pneumatic');
		expect(screen.getByTestId('crew-stage-svg-pneumatic')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-stage-layout-switcher-diorama'));
		expect(useCrewStore.getState().txVisualLayout).toBe('diorama');
		expect(screen.getByTestId('crew-stage-svg-diorama')).toBeTruthy();

		// Collapse & Expand persistence
		fireEvent.click(screen.getByTestId('crew-stage-collapse-btn'));
		expect(useCrewStore.getState().txVisualCollapsed).toBe(true);
		expect(window.localStorage.getItem(CREW_TX_VISUAL_COLLAPSED_KEY)).toBe('true');
		expect(screen.queryByTestId('crew-stage-viewport')).toBeNull();

		fireEvent.click(screen.getByTestId('crew-stage-collapse-btn'));
		expect(useCrewStore.getState().txVisualCollapsed).toBe(false);
		expect(screen.getByTestId('crew-stage-viewport')).toBeTruthy();
	});

	it('renders solo mode cleanly across all 4 layouts without ghost coordinators', () => {
		const soloModel = makeSoloModel();
		expect(soloModel.mode).toBe('solo');
		for (const layout of ['atelier', 'pneumatic', 'score', 'diorama'] as const) {
			const { unmount } = render(
				<CrewChoreographyStage
					theme={lightTheme}
					colorBlindMode={false}
					paused={false}
					model={soloModel}
					layout={layout}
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
			const svg = screen.getByTestId(`crew-stage-svg-${layout}`);
			expect(svg.getAttribute('data-stage-mode')).toBe('solo');
			unmount();
		}
	});

	it('supports replay Prev/Next/Play/Scrubber controls defaulting to Live Head and updating Huddle Caption', () => {
		vi.useFakeTimers();
		const model = makeSampleFlashmobModel();
		const onSelectBeat = vi.fn();

		render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={model}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={vi.fn()}
				onHoverParticipant={vi.fn()}
				onHoverBeat={vi.fn()}
				onSelectBeat={onSelectBeat}
			/>
		);

		// Defaults to Live Head
		expect(screen.getByTestId('crew-stage-step-counter').textContent).toBe('Live · 14');
		expect(screen.queryByTestId('crew-stage-replay-live-btn')).toBeNull();

		// Step back with Prev -> beat 13
		fireEvent.click(screen.getByTestId('crew-stage-replay-prev'));
		expect(screen.getByTestId('crew-stage-step-counter').textContent).toBe('13/14');
		expect(screen.getByTestId('crew-stage-replay-live-btn')).toBeTruthy();
		expect(onSelectBeat).toHaveBeenCalledWith(model.beats[12].id);

		// Jump to beat 11 (pushback) via scrubber dot
		fireEvent.click(screen.getByTestId('crew-stage-scrub-dot-11'));
		expect(screen.getByTestId('crew-stage-step-counter').textContent).toBe('11/14');
		expect(screen.getByTestId('crew-stage-phase-pill').textContent).toBe('Craft & Pushback');
		expect(screen.getByTestId('crew-stage-caption-wire').textContent).toBe('[CREW-PUSHBACK]');

		// Step forward with Next -> beat 12
		fireEvent.click(screen.getByTestId('crew-stage-replay-next'));
		expect(screen.getByTestId('crew-stage-step-counter').textContent).toBe('12/14');

		// Start Play -> steps automatically via timer
		fireEvent.click(screen.getByTestId('crew-stage-replay-play'));
		act(() => {
			vi.advanceTimersByTime(2000);
		});
		expect(screen.getByTestId('crew-stage-step-counter').textContent).toBe('13/14');

		// Return to Live Head
		fireEvent.click(screen.getByTestId('crew-stage-replay-live-btn'));
		expect(screen.getByTestId('crew-stage-step-counter').textContent).toBe('Live · 14');
	});

	it('gates motion strictly on paused and prefers-reduced-motion: reduce', () => {
		const model = makeSampleFlashmobModel();

		const { rerender } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={true}
				model={model}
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

		const stage = screen.getByTestId('crew-choreography-stage');
		expect(stage.getAttribute('data-crew-stage-animate')).toBe('false');
		expect(stage.getAttribute('data-paused')).toBe('true');
		expect(screen.getByTestId('crew-stage-motion-paused-indicator')).toBeTruthy();

		// Unpause, but enable prefers-reduced-motion: reduce
		mockMatchMedia(true);
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={model}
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
		// Re-mount cleanly so matchMedia initial read reflects reduced-motion
		const { unmount } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={model}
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
		const reducedStages = screen.getAllByTestId('crew-choreography-stage');
		const reducedStage = reducedStages[reducedStages.length - 1];
		expect(reducedStage.getAttribute('data-reduced-motion')).toBe('true');
		expect(reducedStage.getAttribute('data-crew-stage-animate')).toBe('false');
		unmount();
	});

	it('renders an explicit opaque hover tooltip styled with elevatedSurfaceStyle(theme)', () => {
		const model = makeSampleFlashmobModel();
		render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={model}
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

		const station = screen.getByTestId('crew-diorama-verifier-bench');
		fireEvent.mouseMove(station, { clientX: 120, clientY: 90 });

		const tooltip = screen.getByTestId('crew-stage-tooltip');
		expect(tooltip.textContent).toContain('EdgeLord');
		const expectedElevated = getElevatedSurfaceColors(darkTheme.colors);
		expect(tooltip.style.backgroundColor).toBeTruthy();
		expect(tooltip.style.boxShadow).toBe(expectedElevated.shadow);

		fireEvent.mouseLeave(station);
		expect(screen.queryByTestId('crew-stage-tooltip')).toBeNull();
	});

	it('catches stage render errors cleanly inside ChartErrorBoundary', () => {
		const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const BrokenStage: React.FC<CrewStageCanvasProps> = () => {
			throw new Error('Synthetic SVG crash');
		};

		render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={makeSampleFlashmobModel()}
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
				stageRenderers={{ diorama: BrokenStage }}
			/>
		);

		expect(screen.getByTestId('chart-error-boundary')).toBeTruthy();
		expect(screen.getByTestId('chart-retry-button')).toBeTruthy();
		consoleSpy.mockRestore();
	});

	it('applies cardinality overflow guardrails (+N Bench) when participants exceed 9 and syncs bidirectionally in CrewSessionRosterTab', () => {
		const largeModel = makeLargeCrewModel(12);
		expect(largeModel.overflowCount).toBe(3);

		const { unmount } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={largeModel}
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
		expect(screen.getByTestId('crew-diorama-mezzanine').textContent).toContain('MEZZANINE +');
		unmount();

		// Verify CrewSessionRosterTab mounts CrewChoreographyStage directly above Workload Bar + Feed and syncs replay slicing
		useCrewStore.setState({ txVisualLayout: 'diorama', txVisualCollapsed: false });
		render(
			<CrewSessionRosterTab
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={1_750_000_000_000}
				session={null}
				allSessions={[]}
				thoughtBuffers={{}}
				roster={buildSampleCrewRoster()}
				activeTask={buildSampleCrewTask()}
				graph={buildSampleCrewGraph(null)}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);

		const slot = screen.getByTestId('crew-choreography-stage-slot');
		expect(within(slot).getByTestId('crew-choreography-stage')).toBeTruthy();
		expect(
			screen
				.getByTestId('crew-transactions-feed-list')
				.querySelectorAll('li[data-testid^="crew-tx-row-"]').length
		).toBe(14);

		// Scrubbing to beat 4 slices the Transactions Feed down to 4 rows in lockstep
		fireEvent.click(screen.getByTestId('crew-stage-scrub-dot-4'));
		expect(
			screen
				.getByTestId('crew-transactions-feed-list')
				.querySelectorAll('li[data-testid^="crew-tx-row-"]').length
		).toBe(4);

		// Clicking a persona station filters the feed
		fireEvent.click(screen.getByTestId('crew-diorama-desk-propellerhead'));
		expect(screen.getByTestId('crew-roster-inspector-name').textContent).toBe('PropellerHead');
	});
});

describe('CrewStageAtelier & CrewStagePneumatic (TX-03-02)', () => {
	beforeEach(() => {
		window.localStorage.clear();
		mockMatchMedia(false);
		useCrewStore.setState({
			txVisualLayout: 'atelier',
			txVisualCollapsed: false,
			sampleRunActive: false,
		});
	});

	it('enforces zero hardcoded hexes, zero raw HTML injection, and zero em/en dashes in Atelier and Pneumatic stages', () => {
		for (const rel of [
			'src/renderer/components/Crew/CrewStageAtelier.tsx',
			'src/renderer/components/Crew/CrewStagePneumatic.tsx',
		]) {
			const source = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
			expect(/#[0-9a-fA-F]{3,8}\b/.test(source), `Hex literal in ${rel}`).toBe(false);
			expect(source.includes('dangerouslySetInnerHTML'), `Raw HTML in ${rel}`).toBe(false);
			expect(/[\u2013\u2014]/.test(source), `Em/en dash in ${rel}`).toBe(false);
		}
	});

	it('renders Atelier Drafting Table cleanly at N=1 (solo), N=5+ (with pushback red-ink arc & T-square), and N=10 (Bench overflow)', () => {
		// N=1 Solo
		const solo = makeSoloModel();
		const { unmount: unmountSolo } = render(
			<CrewChoreographyStage
				theme={lightTheme}
				colorBlindMode={true}
				paused={false}
				model={solo}
				layout="atelier"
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
		const soloSvg = screen.getByTestId('crew-stage-svg-atelier');
		expect(soloSvg.getAttribute('role')).toBe('img');
		expect(soloSvg.getAttribute('aria-label')).toContain('Atelier');
		expect(screen.getByTestId('crew-atelier-master-brief')).toBeTruthy();
		unmountSolo();

		// Multi-persona FlashMob at beat 11 (pushback) -> T-square sheared tickets, Red-Ink pushback return arc, click-to-filter & hover tooltip
		const sample = makeSampleFlashmobModel();
		const onSelectParticipant = vi.fn();
		const { rerender, unmount: unmountSample } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
				layout="atelier"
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
		expect(screen.getByTestId('crew-atelier-sheared-tickets')).toBeTruthy();
		expect(screen.getByTestId('crew-atelier-tsquare')).toBeTruthy();
		expect(screen.getByTestId('crew-atelier-pushback-arc')).toBeTruthy();
		expect(screen.getByTestId('crew-atelier-loupe').textContent).toContain('BLOCK!');

		const nbDesk = screen.getByTestId('crew-atelier-desk-neckbeard');
		fireEvent.mouseMove(nbDesk, { clientX: 520, clientY: 120 });
		expect(screen.getByTestId('crew-stage-tooltip').textContent).toContain('NeckBeard');
		fireEvent.click(nbDesk);
		expect(onSelectParticipant).toHaveBeenCalledWith('neckbeard');

		// Paused motion gating removes active motion classes cleanly
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={true}
				model={sample}
				layout="atelier"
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
		const pausedAtelier = screen.getByTestId('crew-stage-svg-atelier');
		expect(pausedAtelier.getAttribute('data-animate')).toBe('false');
		expect(pausedAtelier.querySelector('.crew-stage-dash-rev')).toBeNull();
		expect(pausedAtelier.querySelector('.crew-stage-pulse')).toBeNull();
		unmountSample();

		// N=10 Overflow Bench pill
		const large10 = makeLargeCrewModel(10);
		render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={large10}
				layout="atelier"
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
		expect(screen.getByTestId('crew-atelier-bench-pill').textContent).toContain('+');
	});

	it('renders Pneumatic Switchboard cleanly at N=1 (solo), multi-persona pushback (Solari flap + pivoting Diverter + Return Loop), and N=10 (compact slim bays + Bench)', () => {
		// N=1 Solo
		const solo = makeSoloModel();
		const { unmount: unmountSolo } = render(
			<CrewChoreographyStage
				theme={lightTheme}
				colorBlindMode={false}
				paused={false}
				model={solo}
				layout="pneumatic"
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
		const soloSvg = screen.getByTestId('crew-stage-svg-pneumatic');
		expect(soloSvg.getAttribute('role')).toBe('img');
		expect(soloSvg.getAttribute('aria-label')).toContain('Pneumatic');
		expect(screen.getByTestId('crew-pneumatic-huddle-drum')).toBeTruthy();
		unmountSolo();

		// Multi-persona pushback beat (step 11) -> Split-Flap PUSHBACK, Diverter pivots, Return Loop active, click-to-filter
		const sample = makeSampleFlashmobModel();
		const onSelectParticipant = vi.fn();
		const { rerender, unmount: unmountSample } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={true}
				paused={false}
				model={sample}
				layout="pneumatic"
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
		expect(screen.getByTestId('crew-pneumatic-splitflap').getAttribute('data-flap-word')).toBe(
			'PUSHBACK'
		);
		expect(
			screen.getByTestId('crew-pneumatic-verify-column').getAttribute('data-diverter-state')
		).toBe('divert');
		expect(screen.getByTestId('crew-pneumatic-return-loop')).toBeTruthy();

		const nbBay = screen.getByTestId('crew-pneumatic-bay-neckbeard');
		fireEvent.click(nbBay);
		expect(onSelectParticipant).toHaveBeenCalledWith('neckbeard');

		// Step 14 (live head) -> Split-Flap SHIPPED!, Diverter passes, Collector sealed, paused motion gates animations
		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={true}
				paused={true}
				model={sample}
				layout="pneumatic"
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
		expect(screen.getByTestId('crew-pneumatic-splitflap').getAttribute('data-flap-word')).toBe(
			'SHIPPED!'
		);
		expect(
			screen.getByTestId('crew-pneumatic-verify-column').getAttribute('data-diverter-state')
		).toBe('pass');
		const pausedPneumatic = screen.getByTestId('crew-stage-svg-pneumatic');
		expect(pausedPneumatic.getAttribute('data-animate')).toBe('false');
		expect(pausedPneumatic.querySelector('.crew-stage-dash')).toBeNull();
		unmountSample();

		// N=10 Auto-compacts inactive bays + shows standby blades pill
		const large10 = makeLargeCrewModel(10);
		render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				model={large10}
				layout="pneumatic"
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
		expect(screen.getByTestId('crew-pneumatic-bench-pill')).toBeTruthy();
		const compactBays = screen
			.getByTestId('crew-stage-svg-pneumatic')
			.querySelectorAll('[data-bay-compact="true"]');
		expect(compactBays.length).toBeGreaterThan(0);
	});
});

function makeSixtyBeatStressModel(): CrewChoreographyModel {
	const baseGraph = buildSampleCrewGraph(null);
	const actors = ['headhoncho', 'neckbeard', 'hipster', 'edgelord', 'measureup'];
	const sequenceSteps: CrewGraphModel['sequenceSteps'] = Array.from({ length: 60 }, (_, idx) => {
		const from = actors[idx % actors.length];
		const to = actors[(idx + 1) % actors.length];
		return {
			stepIndex: idx,
			postNumber: idx + 1,
			fromNodeId: from,
			toNodeId: to,
			kind: idx === 45 ? 'review_reject' : idx % 3 === 0 ? 'owns_slice' : 'handoff',
			wireTag: idx === 45 ? '[CREW-PUSHBACK]' : `[${from.toUpperCase()}-DONE]`,
			summary: `Stress beat #${idx + 1}: artifact update ${idx + 1}`,
			verdict: idx === 45 ? 'reject' : 'pass',
			timestampMs: null,
			latencyMs: null,
		};
	});

	return buildCrewChoreographyModel({
		session: null,
		allSessions: [],
		thoughtBuffers: {},
		roster: buildSampleCrewRoster(),
		activeTask: {
			...buildSampleCrewTask(),
			taskId: 'stress-60-beats',
			title: '60-Beat Stress Run',
		},
		graph: {
			...baseGraph,
			taskId: 'stress-60-beats',
			totalSteps: 60,
			sequenceSteps,
		},
	});
}

describe('CrewStageScore (TX-03-03)', () => {
	beforeEach(() => {
		window.localStorage.clear();
		mockMatchMedia(false);
		useCrewStore.setState({
			txVisualLayout: 'score',
			txVisualCollapsed: false,
			sampleRunActive: false,
		});
	});

	it('enforces zero hardcoded hexes, zero raw HTML injection, and zero em/en dashes', () => {
		const source = fs.readFileSync(
			path.resolve(process.cwd(), 'src/renderer/components/Crew/CrewStageScore.tsx'),
			'utf8'
		);
		expect(/#[0-9a-fA-F]{3,8}\b/.test(source)).toBe(false);
		expect(source.includes('dangerouslySetInnerHTML')).toBe(false);
		expect(/[\u2013\u2014]/.test(source)).toBe(false);
	});

	it('renders 1:1 clickable noteheads with distinct shapes, Da Capo repeat arc, and live hoveredBeatId playhead positioning', () => {
		const sample = makeSampleFlashmobModel();
		const onSelectBeat = vi.fn();
		const onHoverBeat = vi.fn();
		const onSelectParticipant = vi.fn();

		const { rerender } = render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={true}
				paused={false}
				model={sample}
				layout="score"
				collapsed={false}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={null}
				activeBeatId={null}
				onSelectParticipant={onSelectParticipant}
				onHoverParticipant={vi.fn()}
				onHoverBeat={onHoverBeat}
				onSelectBeat={onSelectBeat}
			/>
		);

		const svg = screen.getByTestId('crew-stage-svg-score');
		expect(svg.getAttribute('data-visible-noteheads')).toBe('14');

		// Verify 1:1 notehead shapes across sample beats
		const intakeNote = screen.getByTestId(`crew-score-note-${sample.beats[0].id}`);
		expect(intakeNote.getAttribute('data-note-shape')).toBe('circle');
		const handoffNote = screen.getByTestId(`crew-score-note-${sample.beats[4].id}`);
		expect(handoffNote.getAttribute('data-note-shape')).toBe('diamond');
		const pushbackNote = screen.getByTestId(`crew-score-note-${sample.beats[10].id}`);
		expect(pushbackNote.getAttribute('data-note-shape')).toBe('starburst');
		const finaleNote = screen.getByTestId(`crew-score-note-${sample.beats[13].id}`);
		expect(finaleNote.getAttribute('data-note-shape')).toBe('verified');

		// Da Capo repeat arc present for pushback round
		expect(screen.getByTestId('crew-score-dc-revise')).toBeTruthy();

		// Playhead defaults to last beat (#14) and moves immediately when hoveredBeatId changes
		const initialPlayhead = screen.getByTestId('crew-score-playhead');
		expect(initialPlayhead.getAttribute('data-playhead-beat-id')).toBe(sample.beats[13].id);
		const initialX = Number(initialPlayhead.getAttribute('data-playhead-x'));

		rerender(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={true}
				paused={false}
				model={sample}
				layout="score"
				collapsed={false}
				selectedParticipantId={null}
				hoveredParticipantId={null}
				hoveredBeatId={sample.beats[2].id}
				activeBeatId={null}
				onSelectParticipant={onSelectParticipant}
				onHoverParticipant={vi.fn()}
				onHoverBeat={onHoverBeat}
				onSelectBeat={onSelectBeat}
			/>
		);
		const movedPlayhead = screen.getByTestId('crew-score-playhead');
		expect(movedPlayhead.getAttribute('data-playhead-beat-id')).toBe(sample.beats[2].id);
		expect(Number(movedPlayhead.getAttribute('data-playhead-x'))).toBeLessThan(initialX);

		// Clicking a notehead calls onSelectBeat with that exact beat ID
		fireEvent.click(pushbackNote);
		expect(onSelectBeat).toHaveBeenCalledWith(sample.beats[10].id);

		// Clicking a left-margin Persona Clef badge filters by persona
		fireEvent.click(screen.getByTestId('crew-score-clef-hipster'));
		expect(onSelectParticipant).toHaveBeenCalledWith('hipster');

		// Keyboard ArrowLeft / ArrowRight steps notes when score container is focused
		const container = screen.getByTestId('crew-score-container');
		fireEvent.keyDown(container, { key: 'ArrowRight' });
		expect(onSelectBeat).toHaveBeenCalledWith(sample.beats[3].id);
		fireEvent.keyDown(container, { key: 'ArrowLeft' });
		expect(onSelectBeat).toHaveBeenCalledWith(sample.beats[1].id);
	});

	it('clicking a Score notehead inside CrewSessionRosterTab jumps to and expands that exact transaction row', () => {
		useCrewStore.setState({ txVisualLayout: 'score', txVisualCollapsed: false });
		render(
			<CrewSessionRosterTab
				theme={darkTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={1_750_000_000_000}
				session={null}
				allSessions={[]}
				thoughtBuffers={{}}
				roster={buildSampleCrewRoster()}
				activeTask={buildSampleCrewTask()}
				graph={buildSampleCrewGraph(null)}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);

		// Step #11 pushback beat ID is board-11-11 (1-based stepIndex 11)
		expect(screen.queryByTestId('crew-tx-drawer-board-11-11')).toBeNull();
		fireEvent.click(screen.getByTestId('crew-score-note-board-11-11'));
		expect(screen.getByTestId('crew-tx-drawer-board-11-11')).toBeTruthy();
	});

	it('applies Recent 30 | All windowing on 60-beat stress inputs and collapses >8 personas into clickable Tacet / Bench rail', () => {
		const stress60 = makeSixtyBeatStressModel();
		expect(stress60.beats.length).toBe(60);

		const { unmount } = render(
			<CrewChoreographyStage
				theme={lightTheme}
				colorBlindMode={false}
				paused={false}
				model={stress60}
				layout="score"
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

		// Defaults to Recent 30 window when beats > 36
		expect(screen.getByTestId('crew-score-window-toggle')).toBeTruthy();
		expect(screen.getByTestId('crew-stage-svg-score').getAttribute('data-visible-noteheads')).toBe(
			'30'
		);

		// Toggle to All -> renders all 60 noteheads
		fireEvent.click(screen.getByTestId('crew-score-window-all'));
		expect(screen.getByTestId('crew-stage-svg-score').getAttribute('data-visible-noteheads')).toBe(
			'60'
		);

		// Toggle back to Recent 30
		fireEvent.click(screen.getByTestId('crew-score-window-recent30'));
		expect(screen.getByTestId('crew-stage-svg-score').getAttribute('data-visible-noteheads')).toBe(
			'30'
		);
		unmount();

		// >8 personas collapse standby staves into clickable Tacet / Bench (+N) rail
		const large12 = makeLargeCrewModel(12);
		render(
			<CrewChoreographyStage
				theme={darkTheme}
				colorBlindMode={false}
				paused={true}
				model={large12}
				layout="score"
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

		const tacetRail = screen.getByTestId('crew-score-tacet-rail');
		expect(tacetRail.textContent).toContain('Tacet / Bench (+4)');
		expect(screen.getByTestId('crew-stage-svg-score').getAttribute('data-animate')).toBe('false');

		// Click Tacet rail to expand standby staves
		fireEvent.click(tacetRail);
		expect(screen.getByTestId('crew-score-tacet-rail').textContent).toContain('expanded');
	});
});

describe('Cross-Stage Hipster Polish, Theme Polarity & Scale Audit (TX-04-02)', () => {
	beforeEach(() => {
		window.localStorage.clear();
		mockMatchMedia(false);
		useCrewStore.setState({
			txVisualLayout: 'diorama',
			txVisualCollapsed: false,
			sampleRunActive: false,
		});
	});

	it('renders all 4 stages across Dark, Light, and Colorblind themes with opaque D.C. REVISE pill and zero dead-end workload pill truncation', () => {
		const sample = makeSampleFlashmobModel();
		const auditThemes = [
			THEMES.dracula,
			THEMES.monokai,
			THEMES['tokyo-night'],
			THEMES['github-light'],
			THEMES['solarized-light'],
		].filter(Boolean);
		const layouts = ['atelier', 'pneumatic', 'score', 'diorama'] as const;

		for (const auditTheme of auditThemes) {
			for (const colorBlindMode of [false, true]) {
				for (const layout of layouts) {
					const { unmount } = render(
						<CrewChoreographyStage
							theme={auditTheme}
							colorBlindMode={colorBlindMode}
							paused={false}
							model={sample}
							layout={layout}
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

					const svg = screen.getByTestId(`crew-stage-svg-${layout}`);
					expect(svg.getAttribute('role')).toBe('img');

					if (layout === 'score') {
						// D.C. REVISE must render inside an explicit opaque rect container (no bare text over staves)
						const dcGroup = screen.getByTestId('crew-score-dc-revise');
						const bgRect = dcGroup.querySelector('rect');
						expect(bgRect).toBeTruthy();
						expect(bgRect?.getAttribute('fill')).toBe(
							getElevatedSurfaceColors(auditTheme.colors).background
						);
					}

					unmount();
				}
			}
		}
	});

	it('clamps hover tooltips cleanly within narrow (640px) and wide (1440px) stage containers', () => {
		const sample = makeSampleFlashmobModel();
		const { unmount } = render(
			<CrewChoreographyStage
				theme={lightTheme}
				colorBlindMode={false}
				paused={false}
				model={sample}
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

		const viewport = screen.getByTestId('crew-stage-viewport');
		const bench = screen.getByTestId('crew-diorama-verifier-bench');

		// Narrow modal width (640px) with hover near far-right edge
		vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
			left: 0,
			top: 0,
			width: 640,
			height: 220,
			right: 640,
			bottom: 220,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		});
		fireEvent.mouseMove(bench, { clientX: 625, clientY: 205 });
		const narrowTip = screen.getByTestId('crew-stage-tooltip');
		expect(parseFloat(narrowTip.style.left)).toBeGreaterThanOrEqual(8);
		expect(parseFloat(narrowTip.style.left)).toBeLessThanOrEqual(640 - 248 - 8);
		expect(parseFloat(narrowTip.style.top)).toBeGreaterThanOrEqual(8);
		expect(parseFloat(narrowTip.style.top)).toBeLessThanOrEqual(220 - 76 - 8);

		// Wide layout (1440px)
		vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
			left: 0,
			top: 0,
			width: 1440,
			height: 460,
			right: 1440,
			bottom: 460,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		});
		fireEvent.mouseMove(bench, { clientX: 900, clientY: 180 });
		const wideTip = screen.getByTestId('crew-stage-tooltip');
		expect(parseFloat(wideTip.style.left)).toBeGreaterThan(800);
		expect(parseFloat(wideTip.style.left)).toBeLessThanOrEqual(1440 - 248 - 8);
		unmount();
	});

	it('consistently filters feed and surfaces Poke, Dossier, and Open Tab quick actions when clicking a persona station across all 4 stages', () => {
		const onDeskPoke = vi.fn();
		const onOpenDossier = vi.fn();
		const onJumpToTab = vi.fn();

		const stageClickTargets: ReadonlyArray<{
			layout: 'atelier' | 'pneumatic' | 'score' | 'diorama';
			stationTestId: string;
		}> = [
			{ layout: 'atelier', stationTestId: 'crew-atelier-desk-neckbeard' },
			{ layout: 'pneumatic', stationTestId: 'crew-pneumatic-bay-neckbeard' },
			{ layout: 'score', stationTestId: 'crew-score-clef-neckbeard' },
			{ layout: 'diorama', stationTestId: 'crew-diorama-desk-neckbeard' },
		];

		for (const { layout, stationTestId } of stageClickTargets) {
			useCrewStore.setState({ txVisualLayout: layout, txVisualCollapsed: false });
			const { unmount } = render(
				<CrewSessionRosterTab
					theme={lightTheme}
					colorBlindMode={false}
					paused={false}
					nowMs={1_750_000_000_000}
					session={makeSession()}
					allSessions={[makeSession()]}
					thoughtBuffers={{}}
					roster={buildSampleCrewRoster()}
					activeTask={buildSampleCrewTask()}
					graph={buildSampleCrewGraph(null)}
					banterEnabled={true}
					activePokeBubble={null}
					onDeskPoke={onDeskPoke}
					onOpenDossier={onOpenDossier}
					onJumpToTab={onJumpToTab}
				/>
			);

			// Workload pills carry full tooltips (zero dead-end truncation)
			const pill = screen.getByTestId('crew-workload-pill-neckbeard');
			expect(pill.getAttribute('title')).toContain('NeckBeard');

			// Click persona station in the active stage
			fireEvent.click(screen.getByTestId(stationTestId));
			expect(screen.getByTestId('crew-roster-inspector-name').textContent).toBe('NeckBeard');
			expect(screen.getByTestId('crew-roster-inspector-quick-actions')).toBeTruthy();
			expect(screen.getByTestId('crew-roster-inspector-poke-btn')).toBeTruthy();
			expect(screen.getByTestId('crew-roster-inspector-dossier-btn')).toBeTruthy();

			unmount();
		}
	});
});
