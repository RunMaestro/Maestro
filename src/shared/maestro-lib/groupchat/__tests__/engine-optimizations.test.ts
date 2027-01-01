import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGroupChatEngine } from '../router';
import { createGroupChatStore } from '../storage';
import { appendToLog, clearLogCache, readLog } from '../log';
import { setMaestroLibErrorReporter } from '../../host';
import { createKeyedWriteQueue } from '../../../keyedWriteQueue';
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
	let historyWriteOverride:
		| ((entry: { participantName: string; type: string }) => Promise<void>)
		| null;
	let loadOverride: ((id: string) => Promise<GroupChat | null>) | null;

	function buildEngine() {
		const emittedSessionChanges: Array<{ id: string; sid: string }> = [];
		const stateChanges: Array<{ id: string; state: string }> = [];
		const powerUnblock = vi.fn();
		const engine = createGroupChatEngine({
			store: {
				loadGroupChat: async (id) => {
					if (loadOverride) return loadOverride(id);
					return id === chat.id ? structuredClone(chat) : null;
				},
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
				addGroupChatHistoryEntry: async (_id, entry) => {
					if (historyWriteOverride) await historyWriteOverride(entry);
					return { ...entry, id: 'h-1' };
				},
				getGroupChatDir: () => tempDir,
				loadWorkflowRun: async () => null,
				saveWorkflowRun: async () => {},
				writeWorkflowArtifact: async () => path.join(tempDir, 'artifact.md'),
				clearWorkflowArtifacts: async () => {},
			},
			events: {
				message: vi.fn(),
				stateChange: (id, state) => stateChanges.push({ id, state }),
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
			power: { block: vi.fn(), unblock: powerUnblock },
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

		return { engine, launcher, emittedSessionChanges, stateChanges, powerUnblock };
	}

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-gc-perf-'));
		clearLogCache();
		spawns = [];
		startOverride = null;
		historyWriteOverride = null;
		loadOverride = null;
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

		// Provider announces moderator session id and confirms Turn 1 completion
		await engine.sessionAnnounced(spawns[0].processId, 'mod-sess-42');
		expect(chat.moderatorAgentSessionId).toBe('mod-sess-42');
		await engine.turnEnded(
			{ processId: spawns[0].processId, text: 'Answered turn 1.', exitCode: 0 },
			launcher
		);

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
		await engine.turnEnded(
			{ processId: spawns[1].processId, text: 'Answered turn 2.', exitCode: 0 },
			launcher
		);

		// First synthesis turn resumes moderator session with delta-only responses AND delivers the configured synthesis prompt
		await engine.routeAgentResponse(chat.id, 'Backend', 'Backend fixed the issue.');
		await engine.spawnModeratorSynthesis(chat.id, launcher);
		expect(spawns).toHaveLength(3);
		expect(spawns[2].isResume).toBe(true);
		expect(spawns[2].args).toContain('mod-sess-42');
		expect(spawns[2].prompt).toContain('Backend fixed the issue.');
		expect(spawns[2].prompt).toContain('MODERATOR_FULL_SYNTHESIS_PROMPT');
		expect(spawns[2].prompt).not.toContain('MODERATOR_FULL_SYSTEM_PROMPT');
		expect(spawns[2].prompt).not.toContain('First question');
		await engine.turnEnded(
			{ processId: spawns[2].processId, text: 'Synthesized round 1.', exitCode: 0 },
			launcher
		);

		// Second synthesis turn on the same session omits the already-sent synthesis prompt
		await engine.routeAgentResponse(chat.id, 'Backend', 'Follow-up check green.');
		await engine.spawnModeratorSynthesis(chat.id, launcher);
		expect(spawns).toHaveLength(4);
		expect(spawns[3].prompt).toContain('Follow-up check green.');
		expect(spawns[3].prompt).not.toContain('MODERATOR_FULL_SYNTHESIS_PROMPT');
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

	it('spawns multiple participants concurrently via Promise.allSettled with full handoff and per-agent focus line', async () => {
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
		expect(backendSpawn.prompt).toContain('Focus on the request addressed to @Backend below');
		expect(backendSpawn.prompt).toContain(handoff);
		// Unused Auto Run boilerplate stripped for resumed participant without autoRunFolderPath
		expect(backendSpawn.prompt).not.toContain('Auto Run Document Format');

		expect(frontendSpawn.prompt).toContain('Focus on the request addressed to @Frontend below');
		expect(frontendSpawn.prompt).toContain(handoff);
	});

	it('preserves literal $$, $&, and template placeholder tokens verbatim inside participant handoffs', async () => {
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);

		const handoff =
			'@Backend keep literal $$, $&, and {{READ_ONLY_INSTRUCTION}} untouched.\n\n@Frontend verify rendering.';
		await engine.routeModeratorResponse(chat.id, handoff, launcher);
		expect(spawns).toHaveLength(2);
		const backendSpawn = spawns.find((s) => s.debugLabel?.includes('Backend'))!;
		expect(backendSpawn.prompt).toContain(handoff);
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

	it('returns cloned message objects from readLog so caller mutations never corrupt cached image filenames', async () => {
		const logPath = path.join(tempDir, 'images.log');
		await appendToLog(logPath, 'user', 'Check screenshot', false, ['shot-1.png']);

		const first = await readLog(logPath);
		expect(first[0].images).toEqual(['shot-1.png']);
		// Simulate caller mutating images array in place (as IPC hydration once did)
		first[0].images = ['data:image/png;base64,AAAA'];

		const second = await readLog(logPath);
		expect(second[0].images).toEqual(['shot-1.png']);
	});

	it('starts synthesis once and never settles to idle when one fan-out delivery fails while its sibling exits mid-write', async () => {
		const { engine, launcher, stateChanges, powerUnblock } = buildEngine();
		await engine.spawnModerator(chat);

		let releaseErrorWrite!: () => void;
		const errorWriteGate = new Promise<void>((resolve) => {
			releaseErrorWrite = resolve;
		});
		let errorWriteStarted!: () => void;
		const errorWriteStartedPromise = new Promise<void>((resolve) => {
			errorWriteStarted = resolve;
		});

		historyWriteOverride = async (entry) => {
			if (entry.type === 'error' && entry.participantName === 'Frontend') {
				errorWriteStarted();
				await errorWriteGate;
			}
		};

		let backendProcessId = '';
		startOverride = async (spawn) => {
			if (spawn.debugLabel?.includes('Frontend')) {
				throw new Error('Frontend spawn failed');
			}
			if (spawn.debugLabel?.includes('Backend')) {
				backendProcessId = spawn.processId;
			}
			return { pid: 300 + spawns.length, success: true };
		};

		const routingPromise = engine.routeModeratorResponse(
			chat.id,
			'@Backend check API\n\n@Frontend check UI',
			launcher
		);

		// Wait until Frontend failed and is awaiting its error history write
		await errorWriteStartedPromise;
		expect(backendProcessId).not.toBe('');

		// Backend completes while Frontend's failure cleanup is still awaiting history write
		await engine.turnEnded(
			{
				processId: backendProcessId,
				text: 'Backend checks passed.',
				rawOutput: 'Backend checks passed.',
				exitCode: 0,
			},
			launcher
		);

		releaseErrorWrite();
		await routingPromise;

		const synthesisSpawns = spawns.filter((s) => s.debugLabel?.includes('synthesis'));
		expect(synthesisSpawns).toHaveLength(1);
		expect(stateChanges[stateChanges.length - 1]?.state).toBe('moderator-thinking');
		expect(powerUnblock).not.toHaveBeenCalled();
	});

	it('retains saved image paths when recovering an expired moderator session on an ordinary user turn', async () => {
		const { engine, launcher } = buildEngine();
		chat.moderatorAgentSessionId = 'stale-img-sess';
		await engine.spawnModerator(chat);

		const pngDataUrl =
			'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
		await engine.routeUserMessage(chat.id, 'Explain this screenshot', launcher, false, [
			pngDataUrl,
		]);
		expect(spawns).toHaveLength(1);
		expect(spawns[0].prompt).toContain('## Attached Images (1):');

		await engine.turnEnded(
			{
				processId: spawns[0].processId,
				text: '',
				rawOutput: 'Error: No conversation found with session ID: stale-img-sess',
				exitCode: 1,
			},
			launcher
		);

		expect(spawns).toHaveLength(2);
		expect(spawns[1].processId).toContain('-recovery-');
		expect(spawns[1].prompt).toContain('## Attached Images (1):');
		expect(spawns[1].prompt).toContain(chat.imagesDir);
	});

	it('does not advance the moderator watermark when a user turn or synthesis fails to start', async () => {
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);

		// Turn 1 succeeds and establishes moderator session + watermark
		await engine.routeUserMessage(chat.id, 'Turn 1 message', launcher);
		await engine.sessionAnnounced(spawns[0].processId, 'mod-sess-wm');
		await engine.turnEnded(
			{ processId: spawns[0].processId, text: 'Turn 1 reply', exitCode: 0 },
			launcher
		);

		// Turn 2 fails to start -> watermark must NOT advance past "Turn 2 unseen message"
		startOverride = async () => {
			throw new Error('transient spawn failure');
		};
		await expect(
			engine.routeUserMessage(chat.id, 'Turn 2 unseen message', launcher)
		).rejects.toThrow('Failed to spawn moderator');

		// Turn 3 starts successfully but crashes with empty output -> watermark still must NOT advance
		startOverride = null;
		await engine.routeUserMessage(chat.id, 'Turn 3 empty crash', launcher);
		expect(spawns[2].prompt).toContain('Turn 2 unseen message');
		await engine.turnEnded(
			{ processId: spawns[2].processId, rawOutput: '', exitCode: 1 },
			launcher
		);

		// Turn 4 succeeds -> still receives Turn 2 and Turn 3 unseen messages
		await engine.routeUserMessage(chat.id, 'Turn 4 retry', launcher);
		expect(spawns[3].prompt).toContain('Turn 2 unseen message');
		expect(spawns[3].prompt).toContain('Turn 3 empty crash');
		expect(spawns[3].prompt).toContain('Turn 4 retry');
		await engine.turnEnded(
			{ processId: spawns[3].processId, text: 'Turn 4 reply', exitCode: 0 },
			launcher
		);

		// Synthesis fails via { success: false } refusal -> watermark must NOT advance past Backend's reply
		await engine.routeAgentResponse(chat.id, 'Backend', 'Unseen backend reply');
		startOverride = async () => ({ pid: 0, success: false });
		await engine.spawnModeratorSynthesis(chat.id, launcher);

		// Next synthesis attempt succeeds -> still receives Backend's unseen reply
		startOverride = null;
		await engine.spawnModeratorSynthesis(chat.id, launcher);
		expect(spawns[5].prompt).toContain('Unseen backend reply');
	});

	it('ignores late sessionAnnounced events from stopped or pre-reset moderator turns', async () => {
		const { engine, launcher, emittedSessionChanges } = buildEngine();
		await engine.spawnModerator(chat);

		// Start moderator turn under old config
		await engine.routeUserMessage(chat.id, 'Old config turn', launcher);
		const oldProcessId = spawns[0].processId;

		// Simulate moderator config change: kill running turn, reset session state, clear saved id
		await engine.killModerator(chat.id);
		engine.resetModeratorSessionState(chat.id);
		chat.moderatorAgentSessionId = undefined;

		// Late session announcement from the killed pre-reset process must be ignored
		await engine.sessionAnnounced(oldProcessId, 'stale-old-config-session');
		expect(chat.moderatorAgentSessionId).toBeUndefined();
		expect(emittedSessionChanges).toHaveLength(0);

		// A fresh turn started after reset is allowed to store its new session id
		await engine.spawnModerator(chat);
		await engine.routeUserMessage(chat.id, 'New config turn', launcher);
		await engine.sessionAnnounced(spawns[1].processId, 'new-config-session');
		expect(chat.moderatorAgentSessionId).toBe('new-config-session');
		expect(emittedSessionChanges).toEqual([{ id: chat.id, sid: 'new-config-session' }]);
	});

	it('does not trigger moderator session recovery on a healthy exit-0 answer that discusses session not found', async () => {
		const { engine, launcher } = buildEngine();
		chat.moderatorAgentSessionId = 'healthy-mod-sess';
		await engine.spawnModerator(chat);

		await engine.routeUserMessage(chat.id, 'What causes session not found?', launcher);
		expect(spawns).toHaveLength(1);

		const answer = 'A "session not found" error happens when a stored transcript was pruned.';
		await engine.turnEnded(
			{
				processId: spawns[0].processId,
				text: answer,
				rawOutput: JSON.stringify({ type: 'result', is_error: false, result: answer }),
				exitCode: 0,
			},
			launcher
		);

		// Healthy session stays intact and no recovery turn is spawned
		expect(chat.moderatorAgentSessionId).toBe('healthy-mod-sess');
		expect(spawns).toHaveLength(1);
	});

	it('cleans up pre-registered participants and settles to idle if agent resolution throws during fan-out', async () => {
		const { engine, launcher, stateChanges } = buildEngine();
		await engine.spawnModerator(chat);

		const failingLauncher: GroupChatLauncher = {
			...launcher,
			resolveAgent: async () => {
				throw new Error('Agent metadata unreadable');
			},
		};

		await engine.routeModeratorResponse(chat.id, '@Backend check logs', failingLauncher);
		expect(spawns).toHaveLength(0);
		expect(stateChanges[stateChanges.length - 1]?.state).toBe('idle');
	});

	it('invalidates cached log on same-length external edits before subsequent appendToLog', async () => {
		const logPath = path.join(tempDir, 'same-length.log');
		await appendToLog(logPath, 'user', 'old');
		expect((await readLog(logPath)).map((m) => m.content)).toEqual(['old']);

		// External same-length replacement with a distinct mtime
		const raw = await fs.readFile(logPath, 'utf-8');
		const replaced = raw.replace('|old\n', '|new\n');
		await fs.writeFile(logPath, replaced, 'utf-8');
		const future = new Date(Date.now() + 5000);
		await fs.utimes(logPath, future, future);

		await appendToLog(logPath, 'user', 'next');
		expect((await readLog(logPath)).map((m) => m.content)).toEqual(['new', 'next']);
	});

	it('stops a newly started participant and skips registration if Stop All fires mid-fan-out', async () => {
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);

		let releaseStart!: () => void;
		const startGate = new Promise<void>((resolve) => {
			releaseStart = resolve;
		});
		let startEntered!: () => void;
		const startEnteredPromise = new Promise<void>((resolve) => {
			startEntered = resolve;
		});
		startOverride = async () => {
			startEntered();
			await startGate;
			return { pid: 999, success: true };
		};

		const routePromise = engine.routeModeratorResponse(chat.id, '@Backend refactor auth', launcher);
		await startEnteredPromise;

		// User presses Stop All while runner.start() is still resolving
		engine.clearPendingParticipants(chat.id);
		releaseStart();
		await routePromise;

		expect(launcher.runner.stop).toHaveBeenCalledWith(spawns[0].processId);
		// No synthesis was launched for the cancelled round
		expect(spawns.filter((s) => s.debugLabel?.includes('synthesis'))).toHaveLength(0);
	});

	it('synthesizes once in mixed fan-out even when an !autorun directive has no configured folder', async () => {
		const { engine, launcher, stateChanges } = buildEngine();
		await engine.spawnModerator(chat);

		let releaseErrorWrite!: () => void;
		const errorWriteGate = new Promise<void>((resolve) => {
			releaseErrorWrite = resolve;
		});
		let errorWriteStarted!: () => void;
		const errorWriteStartedPromise = new Promise<void>((resolve) => {
			errorWriteStarted = resolve;
		});
		chat.participants.push({
			name: 'QA',
			agentId: 'claude-code',
			sessionId: 'p-qa',
			sourceSessionId: '33333333-3333-4333-8333-333333333333',
			addedAt: 1,
		});
		sessions.push({
			id: '33333333-3333-4333-8333-333333333333',
			name: 'QA',
			toolType: 'claude-code',
			cwd: tempDir,
			isBusy: false,
		});

		historyWriteOverride = async (entry) => {
			if (entry.type === 'error' && entry.participantName === 'QA') {
				errorWriteStarted();
				await errorWriteGate;
			}
		};

		let backendProcessId = '';
		startOverride = async (spawn) => {
			if (spawn.debugLabel?.includes('QA')) throw new Error('QA unavailable');
			if (spawn.debugLabel?.includes('Backend')) backendProcessId = spawn.processId;
			return { pid: 500 + spawns.length, success: true };
		};

		// Frontend has no autoRunFolderPath -> directive is invalid; Backend succeeds; QA fails
		const routingPromise = engine.routeModeratorResponse(
			chat.id,
			'!autorun @Frontend:review.md\n@Backend check API\n@QA run tests',
			launcher
		);

		await errorWriteStartedPromise;
		await engine.turnEnded(
			{ processId: backendProcessId, text: 'API is healthy.', exitCode: 0 },
			launcher
		);

		releaseErrorWrite();
		await routingPromise;

		const synthSpawns = spawns.filter((s) => s.debugLabel?.includes('synthesis'));
		expect(synthSpawns).toHaveLength(1);
		expect(stateChanges[stateChanges.length - 1]?.state).toBe('moderator-thinking');
	});

	it('recovers moderator session when desktop transport passes structured agentError with empty stdout', async () => {
		const { engine, launcher } = buildEngine();
		chat.moderatorAgentSessionId = 'expired-desktop-sess';
		await engine.spawnModerator(chat);

		await engine.routeUserMessage(chat.id, 'Summarize auth flow', launcher);
		expect(spawns).toHaveLength(1);

		await engine.turnEnded(
			{
				processId: spawns[0].processId,
				rawOutput: '',
				exitCode: 1,
				agentError: { type: 'session_not_found', message: 'No conversation found' },
			},
			launcher
		);

		expect(chat.moderatorAgentSessionId).toBeUndefined();
		expect(spawns).toHaveLength(2);
		expect(spawns[1].processId).toContain('-recovery-');
		expect(spawns[1].prompt).toContain('Summarize auth flow');
	});

	it('ignores delayed exit from an older stopped moderator turn without clearing replacement state', async () => {
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);

		// Turn A starts and is explicitly stopped
		await engine.routeUserMessage(chat.id, 'Turn A request', launcher);
		const turnAId = spawns[0].processId;
		await engine.killModerator(chat.id);

		// Turn B starts as the replacement
		await engine.spawnModerator(chat);
		await engine.routeUserMessage(chat.id, 'Turn B request', launcher);
		const turnBId = spawns[1].processId;
		expect(turnBId).not.toBe(turnAId);

		// Delayed exit of Turn A arrives with output mentioning @Backend -> must be ignored completely
		await engine.turnEnded(
			{ processId: turnAId, text: '@Backend stale abandoned dispatch', exitCode: 0 },
			launcher
		);

		// No participant was dispatched from Turn A, and Turn B can still complete normally
		expect(spawns).toHaveLength(2);
		await engine.turnEnded(
			{ processId: turnBId, text: 'Turn B final answer.', exitCode: 0 },
			launcher
		);
		expect(spawns).toHaveLength(2);
	});

	it('retains originating attached image paths when synthesis hits session_not_found recovery', async () => {
		const { engine, launcher } = buildEngine();
		chat.moderatorAgentSessionId = 'mod-sess-synth-img';
		await engine.spawnModerator(chat);

		const pngDataUrl =
			'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
		await engine.routeUserMessage(
			chat.id,
			'Compare this screenshot with Backend',
			launcher,
			false,
			[pngDataUrl]
		);
		await engine.turnEnded(
			{ processId: spawns[0].processId, text: 'Delegating to @Backend', exitCode: 0 },
			launcher
		);
		await engine.routeAgentResponse(chat.id, 'Backend', 'Backend says header is 48px.');

		await engine.spawnModeratorSynthesis(chat.id, launcher);
		const synthSpawn = spawns[spawns.length - 1];
		await engine.turnEnded(
			{
				processId: synthSpawn.processId,
				rawOutput: '',
				exitCode: 1,
				agentError: { type: 'session_not_found', message: 'Expired session' },
			},
			launcher
		);

		const recoverySynth = spawns[spawns.length - 1];
		expect(recoverySynth.processId).toContain('-recovery-');
		expect(recoverySynth.prompt).toContain('## Attached Images (1):');
		expect(recoverySynth.prompt).toContain(chat.imagesDir);
	});

	it('prevents a cancelled round A fan-out and delayed participant exit from corrupting replacement round B', async () => {
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);

		let releaseRoundA!: () => void;
		const roundAGate = new Promise<void>((resolve) => {
			releaseRoundA = resolve;
		});
		let roundAEntered!: () => void;
		const roundAEnteredPromise = new Promise<void>((resolve) => {
			roundAEntered = resolve;
		});
		let firstCall = true;
		startOverride = async () => {
			if (firstCall) {
				firstCall = false;
				roundAEntered();
				await roundAGate;
			}
			return { pid: 700 + spawns.length, success: true };
		};

		// Round A starts Backend and blocks inside runner.start
		const roundAPromise = engine.routeModeratorResponse(chat.id, '@Backend round A task', launcher);
		await roundAEnteredPromise;
		const roundAProcessId = spawns[0].processId;

		// Stop All cancels Round A
		engine.clearPendingParticipants(chat.id);

		// Replacement Round B launches Backend
		await engine.routeModeratorResponse(chat.id, '@Backend round B task', launcher);
		const roundBProcessId = spawns[1].processId;
		expect(roundBProcessId).not.toBe(roundAProcessId);

		// Now Round A's start resolves -> must kill Round A without deleting Round B's pending Backend
		releaseRoundA();
		await roundAPromise;

		// Delayed exit of Round A's process must NOT complete Round B or trigger synthesis
		await engine.turnEnded(
			{ processId: roundAProcessId, text: 'Stale round A reply', exitCode: 0 },
			launcher
		);
		expect(spawns.filter((s) => s.debugLabel?.includes('synthesis'))).toHaveLength(0);

		// Round B's real exit completes Round B and triggers synthesis exactly once
		await engine.turnEnded(
			{ processId: roundBProcessId, text: 'Real round B reply', exitCode: 0 },
			launcher
		);
		expect(spawns.filter((s) => s.debugLabel?.includes('synthesis'))).toHaveLength(1);
	});

	it('does not misclassify the next user turn as synthesis after a stopped synthesis turn', async () => {
		const recordedTypes: Array<{ type: string; participantName: string }> = [];
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);

		historyWriteOverride = async (entry) => {
			recordedTypes.push({ type: entry.type, participantName: entry.participantName });
		};

		// Start a synthesis turn and explicitly stop it
		await engine.spawnModeratorSynthesis(chat.id, launcher);
		await engine.killModerator(chat.id);

		// Now run an ordinary user turn and complete it
		await engine.spawnModerator(chat);
		await engine.routeUserMessage(chat.id, 'Fresh ordinary question', launcher);
		const userTurnMod = spawns[spawns.length - 1];
		await engine.turnEnded(
			{ processId: userTurnMod.processId, text: 'Ordinary final answer.', exitCode: 0 },
			launcher
		);

		const modEntries = recordedTypes.filter((e) => e.participantName === 'Moderator');
		expect(modEntries[modEntries.length - 1]?.type).toBe('response');
	});

	it('logs partial reply text once when a participant turn is stopped by Stop All without triggering synthesis', async () => {
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);

		await engine.routeModeratorResponse(chat.id, '@Backend write numbers 1 to 400', launcher);
		const procId = spawns[0].processId;

		// Stop All clears active participant session and pending set
		engine.clearActiveParticipantTaskSession(chat.id, 'Backend');
		engine.clearPendingParticipants(chat.id);

		// Stopped process exits with partial streamed output -> logged once per B1, zero synthesis
		await engine.turnEnded(
			{ processId: procId, text: '1\n2\n3\n4', rawOutput: '1\n2\n3\n4', exitCode: null },
			launcher
		);

		const logMessages = await readLog(chat.logPath);
		const backendReplies = logMessages.filter((m) => m.from === 'Backend');
		expect(backendReplies).toHaveLength(1);
		expect(backendReplies[0].content).toBe('1\n2\n3\n4');
		expect(spawns.filter((s) => s.debugLabel?.includes('synthesis'))).toHaveLength(0);
	});

	it('recovers hosted participant turns that fail with exitCode null and plain session_not_found error text', async () => {
		const { engine, launcher } = buildEngine();
		await engine.spawnModerator(chat);

		await engine.routeModeratorResponse(chat.id, '@Backend check build', launcher);
		const firstProcId = spawns[0].processId;

		await engine.turnEnded(
			{
				processId: firstProcId,
				text: '[This turn did not finish: No conversation found with session ID: backend-sess-1]',
				rawOutput: 'No conversation found with session ID: backend-sess-1',
				exitCode: null,
			},
			launcher
		);

		expect(spawns).toHaveLength(2);
		expect(spawns[1].processId).toContain('-recovery-');
		expect(chat.participants.find((p) => p.name === 'Backend')?.agentSessionId).toBeUndefined();
	});

	it('settles room to idle when a moderator config edit cancels synthesis during async preparation', async () => {
		const { engine, launcher, stateChanges } = buildEngine();
		await engine.spawnModerator(chat);

		let releaseResolve!: () => void;
		const resolveGate = new Promise<void>((resolve) => {
			releaseResolve = resolve;
		});
		let resolveEntered!: () => void;
		const resolveEnteredPromise = new Promise<void>((resolve) => {
			resolveEntered = resolve;
		});

		const slowLauncher: GroupChatLauncher = {
			...launcher,
			resolveAgent: async () => {
				resolveEntered();
				await resolveGate;
				return claudeAgent;
			},
		};

		const synthPromise = engine.spawnModeratorSynthesis(chat.id, slowLauncher);
		await resolveEnteredPromise;

		// User edits moderator config while synthesis is awaiting resolveAgent
		await engine.killModerator(chat.id, undefined, { keepRegistration: true });
		engine.resetModeratorSessionState(chat.id);
		releaseResolve();
		await synthPromise;

		expect(spawns).toHaveLength(0);
		expect(stateChanges[stateChanges.length - 1]?.state).toBe('idle');
	});

	it('falls back to 20 routing / 30 synthesis history messages after a cold restart with persisted moderatorAgentSessionId', async () => {
		// Seed 35 messages on disk before the engine starts (simulating app restart with empty in-memory watermarks)
		for (let i = 1; i <= 35; i++) {
			await appendToLog(chat.logPath, i % 2 === 0 ? 'Backend' : 'user', `history-entry-${i}`);
		}
		chat.moderatorAgentSessionId = 'persisted-mod-sess';

		// Fresh engine instance for routing cold-restart fallback (20 messages, including the newly logged user message)
		const first = buildEngine();
		await first.engine.spawnModerator(chat);
		await first.engine.routeUserMessage(chat.id, 'cold-restart-routing', first.launcher);
		expect(spawns).toHaveLength(1);
		expect(spawns[0].isResume).toBe(true);
		// Entries 17..35 plus cold-restart-routing = 20 entries; entry 17 must be present, entry 16 excluded
		expect(spawns[0].prompt).toContain('history-entry-17');
		expect(spawns[0].prompt).not.toContain('history-entry-16');

		// Separate fresh engine instance for synthesis cold-restart fallback (30 messages)
		spawns = [];
		const second = buildEngine();
		await second.engine.spawnModerator(chat);
		await second.engine.spawnModeratorSynthesis(chat.id, second.launcher);
		expect(spawns).toHaveLength(1);
		expect(spawns[0].isResume).toBe(true);
		// Log now has 36 entries (1..35 + cold-restart-routing); last 30 starts at history-entry-7
		expect(spawns[0].prompt).toContain('history-entry-7');
		expect(spawns[0].prompt).not.toContain('history-entry-6');
	});

	it('does not release the room when a cancelled synthesis unwinds after a replacement turn has started', async () => {
		const { engine, launcher, stateChanges, powerUnblock } = buildEngine();
		await engine.spawnModerator(chat);

		let releaseSynthStart!: () => void;
		const synthStartGate = new Promise<void>((resolve) => {
			releaseSynthStart = resolve;
		});
		let synthStartEntered!: () => void;
		const synthStartEnteredPromise = new Promise<void>((resolve) => {
			synthStartEntered = resolve;
		});
		let holdFirstStart = true;
		startOverride = async () => {
			if (holdFirstStart) {
				holdFirstStart = false;
				synthStartEntered();
				await synthStartGate;
			}
			return { pid: 800 + spawns.length, success: true };
		};

		// 1. Synthesis begins and blocks inside runner.start()
		const synthPromise = engine.spawnModeratorSynthesis(chat.id, launcher);
		await synthStartEnteredPromise;
		const cancelledSynthProcId = spawns[0].processId;

		// 2. Moderator settings change while synthesis awaits runner.start() -> killModerator settles room
		await engine.killModerator(chat.id, undefined, { keepRegistration: true });
		engine.resetModeratorSessionState(chat.id);
		powerUnblock.mockClear();

		// 3. Replacement user message enters async preparation (hold its loadGroupChat so it is NOT in runningModeratorTurns yet)
		let releaseReplacementLoad!: () => void;
		const replacementLoadGate = new Promise<void>((resolve) => {
			releaseReplacementLoad = resolve;
		});
		let replacementLoadEntered!: () => void;
		const replacementLoadEnteredPromise = new Promise<void>((resolve) => {
			replacementLoadEntered = resolve;
		});
		loadOverride = async (id) => {
			replacementLoadEntered();
			await replacementLoadGate;
			return id === chat.id ? structuredClone(chat) : null;
		};
		const replacementPromise = engine.routeUserMessage(chat.id, 'Replacement request', launcher);
		await replacementLoadEnteredPromise;
		const stateCountBeforeUnwind = stateChanges.length;

		// 4. First synthesis's runner.start() resolves -> stops stale process, must NOT settle replacement's room
		releaseSynthStart();
		await synthPromise;

		expect(launcher.runner.stop).toHaveBeenCalledWith(cancelledSynthProcId);
		expect(stateChanges.slice(stateCountBeforeUnwind)).toEqual([]);
		expect(powerUnblock).not.toHaveBeenCalled();

		// 5. Replacement finishes launching cleanly and owns the room
		loadOverride = null;
		releaseReplacementLoad();
		await replacementPromise;
		expect(spawns).toHaveLength(2);
		expect(stateChanges[stateChanges.length - 1]?.state).toBe('moderator-thinking');
	});

	it('settles the room to idle when a moderator config edit lands during moderatorTurnEnded metadata load', async () => {
		const { engine, launcher, stateChanges } = buildEngine();
		await engine.spawnModerator(chat);

		await engine.routeUserMessage(chat.id, 'First question', launcher);
		const modProcId = spawns[0].processId;

		let releaseLoad!: () => void;
		const loadGate = new Promise<void>((resolve) => {
			releaseLoad = resolve;
		});
		let loadEntered!: () => void;
		const loadEnteredPromise = new Promise<void>((resolve) => {
			loadEntered = resolve;
		});
		loadOverride = async (id) => {
			loadEntered();
			await loadGate;
			return id === chat.id ? structuredClone(chat) : null;
		};

		// Moderator exits: runningModeratorTurns is cleared before loadGroupChat awaits
		const exitPromise = engine.turnEnded(
			{ processId: modProcId, text: 'Some answer', exitCode: 0 },
			launcher
		);
		await loadEnteredPromise;

		// Config edit arrives while moderatorTurnEnded awaits loadGroupChat (killModerator sees no running turn)
		await engine.killModerator(chat.id, undefined, { keepRegistration: true });
		engine.resetModeratorSessionState(chat.id);
		expect(stateChanges[stateChanges.length - 1]?.state).toBe('moderator-thinking');

		loadOverride = null;
		releaseLoad();
		await exitPromise;

		expect(stateChanges[stateChanges.length - 1]?.state).toBe('idle');
	});

	it('serializes synthesis metadata load behind a pending config commit so old session IDs are never resumed or restored', async () => {
		const realStore = createGroupChatStore({
			groupChatsDir: () => tempDir,
			generateId: () => '99999999-9999-4999-8999-999999999999',
		});
		const created = await realStore.createGroupChat('Config Race Room', 'claude-code', {
			customModel: 'old-model',
			customArgs: '--old-config-flag',
		});
		await realStore.updateGroupChat(created.id, { moderatorAgentSessionId: 'old-mod-sess' });
		await realStore.addParticipantToChat(created.id, {
			name: 'Backend',
			agentId: 'claude-code',
			sessionId: 'p-backend-race',
			sourceSessionId: '11111111-1111-4111-8111-111111111111',
			addedAt: 1,
		});

		// Wrap realStore's write queue with a gate on the config-edit commit so the commit is
		// guaranteed to be pending when the participant exits and triggers synthesis.
		const gatedQueue = createKeyedWriteQueue();
		let holdNextCommit = false;
		let releaseCommit!: () => void;
		const commitGate = new Promise<void>((resolve) => {
			releaseCommit = resolve;
		});
		let commitStarted!: () => void;
		const commitStartedPromise = new Promise<void>((resolve) => {
			commitStarted = resolve;
		});
		let consistentReadStarted = false;
		let consistentReadCompletedBeforeCommit = false;

		const gatedStore = {
			...realStore,
			updateGroupChat: (id: string, updates: Parameters<typeof realStore.updateGroupChat>[1]) => {
				const shouldHold = holdNextCommit;
				holdNextCommit = false;
				return gatedQueue.enqueue(id, async () => {
					if (shouldHold) {
						commitStarted();
						await commitGate;
					}
					return realStore.updateGroupChat(id, updates);
				});
			},
			loadGroupChatConsistent: (id: string) => {
				consistentReadStarted = true;
				return gatedQueue.enqueue(id, async () => {
					const loaded = await realStore.loadGroupChatConsistent(id);
					if (loaded?.moderatorAgentSessionId === 'old-mod-sess') {
						consistentReadCompletedBeforeCommit = true;
					}
					return loaded;
				});
			},
		};
		const gatedSpawns: GroupChatSpawn[] = [];
		const gatedEngine = createGroupChatEngine({
			store: gatedStore,
			events: {
				message: vi.fn(),
				stateChange: vi.fn(),
				participantsChanged: vi.fn(),
				moderatorUsage: vi.fn(),
				historyEntry: vi.fn(),
				participantState: vi.fn(),
				moderatorSessionIdChanged: vi.fn(),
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
				get: (id) =>
					id === 'group-chat-moderator-system'
						? 'MOD_SYS'
						: id === 'group-chat-moderator-synthesis'
							? 'MOD_SYNTH'
							: '{{HISTORY_CONTEXT}}\n{{MESSAGE}}',
			},
			power: { block: vi.fn(), unblock: vi.fn() },
			metrics: (() => {
				const tracker = createSleepTracker();
				return createGroupChatTurnMetrics({
					spans: { begin: tracker.beginSpan, elapsedMs: tracker.elapsedMs },
				});
			})(),
		});
		const gatedLauncher: GroupChatLauncher = {
			runner: {
				start: async (spawn) => {
					gatedSpawns.push(spawn);
					return { pid: 950 + gatedSpawns.length, success: true };
				},
				stop: vi.fn(),
			},
			resolveAgent: async () => claudeAgent,
		};

		const initial = (await realStore.loadGroupChat(created.id))!;
		await gatedEngine.spawnModerator(initial);
		await gatedEngine.routeModeratorResponse(created.id, '@Backend check config', gatedLauncher);
		const gatedBackendProcId = gatedSpawns[0].processId;

		// Config-only edit keeps registration, resets moderator session state, then queues held commit
		await gatedEngine.killModerator(created.id, undefined, { keepRegistration: true });
		gatedEngine.resetModeratorSessionState(created.id);
		holdNextCommit = true;
		const commitPromise = gatedStore.updateGroupChat(created.id, {
			moderatorConfig: { customModel: 'new-model', customArgs: '--new-config-flag' },
			moderatorAgentSessionId: undefined,
		});
		await commitStartedPromise;

		// While the metadata commit is HELD open, Backend exits with no output -> triggers synthesis
		const exitPromise = gatedEngine.turnEnded(
			{ processId: gatedBackendProcId, text: '', rawOutput: '', exitCode: 0 },
			gatedLauncher
		);
		await vi.waitFor(() => {
			expect(consistentReadStarted).toBe(true);
		});
		// Synthesis MUST still be blocked behind the pending commit (zero synthesis spawns yet)
		expect(gatedSpawns.filter((s) => s.debugLabel?.includes('synthesis'))).toHaveLength(0);

		// Release the held commit -> commit writes new config + clears session, THEN synthesis reads it
		releaseCommit();
		await Promise.all([commitPromise, exitPromise]);

		expect(consistentReadCompletedBeforeCommit).toBe(false);
		const synthSpawn = gatedSpawns.find((s) => s.debugLabel?.includes('synthesis'));
		expect(synthSpawn).toBeDefined();
		expect(synthSpawn!.isResume).toBeUndefined();
		expect(synthSpawn!.args).not.toContain('old-mod-sess');
		expect(synthSpawn!.args).not.toContain('--old-config-flag');
		expect(synthSpawn!.args).toContain('--new-config-flag');

		// Persisted session remains cleared after commit (and never overwritten with old-mod-sess)
		const after = await realStore.loadGroupChatConsistent(created.id);
		expect(after?.moderatorAgentSessionId).toBeUndefined();
		expect(after?.moderatorConfig?.customModel).toBe('new-model');
	});

	it('reports unexpected errors via captureException when logging partial output of a stopped participant turn', async () => {
		const captureExceptionMock = vi.fn();
		setMaestroLibErrorReporter({
			captureException: captureExceptionMock,
			captureMessage: vi.fn(),
		});
		try {
			const { engine, launcher } = buildEngine();
			await engine.spawnModerator(chat);

			await engine.routeModeratorResponse(chat.id, '@Backend stream numbers', launcher);
			const procId = spawns[0].processId;

			engine.clearActiveParticipantTaskSession(chat.id, 'Backend');
			engine.clearPendingParticipants(chat.id);

			loadOverride = async () => {
				throw new Error('Unexpected disk I/O error');
			};
			await engine.turnEnded(
				{ processId: procId, text: 'partial 1 2 3', rawOutput: 'partial 1 2 3', exitCode: null },
				launcher
			);

			expect(captureExceptionMock).toHaveBeenCalledWith(
				expect.objectContaining({ message: 'Unexpected disk I/O error' }),
				expect.objectContaining({
					operation: 'groupChat:logStoppedParticipantOutput',
					groupChatId: chat.id,
					participantName: 'Backend',
				})
			);
		} finally {
			setMaestroLibErrorReporter({
				captureException: () => {},
				captureMessage: () => {},
			});
		}
	});

	it('settles room to idle and releases power when a workflow next-stage moderator fails to start inside moderatorTurnEnded', async () => {
		const realStore = createGroupChatStore({
			groupChatsDir: () => tempDir,
			generateId: () => '88888888-8888-4888-8888-888888888888',
		});
		const created = await realStore.createGroupChat('Workflow Stage Fail Room', 'claude-code');
		await realStore.addParticipantToChat(created.id, {
			name: 'Backend',
			agentId: 'claude-code',
			sessionId: 'p-wf-backend',
			sourceSessionId: '11111111-1111-4111-8111-111111111111',
			addedAt: 1,
		});

		const wfSpawns: GroupChatSpawn[] = [];
		const wfStateChanges: Array<{ id: string; state: string }> = [];
		const wfPowerUnblock = vi.fn();
		let failNextStart = false;
		const wfEngine = createGroupChatEngine({
			store: realStore,
			events: {
				message: vi.fn(),
				stateChange: (id, state) => wfStateChanges.push({ id, state }),
				participantsChanged: vi.fn(),
				moderatorUsage: vi.fn(),
				historyEntry: vi.fn(),
				participantState: vi.fn(),
				moderatorSessionIdChanged: vi.fn(),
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
				get: (id) =>
					id === 'group-chat-moderator-system'
						? 'MOD_SYS'
						: id === 'group-chat-moderator-synthesis'
							? 'MOD_SYNTH'
							: '{{HISTORY_CONTEXT}}\n{{MESSAGE}}',
			},
			power: { block: vi.fn(), unblock: wfPowerUnblock },
			metrics: (() => {
				const tracker = createSleepTracker();
				return createGroupChatTurnMetrics({
					spans: { begin: tracker.beginSpan, elapsedMs: tracker.elapsedMs },
				});
			})(),
		});
		const wfLauncher: GroupChatLauncher = {
			runner: {
				start: async (spawn) => {
					if (failNextStart) {
						return { pid: 0, success: false, error: 'next stage spawn failed' };
					}
					wfSpawns.push(spawn);
					return { pid: 970 + wfSpawns.length, success: true };
				},
				stop: vi.fn(),
			},
			resolveAgent: async () => claudeAgent,
		};

		const loaded = (await realStore.loadGroupChat(created.id))!;
		await wfEngine.spawnModerator(loaded);

		// Propose and approve a 2-stage workflow so Stage 1 is running
		const planBlock = [
			'```maestro-plan',
			JSON.stringify({
				title: 'Two-stage test',
				stages: [
					{ id: 's1', name: 'Stage 1', agents: ['Backend'], instruction: 'Do stage 1' },
					{ id: 's2', name: 'Stage 2', agents: ['Backend'], instruction: 'Do stage 2' },
				],
			}),
			'```',
		].join('\n');
		await wfEngine.routeUserMessage(created.id, planBlock, wfLauncher);
		await wfEngine.routeUserMessage(created.id, '!go', wfLauncher);
		expect(wfSpawns).toHaveLength(1);
		const stage1ModProcId = wfSpawns[0].processId;

		// Stage 1 moderator completes stage -> advances to Stage 2 -> Stage 2 spawn fails!
		wfPowerUnblock.mockClear();
		failNextStart = true;
		await wfEngine.turnEnded(
			{
				processId: stage1ModProcId,
				text: '!stage-complete\nStage 1 complete, handing off to Stage 2.',
				exitCode: 0,
			},
			wfLauncher
		);

		// Room MUST settle cleanly to idle and release power (exitOwnerToken must not block cleanup)
		expect(wfStateChanges[wfStateChanges.length - 1]?.state).toBe('idle');
		expect(wfPowerUnblock).toHaveBeenCalledWith(`groupchat:${created.id}`);
	});

	it('recovers moderator and participant sessions when native SDK transport reports missing session as agent_crashed with empty output', async () => {
		const { engine, launcher } = buildEngine();
		chat.moderatorAgentSessionId = 'expired-sdk-mod-sess';
		await engine.spawnModerator(chat);

		// Moderator turn fails via NativeTurnBase agent_crashed with empty stdout
		await engine.routeUserMessage(chat.id, 'Check native SDK recovery', launcher);
		expect(spawns).toHaveLength(1);
		await engine.turnEnded(
			{
				processId: spawns[0].processId,
				rawOutput: '',
				exitCode: 1,
				agentError: {
					type: 'agent_crashed',
					message:
						'Claude SDK turn failed: Claude Code returned an error result: No conversation found with session ID: expired-sdk-mod-sess',
				},
			},
			launcher
		);
		expect(chat.moderatorAgentSessionId).toBeUndefined();
		expect(spawns).toHaveLength(2);
		expect(spawns[1].processId).toContain('-recovery-');

		// Complete recovered moderator turn by delegating to Backend, then fail Backend with agent_crashed missing-session
		await engine.turnEnded(
			{ processId: spawns[1].processId, text: '@Backend run tests', exitCode: 0 },
			launcher
		);
		expect(spawns).toHaveLength(3);
		await engine.turnEnded(
			{
				processId: spawns[2].processId,
				rawOutput: '',
				exitCode: 1,
				agentError: {
					type: 'agent_crashed',
					message: 'Claude SDK turn failed: No conversation found with session ID: backend-sess-1',
				},
			},
			launcher
		);
		expect(chat.participants.find((p) => p.name === 'Backend')?.agentSessionId).toBeUndefined();
		expect(spawns).toHaveLength(4);
		expect(spawns[3].processId).toContain('-recovery-');
	});

	it('recovers Codex moderator and participant sessions when agent_crashed carries a Codex missing-rollout message with empty output', async () => {
		const codexAgent: AgentConfig = {
			...claudeAgent,
			id: 'codex',
			name: 'Codex',
			command: 'codex',
			binaryName: 'codex',
		} as unknown as AgentConfig;
		chat.moderatorAgentId = 'codex';
		chat.moderatorAgentSessionId = 'expired-codex-thread';
		chat.participants[0].agentId = 'codex';
		chat.participants[0].agentSessionId = 'expired-codex-participant-thread';

		const { engine, launcher } = buildEngine();
		const codexLauncher: GroupChatLauncher = {
			...launcher,
			resolveAgent: async () => codexAgent,
		};
		await engine.spawnModerator(chat);

		// Moderator turn fails with Codex-specific rollout error as agent_crashed + empty output
		await engine.routeUserMessage(chat.id, 'Check Codex recovery', codexLauncher);
		expect(spawns).toHaveLength(1);
		await engine.turnEnded(
			{
				processId: spawns[0].processId,
				rawOutput: '',
				exitCode: 1,
				agentError: {
					type: 'agent_crashed',
					message: 'thread/resume failed: no rollout found for thread id expired-codex-thread',
				},
			},
			codexLauncher
		);
		expect(chat.moderatorAgentSessionId).toBeUndefined();
		expect(spawns).toHaveLength(2);
		expect(spawns[1].processId).toContain('-recovery-');

		// Delegate to Codex Backend participant, then fail Backend with Codex-specific rollout error
		await engine.turnEnded(
			{ processId: spawns[1].processId, text: '@Backend inspect diff', exitCode: 0 },
			codexLauncher
		);
		expect(spawns).toHaveLength(3);
		await engine.turnEnded(
			{
				processId: spawns[2].processId,
				rawOutput: '',
				exitCode: 1,
				agentError: {
					type: 'agent_crashed',
					message:
						'thread/resume failed: no rollout found for thread id expired-codex-participant-thread',
				},
			},
			codexLauncher
		);
		expect(chat.participants.find((p) => p.name === 'Backend')?.agentSessionId).toBeUndefined();
		expect(spawns).toHaveLength(4);
		expect(spawns[3].processId).toContain('-recovery-');
	});

	it('settles room to idle when the last participant finishes and synthesis is refused while routeModeratorResponse awaits post-fanout history write', async () => {
		const { engine, launcher, stateChanges, powerUnblock } = buildEngine();
		await engine.spawnModerator(chat);

		// Start moderator turn
		await engine.routeUserMessage(chat.id, 'Run Backend check', launcher);
		const modProcId = spawns[0].processId;

		// Mark Backend busy so fan-out queues it (readyDeliveries is empty, so recordModeratorHistoryNow
		// runs AFTER fan-out, holding routeModeratorResponse open while Backend wakes and finishes)
		sessions[0].isBusy = true;

		let releaseModHistory!: () => void;
		const modHistoryGate = new Promise<void>((resolve) => {
			releaseModHistory = resolve;
		});
		let modHistoryEntered!: () => void;
		const modHistoryEnteredPromise = new Promise<void>((resolve) => {
			modHistoryEntered = resolve;
		});
		historyWriteOverride = async (entry) => {
			if (entry.participantName === 'Moderator' && entry.type === 'delegation') {
				modHistoryEntered();
				await modHistoryGate;
			}
		};

		let backendProcId = '';
		startOverride = async (spawn) => {
			if (spawn.debugLabel?.includes('Backend')) {
				backendProcId = spawn.processId;
				return { pid: 990, success: true };
			}
			// Synthesis is refused
			return { pid: 0, success: false, error: 'synthesis refused' };
		};

		// Moderator exits delegating to busy @Backend -> queues Backend, then pauses inside post-fanout recordModeratorHistoryNow
		const modExitPromise = engine.turnEnded(
			{ processId: modProcId, text: '@Backend run diagnostics', exitCode: 0 },
			launcher
		);
		await modHistoryEnteredPromise;

		// While routeModeratorResponse awaits post-fanout history write, Backend goes idle, spawns, completes, and synthesis is refused
		sessions[0].isBusy = false;
		engine.notifyAgentIdle();
		await vi.waitFor(() => {
			expect(backendProcId).not.toBe('');
		});

		powerUnblock.mockClear();
		await engine.turnEnded(
			{ processId: backendProcId, text: 'Diagnostics complete.', exitCode: 0 },
			launcher
		);

		releaseModHistory();
		await modExitPromise;

		expect(stateChanges[stateChanges.length - 1]?.state).toBe('idle');
		expect(powerUnblock).toHaveBeenCalledWith(`groupchat:${chat.id}`);
	});
});
