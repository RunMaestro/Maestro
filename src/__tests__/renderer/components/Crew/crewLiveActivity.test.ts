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
import { createMockSession } from '../../../helpers/mockSession';

const T0 = 1_750_000_000_000;

function makeTab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
		agentSessionId: 'agent-sess-1',
		name: 'Main Agent',
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: T0,
		state: 'busy',
		...overrides,
	};
}

function makeSession(tabs: AITab[], overrides: Partial<Session> = {}): Session {
	return createMockSession({
		id: 'sess-1',
		name: 'Crew Core',
		state: 'busy',
		cwd: '/Users/dev/repos/crew-core',
		fullPath: '/Users/dev/repos/crew-core',
		projectRoot: '/Users/dev/repos/crew-core',
		createdAt: T0,
		isGitRepo: true,
		aiTabs: tabs,
		activeTabId: tabs[0]?.id ?? 'tab-1',
		unifiedTabOrder: tabs.map((t) => ({ type: 'ai' as const, id: t.id })),
		...overrides,
	});
}

function makeToolLog(
	id: string,
	timestamp: number,
	text: string,
	input: Record<string, unknown>,
	opts: { status?: string; parentToolUseId?: string } = {}
): AITab['logs'][number] {
	return {
		id,
		timestamp,
		source: 'tool',
		text,
		metadata: {
			...(opts.parentToolUseId ? { parentToolUseId: opts.parentToolUseId } : {}),
			toolState: { status: opts.status ?? 'completed', input },
		},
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
	const baseNode = {
		kind: 'worker' as const,
		status: 'working' as const,
		checksHandles: [] as string[],
		waveNumber: 1,
		layer: 2,
		vvProduced: 1,
		reviewRounds: 0,
		maxReviewRounds: 3,
		lastActivityAtMs: T0,
		clusterId: null,
	};
	return {
		taskId: 'task-1',
		revision: 1,
		generatedAtMs: T0,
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
				...baseNode,
				id: 'node-neckbeard',
				personaId: 'neckbeard',
				displayName: 'NeckBeard',
				role: 'Backend Slice',
				progressPct: 60,
				ownedPaths: ['src/backend/auth'],
				laneIndex: 0,
				tokensTotal: 4000,
				costUsd: 0.04,
			},
			{
				...baseNode,
				id: 'node-cipherpunk',
				personaId: 'cipherpunk',
				displayName: 'CipherPunk',
				role: 'Crypto Slice',
				progressPct: 40,
				ownedPaths: ['src/crypto/envelope.ts'],
				laneIndex: 1,
				tokensTotal: 2500,
				costUsd: 0.03,
			},
		],
		edges: [],
		sequenceSteps: [],
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
	};
}

