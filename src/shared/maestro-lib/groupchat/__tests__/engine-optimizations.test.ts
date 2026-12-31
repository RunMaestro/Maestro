import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGroupChatEngine } from '../router';
import { appendToLog, clearLogCache, readLog } from '../log';
import type {
	GroupChat,
	GroupChatLauncher,
	GroupChatParticipant,
	GroupChatSessionInfo,
	GroupChatSpawn,
} from '../types';
import type { AgentConfig } from '../../providers/definitions';
import { createGroupChatTurnMetrics } from '../turn-metrics';
import { createSleepTracker } from '../../../sleepTracking';

const TEST_CHAT_ID = '550e8400-e29b-41d4-a716-446655440000';

const claudeAgent: AgentConfig = {
	id: 'claude-code',
	name: 'Claude Code',
	command: 'claude',
	binaryName: 'claude',
	args: ['--print'],
	resumeArgs: (id: string) => ['--resume', id],
	available: true,
	capabilities: {},
} as unknown as AgentConfig;

describe('group chat engine performance optimizations', () => {
	let tempDir: string;
	let chat: GroupChat;
	let spawns: GroupChatSpawn[];
	let sessions: GroupChatSessionInfo[];
	let startOverride: ((spawn: GroupChatSpawn) => Promise<{ pid: number; success: boolean }>) | null;

	function buildEngine() {
		const emittedSessionChanges: Array<{ id: string; sid: string }> = [];
		const engine = createGroupChatEngine({
			store: {
				loadGroupChat: async (id) => (id === chat.id ? structuredClone(chat) : null),
				updateGroupChat: async (_id, updates) => {
					chat = { ...chat, ...updates };
					return structuredClone(chat);
				},
				updateParticipant: async (_id, name, updates) => {
					chat.participants = chat.participants.map((p) =>
						p.name === name ? { ...p, ...updates } : p
					);
					return structuredClone(chat);
				},
				addParticipantToChat: async (_id, participant) => {
					chat.participants = [...chat.participants, participant];
					return structuredClone(chat);
				},
				removeParticipantFromChatWithResult: async (_id, name) => {
					const removed = chat.participants.some((p) => p.name === name);
					chat.participants = chat.participants.filter((p) => p.name !== name);
					return { chat: structuredClone(chat), removed };
				},
				getParticipant: async (_id, name) => chat.participants.find((p) => p.name === name),
				addGroupChatHistoryEntry: async (_id, entry) => ({ ...entry, id: 'h-1' }),
				getGroupChatDir: () => tempDir,
				loadWorkflowRun: async () => null,
				saveWorkflowRun: async () => {},
				writeWorkflowArtifact: async () => path.join(tempDir, 'artifact.md'),
				clearWorkflowArtifacts: async () => {},
			},
			events: {
				message: vi.fn(),
				stateChange: vi.fn(),
				participantsChanged: vi.fn(),
				moderatorUsage: vi.fn(),
				historyEntry: vi.fn(),
				participantState: vi.fn(),
				moderatorSessionIdChanged: (id, sid) => emittedSessionChanges.push({ id, sid }),
				autoRunTriggered: vi.fn(),
				autoRunBatchComplete: vi.fn(),
				participantLiveOutput: vi.fn(),
			},
			agents: {
				list: () => sessions,
				providerConfig: () => ({}),
				providerEnvVars: () => undefined,
				conductorProfile: () => '',
				sshStore: () => null,
			},
			prompts: {
				get: (id) => {
					if (id === 'group-chat-moderator-system') return 'MODERATOR_FULL_SYSTEM_PROMPT';
					if (id === 'group-chat-moderator-synthesis') return 'MODERATOR_FULL_SYNTHESIS_PROMPT';
					if (id === 'group-chat-workflow-planning') return 'WORKFLOW_PLANNING_SCHEMA';
					if (id === 'group-chat-participant-continuation') {
						return [
							'## Recent Chat History:',
							'{{HISTORY_CONTEXT}}',
							'## Moderator Request:',
							'{{MESSAGE}}',
							'',
							'## Auto Run Document Format',
							'Checkbox rules',
							'',
							'## Running Auto Run Documents and Playbooks',
							'CLI commands',
						].join('\n');
					}
					return 'PARTICIPANT_REQUEST\n{{HISTORY_CONTEXT}}\n{{MESSAGE}}';
				},
			},
			power: { block: vi.fn(), unblock: vi.fn() },
			metrics: (() => {
				const tracker = createSleepTracker();
				return createGroupChatTurnMetrics({
					spans: { begin: tracker.beginSpan, elapsedMs: tracker.elapsedMs },
				});
			})(),
		});

		const launcher: GroupChatLauncher = {
			runner: {
				start: async (spawn) => {
					spawns.push(spawn);
					if (startOverride) return startOverride(spawn);
					return { pid: 100 + spawns.length, success: true };
				},
				stop: vi.fn(),
			},
			resolveAgent: async () => claudeAgent,
		};

		return { engine, launcher, emittedSessionChanges };
	}

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-gc-perf-'));
		clearLogCache();
		spawns = [];
		startOverride = null;
		const pA: GroupChatParticipant = {
			name: 'Backend',
			agentId: 'claude-code',
			sessionId: 'p-backend',
			sourceSessionId: '11111111-1111-4111-8111-111111111111',
			agentSessionId: 'backend-sess-1',
			addedAt: 1,
		};
		const pB: GroupChatParticipant = {
			name: 'Frontend',
			agentId: 'claude-code',
			sessionId: 'p-frontend',
			sourceSessionId: '22222222-2222-4222-8222-222222222222',
			agentSessionId: 'frontend-sess-1',
			addedAt: 1,
		};
		sessions = [
			{
				id: '11111111-1111-4111-8111-111111111111',
				name: 'Backend',
				toolType: 'claude-code',
				cwd: tempDir,
				isBusy: false,
			},
			{
				id: '22222222-2222-4222-8222-222222222222',
				name: 'Frontend',
				toolType: 'claude-code',
				cwd: tempDir,
				isBusy: false,
			},
		];
		chat = {
			id: TEST_CHAT_ID,
			name: 'Perf Room',
			createdAt: 1,
			updatedAt: 1,
			moderatorAgentId: 'claude-code',
			moderatorSessionId: `group-chat-${TEST_CHAT_ID}-moderator`,
			participants: [pA, pB],
			logPath: path.join(tempDir, 'chat.log'),
			imagesDir: path.join(tempDir, 'images'),
		};
	});

	afterEach(async () => {
		clearLogCache();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it('resumes moderatorAgentSessionId with compact delta prompts on follow-up routing and synthesis turns', async () => {
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);

		// Turn 1: fresh moderator (no moderatorAgentSessionId yet) -> full system prompt, no --resume
		await engine.routeUserMessage(chat.id, 'First question', launcher);
		expect(spawns).toHaveLength(1);
		expect(spawns[0].isResume).toBeUndefined();
		expect(spawns[0].args).not.toContain('--resume');
		expect(spawns[0].prompt).toContain('MODERATOR_FULL_SYSTEM_PROMPT');
		expect(spawns[0].prompt).toContain('WORKFLOW_PLANNING_SCHEMA');

		// Provider announces moderator session id
		await engine.sessionAnnounced(spawns[0].processId, 'mod-sess-42');
		expect(chat.moderatorAgentSessionId).toBe('mod-sess-42');

		// Turn 2: resumed moderator -> passes --resume mod-sess-42 and compact delta prompt
		await engine.routeUserMessage(chat.id, 'Second question', launcher);
		expect(spawns).toHaveLength(2);
		expect(spawns[1].isResume).toBe(true);
		expect(spawns[1].resumeProviderSessionId).toBe('mod-sess-42');
		expect(spawns[1].args).toContain('--resume');
		expect(spawns[1].args).toContain('mod-sess-42');
		expect(spawns[1].prompt).not.toContain('MODERATOR_FULL_SYSTEM_PROMPT');
		expect(spawns[1].prompt).not.toContain('WORKFLOW_PLANNING_SCHEMA');
		expect(spawns[1].prompt).toContain('## Required Routing Protocol');
		expect(spawns[1].prompt).toContain('Second question');
		expect(spawns[1].prompt).not.toContain('First question');

		// Synthesis turn also resumes moderator session with delta-only responses
		await engine.routeAgentResponse(chat.id, 'Backend', 'Backend fixed the issue.');
		await engine.spawnModeratorSynthesis(chat.id, launcher);
		expect(spawns).toHaveLength(3);
		expect(spawns[2].isResume).toBe(true);
		expect(spawns[2].args).toContain('mod-sess-42');
		expect(spawns[2].prompt).toContain('Backend fixed the issue.');
		expect(spawns[2].prompt).not.toContain('MODERATOR_FULL_SYSTEM_PROMPT');
		expect(spawns[2].prompt).not.toContain('First question');
	});

	it('recovers automatically when a resumed moderator session returns session_not_found', async () => {
		const { engine, launcher, emittedSessionChanges } = buildEngine();
		chat.moderatorAgentSessionId = 'stale-mod-sess';
		await engine.spawnModerator(chat);

		await engine.routeUserMessage(chat.id, 'Please help', launcher);
		expect(spawns).toHaveLength(1);
		expect(spawns[0].isResume).toBe(true);

		// Simulate provider returning session_not_found for the resumed moderator turn
		await engine.turnEnded(
			{
				processId: spawns[0].processId,
				text: '',
				rawOutput: 'Error: No conversation found with session ID: stale-mod-sess',
				exitCode: 1,
			},
			launcher
		);

		expect(chat.moderatorAgentSessionId).toBeUndefined();
		expect(spawns).toHaveLength(2);
		expect(spawns[1].processId).toContain('-recovery-');
		expect(spawns[1].isResume).toBeUndefined();
		expect(spawns[1].args).not.toContain('--resume');
		expect(spawns[1].prompt).toContain('MODERATOR_FULL_SYSTEM_PROMPT');

		// Recovery turn announcing a new session id persists it via REGEX_MODERATOR_SESSION_TIMESTAMP
		await engine.sessionAnnounced(spawns[1].processId, 'fresh-mod-sess-99');
		expect(chat.moderatorAgentSessionId).toBe('fresh-mod-sess-99');
		expect(emittedSessionChanges).toContainEqual({ id: chat.id, sid: 'fresh-mod-sess-99' });
	});

	it('spawns multiple participants concurrently via Promise.allSettled and slices tasks per agent', async () => {
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);

		// Barrier proves Backend and Frontend enter launcher.runner.start concurrently:
		// a serial for-await loop would deadlock waiting for Backend before Frontend ever starts.
		let entered = 0;
		let releaseBarrier!: () => void;
		const barrier = new Promise<void>((resolve) => {
			releaseBarrier = resolve;
		});
		startOverride = async () => {
			entered++;
			if (entered === 2) releaseBarrier();
			await barrier;
			return { pid: 200 + entered, success: true };
		};

		const handoff = [
			'Shared context: Release 3.0 prep.',
			'@Backend fix the auth token expiry check.',
			'@Frontend update the login modal button.',
		].join('\n\n');

		await engine.routeModeratorResponse(chat.id, handoff, launcher);
		expect(spawns).toHaveLength(2);

		const backendSpawn = spawns.find((s) => s.debugLabel?.includes('Backend'))!;
		const frontendSpawn = spawns.find((s) => s.debugLabel?.includes('Frontend'))!;
		expect(backendSpawn.prompt).toContain('Shared context: Release 3.0 prep.');
		expect(backendSpawn.prompt).toContain('auth token expiry check');
		expect(backendSpawn.prompt).not.toContain('login modal button');
		// Unused Auto Run boilerplate stripped for resumed participant without autoRunFolderPath
		expect(backendSpawn.prompt).not.toContain('Auto Run Document Format');

		expect(frontendSpawn.prompt).toContain('Shared context: Release 3.0 prep.');
		expect(frontendSpawn.prompt).toContain('login modal button');
		expect(frontendSpawn.prompt).not.toContain('auth token expiry check');
	});

	it('wakes a queued busy-agent delegation immediately on notifyAgentIdle without waiting 5s', async () => {
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);
		sessions[0].isBusy = true;

		await engine.routeModeratorResponse(chat.id, '@Backend run checks when free', launcher);
		expect(spawns).toHaveLength(0);

		const t0 = Date.now();
		sessions[0].isBusy = false;
		engine.notifyAgentIdle();

		// Wait briefly for the queued delivery microtasks to resolve
		await vi.waitFor(() => {
			expect(spawns).toHaveLength(1);
		});
		const elapsedMs = Date.now() - t0;
		expect(elapsedMs).toBeLessThan(1500);
	});

	it('caches parsed chat.log across reads and invalidates on external modification', async () => {
		const logPath = path.join(tempDir, 'cached.log');
		await appendToLog(logPath, 'user', 'hello');
		const first = await readLog(logPath);
		expect(first).toHaveLength(1);

		// Incremental append updates cache without full reparse
		await appendToLog(logPath, 'moderator', 'world');
		const second = await readLog(logPath);
		expect(second.map((m) => m.content)).toEqual(['hello', 'world']);

		// External write changes size/mtime -> cache automatically invalidates
		await fs.writeFile(logPath, '2026-01-01T00:00:00.000Z|system|external edit\n', 'utf-8');
		const third = await readLog(logPath);
		expect(third.map((m) => m.content)).toEqual(['external edit']);
	});
});
