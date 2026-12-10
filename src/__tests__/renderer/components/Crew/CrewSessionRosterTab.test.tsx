/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { THEMES } from '../../../../shared/themes';
import type { AITab, Session } from '../../../../renderer/types';
import { CrewSessionRosterTab } from '../../../../renderer/components/Crew/CrewSessionRosterTab';
import { CrewStageView } from '../../../../renderer/components/Crew/CrewStageView';
import { getCrewPersonaTokens } from '../../../../renderer/components/Crew/crewTheme';
import {
	buildSampleCrewGraph,
	buildSampleCrewRoster,
	buildSampleCrewTask,
	useCrewStore,
} from '../../../../renderer/stores/crewStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useThoughtStreamStore } from '../../../../renderer/stores/thoughtStreamStore';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';

const mockTheme = THEMES.dracula;

function makeTab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
		agentSessionId: null,
		name: 'Main Agent',
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: 1_750_000_000_000,
		state: 'idle',
		...overrides,
	};
}

function makeSession(overrides: Partial<Session> = {}): Session {
	const defaultTab = makeTab();
	return {
		id: 'sess-1',
		name: 'Auth Service',
		toolType: 'claude-code',
		state: 'busy',
		cwd: '/Users/dev/auth-service',
		fullPath: '/Users/dev/auth-service',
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
		shellCwd: '/Users/dev/auth-service',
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

describe('CrewSessionRosterTab, CrewWorkDistributionBar & CrewTransactionsFeed (TX-02-02)', () => {
	beforeEach(() => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		useThoughtStreamStore.setState({ buffers: {} });
		useCrewStore.setState({
			roster: [],
			tasks: [],
			selectedTaskId: null,
			graph: null,
			selectedLiveSessionId: null,
			sampleRunActive: false,
			selectedPeerId: null,
			pushbacks: [],
			meterSnapshot: null,
			loading: false,
			graphLoading: false,
			error: null,
			graphError: null,
		});
	});

	it('(d) enforces zero hardcoded hexes, zero dangerouslySetInnerHTML, and zero em/en dashes', () => {
		for (const rel of [
			'src/renderer/components/Crew/CrewWorkDistributionBar.tsx',
			'src/renderer/components/Crew/CrewTransactionsFeed.tsx',
			'src/renderer/components/Crew/CrewSessionRosterTab.tsx',
			'src/renderer/components/Crew/CrewStageView.tsx',
		]) {
			const source = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
			expect(/#[0-9a-fA-F]{3,8}\b/.test(source), `Hex literal in ${rel}`).toBe(false);
			expect(source.includes('dangerouslySetInnerHTML'), `Raw HTML in ${rel}`).toBe(false);
			expect(/[\u2013\u2014]/.test(source), `Em/en dash in ${rel}`).toBe(false);
		}
	});

	it('(a) renders executing persona 3.5px color rail and single/dual attribution chips on every transaction & board handoff row', () => {
		const roster = buildSampleCrewRoster();
		const task = buildSampleCrewTask();
		const graph = buildSampleCrewGraph(null);

		render(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={Date.now()}
				session={null}
				allSessions={[]}
				thoughtBuffers={{}}
				roster={roster}
				activeTask={task}
				graph={graph}
				banterEnabled={true}
				activePokeBubble={null}
			/>
		);

		// Reserved Choreography Stage slot exists directly above Workload Bar + Transactions Feed
		expect(screen.getByTestId('crew-choreography-stage-slot')).toBeTruthy();

		// All 14 sample beats render in All Crew mode by default
		const feedList = screen.getByTestId('crew-transactions-feed-list');
		const rows = feedList.querySelectorAll('li[data-testid^="crew-tx-row-"]');
		expect(rows.length).toBe(14);

		// EdgeLord -> NeckBeard pushback row (#11, 1-based stepIndex 11) carries EdgeLord's rail color + dual handoff pill
		const edgeTokens = getCrewPersonaTokens('edgelord', mockTheme, false);
		const pushbackRow = screen.getByTestId('crew-tx-row-board-11-11');
		expect(pushbackRow.getAttribute('data-persona-id')).toBe('edgelord');
		expect(pushbackRow.getAttribute('data-rail-color')).toBe(edgeTokens.solid);
		expect(within(pushbackRow).getByTestId('crew-handoff-pill-edgelord-to-neckbeard')).toBeTruthy();

		// HeadHoncho -> Hipster handoff row (#6, 1-based stepIndex 6) carries HeadHoncho's rail color + dual handoff pill
		const honchoTokens = getCrewPersonaTokens('headhoncho', mockTheme, false);
		const handoffRow = screen.getByTestId('crew-tx-row-board-6-6');
		expect(handoffRow.getAttribute('data-persona-id')).toBe('headhoncho');
		expect(handoffRow.getAttribute('data-rail-color')).toBe(honchoTokens.solid);
		expect(within(handoffRow).getByTestId('crew-handoff-pill-headhoncho-to-hipster')).toBeTruthy();

		// Every single row has a non-empty deterministic data-rail-color
		for (const row of Array.from(rows)) {
			expect(row.getAttribute('data-rail-color')).toBeTruthy();
		}
	});

	it('(b) computes exact Workload Distribution shares, switches metrics honestly, and filters rows on segment/pill click', () => {
		const roster = buildSampleCrewRoster();
		const task = buildSampleCrewTask();
		const graph = buildSampleCrewGraph(null);

		render(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={true}
				paused={false}
				nowMs={Date.now()}
				session={null}
				allSessions={[]}
				thoughtBuffers={{}}
				roster={roster}
				activeTask={task}
				graph={graph}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);

		const bar = screen.getByTestId('crew-work-distribution-bar');
		expect(within(bar).getByTestId('crew-workload-total-label').textContent).toBe('13 actions');

		// Metric switcher is present because Sample Run has real non-zero tokens & VV
		expect(screen.getByTestId('crew-workload-metric-switcher')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-workload-metric-tokens-vv'));
		expect(within(bar).getByTestId('crew-workload-total-label').textContent).toContain('tok');
		fireEvent.click(screen.getByTestId('crew-workload-metric-actions'));
		expect(within(bar).getByTestId('crew-workload-total-label').textContent).toBe('13 actions');

		// Click EdgeLord's bar segment -> solos EdgeLord rows & reveals EdgeLord metadata card
		fireEvent.click(screen.getByTestId('crew-workload-segment-edgelord'));
		expect(screen.getByTestId('crew-roster-inspector-name').textContent).toBe('EdgeLord');
		const filteredRows = screen
			.getByTestId('crew-transactions-feed-list')
			.querySelectorAll('li[data-testid^="crew-tx-row-"]');
		// EdgeLord is sender or receiver on steps #3, #8, #11, #12, #13 (5 beats)
		expect(filteredRows.length).toBe(5);

		// Click EdgeLord segment again -> clears filter back to All Crew (all 14 rows)
		fireEvent.click(screen.getByTestId('crew-workload-segment-edgelord'));
		expect(screen.getByTestId('crew-tx-all-crew-badge')).toBeTruthy();
		expect(
			screen
				.getByTestId('crew-transactions-feed-list')
				.querySelectorAll('li[data-testid^="crew-tx-row-"]').length
		).toBe(14);
	});

	it('(c) supports All Crew <-> single-persona filtering (click, toggle, Escape), expandable drawers with zero dead-end truncations, and strips raw HTML', () => {
		const t0 = 1_750_000_000_000;
		const longCommand =
			'npx vitest run src/__tests__/auth/pkce-and-webauthn-adversarial-security-suite.test.ts --reporter=verbose';
		const tab = makeTab({
			id: 'tab-live',
			name: 'Crew Runner',
			state: 'busy',
			logs: [
				{
					id: 'u-1',
					timestamp: t0,
					source: 'user',
					text: 'Harden PKCE flow <script>alert(1)</script>',
				},
				{
					id: 'tool-skill',
					timestamp: t0 + 1_000,
					source: 'tool',
					text: 'read_file',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								Path: '/Users/dev/.gemini/config/plugins/neckbeard/skills/neckbeard/SKILL.md',
							},
							output: '# NeckBeard loaded',
						},
					},
				},
				{
					id: 'tool-bash',
					timestamp: t0 + 2_000,
					source: 'tool',
					text: 'Bash',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								command: longCommand,
								description: 'Run hostile PKCE suite <b>bold</b>',
							},
							output: '22 passed (22) in 410ms',
						},
					},
				},
			],
		});
		const session = makeSession({
			id: 'sess-live',
			aiTabs: [tab],
			activeTabId: tab.id,
		});

		const onSelectBeatSpy = vi.fn();
		const roster = buildSampleCrewRoster();

		render(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={t0 + 5_000}
				session={session}
				thoughtBuffers={{}}
				roster={roster}
				activeTask={null}
				graph={null}
				banterEnabled={false}
				activePokeBubble={null}
				renderChoreographyStage={(ctx) => (
					<div data-testid="mock-stage-hook">
						<span data-testid="mock-stage-active-beat">{ctx.activeBeatId ?? 'none'}</span>
						<span data-testid="mock-stage-selected-participant">
							{ctx.selectedParticipantId ?? 'all'}
						</span>
						<button
							type="button"
							data-testid="mock-stage-select-beat"
							onClick={() => {
								const first = ctx.model.beats[0];
								if (first) {
									ctx.onSelectBeat(first.id);
									onSelectBeatSpy(first.id);
								}
							}}
						>
							Select first beat
						</button>
					</div>
				)}
			/>
		);

		// Raw HTML stripped from rendered DOM
		expect(document.body.innerHTML).not.toContain('<script>');

		// No tokens/VV on this tab -> metric switcher is honestly hidden
		expect(screen.queryByTestId('crew-workload-metric-switcher')).toBeNull();

		// Default All Crew shows both tool rows with NeckBeard color rail
		const bashRow = screen.getByTestId('crew-tx-row-tool-sess-live-tab-live-tool-bash');
		expect(bashRow.getAttribute('data-persona-id')).toBe('neckbeard');

		// Click row to expand drawer -> full command & stdout visible (zero dead-end truncation)
		fireEvent.click(screen.getByTestId('crew-tx-row-toggle-tool-sess-live-tab-live-tool-bash'));
		const drawer = screen.getByTestId('crew-tx-drawer-tool-sess-live-tab-live-tool-bash');
		expect(drawer.textContent).toContain(longCommand);
		expect(drawer.textContent).toContain('22 passed (22) in 410ms');
		expect(drawer.textContent).not.toContain('<b>');

		// Clicking NeckBeard in Team Roster solos NeckBeard & syncs to Choreography Stage slot
		fireEvent.click(screen.getByTestId('crew-roster-member-neckbeard'));
		expect(screen.getByTestId('crew-roster-inspector-name').textContent).toBe('NeckBeard');
		expect(screen.getByTestId('mock-stage-selected-participant').textContent).toBe('neckbeard');

		// Pressing Escape restores All Crew view
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(screen.queryByTestId('crew-roster-inspector-name')).toBeNull();
		expect(screen.getByTestId('crew-tx-all-crew-badge')).toBeTruthy();
		expect(screen.getByTestId('mock-stage-selected-participant').textContent).toBe('all');

		// Bidirectional stage -> feed selection auto-expands the target beat drawer
		fireEvent.click(screen.getByTestId('mock-stage-select-beat'));
		expect(onSelectBeatSpy).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId('crew-tx-drawer-tool-sess-live-tab-live-tool-skill')).toBeTruthy();
	});

	it('upgrades CrewStageView Board & Handoff Stream rows with matching 3.5px persona color rails and dual-colored From -> To pills', () => {
		const roster = buildSampleCrewRoster();
		const task = buildSampleCrewTask();
		const graph = buildSampleCrewGraph(null);

		useCrewStore.setState({
			roster,
			tasks: [task],
			selectedTaskId: task.taskId,
			graph,
			sampleRunActive: false,
		});

		render(
			<LayerStackProvider>
				<CrewStageView
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					onOpenDossier={vi.fn()}
				/>
			</LayerStackProvider>
		);

		// Switch to Board Stream tab
		fireEvent.click(screen.getByTestId('crew-stage-tab-board'));
		const boardStream = screen.getByTestId('crew-live-board-stream');

		// 1-based step index 11 (#11) is EdgeLord -> NeckBeard pushback
		const row = within(boardStream).getByTestId('crew-board-stream-row-11');
		const edgeTokens = getCrewPersonaTokens('edgelord', mockTheme, false);
		expect(row.getAttribute('data-persona-id')).toBe('edgelord');
		expect(row.getAttribute('data-rail-color')).toBe(edgeTokens.solid);
		expect(within(row).getByTestId('crew-handoff-pill-edgelord-to-neckbeard')).toBeTruthy();

		// A step without postNumber displays 1-based S1 (never S2 for stepIndex 1)
		const graphWithSyntheticStep = {
			...graph,
			sequenceSteps: [
				{
					...graph.sequenceSteps[0],
					stepIndex: 1,
					postNumber: null,
				},
			],
		};
		act(() => {
			useCrewStore.setState({ graph: graphWithSyntheticStep });
		});
		const syntheticRow = within(screen.getByTestId('crew-live-board-stream')).getByTestId(
			'crew-board-stream-row-1'
		);
		expect(syntheticRow.textContent).toContain('S1');
		expect(syntheticRow.textContent).not.toContain('S2');
	});

	it('auto-focuses the current live processing prompt over older FlashMob boards and lets users switch between live, previous prompts, and board runs', () => {
		const t0 = 1_750_000_000_000;
		const tab = makeTab({
			id: 'tab-multi',
			name: 'Crew Session',
			state: 'busy',
			thinkingStartTime: t0 + 20_000,
			logs: [
				{
					id: 'u-prev',
					timestamp: t0,
					source: 'user',
					text: 'Audit initial auth endpoints',
				},
				{
					id: 't-prev',
					timestamp: t0 + 1_000,
					source: 'tool',
					text: 'read_file',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								Path: '/Users/dev/.gemini/config/plugins/edgelord/skills/edgelord/SKILL.md',
							},
							output: 'ok',
						},
					},
				},
				{
					id: 'a-prev',
					timestamp: t0 + 3_000,
					source: 'ai',
					text: 'Completed initial auth audit.',
				},
				{
					id: 'u-live',
					timestamp: t0 + 20_000,
					source: 'user',
					text: 'Refactor live streaming diorama for current prompt',
				},
			],
		});
		const session = makeSession({
			id: 'sess-multi',
			state: 'busy',
			aiTabs: [tab],
			activeTabId: tab.id,
		});

		const roster = buildSampleCrewRoster();
		const oldTask = buildSampleCrewTask();
		const oldGraph = buildSampleCrewGraph(null);

		render(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={t0 + 25_000}
				session={session}
				thoughtBuffers={{
					'sess-multi': {
						entries: [
							{
								id: 'ev-1',
								kind: 'thinking',
								text: 'Inspecting live prompt choreography state',
								timestamp: t0 + 21_000,
								tabId: 'tab-multi',
							},
						],
						isStreaming: true,
					},
				}}
				roster={roster}
				activeTask={oldTask}
				graph={oldGraph}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);

		// Auto-focuses the LIVE processing prompt instead of the older completed FlashMob board
		expect(screen.getByTestId('crew-stage-live-prompt-badge')).toBeTruthy();
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
			'Refactor live streaming diorama for current prompt'
		);

		// Switch selector to Previous Prompt #1
		const selector = screen.getByTestId('crew-stage-prompt-selector') as HTMLSelectElement;
		fireEvent.change(selector, { target: { value: 'prompt:sess-multi:tab-multi:1' } });
		expect(screen.getByTestId('crew-stage-previous-prompt-badge').textContent).toContain(
			'Previous Prompt #1'
		);
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
			'Audit initial auth endpoints'
		);

		// "Watch Live" quick button appears while viewing an older prompt and jumps back to live
		fireEvent.click(screen.getByTestId('crew-stage-watch-live-btn'));
		expect(screen.getByTestId('crew-stage-live-prompt-badge')).toBeTruthy();
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
			'Refactor live streaming diorama for current prompt'
		);

		// Switching to the FlashMob Board shows the previous completed board run
		fireEvent.change(selector, { target: { value: 'board' } });
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(oldTask.title);
	});
});
