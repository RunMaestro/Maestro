/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import type { AITab, Session } from '../../../../renderer/types';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useTabStore } from '../../../../renderer/stores/tabStore';
import { useBatchStore } from '../../../../renderer/stores/batchStore';
import { useThoughtStreamStore } from '../../../../renderer/stores/thoughtStreamStore';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import {
	CrewLiveSessionsPanel,
	extractTabCrewBadge,
	extractTabCurrentTask,
} from '../../../../renderer/components/Crew/CrewLiveSessionsPanel';
import { CrewStageView } from '../../../../renderer/components/Crew/CrewStageView';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import type {
	CrewGraphModel,
	CrewPersonaProfile,
	CrewTaskSession,
} from '../../../../shared/crew/types';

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
		createdAt: 1_750_000_000_000,
		state: 'idle',
		...overrides,
	};
}

function makeSession(overrides: Partial<Session> = {}): Session {
	const tab = makeTab();
	return {
		id: 'sess-1',
		name: 'Maestro API',
		toolType: 'claude-code',
		state: 'idle',
		cwd: '/Users/dev/repos/maestro-api',
		fullPath: '/Users/dev/repos/maestro-api',
		projectRoot: '/Users/dev/repos/maestro-api',
		createdAt: 1_750_000_000_000,
		aiLogs: [],
		shellLogs: [],
		workLog: [],
		contextUsage: 0,
		inputMode: 'ai',
		aiPid: 0,
		terminalPid: 0,
		port: 0,
		isLive: false,
		changedFiles: [],
		isGitRepo: true,
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		executionQueue: [],
		activeTimeMs: 0,
		aiTabs: [tab],
		activeTabId: tab.id,
		closedTabHistory: [],
		filePreviewTabs: [],
		activeFileTabId: null,
		browserTabs: [],
		activeBrowserTabId: null,
		terminalTabs: [],
		activeTerminalTabId: null,
		unifiedTabOrder: [{ type: 'ai', id: tab.id }],
		unifiedClosedTabHistory: [],
		tabGroups: [],
		activeGroupId: null,
		...overrides,
	};
}

