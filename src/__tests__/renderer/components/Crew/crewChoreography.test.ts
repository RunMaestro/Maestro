import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AITab, Session } from '../../../../renderer/types';
import type {
	CrewGraphModel,
	CrewGraphNode,
	CrewSequenceStep,
} from '../../../../shared/crew/types';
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
} from '../../../../renderer/stores/crewDemoFixtures';
import {
	CREW_TX_VISUAL_COLLAPSED_KEY,
	CREW_TX_VISUAL_LAYOUT_KEY,
	readStoredTxVisualCollapsed,
	readStoredTxVisualLayout,
	useCrewStore,
} from '../../../../renderer/stores/crewStore';
import { createMockSession } from '../../../helpers/mockSession';
import { resetStore } from '../../../helpers/resetStores';

const T0 = 1_750_000_000_000;

const makeTab = (overrides: Partial<AITab> = {}): AITab => ({
	id: 'tab-1',
	agentSessionId: null,
	name: 'Main Agent',
	starred: false,
	logs: [],
	inputValue: '',
	stagedImages: [],
	createdAt: T0,
	state: 'idle',
	...overrides,
});

const makeSession = (overrides: Partial<Session> = {}): Session => {
	const defaultTab = makeTab();
	return createMockSession({
		id: 'sess-1',
		name: 'Demo Repo',
		cwd: '/Users/dev/demo',
		fullPath: '/Users/dev/demo',
		projectRoot: '/Users/dev/demo',
		isGitRepo: true,
		aiTabs: [defaultTab],
		activeTabId: defaultTab.id,
		...overrides,
	});
};

const makeToolLog = (
	id: string,
	timestamp: number,
	text: string,
	input: Record<string, unknown>,
	opts: { status?: string; parentToolUseId?: string } = {}
): AITab['logs'][number] => ({
	id,
	timestamp,
	source: 'tool',
	text,
	metadata: {
		...(opts.parentToolUseId ? { parentToolUseId: opts.parentToolUseId } : {}),
		toolState: { status: opts.status ?? 'completed', input },
	},
});

