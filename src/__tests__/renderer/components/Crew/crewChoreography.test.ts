/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AITab, Session } from '../../../../renderer/types';
import type { CrewGraphModel, CrewGraphNode } from '../../../../shared/crew/types';
import {
	buildCrewChoreographyModel,
	CREW_CHOREOGRAPHY_OVERVIEW_CAP,
	isBoardHistorical,
	sliceChoreographyAtBeat,
} from '../../../../renderer/components/Crew/crewChoreography';
import { extractSessionPromptRuns } from '../../../../renderer/components/Crew/crewLiveActivity';
import {
	buildSampleCrewGraph,
	buildSampleCrewRoster,
	buildSampleCrewTask,
	CREW_TX_VISUAL_COLLAPSED_KEY,
	CREW_TX_VISUAL_LAYOUT_KEY,
	readStoredTxVisualCollapsed,
	readStoredTxVisualLayout,
	useCrewStore,
} from '../../../../renderer/stores/crewStore';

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
		name: 'Demo Repo',
		toolType: 'claude-code',
		state: 'idle',
		cwd: '/Users/dev/demo',
		fullPath: '/Users/dev/demo',
		isGitRepo: true,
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
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		shellCwd: '/Users/dev/demo',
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

describe('crewChoreography view-model & crewStore layout preference (TX-02-01)', () => {
	beforeEach(() => {
		window.localStorage.clear();
		useCrewStore.setState({
			txVisualLayout: 'score',
			txVisualCollapsed: false,
		});
	});

	it('enforces zero hardcoded hex colors, zero dangerouslySetInnerHTML, and zero em/en dashes', () => {
		for (const rel of [
			'src/renderer/components/Crew/crewChoreography.ts',
			'src/renderer/stores/crewStore.ts',
		]) {
			const source = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
			expect(/#[0-9a-fA-F]{3,8}\b/.test(source), `Hex literal in ${rel}`).toBe(false);
			expect(source.includes('dangerouslySetInnerHTML'), `Raw HTML in ${rel}`).toBe(false);
			expect(/[\u2013\u2014]/.test(source), `Em/en dash in ${rel}`).toBe(false);
		}
	});

	it('persists txVisualLayout with strict 4-layout allowlist and txVisualCollapsed via safeStorage', () => {
		expect(readStoredTxVisualLayout()).toBe('score');
		expect(readStoredTxVisualCollapsed()).toBe(false);

		useCrewStore.getState().setTxVisualLayout('diorama');
		expect(useCrewStore.getState().txVisualLayout).toBe('diorama');
		expect(window.localStorage.getItem(CREW_TX_VISUAL_LAYOUT_KEY)).toBe('diorama');
		expect(readStoredTxVisualLayout()).toBe('diorama');

		useCrewStore.getState().setTxVisualLayout('pneumatic');
		expect(readStoredTxVisualLayout()).toBe('pneumatic');

		useCrewStore.getState().setTxVisualLayout('atelier');
		expect(readStoredTxVisualLayout()).toBe('atelier');

		// Corrupted / unknown localStorage value falls back safely to 'score'
		window.localStorage.setItem(CREW_TX_VISUAL_LAYOUT_KEY, 'neon-slop-invalid');
		expect(readStoredTxVisualLayout()).toBe('score');

		useCrewStore.getState().setTxVisualCollapsed(true);
		expect(useCrewStore.getState().txVisualCollapsed).toBe(true);
		expect(window.localStorage.getItem(CREW_TX_VISUAL_COLLAPSED_KEY)).toBe('true');
		expect(readStoredTxVisualCollapsed()).toBe(true);
	});

	it('(a) degrades cleanly to N=0 empty mode even when standby roster profiles exist', () => {
		const roster = buildSampleCrewRoster();
		const model = buildCrewChoreographyModel({
			session: null,
			allSessions: [],
			thoughtBuffers: {},
			roster,
			activeTask: null,
			graph: null,
		});

		expect(model.mode).toBe('empty');
		expect(model.participants).toEqual([]);
		expect(model.slices).toEqual([]);
		expect(model.beats).toEqual([]);
		expect(model.workloadShares).toEqual([]);
		expect(model.overflowCount).toBe(0);
		expect(model.hasTokenOrVvMetrics).toBe(false);
	});

	it('(b) synthesizes N=1 solo session cleanly without board.md and without fabricating metrics', () => {
		const t0 = 1_750_000_000_000;
		const tab = makeTab({
			id: 'tab-solo',
			name: 'Solo Builder',
			state: 'busy',
			turnProvider: 'claude-code',
			logs: [
				{
					id: 'u-1',
					timestamp: t0,
					source: 'user',
					text: 'Fix retry jitter in webhook worker',
				},
				{
					id: 'tool-1',
					timestamp: t0 + 1_000,
					source: 'tool',
					text: 'Read',
					metadata: {
						toolState: {
							status: 'completed',
							input: { file_path: 'src/worker/retry.ts' },
						},
					},
				},
				{
					id: 'tool-2',
					timestamp: t0 + 2_500,
					source: 'tool',
					text: 'Edit',
					metadata: {
						toolState: {
							status: 'running',
							input: { file_path: 'src/worker/retry.ts' },
						},
					},
				},
			],
		});
		const session = makeSession({
			id: 'sess-solo',
			name: 'Payments Worker',
			state: 'busy',
			aiTabs: [tab],
			activeTabId: tab.id,
		});

		const model = buildCrewChoreographyModel({
			session,
			thoughtBuffers: {},
			roster: buildSampleCrewRoster(),
			activeTask: null,
			graph: null,
		});

		expect(model.mode).toBe('solo');
		expect(model.missionTitle).toContain('Fix retry jitter in webhook worker');
		expect(model.participants).toHaveLength(1);
		expect(model.participants[0].id).toBe('tab:tab-solo');
		expect(model.participants[0].actionCount).toBe(2);
		expect(model.slices).toHaveLength(1);
		expect(model.slices[0].id).toBe('S1');
		expect(model.slices[0].status).toBe('in_flight');
		expect(model.beats).toHaveLength(2);
		expect(model.beats[0].toolInvocation?.id).toBe('tool-1');
		expect(model.beats[1].toolInvocation?.id).toBe('tool-2');
		expect(model.beats[1].status).toBe('running');
		expect(model.workloadShares).toHaveLength(1);
		expect(model.workloadShares[0].actionPct).toBe(100);
		// No fabricated tokens or VV when tab usageStats is absent
		expect(model.hasTokenOrVvMetrics).toBe(false);
		expect(model.totalTokens).toBe(0);
		expect(model.totalVvProduced).toBe(0);
	});

	it('(c) builds rich multi-act FlashMob from Sample Run with pushback, revision, verification, and honest workload shares', () => {
		const roster = buildSampleCrewRoster();
		const activeTask = buildSampleCrewTask();
		const graph = buildSampleCrewGraph(null);

		const model = buildCrewChoreographyModel({
			session: null,
			allSessions: [],
			thoughtBuffers: {},
			roster,
			activeTask,
			graph,
		});

		expect(model.mode).toBe('flashmob');
		expect(model.beats).toHaveLength(14);
		expect(model.totalBeatsCount).toBe(14);
		expect(model.currentAct).toBe(6);
		expect(model.currentPhase).toBe('verified');
		expect(model.pushbackCount).toBe(1);
		expect(model.totalSliceCount).toBe(3);
		expect(model.verifiedSliceCount).toBe(3);
		expect(model.slices.map((s) => s.id)).toEqual(['S1', 'S2', 'S3']);
		expect(model.slices.every((s) => s.status === 'shipped')).toBe(true);

		// Verify all 6 acts are represented in order
		const phases = model.beats.map((b) => b.phase);
		expect(phases[0]).toBe('intake');
		expect(phases[1]).toBe('discuss');
		expect(phases[2]).toBe('discuss');
		expect(phases[3]).toBe('slice');
		expect(phases.slice(4, 7)).toEqual(['handoff', 'handoff', 'handoff']);
		expect(phases[10]).toBe('pushback');
		expect(phases[11]).toBe('execute');
		expect(phases[12]).toBe('review');
		expect(phases[13]).toBe('verified');

		// Pushback beat preserves sequenceStep and dual sender/receiver attribution
		const pushbackBeat = model.beats[10];
		expect(pushbackBeat.fromPersonaId).toBe('edgelord');
		expect(pushbackBeat.toPersonaId).toBe('neckbeard');
		expect(pushbackBeat.sliceId).toBe('S1');
		expect(pushbackBeat.isHandoff).toBe(true);
		expect(pushbackBeat.sequenceStep?.postNumber).toBe(11);

		// Workload shares exclude the human sponsor beat (#1), leaving 13 Crew actions
		expect(model.totalActionCount).toBe(13);
		expect(model.hasTokenOrVvMetrics).toBe(true);
		expect(model.totalTokens).toBeGreaterThan(0);
		expect(model.totalVvProduced).toBeGreaterThan(0);
		const shareByPersona = new Map(model.workloadShares.map((s) => [s.personaId, s]));
		expect(shareByPersona.get('headhoncho')?.actionCount).toBe(4);
		expect(shareByPersona.get('edgelord')?.actionCount).toBe(3);
		expect(shareByPersona.get('neckbeard')?.actionCount).toBe(2);
		expect(shareByPersona.get('hipster')?.actionCount).toBe(1);
		expect(shareByPersona.get('measureup')?.actionCount).toBe(1);
	});

	it('(d) caps foreground overview participants at 9 and surfaces overflowCount for N=12 personas', () => {
		const nodes: CrewGraphNode[] = Array.from({ length: 12 }, (_, i) => ({
			id: `worker-${i + 1}`,
			personaId: `custom-agent-${i + 1}`,
			displayName: `Agent ${String(i + 1).padStart(2, '0')}`,
			role: `Slice ${i + 1}`,
			kind: i === 0 ? 'coordinator' : 'worker',
			status: i < 3 ? 'working' : i < 7 ? 'verified' : 'queued',
			progressPct: i < 3 ? 50 : i < 7 ? 100 : 0,
			ownedPaths: [`src/mod-${i + 1}.ts`],
			checksHandles: [],
			waveNumber: i === 0 ? 1 : 2,
			layer: i === 0 ? 0 : 1,
			laneIndex: i,
			tokensTotal: 1000 * (i + 1),
			costUsd: null,
			vvProduced: 0,
			reviewRounds: 0,
			maxReviewRounds: 3,
			lastActivityAtMs: null,
			clusterId: null,
		}));

		const graph: CrewGraphModel = {
			taskId: 'large-mob',
			revision: 1,
			generatedAtMs: 1_750_000_000_000,
			overallProgressPct: 45,
			activePhaseLabel: 'Wave 2',
			atStep: null,
			totalSteps: 0,
			boardAuditGates: {
				disjointOwnership: 'pass',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			segments: [],
			nodes,
			edges: [],
			sequenceSteps: [],
			overflowClusters: [],
			truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
			boardParseWarning: null,
		};

		const model = buildCrewChoreographyModel({
			session: null,
			allSessions: [],
			thoughtBuffers: {},
			roster: [],
			activeTask: null,
			graph,
		});

		expect(model.mode).toBe('flashmob');
		expect(model.allParticipants).toHaveLength(12);
		expect(model.participants).toHaveLength(CREW_CHOREOGRAPHY_OVERVIEW_CAP);
		expect(model.overflowParticipants).toHaveLength(3);
		expect(model.overflowCount).toBe(3);
		// Active workers sort ahead of verified and queued nodes
		expect(model.participants.slice(0, 3).every((p) => p.isActive)).toBe(true);
		expect(model.overflowParticipants.every((p) => !p.isActive)).toBe(true);
	});

	it('(e) preserves deterministic board.md order when timestampMs is null without mixing epoch-ms tool timestamps', () => {
		const t0 = 1_750_000_100_000;
		const tab = makeTab({
			id: 'tab-mixed',
			state: 'busy',
			logs: [
				{
					id: 'tool-read',
					timestamp: t0,
					source: 'tool',
					text: 'Read',
					metadata: {
						toolState: {
							status: 'completed',
							input: { file_path: 'src/auth/pkce.ts' },
						},
					},
				},
				{
					id: 'tool-test',
					timestamp: t0 + 3_000,
					source: 'tool',
					text: 'Bash',
					metadata: {
						toolState: {
							status: 'completed',
							input: { command: 'npx vitest run src/auth/pkce.test.ts' },
						},
					},
				},
			],
		});
		const session = makeSession({
			id: 'sess-mixed',
			state: 'busy',
			aiTabs: [tab],
			activeTabId: tab.id,
		});

		// Deliberately pass out-of-order board steps with timestampMs: null
		const graph: CrewGraphModel = {
			taskId: 'timeless-board',
			revision: 1,
			generatedAtMs: t0,
			overallProgressPct: 50,
			activePhaseLabel: 'Build',
			atStep: null,
			totalSteps: 3,
			boardAuditGates: {
				disjointOwnership: 'pass',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			segments: [],
			nodes: [
				{
					id: 'coordinator',
					personaId: 'headhoncho',
					displayName: 'HeadHoncho',
					role: 'Coordinator',
					kind: 'coordinator',
					status: 'working',
					progressPct: 100,
					ownedPaths: [],
					checksHandles: [],
					waveNumber: 1,
					layer: 0,
					laneIndex: 0,
					tokensTotal: 0,
					costUsd: null,
					vvProduced: 0,
					reviewRounds: 0,
					maxReviewRounds: 3,
					lastActivityAtMs: null,
					clusterId: null,
				},
				{
					id: 'neckbeard',
					personaId: 'neckbeard',
					displayName: 'NeckBeard',
					role: 'S1 Auth Core',
					kind: 'worker',
					status: 'working',
					progressPct: 50,
					ownedPaths: ['src/auth/pkce.ts'],
					checksHandles: [],
					waveNumber: 2,
					layer: 1,
					laneIndex: 1,
					tokensTotal: 0,
					costUsd: null,
					vvProduced: 0,
					reviewRounds: 0,
					maxReviewRounds: 3,
					lastActivityAtMs: null,
					clusterId: null,
				},
			],
			edges: [],
			sequenceSteps: [
				{
					stepIndex: 2,
					postNumber: 3,
					fromNodeId: 'coordinator',
					toNodeId: 'neckbeard',
					kind: 'owns_slice',
					wireTag: '[HEADHONCHO-DECISION]',
					summary: 'Handed off S1 to NeckBeard',
					verdict: 'info',
					timestampMs: null,
					latencyMs: null,
				},
				{
					stepIndex: 0,
					postNumber: 1,
					fromNodeId: 'user',
					toNodeId: 'coordinator',
					kind: 'brief',
					wireTag: '[CREW-DRAFT]',
					summary: 'Dispatched Mission: PKCE auth',
					verdict: 'info',
					timestampMs: null,
					latencyMs: null,
				},
				{
					stepIndex: 1,
					postNumber: 2,
					fromNodeId: 'propellerhead',
					toNodeId: 'coordinator',
					kind: 'handoff',
					wireTag: '[PROPELLERHEAD-SPEC]',
					summary: 'Fractured DAG into S1',
					verdict: 'pass',
					timestampMs: null,
					latencyMs: null,
				},
			],
			overflowClusters: [],
			truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
			boardParseWarning: null,
		};

		const model = buildCrewChoreographyModel({
			session,
			thoughtBuffers: {},
			roster: buildSampleCrewRoster(),
			activeTask: null,
			graph,
		});

		expect(model.beats).toHaveLength(5);
		// Board steps strictly in postNumber order 1, 2, 3 with timestampMs still null (never fabricated)
		expect(model.beats.slice(0, 3).map((b) => b.postNumber)).toEqual([1, 2, 3]);
		expect(model.beats.slice(0, 3).every((b) => b.timestampMs === null)).toBe(true);
		// Live tools follow in their own chronological order with real epoch timestamps
		expect(model.beats[3].toolInvocation?.id).toBe('tool-read');
		expect(model.beats[3].fromPersonaId).toBe('neckbeard');
		expect(model.beats[3].timestampMs).toBe(t0);
		expect(model.beats[4].toolInvocation?.id).toBe('tool-test');
		expect(model.beats[4].timestampMs).toBe(t0 + 3_000);
	});

	it('(f) slices participants, slice statuses, and workload distribution accurately via sliceChoreographyAtBeat', () => {
		const fullModel = buildCrewChoreographyModel({
			session: null,
			allSessions: [],
			thoughtBuffers: {},
			roster: buildSampleCrewRoster(),
			activeTask: buildSampleCrewTask(),
			graph: buildSampleCrewGraph(null),
		});

		// Live head (null) returns original model untouched
		expect(sliceChoreographyAtBeat(fullModel, null)).toBe(fullModel);

		// Step 1: Intake (slices unborn, 0 pushbacks)
		const at1 = sliceChoreographyAtBeat(fullModel, 1);
		expect(at1.beats).toHaveLength(1);
		expect(at1.totalBeatsCount).toBe(14);
		expect(at1.replayBeatCount).toBe(1);
		expect(at1.currentAct).toBe(1);
		expect(at1.currentPhase).toBe('intake');
		expect(at1.pushbackCount).toBe(0);
		expect(at1.slices.every((s) => s.status === 'unborn')).toBe(true);

		// Step 4: Slice fracture (all 3 slices cut)
		const at4 = sliceChoreographyAtBeat(fullModel, 4);
		expect(at4.currentAct).toBe(3);
		expect(at4.currentPhase).toBe('slice');
		expect(at4.slices.every((s) => s.status === 'cut')).toBe(true);
		expect(at4.totalActionCount).toBe(3); // RainMaker, EdgeLord, PropellerHead

		// Step 11: EdgeLord pushback on S1
		const at11 = sliceChoreographyAtBeat(fullModel, 11);
		expect(at11.currentAct).toBe(5);
		expect(at11.currentPhase).toBe('pushback');
		expect(at11.pushbackCount).toBe(1);
		expect(at11.slices.find((s) => s.id === 'S1')?.status).toBe('pushback');
		expect(at11.slices.find((s) => s.id === 'S1')?.reviewRounds).toBe(1);
		expect(at11.slices.find((s) => s.id === 'S2')?.status).toBe('verified');
		expect(at11.slices.find((s) => s.id === 'S3')?.status).toBe('verified');
		expect(at11.verifiedSliceCount).toBe(2);

		// Step 12: NeckBeard patches S1 -> moves to in_review
		const at12 = sliceChoreographyAtBeat(fullModel, 12);
		expect(at12.slices.find((s) => s.id === 'S1')?.status).toBe('in_review');

		// Step 13: EdgeLord clears S1 -> verified
		const at13 = sliceChoreographyAtBeat(fullModel, 13);
		expect(at13.slices.find((s) => s.id === 'S1')?.status).toBe('verified');
		expect(at13.verifiedSliceCount).toBe(3);

		// Step 14: Final verified ship -> all slices shipped
		const at14 = sliceChoreographyAtBeat(fullModel, 14);
		expect(at14.currentAct).toBe(6);
		expect(at14.slices.every((s) => s.status === 'shipped')).toBe(true);

		// Immutability check: fullModel remains at step 14
		expect(fullModel.beats).toHaveLength(14);
		expect(fullModel.replayBeatCount).toBeNull();
	});

	it('(g) folds unbound monitor watchdog role onto PaceMaker or Coordinator and suppresses host chat tabs during FlashMob runs', () => {
		const hostTab = makeTab({
			id: 'tab-analyze',
			name: 'Analyze Crew Flashmob',
			state: 'idle',
			logs: [
				{
					id: 'user-msg-1',
					timestamp: 1_750_000_000_000,
					source: 'user',
					text: 'Analyze KMP architecture with Crew FlashMob',
				},
			],
		});
		const session = makeSession({
			id: 'sess-flashmob',
			name: 'GattDamn-Claude',
			aiTabs: [hostTab],
			activeTabId: hostTab.id,
		});

		const makeBaseGraph = (includePaceMaker: boolean): CrewGraphModel => ({
			taskId: 'flashmob-monitor-check',
			revision: 1,
			generatedAtMs: 1_750_000_000_000,
			overallProgressPct: 100,
			activePhaseLabel: 'Verified',
			atStep: null,
			totalSteps: 1,
			boardAuditGates: {
				disjointOwnership: 'pass',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
			segments: [],
			nodes: [
				{
					id: 'coordinator',
					personaId: 'rainmaker',
					displayName: 'Coordinator',
					role: 'coordinator',
					kind: 'coordinator',
					status: 'verified',
					progressPct: 100,
					ownedPaths: [],
					checksHandles: [],
					waveNumber: 0,
					layer: 0,
					laneIndex: 0,
					tokensTotal: 0,
					costUsd: null,
					vvProduced: 0,
					reviewRounds: 0,
					maxReviewRounds: 3,
					lastActivityAtMs: null,
					clusterId: null,
				},
				{
					id: 'code-architecture',
					personaId: 'neckbeard',
					displayName: 'NeckBeard (code-architecture)',
					role: 'implement',
					kind: 'worker',
					status: 'verified',
					progressPct: 100,
					ownedPaths: ['src/core.ts'],
					checksHandles: [],
					waveNumber: 1,
					layer: 1,
					laneIndex: 0,
					tokensTotal: 500,
					costUsd: null,
					vvProduced: 10,
					reviewRounds: 0,
					maxReviewRounds: 3,
					lastActivityAtMs: null,
					clusterId: null,
				},
				...(includePaceMaker
					? [
							{
								id: 'cadence-watch',
								personaId: 'pacemaker',
								displayName: 'PaceMaker (cadence-watch)',
								role: 'delivery',
								kind: 'worker' as const,
								status: 'verified' as const,
								progressPct: 100,
								ownedPaths: [],
								checksHandles: [],
								waveNumber: 1,
								layer: 1,
								laneIndex: 1,
								tokensTotal: 200,
								costUsd: null,
								vvProduced: 4,
								reviewRounds: 0,
								maxReviewRounds: 3,
								lastActivityAtMs: null,
								clusterId: null,
							},
						]
					: []),
				{
					id: 'monitor',
					personaId: null,
					displayName: 'monitor',
					role: 'monitor',
					kind: 'monitor',
					status: 'verified',
					progressPct: 100,
					ownedPaths: [],
					checksHandles: [],
					waveNumber: 1,
					layer: 3,
					laneIndex: 0,
					tokensTotal: 0,
					costUsd: null,
					vvProduced: 0,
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
					toNodeId: 'all',
					kind: 'brief',
					summary: 'Roster: @code-architecture implement @monitor monitor',
					wireTag: null,
					verdict: 'info',
					timestampMs: null,
					isPostFailureRetry: false,
				},
				{
					stepIndex: 1,
					postNumber: 26,
					fromNodeId: 'monitor',
					toNodeId: 'coordinator',
					kind: 'review_pass',
					summary: 'Monitor wave completion check on @coordinator: APPROVED / PASS.',
					wireTag: null,
					verdict: 'pass',
					timestampMs: null,
					isPostFailureRetry: false,
				},
			],
			overflowClusters: [],
			truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
			boardParseWarning: null,
		});

		// Case 1: PaceMaker NOT on team -> Monitor role folds onto Coordinator (RainMaker), zero MO, Analyze, or "all" characters
		const modelNoPaceMaker = buildCrewChoreographyModel({
			session,
			allSessions: [session],
			thoughtBuffers: {},
			roster: buildSampleCrewRoster(),
			activeTask: null,
			graph: makeBaseGraph(false),
		});
		const ids1 = modelNoPaceMaker.allParticipants.map((p) => p.id);
		expect(ids1).not.toContain('node:monitor');
		expect(ids1).not.toContain('monitor');
		expect(ids1).not.toContain('all');
		expect(ids1).not.toContain('tab:tab-analyze');
		expect(modelNoPaceMaker.allParticipants.some((p) => p.mono === 'MO')).toBe(false);
		expect(
			modelNoPaceMaker.allParticipants.some((p) => p.displayName.toLowerCase() === 'all')
		).toBe(false);
		expect(
			modelNoPaceMaker.allParticipants.some((p) => p.displayName.includes('Analyze Crew Flashmob'))
		).toBe(false);
		const coord1 = modelNoPaceMaker.allParticipants.find((p) => p.id === 'rainmaker');
		expect(coord1?.subtitle).toContain('Monitor');
		// Step 1 broadcast `to=all` does NOT create a fake target participant
		expect(modelNoPaceMaker.beats[0]?.toParticipantId).toBeNull();
		expect(modelNoPaceMaker.beats[1]?.fromParticipantId).toBe('rainmaker');

		// Case 2: PaceMaker IS on team -> Monitor role folds onto PaceMaker
		const modelWithPaceMaker = buildCrewChoreographyModel({
			session,
			allSessions: [session],
			thoughtBuffers: {},
			roster: buildSampleCrewRoster(),
			activeTask: null,
			graph: makeBaseGraph(true),
		});
		expect(modelWithPaceMaker.allParticipants.map((p) => p.id)).not.toContain('node:monitor');
		expect(modelWithPaceMaker.allParticipants.map((p) => p.id)).not.toContain('all');
		const pm = modelWithPaceMaker.allParticipants.find((p) => p.id === 'pacemaker');
		expect(pm?.subtitle).toContain('Monitor');
		expect(modelWithPaceMaker.beats[1]?.fromParticipantId).toBe('pacemaker');
	});

	it('(h) rewrites second-person brief copy into third-person work beats and animates return-to-coordinator handbacks', () => {
		const graph: CrewGraphModel = {
			taskId: 'work-loop-check',
			revision: 1,
			generatedAtMs: 1_750_000_000_000,
			overallProgressPct: 80,
			activePhaseLabel: 'Active Execution',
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
					id: 'coordinator',
					personaId: 'rainmaker',
					displayName: 'Coordinator',
					role: 'coordinator',
					kind: 'coordinator',
					status: 'working',
					progressPct: 80,
					ownedPaths: [],
					checksHandles: [],
					waveNumber: 0,
					layer: 0,
					laneIndex: 0,
					tokensTotal: 0,
					costUsd: null,
					vvProduced: 0,
					reviewRounds: 0,
					maxReviewRounds: 3,
					lastActivityAtMs: null,
					clusterId: null,
				},
				{
					id: 'code-architecture',
					personaId: 'neckbeard',
					displayName: 'NeckBeard (code-architecture)',
					role: 'implement',
					kind: 'worker',
					status: 'verified',
					progressPct: 100,
					ownedPaths: ['src/crypto.js'],
					checksHandles: [],
					waveNumber: 1,
					layer: 1,
					laneIndex: 0,
					tokensTotal: 400,
					costUsd: null,
					vvProduced: 8,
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
					postNumber: 2,
					fromNodeId: 'coordinator',
					toNodeId: 'code-architecture',
					kind: 'brief',
					summary: 'You are NeckBeard (implement) in flashmob public-release-audit.',
					wireTag: null,
					verdict: 'info',
					timestampMs: null,
					isPostFailureRetry: false,
				},
				{
					stepIndex: 1,
					postNumber: 13,
					fromNodeId: 'code-architecture',
					toNodeId: 'coordinator',
					kind: 'handoff',
					summary: 'Completed architecture audit and refactoring plan.',
					wireTag: null,
					verdict: 'pass',
					timestampMs: null,
					isPostFailureRetry: false,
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
			graph,
		});

		// Zero "You are ..." text anywhere in beats
		for (const b of model.beats) {
			expect(b.detail).not.toMatch(/\bYou are\b/i);
			expect(b.quote ?? '').not.toMatch(/\bYou are\b/i);
		}
		// Beat 1: RainMaker hands work to NeckBeard
		expect(model.beats[0]?.fromParticipantId).toBe('rainmaker');
		expect(model.beats[0]?.toParticipantId).toBe('neckbeard');
		expect(model.beats[0]?.phase).toBe('handoff');
		expect(model.beats[0]?.detail).toContain('RainMaker hands work to NeckBeard');
		// Beat 2: NeckBeard is working at their desk
		expect(model.beats[1]?.fromParticipantId).toBe('neckbeard');
		expect(model.beats[1]?.phase).toBe('execute');
		expect(model.beats[1]?.detail).toContain('NeckBeard is working');
		// Beat 3: NeckBeard returns completed work back to RainMaker's desk
		expect(model.beats[2]?.fromParticipantId).toBe('neckbeard');
		expect(model.beats[2]?.toParticipantId).toBe('rainmaker');
		expect(model.beats[2]?.verb).toBe('Returned Completed Work');
		expect(model.beats[2]?.detail).toContain('NeckBeard returns completed work to RainMaker');
	});

	it('(i) seats HeadHoncho as Coordinator and keeps PropellerHead in its verifier role without leaking chat tab names like "Analyze Crew Flashmob"', () => {
		const t0 = 1_750_000_000_000;
		const tab = makeTab({
			id: 'tab-gatt',
			name: 'Analyze Crew Flashmob',
			state: 'busy',
			logs: [
				{
					id: 'u-1',
					timestamp: t0,
					source: 'user',
					text: 'Build Capture Cloud playbook and verify it with pre-mortem review',
				},
				{
					id: 'tool-write-1',
					timestamp: t0 + 1_000,
					source: 'tool',
					text: 'Write',
					metadata: {
						toolState: {
							status: 'completed',
							input: { file_path: 'CAPCLOUD-SPEC.md' },
						},
					},
				},
				{
					id: 'tool-spawn-prop',
					timestamp: t0 + 2_000,
					source: 'tool',
					text: 'Agent',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								description: 'Pre-mortem verify the playbook',
								subagent_type: 'propellerhead:propellerhead-postmortem',
								prompt:
									'You are the single read-only verifier for Crew flashmob capture-cloud-scope.',
							},
						},
					},
				},
				{
					id: 'tool-read-prop',
					timestamp: t0 + 3_000,
					source: 'tool',
					text: 'Read',
					metadata: {
						parentToolUseId: 'tool-spawn-prop',
						toolState: {
							status: 'completed',
							input: { file_path: 'CAPCLOUD-01.md' },
						},
					},
				},
				{
					id: 'tool-report-prop',
					timestamp: t0 + 4_000,
					source: 'tool',
					text: 'ReportFindings',
					metadata: {
						parentToolUseId: 'tool-spawn-prop',
						toolState: {
							status: 'completed',
							input: { findings: [{ file: 'CAPCLOUD-02.md', short_summary: 'Fixture fix' }] },
						},
					},
				},
			],
		});
		const session = makeSession({
			id: 'sess-gatt',
			name: 'GattDamn-Claude',
			state: 'busy',
			aiTabs: [tab],
			activeTabId: tab.id,
		});

		const roster = buildSampleCrewRoster();
		const promptRuns = extractSessionPromptRuns({
			session,
			allSessions: [session],
			thoughtBuffers: {},
			roster,
			graph: null,
		});
		expect(promptRuns).toHaveLength(1);
		expect(promptRuns[0].verifierPersonaIds).toContain('propellerhead');

		const model = buildCrewChoreographyModel({
			session,
			allSessions: [session],
			thoughtBuffers: {},
			roster,
			activeTask: null,
			graph: null,
			promptRun: promptRuns[0],
		});

		const headHoncho = model.allParticipants.find((p) => p.id === 'headhoncho');
		const propellerHead = model.allParticipants.find((p) => p.id === 'propellerhead');
		expect(headHoncho).toBeDefined();
		expect(headHoncho?.isCoordinator).toBe(true);
		expect(propellerHead).toBeDefined();
		expect(propellerHead?.isCoordinator).toBe(false);
		expect(propellerHead?.isVerifier).toBe(true);

		// Chat tab title "Analyze Crew Flashmob" must NEVER appear as an agent character
		expect(
			model.allParticipants.some((p) => /analyze/i.test(p.displayName) || p.id.startsWith('tab:'))
		).toBe(false);

		// Host tool routes to HeadHoncho, subagent spawn hands off HeadHoncho -> PropellerHead,
		// and ReportFindings returns PropellerHead -> HeadHoncho.
		const writeBeat = model.beats.find((b) => b.detail.includes('CAPCLOUD-SPEC.md'));
		expect(writeBeat?.fromParticipantId).toBe('headhoncho');

		const spawnBeat = model.beats.find((b) => b.phase === 'handoff');
		expect(spawnBeat?.fromParticipantId).toBe('headhoncho');
		expect(spawnBeat?.toParticipantId).toBe('propellerhead');
		expect(spawnBeat?.isHandoff).toBe(true);

		const reportBeat = model.beats.find((b) => b.verb === 'Reported findings');
		expect(reportBeat?.fromParticipantId).toBe('propellerhead');
		expect(reportBeat?.toParticipantId).toBe('headhoncho');
		expect(reportBeat?.isHandoff).toBe(true);
	});

	describe('adversarial edge cases (AUDIT-04-02)', () => {
		const makeWorkerNode = (
			id: string,
			personaId: string,
			role: string,
			overrides: Partial<CrewGraphNode> = {}
		): CrewGraphNode => ({
			id,
			personaId,
			displayName: personaId,
			role,
			kind: 'worker',
			status: 'working',
			progressPct: 50,
			ownedPaths: [],
			checksHandles: [],
			waveNumber: 2,
			layer: 1,
			laneIndex: 0,
			tokensTotal: 0,
			costUsd: null,
			vvProduced: 0,
			reviewRounds: 0,
			maxReviewRounds: 3,
			lastActivityAtMs: null,
			clusterId: null,
			...overrides,
		});

		it('breaks >= 3-node sub-slice cycles (A -> B -> C -> A) cleanly without looping or corrupting IDs', () => {
			const graph: CrewGraphModel = {
				taskId: 'cycle-3-nodes',
				revision: 1,
				generatedAtMs: 1_750_000_000_000,
				overallProgressPct: 40,
				activePhaseLabel: 'Wave 2',
				atStep: null,
				totalSteps: 3,
				boardAuditGates: {
					disjointOwnership: 'pass',
					verified1to4: 'pass',
					idempotentBoard: 'pass',
				},
				segments: [],
				nodes: [
					makeWorkerNode('worker-a', 'domaincraft-alpha', 'Alpha Core', { laneIndex: 0 }),
					makeWorkerNode('worker-b', 'domaincraft-beta', 'Beta Adapter', { laneIndex: 1 }),
					makeWorkerNode('worker-c', 'domaincraft-gamma', 'Gamma Leaf', { laneIndex: 2 }),
				],
				edges: [],
				sequenceSteps: [
					{
						stepIndex: 0,
						postNumber: 1,
						fromNodeId: 'worker-a',
						toNodeId: 'worker-b',
						kind: 'handoff',
						wireTag: null,
						summary: 'Alpha delegates to Beta',
						verdict: 'info',
						timestampMs: null,
						latencyMs: null,
					},
					{
						stepIndex: 1,
						postNumber: 2,
						fromNodeId: 'worker-b',
						toNodeId: 'worker-c',
						kind: 'handoff',
						wireTag: null,
						summary: 'Beta delegates to Gamma',
						verdict: 'info',
						timestampMs: null,
						latencyMs: null,
					},
					{
						stepIndex: 2,
						postNumber: 3,
						fromNodeId: 'worker-c',
						toNodeId: 'worker-a',
						kind: 'handoff',
						wireTag: null,
						summary: 'Gamma loops back to Alpha',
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
				roster: [],
				activeTask: null,
				graph,
			});

			const sliceIds = model.slices.map((s) => s.id);
			expect(new Set(sliceIds).size).toBe(3);
			expect(sliceIds).toEqual(['S1', 'S1.1', 'S1.1.1']);
			const byOwner = new Map(model.slices.map((s) => [s.ownerPersonaId, s]));
			expect(byOwner.get('domaincraft-alpha')?.parentSliceId).toBeNull();
			expect(byOwner.get('domaincraft-beta')?.parentSliceId).toBe('S1');
			expect(byOwner.get('domaincraft-gamma')?.parentSliceId).toBe('S1.1');

			// Verify ancestor chains are strictly acyclic
			const byId = new Map(model.slices.map((s) => [s.id, s]));
			for (const sl of model.slices) {
				const seen = new Set<string>();
				let curr: string | null | undefined = sl.id;
				while (curr) {
					expect(seen.has(curr)).toBe(false);
					seen.add(curr);
					curr = byId.get(curr)?.parentSliceId;
				}
			}
		});

		it('deduplicates colliding explicit and implicit sub-slice IDs (no duplicate S1.1)', () => {
			const graph: CrewGraphModel = {
				taskId: 'dup-subslice-ids',
				revision: 1,
				generatedAtMs: 1_750_000_000_000,
				overallProgressPct: 50,
				activePhaseLabel: 'Wave 2',
				atStep: null,
				totalSteps: 1,
				boardAuditGates: {
					disjointOwnership: 'pass',
					verified1to4: 'pass',
					idempotentBoard: 'pass',
				},
				segments: [],
				nodes: [
					makeWorkerNode('w-parent', 'neckbeard', 'S1 Root Engine', {
						ownedPaths: ['src/engine'],
						waveNumber: 2,
					}),
					makeWorkerNode('w-exp-1', 'hipster', 'S1.1 Explicit UI A', {
						ownedPaths: ['src/engine/ui-a.ts'],
						waveNumber: 3,
					}),
					makeWorkerNode('w-exp-2', 'measureup', 'S1.1 Explicit UI B (collision)', {
						ownedPaths: ['src/engine/ui-b.ts'],
						waveNumber: 3,
					}),
					makeWorkerNode('w-imp-1', 'domaincraft-custom', 'Implicit Child', {
						ownedPaths: ['src/engine/sub/extra.ts'],
						waveNumber: 3,
					}),
				],
				edges: [],
				sequenceSteps: [
					{
						stepIndex: 0,
						postNumber: 1,
						fromNodeId: 'w-parent',
						toNodeId: 'w-imp-1',
						kind: 'handoff',
						wireTag: null,
						summary: 'Sub-delegated extra engine work',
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
				graph,
			});

			const ids = model.slices.map((s) => s.id);
			expect(new Set(ids).size).toBe(4);
			expect(ids).toEqual(['S1', 'S1.1', 'S1.2', 'S1.3']);
			expect(model.slices.slice(1).every((s) => s.parentSliceId === 'S1' && s.isSubSlice)).toBe(
				true
			);
		});

		it('isolates focused promptRun participants strictly to that tab without leaking sibling tab:<other> participants', () => {
			const t0 = 1_750_000_000_000;
			const focusedTab = makeTab({
				id: 'tab-focused',
				name: 'Focused Solo Tab',
				state: 'busy',
				logs: [
					{ id: 'u-f', timestamp: t0, source: 'user', text: 'Inspect payments config' },
					{
						id: 'tool-f',
						timestamp: t0 + 1_000,
						source: 'tool',
						text: 'Read',
						metadata: {
							toolState: { status: 'completed', input: { file_path: 'src/payments.ts' } },
						},
					},
				],
			});
			const siblingTab = makeTab({
				id: 'tab-sibling-other',
				name: 'Unrelated Sibling Tab',
				state: 'busy',
				logs: [
					{ id: 'u-s', timestamp: t0, source: 'user', text: 'Run unrelated marketing build' },
					{
						id: 'tool-s',
						timestamp: t0 + 500,
						source: 'tool',
						text: 'Bash',
						metadata: {
							toolState: { status: 'running', input: { command: 'npm run build:docs' } },
						},
					},
				],
			});
			const otherSession = makeSession({
				id: 'sess-unrelated',
				name: 'Other Repo',
				state: 'busy',
				aiTabs: [
					makeTab({
						id: 'tab-remote',
						name: 'Other Session Tab',
						state: 'busy',
						logs: [{ id: 'u-r', timestamp: t0, source: 'user', text: 'Other repo work' }],
					}),
				],
				activeTabId: 'tab-remote',
			});
			const session = makeSession({
				id: 'sess-main',
				name: 'Payments App',
				state: 'busy',
				aiTabs: [focusedTab, siblingTab],
				activeTabId: focusedTab.id,
			});

			const promptRuns = extractSessionPromptRuns({
				session,
				allSessions: [session, otherSession],
				thoughtBuffers: {},
				roster: buildSampleCrewRoster(),
				graph: null,
			});
			const focusedRun = promptRuns.find((r) => r.tabId === 'tab-focused');
			expect(focusedRun).toBeDefined();

			const model = buildCrewChoreographyModel({
				session,
				allSessions: [session, otherSession],
				thoughtBuffers: {},
				roster: buildSampleCrewRoster(),
				activeTask: null,
				graph: null,
				promptRun: focusedRun!,
				nowMs: t0 + 5_000,
			});

			const participantIds = model.allParticipants.map((p) => p.id);
			expect(participantIds).toEqual(['tab:tab-focused']);
			expect(participantIds).not.toContain('tab:tab-sibling-other');
			expect(participantIds).not.toContain('tab:tab-remote');
			expect(model.mode).toBe('solo');
		});

		it('guards NaN and non-finite beatIndex in sliceChoreographyAtBeat and computes holderParticipantId on beat-N fast path', () => {
			const fullModel = buildCrewChoreographyModel({
				session: null,
				allSessions: [],
				thoughtBuffers: {},
				roster: buildSampleCrewRoster(),
				activeTask: buildSampleCrewTask(),
				graph: buildSampleCrewGraph(null),
			});

			// NaN must clamp safely rather than collapsing to 0 beats or propagating NaN
			const atNaN = sliceChoreographyAtBeat(fullModel, Number.NaN);
			expect(atNaN.beats).toHaveLength(fullModel.beats.length);
			expect(atNaN.replayBeatCount).toBe(fullModel.beats.length);
			expect(atNaN.activeBeat).not.toBeNull();
			expect(atNaN.slices.every((s) => s.holderParticipantId === 'pedestal')).toBe(true);

			// -Infinity clamps to 1; +Infinity clamps to N
			const atNegInf = sliceChoreographyAtBeat(fullModel, Number.NEGATIVE_INFINITY);
			expect(atNegInf.beats).toHaveLength(1);
			expect(atNegInf.replayBeatCount).toBe(1);

			const atPosInf = sliceChoreographyAtBeat(fullModel, Number.POSITIVE_INFINITY);
			expect(atPosInf.beats).toHaveLength(fullModel.beats.length);
			expect(atPosInf.replayBeatCount).toBe(fullModel.beats.length);
			expect(atPosInf.slices.every((s) => s.holderParticipantId === 'pedestal')).toBe(true);

			// Beat-N fast path on an in-progress graph computes active holderParticipantId accurately
			const inProgressGraph: CrewGraphModel = {
				taskId: 'in-progress-holder',
				revision: 1,
				generatedAtMs: 1_750_000_000_000,
				overallProgressPct: 40,
				activePhaseLabel: 'Wave 2',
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
						id: 'coordinator',
						personaId: 'headhoncho',
						displayName: 'HeadHoncho',
						role: 'Coordinator',
						kind: 'coordinator',
						status: 'working',
						progressPct: 100,
						ownedPaths: [],
						checksHandles: [],
						waveNumber: 1,
						layer: 0,
						laneIndex: 0,
						tokensTotal: 0,
						costUsd: null,
						vvProduced: 0,
						reviewRounds: 0,
						maxReviewRounds: 3,
						lastActivityAtMs: null,
						clusterId: null,
					},
					makeWorkerNode('neckbeard', 'neckbeard', 'S1 Auth', {
						status: 'working',
						ownedPaths: ['src/auth.ts'],
					}),
					makeWorkerNode('hipster', 'hipster', 'S2 UI', {
						status: 'queued',
						ownedPaths: ['src/ui.ts'],
					}),
				],
				edges: [],
				sequenceSteps: [
					{
						stepIndex: 0,
						postNumber: 1,
						fromNodeId: 'coordinator',
						toNodeId: 'neckbeard',
						kind: 'owns_slice',
						wireTag: '[HEADHONCHO-DECISION]',
						summary: 'Handed off S1 to NeckBeard',
						verdict: 'info',
						timestampMs: null,
						latencyMs: null,
					},
				],
				overflowClusters: [],
				truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
				boardParseWarning: null,
			};
			const inProgressModel = buildCrewChoreographyModel({
				session: null,
				allSessions: [],
				thoughtBuffers: {},
				roster: buildSampleCrewRoster(),
				activeTask: null,
				graph: inProgressGraph,
			});
			const atHead = sliceChoreographyAtBeat(inProgressModel, inProgressModel.beats.length);
			expect(atHead.replayBeatCount).toBe(inProgressModel.beats.length);
			expect(atHead.slices.find((s) => s.id === 'S1')?.holderParticipantId).toBe('neckbeard');
			expect(atHead.slices.find((s) => s.id === 'S2')?.holderParticipantId).toBe('hipster');
		});

		it('preserves failed and verifier statuses on prompt-run sub-slices and retains real nested spawner persona IDs', () => {
			const t0 = 1_750_000_000_000;
			const tab = makeTab({
				id: 'tab-nested',
				name: 'Crew Nested Spawns',
				state: 'busy',
				logs: [
					{
						id: 'u-nested',
						timestamp: t0,
						source: 'user',
						text: 'Implement auth core and delegate UI and verifier sub-slices',
					},
					{
						id: 'spawn-nb',
						timestamp: t0 + 1_000,
						source: 'tool',
						text: 'Agent',
						metadata: {
							toolState: {
								status: 'completed',
								input: {
									subagent_type: 'neckbeard',
									description: 'Build auth engine',
								},
							},
						},
					},
					{
						id: 'spawn-hip',
						timestamp: t0 + 2_000,
						source: 'tool',
						text: 'Agent',
						metadata: {
							parentToolUseId: 'spawn-nb',
							toolState: {
								status: 'completed',
								input: {
									subagent_type: 'hipster',
									description: 'Build login card UI',
								},
							},
						},
					},
					{
						id: 'tool-hip-fail',
						timestamp: t0 + 2_500,
						source: 'tool',
						text: 'Bash',
						metadata: {
							parentToolUseId: 'spawn-hip',
							toolState: {
								status: 'failed',
								input: { command: 'npx vitest run ui' },
							},
						},
					},
					{
						id: 'spawn-edge',
						timestamp: t0 + 3_000,
						source: 'tool',
						text: 'Agent',
						metadata: {
							parentToolUseId: 'spawn-nb',
							toolState: {
								status: 'running',
								input: {
									subagent_type: 'edgelord',
									description: 'Verify auth boundary',
									prompt: 'You are the read-only verifier checking auth edge cases.',
								},
							},
						},
					},
				],
			});
			const session = makeSession({
				id: 'sess-nested',
				state: 'busy',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			const roster = buildSampleCrewRoster();
			const runs = extractSessionPromptRuns({
				session,
				allSessions: [session],
				thoughtBuffers: {},
				roster,
				graph: null,
			});
			expect(runs).toHaveLength(1);

			const model = buildCrewChoreographyModel({
				session,
				allSessions: [session],
				thoughtBuffers: {},
				roster,
				activeTask: null,
				graph: null,
				promptRun: runs[0],
				nowMs: t0 + 4_000,
			});

			const hipSlice = model.slices.find((s) => s.ownerPersonaId === 'hipster');
			const edgeSlice = model.slices.find((s) => s.ownerPersonaId === 'edgelord');
			const nbSlice = model.slices.find((s) => s.ownerPersonaId === 'neckbeard');

			expect(nbSlice?.id).toBe('S1');
			expect(hipSlice?.id).toBe('S1.1');
			expect(hipSlice?.parentSliceId).toBe('S1');
			expect(hipSlice?.isSubSlice).toBe(true);
			expect(hipSlice?.status).toBe('pushback');

			expect(edgeSlice?.id).toBe('S1.2');
			expect(edgeSlice?.parentSliceId).toBe('S1');
			expect(edgeSlice?.isSubSlice).toBe(true);
			expect(edgeSlice?.status).toBe('in_review');
			expect(edgeSlice?.reviewRounds).toBe(1);
			expect(edgeSlice?.verifierPersonaId).toBe('edgelord');

			// Nested spawn dispatches must preserve NeckBeard as spawner (NEVER overwritten with HeadHoncho)
			const hipDispatch = model.beats.find(
				(b) => b.phase === 'handoff' && b.toParticipantId === 'hipster'
			);
			const edgeDispatch = model.beats.find(
				(b) => b.phase === 'handoff' && b.toParticipantId === 'edgelord'
			);
			expect(hipDispatch?.fromParticipantId).toBe('neckbeard');
			expect(hipDispatch?.fromPersonaId).toBe('neckbeard');
			expect(hipDispatch?.sliceId).toBe('S1.1');

			expect(edgeDispatch?.fromParticipantId).toBe('neckbeard');
			expect(edgeDispatch?.fromPersonaId).toBe('neckbeard');
			expect(edgeDispatch?.sliceId).toBe('S1.2');
		});

		it('evaluates isBoardHistorical accurately across null task, failed task, and cross-session tasks', () => {
			const graph = buildSampleCrewGraph(null);
			const baseTask = buildSampleCrewTask();
			const activeSession = makeSession({
				id: 'sess-current',
				cwd: '/Users/dev/current-repo',
				fullPath: '/Users/dev/current-repo',
			});

			// No board steps -> false
			expect(
				isBoardHistorical({
					graph: null,
					activeTask: null,
					session: activeSession,
				})
			).toBe(false);
			expect(
				isBoardHistorical({
					graph: { ...graph, sequenceSteps: [] },
					activeTask: null,
					session: activeSession,
				})
			).toBe(false);

			// activeTask === null with board steps -> historical (never hijacks live prompt)
			expect(
				isBoardHistorical({
					graph,
					activeTask: null,
					session: activeSession,
				})
			).toBe(true);

			// activeTask.status === 'failed' -> historical
			expect(
				isBoardHistorical({
					graph,
					activeTask: {
						...baseTask,
						taskId: graph.taskId,
						status: 'failed',
						endedAtMs: null,
						maestroSessionId: activeSession.id,
					},
					session: activeSession,
				})
			).toBe(true);

			// Cross-session running task -> historical relative to activeSession
			expect(
				isBoardHistorical({
					graph,
					activeTask: {
						...baseTask,
						taskId: graph.taskId,
						status: 'running',
						endedAtMs: null,
						maestroSessionId: 'sess-other',
					},
					session: activeSession,
				})
			).toBe(true);

			// Cross-workspace disk task (maestroSessionId: null) -> historical relative to activeSession
			expect(
				isBoardHistorical({
					graph,
					activeTask: {
						...baseTask,
						taskId: graph.taskId,
						provenance: 'flashmob_telemetry',
						workspaceLabel: 'different-repo',
						status: 'running',
						endedAtMs: null,
						maestroSessionId: null,
					},
					session: activeSession,
				})
			).toBe(true);

			// Active running task belonging to the current session -> live (not historical)
			expect(
				isBoardHistorical({
					graph,
					activeTask: {
						...baseTask,
						taskId: graph.taskId,
						status: 'running',
						endedAtMs: null,
						maestroSessionId: activeSession.id,
					},
					session: activeSession,
				})
			).toBe(false);
		});

		it('uses injected nowMs clock without calling Date.now() and preserves timestamp === 0 on intake beats', () => {
			const dateNowSpy = vi.spyOn(Date, 'now');
			try {
				const tab = makeTab({
					id: 'tab-clock',
					name: 'Deterministic Clock Tab',
					state: 'busy',
					logs: [{ id: 'u-zero', timestamp: 0, source: 'user', text: 'Epoch zero prompt' }],
				});
				const session = makeSession({
					id: 'sess-clock',
					state: 'busy',
					aiTabs: [tab],
					activeTabId: tab.id,
				});
				const runs = extractSessionPromptRuns({
					session,
					allSessions: [session],
					thoughtBuffers: {},
					roster: [],
					graph: null,
				});
				expect(runs).toHaveLength(1);
				dateNowSpy.mockClear();

				const injectedNow = 1_750_000_123_456;
				const model = buildCrewChoreographyModel({
					session,
					allSessions: [session],
					thoughtBuffers: {},
					roster: [],
					activeTask: null,
					graph: null,
					promptRun: runs[0],
					nowMs: injectedNow,
				});

				expect(dateNowSpy).not.toHaveBeenCalled();
				expect(model.beats).toHaveLength(2);
				expect(model.beats[0]?.timestampMs).toBe(0);
				expect(model.beats[1]?.timestampMs).toBe(injectedNow);
			} finally {
				dateNowSpy.mockRestore();
			}
		});
	});
});
