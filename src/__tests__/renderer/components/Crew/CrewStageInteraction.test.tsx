/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { createMockSessionWithTab } from '../../../helpers/mockSession';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';
import type { AITab } from '../../../../renderer/types';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useBatchStore } from '../../../../renderer/stores/batchStore';
import { useComposerInputStore } from '../../../../renderer/stores/composerInputStore';
import { useThoughtStreamStore } from '../../../../renderer/stores/thoughtStreamStore';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import {
	buildSampleCrewGraph,
	buildSampleCrewRoster,
	buildSampleCrewTask,
} from '../../../../renderer/stores/crewDemoFixtures';
import {
	CrewLiveSessionsPanel,
	extractTabCrewBadge,
	extractTabCurrentTask,
} from '../../../../renderer/components/Crew/CrewLiveSessionsPanel';
import {
	buildSessionRosterMembers,
	CrewSessionRosterTab,
} from '../../../../renderer/components/Crew/CrewSessionRosterTab';
import { CrewStageView } from '../../../../renderer/components/Crew/CrewStageView';
import {
	buildFaultFixPrompt,
	CrewProgressBar,
	diagnoseTaskFaults,
} from '../../../../renderer/components/Crew/CrewProgressBar';
import {
	clearCrewWorkspaceHashCache,
	computeCrewWorkspaceHash,
} from '../../../../renderer/utils/crewWorkspaceHash';
import type { CrewGraphModel, CrewTaskSession } from '../../../../shared/crew/types';

const FIXED_NOW_MS = 1_750_000_000_000;

function makeTab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
		agentSessionId: 'agent-sess-1',
		name: 'Main Tab',
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: FIXED_NOW_MS,
		state: 'idle',
		...overrides,
	};
}

function makeTask(overrides: Partial<CrewTaskSession> = {}): CrewTaskSession {
	return {
		taskId: 'ws-1:auth-hardening',
		workspaceHash: 'ws-1',
		workspaceLabel: 'maestro',
		maestroSessionId: 'sess-1',
		maestroTabId: 'tab-1',
		flashmobSlug: 'auth-hardening',
		effortId: null,
		provenance: 'flashmob_telemetry',
		title: 'Auth Hardening FlashMob',
		promptPreview: 'Harden auth routes',
		status: 'blocked',
		progressPct: 40,
		engagedPersonaIds: ['neckbeard', 'hipster', 'edgelord'],
		hiredPersonaIds: ['neckbeard', 'hipster', 'edgelord'],
		tokensInput: 100,
		tokensOutput: 100,
		tokensCacheRead: 0,
		tokensCacheWrite: 0,
		costUsd: null,
		vvProduced: 0,
		startedAtMs: FIXED_NOW_MS - 25_000,
		updatedAtMs: FIXED_NOW_MS,
		endedAtMs: FIXED_NOW_MS,
		boardAuditGates: {
			disjointOwnership: 'fail',
			verified1to4: 'fail',
			idempotentBoard: 'pass',
		},
		gateLedgerBadge: 'FAULT',
		...overrides,
	};
}

function makeFaultGraph(overrides: Partial<CrewGraphModel> = {}): CrewGraphModel {
	return {
		taskId: 'ws-1:auth-hardening',
		revision: 2,
		generatedAtMs: FIXED_NOW_MS,
		overallProgressPct: 40,
		activePhaseLabel: 'Blocked on Gate',
		atStep: null,
		totalSteps: 2,
		boardAuditGates: {
			disjointOwnership: 'fail',
			verified1to4: 'fail',
			idempotentBoard: 'pass',
		},
		segments: [
			{
				nodeId: 'neckbeard',
				personaId: 'neckbeard',
				label: 'NeckBeard',
				status: 'blocked',
				weight: 1,
				completionPct: 40,
			},
			{
				nodeId: 'hipster',
				personaId: 'hipster',
				label: 'Hipster',
				status: 'working',
				weight: 1,
				completionPct: 40,
			},
		],
		nodes: [
			{
				id: 'neckbeard',
				personaId: 'neckbeard',
				displayName: 'NeckBeard',
				role: 'writer',
				waveNumber: 1,
				status: 'blocked',
				completionPct: 40,
				ownedPaths: ['src/auth/routes.ts'],
				checksHandles: [],
				reviewRounds: 2,
				maxReviewRounds: 3,
				tokensTotal: 0,
				costUsd: null,
				vvProduced: 0,
				postNumbers: [1],
			},
			{
				id: 'hipster',
				personaId: 'hipster',
				displayName: 'Hipster',
				role: 'writer',
				waveNumber: 1,
				status: 'working',
				completionPct: 40,
				ownedPaths: ['src/auth/routes.ts'],
				checksHandles: [],
				reviewRounds: 0,
				maxReviewRounds: 3,
				tokensTotal: 0,
				costUsd: null,
				vvProduced: 0,
				postNumbers: [2],
			},
		],
		edges: [],
		sequenceSteps: [],
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
		boardParseWarning: null,
		...overrides,
	};
}

