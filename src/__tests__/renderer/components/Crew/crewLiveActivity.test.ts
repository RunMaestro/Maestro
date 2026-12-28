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

const makeTab = (overrides: Partial<AITab> = {}): AITab => ({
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
});

const makeSession = (tabs: AITab[], overrides: Partial<Session> = {}): Session =>
	createMockSession({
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

const makeStreamTool = (
	id: string,
	timestamp: number,
	toolCallId: string,
	name: string,
	verb: string,
	target: string,
	opts: { tabId?: string; status?: 'completed' | 'running' } = {}
): ThoughtBuffer['entries'][number] => ({
	id,
	timestamp,
	...(opts.tabId ? { tabId: opts.tabId } : {}),
	tool: {
		name,
		toolCallId,
		status: opts.status ?? 'completed',
		label: { verb, target, targetIsCode: true },
	},
});

const makeCustomProfile = (id: string, displayName: string): CrewPersonaProfile => ({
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
});

const makeGraphWithOwnedPaths = (): CrewGraphModel => {
	const base = {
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
		boardAuditGates: { disjointOwnership: 'pass', verified1to4: 'pass', idempotentBoard: 'pass' },
		segments: [],
		edges: [],
		sequenceSteps: [],
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
		nodes: [
			{
				...base,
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
				...base,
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
	};
};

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

		const byId = new Map(
			extractTabToolInvocations(tab, undefined, 1, 20).map((inv) => [inv.id, inv])
		);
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
		expect(byId.get('tool-top-shared')).toMatchObject({
			personaId: null,
			attributionConfidence: 'shared_tab',
		});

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
			roster: [makeCustomProfile('cipherpunk', 'CipherPunk')],
			graph: makeGraphWithOwnedPaths(),
		});
		const byId = new Map(invocations.map((inv) => [inv.id, inv]));
		const expected: Array<[string, string]> = [
			['tool-owned-neckbeard', 'neckbeard'],
			['tool-owned-cipherpunk', 'cipherpunk'],
			['tool-skill-custom', 'fintech-auditor'],
			['tool-wire-edgelord', 'edgelord'],
		];
		for (const [id, personaId] of expected) {
			expect(byId.get(id)).toMatchObject({ personaId, attributionConfidence: 'exact' });
		}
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
				makeStreamTool(
					'stream-tool-hip',
					T0 + 600,
					'call_hip_2',
					'Bash',
					'Running',
					'bun run lint',
					{ tabId: 'tab-handoff' }
				),
			],
			trimmed: false,
		};

		const byId = new Map(extractTabToolInvocations(tab, buffer, 1, 20).map((inv) => [inv.id, inv]));
		const expected: Array<[string, string, 'exact' | 'inferred']> = [
			['tool-prop-1', 'propellerhead', 'inferred'],
			['tool-nb-skill', 'neckbeard', 'exact'],
			['tool-nb-test', 'neckbeard', 'inferred'],
			['tool-hip-edit', 'hipster', 'inferred'],
			['tool-call_hip_2', 'hipster', 'inferred'],
		];
		for (const [id, personaId, attributionConfidence] of expected) {
			expect(byId.get(id)).toMatchObject({ personaId, attributionConfidence });
		}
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
		expect(members.find((m) => m.personaId === 'rainmaker')?.toolInvocations).toEqual([]);
		expect(members.find((m) => m.personaId === 'edgelord')?.toolInvocations).toEqual([]);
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
				makeStreamTool(
					'stream-turn-1',
					T0 + 4_600,
					'stream_t1',
					'Bash',
					'Running',
					'npm run lint',
					{ tabId: 'tab-adjacent' }
				),
				makeStreamTool(
					'stream-turn-2',
					T0 + 5_400,
					'stream_t2',
					'Bash',
					'Running',
					'npx vitest run',
					{ tabId: 'tab-adjacent', status: 'running' }
				),
			],
			trimmed: false,
		};

		const session = makeSession([tab]);
		const runs = extractSessionPromptRuns({ session, thoughtBuffers: { [session.id]: buffer } });
		expect(runs).toHaveLength(2);
		expect(
			runs.find((r) => r.promptText === 'First prompt turn')?.toolInvocations.map((i) => i.id)
		).toEqual(['tool-turn-1', 'tool-stream_t1']);
		expect(
			runs.find((r) => r.promptText === 'Second prompt turn')?.toolInvocations.map((i) => i.id)
		).toEqual(['tool-turn-2', 'tool-stream_t2']);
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
				makeStreamTool('stream-epoch-0', 0, 'call_epoch_0', 'Grep', 'Searching', 'epochZero', {
					tabId: 'tab-epoch-zero',
				}),
			],
			trimmed: false,
		};

		const session = makeSession([tab], { state: 'idle' });
		const runs = extractSessionPromptRuns({ session, thoughtBuffers: { [session.id]: buffer } });
		const epochRun = runs.find((r) => r.promptText === 'Epoch zero prompt');
		expect(epochRun).toMatchObject({ startedAtMs: 0, endedAtMs: 5_000 });
		expect(epochRun!.toolInvocations.map((i) => i.id)).toEqual([
			'tool-epoch-0',
			'tool-call_epoch_0',
		]);

		const bareRuns = extractSessionPromptRuns({
			session: makeSession([
				makeTab({ id: 'tab-bare-zero', createdAt: 777_777, thinkingStartTime: 0, logs: [] }),
			]),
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
			...Array.from({ length: 130 }, (_, i) =>
				i % 2 === 0
					? makeToolLog(`mid-log-${i}`, T0 + 10_100 + i * 10, 'Grep', { pattern: `mid_${i}` })
					: {
							id: `mid-log-${i}`,
							timestamp: T0 + 10_100 + i * 10,
							source: 'ai' as const,
							text: `Note ${i}`,
						}
			),
			{ id: 'u-latest', timestamp: T0 + 50_000, source: 'user', text: 'Latest busy turn' },
			...Array.from({ length: 110 }, (_, i) =>
				makeToolLog(`latest-tool-${i}`, T0 + 50_100 + i * 10, 'Bash', { command: `echo step ${i}` })
			),
		];

		const runs = extractSessionPromptRuns({
			session: makeSession([makeTab({ id: 'tab-deep-history', logs })]),
			thoughtBuffers: {},
		});
		expect(runs).toHaveLength(3);
		expect(
			runs
				.find((r) => r.promptText === 'Early historical prompt turn')
				?.toolInvocations.map((i) => i.id)
		).toEqual(['tool-old-1', 'tool-old-2']);
		expect(runs.find((r) => r.promptText === 'Middle heavy turn')?.toolInvocations).toHaveLength(
			65
		);
		const latestRun = runs.find((r) => r.promptText === 'Latest busy turn')!;
		expect(latestRun.toolInvocations).toHaveLength(80);
		expect(latestRun.toolInvocations[0].id).toBe('latest-tool-30');
		expect(latestRun.toolInvocations[79].id).toBe('latest-tool-109');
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
		const selectedBefore = beforeRuns.find(
			(r) => r.promptText === 'Keep selected across rotation'
		)!;
		expect(selectedBefore.id).not.toBe('prompt:sess-1:tab-rot:2');

		const rotatedRuns = extractSessionPromptRuns({
			session: makeSession([makeTab({ id: 'tab-rot', state: 'idle', logs: fullLogs.slice(1) })], {
				state: 'idle',
			}),
			thoughtBuffers: {},
		});
		expect(rotatedRuns.find((r) => r.promptText === 'Keep selected across rotation')).toMatchObject(
			{
				id: selectedBefore.id,
				turnIndex: 1,
			}
		);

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
					timestamp: T0 + 20_000,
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
				makeStreamTool(
					'stream-early-slack',
					T0 - 1_000,
					'call_stream_0',
					'Grep',
					'Searching',
					'turnZeroStream',
					{ tabId: 'tab-perf' }
				),
				makeStreamTool(
					'stream-mid',
					T0 + 800 * 10_000 + 2_000,
					'call_stream_800',
					'Grep',
					'Searching',
					'turnMidStream',
					{ tabId: 'tab-perf' }
				),
				makeStreamTool(
					'stream-last',
					T0 + (pairCount - 1) * 10_000 + 3_000,
					'call_stream_last',
					'Grep',
					'Searching',
					'turnLastStream',
					{ tabId: 'tab-perf', status: 'running' }
				),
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
		expect(runs).toHaveLength(pairCount);
		expect(performance.now() - startMs).toBeLessThan(1_500);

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
				makeStreamTool('evt-b-1', T0 + 1000, 'call_b_1', 'Read', 'Reading', 'secret-from-b.ts', {
					tabId: 'tab-b',
				}),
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
				makeStreamTool(
					'evt-legacy-1',
					T0 + 2000,
					'call_legacy_1',
					'Read',
					'Reading',
					'legacy-single-tab.ts'
				),
			],
			trimmed: false,
		};
		const legacySingle = extractTabToolInvocations(visibleTabA, untaggedBuffer, 1, 20);
		expect(legacySingle).toHaveLength(1);
		expect(legacySingle[0].target).toContain('legacy-single-tab.ts');
	});
});