describe('CrewLiveSessionsPanel (Live Stage Active Sessions & Drill-Down)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(FIXED_NOW_MS);
		useSessionStore.setState({
			sessions: [],
			activeSessionId: '',
		});
		useBatchStore.setState({
			batchRunStates: {},
		});
		useThoughtStreamStore.setState({
			buffers: {},
		});
		useCrewStore.setState({
			selectedLiveSessionId: null,
			selectedTaskId: null,
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('has zero hardcoded hex colors, zero dangerouslySetInnerHTML, and zero em/en dashes', () => {
		for (const rel of [
			'src/renderer/components/Crew/CrewLiveSessionsPanel.tsx',
			'src/renderer/components/Crew/CrewSessionRosterTab.tsx',
			'src/renderer/components/Crew/CrewStageView.tsx',
		]) {
			const source = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
			expect(/#[0-9a-fA-F]{3,8}\b/.test(source)).toBe(false);
			expect(source.includes('dangerouslySetInnerHTML')).toBe(false);
			expect(/[\u2013\u2014]/.test(source)).toBe(false);
		}
	});

	it('extracts Crew squad badges and clean user task prompts with [CREW-DRAFT] headers stripped', () => {
		const autoTab = makeTab({
			id: 'tab-auto',
			logs: [
				{
					id: 'log-1',
					timestamp: 1_750_000_001_000,
					source: 'user',
					text: '[CREW-DRAFT preset=auto personas=auto mode=composer autonomy=strategic verify=single_verifier waves=1 weight=2.0x]\nAnalyze the request and use Crew (/crew) to dynamically select and lazily load only the minimal installed Crew persona skills needed for this work (autonomy=strategic, verify=single_verifier).\n\nAudit webhook replay protection across all routes',
				},
			],
		});
		expect(extractTabCrewBadge(autoTab)).toEqual({
			presetId: 'auto',
			personas: [],
			label: 'Crew: Auto',
		});
		expect(extractTabCurrentTask(autoTab)).toBe(
			'Audit webhook replay protection across all routes'
		);
	});

	it('lists active sessions sorted ahead of idle sessions, supports Active-only & search filters, and drills into a session to inspect active agents, tasks, tool activity, and queue', () => {
		const busyTab = makeTab({
			id: 'tab-auth',
			name: 'Auth Refactor',
			state: 'busy',
			turnProvider: 'antigravity',
			turnModel: 'gemini-3-pro',
			thinkingStartTime: FIXED_NOW_MS - 25_000,
			usageStats: {
				inputTokens: 12_000,
				outputTokens: 3_400,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				totalCostUsd: 0,
				contextWindow: 200_000,
			},
			logs: [
				{
					id: 'l-1',
					timestamp: FIXED_NOW_MS - 25_000,
					source: 'user',
					text: '[CREW-DRAFT preset=auto personas=auto mode=composer autonomy=strategic verify=single_verifier waves=1 weight=2.0x]\nAnalyze the request and use Crew (/crew) to dynamically select and lazily load only the minimal installed Crew persona skills needed for this work.\n\nRefactor OAuth token rotation and add replay tests',
				},
			],
		});
		const idleTab = makeTab({
			id: 'tab-docs',
			name: 'Docs Review',
			state: 'idle',
			logs: [
				{
					id: 'l-2',
					timestamp: FIXED_NOW_MS - 60_000,
					source: 'user',
					text: 'Update API changelog',
				},
			],
		});

		const busySession = makeSession({
			id: 'sess-busy',
			name: 'Payments Core',
			toolType: 'antigravity',
			state: 'busy',
			cwd: '/Users/dev/repos/payments-core',
			aiTabs: [idleTab, busyTab],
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
		});

		const idleSession = makeSession({
			id: 'sess-idle',
			name: 'Marketing Site',
			toolType: 'claude-code',
			state: 'idle',
			cwd: '/Users/dev/repos/marketing-site',
		});

		const extraSession1 = makeSession({ id: 'sess-3', name: 'CLI Tools', state: 'idle' });
		const extraSession2 = makeSession({ id: 'sess-4', name: 'Mobile App', state: 'idle' });

		act(() => {
			useSessionStore.setState({
				sessions: [idleSession, busySession, extraSession1, extraSession2],
				activeSessionId: idleSession.id,
			});
			useBatchStore.setState({
				batchRunStates: {
					'sess-busy': {
						isRunning: true,
						isStopping: false,
						documents: ['phase-02-auth.md'],
						lockedDocuments: [],
						currentDocumentIndex: 0,
						currentDocTasksTotal: 6,
						currentDocTasksCompleted: 2,
						totalTasksAcrossAllDocs: 6,
						completedTasksAcrossAllDocs: 2,
						loopEnabled: false,
						loopIteration: 0,
						folderPath: '/Users/dev/repos/payments-core/Auto Run Docs',
						worktreeActive: false,
						totalTasksCompleted: 2,
						sessionIds: [],
					},
				},
			});
			useThoughtStreamStore.getState().appendToolActivity('sess-busy', busyTab.id, {
				toolName: 'edit_file',
				label: { verb: 'Editing', target: 'src/auth/tokenRotation.ts' },
				status: 'running',
				timestamp: FIXED_NOW_MS - 2_000,
			});
		});

		const onParkForTabJump = vi.fn();
		const selectTabSpy = vi.spyOn(useTabStore.getState(), 'selectTab');

		render(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[]}
				onParkForTabJump={onParkForTabJump}
			/>
		);

		// Summary shows 1 running out of 4 total
		expect(screen.getByTestId('crew-live-sessions-count').textContent).toContain(
			'1 running · 4 total'
		);

		// Active session displays live tool activity from thoughtStreamStore
		expect(screen.getByTestId('crew-live-session-activity-sess-busy').textContent).toContain(
			'Editing src/auth/tokenRotation.ts'
		);

		// Active Only filter hides idle sessions
		fireEvent.click(screen.getByTestId('crew-live-sessions-filter-active'));
		expect(screen.getByTestId('crew-live-session-card-sess-busy')).toBeTruthy();
		expect(screen.queryByTestId('crew-live-session-card-sess-idle')).toBeNull();

		// Click into the busy session to drill down -> lands on Team Roster tab first!
		fireEvent.click(screen.getByTestId('crew-live-session-card-sess-busy'));
		expect(screen.getByTestId('crew-live-session-detail')).toBeTruthy();
		expect(screen.getByTestId('crew-live-autorun-card').textContent).toContain('phase-02-auth.md');
		expect(screen.getByTestId('crew-session-tab-roster').getAttribute('aria-selected')).toBe(
			'true'
		);
		expect(screen.getByTestId('crew-session-roster-grid')).toBeTruthy();
		expect(screen.getByTestId('crew-roster-member-tab:tab-auth')).toBeTruthy();

		// Clicking a team member displays their transactions/actions & metadata below the roster
		fireEvent.click(screen.getByTestId('crew-roster-member-tab:tab-auth'));
		const inspector = screen.getByTestId('crew-session-roster-inspector');
		expect(inspector.textContent).toContain('Auth Refactor');
		expect(inspector.textContent).toContain('Crew: Auto');
		expect(inspector.textContent).toContain('Refactor OAuth token rotation and add replay tests');
		expect(inspector.textContent).toContain('Editing src/auth/tokenRotation.ts');
		expect(inspector.textContent).toContain('Run full integration suite after refactor');

		// Switch to Agents & Tabs view -> shows full per-tab cards and Open Tab button
		fireEvent.click(screen.getByTestId('crew-session-tab-agents'));
		const busyTabCard = screen.getByTestId('crew-live-agent-tab-tab-auth');
		expect(busyTabCard.textContent).toContain('Auth Refactor');
		expect(busyTabCard.textContent).toContain('Crew: Auto');
		expect(busyTabCard.textContent).toContain('Refactor OAuth token rotation and add replay tests');
		expect(busyTabCard.textContent).toContain('Editing src/auth/tokenRotation.ts');
		expect(busyTabCard.textContent).toContain('Run full integration suite after refactor');

		// Open Tab jumps straight to session + tab and parks docked Crew HQ
		fireEvent.click(screen.getByTestId('crew-live-open-tab-tab-auth'));
		expect(useSessionStore.getState().activeSessionId).toBe('sess-busy');
		expect(selectTabSpy).toHaveBeenCalledWith('tab-auth');
		expect(onParkForTabJump).toHaveBeenCalledTimes(1);

		// Back button returns to All Sessions directory
		fireEvent.click(screen.getByTestId('crew-live-session-back-btn'));
		expect(screen.getByTestId('crew-live-sessions-panel')).toBeTruthy();
	});

	it('displays real session names, workspaces, prompts, and tool targets unredacted in the live Maestro UI', () => {
		const tab = makeTab({
			id: 'tab-live',
			name: 'Billing API Tab',
			state: 'busy',
			logs: [
				{
					id: 'l-live',
					timestamp: FIXED_NOW_MS - 3_000,
					source: 'user',
					text: 'Inspect /Users/alice/repos/billing/routes.ts for webhook retries',
				},
			],
		});
		const session = makeSession({
			id: 'sess-live',
			name: 'AcmeCorp Billing',
			state: 'busy',
			cwd: '/Users/alice/repos/acmecorp-billing',
			aiTabs: [tab],
			activeTabId: tab.id,
		});

		act(() => {
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			useThoughtStreamStore.getState().appendToolActivity('sess-live', tab.id, {
				toolName: 'read_file',
				label: { verb: 'Reading', target: '/Users/alice/repos/billing/routes.ts' },
				status: 'running',
				timestamp: FIXED_NOW_MS - 1_000,
			});
		});

		render(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[]}
			/>
		);

		const card = screen.getByTestId('crew-live-session-card-sess-live');
		expect(card.textContent).toContain('AcmeCorp Billing');
		expect(card.textContent).toContain('routes.ts');
		expect(card.textContent).not.toContain('REDACTED');

		fireEvent.click(card);
		const detail = screen.getByTestId('crew-live-session-detail');
		expect(detail.textContent).toContain('Billing API Tab');
		expect(detail.textContent).toContain('webhook retries');
		expect(detail.textContent).toContain('/Users/alice/repos/billing/routes.ts');
	});

	it('formats elapsed time in seconds (not ms), renders full tool commands/outputs instead of bare sub_agent_invoked, and surfaces operating Crew personas', () => {
		const started25sAgo = FIXED_NOW_MS - 25_000;
		const richTab = makeTab({
			id: 'tab-rich',
			name: 'Crew Audit',
			state: 'busy',
			turnProvider: 'antigravity',
			thinkingStartTime: started25sAgo,
			logs: [
				{
					id: 'u-1',
					timestamp: started25sAgo,
					source: 'user',
					text: '[CREW-DRAFT preset=auto personas=auto mode=composer autonomy=strategic verify=single_verifier waves=1 weight=2.0x]\nAnalyze the request and use Crew (/crew).\n\nAudit auth routes and run tests',
				},
				{
					id: 'tool-skill',
					timestamp: started25sAgo + 2_000,
					source: 'tool',
					text: 'read_file',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								Path: '/Users/dev/.gemini/config/plugins/edgelord/skills/edgelord/SKILL.md',
							},
							output: '# EdgeLord skill loaded',
						},
					},
				},
				{
					id: 'tool-cmd',
					timestamp: started25sAgo + 5_000,
					source: 'tool',
					text: 'run_command',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								CommandLine: 'npx vitest run src/__tests__/auth.test.ts',
								toolSummary: 'Run auth tests',
							},
							output: '12 passed (12)',
						},
					},
				},
				{
					id: 'tool-bare',
					timestamp: started25sAgo + 6_000,
					source: 'tool',
					text: 'sub_agent_invoked',
					metadata: {
						toolState: {
							status: 'running',
						},
					},
				},
				{
					id: 'ai-1',
					timestamp: started25sAgo + 7_000,
					source: 'ai',
					text: '[RAINMAKER-TASK] Scope locked to auth middleware.',
				},
			],
		});

		const session = makeSession({
			id: 'sess-rich',
			name: 'Auth Service',
			toolType: 'antigravity',
			state: 'busy',
			cwd: '/Users/dev/repos/auth-service',
			thinkingStartTime: started25sAgo,
			aiTabs: [richTab],
			activeTabId: richTab.id,
		});

		act(() => {
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		});

		render(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[]}
			/>
		);

		// Timer must be 0:25 (seconds), NEVER 6:56:40 (milliseconds passed as seconds)
		const statusBadge = screen.getByTestId('crew-live-session-status-sess-rich').textContent ?? '';
		expect(statusBadge).toContain('0:25');
		expect(statusBadge).not.toMatch(/6:5/);

		// Session card shows real command instead of bare sub_agent_invoked
		const activityPreview =
			screen.getByTestId('crew-live-session-activity-sess-rich').textContent ?? '';
		expect(activityPreview).toContain('npx vitest run');
		expect(activityPreview).not.toContain('sub_agent_invoked');

		// Session card surfaces operating Crew personas (EdgeLord from SKILL.md read + RainMaker from wire envelope)
		const personasStrip =
			screen.getByTestId('crew-live-session-personas-sess-rich').textContent ?? '';
		expect(personasStrip).toContain('EdgeLord');
		expect(personasStrip).toContain('RainMaker');

		// Drill down into session -> lands on Team Roster tab with EdgeLord & RainMaker active
		fireEvent.click(screen.getByTestId('crew-live-session-card-sess-rich'));
		expect(screen.getByTestId('crew-session-tab-roster').getAttribute('aria-selected')).toBe(
			'true'
		);
		expect(screen.getByTestId('crew-roster-member-edgelord')).toBeTruthy();
		expect(screen.getByTestId('crew-roster-member-rainmaker')).toBeTruthy();

		// Click EdgeLord in the roster -> inspector below shows metadata + real commands + expandable stdout
		fireEvent.click(screen.getByTestId('crew-roster-member-edgelord'));
		const inspectorTx = screen.getByTestId('crew-roster-inspector-transactions');
		expect(inspectorTx.textContent).toContain('npx vitest run src/__tests__/auth.test.ts');
		expect(inspectorTx.textContent).not.toContain('sub_agent_invoked');

		const cmdBtn = Array.from(inspectorTx.querySelectorAll('button')).find((b) =>
			b.textContent?.includes('npx vitest run')
		);
		expect(cmdBtn).toBeTruthy();
		fireEvent.click(cmdBtn!);
		expect(inspectorTx.textContent).toContain('12 passed (12)');

		// Switching to Agents & Tabs also renders the tab activity list cleanly
		fireEvent.click(screen.getByTestId('crew-session-tab-agents'));
		const activityList = screen.getByTestId('crew-live-tab-activity-tab-rich');
		expect(activityList.textContent).toContain('npx vitest run src/__tests__/auth.test.ts');
		expect(activityList.textContent).not.toContain('sub_agent_invoked');
	});

	it('wires full CrewStageView session tabs: defaults to Team Roster with member click-through, and switches cleanly to Workflow & Gates and Board Stream', () => {
		const startedAt = FIXED_NOW_MS - 20_000;
		const activeTab = makeTab({
			id: 'tab-crew-stage',
			name: 'Crew Runner',
			state: 'busy',
			turnProvider: 'antigravity',
			thinkingStartTime: startedAt,
			logs: [
				{
					id: 'u-stage',
					timestamp: startedAt,
					source: 'user',
					text: 'Harden OAuth callback routes',
				},
				{
					id: 't-stage-skill',
					timestamp: startedAt + 1_000,
					source: 'tool',
					text: 'read_file',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								Path: '/Users/dev/.gemini/config/plugins/neckbeard/skills/neckbeard/SKILL.md',
							},
							output: '# NeckBeard skill',
						},
					},
				},
			],
		});
		const liveSession = makeSession({
			id: 'sess-stage-1',
			name: 'OAuth Hardening',
			toolType: 'antigravity',
			state: 'busy',
			cwd: '/Users/dev/repos/oauth-hardening',
			thinkingStartTime: startedAt,
			aiTabs: [activeTab],
			activeTabId: activeTab.id,
		});

		const standbyProfile: CrewPersonaProfile = {
			id: 'hipster',
			handle: 'hipster',
			displayName: 'Hipster',
			nickname: null,
			alterEgos: [{ id: 'slick-sammy', name: 'Slick Sammy', pronouns: 'he/him', voiceHint: '' }],
			activeAlterEgoId: 'slick-sammy',
			squad: 'build',
			roleSummary: 'UX & Visual Polish Lead',
			rigorLevel: 'balanced',
			wireEnvelope: '[HIPSTER-UX]',
			hired: true,
			isDynamicDomainCraft: false,
			avatarDataUrl: null,
			engagementStatus: 'standby',
		};
		const activeProfile: CrewPersonaProfile = {
			id: 'neckbeard',
			handle: 'neckbeard',
			displayName: 'NeckBeard',
			nickname: null,
			alterEgos: [{ id: 'ashy-larry', name: 'Ashy Larry', pronouns: 'he/him', voiceHint: '' }],
			activeAlterEgoId: 'ashy-larry',
			squad: 'build',
			roleSummary: 'Principal Systems & Security Engineer',
			rigorLevel: 'strict',
			wireEnvelope: '[NECKBEARD-DONE]',
			hired: true,
			isDynamicDomainCraft: false,
			avatarDataUrl: null,
			engagementStatus: 'engaged',
		};

		const task: CrewTaskSession = {
			taskId: 'task-stage-tab',
			workspaceId: liveSession.id,
			workspaceLabel: 'oauth-hardening',
			flashmobSlug: 'oauth-hardening',
			title: 'OAuth Hardening FlashMob',
			status: 'running',
			source: 'board',
			maestroSessionId: liveSession.id,
			maestroTabId: activeTab.id,
			progressPct: 50,
			tokensTotal: 14_000,
			costUsd: 0.12,
			vvProduced: 2,
			startedAtMs: startedAt,
			updatedAtMs: FIXED_NOW_MS,
			endedAtMs: null,
			boardAuditGates: {
				disjointOwnership: 'fail',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			gateLedgerBadge: 'FAULT',
		};

		const graph: CrewGraphModel = {
			taskId: task.taskId,
			revision: 1,
			generatedAtMs: FIXED_NOW_MS,
			overallProgressPct: 50,
			activePhaseLabel: 'Wave 1',
			atStep: null,
			totalSteps: 1,
			nodes: [
				{
					id: 'neckbeard',
					personaId: 'neckbeard',
					displayName: 'NeckBeard',
					role: 'Implementer',
					kind: 'worker',
					status: 'working',
					progressPct: 50,
					ownedPaths: ['src/auth/oauth.ts'],
					checksHandles: [],
					waveNumber: 1,
					layer: 1,
					laneIndex: 0,
					tokensTotal: 14_000,
					costUsd: 0.12,
					vvProduced: 2,
					reviewRounds: 1,
					maxReviewRounds: 2,
					lastActivityAtMs: FIXED_NOW_MS,
					clusterId: null,
				},
			],
			edges: [],
			sequenceSteps: [
				{
					stepIndex: 0,
					postNumber: 1,
					fromNodeId: 'neckbeard',
					toNodeId: 'edgelord',
					kind: 'handoff',
					wireTag: '[NECKBEARD-DONE]',
					summary: 'Implemented PKCE verifier check',
					verdict: 'pass',
					timestampMs: startedAt + 5_000,
					latencyMs: 320,
				},
			],
			progressSegments: [],
			overflowClusters: [],
			omittedNodeCount: 0,
		};

		act(() => {
			useSessionStore.setState({ sessions: [liveSession], activeSessionId: liveSession.id });
			useCrewStore.setState({
				roster: [activeProfile, standbyProfile],
				tasks: [task],
				selectedTaskId: task.taskId,
				graph,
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

		// Top-level defaults to Sessions tab when live sessions exist
		expect(screen.getByTestId('crew-stage-tab-sessions').getAttribute('aria-selected')).toBe(
			'true'
		);

		// Click into the session -> lands on Team Roster tab first!
		fireEvent.click(screen.getByTestId('crew-live-session-card-sess-stage-1'));
		expect(screen.getByTestId('crew-session-tab-roster').getAttribute('aria-selected')).toBe(
			'true'
		);

		// Both active NeckBeard and available Hipster appear in the Team Roster
		expect(screen.getByTestId('crew-roster-member-neckbeard').textContent).toContain('Working');
		expect(screen.getByTestId('crew-roster-member-hipster').textContent).toContain('Available');

		// Defaults to All Crew combined Transactions & Actions view showing NeckBeard's handoff
		expect(screen.getByTestId('crew-tx-all-crew-badge')).toBeTruthy();
		expect(screen.getByTestId('crew-roster-inspector-transactions').textContent).toContain(
			'Implemented PKCE verifier check'
		);

		// Click NeckBeard -> solos NeckBeard metadata card and transactions
		fireEvent.click(screen.getByTestId('crew-roster-member-neckbeard'));
		expect(screen.getByTestId('crew-roster-inspector-name').textContent).toBe('NeckBeard');
		expect(screen.getByTestId('crew-roster-inspector-transactions').textContent).toContain(
			'Implemented PKCE verifier check'
		);

		// Click standby Hipster -> inspector below updates to Hipster's metadata & empty tx state
		fireEvent.click(screen.getByTestId('crew-roster-member-hipster'));
		expect(screen.getByTestId('crew-roster-inspector-name').textContent).toBe('Hipster');
		expect(screen.getByTestId('crew-roster-inspector-empty-tx')).toBeTruthy();

		// Switch to Workflow & Gates tab -> shows FAULT badge on tab + CrewProgressBar
		const workflowTab = screen.getByTestId('crew-session-tab-workflow');
		expect(workflowTab.textContent).toContain('1 fault');
		fireEvent.click(workflowTab);
		expect(screen.getByTestId('crew-workflow-tab-panel')).toBeTruthy();

		// Open Fault Drawer & click Inspect Board Stream -> jumps straight to Board Stream tab!
		fireEvent.click(screen.getByTestId('crew-gate-ledger-badge'));
		fireEvent.click(screen.getByTestId('crew-fault-inspect-board-btn'));
		expect(screen.getByTestId('crew-session-tab-board').getAttribute('aria-selected')).toBe('true');
		expect(screen.getByTestId('crew-live-board-stream').textContent).toContain(
			'Implemented PKCE verifier check'
		);
	});

	it('never falls back to local graph, pushbacks, watchdog alerts, or local dossier actions in hosted peer mode', () => {
		const localTask: CrewTaskSession = {
			taskId: 'local-ws:local-board',
			workspaceHash: 'local-ws',
			workspaceLabel: 'local-repo',
			maestroSessionId: null,
			maestroTabId: null,
			flashmobSlug: 'local-board',
			effortId: null,
			provenance: 'flashmob_telemetry',
			title: 'Local Secret Effort',
			promptPreview: 'Local work',
			status: 'running',
			progressPct: 50,
			engagedPersonaIds: ['neckbeard'],
			hiredPersonaIds: ['neckbeard'],
			tokensInput: 1000,
			tokensOutput: 500,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			costUsd: 0.05,
			vvProduced: 1,
			startedAtMs: FIXED_NOW_MS - 30_000,
			updatedAtMs: FIXED_NOW_MS,
			endedAtMs: null,
			boardAuditGates: {
				disjointOwnership: 'pass',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			gateLedgerBadge: 'BULLETPROOF',
		};
		const localGraph: CrewGraphModel = {
			taskId: localTask.taskId,
			revision: 1,
			generatedAtMs: FIXED_NOW_MS,
			overallProgressPct: 50,
			activePhaseLabel: 'Local Wave 1',
			atStep: null,
			totalSteps: 1,
			boardAuditGates: localTask.boardAuditGates,
			segments: [],
			nodes: [
				{
					id: 'local-node',
					personaId: 'neckbeard',
					displayName: 'LocalNeckBeard',
					role: 'Implementer',
					status: 'working',
					completionPct: 50,
					ownedPaths: ['src/local.ts'],
					checksHandles: [],
					waveNumber: 1,
					tokensTotal: 1500,
					costUsd: 0.05,
					vvProduced: 1,
					reviewRounds: 0,
					maxReviewRounds: 2,
					postNumbers: [1],
				},
			],
			edges: [],
			sequenceSteps: [
				{
					stepIndex: 0,
					postNumber: 1,
					fromNodeId: 'local-node',
					toNodeId: 'edgelord',
					kind: 'handoff',
					wireTag: '[LOCAL-DONE]',
					summary: 'LOCAL_ONLY_BOARD_STEP_SECRET',
					verdict: 'pass',
					timestampMs: FIXED_NOW_MS - 5_000,
					latencyMs: 120,
				},
			],
			overflowClusters: [],
			truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
			boardParseWarning: null,
		};

		const onOpenDossier = vi.fn();
		act(() => {
			useSessionStore.setState({ sessions: [], activeSessionId: '' });
			useCrewStore.setState({
				tasks: [localTask],
				selectedTaskId: localTask.taskId,
				graph: localGraph,
				selectedNodeId: 'local-node',
				selectedLiveSessionId: null,
				sampleRunActive: false,
				selectedPeerId: 'peer-remote-1',
				federationPeers: [
					{
						peerId: 'peer-remote-1',
						hostLabel: 'remote-studio',
						connectionState: 'connected',
						stale: false,
						offline: false,
						latencyMs: 18,
						syncedAtMs: FIXED_NOW_MS,
						activeTaskCount: 0,
						quarantinedEnclaveCount: 0,
					},
				],
				federationSnapshot: {
					peerId: 'peer-remote-1',
					hostLabel: 'remote-studio',
					connectionState: 'connected',
					stale: false,
					offline: false,
					readOnly: true,
					latencyMs: 18,
					syncedAtMs: FIXED_NOW_MS,
					tasks: [],
					roster: [],
					alerts: [],
					graphsByTaskId: {},
					quarantinedEnclaveCount: 0,
				},
				federationLoading: false,
				pushbacks: [
					{
						pushbackId: 'PB-LOCAL-HOST',
						taskId: localTask.taskId,
						effortId: 'e1',
						workspaceHash: 'local-ws',
						workspaceLabel: 'local-repo',
						personaId: 'edgelord',
						severity: 'critical',
						safeGateHardBlock: false,
						title: 'Local pushback must stay hidden',
						askSummary: 'Should never appear on hosted mirror.',
						recommendedCall: 'Approve',
						status: 'open',
						resolutionReason: null,
						resolutionSource: null,
						createdAtMs: FIXED_NOW_MS,
						resolvedAtMs: null,
					},
				],
				meterSnapshot: {
					meters: [
						{
							runOrSliceKey: 's-1',
							personaId: 'neckbeard',
							workspaceId: 'local-ws',
							kTurns: 4,
							elapsedActiveMs: 60_000,
							observedBillableTokens: 50_000,
							billableTokensPerMin: 50_000,
							projectedNext3TurnsBillable: 90_000,
							pricingStatus: 'unpriced_model',
							estimatedCostUsd: null,
							observedCostUsd: null,
							costBurnRateUsdPerHr: null,
							projectedNext3TurnsCostUsd: null,
							updatedAtMs: FIXED_NOW_MS,
						},
					],
					alerts: [
						{
							alertId: 'wd-local-1',
							runOrSliceKey: 's-1',
							personaId: 'neckbeard',
							workspaceId: 'local-ws',
							severity: 'critical',
							triggeredRules: ['inv_llm_07_retry_loop'],
							invLlm07Reason: 'Local watchdog alert must stay hidden',
							baselineN: 10,
							baselineP50Billable: 10_000,
							baselineEffectiveIqr: 2_000,
							iqrThresholdBillable: 16_000,
							p95ThresholdBillable: 20_000,
							observedTurnBillable: 50_000,
							attemptCount: 4,
							stallDurationMs: null,
							meter: {
								runOrSliceKey: 's-1',
								personaId: 'neckbeard',
								workspaceId: 'local-ws',
								kTurns: 4,
								elapsedActiveMs: 60_000,
								observedBillableTokens: 50_000,
								billableTokensPerMin: 50_000,
								projectedNext3TurnsBillable: 90_000,
								pricingStatus: 'unpriced_model',
								estimatedCostUsd: null,
								observedCostUsd: null,
								costBurnRateUsdPerHr: null,
								projectedNext3TurnsCostUsd: null,
								updatedAtMs: FIXED_NOW_MS,
							},
							acknowledged: false,
							emittedAtMs: FIXED_NOW_MS,
						},
					],
					updatedAtMs: FIXED_NOW_MS,
				},
			});
		});

		render(
			<LayerStackProvider>
				<CrewStageView
					theme={mockTheme}
					colorBlindMode={false}
					paused={false}
					onOpenDossier={onOpenDossier}
				/>
			</LayerStackProvider>
		);

		// Hosted peer has 0 tasks: local graph, pushback strip, watchdog badge, and node drawer MUST NOT render
		expect(screen.queryByTestId('crew-pushback-strip')).toBeNull();
		expect(screen.queryByTestId('crew-watchdog-badge')).toBeNull();
		expect(screen.queryByTestId('crew-node-detail-drawer')).toBeNull();
		expect(screen.getByTestId('crew-stage-view').textContent).not.toContain('LocalNeckBeard');

		// Switch to Board Stream tab: local board steps MUST NOT leak into hosted peer stream
		fireEvent.click(screen.getByTestId('crew-stage-tab-board'));
		expect(screen.getByTestId('crew-live-board-stream').textContent).not.toContain(
			'LOCAL_ONLY_BOARD_STEP_SECRET'
		);
	});

	it('scopes Workflow and Board Stream strictly to the inspected session and never renders an unrelated task slot', () => {
		const sessionA = makeSession({
			id: 'sess-a',
			name: 'Session Alpha',
			cwd: '/repos/alpha',
		});
		const sessionB = makeSession({
			id: 'sess-b',
			name: 'Session Beta',
			cwd: '/repos/beta',
		});
		const taskA: CrewTaskSession = {
			taskId: 'ws-a:alpha-board',
			workspaceHash: 'ws-a',
			workspaceLabel: 'alpha',
			maestroSessionId: 'sess-a',
			maestroTabId: null,
			flashmobSlug: 'alpha-board',
			effortId: null,
			provenance: 'flashmob_telemetry',
			title: 'Alpha Task',
			promptPreview: 'Alpha',
			status: 'running',
			progressPct: 30,
			engagedPersonaIds: ['neckbeard'],
			hiredPersonaIds: ['neckbeard'],
			tokensInput: 100,
			tokensOutput: 100,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			costUsd: null,
			vvProduced: 0,
			startedAtMs: FIXED_NOW_MS - 10_000,
			updatedAtMs: FIXED_NOW_MS,
			endedAtMs: null,
			boardAuditGates: {
				disjointOwnership: 'fail',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			gateLedgerBadge: 'FAULT',
		};
		const taskB: CrewTaskSession = {
			...taskA,
			taskId: 'ws-b:beta-board',
			workspaceHash: 'ws-b',
			workspaceLabel: 'beta',
			maestroSessionId: 'sess-b',
			flashmobSlug: 'beta-board',
			title: 'Beta Task',
			boardAuditGates: {
				disjointOwnership: 'pass',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			gateLedgerBadge: 'BULLETPROOF',
		};

		const onSelectCrewTask = vi.fn();
		act(() => {
			useSessionStore.setState({ sessions: [sessionA, sessionB], activeSessionId: 'sess-b' });
			useCrewStore.setState({ selectedLiveSessionId: 'sess-b', roster: [] });
		});

		// Render CrewLiveSessionsPanel drilled into session B while parent still has unrelated taskA active
		const { rerender } = render(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[taskA, taskB]}
				activeTask={taskA}
				activeGraph={null}
				activeSubTab="workflow"
				faultCount={3}
				boardStepCount={9}
				workflowTabSlot={<div data-testid="slot-workflow">TASK_A_WORKFLOW_CONTENT</div>}
				boardStreamTabSlot={<div data-testid="slot-board">TASK_A_BOARD_CONTENT</div>}
				onSelectCrewTask={onSelectCrewTask}
			/>
		);

		// Must request taskB selection and MUST NOT render taskA's slot or taskA's fault/board badges
		expect(onSelectCrewTask).toHaveBeenCalledWith('ws-b:beta-board');
		expect(screen.queryByTestId('slot-workflow')).toBeNull();
		expect(screen.getByTestId('crew-live-session-syncing-workflow')).toBeTruthy();
		expect(screen.getByTestId('crew-session-tab-workflow').textContent).not.toContain('3 faults');
		expect(screen.getByTestId('crew-session-tab-board').textContent).not.toContain('9');

		// Once parent updates activeTask to taskB, the scoped slot renders cleanly
		rerender(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[taskA, taskB]}
				activeTask={taskB}
				activeGraph={null}
				activeSubTab="workflow"
				faultCount={0}
				boardStepCount={0}
				workflowTabSlot={<div data-testid="slot-workflow">TASK_B_WORKFLOW_CONTENT</div>}
				boardStreamTabSlot={<div data-testid="slot-board">TASK_B_BOARD_CONTENT</div>}
				onSelectCrewTask={onSelectCrewTask}
			/>
		);
		expect(screen.getByTestId('slot-workflow').textContent).toBe('TASK_B_WORKFLOW_CONTENT');
	});

	it('keys live session workspace hashes by current directory path so cwd changes stop matching old directory boards', async () => {
		const { computeCrewWorkspaceHash, clearCrewWorkspaceHashCache } =
			await import('../../../../renderer/utils/crewWorkspaceHash');
		clearCrewWorkspaceHashCache();
		const hashA = await computeCrewWorkspaceHash('/repos/project-a');
		const hashB = await computeCrewWorkspaceHash('/repos/project-b');
		expect(hashA).toBeTruthy();
		expect(hashB).toBeTruthy();

		const session = makeSession({
			id: 'sess-cwd-switch',
			name: 'Mutable CWD Agent',
			cwd: '/repos/project-a',
		});
		const taskA: CrewTaskSession = {
			taskId: `${hashA}:board-a`,
			workspaceHash: hashA!,
			workspaceLabel: 'project-a',
			maestroSessionId: null,
			maestroTabId: null,
			flashmobSlug: 'board-a',
			effortId: null,
			provenance: 'flashmob_telemetry',
			title: 'Directory A Board',
			promptPreview: 'A',
			status: 'running',
			progressPct: 40,
			engagedPersonaIds: ['neckbeard'],
			hiredPersonaIds: ['neckbeard'],
			tokensInput: 100,
			tokensOutput: 100,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			costUsd: null,
			vvProduced: 0,
			startedAtMs: FIXED_NOW_MS - 10_000,
			updatedAtMs: FIXED_NOW_MS,
			endedAtMs: null,
			boardAuditGates: {
				disjointOwnership: 'pass',
				verified1to4: 'pending',
				idempotentBoard: 'pass',
			},
			gateLedgerBadge: null,
		};
		const taskB: CrewTaskSession = {
			...taskA,
			taskId: `${hashB}:board-b`,
			workspaceHash: hashB!,
			workspaceLabel: 'project-b',
			flashmobSlug: 'board-b',
			title: 'Directory B Board',
		};

		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		useCrewStore.setState({ selectedLiveSessionId: null });

		const onSelectCrewTask = vi.fn();
		const { rerender } = render(
			<CrewLiveSessionsPanel
				theme={mockTheme}
				colorBlindMode={false}
				paused={false}
				linkedTasks={[taskA, taskB]}
				onSelectCrewTask={onSelectCrewTask}
			/>
		);

		const card = screen.getByTestId(`crew-live-session-card-${session.id}`);
		fireEvent.click(card);
		expect(onSelectCrewTask).toHaveBeenCalledWith(taskA.taskId);

		// Return to overview and change the same session ID's cwd from project-a to project-b
		onSelectCrewTask.mockClear();
		act(() => {
			useCrewStore.setState({ selectedLiveSessionId: null });
			useSessionStore.setState({
				sessions: [{ ...session, cwd: '/repos/project-b', projectRoot: '/repos/project-b' }],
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

		const updatedCard = screen.getByTestId(`crew-live-session-card-${session.id}`);
		fireEvent.click(updatedCard);
		expect(onSelectCrewTask).toHaveBeenCalledWith(taskB.taskId);
		expect(onSelectCrewTask).not.toHaveBeenCalledWith(taskA.taskId);
	});
});
