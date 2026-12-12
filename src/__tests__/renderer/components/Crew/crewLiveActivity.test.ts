/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AITab, Session } from '../../../../renderer/types';
import type { ThoughtBuffer } from '../../../../renderer/stores/thoughtStreamStore';
import type { CrewGraphModel, CrewPersonaProfile } from '../../../../shared/crew/types';
import {
	extractSessionPromptRuns,
	extractSessionUnifiedToolInvocations,
	extractTabToolInvocations,
} from '../../../../renderer/components/Crew/crewLiveActivity';
import { buildSessionRosterMembers } from '../../../../renderer/components/Crew/CrewSessionRosterTab';

function makeTab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
		agentSessionId: 'agent-sess-1',
		name: 'Main Agent',
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: 1_750_000_000_000,
		state: 'busy',
		...overrides,
	};
}

function makeSession(tabs: AITab[], overrides: Partial<Session> = {}): Session {
	return {
		id: 'sess-1',
		name: 'Crew Core',
		toolType: 'claude-code',
		state: 'busy',
		cwd: '/Users/dev/repos/crew-core',
		fullPath: '/Users/dev/repos/crew-core',
		projectRoot: '/Users/dev/repos/crew-core',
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
		aiTabs: tabs,
		activeTabId: tabs[0]?.id ?? 'tab-1',
		closedTabHistory: [],
		filePreviewTabs: [],
		activeFileTabId: null,
		browserTabs: [],
		activeBrowserTabId: null,
		terminalTabs: [],
		activeTerminalTabId: null,
		unifiedTabOrder: tabs.map((t) => ({ type: 'ai' as const, id: t.id })),
		unifiedClosedTabHistory: [],
		tabGroups: [],
		activeGroupId: null,
		...overrides,
	};
}

function makeCustomProfile(id: string, displayName: string): CrewPersonaProfile {
	return {
		id,
		handle: displayName,
		displayName,
		version: '1.0.0',
		kind: 'specialist',
		squad: 'build',
		roleSummary: `${displayName} specialist`,
		wireEnvelope: `[${id.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}-REPORT]`,
		storeFile: `.${id}.json`,
		skills: [id],
		gates: ['Verified'],
		pushbackDomain: 'domaincraft',
		alterEgos: [{ id: `${id}-ego`, name: `${displayName} Prime` }],
		activeAlterEgoId: `${id}-ego`,
		avatarDataUrl: null,
		accentColor: '0',
		installed: true,
		hired: true,
		engagementStatus: 'engaged',
		rigorLevel: 'full',
		banterLevel: 'playful',
		nickname: null,
		source: 'plugin',
	};
}

function makeGraphWithOwnedPaths(): CrewGraphModel {
	return {
		taskId: 'task-1',
		revision: 1,
		generatedAtMs: 1_750_000_000_000,
		overallProgressPct: 50,
		activePhaseLabel: 'Parallel Build',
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
				id: 'node-neckbeard',
				personaId: 'neckbeard',
				displayName: 'NeckBeard',
				role: 'Backend Slice',
				kind: 'worker',
				status: 'working',
				progressPct: 60,
				ownedPaths: ['src/backend/auth'],
				checksHandles: [],
				waveNumber: 1,
				layer: 2,
				laneIndex: 0,
				tokensTotal: 4000,
				costUsd: 0.04,
				vvProduced: 1,
				reviewRounds: 0,
				maxReviewRounds: 3,
				lastActivityAtMs: 1_750_000_000_000,
				clusterId: null,
			},
			{
				id: 'node-cipherpunk',
				personaId: 'cipherpunk',
				displayName: 'CipherPunk',
				role: 'Crypto Slice',
				kind: 'worker',
				status: 'working',
				progressPct: 40,
				ownedPaths: ['src/crypto/envelope.ts'],
				checksHandles: [],
				waveNumber: 1,
				layer: 2,
				laneIndex: 1,
				tokensTotal: 2500,
				costUsd: 0.03,
				vvProduced: 1,
				reviewRounds: 0,
				maxReviewRounds: 3,
				lastActivityAtMs: 1_750_000_000_000,
				clusterId: null,
			},
		],
		edges: [],
		sequenceSteps: [],
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
	};
}

