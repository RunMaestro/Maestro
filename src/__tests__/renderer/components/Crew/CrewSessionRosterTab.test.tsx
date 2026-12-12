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
			selectedSessionRosterMemberId: null,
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
				nowMs={1_750_000_000_000}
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
				nowMs={1_750_000_000_000}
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

		// Clicking All Crew restores unified All Crew view (Escape is routed through CrewModal's LayerStack ladder)
		fireEvent.click(screen.getByTestId('crew-roster-all-crew-btn'));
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

		// Switch selector to Previous Prompt #1 using its stable timestamp+hash option value
		const selector = screen.getByTestId('crew-stage-prompt-selector') as HTMLSelectElement;
		const prompt1Option = Array.from(selector.options).find((o) =>
			o.textContent?.includes('Prompt #1:')
		);
		expect(prompt1Option).toBeDefined();
		fireEvent.change(selector, { target: { value: prompt1Option!.value } });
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

	it('recovers cleanly without deadlock when selectedRunSource is board and board steps disappear (AUDIT-04-01)', () => {
		const t0 = 1_750_000_000_000;
		const tab = makeTab({
			id: 'tab-deadlock',
			name: 'Crew Runner',
			state: 'idle',
			logs: [
				{
					id: 'u-1',
					timestamp: t0,
					source: 'user',
					text: 'Older prompt run one',
				},
				{
					id: 't-1',
					timestamp: t0 + 1_000,
					source: 'tool',
					text: 'Read',
					metadata: { toolState: { status: 'completed', input: { file_path: 'src/one.ts' } } },
				},
				{
					id: 'u-2',
					timestamp: t0 + 10_000,
					source: 'user',
					text: 'Latest prompt run two',
				},
				{
					id: 't-2',
					timestamp: t0 + 11_000,
					source: 'tool',
					text: 'Edit',
					metadata: { toolState: { status: 'completed', input: { file_path: 'src/two.ts' } } },
				},
			],
		});
		const session = makeSession({
			id: 'sess-deadlock',
			state: 'idle',
			aiTabs: [tab],
			activeTabId: tab.id,
		});
		const roster = buildSampleCrewRoster();
		const task = buildSampleCrewTask();
		const graph = buildSampleCrewGraph(null);

		const { rerender } = render(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={t0 + 20_000}
				session={session}
				thoughtBuffers={{}}
				roster={roster}
				activeTask={task}
				graph={graph}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);

		// Explicitly select the FlashMob Board
		const selector = screen.getByTestId('crew-stage-prompt-selector') as HTMLSelectElement;
		fireEvent.change(selector, { target: { value: 'board' } });
		expect(selector.value).toBe('board');
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(task.title);

		// Board disappears (hasBoardSteps becomes false) -> must immediately fall back to promptRuns[0]
		rerender(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={t0 + 21_000}
				session={session}
				thoughtBuffers={{}}
				roster={roster}
				activeTask={null}
				graph={null}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);

		const updatedSelector = screen.getByTestId('crew-stage-prompt-selector') as HTMLSelectElement;
		const optionValues = Array.from(updatedSelector.options).map((o) => o.value);
		expect(optionValues).not.toContain('board');
		expect(updatedSelector.value).not.toBe('auto');
		expect(updatedSelector.value).toBe(optionValues[0]);
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
			'Latest prompt run two'
		);

		// Switching to promptRuns[1] and back to promptRuns[0] works with zero deadlock
		fireEvent.change(updatedSelector, { target: { value: optionValues[1] } });
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
			'Older prompt run one'
		);
		fireEvent.change(updatedSelector, { target: { value: optionValues[0] } });
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
			'Latest prompt run two'
		);
	});

	it('resets activeBeatIndex and replay playback cleanly when activePromptRun transitions and keeps selection across log rotation (AUDIT-04-01)', () => {
		vi.useFakeTimers();
		try {
			const t0 = 1_750_000_000_000;
			const baseLogs: AITab['logs'] = [
				{ id: 'u-0', timestamp: t0, source: 'user', text: 'Rotatable old prompt zero' },
				{
					id: 't-0',
					timestamp: t0 + 500,
					source: 'tool',
					text: 'Read',
					metadata: { toolState: { status: 'completed', input: { file_path: 'src/zero.ts' } } },
				},
				{ id: 'u-1', timestamp: t0 + 10_000, source: 'user', text: 'First active live prompt' },
				{
					id: 't-1a',
					timestamp: t0 + 10_500,
					source: 'tool',
					text: 'Read',
					metadata: { toolState: { status: 'completed', input: { file_path: 'src/a.ts' } } },
				},
				{
					id: 't-1b',
					timestamp: t0 + 11_000,
					source: 'tool',
					text: 'Edit',
					metadata: { toolState: { status: 'completed', input: { file_path: 'src/b.ts' } } },
				},
			];

			const makeTabWithLogs = (logs: AITab['logs'], state: 'idle' | 'busy' = 'busy') =>
				makeTab({
					id: 'tab-beat-reset',
					name: 'Crew Runner',
					state,
					logs,
				});

			const roster = buildSampleCrewRoster();
			const observedBeatIndices: Array<number | null> = [];

			const session1 = makeSession({
				id: 'sess-beat-reset',
				state: 'busy',
				aiTabs: [makeTabWithLogs(baseLogs)],
				activeTabId: 'tab-beat-reset',
			});

			const { rerender } = render(
				<CrewSessionRosterTab
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					nowMs={t0 + 12_000}
					session={session1}
					thoughtBuffers={{}}
					roster={roster}
					activeTask={null}
					graph={null}
					banterEnabled={false}
					activePokeBubble={null}
					renderChoreographyStage={(ctx) => {
						observedBeatIndices.push(ctx.activeBeatIndex);
						return (
							<div data-testid="mock-beat-stage">
								<span data-testid="mock-beat-index">
									{ctx.activeBeatIndex === null ? 'live' : String(ctx.activeBeatIndex)}
								</span>
								<button
									type="button"
									data-testid="mock-scrub-beat-1"
									onClick={() => ctx.onActiveBeatIndexChange(1)}
								>
									Scrub 1
								</button>
							</div>
						);
					}}
				/>
			);

			// Scrub back to beat 1 while on Prompt #2 ('First active live prompt')
			expect(screen.getByTestId('mock-beat-index').textContent).toBe('live');
			fireEvent.click(screen.getByTestId('mock-scrub-beat-1'));
			expect(screen.getByTestId('mock-beat-index').textContent).toBe('1');

			// A new live prompt arrives automatically -> activePromptRun.id transitions -> activeBeatIndex resets to live (null)
			const logsWithNewLive: AITab['logs'] = [
				...baseLogs,
				{
					id: 'u-2',
					timestamp: t0 + 20_000,
					source: 'user',
					text: 'Second newer live prompt',
				},
				{
					id: 't-2a',
					timestamp: t0 + 20_500,
					source: 'tool',
					text: 'Bash',
					metadata: { toolState: { status: 'running', input: { command: 'npx vitest run' } } },
				},
			];

			const session2 = makeSession({
				id: 'sess-beat-reset',
				state: 'busy',
				aiTabs: [makeTabWithLogs(logsWithNewLive)],
				activeTabId: 'tab-beat-reset',
			});

			rerender(
				<CrewSessionRosterTab
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					nowMs={t0 + 21_000}
					session={session2}
					thoughtBuffers={{}}
					roster={roster}
					activeTask={null}
					graph={null}
					banterEnabled={false}
					activePokeBubble={null}
					renderChoreographyStage={(ctx) => {
						observedBeatIndices.push(ctx.activeBeatIndex);
						return (
							<div data-testid="mock-beat-stage">
								<span data-testid="mock-beat-index">
									{ctx.activeBeatIndex === null ? 'live' : String(ctx.activeBeatIndex)}
								</span>
								<button
									type="button"
									data-testid="mock-scrub-beat-1"
									onClick={() => ctx.onActiveBeatIndexChange(1)}
								>
									Scrub 1
								</button>
							</div>
						);
					}}
				/>
			);

			expect(screen.getByTestId('mock-beat-index').textContent).toBe('live');
			// Must reset synchronously on the transition render (no stale beat index 1 frame)
			expect(observedBeatIndices[observedBeatIndices.length - 1]).toBeNull();

			// Switch to the real CrewChoreographyStage so we verify mission title, log rotation, and Play timer reset
			rerender(
				<CrewSessionRosterTab
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					nowMs={t0 + 21_500}
					session={session2}
					thoughtBuffers={{}}
					roster={roster}
					activeTask={null}
					graph={null}
					banterEnabled={false}
					activePokeBubble={null}
				/>
			);

			// Explicitly select 'First active live prompt', then rotate out 'u-0' + 't-0' -> selection MUST stay locked
			const selector = screen.getByTestId('crew-stage-prompt-selector') as HTMLSelectElement;
			const targetOption = Array.from(selector.options).find((o) =>
				o.textContent?.includes('First active live prompt')
			);
			expect(targetOption).toBeDefined();
			fireEvent.change(selector, { target: { value: targetOption!.value } });
			expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
				'First active live prompt'
			);

			const rotatedSession = makeSession({
				id: 'sess-beat-reset',
				state: 'busy',
				aiTabs: [makeTabWithLogs(logsWithNewLive.slice(2))],
				activeTabId: 'tab-beat-reset',
			});

			rerender(
				<CrewSessionRosterTab
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					nowMs={t0 + 22_000}
					session={rotatedSession}
					thoughtBuffers={{}}
					roster={roster}
					activeTask={null}
					graph={null}
					banterEnabled={false}
					activePokeBubble={null}
				/>
			);

			expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
				'First active live prompt'
			);

			// Real CrewChoreographyStage stops Play timer cleanly when switching prompt runs
			const playBtn = screen.getByTestId('crew-stage-replay-play');
			fireEvent.click(playBtn);
			expect(playBtn.getAttribute('aria-label')).toContain('Pause');

			const liveSelector = screen.getByTestId('crew-stage-prompt-selector') as HTMLSelectElement;
			const newerOption = Array.from(liveSelector.options).find((o) =>
				o.textContent?.includes('Second newer live prompt')
			);
			expect(newerOption).toBeDefined();
			fireEvent.change(liveSelector, { target: { value: newerOption!.value } });

			// After switching prompt runs, Play mode is stopped and advancing fake timers stays at Live Head
			const resetPlayBtn = screen.getByTestId('crew-stage-replay-play');
			expect(resetPlayBtn.getAttribute('aria-label')).toContain('Play');
			act(() => {
				vi.advanceTimersByTime(5_000);
			});
			expect(screen.getByTestId('crew-stage-replay-play').getAttribute('aria-label')).toContain(
				'Play'
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it('never lets null, failed, or cross-session boards hijack an active session live prompt (AUDIT-04-02)', () => {
		const t0 = 1_750_000_000_000;
		const liveTab = makeTab({
			id: 'tab-live-hijack',
			name: 'Current Live Tab',
			state: 'busy',
			logs: [
				{
					id: 'u-live-hj',
					timestamp: t0,
					source: 'user',
					text: 'Active live prompt must stay focused',
				},
			],
		});
		const liveSession = makeSession({
			id: 'sess-current-hj',
			name: 'Current Repo',
			state: 'busy',
			cwd: '/Users/dev/current-repo',
			fullPath: '/Users/dev/current-repo',
			aiTabs: [liveTab],
			activeTabId: liveTab.id,
		});
		const roster = buildSampleCrewRoster();
		const staleGraph = buildSampleCrewGraph(null);
		const failedTask = {
			...buildSampleCrewTask(),
			taskId: staleGraph.taskId,
			status: 'failed' as const,
			endedAtMs: null,
			maestroSessionId: liveSession.id,
		};
		const crossSessionTask = {
			...buildSampleCrewTask(),
			taskId: staleGraph.taskId,
			status: 'running' as const,
			endedAtMs: null,
			maestroSessionId: 'sess-other-repo',
		};

		// Case 1: activeTask === null with stale graph -> live prompt stays focused
		const { rerender } = render(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={t0 + 2_000}
				session={liveSession}
				thoughtBuffers={{}}
				roster={roster}
				activeTask={null}
				graph={staleGraph}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
			'Active live prompt must stay focused'
		);

		// Case 2: activeTask.status === 'failed' -> live prompt stays focused
		rerender(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={t0 + 3_000}
				session={liveSession}
				thoughtBuffers={{}}
				roster={roster}
				activeTask={failedTask}
				graph={staleGraph}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
			'Active live prompt must stay focused'
		);

		// Case 3: cross-session running task -> live prompt stays focused
		rerender(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={t0 + 4_000}
				session={liveSession}
				thoughtBuffers={{}}
				roster={roster}
				activeTask={crossSessionTask}
				graph={staleGraph}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);
		expect(screen.getByTestId('crew-stage-mission-title').textContent).toContain(
			'Active live prompt must stay focused'
		);
	});

	it('resolves drilled-in session workspace hash locally without overwriting Crew HQ global workspaceHash', async () => {
		const { useCrewStore } = await import('../../../../renderer/stores/crewStore');
		const { clearCrewWorkspaceHashCache } =
			await import('../../../../renderer/utils/crewWorkspaceHash');
		clearCrewWorkspaceHashCache();
		useCrewStore.setState({ workspaceHash: 'hq-active-session-a-hash' });

		const drilledSessionB = makeSession({
			id: 'sess-drilled-b',
			name: 'Drilled Session B',
			cwd: '/repos/drilled-session-b',
		});

		render(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={1_750_000_000_000}
				session={drilledSessionB}
				thoughtBuffers={{}}
				roster={[]}
				activeTask={null}
				graph={null}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);

		// Allow async hash computation to settle
		await new Promise((resolve) => setTimeout(resolve, 25));

		// Crew HQ global workspaceHash MUST stay on session A
		expect(useCrewStore.getState().workspaceHash).toBe('hq-active-session-a-hash');
	});

	it('does not attach session A taskGraph metadata to session B roster card when both share a persona', async () => {
		const { buildSessionRosterMembers } =
			await import('../../../../renderer/components/Crew/CrewSessionRosterTab');
		const roster = buildSampleCrewRoster();
		const taskForSessionA = {
			...buildSampleCrewTask(),
			taskId: 'task-sess-a',
			maestroSessionId: 'sess-a',
			maestroTabId: 'tab-a',
		};
		const graphForSessionA = {
			...buildSampleCrewGraph(null),
			taskId: 'task-sess-a',
			nodes: [
				{
					...buildSampleCrewGraph(null).nodes[0],
					id: 'node-nb-a',
					personaId: 'neckbeard',
					displayName: 'NeckBeard',
					costUsd: 9.99,
					ownedPaths: ['src/session-a-only.ts'],
				},
			],
		};
		const sessionB = makeSession({
			id: 'sess-b',
			name: 'Session B',
			aiTabs: [
				makeTab({
					id: 'tab-b',
					name: 'Tab B',
					state: 'busy',
					logs: [
						{
							id: 'tool-skill-b',
							timestamp: 1_750_000_001_000,
							source: 'tool',
							text: 'read_file',
							metadata: {
								toolState: {
									status: 'completed',
									input: {
										Path: '/Users/dev/.gemini/config/plugins/neckbeard/skills/neckbeard/SKILL.md',
									},
									output: 'ok',
								},
							},
						},
					],
				}),
			],
			activeTabId: 'tab-b',
		});

		const members = buildSessionRosterMembers({
			session: null,
			allSessions: [sessionB],
			thoughtBuffers: {},
			roster,
			activeTask: taskForSessionA,
			graph: graphForSessionA,
		});

		const sessionBMember = members.find(
			(m) => m.sessionId === 'sess-b' && m.personaId === 'neckbeard'
		);
		expect(sessionBMember).toBeDefined();
		expect(sessionBMember?.costUsd).toBeNull();
		expect(sessionBMember?.ownedPaths).toEqual([]);

		// Graph contribution for Session A remains separate with its own session link
		const graphMember = members.find((m) => m.id === 'node:node-nb-a');
		expect(graphMember).toBeDefined();
		expect(graphMember?.sessionId).toBe('sess-a');
		expect(graphMember?.costUsd).toBe(9.99);
		expect(graphMember?.ownedPaths).toEqual(['src/session-a-only.ts']);
	});

	it('hides unsanitized graph in CrewStageView when sanitizedShareMode is enabled and blocks Ask Agent to Fix in sample mode', () => {
		const roster = buildSampleCrewRoster();
		const task = buildSampleCrewTask();
		const ordinaryGraph = buildSampleCrewGraph(null);

		// 1. Unsanitized graph must stay hidden under Sanitized Share Mode
		useCrewStore.setState({
			roster,
			tasks: [task],
			selectedTaskId: task.taskId,
			graph: ordinaryGraph,
			graphSanitized: false,
			sanitizedShareMode: true,
			sampleRunActive: false,
		});

		const { rerender } = render(
			<LayerStackProvider>
				<CrewStageView
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					onOpenDossier={vi.fn()}
				/>
			</LayerStackProvider>
		);

		fireEvent.click(screen.getByTestId('crew-stage-tab-board'));
		expect(screen.queryByTestId('crew-board-stream-row-11')).toBeNull();

		// Once a verified sanitized graph commits, Board Stream displays it
		act(() => {
			useCrewStore.setState({ graphSanitized: true });
		});
		expect(screen.getByTestId('crew-board-stream-row-11')).toBeTruthy();

		// 2. Sample Run fault inspector must NEVER offer Ask Agent to Fix (Copy remains available)
		const liveSession = makeSession({
			id: 'sess-real',
			name: 'Real Agent',
			aiTabs: [makeTab({ id: 'tab-real', name: 'Main Tab', state: 'idle' })],
			activeTabId: 'tab-real',
		});
		act(() => {
			useSessionStore.setState({ sessions: [liveSession], activeSessionId: 'sess-real' });
			useCrewStore.setState({
				sanitizedShareMode: false,
				sampleRunActive: true,
				selectedTaskId: 'sample-flashmob-preview',
				atStep: 11,
				graph: buildSampleCrewGraph(11),
				graphSanitized: null,
			});
		});

		rerender(
			<LayerStackProvider>
				<CrewStageView
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					onOpenDossier={vi.fn()}
				/>
			</LayerStackProvider>
		);

		fireEvent.click(screen.getByTestId('crew-stage-tab-workflow'));
		fireEvent.click(screen.getByTestId('crew-gate-ledger-badge'));
		expect(screen.queryByTestId('crew-fault-stage-fix-btn')).toBeNull();
		expect(screen.getByTestId('crew-fault-copy-fix-btn')).toBeTruthy();
	});
});
