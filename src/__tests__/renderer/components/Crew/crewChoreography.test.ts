/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AITab, Session } from '../../../../renderer/types';
import type { CrewGraphModel, CrewGraphNode } from '../../../../shared/crew/types';
import {
	buildCrewChoreographyModel,
	CREW_CHOREOGRAPHY_OVERVIEW_CAP,
	sliceChoreographyAtBeat,
} from '../../../../renderer/components/Crew/crewChoreography';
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
});