describe('crewLiveActivity 4-tier persona attribution resolver', () => {
	it('has zero hardcoded hex literals and zero em/en dashes in crewLiveActivity.ts', () => {
		const source = fs.readFileSync(
			path.resolve(process.cwd(), 'src/renderer/components/Crew/crewLiveActivity.ts'),
			'utf8'
		);
		expect(/#[0-9a-fA-F]{3,8}\b/.test(source)).toBe(false);
		expect(/[\u2013\u2014]/.test(source)).toBe(false);
	});

	it('Tier 1 (exact): attributes parentToolUseId child tools exclusively to the spawning persona with zero sibling leakage', () => {
		const t0 = 1_750_000_000_000;
		const tab = makeTab({
			logs: [
				{
					id: 'u-1',
					timestamp: t0,
					source: 'user',
					text: '[CREW-DRAFT preset=custom personas=edgelord,hipster] Audit and polish auth UI.',
				},
				{
					id: 'tool-task_edgelord',
					timestamp: t0 + 100,
					source: 'tool',
					text: 'Task',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								role: 'EdgeLord Security Reviewer',
								description: 'Red-team token verification',
								prompt: 'You are EdgeLord. Audit auth flows.',
							},
						},
					},
				},
				{
					id: 'tool-task_hipster',
					timestamp: t0 + 150,
					source: 'tool',
					text: 'Subagent',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								subagent_type: 'hipster',
								description: 'Polish button contrast',
							},
						},
					},
				},
				{
					id: 'tool-child-edge-1',
					timestamp: t0 + 200,
					source: 'tool',
					text: 'Grep',
					metadata: {
						parentToolUseId: 'task_edgelord',
						toolState: {
							status: 'completed',
							input: { pattern: 'dangerouslySetInnerHTML', path: 'src/' },
						},
					},
				},
				{
					id: 'tool-child-hip-1',
					timestamp: t0 + 250,
					source: 'tool',
					text: 'Edit',
					metadata: {
						parentToolUseId: 'tool-task_hipster',
						toolState: {
							status: 'completed',
							input: { file_path: 'src/Button.tsx' },
						},
					},
				},
				{
					id: 'tool-top-shared',
					timestamp: t0 + 300,
					source: 'tool',
					text: 'Bash',
					metadata: {
						toolState: {
							status: 'completed',
							input: { command: 'git status' },
						},
					},
				},
			],
		});

		const invocations = extractTabToolInvocations(tab, undefined, 1, 20);
		const byId = new Map(invocations.map((inv) => [inv.id, inv]));

		const edgeChild = byId.get('tool-child-edge-1');
		expect(edgeChild?.personaId).toBe('edgelord');
		expect(edgeChild?.attributionConfidence).toBe('exact');
		expect(edgeChild?.parentToolUseId).toBe('task_edgelord');

		const hipChild = byId.get('tool-child-hip-1');
		expect(hipChild?.personaId).toBe('hipster');
		expect(hipChild?.attributionConfidence).toBe('exact');
		expect(hipChild?.parentToolUseId).toBe('tool-task_hipster');

		// Top-level coordinator command after subagent calls must NOT leak into either child persona
		const topShared = byId.get('tool-top-shared');
		expect(topShared?.personaId).toBeNull();
		expect(topShared?.attributionConfidence).toBe('shared_tab');

		// Roster member builder must isolate child tools per persona with zero cross-persona cloning
		const session = makeSession([tab]);
		const members = buildSessionRosterMembers({
			session,
			thoughtBuffers: {},
			roster: [],
			activeTask: null,
			graph: null,
		});
		const edgelordMember = members.find((m) => m.personaId === 'edgelord');
		const hipsterMember = members.find((m) => m.personaId === 'hipster');
		expect(edgelordMember?.toolInvocations.map((i) => i.id)).toEqual(['tool-child-edge-1']);
		expect(hipsterMember?.toolInvocations.map((i) => i.id)).toEqual(['tool-child-hip-1']);
	});

	it('Tier 2 (exact): resolves SKILL.md reads, wire envelopes, and ownedPaths for built-in and custom personas', () => {
		const t0 = 1_750_000_000_000;
		const customProfile = makeCustomProfile('cipherpunk', 'CipherPunk');
		const graph = makeGraphWithOwnedPaths();

		const tab = makeTab({
			logs: [
				{
					id: 'u-1',
					timestamp: t0,
					source: 'user',
					text: '[CREW-DRAFT preset=custom personas=neckbeard,cipherpunk] Ship crypto and auth.',
				},
				{
					id: 'tool-owned-neckbeard',
					timestamp: t0 + 100,
					source: 'tool',
					text: 'Edit',
					metadata: {
						toolState: {
							status: 'completed',
							input: { file_path: '/Users/dev/repos/crew-core/src/backend/auth/session.ts' },
						},
					},
				},
				{
					id: 'tool-owned-cipherpunk',
					timestamp: t0 + 200,
					source: 'tool',
					text: 'Edit',
					metadata: {
						toolState: {
							status: 'completed',
							input: { file_path: 'src/crypto/envelope.ts' },
						},
					},
				},
				{
					id: 'tool-skill-custom',
					timestamp: t0 + 300,
					source: 'tool',
					text: 'read_file',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								Path: '/Users/dev/.gemini/config/plugins/fintech-auditor/skills/fintech-auditor/SKILL.md',
							},
						},
					},
				},
				{
					id: 'tool-wire-edgelord',
					timestamp: t0 + 400,
					source: 'tool',
					text: 'Write',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								file_path: 'board.md',
								content: '[EDGELORD-REPORT] Threat model verified.',
							},
						},
					},
				},
			],
		});

		const invocations = extractTabToolInvocations(tab, undefined, 1, 20, {
			roster: [customProfile],
			graph,
		});
		const byId = new Map(invocations.map((inv) => [inv.id, inv]));

		expect(byId.get('tool-owned-neckbeard')?.personaId).toBe('neckbeard');
		expect(byId.get('tool-owned-neckbeard')?.attributionConfidence).toBe('exact');

		expect(byId.get('tool-owned-cipherpunk')?.personaId).toBe('cipherpunk');
		expect(byId.get('tool-owned-cipherpunk')?.attributionConfidence).toBe('exact');

		// Open-string custom persona SKILL.md resolves cleanly even without being pre-registered
		expect(byId.get('tool-skill-custom')?.personaId).toBe('fintech-auditor');
		expect(byId.get('tool-skill-custom')?.attributionConfidence).toBe('exact');

		expect(byId.get('tool-wire-edgelord')?.personaId).toBe('edgelord');
		expect(byId.get('tool-wire-edgelord')?.attributionConfidence).toBe('exact');
	});

	it('Tier 3 (inferred): walks tab.logs and ThoughtBuffer chronologically for sequential persona handoffs', () => {
		const t0 = 1_750_000_000_000;
		const tab = makeTab({
			id: 'tab-handoff',
			logs: [
				{
					id: 'u-1',
					timestamp: t0,
					source: 'user',
					text: '/propellerhead decompose this service, then hand off to implementation and UX.',
				},
				{
					id: 'tool-prop-1',
					timestamp: t0 + 100,
					source: 'tool',
					text: 'Grep',
					metadata: {
						toolState: { status: 'completed', input: { pattern: 'createRouter' } },
					},
				},
				{
					id: 'tool-nb-skill',
					timestamp: t0 + 200,
					source: 'tool',
					text: 'read_file',
					metadata: {
						toolState: {
							status: 'completed',
							input: {
								Path: '/Users/dev/.gemini/config/plugins/neckbeard/skills/neckbeard/SKILL.md',
							},
						},
					},
				},
				{
					id: 'tool-nb-test',
					timestamp: t0 + 300,
					source: 'tool',
					text: 'Bash',
					metadata: {
						toolState: { status: 'completed', input: { command: 'npx vitest run' } },
					},
				},
				{
					id: 'tool-hip-edit',
					timestamp: t0 + 500,
					source: 'tool',
					text: 'Edit',
					metadata: {
						toolState: { status: 'completed', input: { file_path: 'src/ui/Panel.tsx' } },
					},
				},
			],
		});

		const buffer: ThoughtBuffer = {
			entries: [
				{
					id: 'thought-hip-handoff',
					timestamp: t0 + 400,
					tabId: 'tab-handoff',
					text: 'You are Hipster. Auditing panel layout spacing and contrast.',
				},
				{
					id: 'stream-tool-hip',
					timestamp: t0 + 600,
					tabId: 'tab-handoff',
					tool: {
						name: 'Bash',
						toolCallId: 'call_hip_2',
						status: 'completed',
						label: { verb: 'Running', target: 'bun run lint', targetIsCode: true },
					},
				},
			],
			trimmed: false,
		};

		const invocations = extractTabToolInvocations(tab, buffer, 1, 20);
		const byId = new Map(invocations.map((inv) => [inv.id, inv]));

		expect(byId.get('tool-prop-1')?.personaId).toBe('propellerhead');
		expect(byId.get('tool-prop-1')?.attributionConfidence).toBe('inferred');

		expect(byId.get('tool-nb-skill')?.personaId).toBe('neckbeard');
		expect(byId.get('tool-nb-skill')?.attributionConfidence).toBe('exact');

		expect(byId.get('tool-nb-test')?.personaId).toBe('neckbeard');
		expect(byId.get('tool-nb-test')?.attributionConfidence).toBe('inferred');

		expect(byId.get('tool-hip-edit')?.personaId).toBe('hipster');
		expect(byId.get('tool-hip-edit')?.attributionConfidence).toBe('inferred');

		expect(byId.get('tool-call_hip_2')?.personaId).toBe('hipster');
		expect(byId.get('tool-call_hip_2')?.attributionConfidence).toBe('inferred');
	});

	it('Tier 4 (shared_tab): keeps personaId null on ambiguous multi-persona tabs without cloning to roster members', () => {
		const t0 = 1_750_000_000_000;
		const sharedTab = makeTab({
			id: 'tab-shared',
			logs: [
				{
					id: 'u-shared',
					timestamp: t0,
					source: 'user',
					text: '[CREW-DRAFT preset=custom personas=rainmaker,edgelord] Kick off repo inspection.',
				},
				{
					id: 'tool-shared-ls',
					timestamp: t0 + 100,
					source: 'tool',
					text: 'Bash',
					metadata: {
						toolState: { status: 'completed', input: { command: 'ls -la' } },
					},
				},
			],
		});

		const invocations = extractTabToolInvocations(sharedTab, undefined, 1, 20);
		expect(invocations).toHaveLength(1);
		expect(invocations[0].personaId).toBeNull();
		expect(invocations[0].attributionConfidence).toBe('shared_tab');
		expect(invocations[0].parentToolUseId).toBeNull();

		const session = makeSession([sharedTab]);
		const members = buildSessionRosterMembers({
			session,
			thoughtBuffers: {},
			roster: [],
			activeTask: null,
			graph: null,
		});
		const rainmaker = members.find((m) => m.personaId === 'rainmaker');
		const edgelord = members.find((m) => m.personaId === 'edgelord');
		expect(rainmaker).toBeDefined();
		expect(edgelord).toBeDefined();
		// Neither persona receives the unattributed shared_tab command cloned onto it
		expect(rainmaker?.toolInvocations).toEqual([]);
		expect(edgelord?.toolInvocations).toEqual([]);
	});

	it('extractSessionUnifiedToolInvocations merges across inspectable tabs without cross-persona duplication', () => {
		const t0 = 1_750_000_000_000;
		const tabA = makeTab({
			id: 'tab-a',
			name: 'Backend Tab',
			logs: [
				{
					id: 'u-a',
					timestamp: t0,
					source: 'user',
					text: '[CREW-DRAFT preset=custom personas=rainmaker,edgelord] Inspect',
				},
				{
					id: 'tool-a-1',
					timestamp: t0 + 100,
					source: 'tool',
					text: 'Bash',
					metadata: { toolState: { status: 'completed', input: { command: 'git status' } } },
				},
			],
		});
		const tabB = makeTab({
			id: 'tab-b',
			name: 'Frontend Tab',
			logs: [
				{
					id: 'u-b',
					timestamp: t0 + 150,
					source: 'user',
					text: '/hipster review component',
				},
				{
					id: 'tool-b-1',
					timestamp: t0 + 200,
					source: 'tool',
					text: 'Read',
					metadata: { toolState: { status: 'completed', input: { file_path: 'src/Card.tsx' } } },
				},
			],
		});
		const hiddenIdleTab = makeTab({
			id: 'tab-hidden',
			name: 'Hidden Idle',
			hidden: true,
			state: 'idle',
			logs: [
				{
					id: 'tool-hidden',
					timestamp: t0 + 250,
					source: 'tool',
					text: 'Bash',
					metadata: { toolState: { status: 'completed', input: { command: 'echo hidden' } } },
				},
			],
		});

		const session = makeSession([tabA, tabB, hiddenIdleTab]);
		const unified = extractSessionUnifiedToolInvocations({
			session,
			thoughtBuffers: {},
		});

		expect(unified.map((u) => u.id)).toEqual(['tool-a-1', 'tool-b-1']);
		expect(unified[0].personaId).toBeNull();
		expect(unified[0].attributionConfidence).toBe('shared_tab');
		expect(unified[0].tabId).toBe('tab-a');

		expect(unified[1].personaId).toBe('hipster');
		expect(unified[1].attributionConfidence).toBe('inferred');
		expect(unified[1].tabId).toBe('tab-b');
	});
});