const makeNode = (
	id: string,
	personaId: string | null,
	role: string,
	overrides: Partial<CrewGraphNode> = {}
): CrewGraphNode => ({
	id,
	personaId,
	displayName: personaId ?? id,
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

const makeStep = (
	stepIndex: number,
	postNumber: number,
	fromNodeId: string,
	toNodeId: string,
	kind: CrewSequenceStep['kind'],
	summary: string,
	overrides: Partial<CrewSequenceStep> = {}
): CrewSequenceStep => ({
	stepIndex,
	postNumber,
	fromNodeId,
	toNodeId,
	kind,
	wireTag: null,
	summary,
	verdict: 'info',
	timestampMs: null,
	latencyMs: null,
	...overrides,
});

const makeGraph = (
	taskId: string,
	nodes: CrewGraphNode[],
	sequenceSteps: CrewSequenceStep[] = [],
	overrides: Partial<CrewGraphModel> = {}
): CrewGraphModel => ({
	taskId,
	revision: 1,
	generatedAtMs: T0,
	overallProgressPct: 50,
	activePhaseLabel: 'Wave 2',
	atStep: null,
	totalSteps: sequenceSteps.length,
	boardAuditGates: { disjointOwnership: 'pass', verified1to4: 'pass', idempotentBoard: 'pass' },
	segments: [],
	nodes,
	edges: [],
	sequenceSteps,
	overflowClusters: [],
	truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
	boardParseWarning: null,
	...overrides,
});

const buildModel = (overrides: Partial<Parameters<typeof buildCrewChoreographyModel>[0]> = {}) =>
	buildCrewChoreographyModel({
		session: null,
		allSessions: [],
		thoughtBuffers: {},
		roster: buildSampleCrewRoster(),
		activeTask: null,
		graph: null,
		...overrides,
	});

describe('crewChoreography view-model & crewStore layout preference (TX-02-01)', () => {
	it('counts the usage of each tab as its provider reported it', () => {
		const usageStats = {
			inputTokens: 700,
			outputTokens: 50,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 300,
			totalCostUsd: 0,
			contextWindow: 0,
		};
		const codexUsage = { ...usageStats, inputCacheWriteTokens: 300 };
		const session = makeSession({
			toolType: 'claude-code',
			aiTabs: [
				makeTab({ id: 'tab-claude', state: 'busy', usageStats }),
				makeTab({ id: 'tab-codex', state: 'busy', usageStats: codexUsage }),
			],
			activeTabId: 'tab-claude',
		});

		const { participants } = buildModel({ session, allSessions: [session] });

		const tokens = Object.fromEntries(participants.map((p) => [p.id, p.tokensTotal]));
		expect(tokens).toMatchObject({ 'tab:tab-claude': 750, 'tab:tab-codex': 1050 });

		const crewTab = makeTab({
			id: 'tab-crew',
			state: 'busy',
			usageStats: codexUsage,
			logs: [
				{
					id: 'draft',
					timestamp: T0,
					source: 'user',
					text: '[CREW-DRAFT personas=neckbeard] Fix the build',
				},
			],
		});
		const crew = makeSession({
			toolType: 'claude-code',
			aiTabs: [crewTab],
			activeTabId: 'tab-crew',
		});
		const persona = buildModel({ session: crew, allSessions: [crew] }).participants.find(
			(p) => p.id === 'neckbeard'
		);
		expect(persona?.tokensTotal).toBe(1050);
	});

	beforeEach(() => {
		window.localStorage.clear();
		resetStore(useCrewStore);
	});

	it('persists txVisualLayout with strict 4-layout allowlist and txVisualCollapsed via safeStorage', () => {
		expect(readStoredTxVisualLayout()).toBe('score');
		expect(readStoredTxVisualCollapsed()).toBe(false);

		for (const layout of ['diorama', 'pneumatic', 'atelier'] as const) {
			useCrewStore.getState().setTxVisualLayout(layout);
			expect(useCrewStore.getState().txVisualLayout).toBe(layout);
			expect(window.localStorage.getItem(CREW_TX_VISUAL_LAYOUT_KEY)).toBe(layout);
			expect(readStoredTxVisualLayout()).toBe(layout);
		}

		window.localStorage.setItem(CREW_TX_VISUAL_LAYOUT_KEY, 'neon-slop-invalid');
		expect(readStoredTxVisualLayout()).toBe('score');

		useCrewStore.getState().setTxVisualCollapsed(true);
		expect(useCrewStore.getState().txVisualCollapsed).toBe(true);
		expect(window.localStorage.getItem(CREW_TX_VISUAL_COLLAPSED_KEY)).toBe('true');
		expect(readStoredTxVisualCollapsed()).toBe(true);
	});

	it('(a) degrades cleanly to N=0 empty mode even when standby roster profiles exist', () => {
		expect(buildModel()).toMatchObject({
			mode: 'empty',
			participants: [],
			slices: [],
			beats: [],
			workloadShares: [],
			overflowCount: 0,
			hasTokenOrVvMetrics: false,
		});
	});

	it('(b) synthesizes N=1 solo session cleanly without board.md and without fabricating metrics', () => {
		const tab = makeTab({
			id: 'tab-solo',
			name: 'Solo Builder',
			state: 'busy',
			turnProvider: 'claude-code',
			logs: [
				{ id: 'u-1', timestamp: T0, source: 'user', text: 'Fix retry jitter in webhook worker' },
				makeToolLog('tool-1', T0 + 1_000, 'Read', { file_path: 'src/worker/retry.ts' }),
				makeToolLog(
					'tool-2',
					T0 + 2_500,
					'Edit',
					{ file_path: 'src/worker/retry.ts' },
					{ status: 'running' }
				),
			],
		});
		const session = makeSession({
			id: 'sess-solo',
			name: 'Payments Worker',
			state: 'busy',
			aiTabs: [tab],
			activeTabId: tab.id,
		});
		const model = buildModel({ session, allSessions: undefined });

		expect(model).toMatchObject({
			mode: 'solo',
			hasTokenOrVvMetrics: false,
			totalTokens: 0,
			totalVvProduced: 0,
		});
		expect(model.missionTitle).toContain('Fix retry jitter in webhook worker');
		expect(model.participants).toHaveLength(1);
		expect(model.participants[0]).toMatchObject({ id: 'tab:tab-solo', actionCount: 2 });
		expect(model.slices).toHaveLength(1);
		expect(model.slices[0]).toMatchObject({ id: 'S1', status: 'in_flight' });
		expect(model.beats).toHaveLength(2);
		expect(model.beats[0].toolInvocation?.id).toBe('tool-1');
		expect(model.beats[1].toolInvocation?.id).toBe('tool-2');
		expect(model.beats[1].status).toBe('running');
		expect(model.workloadShares).toHaveLength(1);
		expect(model.workloadShares[0].actionPct).toBe(100);
	});

	it('(c) builds rich multi-act FlashMob from Sample Run with pushback, revision, verification, and honest workload shares', () => {
		const model = buildModel({
			activeTask: buildSampleCrewTask(),
			graph: buildSampleCrewGraph(null),
		});

		expect(model).toMatchObject({
			mode: 'flashmob',
			totalBeatsCount: 14,
			currentAct: 6,
			currentPhase: 'verified',
			pushbackCount: 1,
			totalSliceCount: 3,
			verifiedSliceCount: 3,
			totalActionCount: 13,
			hasTokenOrVvMetrics: true,
		});
		expect(model.beats).toHaveLength(14);
		expect(model.slices.map((s) => s.id)).toEqual(['S1', 'S2', 'S3']);
		expect(model.slices.every((s) => s.status === 'shipped')).toBe(true);

		const phases = model.beats.map((b) => b.phase);
		expect(phases.slice(0, 7)).toEqual([
			'intake',
			'discuss',
			'discuss',
			'slice',
			'handoff',
			'handoff',
			'handoff',
		]);
		expect(phases.slice(10, 14)).toEqual(['pushback', 'execute', 'review', 'verified']);

		expect(model.beats[10]).toMatchObject({
			fromPersonaId: 'edgelord',
			toPersonaId: 'neckbeard',
			sliceId: 'S1',
			isHandoff: true,
		});
		expect(model.beats[10].sequenceStep?.postNumber).toBe(11);
		expect(model.totalTokens).toBeGreaterThan(0);
		expect(model.totalVvProduced).toBeGreaterThan(0);

		const shareByPersona = Object.fromEntries(
			model.workloadShares.map((s) => [s.personaId, s.actionCount])
		);
		expect(shareByPersona).toMatchObject({
			headhoncho: 4,
			edgelord: 3,
			neckbeard: 2,
			hipster: 1,
			measureup: 1,
		});
	});

	it('(d) caps foreground overview participants at 9 and surfaces overflowCount for N=12 personas', () => {
		const nodes = Array.from({ length: 12 }, (_, i) =>
			makeNode(`worker-${i + 1}`, `custom-agent-${i + 1}`, `Slice ${i + 1}`, {
				displayName: `Agent ${String(i + 1).padStart(2, '0')}`,
				kind: i === 0 ? 'coordinator' : 'worker',
				status: i < 3 ? 'working' : i < 7 ? 'verified' : 'queued',
				progressPct: i < 3 ? 50 : i < 7 ? 100 : 0,
				ownedPaths: [`src/mod-${i + 1}.ts`],
				waveNumber: i === 0 ? 1 : 2,
				layer: i === 0 ? 0 : 1,
				laneIndex: i,
				tokensTotal: 1000 * (i + 1),
			})
		);
		const model = buildModel({
			roster: [],
			graph: makeGraph('large-mob', nodes, [], { overallProgressPct: 45 }),
		});

		expect(model.mode).toBe('flashmob');
		expect(model.allParticipants).toHaveLength(12);
		expect(model.participants).toHaveLength(CREW_CHOREOGRAPHY_OVERVIEW_CAP);
		expect(model.overflowParticipants).toHaveLength(3);
		expect(model.overflowCount).toBe(3);
		expect(model.participants.slice(0, 3).every((p) => p.isActive)).toBe(true);
		expect(model.overflowParticipants.every((p) => !p.isActive)).toBe(true);
	});

	it('(e) preserves deterministic board.md order when timestampMs is null without mixing epoch-ms tool timestamps', () => {
		const t0 = T0 + 100_000;
		const tab = makeTab({
			id: 'tab-mixed',
			state: 'busy',
			logs: [
				makeToolLog('tool-read', t0, 'Read', { file_path: 'src/auth/pkce.ts' }),
				makeToolLog('tool-test', t0 + 3_000, 'Bash', {
					command: 'npx vitest run src/auth/pkce.test.ts',
				}),
			],
		});
		const session = makeSession({
			id: 'sess-mixed',
			state: 'busy',
			aiTabs: [tab],
			activeTabId: tab.id,
		});
		const graph = makeGraph(
			'timeless-board',
			[
				makeNode('coordinator', 'headhoncho', 'Coordinator', {
					displayName: 'HeadHoncho',
					kind: 'coordinator',
					progressPct: 100,
					waveNumber: 1,
					layer: 0,
				}),
				makeNode('neckbeard', 'neckbeard', 'S1 Auth Core', {
					displayName: 'NeckBeard',
					ownedPaths: ['src/auth/pkce.ts'],
					laneIndex: 1,
				}),
			],
			[
				makeStep(2, 3, 'coordinator', 'neckbeard', 'owns_slice', 'Handed off S1 to NeckBeard', {
					wireTag: '[HEADHONCHO-DECISION]',
				}),
				makeStep(0, 1, 'user', 'coordinator', 'brief', 'Dispatched Mission: PKCE auth', {
					wireTag: '[CREW-DRAFT]',
				}),
				makeStep(1, 2, 'propellerhead', 'coordinator', 'handoff', 'Fractured DAG into S1', {
					wireTag: '[PROPELLERHEAD-SPEC]',
					verdict: 'pass',
				}),
			],
			{ generatedAtMs: t0, activePhaseLabel: 'Build' }
		);

		const model = buildModel({ session, allSessions: undefined, graph });

		expect(model.beats).toHaveLength(5);
		expect(model.beats.slice(0, 3).map((b) => b.postNumber)).toEqual([1, 2, 3]);
		expect(model.beats.slice(0, 3).every((b) => b.timestampMs === null)).toBe(true);
		expect(model.beats[3]).toMatchObject({ fromPersonaId: 'neckbeard', timestampMs: t0 });
		expect(model.beats[3].toolInvocation?.id).toBe('tool-read');
		expect(model.beats[4].toolInvocation?.id).toBe('tool-test');
		expect(model.beats[4].timestampMs).toBe(t0 + 3_000);
	});

	it('(f) slices participants, slice statuses, and workload distribution accurately via sliceChoreographyAtBeat', () => {
		const fullModel = buildModel({
			activeTask: buildSampleCrewTask(),
			graph: buildSampleCrewGraph(null),
		});
		expect(sliceChoreographyAtBeat(fullModel, null)).toBe(fullModel);

		const at1 = sliceChoreographyAtBeat(fullModel, 1);
		expect(at1).toMatchObject({
			totalBeatsCount: 14,
			replayBeatCount: 1,
			currentAct: 1,
			currentPhase: 'intake',
			pushbackCount: 0,
		});
		expect(at1.beats).toHaveLength(1);
		expect(at1.slices.every((s) => s.status === 'unborn')).toBe(true);

		const at4 = sliceChoreographyAtBeat(fullModel, 4);
		expect(at4).toMatchObject({ currentAct: 3, currentPhase: 'slice', totalActionCount: 3 });
		expect(at4.slices.every((s) => s.status === 'cut')).toBe(true);

		const at11 = sliceChoreographyAtBeat(fullModel, 11);
		expect(at11).toMatchObject({
			currentAct: 5,
			currentPhase: 'pushback',
			pushbackCount: 1,
			verifiedSliceCount: 2,
		});
		expect(at11.slices.find((s) => s.id === 'S1')).toMatchObject({
			status: 'pushback',
			reviewRounds: 1,
		});
		expect(at11.slices.find((s) => s.id === 'S2')?.status).toBe('verified');
		expect(at11.slices.find((s) => s.id === 'S3')?.status).toBe('verified');

		expect(sliceChoreographyAtBeat(fullModel, 12).slices.find((s) => s.id === 'S1')?.status).toBe(
			'in_review'
		);

		const at13 = sliceChoreographyAtBeat(fullModel, 13);
		expect(at13.slices.find((s) => s.id === 'S1')?.status).toBe('verified');
		expect(at13.verifiedSliceCount).toBe(3);

		const at14 = sliceChoreographyAtBeat(fullModel, 14);
		expect(at14.currentAct).toBe(6);
		expect(at14.slices.every((s) => s.status === 'shipped')).toBe(true);

		expect(fullModel.beats).toHaveLength(14);
		expect(fullModel.replayBeatCount).toBeNull();
	});

	it('(g) folds unbound monitor watchdog role onto PaceMaker or Coordinator and suppresses host chat tabs during FlashMob runs', () => {
		const hostTab = makeTab({
			id: 'tab-analyze',
			name: 'Analyze Crew Flashmob',
			logs: [
				{
					id: 'user-msg-1',
					timestamp: T0,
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

		const makeMonitorGraph = (includePaceMaker: boolean) =>
			makeGraph(
				'flashmob-monitor-check',
				[
					makeNode('coordinator', 'rainmaker', 'coordinator', {
						displayName: 'Coordinator',
						kind: 'coordinator',
						status: 'verified',
						progressPct: 100,
						waveNumber: 0,
						layer: 0,
					}),
					makeNode('code-architecture', 'neckbeard', 'implement', {
						displayName: 'NeckBeard (code-architecture)',
						status: 'verified',
						progressPct: 100,
						ownedPaths: ['src/core.ts'],
						waveNumber: 1,
						tokensTotal: 500,
						vvProduced: 10,
					}),
					...(includePaceMaker
						? [
								makeNode('cadence-watch', 'pacemaker', 'delivery', {
									displayName: 'PaceMaker (cadence-watch)',
									status: 'verified',
									progressPct: 100,
									waveNumber: 1,
									laneIndex: 1,
									tokensTotal: 200,
									vvProduced: 4,
								}),
							]
						: []),
					makeNode('monitor', null, 'monitor', {
						displayName: 'monitor',
						kind: 'monitor',
						status: 'verified',
						progressPct: 100,
						waveNumber: 1,
						layer: 3,
					}),
				],
				[
					makeStep(
						0,
						1,
						'coordinator',
						'all',
						'brief',
						'Roster: @code-architecture implement @monitor monitor'
					),
					makeStep(
						1,
						26,
						'monitor',
						'coordinator',
						'review_pass',
						'Monitor wave completion check on @coordinator: APPROVED / PASS.',
						{ verdict: 'pass' }
					),
				],
				{ overallProgressPct: 100, activePhaseLabel: 'Verified', totalSteps: 1 }
			);

		const modelNoPaceMaker = buildModel({
			session,
			allSessions: [session],
			graph: makeMonitorGraph(false),
		});
		const ids1 = modelNoPaceMaker.allParticipants.map((p) => p.id);
		for (const forbidden of ['node:monitor', 'monitor', 'all', 'tab:tab-analyze']) {
			expect(ids1).not.toContain(forbidden);
		}
		expect(modelNoPaceMaker.allParticipants.some((p) => p.mono === 'MO')).toBe(false);
		expect(
			modelNoPaceMaker.allParticipants.some((p) => p.displayName.toLowerCase() === 'all')
		).toBe(false);
		expect(
			modelNoPaceMaker.allParticipants.some((p) => p.displayName.includes('Analyze Crew Flashmob'))
		).toBe(false);
		expect(modelNoPaceMaker.allParticipants.find((p) => p.id === 'rainmaker')?.subtitle).toContain(
			'Monitor'
		);
		expect(modelNoPaceMaker.beats[0]?.toParticipantId).toBeNull();
		expect(modelNoPaceMaker.beats[1]?.fromParticipantId).toBe('rainmaker');

		const modelWithPaceMaker = buildModel({
			session,
			allSessions: [session],
			graph: makeMonitorGraph(true),
		});
		expect(modelWithPaceMaker.allParticipants.map((p) => p.id)).not.toContain('node:monitor');
		expect(modelWithPaceMaker.allParticipants.map((p) => p.id)).not.toContain('all');
		expect(
			modelWithPaceMaker.allParticipants.find((p) => p.id === 'pacemaker')?.subtitle
		).toContain('Monitor');
		expect(modelWithPaceMaker.beats[1]?.fromParticipantId).toBe('pacemaker');
	});

	it('(h) rewrites second-person brief copy into third-person work beats and animates return-to-coordinator handbacks', () => {
		const graph = makeGraph(
			'work-loop-check',
			[
				makeNode('coordinator', 'rainmaker', 'coordinator', {
					displayName: 'Coordinator',
					kind: 'coordinator',
					progressPct: 80,
					waveNumber: 0,
					layer: 0,
				}),
				makeNode('code-architecture', 'neckbeard', 'implement', {
					displayName: 'NeckBeard (code-architecture)',
					status: 'verified',
					progressPct: 100,
					ownedPaths: ['src/crypto.js'],
					waveNumber: 1,
					tokensTotal: 400,
					vvProduced: 8,
				}),
			],
			[
				makeStep(
					0,
					2,
					'coordinator',
					'code-architecture',
					'brief',
					'You are NeckBeard (implement) in flashmob public-release-audit.'
				),
				makeStep(
					1,
					13,
					'code-architecture',
					'coordinator',
					'handoff',
					'Completed architecture audit and refactoring plan.',
					{ verdict: 'pass' }
				),
			],
			{ overallProgressPct: 80, activePhaseLabel: 'Active Execution' }
		);
		const model = buildModel({ graph });

		for (const b of model.beats) {
			expect(b.detail).not.toMatch(/\bYou are\b/i);
			expect(b.quote ?? '').not.toMatch(/\bYou are\b/i);
		}
		expect(model.beats[0]).toMatchObject({
			fromParticipantId: 'rainmaker',
			toParticipantId: 'neckbeard',
			phase: 'handoff',
		});
		expect(model.beats[0]?.detail).toContain('RainMaker hands work to NeckBeard');
		expect(model.beats[1]).toMatchObject({ fromParticipantId: 'neckbeard', phase: 'execute' });
		expect(model.beats[1]?.detail).toContain('NeckBeard is working');
		expect(model.beats[2]).toMatchObject({
			fromParticipantId: 'neckbeard',
			toParticipantId: 'rainmaker',
			verb: 'Returned Completed Work',
		});
		expect(model.beats[2]?.detail).toContain('NeckBeard returns completed work to RainMaker');
	});

	it('(i) seats HeadHoncho as Coordinator and keeps PropellerHead in its verifier role without leaking chat tab names like "Analyze Crew Flashmob"', () => {
		const tab = makeTab({
			id: 'tab-gatt',
			name: 'Analyze Crew Flashmob',
			state: 'busy',
			logs: [
				{
					id: 'u-1',
					timestamp: T0,
					source: 'user',
					text: 'Build Capture Cloud playbook and verify it with pre-mortem review',
				},
				makeToolLog('tool-write-1', T0 + 1_000, 'Write', { file_path: 'CAPCLOUD-SPEC.md' }),
				makeToolLog('tool-spawn-prop', T0 + 2_000, 'Agent', {
					description: 'Pre-mortem verify the playbook',
					subagent_type: 'propellerhead:propellerhead-postmortem',
					prompt: 'You are the single read-only verifier for Crew flashmob capture-cloud-scope.',
				}),
				makeToolLog(
					'tool-read-prop',
					T0 + 3_000,
					'Read',
					{ file_path: 'CAPCLOUD-01.md' },
					{ parentToolUseId: 'tool-spawn-prop' }
				),
				makeToolLog(
					'tool-report-prop',
					T0 + 4_000,
					'ReportFindings',
					{ findings: [{ file: 'CAPCLOUD-02.md', short_summary: 'Fixture fix' }] },
					{ parentToolUseId: 'tool-spawn-prop' }
				),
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

		const model = buildModel({ session, allSessions: [session], roster, promptRun: promptRuns[0] });
		expect(model.allParticipants.find((p) => p.id === 'headhoncho')?.isCoordinator).toBe(true);
		expect(model.allParticipants.find((p) => p.id === 'propellerhead')).toMatchObject({
			isCoordinator: false,
			isVerifier: true,
		});
		expect(
			model.allParticipants.some((p) => /analyze/i.test(p.displayName) || p.id.startsWith('tab:'))
		).toBe(false);
		expect(model.beats.find((b) => b.detail.includes('CAPCLOUD-SPEC.md'))?.fromParticipantId).toBe(
			'headhoncho'
		);
		expect(model.beats.find((b) => b.phase === 'handoff')).toMatchObject({
			fromParticipantId: 'headhoncho',
			toParticipantId: 'propellerhead',
			isHandoff: true,
		});
		expect(model.beats.find((b) => b.verb === 'Reported findings')).toMatchObject({
			fromParticipantId: 'propellerhead',
			toParticipantId: 'headhoncho',
			isHandoff: true,
		});
	});

	describe('adversarial edge cases (AUDIT-04-02)', () => {
		it('breaks >= 3-node sub-slice cycles (A -> B -> C -> A) cleanly without looping or corrupting IDs', () => {
			const graph = makeGraph(
				'cycle-3-nodes',
				[
					makeNode('worker-a', 'domaincraft-alpha', 'Alpha Core', { laneIndex: 0 }),
					makeNode('worker-b', 'domaincraft-beta', 'Beta Adapter', { laneIndex: 1 }),
					makeNode('worker-c', 'domaincraft-gamma', 'Gamma Leaf', { laneIndex: 2 }),
				],
				[
					makeStep(0, 1, 'worker-a', 'worker-b', 'handoff', 'Alpha delegates to Beta'),
					makeStep(1, 2, 'worker-b', 'worker-c', 'handoff', 'Beta delegates to Gamma'),
					makeStep(2, 3, 'worker-c', 'worker-a', 'handoff', 'Gamma loops back to Alpha'),
				],
				{ overallProgressPct: 40 }
			);
			const model = buildModel({ roster: [], graph });

			const sliceIds = model.slices.map((s) => s.id);
			expect(new Set(sliceIds).size).toBe(3);
			expect(sliceIds).toEqual(['S1', 'S1.1', 'S1.1.1']);
			const byOwner = new Map(model.slices.map((s) => [s.ownerPersonaId, s]));
			expect(byOwner.get('domaincraft-alpha')?.parentSliceId).toBeNull();
			expect(byOwner.get('domaincraft-beta')?.parentSliceId).toBe('S1');
			expect(byOwner.get('domaincraft-gamma')?.parentSliceId).toBe('S1.1');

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
			const graph = makeGraph(
				'dup-subslice-ids',
				[
					makeNode('w-parent', 'neckbeard', 'S1 Root Engine', {
						ownedPaths: ['src/engine'],
						waveNumber: 2,
					}),
					makeNode('w-exp-1', 'hipster', 'S1.1 Explicit UI A', {
						ownedPaths: ['src/engine/ui-a.ts'],
						waveNumber: 3,
					}),
					makeNode('w-exp-2', 'measureup', 'S1.1 Explicit UI B (collision)', {
						ownedPaths: ['src/engine/ui-b.ts'],
						waveNumber: 3,
					}),
					makeNode('w-imp-1', 'domaincraft-custom', 'Implicit Child', {
						ownedPaths: ['src/engine/sub/extra.ts'],
						waveNumber: 3,
					}),
				],
				[makeStep(0, 1, 'w-parent', 'w-imp-1', 'handoff', 'Sub-delegated extra engine work')]
			);
			const model = buildModel({ graph });

			const ids = model.slices.map((s) => s.id);
			expect(new Set(ids).size).toBe(4);
			expect(ids).toEqual(['S1', 'S1.1', 'S1.2', 'S1.3']);
			expect(model.slices.slice(1).every((s) => s.parentSliceId === 'S1' && s.isSubSlice)).toBe(
				true
			);
		});

		it('isolates focused promptRun participants strictly to that tab without leaking sibling tab:<other> participants', () => {
			const focusedTab = makeTab({
				id: 'tab-focused',
				name: 'Focused Solo Tab',
				state: 'busy',
				logs: [
					{ id: 'u-f', timestamp: T0, source: 'user', text: 'Inspect payments config' },
					makeToolLog('tool-f', T0 + 1_000, 'Read', { file_path: 'src/payments.ts' }),
				],
			});
			const siblingTab = makeTab({
				id: 'tab-sibling-other',
				name: 'Unrelated Sibling Tab',
				state: 'busy',
				logs: [
					{ id: 'u-s', timestamp: T0, source: 'user', text: 'Run unrelated marketing build' },
					makeToolLog(
						'tool-s',
						T0 + 500,
						'Bash',
						{ command: 'npm run build:docs' },
						{ status: 'running' }
					),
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
						logs: [{ id: 'u-r', timestamp: T0, source: 'user', text: 'Other repo work' }],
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

			const model = buildModel({
				session,
				allSessions: [session, otherSession],
				promptRun: focusedRun!,
				nowMs: T0 + 5_000,
			});
			expect(model.allParticipants.map((p) => p.id)).toEqual(['tab:tab-focused']);
			expect(model.mode).toBe('solo');
		});

		it('guards NaN and non-finite beatIndex in sliceChoreographyAtBeat and computes holderParticipantId on beat-N fast path', () => {
			const fullModel = buildModel({
				activeTask: buildSampleCrewTask(),
				graph: buildSampleCrewGraph(null),
			});

			for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
				const sliced = sliceChoreographyAtBeat(fullModel, bad);
				expect(sliced.beats).toHaveLength(fullModel.beats.length);
				expect(sliced.replayBeatCount).toBe(fullModel.beats.length);
				expect(sliced.activeBeat).not.toBeNull();
				expect(sliced.slices.every((s) => s.holderParticipantId === 'pedestal')).toBe(true);
			}

			const atNegInf = sliceChoreographyAtBeat(fullModel, Number.NEGATIVE_INFINITY);
			expect(atNegInf.beats).toHaveLength(1);
			expect(atNegInf.replayBeatCount).toBe(1);

			const inProgressGraph = makeGraph(
				'in-progress-holder',
				[
					makeNode('coordinator', 'headhoncho', 'Coordinator', {
						displayName: 'HeadHoncho',
						kind: 'coordinator',
						progressPct: 100,
						waveNumber: 1,
						layer: 0,
					}),
					makeNode('neckbeard', 'neckbeard', 'S1 Auth', { ownedPaths: ['src/auth.ts'] }),
					makeNode('hipster', 'hipster', 'S2 UI', { status: 'queued', ownedPaths: ['src/ui.ts'] }),
				],
				[
					makeStep(0, 1, 'coordinator', 'neckbeard', 'owns_slice', 'Handed off S1 to NeckBeard', {
						wireTag: '[HEADHONCHO-DECISION]',
					}),
				],
				{ overallProgressPct: 40, totalSteps: 2 }
			);
			const inProgressModel = buildModel({ graph: inProgressGraph });
			const atHead = sliceChoreographyAtBeat(inProgressModel, inProgressModel.beats.length);
			expect(atHead.replayBeatCount).toBe(inProgressModel.beats.length);
			expect(atHead.slices.find((s) => s.id === 'S1')?.holderParticipantId).toBe('neckbeard');
			expect(atHead.slices.find((s) => s.id === 'S2')?.holderParticipantId).toBe('hipster');
		});

		it('preserves failed and verifier statuses on prompt-run sub-slices and retains real nested spawner persona IDs', () => {
			const tab = makeTab({
				id: 'tab-nested',
				name: 'Crew Nested Spawns',
				state: 'busy',
				logs: [
					{
						id: 'u-nested',
						timestamp: T0,
						source: 'user',
						text: 'Implement auth core and delegate UI and verifier sub-slices',
					},
					makeToolLog('spawn-nb', T0 + 1_000, 'Agent', {
						subagent_type: 'neckbeard',
						description: 'Build auth engine',
					}),
					makeToolLog(
						'spawn-hip',
						T0 + 2_000,
						'Agent',
						{ subagent_type: 'hipster', description: 'Build login card UI' },
						{ parentToolUseId: 'spawn-nb' }
					),
					makeToolLog(
						'tool-hip-fail',
						T0 + 2_500,
						'Bash',
						{ command: 'npx vitest run ui' },
						{ status: 'failed', parentToolUseId: 'spawn-hip' }
					),
					makeToolLog(
						'spawn-edge',
						T0 + 3_000,
						'Agent',
						{
							subagent_type: 'edgelord',
							description: 'Verify auth boundary',
							prompt: 'You are the read-only verifier checking auth edge cases.',
						},
						{ status: 'running', parentToolUseId: 'spawn-nb' }
					),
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

			const model = buildModel({
				session,
				allSessions: [session],
				roster,
				promptRun: runs[0],
				nowMs: T0 + 4_000,
			});
			expect(model.slices.find((s) => s.ownerPersonaId === 'neckbeard')?.id).toBe('S1');
			expect(model.slices.find((s) => s.ownerPersonaId === 'hipster')).toMatchObject({
				id: 'S1.1',
				parentSliceId: 'S1',
				isSubSlice: true,
				status: 'pushback',
			});
			expect(model.slices.find((s) => s.ownerPersonaId === 'edgelord')).toMatchObject({
				id: 'S1.2',
				parentSliceId: 'S1',
				isSubSlice: true,
				status: 'in_review',
				reviewRounds: 1,
				verifierPersonaId: 'edgelord',
			});

			for (const [to, sliceId] of [
				['hipster', 'S1.1'],
				['edgelord', 'S1.2'],
			] as const) {
				expect(
					model.beats.find((b) => b.phase === 'handoff' && b.toParticipantId === to)
				).toMatchObject({
					fromParticipantId: 'neckbeard',
					fromPersonaId: 'neckbeard',
					sliceId,
				});
			}
		});

		it('evaluates isBoardHistorical accurately across null task, failed task, and cross-session tasks', () => {
			const graph = buildSampleCrewGraph(null);
			const baseTask = buildSampleCrewTask();
			const session = makeSession({
				id: 'sess-current',
				cwd: '/Users/dev/current-repo',
				fullPath: '/Users/dev/current-repo',
			});

			const cases: Array<[Parameters<typeof isBoardHistorical>[0], boolean]> = [
				[{ graph: null, activeTask: null, session }, false],
				[{ graph: { ...graph, sequenceSteps: [] }, activeTask: null, session }, false],
				[{ graph, activeTask: null, session }, true],
				[
					{
						graph,
						activeTask: {
							...baseTask,
							taskId: graph.taskId,
							status: 'failed',
							endedAtMs: null,
							maestroSessionId: session.id,
						},
						session,
					},
					true,
				],
				[
					{
						graph,
						activeTask: {
							...baseTask,
							taskId: graph.taskId,
							status: 'running',
							endedAtMs: null,
							maestroSessionId: 'sess-other',
						},
						session,
					},
					true,
				],
				[
					{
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
						session,
					},
					true,
				],
				[
					{
						graph,
						activeTask: {
							...baseTask,
							taskId: graph.taskId,
							status: 'running',
							endedAtMs: null,
							maestroSessionId: session.id,
						},
						session,
					},
					false,
				],
			];
			for (const [input, expected] of cases) {
				expect(isBoardHistorical(input)).toBe(expected);
			}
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

				const injectedNow = T0 + 123_456;
				const model = buildModel({
					session,
					allSessions: [session],
					roster: [],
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
