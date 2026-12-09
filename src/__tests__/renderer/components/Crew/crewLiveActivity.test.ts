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