describe('CrewStageInteraction (Live Sessions, Roster, Fault Diagnostics & Guards)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		clearCrewWorkspaceHashCache();
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		useBatchStore.setState({ batchRunStates: {} });
		useComposerInputStore.setState({
			aiValue: '',
			aiValueTabId: null,
			terminalValue: '',
			aiCommandMode: 'off',
			mentionRoutingOverride: null,
		});
		useThoughtStreamStore.setState({ buffers: {} });
		useCrewStore.setState({
			roster: [],
			tasks: [],
			selectedTaskId: null,
			selectedLiveSessionId: null,
			selectedSessionRosterMemberId: null,
			selectedPeerId: null,
			federationPeers: [],
			federationSnapshot: null,
			graph: null,
			graphSanitized: null,
			sanitizedShareMode: false,
			sampleRunActive: false,
			atStep: null,
			pushbacks: [],
			meterSnapshot: null,
			workspaceHash: undefined,
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('sorts active sessions ahead of idle, strips [CREW-DRAFT] headers, filters, drills in, and jumps to tab', () => {
		vi.useFakeTimers();
		vi.setSystemTime(FIXED_NOW_MS);

		const busyTab = makeTab({
			id: 'tab-auth',
			name: 'Auth Refactor',
			state: 'busy',
			thinkingStartTime: FIXED_NOW_MS - 25_000,
			logs: [
				{
					id: 'l-1',
					timestamp: FIXED_NOW_MS - 25_000,
					source: 'user',
					text: '[CREW-DRAFT preset=auto personas=auto mode=composer autonomy=strategic verify=single_verifier waves=1 weight=2.0x]\nAnalyze the request and use Crew (/crew).\n\nRefactor OAuth token rotation and add replay tests',
				},
			],
		});
		expect(extractTabCrewBadge(busyTab)).toEqual({
			presetId: 'auto',
			personas: [],
			label: 'Crew: Auto',
		});
		expect(extractTabCurrentTask(busyTab)).toBe(
			'Refactor OAuth token rotation and add replay tests'
		);

		const busySession = createMockSessionWithTab(
			{
				id: 'sess-busy',
				name: 'Payments Core',
				toolType: 'antigravity',
				state: 'busy',
				cwd: '/Users/dev/repos/payments-core',
				projectRoot: '/Users/dev/repos/payments-core',
				aiTabs: [busyTab],
				activeTabId: busyTab.id,
				thinkingStartTime: FIXED_NOW_MS - 25_000,
				executionQueue: [
					{
						id: 'q-1',
						timestamp: FIXED_NOW_MS - 5_000,
						tabId: busyTab.id,
						type: 'message',
						text: 'Run full integration suite after refactor',
					},
				],
			},
			busyTab
		);
		const idleSession = createMockSessionWithTab({
			id: 'sess-idle',
			name: 'Marketing Site',
			state: 'idle',
			cwd: '/Users/dev/repos/marketing-site',
			projectRoot: '/Users/dev/repos/marketing-site',
		});

		act(() => {
			useSessionStore.setState({
				sessions: [idleSession, busySession],
				activeSessionId: idleSession.id,
			});
			useThoughtStreamStore.getState().appendToolActivity('sess-busy', busyTab.id, {
				toolName: 'edit_file',
				label: { verb: 'Editing', target: 'src/auth/tokenRotation.ts' },
				status: 'running',
				timestamp: FIXED_NOW_MS - 2_000,
			});
		});

		const onParkForTabJump = vi.fn();

		render(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[]}
				onParkForTabJump={onParkForTabJump}
			/>
		);

		// Active-only filter hides idle session
		const cards = screen.getAllByTestId(/^crew-live-session-card-/);
		expect(cards[0].getAttribute('data-testid')).toBe('crew-live-session-card-sess-busy');

		fireEvent.click(screen.getByTestId('crew-live-sessions-filter-active'));
		expect(screen.queryByTestId('crew-live-session-card-sess-idle')).toBeNull();
		expect(screen.getByTestId('crew-live-session-card-sess-busy')).toBeTruthy();

		// Drill into busy session & jump to session
		fireEvent.click(screen.getByTestId('crew-live-session-card-sess-busy'));
		expect(useCrewStore.getState().selectedLiveSessionId).toBe('sess-busy');
		expect(screen.getByTestId('crew-live-session-detail').textContent).toContain(
			'Refactor OAuth token rotation and add replay tests'
		);

		fireEvent.click(screen.getByTestId('crew-live-session-jump-btn'));
		expect(useSessionStore.getState().activeSessionId).toBe('sess-busy');
		expect(onParkForTabJump).toHaveBeenCalledTimes(1);
	});

	it('scopes Workflow/Board Stream strictly to the inspected session and re-keys hashes when cwd changes', async () => {
		const hashA = await computeCrewWorkspaceHash('/repos/project-a');
		const hashB = await computeCrewWorkspaceHash('/repos/project-b');
		vi.mocked(window.maestro.crew.resolveWorkspaceHash).mockImplementation(
			async ({ workspacePath }) =>
				({
					workspaceHash: workspacePath === '/repos/project-b' ? (hashB ?? '') : (hashA ?? ''),
					canonicalPath: workspacePath,
				}) as never
		);

		const sessionA = createMockSessionWithTab({
			id: 'sess-a',
			name: 'Session Alpha',
			cwd: '/repos/project-a',
			projectRoot: '/repos/project-a',
		});
		const sessionB = createMockSessionWithTab({
			id: 'sess-b',
			name: 'Session Beta',
			cwd: '/repos/project-b',
			projectRoot: '/repos/project-b',
		});
		const taskA = makeTask({
			taskId: `${hashA}:board-a`,
			workspaceHash: hashA!,
			maestroSessionId: null,
			title: 'Directory A Board',
		});
		const taskB = makeTask({
			taskId: `${hashB}:board-b`,
			workspaceHash: hashB!,
			maestroSessionId: null,
			title: 'Directory B Board',
			gateLedgerBadge: 'BULLETPROOF',
		});

		const onSelectCrewTask = vi.fn();
		useSessionStore.setState({ sessions: [sessionA, sessionB], activeSessionId: 'sess-b' });
		useCrewStore.setState({ selectedLiveSessionId: 'sess-b' });

		// 1. Drilled into session B while parent still has unrelated taskA active -> must not render taskA slot
		const { rerender } = render(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[
					{ ...taskA, maestroSessionId: 'sess-a' },
					{ ...taskB, maestroSessionId: 'sess-b' },
				]}
				activeTask={{ ...taskA, maestroSessionId: 'sess-a' }}
				activeGraph={null}
				activeSubTab="workflow"
				faultCount={3}
				boardStepCount={9}
				workflowTabSlot={<div data-testid="slot-workflow">TASK_A_WORKFLOW</div>}
				onSelectCrewTask={onSelectCrewTask}
			/>
		);

		expect(onSelectCrewTask).toHaveBeenCalledWith(taskB.taskId);
		expect(screen.queryByTestId('slot-workflow')).toBeNull();
		expect(screen.getByTestId('crew-live-session-syncing-workflow')).toBeTruthy();

		// 2. Return to overview and verify cwd mutation switches matched board from hashA -> hashB
		onSelectCrewTask.mockClear();
		act(() => {
			useCrewStore.setState({ selectedLiveSessionId: null });
			useSessionStore.setState({ sessions: [sessionA], activeSessionId: 'sess-a' });
		});
		rerender(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[taskA, taskB]}
				onSelectCrewTask={onSelectCrewTask}
			/>
		);

		await waitFor(
			() => {
				fireEvent.click(screen.getByTestId('crew-live-session-card-sess-a'));
				expect(onSelectCrewTask).toHaveBeenCalledWith(taskA.taskId);
			},
			{ interval: 5 }
		);

		onSelectCrewTask.mockClear();
		act(() => {
			useCrewStore.setState({ selectedLiveSessionId: null });
			useSessionStore.setState({
				sessions: [
					createMockSessionWithTab({
						id: 'sess-a',
						name: 'Session Alpha',
						cwd: '/repos/project-b',
						projectRoot: '/repos/project-b',
					}),
				],
			});
		});
		rerender(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[taskA, taskB]}
				onSelectCrewTask={onSelectCrewTask}
			/>
		);

		await waitFor(
			() => {
				fireEvent.click(screen.getByTestId('crew-live-session-card-sess-a'));
				expect(onSelectCrewTask).toHaveBeenCalledWith(taskB.taskId);
			},
			{ interval: 5 }
		);
	});

	it.each([
		['codex', { inputCacheWriteTokens: 300 }, '1.1K tok'],
		['claude-code', {}, '750 tok'],
	])('counts usage from %s as that provider reported it', (_provider, writes, expected) => {
		const usageStats = {
			inputTokens: 700,
			outputTokens: 50,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 300,
			...writes,
			totalCostUsd: 0,
			contextWindow: 0,
		};
		const tab = makeTab({ id: 'tab-usage', state: 'busy', usageStats });
		const session = createMockSessionWithTab(
			{
				id: 'sess-usage',
				state: 'busy',
				usageStats,
				aiTabs: [tab],
				activeTabId: tab.id,
			},
			tab
		);
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		useCrewStore.setState({ selectedLiveSessionId: session.id });

		const live = render(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[]}
			/>
		);
		expect(live.container.textContent).toContain(expected);
		live.unmount();

		const roster = render(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={FIXED_NOW_MS}
				session={session}
				thoughtBuffers={{}}
				roster={buildSampleCrewRoster()}
				activeTask={null}
				graph={null}
				banterEnabled={false}
				activePokeBubble={null}
			/>
		);
		fireEvent.click(screen.getByTestId('crew-roster-member-tab:tab-usage'));
		expect(roster.container.textContent).toContain(expected);
	});

	it('counts codex usage on a tab whose agent now runs another provider', () => {
		const usageStats = {
			inputTokens: 700,
			outputTokens: 50,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 300,
			inputCacheWriteTokens: 300,
			totalCostUsd: 0,
			contextWindow: 0,
		};
		const plain = makeTab({ id: 'tab-plain', state: 'busy', usageStats });
		const persona = makeTab({
			id: 'tab-persona',
			state: 'busy',
			usageStats,
			logs: [
				{
					id: 'draft',
					timestamp: FIXED_NOW_MS,
					source: 'user',
					text: '[CREW-DRAFT personas=neckbeard] Fix the build',
				},
			],
		});
		const session = createMockSessionWithTab(
			{
				id: 'sess-mixed',
				toolType: 'claude-code',
				state: 'busy',
				aiTabs: [plain, persona],
				activeTabId: plain.id,
			},
			plain
		);

		const members = buildSessionRosterMembers({
			session,
			allSessions: [session],
			thoughtBuffers: {},
			roster: buildSampleCrewRoster(),
			activeTask: null,
			graph: null,
		});
		expect(members.map((m) => [m.tabId, m.personaId, m.tokensTotal])).toEqual(
			expect.arrayContaining([
				['tab-plain', null, 1050],
				['tab-persona', 'neckbeard', 1050],
			])
		);

		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		useCrewStore.setState({ selectedLiveSessionId: session.id });
		const live = render(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[]}
			/>
		);
		fireEvent.click(screen.getByRole('tab', { name: /Agents & Tabs/ }));
		expect(live.container.textContent).toContain('1.1K tok');
		expect(live.container.textContent).not.toContain('750 tok');
	});

	it('supports workload metric switching, persona soloing, expandable drawers, XSS stripping, and cross-session roster isolation', async () => {
		const roster = buildSampleCrewRoster();
		const task = buildSampleCrewTask();
		const graph = buildSampleCrewGraph(null);

		// 1. Workload bar metric switching + segment soloing toggle
		const { unmount } = render(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={true}
				paused={false}
				nowMs={FIXED_NOW_MS}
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
		fireEvent.click(screen.getByTestId('crew-workload-metric-tokens-vv'));
		expect(within(bar).getByTestId('crew-workload-total-label').textContent).toContain('tok');
		fireEvent.click(screen.getByTestId('crew-workload-metric-actions'));

		fireEvent.click(screen.getByTestId('crew-workload-segment-edgelord'));
		expect(screen.getByTestId('crew-roster-inspector-name').textContent).toBe('EdgeLord');
		expect(
			screen
				.getByTestId('crew-transactions-feed-list')
				.querySelectorAll('li[data-testid^="crew-tx-row-"]').length
		).toBe(5);

		fireEvent.click(screen.getByTestId('crew-workload-segment-edgelord'));
		expect(screen.getByTestId('crew-tx-all-crew-badge')).toBeTruthy();
		unmount();

		// 2. Live session roster: strips <script> & <b>, expands full command/stdout, syncs stage selection, preserves global workspaceHash
		useCrewStore.setState({ workspaceHash: 'hq-active-session-a-hash' });
		const longCommand =
			'npx vitest run src/__tests__/auth/pkce-and-webauthn-adversarial-security-suite.test.ts';
		const tab = makeTab({
			id: 'tab-live',
			name: 'Crew Runner',
			state: 'busy',
			logs: [
				{
					id: 'u-1',
					timestamp: FIXED_NOW_MS,
					source: 'user',
					text: 'Harden PKCE flow <script>alert(1)</script>',
				},
				{
					id: 'tool-skill',
					timestamp: FIXED_NOW_MS + 1_000,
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
					timestamp: FIXED_NOW_MS + 2_000,
					source: 'tool',
					text: 'Bash',
					metadata: {
						toolState: {
							status: 'completed',
							input: { command: longCommand, description: 'Run suite <b>bold</b>' },
							output: '22 passed (22)',
						},
					},
				},
			],
		});
		const liveSession = createMockSessionWithTab(
			{ id: 'sess-live', cwd: '/repos/drilled-b', projectRoot: '/repos/drilled-b', aiTabs: [tab] },
			tab
		);

		render(
			<CrewSessionRosterTab
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				nowMs={FIXED_NOW_MS + 5_000}
				session={liveSession}
				thoughtBuffers={{}}
				roster={roster}
				activeTask={null}
				graph={null}
				banterEnabled={false}
				activePokeBubble={null}
				renderChoreographyStage={(ctx) => (
					<div>
						<span data-testid="mock-stage-selected-participant">
							{ctx.selectedParticipantId ?? 'all'}
						</span>
						<button
							type="button"
							data-testid="mock-stage-select-beat"
							onClick={() => ctx.model.beats[0] && ctx.onSelectBeat(ctx.model.beats[0].id)}
						>
							Select first beat
						</button>
					</div>
				)}
			/>
		);

		expect(document.body.innerHTML).not.toContain('<script>');
		fireEvent.click(screen.getByTestId('crew-tx-row-toggle-tool-sess-live-tab-live-tool-bash'));
		const drawer = screen.getByTestId('crew-tx-drawer-tool-sess-live-tab-live-tool-bash');
		expect(drawer.textContent).toContain(longCommand);
		expect(drawer.textContent).not.toContain('<b>');

		fireEvent.click(screen.getByTestId('crew-roster-member-neckbeard'));
		expect(screen.getByTestId('mock-stage-selected-participant').textContent).toBe('neckbeard');
		fireEvent.click(screen.getByTestId('crew-roster-all-crew-btn'));
		expect(screen.getByTestId('mock-stage-selected-participant').textContent).toBe('all');

		fireEvent.click(screen.getByTestId('mock-stage-select-beat'));
		expect(screen.getByTestId('crew-tx-drawer-tool-sess-live-tab-live-tool-skill')).toBeTruthy();
		expect(useCrewStore.getState().workspaceHash).toBe('hq-active-session-a-hash');

		// 3. Session A taskGraph metadata must not bleed onto Session B roster member
		const taskForSessionA = {
			...task,
			taskId: 'task-sess-a',
			maestroSessionId: 'sess-a',
			maestroTabId: 'tab-a',
		};
		const graphForSessionA = {
			...graph,
			taskId: 'task-sess-a',
			nodes: [
				{
					...graph.nodes[0],
					id: 'node-nb-a',
					personaId: 'neckbeard',
					displayName: 'NeckBeard',
					costUsd: 9.99,
					ownedPaths: ['src/session-a-only.ts'],
				},
			],
		};
		const members = buildSessionRosterMembers({
			session: null,
			allSessions: [liveSession],
			thoughtBuffers: {},
			roster,
			activeTask: taskForSessionA,
			graph: graphForSessionA,
		});
		const sessionBMember = members.find(
			(m) => m.sessionId === 'sess-live' && m.personaId === 'neckbeard'
		);
		expect(sessionBMember?.costUsd).toBeNull();
		expect(sessionBMember?.ownedPaths).toEqual([]);
	});

	it('bounds ownership collision diagnostics to <=3 pairs and rejects stale graph taskIds (CodeRabbit I9)', () => {
		const task = makeTask();
		// Build 70 owners each claiming overlapping ancestor/descendant paths to verify bounded prefix index
		const manyNodes = Array.from({ length: 70 }, (_, i) => ({
			id: `worker-${i}`,
			personaId: 'neckbeard',
			displayName: `Worker ${i}`,
			role: 'writer' as const,
			waveNumber: 1,
			status: 'blocked' as const,
			completionPct: 20,
			ownedPaths: [
				'src/auth',
				`src/auth/file-${i}.ts`,
				...Array.from({ length: 70 }, (__, j) => `src/shared/p-${j}.ts`),
			],
			checksHandles: [],
			reviewRounds: 1,
			maxReviewRounds: 3,
			tokensTotal: 0,
			costUsd: null,
			vvProduced: 0,
			postNumbers: [i + 1],
		}));
		const boundedGraph = makeFaultGraph({ nodes: manyNodes });
		const faults = diagnoseTaskFaults(task, boundedGraph);
		const disjoint = faults.find((f) => f.id === 'gate-disjoint');
		expect(disjoint).toBeDefined();
		// Bounded to at most MAX_OWNERSHIP_COLLISIONS (3) semicolon-separated pairs
		expect(disjoint!.cause.split(';').length).toBeLessThanOrEqual(3);
		expect(buildFaultFixPrompt(task, faults)).toContain('.crew/flashmob/auth-hardening/board.md');

		// Stale graph with mismatched taskId must be ignored completely
		const cleanTask = makeTask({
			taskId: 'ws-2:billing-cleanup',
			status: 'running',
			progressPct: 75,
			gateLedgerBadge: 'BULLETPROOF',
			boardAuditGates: { disjointOwnership: 'pass', verified1to4: 'pass', idempotentBoard: 'pass' },
		});
		expect(diagnoseTaskFaults(cleanTask, makeFaultGraph())).toEqual([]);

		const onSelectNode = vi.fn();
		const onStageFixPrompt = vi.fn();
		const onCopyFixPrompt = vi.fn();
		render(
			<CrewProgressBar
				theme={mockTheme}
				colorBlindMode={false}
				task={task}
				graph={makeFaultGraph()}
				onSelectNode={onSelectNode}
				onStageFixPrompt={onStageFixPrompt}
				onCopyFixPrompt={onCopyFixPrompt}
				canStageFixInAgent={true}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-gate-ledger-badge'));
		expect(screen.getByTestId('crew-fault-drawer').textContent).toContain('src/auth/routes.ts');
		fireEvent.click(screen.getAllByTestId('crew-fault-focus-neckbeard')[0]);
		expect(onSelectNode).toHaveBeenCalledWith('neckbeard');
		fireEvent.click(screen.getByTestId('crew-fault-stage-fix-btn'));
		expect(onStageFixPrompt).toHaveBeenCalledWith(expect.stringContaining('auth-hardening'));
		fireEvent.click(screen.getByTestId('crew-fault-copy-fix-btn'));
		expect(onCopyFixPrompt).toHaveBeenCalledWith(expect.stringContaining('Disjoint Ownership'));
	});

	it('shows turn-cap alerts read from the FlashMob board, and nothing when there are none', () => {
		const { rerender } = render(
			<CrewProgressBar
				theme={mockTheme}
				colorBlindMode={false}
				task={makeTask({
					turnCapAlerts: [
						{
							handle: 'worker-a',
							postNumber: 3,
							turns: 30,
							limit: 30,
							message: 'TURN_CAP_HIT | handle=worker-a | turns=30 | limit=30',
						},
						{ handle: 'worker-b', postNumber: 4, message: 'Worker reached max turns' },
					],
				})}
				graph={null}
			/>
		);
		const strip = screen.getByTestId('crew-turn-cap-alerts');
		expect(strip.textContent).toContain('Turn cap reached (2)');
		expect(strip.textContent).toContain('@worker-a ran out of turns (30/30 turns, board post #3)');
		expect(strip.textContent).toContain('@worker-b ran out of turns (board post #4)');

		rerender(
			<CrewProgressBar theme={mockTheme} colorBlindMode={false} task={makeTask()} graph={null} />
		);
		expect(screen.queryByTestId('crew-turn-cap-alerts')).toBeNull();
	});

	it('confirms before overwriting an unsent agent draft in Ask Agent to Fix (CodeRabbit I12)', () => {
		const existingDraft = 'Keep my carefully typed migration notes';
		const draftTab = makeTab({
			id: 'tab-1',
			name: 'Auth Tab',
			state: 'idle',
			inputValue: existingDraft,
		});
		const liveSession = createMockSessionWithTab(
			{ id: 'sess-1', name: 'Auth Agent', aiTabs: [draftTab], activeTabId: 'tab-1' },
			draftTab
		);
		const faultTask = makeTask({ maestroSessionId: 'sess-1', maestroTabId: 'tab-1' });
		const faultGraph = makeFaultGraph();

		useSessionStore.setState({ sessions: [liveSession], activeSessionId: 'sess-1' });
		useCrewStore.setState({
			roster: buildSampleCrewRoster(),
			tasks: [faultTask],
			selectedTaskId: faultTask.taskId,
			graph: faultGraph,
			sampleRunActive: false,
		});

		renderWithLayerStack(
			<CrewStageView
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				onOpenDossier={vi.fn()}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-stage-tab-workflow'));
		fireEvent.click(screen.getByTestId('crew-gate-ledger-badge'));
		fireEvent.click(screen.getByTestId('crew-fault-stage-fix-btn'));

		// Must show confirmation banner and leave the existing unsent draft untouched
		const banner = screen.getByTestId('crew-stage-fix-overwrite-confirm');
		expect(banner.textContent).toContain('Keep my carefully typed migration notes');
		expect(useSessionStore.getState().sessions[0].aiTabs[0].inputValue).toBe(existingDraft);

		// Cancel preserves draft and dismisses banner
		fireEvent.click(screen.getByTestId('crew-stage-fix-overwrite-cancel-btn'));
		expect(screen.queryByTestId('crew-stage-fix-overwrite-confirm')).toBeNull();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].inputValue).toBe(existingDraft);

		// Re-trigger and click Replace Draft -> overwrites tab input with fix prompt
		fireEvent.click(screen.getByTestId('crew-fault-stage-fix-btn'));
		fireEvent.click(screen.getByTestId('crew-stage-fix-overwrite-replace-btn'));
		expect(screen.queryByTestId('crew-stage-fix-overwrite-confirm')).toBeNull();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].inputValue).toContain(
			'.crew/flashmob/auth-hardening/board.md'
		);
	});

	it('auto-dismisses open confirmation on task switch and refuses to overwrite a mutated or switched tab draft (CodeRabbit Major #3)', () => {
		const draftA = 'Original unreviewed draft in Tab A';
		const draftB = 'Separate untouched draft in Tab B';
		const tabA = makeTab({
			id: 'tab-a',
			name: 'Auth Tab A',
			state: 'idle',
			inputValue: draftA,
		});
		const tabB = makeTab({
			id: 'tab-b',
			name: 'Billing Tab B',
			state: 'idle',
			inputValue: draftB,
		});
		const sessionA = createMockSessionWithTab(
			{ id: 'sess-a', name: 'Auth Agent', aiTabs: [tabA, tabB], activeTabId: 'tab-a' },
			tabA
		);
		const taskA = makeTask({
			taskId: 'ws-1:auth-hardening',
			title: 'Auth Hardening Task',
			maestroSessionId: 'sess-a',
			maestroTabId: null,
		});
		const taskB = makeTask({
			taskId: 'ws-1:billing-fix',
			title: 'Billing Fix Task',
			flashmobSlug: 'billing-fix',
			maestroSessionId: 'sess-a',
			maestroTabId: 'tab-b',
		});
		const graphA = makeFaultGraph({ taskId: taskA.taskId });

		useSessionStore.setState({ sessions: [sessionA], activeSessionId: 'sess-a' });
		useCrewStore.setState({
			roster: buildSampleCrewRoster(),
			tasks: [taskA, taskB],
			selectedTaskId: taskA.taskId,
			graph: graphA,
			sampleRunActive: false,
		});

		renderWithLayerStack(
			<CrewStageView
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				onOpenDossier={vi.fn()}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-stage-tab-workflow'));
		fireEvent.click(screen.getByTestId('crew-gate-ledger-badge'));
		fireEvent.click(screen.getByTestId('crew-fault-stage-fix-btn'));

		// Confirmation opens bound to { taskA, sess-a, tab-a, draftA }
		expect(screen.getByTestId('crew-stage-fix-overwrite-confirm').textContent).toContain(draftA);

		// 1. Switching active Crew task auto-dismisses the confirmation without overwriting either tab
		act(() => {
			useCrewStore.setState({ selectedTaskId: taskB.taskId });
		});
		expect(screen.queryByTestId('crew-stage-fix-overwrite-confirm')).toBeNull();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].inputValue).toBe(draftA);
		expect(useSessionStore.getState().sessions[0].aiTabs[1].inputValue).toBe(draftB);

		// 2. Switch back to taskA and reopen confirmation on tab-a
		act(() => {
			useCrewStore.setState({ selectedTaskId: taskA.taskId });
		});
		fireEvent.click(screen.getByTestId('crew-fault-stage-fix-btn'));
		expect(screen.getByTestId('crew-stage-fix-overwrite-confirm').textContent).toContain(draftA);

		// Mutate the target tab's live composer draft while confirmation is open ->
		// clicking Replace Draft MUST NOT overwrite the unreviewed edit; it refreshes the confirmation instead!
		const editedDraft = 'Freshly typed migration steps not yet reviewed';
		act(() => {
			useComposerInputStore.getState().loadAiDraft('tab-a', editedDraft, 'off');
		});
		fireEvent.click(screen.getByTestId('crew-stage-fix-overwrite-replace-btn'));

		// Draft MUST remain preserved and confirmation banner refreshed with the new draft preview
		expect(useComposerInputStore.getState().aiValue).toBe(editedDraft);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].inputValue).toBe(draftA);
		expect(screen.getByTestId('crew-stage-fix-overwrite-confirm').textContent).toContain(
			editedDraft
		);

		// 3. Switch the session's active tab to tab-b while confirmation is open ->
		// confirmation auto-dismisses and tab-b's draft is never overwritten!
		act(() => {
			useSessionStore.setState((prev) => ({
				...prev,
				sessions: prev.sessions.map((s) =>
					s.id === 'sess-a' ? { ...s, activeTabId: 'tab-b' } : s
				),
			}));
		});
		expect(screen.queryByTestId('crew-stage-fix-overwrite-confirm')).toBeNull();
		expect(useSessionStore.getState().sessions[0].aiTabs[1].inputValue).toBe(draftB);

		// 4. Switch active tab back to tab-a, re-open confirmation (now showing editedDraft),
		//    and click Replace Draft with no further mutations -> cleanly replaces the draft!
		act(() => {
			useSessionStore.setState((prev) => ({
				...prev,
				sessions: prev.sessions.map((s) =>
					s.id === 'sess-a' ? { ...s, activeTabId: 'tab-a' } : s
				),
			}));
		});
		fireEvent.click(screen.getByTestId('crew-fault-stage-fix-btn'));
		expect(screen.getByTestId('crew-stage-fix-overwrite-confirm').textContent).toContain(
			editedDraft
		);
		fireEvent.click(screen.getByTestId('crew-stage-fix-overwrite-replace-btn'));
		expect(screen.queryByTestId('crew-stage-fix-overwrite-confirm')).toBeNull();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].inputValue).toContain(
			'.crew/flashmob/auth-hardening/board.md'
		);
		expect(useSessionStore.getState().sessions[0].aiTabs[1].inputValue).toBe(draftB);
	});

	it('hides pushbacks, watchdog badge, and Ask Agent to Fix in Sample Run preview (CodeRabbit O8) and hides unsanitized graph under Sanitized Share Mode', () => {
		const roster = buildSampleCrewRoster();
		const task = buildSampleCrewTask();
		const graph = buildSampleCrewGraph(null);
		const liveSession = createMockSessionWithTab({ id: 'sess-real', name: 'Real Agent' });

		useSessionStore.setState({ sessions: [liveSession], activeSessionId: 'sess-real' });
		useCrewStore.setState({
			roster,
			tasks: [task],
			selectedTaskId: task.taskId,
			graph,
			graphSanitized: false,
			sanitizedShareMode: true,
			sampleRunActive: false,
			pushbacks: [
				{
					pushbackId: 'PB-1',
					taskId: task.taskId,
					personaId: 'edgelord',
					personaName: 'EdgeLord',
					title: 'Real Blocking Pushback',
					severity: 'blocking',
					status: 'open',
					safeGateHardBlock: false,
					summary: 'Fix auth replay',
					createdAtMs: FIXED_NOW_MS,
				} as never,
			],
			meterSnapshot: {
				taskId: task.taskId,
				estimatedCostUsd: 1.5,
				budgetCapUsd: 2.0,
				budgetPct: 75,
				activeAlerts: [],
				updatedAtMs: FIXED_NOW_MS,
			} as never,
		});

		const { rerender } = renderWithLayerStack(
			<CrewStageView
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				onOpenDossier={vi.fn()}
			/>
		);

		// Unsanitized graph stays hidden under Sanitized Share Mode until verified sanitized
		fireEvent.click(screen.getByTestId('crew-stage-tab-board'));
		expect(screen.queryByTestId('crew-board-stream-row-11')).toBeNull();
		act(() => {
			useCrewStore.setState({ graphSanitized: true });
		});
		expect(screen.getByTestId('crew-board-stream-row-11')).toBeTruthy();

		// Switch to Sample Run preview (O8): pushbacks & watchdog badge MUST be hidden, and Ask Agent to Fix blocked
		act(() => {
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
			<CrewStageView
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				onOpenDossier={vi.fn()}
			/>
		);

		expect(screen.queryByTestId('crew-pushback-strip')).toBeNull();
		expect(screen.queryByTestId('crew-watchdog-badge')).toBeNull();

		fireEvent.click(screen.getByTestId('crew-stage-tab-workflow'));
		fireEvent.click(screen.getByTestId('crew-gate-ledger-badge'));
		expect(screen.queryByTestId('crew-fault-stage-fix-btn')).toBeNull();
		expect(screen.getByTestId('crew-fault-copy-fix-btn')).toBeTruthy();
	});

	it('isolates hosted Federation peer mode from local graph, pushbacks, and watchdog alerts', () => {
		const localTask = makeTask({ taskId: 'local-task', title: 'LOCAL_ONLY_TASK' });
		const localGraph = makeFaultGraph({
			taskId: 'local-task',
			sequenceSteps: [
				{
					stepIndex: 1,
					postNumber: 1,
					fromPersonaId: 'neckbeard',
					fromLabel: 'NeckBeard',
					toPersonaId: 'hipster',
					toLabel: 'Hipster',
					summary: 'LOCAL_ONLY_BOARD_STEP_SECRET',
					status: 'done',
					timestampMs: FIXED_NOW_MS,
				} as never,
			],
		});
		useCrewStore.setState({
			selectedPeerId: 'peer-mac',
			federationPeers: [
				{
					peerId: 'peer-mac',
					hostLabel: 'studio-mac',
					connectionState: 'connected',
					stale: false,
					offline: false,
					latencyMs: 12,
					syncedAtMs: FIXED_NOW_MS,
					activeTaskCount: 0,
					quarantinedEnclaveCount: 0,
				},
			],
			federationSnapshot: {
				peerId: 'peer-mac',
				hostLabel: 'studio-mac',
				syncedAtMs: FIXED_NOW_MS,
				tasks: [],
				roster: [],
				activeGraph: null,
				quarantinedEnclaveCount: 0,
			} as never,
			tasks: [localTask],
			selectedTaskId: localTask.taskId,
			graph: localGraph,
			pushbacks: [
				{
					pushbackId: 'PB-LOCAL',
					taskId: 'local-task',
					personaId: 'edgelord',
					personaName: 'EdgeLord',
					title: 'LOCAL_ONLY_PUSHBACK',
					severity: 'blocking',
					status: 'open',
					safeGateHardBlock: false,
					summary: 'Secret',
					createdAtMs: FIXED_NOW_MS,
				} as never,
			],
		});

		renderWithLayerStack(<CrewStageView theme={mockTheme} colorBlindMode={false} paused={false} />);

		expect(document.body.textContent).not.toContain('LOCAL_ONLY_TASK');
		expect(document.body.textContent).not.toContain('LOCAL_ONLY_BOARD_STEP_SECRET');
		expect(document.body.textContent).not.toContain('LOCAL_ONLY_PUSHBACK');
		expect(screen.queryByTestId('crew-pushback-strip')).toBeNull();
	});
});