describe('crewLiveActivity 4-tier persona attribution resolver', () => {
	it('Tier 1 (exact): attributes parentToolUseId child tools exclusively to the spawning persona with zero sibling leakage', () => {
		const tab = makeTab({
			logs: [
				{
					id: 'u-1',
					timestamp: T0,
					source: 'user',
					text: '[CREW-DRAFT preset=custom personas=edgelord,hipster] Audit and polish auth UI.',
				},
				makeToolLog('tool-task_edgelord', T0 + 100, 'Task', {
					role: 'EdgeLord Security Reviewer',
					description: 'Red-team token verification',
					prompt: 'You are EdgeLord. Audit auth flows.',
				}),
				makeToolLog('tool-task_hipster', T0 + 150, 'Subagent', {
					subagent_type: 'hipster',
					description: 'Polish button contrast',
				}),
				makeToolLog(
					'tool-child-edge-1',
					T0 + 200,
					'Grep',
					{ pattern: 'dangerouslySetInnerHTML', path: 'src/' },
					{ parentToolUseId: 'task_edgelord' }
				),
				makeToolLog(
					'tool-child-hip-1',
					T0 + 250,
					'Edit',
					{ file_path: 'src/Button.tsx' },
					{ parentToolUseId: 'tool-task_hipster' }
				),
				makeToolLog('tool-top-shared', T0 + 300, 'Bash', { command: 'git status' }),
			],
		});

		const invocations = extractTabToolInvocations(tab, undefined, 1, 20);
		const byId = new Map(invocations.map((inv) => [inv.id, inv]));

		expect(byId.get('tool-child-edge-1')).toMatchObject({
			personaId: 'edgelord',
			attributionConfidence: 'exact',
			parentToolUseId: 'task_edgelord',
		});
		expect(byId.get('tool-child-hip-1')).toMatchObject({
			personaId: 'hipster',
			attributionConfidence: 'exact',
			parentToolUseId: 'tool-task_hipster',
		});

		// Top-level coordinator command after subagent calls must NOT leak into either child persona
		expect(byId.get('tool-top-shared')).toMatchObject({
			personaId: null,
			attributionConfidence: 'shared_tab',
		});

		// Roster member builder must isolate child tools per persona with zero cross-persona cloning
		const members = buildSessionRosterMembers({
			session: makeSession([tab]),
			thoughtBuffers: {},
			roster: [],
			activeTask: null,
			graph: null,
		});
		expect(
			members.find((m) => m.personaId === 'edgelord')?.toolInvocations.map((i) => i.id)
		).toEqual(['tool-child-edge-1']);
		expect(
			members.find((m) => m.personaId === 'hipster')?.toolInvocations.map((i) => i.id)
		).toEqual(['tool-child-hip-1']);
	});

	it('Tier 2 (exact): resolves SKILL.md reads, wire envelopes, and ownedPaths for built-in and custom personas', () => {
		const customProfile = makeCustomProfile('cipherpunk', 'CipherPunk');
		const graph = makeGraphWithOwnedPaths();

		const tab = makeTab({
			logs: [
				{
					id: 'u-1',
					timestamp: T0,
					source: 'user',
					text: '[CREW-DRAFT preset=custom personas=neckbeard,cipherpunk] Ship crypto and auth.',
				},
				makeToolLog('tool-owned-neckbeard', T0 + 100, 'Edit', {
					file_path: '/Users/dev/repos/crew-core/src/backend/auth/session.ts',
				}),
				makeToolLog('tool-owned-cipherpunk', T0 + 200, 'Edit', {
					file_path: 'src/crypto/envelope.ts',
				}),
				makeToolLog('tool-skill-custom', T0 + 300, 'read_file', {
					Path: '/Users/dev/.gemini/config/plugins/fintech-auditor/skills/fintech-auditor/SKILL.md',
				}),
				makeToolLog('tool-wire-edgelord', T0 + 400, 'Write', {
					file_path: 'board.md',
					content: '[EDGELORD-REPORT] Threat model verified.',
				}),
			],
		});

		const invocations = extractTabToolInvocations(tab, undefined, 1, 20, {
			roster: [customProfile],
			graph,
		});
		const byId = new Map(invocations.map((inv) => [inv.id, inv]));

		expect(byId.get('tool-owned-neckbeard')).toMatchObject({
			personaId: 'neckbeard',
			attributionConfidence: 'exact',
		});
		expect(byId.get('tool-owned-cipherpunk')).toMatchObject({
			personaId: 'cipherpunk',
			attributionConfidence: 'exact',
		});
		// Open-string custom persona SKILL.md resolves cleanly even without being pre-registered
		expect(byId.get('tool-skill-custom')).toMatchObject({
			personaId: 'fintech-auditor',
			attributionConfidence: 'exact',
		});
		expect(byId.get('tool-wire-edgelord')).toMatchObject({
			personaId: 'edgelord',
			attributionConfidence: 'exact',
		});
	});

	it('Tier 3 (inferred): walks tab.logs and ThoughtBuffer chronologically for sequential persona handoffs', () => {
		const tab = makeTab({
			id: 'tab-handoff',
			logs: [
				{
					id: 'u-1',
					timestamp: T0,
					source: 'user',
					text: '/propellerhead decompose this service, then hand off to implementation and UX.',
				},
				makeToolLog('tool-prop-1', T0 + 100, 'Grep', { pattern: 'createRouter' }),
				makeToolLog('tool-nb-skill', T0 + 200, 'read_file', {
					Path: '/Users/dev/.gemini/config/plugins/neckbeard/skills/neckbeard/SKILL.md',
				}),
				makeToolLog('tool-nb-test', T0 + 300, 'Bash', { command: 'npx vitest run' }),
				makeToolLog('tool-hip-edit', T0 + 500, 'Edit', { file_path: 'src/ui/Panel.tsx' }),
			],
		});

		const buffer: ThoughtBuffer = {
			entries: [
				{
					id: 'thought-hip-handoff',
					timestamp: T0 + 400,
					tabId: 'tab-handoff',
					text: 'You are Hipster. Auditing panel layout spacing and contrast.',
				},
				{
					id: 'stream-tool-hip',
					timestamp: T0 + 600,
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

		const byId = new Map(extractTabToolInvocations(tab, buffer, 1, 20).map((inv) => [inv.id, inv]));

		expect(byId.get('tool-prop-1')).toMatchObject({
			personaId: 'propellerhead',
			attributionConfidence: 'inferred',
		});
		expect(byId.get('tool-nb-skill')).toMatchObject({
			personaId: 'neckbeard',
			attributionConfidence: 'exact',
		});
		expect(byId.get('tool-nb-test')).toMatchObject({
			personaId: 'neckbeard',
			attributionConfidence: 'inferred',
		});
		expect(byId.get('tool-hip-edit')).toMatchObject({
			personaId: 'hipster',
			attributionConfidence: 'inferred',
		});
		expect(byId.get('tool-call_hip_2')).toMatchObject({
			personaId: 'hipster',
			attributionConfidence: 'inferred',
		});
	});

	it('Tier 4 (shared_tab): keeps personaId null on ambiguous multi-persona tabs without cloning to roster members', () => {
		const sharedTab = makeTab({
			id: 'tab-shared',
			logs: [
				{
					id: 'u-shared',
					timestamp: T0,
					source: 'user',
					text: '[CREW-DRAFT preset=custom personas=rainmaker,edgelord] Kick off repo inspection.',
				},
				makeToolLog('tool-shared-ls', T0 + 100, 'Bash', { command: 'ls -la' }),
			],
		});

		const invocations = extractTabToolInvocations(sharedTab, undefined, 1, 20);
		expect(invocations).toHaveLength(1);
		expect(invocations[0]).toMatchObject({
			personaId: null,
			attributionConfidence: 'shared_tab',
			parentToolUseId: null,
		});

		const members = buildSessionRosterMembers({
			session: makeSession([sharedTab]),
			thoughtBuffers: {},
			roster: [],
			activeTask: null,
			graph: null,
		});
		const rainmaker = members.find((m) => m.personaId === 'rainmaker');
		const edgelord = members.find((m) => m.personaId === 'edgelord');
		expect(rainmaker?.toolInvocations).toEqual([]);
		expect(edgelord?.toolInvocations).toEqual([]);
	});

	it('extractSessionUnifiedToolInvocations merges across inspectable tabs without cross-persona duplication', () => {
		const tabA = makeTab({
			id: 'tab-a',
			name: 'Backend Tab',
			logs: [
				{
					id: 'u-a',
					timestamp: T0,
					source: 'user',
					text: '[CREW-DRAFT preset=custom personas=rainmaker,edgelord] Inspect',
				},
				makeToolLog('tool-a-1', T0 + 100, 'Bash', { command: 'git status' }),
			],
		});
		const tabB = makeTab({
			id: 'tab-b',
			name: 'Frontend Tab',
			logs: [
				{ id: 'u-b', timestamp: T0 + 150, source: 'user', text: '/hipster review component' },
				makeToolLog('tool-b-1', T0 + 200, 'Read', { file_path: 'src/Card.tsx' }),
			],
		});
		const hiddenIdleTab = makeTab({
			id: 'tab-hidden',
			name: 'Hidden Idle',
			hidden: true,
			state: 'idle',
			logs: [makeToolLog('tool-hidden', T0 + 250, 'Bash', { command: 'echo hidden' })],
		});

		const unified = extractSessionUnifiedToolInvocations({
			session: makeSession([tabA, tabB, hiddenIdleTab]),
			thoughtBuffers: {},
		});

		expect(unified.map((u) => u.id)).toEqual(['tool-a-1', 'tool-b-1']);
		expect(unified[0]).toMatchObject({
			personaId: null,
			attributionConfidence: 'shared_tab',
			tabId: 'tab-a',
		});
		expect(unified[1]).toMatchObject({
			personaId: 'hipster',
			attributionConfidence: 'inferred',
			tabId: 'tab-b',
		});
	});
});

describe('extractSessionPromptRuns edge cases (AUDIT-04-01)', () => {
	it('eliminates adjacent-turn -1500ms tool cross-contamination for both log tools and stream tools', () => {
		const tab = makeTab({
			id: 'tab-adjacent',
			logs: [
				{ id: 'u-1', timestamp: T0, source: 'user', text: 'First prompt turn' },
				makeToolLog('tool-turn-1', T0 + 4_500, 'Read', { file_path: 'src/turn1.ts' }),
				{ id: 'u-2', timestamp: T0 + 5_000, source: 'user', text: 'Second prompt turn' },
				makeToolLog('tool-turn-2', T0 + 5_300, 'Edit', { file_path: 'src/turn2.ts' }),
			],
		});

		const buffer: ThoughtBuffer = {
			entries: [
				{
					id: 'stream-turn-1',
					timestamp: T0 + 4_600, // 400ms before Turn 2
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
					timestamp: T0 + 5_400,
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
		const runs = extractSessionPromptRuns({ session, thoughtBuffers: { [session.id]: buffer } });

		expect(runs).toHaveLength(2);
		const turn1 = runs.find((r) => r.promptText === 'First prompt turn');
		const turn2 = runs.find((r) => r.promptText === 'Second prompt turn');
		expect(turn1?.toolInvocations.map((i) => i.id)).toEqual(['tool-turn-1', 'tool-stream_t1']);
		expect(turn2?.toolInvocations.map((i) => i.id)).toEqual(['tool-turn-2', 'tool-stream_t2']);
	});

	it('preserves epoch 0 timestamps without falsy coercion or dropping stream tools', () => {
		const tab = makeTab({
			id: 'tab-epoch-zero',
			state: 'idle',
			createdAt: 999_999,
			thinkingStartTime: 888_888,
			logs: [
				{ id: 'u-epoch-0', timestamp: 0, source: 'user', text: 'Epoch zero prompt' },
				makeToolLog('tool-epoch-0', 0, 'Read', { file_path: 'src/epoch.ts' }),
				{ id: 'u-later', timestamp: 5_000, source: 'user', text: 'Later prompt' },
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
		const runs = extractSessionPromptRuns({ session, thoughtBuffers: { [session.id]: buffer } });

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
			createdAt: 777_777,
			thinkingStartTime: 0,
			logs: [],
		});
		const bareRuns = extractSessionPromptRuns({
			session: makeSession([bareZeroTab]),
			thoughtBuffers: {},
		});
		expect(bareRuns).toHaveLength(1);
		expect(bareRuns[0].startedAtMs).toBe(0);
	});

	it('retains tools on older prompt turns even when tab.logs exceeds the 120/200 tail window and 80-tool global cap', () => {
		const logs: AITab['logs'] = [
			{ id: 'u-old', timestamp: T0, source: 'user', text: 'Early historical prompt turn' },
			makeToolLog('tool-old-1', T0 + 100, 'Read', { file_path: 'src/early-a.ts' }),
			makeToolLog('tool-old-2', T0 + 200, 'Edit', { file_path: 'src/early-b.ts' }),
			{ id: 'u-mid', timestamp: T0 + 10_000, source: 'user', text: 'Middle heavy turn' },
		];

		for (let i = 0; i < 130; i += 1) {
			logs.push(
				i % 2 === 0
					? makeToolLog(`mid-log-${i}`, T0 + 10_100 + i * 10, 'Grep', { pattern: `mid_${i}` })
					: { id: `mid-log-${i}`, timestamp: T0 + 10_100 + i * 10, source: 'ai', text: `Note ${i}` }
			);
		}

		logs.push({ id: 'u-latest', timestamp: T0 + 50_000, source: 'user', text: 'Latest busy turn' });
		for (let i = 0; i < 110; i += 1) {
			logs.push(
				makeToolLog(`latest-tool-${i}`, T0 + 50_100 + i * 10, 'Bash', { command: `echo step ${i}` })
			);
		}

		const runs = extractSessionPromptRuns({
			session: makeSession([makeTab({ id: 'tab-deep-history', logs })]),
			thoughtBuffers: {},
		});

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
		const fullLogs: AITab['logs'] = [
			{ id: 'u-1', timestamp: T0, source: 'user', text: 'Rotate me out first' },
			{ id: 'u-2', timestamp: T0 + 10_000, source: 'user', text: 'Keep selected across rotation' },
			{ id: 'u-3', timestamp: T0 + 20_000, source: 'user', text: 'Newest prompt turn' },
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

		const rotatedRuns = extractSessionPromptRuns({
			session: makeSession([makeTab({ id: 'tab-rot', state: 'idle', logs: fullLogs.slice(1) })], {
				state: 'idle',
			}),
			thoughtBuffers: {},
		});
		const selectedAfter = rotatedRuns.find((r) => r.promptText === 'Keep selected across rotation');
		expect(selectedAfter?.id).toBe(selectedBefore!.id);
		expect(selectedAfter?.turnIndex).toBe(1);

		const duplicateRuns = extractSessionPromptRuns({
			session: makeSession(
				[
					makeTab({
						id: 'tab-dup',
						state: 'idle',
						logs: [
							{ id: 'u-d1', timestamp: T0, source: 'user', text: 'Retry build' },
							{ id: 'u-d2', timestamp: T0, source: 'user', text: 'Retry build' },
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
		const idleActiveTab = makeTab({
			id: 'tab-active-idle',
			name: 'Idle Active Tab',
			state: 'idle',
			logs: [
				{
					id: 'u-idle',
					timestamp: T0 + 20_000, // Newer timestamp than the busy background tab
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
				{ id: 'u-bg-old', timestamp: T0, source: 'user', text: 'Earlier turn on busy tab' },
				{
					id: 'u-bg-live',
					timestamp: T0 + 10_000,
					source: 'user',
					text: 'Currently running background task',
				},
			],
		});

		const runs = extractSessionPromptRuns({
			session: makeSession([idleActiveTab, busyBackgroundTab], {
				state: 'busy',
				activeTabId: 'tab-active-idle',
			}),
			thoughtBuffers: {},
		});
		expect(runs).toHaveLength(3);

		// Live run from busyBackgroundTab sorts first even though idleActiveTab has a newer timestamp
		expect(runs[0]).toMatchObject({
			tabId: 'tab-bg-busy',
			promptText: 'Currently running background task',
			isLive: true,
		});
		expect(runs.find((r) => r.tabId === 'tab-active-idle')?.isLive).toBe(false);
		expect(runs.find((r) => r.promptText === 'Earlier turn on busy tab')?.isLive).toBe(false);
	});

	it('partitions 1,600+ prompt/tool pairs and stream-only tools in a single O(P + T) pass per tab', () => {
		const pairCount = 1_600;
		const logs: AITab['logs'] = [];
		for (let i = 0; i < pairCount; i += 1) {
			const promptTs = T0 + i * 10_000;
			logs.push({ id: `u-perf-${i}`, timestamp: promptTs, source: 'user', text: `Prompt #${i}` });
			logs.push(
				makeToolLog(`tool-perf-${i}`, promptTs + 500, 'Read', { file_path: `src/module-${i}.ts` })
			);
		}

		const buffer: ThoughtBuffer = {
			entries: [
				{
					id: 'stream-early-slack',
					timestamp: T0 - 1_000,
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
					timestamp: T0 + 800 * 10_000 + 2_000,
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
					timestamp: T0 + (pairCount - 1) * 10_000 + 3_000,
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

		const session = makeSession([makeTab({ id: 'tab-perf', logs })]);
		const startMs = performance.now();
		const runs = extractSessionPromptRuns({
			session,
			thoughtBuffers: { [session.id]: buffer },
			maxPrompts: pairCount + 10,
		});
		const elapsedMs = performance.now() - startMs;

		expect(runs).toHaveLength(pairCount);
		expect(elapsedMs).toBeLessThan(1_500);

		const byTurnIndex = new Map(runs.map((run) => [run.turnIndex, run]));
		for (let i = 0; i < pairCount; i += 1) {
			const ids = byTurnIndex.get(i + 1)?.toolInvocations.map((inv) => inv.id);
			if (i === 0) expect(ids).toEqual(['tool-call_stream_0', 'tool-perf-0']);
			else if (i === 800) expect(ids).toEqual(['tool-perf-800', 'tool-call_stream_800']);
			else if (i === pairCount - 1)
				expect(ids).toEqual([`tool-perf-${pairCount - 1}`, 'tool-call_stream_last']);
			else expect(ids).toEqual([`tool-perf-${i}`]);
		}
	});

	it('never leaks another hidden idle tab tagged stream events into a tab with zero stream entries while keeping legacy untagged fallback', () => {
		const visibleTabA = makeTab({ id: 'tab-a', name: 'Tab A', state: 'idle', hidden: false });
		const hiddenIdleTabB = makeTab({ id: 'tab-b', name: 'Tab B', state: 'idle', hidden: true });
		const session = makeSession([visibleTabA, hiddenIdleTabB], {
			state: 'idle',
			activeTabId: 'tab-a',
		});

		const taggedBuffer: ThoughtBuffer = {
			entries: [
				{
					id: 'evt-b-1',
					timestamp: T0 + 1000,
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

		expect(
			extractSessionUnifiedToolInvocations({
				session,
				thoughtBuffers: { [session.id]: taggedBuffer },
			})
		).toEqual([]);
		expect(extractTabToolInvocations(visibleTabA, taggedBuffer, 1, 20)).toEqual([]);

		const untaggedBuffer: ThoughtBuffer = {
			entries: [
				{
					id: 'evt-legacy-1',
					timestamp: T0 + 2000,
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