describe('extractSessionPromptRuns edge cases (AUDIT-04-01)', () => {
	it('eliminates adjacent-turn -1500ms tool cross-contamination for both log tools and stream tools', () => {
		const t0 = 1_750_000_000_000;
		const tab = makeTab({
			id: 'tab-adjacent',
			state: 'busy',
			logs: [
				{
					id: 'u-1',
					timestamp: t0,
					source: 'user',
					text: 'First prompt turn',
				},
				{
					id: 'tool-turn-1',
					timestamp: t0 + 4_500, // Only 500ms before Turn 2 (within -1500ms slack)
					source: 'tool',
					text: 'Read',
					metadata: {
						toolState: { status: 'completed', input: { file_path: 'src/turn1.ts' } },
					},
				},
				{
					id: 'u-2',
					timestamp: t0 + 5_000,
					source: 'user',
					text: 'Second prompt turn',
				},
				{
					id: 'tool-turn-2',
					timestamp: t0 + 5_300,
					source: 'tool',
					text: 'Edit',
					metadata: {
						toolState: { status: 'completed', input: { file_path: 'src/turn2.ts' } },
					},
				},
			],
		});

		const buffer: ThoughtBuffer = {
			entries: [
				{
					id: 'stream-turn-1',
					timestamp: t0 + 4_600, // 400ms before Turn 2
					tabId: 'tab-adjacent',
					tool: {
						name: 'Bash',
						toolCallId: 'stream_t1',
						status: 'completed',
						label: { verb: 'Running', target: 'npm run lint', targetIsCode: true },
					},
				},
				{
					id: 'stream-turn-2',
					timestamp: t0 + 5_400,
					tabId: 'tab-adjacent',
					tool: {
						name: 'Bash',
						toolCallId: 'stream_t2',
						status: 'running',
						label: { verb: 'Running', target: 'npx vitest run', targetIsCode: true },
					},
				},
			],
			trimmed: false,
		};

		const session = makeSession([tab]);
		const runs = extractSessionPromptRuns({
			session,
			thoughtBuffers: { [session.id]: buffer },
		});

		expect(runs).toHaveLength(2);
		const turn2 = runs.find((r) => r.promptText === 'Second prompt turn');
		const turn1 = runs.find((r) => r.promptText === 'First prompt turn');
		expect(turn1).toBeDefined();
		expect(turn2).toBeDefined();

		expect(turn1!.toolInvocations.map((i) => i.id)).toEqual(['tool-turn-1', 'tool-stream_t1']);
		expect(turn2!.toolInvocations.map((i) => i.id)).toEqual(['tool-turn-2', 'tool-stream_t2']);
	});

	it('preserves epoch 0 timestamps without falsy coercion or dropping stream tools', () => {
		const tab = makeTab({
			id: 'tab-epoch-zero',
			state: 'idle',
			createdAt: 999_999,
			thinkingStartTime: 888_888,
			logs: [
				{
					id: 'u-epoch-0',
					timestamp: 0,
					source: 'user',
					text: 'Epoch zero prompt',
				},
				{
					id: 'tool-epoch-0',
					timestamp: 0,
					source: 'tool',
					text: 'Read',
					metadata: {
						toolState: { status: 'completed', input: { file_path: 'src/epoch.ts' } },
					},
				},
				{
					id: 'u-later',
					timestamp: 5_000,
					source: 'user',
					text: 'Later prompt',
				},
			],
		});

		const buffer: ThoughtBuffer = {
			entries: [
				{
					id: 'stream-epoch-0',
					timestamp: 0,
					tabId: 'tab-epoch-zero',
					tool: {
						name: 'Grep',
						toolCallId: 'call_epoch_0',
						status: 'completed',
						label: { verb: 'Searching', target: 'epochZero', targetIsCode: true },
					},
				},
			],
			trimmed: false,
		};

		const session = makeSession([tab], { state: 'idle' });
		const runs = extractSessionPromptRuns({
			session,
			thoughtBuffers: { [session.id]: buffer },
		});

		const epochRun = runs.find((r) => r.promptText === 'Epoch zero prompt');
		expect(epochRun).toBeDefined();
		expect(epochRun!.startedAtMs).toBe(0);
		expect(epochRun!.endedAtMs).toBe(5_000);
		expect(epochRun!.toolInvocations.map((i) => i.id)).toEqual([
			'tool-epoch-0',
			'tool-call_epoch_0',
		]);

		// No-user-prompt live tab with thinkingStartTime === 0 also preserves 0
		const bareZeroTab = makeTab({
			id: 'tab-bare-zero',
			state: 'busy',
			createdAt: 777_777,
			thinkingStartTime: 0,
			logs: [],
		});
		const bareSession = makeSession([bareZeroTab], { state: 'busy' });
		const bareRuns = extractSessionPromptRuns({
			session: bareSession,
			thoughtBuffers: {},
		});
		expect(bareRuns).toHaveLength(1);
		expect(bareRuns[0].startedAtMs).toBe(0);
	});

	it('retains tools on older prompt turns even when tab.logs exceeds the 120/200 tail window and 80-tool global cap', () => {
		const t0 = 1_750_000_000_000;
		const logs: AITab['logs'] = [
			{
				id: 'u-old',
				timestamp: t0,
				source: 'user',
				text: 'Early historical prompt turn',
			},
			{
				id: 'tool-old-1',
				timestamp: t0 + 100,
				source: 'tool',
				text: 'Read',
				metadata: {
					toolState: { status: 'completed', input: { file_path: 'src/early-a.ts' } },
				},
			},
			{
				id: 'tool-old-2',
				timestamp: t0 + 200,
				source: 'tool',
				text: 'Edit',
				metadata: {
					toolState: { status: 'completed', input: { file_path: 'src/early-b.ts' } },
				},
			},
			{
				id: 'u-mid',
				timestamp: t0 + 10_000,
				source: 'user',
				text: 'Middle heavy turn',
			},
		];

		// Push 130 non-tool + tool logs in the middle turn and 110 tools in the latest turn (> 240 total logs)
		for (let i = 0; i < 130; i += 1) {
			logs.push({
				id: `mid-log-${i}`,
				timestamp: t0 + 10_100 + i * 10,
				source: i % 2 === 0 ? 'tool' : 'ai',
				text: i % 2 === 0 ? 'Grep' : `Middle note ${i}`,
				...(i % 2 === 0
					? {
							metadata: {
								toolState: { status: 'completed', input: { pattern: `mid_${i}` } },
							},
						}
					: {}),
			});
		}

		logs.push({
			id: 'u-latest',
			timestamp: t0 + 50_000,
			source: 'user',
			text: 'Latest busy turn',
		});

		for (let i = 0; i < 110; i += 1) {
			logs.push({
				id: `latest-tool-${i}`,
				timestamp: t0 + 50_100 + i * 10,
				source: 'tool',
				text: 'Bash',
				metadata: {
					toolState: { status: 'completed', input: { command: `echo step ${i}` } },
				},
			});
		}

		const tab = makeTab({ id: 'tab-deep-history', state: 'busy', logs });
		const session = makeSession([tab]);
		const runs = extractSessionPromptRuns({ session, thoughtBuffers: {} });

		expect(runs).toHaveLength(3);
		const oldRun = runs.find((r) => r.promptText === 'Early historical prompt turn');
		const midRun = runs.find((r) => r.promptText === 'Middle heavy turn');
		const latestRun = runs.find((r) => r.promptText === 'Latest busy turn');

		expect(oldRun?.toolInvocations.map((i) => i.id)).toEqual(['tool-old-1', 'tool-old-2']);
		expect(midRun?.toolInvocations).toHaveLength(65);
		expect(latestRun?.toolInvocations).toHaveLength(80);
		expect(latestRun?.toolInvocations[0].id).toBe('latest-tool-30');
		expect(latestRun?.toolInvocations[79].id).toBe('latest-tool-109');
	});

	it('produces stable timestamp + content-hash prompt run IDs that survive log rotation and deduplicate identical turns', () => {
		const t0 = 1_750_000_000_000;
		const fullLogs: AITab['logs'] = [
			{ id: 'u-1', timestamp: t0, source: 'user', text: 'Rotate me out first' },
			{ id: 'u-2', timestamp: t0 + 10_000, source: 'user', text: 'Keep selected across rotation' },
			{ id: 'u-3', timestamp: t0 + 20_000, source: 'user', text: 'Newest prompt turn' },
		];

		const beforeRuns = extractSessionPromptRuns({
			session: makeSession([makeTab({ id: 'tab-rot', state: 'idle', logs: fullLogs })], {
				state: 'idle',
			}),
			thoughtBuffers: {},
		});
		const selectedBefore = beforeRuns.find((r) => r.promptText === 'Keep selected across rotation');
		expect(selectedBefore).toBeDefined();
		expect(selectedBefore!.id).not.toBe('prompt:sess-1:tab-rot:2');

		// Simulate log rotation dropping the oldest turn from the front of tab.logs
		const rotatedRuns = extractSessionPromptRuns({
			session: makeSession([makeTab({ id: 'tab-rot', state: 'idle', logs: fullLogs.slice(1) })], {
				state: 'idle',
			}),
			thoughtBuffers: {},
		});
		const selectedAfter = rotatedRuns.find((r) => r.promptText === 'Keep selected across rotation');
		expect(selectedAfter).toBeDefined();
		expect(selectedAfter!.id).toBe(selectedBefore!.id);
		expect(selectedAfter!.turnIndex).toBe(1);

		// Two identical prompt entries at the exact same timestamp still receive distinct IDs
		const duplicateRuns = extractSessionPromptRuns({
			session: makeSession(
				[
					makeTab({
						id: 'tab-dup',
						state: 'idle',
						logs: [
							{ id: 'u-d1', timestamp: t0, source: 'user', text: 'Retry build' },
							{ id: 'u-d2', timestamp: t0, source: 'user', text: 'Retry build' },
						],
					}),
				],
				{ state: 'idle' }
			),
			thoughtBuffers: {},
		});
		expect(duplicateRuns).toHaveLength(2);
		expect(new Set(duplicateRuns.map((r) => r.id)).size).toBe(2);
	});

	it('marks isLive strictly per busy tab and never flags an idle activeTabId coexisting with a busy background tab', () => {
		const t0 = 1_750_000_000_000;
		const idleActiveTab = makeTab({
			id: 'tab-active-idle',
			name: 'Idle Active Tab',
			state: 'idle',
			logs: [
				{
					id: 'u-idle',
					timestamp: t0 + 20_000, // Newer timestamp than the busy background tab
					source: 'user',
					text: 'Finished prompt on active tab',
				},
			],
		});
		const busyBackgroundTab = makeTab({
			id: 'tab-bg-busy',
			name: 'Busy Background Tab',
			state: 'busy',
			hidden: true,
			logs: [
				{
					id: 'u-bg-old',
					timestamp: t0,
					source: 'user',
					text: 'Earlier turn on busy tab',
				},
				{
					id: 'u-bg-live',
					timestamp: t0 + 10_000,
					source: 'user',
					text: 'Currently running background task',
				},
			],
		});

		const session = makeSession([idleActiveTab, busyBackgroundTab], {
			state: 'busy',
			activeTabId: 'tab-active-idle',
		});

		const runs = extractSessionPromptRuns({ session, thoughtBuffers: {} });
		expect(runs).toHaveLength(3);

		// Live run from busyBackgroundTab sorts first even though idleActiveTab has a newer timestamp
		expect(runs[0].tabId).toBe('tab-bg-busy');
		expect(runs[0].promptText).toBe('Currently running background task');
		expect(runs[0].isLive).toBe(true);

		const idleRun = runs.find((r) => r.tabId === 'tab-active-idle');
		expect(idleRun?.isLive).toBe(false);

		const earlierBusyTabRun = runs.find((r) => r.promptText === 'Earlier turn on busy tab');
		expect(earlierBusyTabRun?.isLive).toBe(false);
	});

	it('partitions 1,600+ prompt/tool pairs and stream-only tools in a single O(P + T) pass per tab', () => {
		const t0 = 1_750_000_000_000;
		const pairCount = 1_600;
		const logs: AITab['logs'] = [];
		for (let i = 0; i < pairCount; i += 1) {
			const promptTs = t0 + i * 10_000;
			logs.push({
				id: `u-perf-${i}`,
				timestamp: promptTs,
				source: 'user',
				text: `Prompt turn #${i}`,
			});
			logs.push({
				id: `tool-perf-${i}`,
				timestamp: promptTs + 500,
				source: 'tool',
				text: 'Read',
				metadata: {
					toolState: {
						status: 'completed',
						input: { file_path: `src/module-${i}.ts` },
					},
				},
			});
		}

		const buffer: ThoughtBuffer = {
			entries: [
				{
					id: 'stream-early-slack',
					timestamp: t0 - 1_000, // Within -1500ms slack of first turn (index 0)
					tabId: 'tab-perf',
					tool: {
						name: 'Grep',
						toolCallId: 'call_stream_0',
						status: 'completed',
						label: { verb: 'Searching', target: 'turnZeroStream', targetIsCode: true },
					},
				},
				{
					id: 'stream-mid',
					timestamp: t0 + 800 * 10_000 + 2_000, // Turn 800
					tabId: 'tab-perf',
					tool: {
						name: 'Grep',
						toolCallId: 'call_stream_800',
						status: 'completed',
						label: { verb: 'Searching', target: 'turnMidStream', targetIsCode: true },
					},
				},
				{
					id: 'stream-last',
					timestamp: t0 + (pairCount - 1) * 10_000 + 3_000, // Final turn (1599)
					tabId: 'tab-perf',
					tool: {
						name: 'Grep',
						toolCallId: 'call_stream_last',
						status: 'running',
						label: { verb: 'Searching', target: 'turnLastStream', targetIsCode: true },
					},
				},
			],
			trimmed: false,
		};

		const tab = makeTab({ id: 'tab-perf', state: 'busy', logs });
		const session = makeSession([tab], { state: 'busy' });

		const startMs = performance.now();
		const runs = extractSessionPromptRuns({
			session,
			thoughtBuffers: { [session.id]: buffer },
			maxPrompts: pairCount + 10,
		});
		const elapsedMs = performance.now() - startMs;

		expect(runs).toHaveLength(pairCount);
		expect(elapsedMs).toBeLessThan(1_500);

		const byTurnIndex = new Map<number, (typeof runs)[number]>();
		for (const run of runs) {
			byTurnIndex.set(run.turnIndex, run);
		}

		// Every single turn owns its exact log-backed tool and zero foreign log tools
		for (let i = 0; i < pairCount; i += 1) {
			const run = byTurnIndex.get(i + 1);
			expect(run).toBeDefined();
			const ids = run!.toolInvocations.map((inv) => inv.id);
			if (i === 0) {
				expect(ids).toEqual(['tool-call_stream_0', 'tool-perf-0']);
			} else if (i === 800) {
				expect(ids).toEqual(['tool-perf-800', 'tool-call_stream_800']);
			} else if (i === pairCount - 1) {
				expect(ids).toEqual([`tool-perf-${pairCount - 1}`, 'tool-call_stream_last']);
			} else {
				expect(ids).toEqual([`tool-perf-${i}`]);
			}
		}
	});

	it('never leaks another hidden idle tab tagged stream events into a tab with zero stream entries while keeping legacy untagged fallback', () => {
		const t0 = 1_750_000_000_000;
		const visibleTabA = makeTab({
			id: 'tab-a',
			name: 'Tab A',
			state: 'idle',
			hidden: false,
			logs: [],
		});
		const hiddenIdleTabB = makeTab({
			id: 'tab-b',
			name: 'Tab B',
			state: 'idle',
			hidden: true,
			logs: [],
		});
		const session = makeSession([visibleTabA, hiddenIdleTabB], {
			state: 'idle',
			activeTabId: 'tab-a',
		});

		const taggedBuffer: ThoughtBuffer = {
			entries: [
				{
					id: 'evt-b-1',
					timestamp: t0 + 1000,
					tabId: 'tab-b',
					tool: {
						name: 'Read',
						toolCallId: 'call_b_1',
						status: 'completed',
						label: { verb: 'Reading', target: 'secret-from-b.ts', targetIsCode: true },
					},
				},
			],
			trimmed: false,
		};

		// Even when hiddenIdleTabB is skipped by inspectableTabs, tab-b tagged events must not appear under tab-a
		const unified = extractSessionUnifiedToolInvocations({
			session,
			thoughtBuffers: { [session.id]: taggedBuffer },
		});
		expect(unified).toEqual([]);

		// Even direct single-tab extraction must reject entries tagged for a different tabId
		const directSingle = extractTabToolInvocations(visibleTabA, taggedBuffer, 1, 20);
		expect(directSingle).toEqual([]);

		// Legacy untagged entries (no tabId) remain supported in true single-tab sessions
		const untaggedBuffer: ThoughtBuffer = {
			entries: [
				{
					id: 'evt-legacy-1',
					timestamp: t0 + 2000,
					tool: {
						name: 'Read',
						toolCallId: 'call_legacy_1',
						status: 'completed',
						label: { verb: 'Reading', target: 'legacy-single-tab.ts', targetIsCode: true },
					},
				},
			],
			trimmed: false,
		};
		const legacySingle = extractTabToolInvocations(visibleTabA, untaggedBuffer, 1, 20);
		expect(legacySingle).toHaveLength(1);
		expect(legacySingle[0].target).toContain('legacy-single-tab.ts');
	});
});
