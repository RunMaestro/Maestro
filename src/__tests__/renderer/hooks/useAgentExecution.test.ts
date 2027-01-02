import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useAgentExecution } from '../../../renderer/hooks/agent/useAgentExecution';
import type { Session, AITab, UsageStats, QueuedItem } from '../../../renderer/types';
import { createMockAITab } from '../../helpers/mockTab';
import { createMockSessionWithTab } from '../../helpers/mockSession';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	isEffortFallbackArmed,
	observeEffortRejection,
} from '../../../renderer/services/effortRejection';
import { getEffortRejection, resetEffortRejections } from '../../../shared/effortRejection';
import { AUTO_RUN_TURN_ABORTED } from '../../../renderer/hooks/batch/internal/autoRunTurnAbort';

const createMockTab = (overrides: Partial<AITab> = {}): AITab =>
	createMockAITab({
		createdAt: 1700000000000,
		saveToHistory: true,
		...overrides,
	});

// Thin wrapper: pre-populates an AI tab so agent execution has a tab
// target for spawned processes.
const createMockSession = (overrides: Partial<Session> = {}): Session =>
	createMockSessionWithTab({ isGitRepo: true, ...overrides });

const baseUsage: UsageStats = {
	inputTokens: 1,
	outputTokens: 2,
	cacheReadInputTokens: 0,
	cacheCreationInputTokens: 0,
	totalCostUsd: 0.01,
	contextWindow: 200000,
};

describe('useAgentExecution', () => {
	const originalMaestro = { ...window.maestro };
	const mockProcess = {
		...window.maestro.process,
		spawn: vi.fn(),
		onData: vi.fn(),
		onSessionId: vi.fn(),
		onUsage: vi.fn(),
		onExit: vi.fn(),
		onAgentError: vi.fn(),
		onToolExecution: vi.fn(),
		onThinkingChunk: vi.fn(),
	};

	let onDataHandler: ((sid: string, data: string) => void) | undefined;
	let onSessionIdHandler: ((sid: string, sessionId: string) => void) | undefined;
	let onUsageHandler: ((sid: string, usage: UsageStats) => void) | undefined;
	let onExitHandler: ((sid: string) => void) | undefined;
	let onAgentErrorHandler: ((sid: string, error: { message: string }) => void) | undefined;
	let onToolExecutionHandler: ((sid: string, toolEvent: unknown) => void) | undefined;
	let onThinkingChunkHandler: ((sid: string, content: string) => void) | undefined;

	beforeEach(() => {
		vi.clearAllMocks();

		onDataHandler = undefined;
		onSessionIdHandler = undefined;
		onUsageHandler = undefined;
		onExitHandler = undefined;
		onAgentErrorHandler = undefined;
		onToolExecutionHandler = undefined;
		onThinkingChunkHandler = undefined;

		mockProcess.spawn.mockResolvedValue(undefined);
		mockProcess.onData.mockImplementation((handler: (sid: string, data: string) => void) => {
			onDataHandler = handler;
			return () => {};
		});
		mockProcess.onSessionId.mockImplementation(
			(handler: (sid: string, sessionId: string) => void) => {
				onSessionIdHandler = handler;
				return () => {};
			}
		);
		mockProcess.onUsage.mockImplementation((handler: (sid: string, usage: UsageStats) => void) => {
			onUsageHandler = handler;
			return () => {};
		});
		mockProcess.onExit.mockImplementation((handler: (sid: string) => void) => {
			onExitHandler = handler;
			return () => {};
		});
		mockProcess.onAgentError.mockImplementation(
			(handler: (sid: string, error: { message: string }) => void) => {
				onAgentErrorHandler = handler;
				return () => {};
			}
		);
		mockProcess.onToolExecution.mockImplementation(
			(handler: (sid: string, toolEvent: unknown) => void) => {
				onToolExecutionHandler = handler;
				return () => {};
			}
		);
		mockProcess.onThinkingChunk.mockImplementation(
			(handler: (sid: string, content: string) => void) => {
				onThinkingChunkHandler = handler;
				return () => {};
			}
		);

		window.maestro = {
			...window.maestro,
			agents: {
				...window.maestro.agents,
				get: vi.fn().mockResolvedValue({
					id: 'claude-code',
					command: 'claude-code',
					args: ['--print'],
				}),
			},
			process: mockProcess,
			prompts: {
				...window.maestro.prompts,
				get: vi.fn().mockResolvedValue({
					success: true,
					content: 'Maestro System Context: {{AGENT_NAME}}',
				}),
			},
		};
	});

	afterEach(() => {
		resetEffortRejections();
		vi.useRealTimers();
		Object.assign(window.maestro, originalMaestro);
	});

	it('lets go of an Auto Run turn when its run is force-ended, even one still waiting on the queue', async () => {
		// The turn exits, but a queued message keeps the agent busy and never drains: before the
		// abort signal, this spawn polled forever and its Auto Run stayed "stopping".
		const queued: QueuedItem = {
			id: 'queued-1',
			timestamp: 1700000000100,
			tabId: 'tab-1',
			type: 'message',
			text: 'Queued message',
		};
		const session = createMockSession({
			state: 'busy',
			executionQueue: [queued],
			aiTabs: [createMockTab({ id: 'tab-1', state: 'busy' })],
		});
		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				setSessions: vi.fn(),
				processQueuedItemRef: { current: vi.fn().mockResolvedValue(undefined) },
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);
		const controller = new AbortController();
		let settled = false;
		const spawnPromise = result.current
			.spawnAgentForSession(session.id, 'Batch task', undefined, {
				isAutoRun: true,
				abortSignal: controller.signal,
			})
			.then((value) => {
				settled = true;
				return value;
			});

		await waitFor(() => expect(mockProcess.spawn).toHaveBeenCalledTimes(1));
		const targetSessionId = mockProcess.spawn.mock.calls[0][0].sessionId as string;
		act(() => {
			onExitHandler?.(targetSessionId, 0);
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(settled).toBe(false);

		controller.abort();

		await expect(spawnPromise).resolves.toMatchObject({
			success: false,
			error: AUTO_RUN_TURN_ABORTED,
		});
		// The run's kill lists live processes only; the aborted turn ends its own by exact key.
		expect(mockProcess.kill).toHaveBeenCalledWith(targetSessionId);
	});

	it('does not start a turn for an Auto Run already force-ended', async () => {
		const session = createMockSession({ aiTabs: [createMockTab({ state: 'idle' })] });
		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				setSessions: vi.fn(),
				processQueuedItemRef: { current: null },
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);
		const controller = new AbortController();
		controller.abort();

		await expect(
			result.current.spawnAgentForSession(session.id, 'Batch task', undefined, {
				isAutoRun: true,
				abortSignal: controller.signal,
			})
		).resolves.toMatchObject({ success: false, error: AUTO_RUN_TURN_ABORTED });
		expect(mockProcess.spawn).not.toHaveBeenCalled();
		expect(mockProcess.kill).not.toHaveBeenCalled();
	});

	it('spawns a batch agent and returns aggregated results', async () => {
		// The tab is idle: a batch (Auto Run) spawn runs under its own `-batch-`
		// process id and never marks a tab busy, so on exit there is no parallel
		// thread to preserve and the session settles idle. The case where a tab IS
		// still running is covered in useAgentExecution.exitQueueState.test.tsx.
		const session = createMockSession({
			state: 'busy',
			aiTabs: [createMockTab({ state: 'idle' })],
		});
		const sessionsRef = { current: [session] };
		const setSessions = vi.fn();
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions,
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnAgentForSession(session.id, 'Test prompt');

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		const spawnConfig = mockProcess.spawn.mock.calls[0][0];
		const targetSessionId = spawnConfig.sessionId as string;

		act(() => {
			onDataHandler?.(targetSessionId, 'Hello ');
			onDataHandler?.(targetSessionId, 'world');
			onSessionIdHandler?.(targetSessionId, 'agent-session-123');
			onUsageHandler?.(targetSessionId, { ...baseUsage, inputCacheWriteTokens: 5 });
			onUsageHandler?.(targetSessionId, {
				...baseUsage,
				inputTokens: 2,
				inputCacheWriteTokens: 7,
				outputTokens: 3,
				totalCostUsd: 0.02,
			});
			onExitHandler?.(targetSessionId, 0);
		});

		const resultData = await spawnPromise;

		expect(resultData).toEqual({
			success: true,
			response: 'Hello world',
			agentSessionId: 'agent-session-123',
			contextUsage: 0,
			usageStats: {
				...baseUsage,
				inputTokens: 3,
				inputCacheWriteTokens: 12,
				outputTokens: 5,
				totalCostUsd: 0.03,
				reasoningTokens: undefined,
			},
		});

		expect(setSessions).toHaveBeenCalledOnce();
		const updateFn = setSessions.mock.calls[0][0];
		const [updatedSession] = updateFn([session]);

		expect(updatedSession.state).toBe('idle');
		expect(updatedSession.aiTabs[0].state).toBe('idle');
	});

	it('forwards the Auto Run turn overrides to the spawn, and the agent config otherwise', async () => {
		// The document's MAESTRO:MODEL hint arrives here as modelOverride /
		// effortOverride. This is the last hop before the process, so a dropped
		// value means the same playbook runs at a different setting in the app
		// than it does under maestro-cli.
		const session = createMockSession({
			state: 'busy',
			customModel: 'sonnet',
			customEffort: 'medium',
			aiTabs: [createMockTab({ state: 'busy' })],
		});
		const sessionsRef = { current: [session] };
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSession: session,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		result.current.spawnAgentForSession(session.id, 'Overridden task', undefined, {
			isAutoRun: true,
			modelOverride: 'opus',
			effortOverride: 'max',
		});

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
		expect(mockProcess.spawn.mock.calls[0][0].sessionCustomModel).toBe('opus');
		expect(mockProcess.spawn.mock.calls[0][0].sessionCustomEffort).toBe('max');

		// Without overrides the agent's own configuration stands - including
		// effort, which used to be dropped on this path only.
		result.current.spawnAgentForSession(session.id, 'Plain task', undefined, {
			isAutoRun: true,
		});

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
		});
		expect(mockProcess.spawn.mock.calls[1][0].sessionCustomModel).toBe('sonnet');
		expect(mockProcess.spawn.mock.calls[1][0].sessionCustomEffort).toBe('medium');
	});

	it('forwards the Claude token source on an Auto Run spawn', async () => {
		// The Auto Run process id (`{agentId}-batch-{ts}`) does not match the
		// persisted agent record, so the payload must carry the TUI / Dynamic
		// selection or the run falls back to API.
		const session = createMockSession({
			toolType: 'claude-code',
			enableMaestroP: true,
			maestroPMode: 'dynamic',
			maestroPPath: '/opt/maestro-p',
		});
		const sessionsRef = { current: [session] };
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSession: session,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		result.current.spawnAgentForSession(session.id, 'Task', undefined, { isAutoRun: true });

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
		const spawned = mockProcess.spawn.mock.calls[0][0];
		expect(spawned.sessionId).toMatch(/-batch-\d+$/);
		expect(spawned.enableMaestroP).toBe(true);
		expect(spawned.maestroPMode).toBe('dynamic');
		expect(spawned.maestroPPath).toBe('/opt/maestro-p');
	});

	it('pins a background synopsis to the cheapest model rather than the tab model', async () => {
		const session = createMockSession();
		const sessionsRef = { current: [session] };
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSession: session,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-123',
			'Summarize session',
			'claude-code',
			{ customModel: 'opus', runOnOverride: { type: 'provider' } }
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		// A synopsis summarizes work that already happened, so it never inherits
		// the expensive model the turn itself ran on.
		expect(mockProcess.spawn.mock.calls[0][0].sessionCustomModel).toBe('haiku');
		expect(mockProcess.spawn.mock.calls[0][0].sessionCustomEffort).toBe('low');
		expect(mockProcess.spawn.mock.calls[0][0].runOnOverride).toEqual({ type: 'provider' });
	});

	it('keeps the tab model when the cheap tier would shrink the context window', async () => {
		// A synopsis RESUMES the transcript, so the cheap model has to hold the
		// whole conversation. Downgrading a 1M-context agent onto a 200k model
		// makes every synopsis of a long session fail with "Prompt is too long".
		const session = createMockSession();
		const sessionsRef = { current: [session] };
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-123',
			'Summarize session',
			'claude-code',
			{ customModel: 'opus[1m]' }
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		expect(mockProcess.spawn.mock.calls[0][0].sessionCustomModel).toBe('opus[1m]');
		// Effort still drops - reading a transcript back costs nothing extra.
		expect(mockProcess.spawn.mock.calls[0][0].sessionCustomEffort).toBe('low');
	});

	it('reports a synopsis that printed a provider error as failed', async () => {
		const session = createMockSession();
		const sessionsRef = { current: [session] };
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-123',
			'Summarize session',
			'claude-code'
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		const targetSessionId = mockProcess.spawn.mock.calls[0][0].sessionId as string;

		act(() => {
			onDataHandler?.(targetSessionId, 'Prompt is too long');
			onExitHandler?.(targetSessionId, 0);
		});

		const resultData = await spawnPromise;

		// Exit code 0 with an error body: the failure is only visible in the text.
		expect(resultData.success).toBe(false);
		expect(resultData.error).toBe('Prompt is too long');
	});

	// A `/compact` runs through this spawner for its hidden process id, but it
	// is not a synopsis: it prints nothing on success, and the summary it writes
	// becomes the conversation, so it must run on the tab's own settings.
	it('runs a compaction on the tab settings and accepts its empty output', async () => {
		const session = createMockSession();
		const sessionsRef = { current: [session] };
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-123',
			'/compact',
			'claude-code',
			{ customModel: 'sonnet', customEffort: 'high' },
			{ keepTurnSettings: true, allowEmptyResponse: true }
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		const spawned = mockProcess.spawn.mock.calls[0][0];
		expect(spawned.sessionCustomModel).toBe('sonnet');
		expect(spawned.sessionCustomEffort).toBe('high');

		act(() => {
			onExitHandler?.(spawned.sessionId as string, 0);
		});

		expect((await spawnPromise).success).toBe(true);
	});

	it('still fails a compaction that printed a provider error', async () => {
		const session = createMockSession();
		const sessionsRef = { current: [session] };
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-123',
			'/compact',
			'claude-code',
			undefined,
			{ keepTurnSettings: true, allowEmptyResponse: true }
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
		const targetSessionId = mockProcess.spawn.mock.calls[0][0].sessionId as string;

		act(() => {
			onDataHandler?.(targetSessionId, 'Prompt is too long');
			onExitHandler?.(targetSessionId, 0);
		});

		const resultData = await spawnPromise;
		expect(resultData.success).toBe(false);
		expect(resultData.error).toBe('Prompt is too long');
	});

	it('reports a non-zero synopsis exit as failed even with prose on stdout', async () => {
		const session = createMockSession();
		const sessionsRef = { current: [session] };
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-123',
			'Summarize session',
			'claude-code'
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		const targetSessionId = mockProcess.spawn.mock.calls[0][0].sessionId as string;

		act(() => {
			onDataHandler?.(targetSessionId, 'Partial summary');
			onExitHandler?.(targetSessionId, 1);
		});

		const resultData = await spawnPromise;

		expect(resultData.success).toBe(false);
	});

	// Codex refuses a resume while another process owns the thread: exit 1,
	// nothing on stdout, the reason only on stderr. The toast read "exit code 1".
	it("reports the agent error's reason when a failed synopsis printed nothing", async () => {
		const session = createMockSession();
		const sessionsRef = { current: [session] };
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-123',
			'Summarize session',
			'codex'
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
		const targetSessionId = mockProcess.spawn.mock.calls[0][0].sessionId as string;
		const reason =
			'This Codex conversation is still running in another process. Wait for it to finish, then send again.';

		act(() => {
			onAgentErrorHandler?.('some-other-process', { message: 'not mine' });
			onAgentErrorHandler?.(targetSessionId, { message: reason });
			onExitHandler?.(targetSessionId, 1);
		});

		const resultData = await spawnPromise;
		expect(resultData.success).toBe(false);
		expect(resultData.error).toBe(reason);
	});

	it('retries a refused Antigravity synopsis once at the session effort without looping', async () => {
		const session = createMockSession({ toolType: 'antigravity' });
		const sessionsRef = { current: [session] };
		vi.mocked(window.maestro.agents.get).mockResolvedValue({
			id: 'antigravity',
			command: 'agy',
			args: [],
		} as Awaited<ReturnType<typeof window.maestro.agents.get>>);

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef: { current: null },
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-agy',
			'Summarize session',
			'antigravity',
			{ customModel: 'gpt-oss-120b', customEffort: 'medium' }
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
		const firstSpawn = mockProcess.spawn.mock.calls[0][0];
		expect(firstSpawn.sessionCustomModel).toBe('gpt-oss-120b');
		expect(firstSpawn.sessionCustomEffort).toBe('low');

		const rejectionError = {
			agentId: 'antigravity',
			message:
				'error: invalid model selection (--model "gpt-oss-120b" --effort "low"): gpt-oss-120b has no "low" effort (available: medium)',
		};
		act(() => {
			observeEffortRejection(firstSpawn.sessionId as string, rejectionError);
			onAgentErrorHandler?.(firstSpawn.sessionId as string, rejectionError);
			onExitHandler?.(firstSpawn.sessionId as string, 1);
		});

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
		});
		const retrySpawn = mockProcess.spawn.mock.calls[1][0];
		expect(retrySpawn.sessionCustomModel).toBe('gpt-oss-120b');
		expect(retrySpawn.sessionCustomEffort).toBe('medium');

		// A failure on the retry must not loop.
		act(() => {
			onAgentErrorHandler?.(retrySpawn.sessionId as string, { message: 'retry failed' });
			onExitHandler?.(retrySpawn.sessionId as string, 1);
		});

		const resultData = await spawnPromise;
		expect(resultData.success).toBe(false);
		expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
	});

	it('retries a refused Antigravity synopsis when the model comes from agent config', async () => {
		const session = createMockSession({ toolType: 'antigravity' });
		const sessionsRef = { current: [session] };
		vi.mocked(window.maestro.agents.get).mockResolvedValue({
			id: 'antigravity',
			command: 'agy',
			args: [],
			// Real IPC (stripAgentFunctions) strips argBuilder from configOptions.
			configOptions: [
				{
					key: 'model',
					type: 'select',
					label: 'Model',
					default: '',
				},
			],
		} as Awaited<ReturnType<typeof window.maestro.agents.get>>);
		vi.mocked(window.maestro.agents.getConfig).mockResolvedValue({
			model: 'gpt-oss-120b',
		});

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef: { current: null },
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-agy-agent-cfg',
			'Summarize session',
			'antigravity'
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
		const firstSpawn = mockProcess.spawn.mock.calls[0][0];
		expect(firstSpawn.sessionCustomModel).toBe('gpt-oss-120b');
		expect(firstSpawn.sessionCustomEffort).toBe('low');

		const rejectionError = {
			agentId: 'antigravity',
			message:
				'error: invalid model selection (--model "gpt-oss-120b" --effort "low"): gpt-oss-120b has no "low" effort (available: medium)',
		};
		act(() => {
			observeEffortRejection(firstSpawn.sessionId as string, rejectionError);
			onAgentErrorHandler?.(firstSpawn.sessionId as string, rejectionError);
			onExitHandler?.(firstSpawn.sessionId as string, 1);
		});

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
		});
		const retrySpawn = mockProcess.spawn.mock.calls[1][0];
		expect(retrySpawn.sessionCustomModel).toBe('gpt-oss-120b');
		expect(retrySpawn.sessionCustomEffort).toBeUndefined();

		act(() => {
			onDataHandler?.(retrySpawn.sessionId as string, '**Summary:** Done');
			onExitHandler?.(retrySpawn.sessionId as string, 0);
		});

		const resultData = await spawnPromise;
		expect(resultData.success).toBe(true);
		expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
	});

	it('retries a refused Antigravity synopsis when the model is set through customArgs', async () => {
		const session = createMockSession({ toolType: 'antigravity' });
		const sessionsRef = { current: [session] };
		vi.mocked(window.maestro.agents.get).mockResolvedValue({
			id: 'antigravity',
			command: 'agy',
			args: [],
			configOptions: [
				{
					key: 'model',
					type: 'select',
					label: 'Model',
					default: '',
				},
			],
		} as Awaited<ReturnType<typeof window.maestro.agents.get>>);
		vi.mocked(window.maestro.agents.getConfig).mockResolvedValue({
			model: 'gemini-4-neon',
		});

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef: { current: null },
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-agy-custom-args',
			'Summarize session',
			'antigravity',
			{ customArgs: '--model gpt-oss-120b', customEffort: 'medium' }
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
		const firstSpawn = mockProcess.spawn.mock.calls[0][0];
		expect(firstSpawn.sessionCustomModel).toBe('gpt-oss-120b');
		expect(firstSpawn.sessionCustomEffort).toBe('low');
		expect(firstSpawn.sessionCustomArgs).toBe('--model gpt-oss-120b');

		const rejectionError = {
			agentId: 'antigravity',
			message:
				'error: invalid model selection (--model "gpt-oss-120b" --effort "low"): gpt-oss-120b has no "low" effort (available: medium)',
		};
		act(() => {
			observeEffortRejection(firstSpawn.sessionId as string, rejectionError);
			onAgentErrorHandler?.(firstSpawn.sessionId as string, rejectionError);
			onExitHandler?.(firstSpawn.sessionId as string, 1);
		});

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
		});
		const retrySpawn = mockProcess.spawn.mock.calls[1][0];
		expect(retrySpawn.sessionCustomModel).toBe('gpt-oss-120b');
		expect(retrySpawn.sessionCustomEffort).toBe('medium');

		act(() => {
			onDataHandler?.(retrySpawn.sessionId as string, '**Summary:** Done');
			onExitHandler?.(retrySpawn.sessionId as string, 0);
		});

		const resultData = await spawnPromise;
		expect(resultData.success).toBe(true);
		expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
	});

	it('still arms and retries a refused Codex synopsis once', async () => {
		const session = createMockSession({ toolType: 'codex' });
		const sessionsRef = { current: [session] };
		vi.mocked(window.maestro.agents.get).mockResolvedValue({
			id: 'codex',
			command: 'codex',
			args: [],
		} as Awaited<ReturnType<typeof window.maestro.agents.get>>);

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef: { current: null },
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-codex',
			'Summarize session',
			'codex',
			{ customModel: 'gpt-6-astra', customEffort: 'high' }
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
		const firstSpawn = mockProcess.spawn.mock.calls[0][0];
		expect(firstSpawn.sessionCustomModel).toBe('gpt-6-astra');
		expect(firstSpawn.sessionCustomEffort).toBe('low');

		const rejectionError = {
			agentId: 'codex',
			message:
				"Unsupported value: 'low' is not supported with the 'gpt-6-astra' model. Supported values are: 'medium', 'high'. (\"param\":\"reasoning.effort\")",
		};
		act(() => {
			observeEffortRejection(firstSpawn.sessionId as string, rejectionError);
			onAgentErrorHandler?.(firstSpawn.sessionId as string, rejectionError);
			onExitHandler?.(firstSpawn.sessionId as string, 1);
		});

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
		});
		const retrySpawn = mockProcess.spawn.mock.calls[1][0];
		expect(retrySpawn.sessionCustomModel).toBe('gpt-6-astra');
		expect(retrySpawn.sessionCustomEffort).toBe('high');

		act(() => {
			onDataHandler?.(retrySpawn.sessionId as string, '**Summary:** Done');
			onExitHandler?.(retrySpawn.sessionId as string, 0);
		});

		const resultData = await spawnPromise;
		expect(resultData.success).toBe(true);
		expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
	});

	it('keeps non-shared provider synopsis settings unchanged when agent config sets a model', async () => {
		const session = createMockSession({ toolType: 'claude-code' });
		const sessionsRef = { current: [session] };
		vi.mocked(window.maestro.agents.get).mockResolvedValue({
			id: 'claude-code',
			command: 'claude',
			args: [],
			configOptions: [
				{
					key: 'model',
					type: 'select',
					label: 'Model',
					default: '',
					argBuilder: (value: unknown) =>
						typeof value === 'string' && value ? ['--model', value] : [],
				},
			],
		} as Awaited<ReturnType<typeof window.maestro.agents.get>>);
		vi.mocked(window.maestro.agents.getConfig).mockResolvedValue({
			model: 'opus[1m]',
		});

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef: { current: null },
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-claude-agent-cfg',
			'Summarize session',
			'claude-code'
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
		const spawned = mockProcess.spawn.mock.calls[0][0];
		expect(spawned.sessionCustomModel).toBe('haiku');
		expect(spawned.sessionCustomEffort).toBe('low');

		act(() => {
			onDataHandler?.(spawned.sessionId as string, '**Summary:** Done');
			onExitHandler?.(spawned.sessionId as string, 0);
		});

		expect((await spawnPromise).success).toBe(true);
	});

	it('does not spawn a synopsis if cancelPendingSynopsis is called while resolving agent config', async () => {
		const session = createMockSession({ toolType: 'antigravity' });
		const sessionsRef = { current: [session] };
		let resolveConfig!: (value: Record<string, unknown>) => void;
		vi.mocked(window.maestro.agents.get).mockResolvedValue({
			id: 'antigravity',
			command: 'agy',
			args: [],
		} as Awaited<ReturnType<typeof window.maestro.agents.get>>);
		vi.mocked(window.maestro.agents.getConfig).mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveConfig = resolve;
				})
		);

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef: { current: null },
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-cancelled-during-await',
			'Summarize session',
			'antigravity'
		);

		await waitFor(() => {
			expect(window.maestro.agents.getConfig).toHaveBeenCalledTimes(1);
		});

		await act(async () => {
			await result.current.cancelPendingSynopsis(session.id);
		});
		resolveConfig({ model: 'gpt-oss-120b' });

		const resultData = await spawnPromise;
		expect(resultData.success).toBe(false);
		expect(mockProcess.spawn).not.toHaveBeenCalled();
	});

	it('includes appendSystemPrompt in batch spawns', async () => {
		const session = createMockSession({
			state: 'busy',
			aiTabs: [createMockTab({ state: 'busy' })],
		});
		const sessionsRef = { current: [session] };
		const setSessions = vi.fn();
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions,
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnAgentForSession(session.id, 'Batch task');

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		const spawnConfig = mockProcess.spawn.mock.calls[0][0];
		expect(spawnConfig.appendSystemPrompt).toBeDefined();
		expect(typeof spawnConfig.appendSystemPrompt).toBe('string');
		expect(window.maestro.prompts.get).toHaveBeenCalledWith('maestro-system-prompt');

		// Clean up
		const targetSessionId = spawnConfig.sessionId as string;
		act(() => {
			onExitHandler?.(targetSessionId);
		});
		await spawnPromise;
	});

	it('spawns Auto Run batches with full-access permissionMode', async () => {
		// Auto Run runs unattended in --print mode and must have the same
		// permission level as an interactive "Full Access" tab. Without an
		// explicit permissionMode: 'full', agents whose bypass is gated on full
		// access (e.g. Claude Code) fall back to the default permission model,
		// can't get non-interactive tool approvals, and deadlock the run.
		const session = createMockSession({
			state: 'busy',
			aiTabs: [createMockTab({ state: 'busy' })],
		});
		const sessionsRef = { current: [session] };
		const setSessions = vi.fn();
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions,
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnAgentForSession(session.id, 'Batch task');

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		const spawnConfig = mockProcess.spawn.mock.calls[0][0];
		expect(spawnConfig.permissionMode).toBe('full');
		expect(spawnConfig.readOnlyMode).toBe(false);

		// Clean up
		const targetSessionId = spawnConfig.sessionId as string;
		act(() => {
			onExitHandler?.(targetSessionId);
		});
		await spawnPromise;
	});

	describe('per-run model/effort overrides', () => {
		// The Auto Run spawn path has no active tab, so a run-scoped override
		// simply has to win over the session's configured model/effort. Nothing
		// is written back to the session: the override dies with the run.
		const renderExecution = (session: Session) => {
			const sessionsRef = { current: [session] };
			return renderHook(() =>
				useAgentExecution({
					activeSessionId: session.id,
					sessionsRef,
					setSessions: vi.fn(),
					processQueuedItemRef: { current: null },
					setFlashNotification: vi.fn(),
					setSuccessFlashNotification: vi.fn(),
				})
			);
		};

		// An Auto Run task on a tier model carries the agent's own effort as its
		// override. Carbon has no xhigh, so retrying at session.customEffort sent the
		// refused value again and parked the run.
		it.each([
			{ configured: 'xhigh', retried: 'high' },
			{ configured: 'medium', retried: 'medium' },
		])(
			'retries a refused xhigh with "$retried" when the agent is configured at $configured',
			async ({ configured, retried }) => {
				const session = createMockSession({
					toolType: 'antigravity',
					state: 'busy',
					customModel: 'gemini-4-neon',
					customEffort: configured,
					aiTabs: [createMockTab({ state: 'busy' })],
				});
				const { result } = renderExecution(session);

				const spawnPromise = result.current.spawnAgentForSession(session.id, 'Task', undefined, {
					isAutoRun: true,
					modelOverride: 'gemini-4-carbon',
					effortOverride: 'xhigh',
				});
				await waitFor(() => expect(mockProcess.spawn).toHaveBeenCalledTimes(1));
				const first = mockProcess.spawn.mock.calls[0][0];
				const refusal = {
					agentId: 'antigravity',
					message:
						'error: invalid model selection (--model "gemini-4-carbon" --effort "xhigh"): gemini-4-carbon has no "xhigh" effort (available: low, medium, high)',
				};
				act(() => {
					observeEffortRejection(first.sessionId as string, refusal);
					onAgentErrorHandler?.(first.sessionId as string, refusal);
					onExitHandler?.(first.sessionId as string, 1);
				});

				await waitFor(() => expect(mockProcess.spawn).toHaveBeenCalledTimes(2));
				const retry = mockProcess.spawn.mock.calls[1][0];
				expect(retry.sessionCustomModel).toBe('gemini-4-carbon');
				expect(retry.sessionCustomEffort).toBe(retried);
				// The second attempt is not armed, so another refusal cannot loop.
				expect(isEffortFallbackArmed(retry.sessionId as string)).toBe(false);

				act(() => {
					onExitHandler?.(retry.sessionId as string, 0);
				});
				await expect(spawnPromise).resolves.toMatchObject({ success: true });
			}
		);

		it('lets modelOverride/effortOverride win over the session values', async () => {
			const session = createMockSession({
				state: 'busy',
				customModel: 'session-model',
				customEffort: 'low',
				aiTabs: [createMockTab({ state: 'busy' })],
			});

			const { result } = renderExecution(session);

			const spawnPromise = result.current.spawnAgentForSession(
				session.id,
				'Batch task',
				undefined,
				{
					isAutoRun: true,
					modelOverride: 'run-model',
					effortOverride: 'high',
				}
			);

			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			});

			const spawnConfig = mockProcess.spawn.mock.calls[0][0];
			expect(spawnConfig.sessionCustomModel).toBe('run-model');
			expect(spawnConfig.sessionCustomEffort).toBe('high');

			act(() => {
				onExitHandler?.(spawnConfig.sessionId as string);
			});
			await spawnPromise;

			// The override is spawn-scoped only, never persisted back.
			expect(session.customModel).toBe('session-model');
			expect(session.customEffort).toBe('low');
		});

		it("sends a tier's model source with the spawn, and nothing when the task names none", async () => {
			const local = { type: 'source' as const, endpointId: 'maestro-server', model: 'qwen3.5-4b' };
			const session = createMockSession({
				state: 'busy',
				customModel: 'session-model',
				aiTabs: [createMockTab({ state: 'busy' })],
			});

			const { result } = renderExecution(session);

			const lowTask = result.current.spawnAgentForSession(session.id, 'Low task', undefined, {
				isAutoRun: true,
				modelOverride: local.model,
				runOnOverride: local,
			});
			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			});
			const lowConfig = mockProcess.spawn.mock.calls[0][0];
			// Both halves travel together: the source's model and the source.
			expect(lowConfig.sessionCustomModel).toBe(local.model);
			expect(lowConfig.runOnOverride).toEqual(local);
			act(() => {
				onExitHandler?.(lowConfig.sessionId as string);
			});
			await lowTask;

			const plainTask = result.current.spawnAgentForSession(session.id, 'Plain task', undefined, {
				isAutoRun: true,
			});
			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
			});
			const plainConfig = mockProcess.spawn.mock.calls[1][0];
			// The spawn handler reads the agent's own target from the store.
			expect(plainConfig.runOnOverride).toBeUndefined();
			act(() => {
				onExitHandler?.(plainConfig.sessionId as string);
			});
			await plainTask;
		});

		describe('the stats row of an Auto Run task', () => {
			const ollama = { type: 'source' as const, endpointId: 'ep-ollama', model: 'qwen3:latest' };
			const local = { type: 'source' as const, endpointId: 'maestro-server', model: 'qwen3.5-4b' };

			/** Run one task to its exit and return the row it recorded. */
			const recordedRow = async (
				session: Session,
				options: Record<string, unknown>
			): Promise<Record<string, unknown>> => {
				const recordQuery = vi.mocked(window.maestro.stats.recordQuery);
				recordQuery.mockClear();
				const spawnsBefore = mockProcess.spawn.mock.calls.length;
				const { result } = renderExecution(session);

				const task = result.current.spawnAgentForSession(session.id, 'Task', undefined, {
					isAutoRun: true,
					...options,
				});
				await waitFor(() => {
					expect(mockProcess.spawn).toHaveBeenCalledTimes(spawnsBefore + 1);
				});
				act(() => {
					onExitHandler?.(mockProcess.spawn.mock.calls[spawnsBefore][0].sessionId as string);
				});
				await task;

				expect(recordQuery).toHaveBeenCalledTimes(1);
				return recordQuery.mock.calls[0][0] as unknown as Record<string, unknown>;
			};

			const sessionWith = (overrides: Partial<Session> = {}) =>
				createMockSession({
					state: 'busy',
					aiTabs: [createMockTab({ state: 'busy' })],
					...overrides,
				});

			it('names no source and no tier for a task on the provider', async () => {
				const row = await recordedRow(sessionWith(), { modelOverride: 'opus' });

				expect(row).toMatchObject({ source: 'auto' });
				expect(row).not.toHaveProperty('runOnEndpoint');
				expect(row).not.toHaveProperty('runOnModel');
				expect(row).not.toHaveProperty('routedTier');
			});

			it("names the agent's own model source when the task names no place", async () => {
				const row = await recordedRow(sessionWith({ runOn: ollama }), {});

				expect(row).toMatchObject({ runOnEndpoint: 'ep-ollama', runOnModel: 'qwen3:latest' });
			});

			it("names the tier's source when a tier chose the place, over the agent's own", async () => {
				const row = await recordedRow(sessionWith({ runOn: ollama }), {
					modelOverride: local.model,
					runOnOverride: local,
				});

				expect(row).toMatchObject({ runOnEndpoint: 'maestro-server', runOnModel: 'qwen3.5-4b' });
			});

			it('names no source when a tier sends an agent on a source back to the provider', async () => {
				const row = await recordedRow(sessionWith({ runOn: ollama }), {
					modelOverride: 'opus',
					runOnOverride: { type: 'provider' },
				});

				expect(row).not.toHaveProperty('runOnEndpoint');
				expect(row).not.toHaveProperty('runOnModel');
			});

			it("records the tier Auto's router chose for the task, and never sends the stamp to the agent", async () => {
				const row = await recordedRow(sessionWith(), {
					modelOverride: local.model,
					runOnOverride: local,
					autoStamp: {
						status: 'routed',
						runOn: local,
						route: { tier: 'low', effort: 'low', engine: 'Embedding router', calibrated: false },
					},
				});

				expect(row).toMatchObject({
					runOnEndpoint: 'maestro-server',
					runOnModel: 'qwen3.5-4b',
					routedTier: 'low',
				});
				const spawnConfig = mockProcess.spawn.mock.calls.at(-1)?.[0];
				expect(spawnConfig).not.toHaveProperty('autoStamp');
			});

			it('records no tier for a task whose router was off', async () => {
				const row = await recordedRow(sessionWith(), {
					autoStamp: {
						status: 'router-off',
						route: { skipped: 'off', detail: 'Model routing is off.' },
					},
				});

				expect(row).not.toHaveProperty('routedTier');
			});
		});

		it('keeps the session values when no overrides are supplied', async () => {
			const session = createMockSession({
				state: 'busy',
				customModel: 'session-model',
				customEffort: 'low',
				aiTabs: [createMockTab({ state: 'busy' })],
			});

			const { result } = renderExecution(session);

			const spawnPromise = result.current.spawnAgentForSession(
				session.id,
				'Batch task',
				undefined,
				{
					isAutoRun: true,
				}
			);

			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			});

			const spawnConfig = mockProcess.spawn.mock.calls[0][0];
			expect(spawnConfig.sessionCustomModel).toBe('session-model');
			expect(spawnConfig.sessionCustomEffort).toBe('low');

			act(() => {
				onExitHandler?.(spawnConfig.sessionId as string);
			});
			await spawnPromise;
		});

		it('falls back per-field when only one override is set', async () => {
			const session = createMockSession({
				state: 'busy',
				customModel: 'session-model',
				customEffort: 'low',
				aiTabs: [createMockTab({ state: 'busy' })],
			});

			const { result } = renderExecution(session);

			const spawnPromise = result.current.spawnAgentForSession(
				session.id,
				'Batch task',
				undefined,
				{
					isAutoRun: true,
					modelOverride: 'run-model',
				}
			);

			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			});

			const spawnConfig = mockProcess.spawn.mock.calls[0][0];
			expect(spawnConfig.sessionCustomModel).toBe('run-model');
			expect(spawnConfig.sessionCustomEffort).toBe('low');

			act(() => {
				onExitHandler?.(spawnConfig.sessionId as string);
			});
			await spawnPromise;
		});
	});

	it('queues the next item and logs queued messages', async () => {
		const queuedItem: QueuedItem = {
			id: 'queued-1',
			timestamp: 1700000000100,
			tabId: 'tab-1',
			type: 'message',
			text: 'Queued message',
		};
		const session = createMockSession({
			executionQueue: [queuedItem],
		});
		const sessionsRef = { current: [session] };
		const setSessions = vi.fn();
		const processQueuedItemRef = { current: vi.fn().mockResolvedValue(undefined) };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions,
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnAgentForSession(
			session.id,
			'Next prompt',
			'/worktree'
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		const spawnConfig = mockProcess.spawn.mock.calls[0][0];
		const targetSessionId = spawnConfig.sessionId as string;

		vi.useFakeTimers();
		act(() => {
			onExitHandler?.(targetSessionId);
		});

		await spawnPromise;
		vi.runAllTimers();

		const updateFn = setSessions.mock.calls[0][0];
		const [updatedSession] = updateFn([session]);

		expect(updatedSession.state).toBe('busy');
		expect(updatedSession.executionQueue).toHaveLength(0);
		expect(updatedSession.aiTabs[0].logs[0].text).toBe('Queued message');
		expect(processQueuedItemRef.current).toHaveBeenCalledWith(session.id, queuedItem);
	});

	it('spawns a background synopsis session with resume ID', async () => {
		const session = createMockSession();
		const sessionsRef = { current: [session] };
		const setSessions = vi.fn();
		const processQueuedItemRef = { current: null };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions,
				processQueuedItemRef,
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-123',
			'Summarize session',
			'claude-code'
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
		await waitFor(() => {
			expect(mockProcess.onData).toHaveBeenCalledTimes(1);
		});

		const spawnConfig = mockProcess.spawn.mock.calls[0][0];
		const targetSessionId = spawnConfig.sessionId as string;

		act(() => {
			onDataHandler?.(targetSessionId, 'Summary');
			onSessionIdHandler?.(targetSessionId, 'agent-session-999');
			onUsageHandler?.(targetSessionId, baseUsage);
			onUsageHandler?.(targetSessionId, {
				...baseUsage,
				inputTokens: 4,
				outputTokens: 1,
				totalCostUsd: 0.04,
			});
			onExitHandler?.(targetSessionId);
		});

		const resultData = await spawnPromise;

		expect(spawnConfig.agentSessionId).toBe('resume-123');
		expect(resultData).toEqual({
			success: true,
			response: 'Summary',
			agentSessionId: 'agent-session-999',
			contextUsage: 0,
			usageStats: {
				...baseUsage,
				inputTokens: 5,
				outputTokens: 3,
				totalCostUsd: 0.05,
				reasoningTokens: undefined,
			},
		});
	});

	it('auto-dismisses flash notifications', () => {
		vi.useFakeTimers();
		const session = createMockSession();
		const sessionsRef = { current: [session] };
		const setFlashNotification = vi.fn();
		const setSuccessFlashNotification = vi.fn();

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef: { current: null },
				setFlashNotification,
				setSuccessFlashNotification,
			})
		);

		act(() => {
			result.current.showFlashNotification('Saved');
			result.current.showSuccessFlash('Done');
		});

		expect(setFlashNotification).toHaveBeenCalledWith('Saved');
		expect(setSuccessFlashNotification).toHaveBeenCalledWith('Done');

		act(() => {
			vi.advanceTimersByTime(2000);
		});

		expect(setFlashNotification).toHaveBeenCalledWith(null);
		expect(setSuccessFlashNotification).toHaveBeenCalledWith(null);
	});

	it('cancels pending synopsis sessions when cancelPendingSynopsis is called', async () => {
		const mockKill = vi.fn().mockResolvedValue(true);
		window.maestro.process.kill = mockKill;

		const session = createMockSession();
		const sessionsRef = { current: [session] };
		const setSessions = vi.fn();

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions,
				processQueuedItemRef: { current: null },
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		// Spawn a synopsis session (don't wait for it to complete)
		const spawnPromise = result.current.spawnBackgroundSynopsis(
			session.id,
			session.cwd,
			'resume-123',
			'Summarize session',
			'claude-code'
		);

		await waitFor(() => {
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		// Cancel the pending synopsis
		await act(async () => {
			await result.current.cancelPendingSynopsis(session.id);
		});

		// Should have called kill on the synopsis session
		expect(mockKill).toHaveBeenCalledTimes(1);
		expect(mockKill.mock.calls[0][0]).toMatch(new RegExp(`^${session.id}-synopsis-\\d+$`));

		// Clean up: trigger exit so the promise resolves
		const spawnConfig = mockProcess.spawn.mock.calls[0][0];
		const targetSessionId = spawnConfig.sessionId as string;
		act(() => {
			onExitHandler?.(targetSessionId);
		});

		await spawnPromise;
	});

	it('does nothing when cancelPendingSynopsis is called with no pending synopses', async () => {
		const mockKill = vi.fn().mockResolvedValue(true);
		window.maestro.process.kill = mockKill;

		const session = createMockSession();
		const sessionsRef = { current: [session] };

		const { result } = renderHook(() =>
			useAgentExecution({
				activeSessionId: session.id,
				sessionsRef,
				setSessions: vi.fn(),
				processQueuedItemRef: { current: null },
				setFlashNotification: vi.fn(),
				setSuccessFlashNotification: vi.fn(),
			})
		);

		// Cancel with no pending synopses
		await act(async () => {
			await result.current.cancelPendingSynopsis(session.id);
		});

		// Should not have called kill
		expect(mockKill).not.toHaveBeenCalled();
	});

	// ========================================================================
	// Auto Run batch watchdog (inactivity + absolute max-duration)
	// ========================================================================
	//
	// Regression for the multi-document Auto Run hang: a stuck-but-chatty agent
	// keeps emitting output (resetting the silence timer) but never finishes, so
	// the silence-based inactivity watchdog never fires and the per-document loop
	// (which only advances once processTask resolves) hangs forever. The
	// absolute max-duration cap resolves the task regardless of output so the
	// batch loop can terminate the document and move on.
	describe('batch watchdog', () => {
		function renderForWatchdog(session: Session) {
			return renderHook(() =>
				useAgentExecution({
					activeSessionId: session.id,
					sessionsRef: { current: [session] },
					setSessions: vi.fn(),
					processQueuedItemRef: { current: null },
					setFlashNotification: vi.fn(),
					setSuccessFlashNotification: vi.fn(),
				})
			);
		}

		it('force-kills a chatty-but-stuck task once the absolute max-duration cap is exceeded, even while output keeps arriving', async () => {
			vi.useFakeTimers();
			const mockKill = vi.fn().mockResolvedValue(true);
			window.maestro.process.kill = mockKill;
			// Inactivity is generous; cap is short. Output keeps flowing so the
			// silence watchdog can NEVER fire, only the absolute cap can.
			useSettingsStore.setState({
				autoRunInactivityTimeoutMin: 10,
				autoRunMaxTaskDurationMin: 1,
			} as any);

			const session = createMockSession({ state: 'busy' });
			const { result } = renderForWatchdog(session);

			const spawnPromise = result.current.spawnAgentForSession(
				session.id,
				'Batch task',
				undefined,
				{
					isAutoRun: true,
				}
			);

			// Flush the async spawn setup so the process spawns and the watchdog
			// interval is registered under fake timers.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			const targetSessionId = mockProcess.spawn.mock.calls[0][0].sessionId as string;

			// Emit output at 30s, keeps the silence timer well under the 10-min
			// inactivity threshold for the rest of the run.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(30 * 1000);
				onDataHandler?.(targetSessionId, 'still working...');
			});
			expect(mockKill).not.toHaveBeenCalled();

			// Cross the 1-minute absolute cap.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(45 * 1000);
			});

			const res = await spawnPromise;
			expect(mockKill).toHaveBeenCalledWith(targetSessionId);
			expect(res.success).toBe(false);
			expect(res.errorKind).toBe('watchdog-timeout');
		});

		it('still force-kills on silence via the inactivity watchdog when no max-duration cap is set', async () => {
			vi.useFakeTimers();
			const mockKill = vi.fn().mockResolvedValue(true);
			window.maestro.process.kill = mockKill;
			useSettingsStore.setState({
				autoRunInactivityTimeoutMin: 1,
				autoRunMaxTaskDurationMin: 0, // unlimited (absolute cap disabled)
			} as any);

			const session = createMockSession({ state: 'busy' });
			const { result } = renderForWatchdog(session);

			const spawnPromise = result.current.spawnAgentForSession(
				session.id,
				'Batch task',
				undefined,
				{
					isAutoRun: true,
				}
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			const targetSessionId = mockProcess.spawn.mock.calls[0][0].sessionId as string;

			// No output at all → silence crosses the 1-minute inactivity threshold.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(75 * 1000);
			});

			const res = await spawnPromise;
			expect(mockKill).toHaveBeenCalledWith(targetSessionId);
			expect(res.errorKind).toBe('watchdog-stalled');
		});

		// #1962: stream-json providers (Claude Code) emit `data` only for the final
		// result, so mid-turn tool calls, thinking and usage must count as activity
		// or the silence watchdog becomes a wall-clock limit on busy tasks.
		it('treats tool executions, thinking chunks and usage as activity for the inactivity watchdog', async () => {
			vi.useFakeTimers();
			const mockKill = vi.fn().mockResolvedValue(true);
			window.maestro.process.kill = mockKill;
			useSettingsStore.setState({
				autoRunInactivityTimeoutMin: 1,
				autoRunMaxTaskDurationMin: 0,
			} as any);

			const session = createMockSession({ state: 'busy' });
			const { result } = renderForWatchdog(session);

			const spawnPromise = result.current.spawnAgentForSession(
				session.id,
				'Batch task',
				undefined,
				{
					isAutoRun: true,
				}
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			const targetSessionId = mockProcess.spawn.mock.calls[0][0].sessionId as string;

			// No `data` at all, but a non-data event every 45s for 4.5 minutes,
			// far past the 1-minute silence threshold measured from the start.
			const pulses = [
				() =>
					onToolExecutionHandler?.(targetSessionId, { toolName: 'Bash', timestamp: Date.now() }),
				() => onThinkingChunkHandler?.(targetSessionId, 'thinking...'),
				() => onUsageHandler?.(targetSessionId, baseUsage),
			];
			for (let i = 0; i < 6; i++) {
				await act(async () => {
					await vi.advanceTimersByTimeAsync(45 * 1000);
					pulses[i % pulses.length]();
				});
			}
			expect(mockKill).not.toHaveBeenCalled();

			// Events stop: silence now crosses the threshold and the watchdog fires.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(75 * 1000);
			});

			const res = await spawnPromise;
			expect(mockKill).toHaveBeenCalledWith(targetSessionId);
			expect(res.errorKind).toBe('watchdog-stalled');
		});

		it('never starts a watchdog when both inactivity and max-duration are unlimited (0)', async () => {
			vi.useFakeTimers();
			const mockKill = vi.fn().mockResolvedValue(true);
			window.maestro.process.kill = mockKill;
			useSettingsStore.setState({
				autoRunInactivityTimeoutMin: 0,
				autoRunMaxTaskDurationMin: 0,
			} as any);

			const session = createMockSession({ state: 'busy' });
			const { result } = renderForWatchdog(session);

			const spawnPromise = result.current.spawnAgentForSession(
				session.id,
				'Batch task',
				undefined,
				{
					isAutoRun: true,
				}
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			const targetSessionId = mockProcess.spawn.mock.calls[0][0].sessionId as string;

			// Advance well past any plausible cap; nothing should kill the task.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(13 * 60 * 60 * 1000);
			});
			expect(mockKill).not.toHaveBeenCalled();

			// Clean up: exit so the promise resolves.
			act(() => {
				onExitHandler?.(targetSessionId);
			});
			await spawnPromise;
		});
	});

	describe('effort refused by the provider', () => {
		// What the agent-error listener sees when the API answers the effort a
		// turn asked for with a 400. The turn never ran. `observeEffortRejection`
		// is the call that listener makes for every agent error.
		const refusal = (value: string) => ({
			agentId: 'claude-code',
			message: `{"type":"error","error":{"message":"Unsupported value: '${value}' is not supported with the 'some-model' model. Supported values are: 'medium', 'high'.","type":"invalid_request_error","param":"reasoning.effort","code":"unsupported_value"},"status":400}`,
		});

		afterEach(() => {
			resetEffortRejections();
		});

		const renderExecution = (session: Session) =>
			renderHook(() =>
				useAgentExecution({
					activeSession: session,
					sessionsRef: { current: [session] },
					setSessions: vi.fn(),
					processQueuedItemRef: { current: null },
					setFlashNotification: vi.fn(),
					setSuccessFlashNotification: vi.fn(),
				})
			);

		it('re-runs an Auto Run task at the agent own effort instead of failing it', async () => {
			const session = createMockSession({ customEffort: 'medium' });
			const { result } = renderExecution(session);

			const spawnPromise = result.current.spawnAgentForSession(
				session.id,
				'Do the task',
				undefined,
				{
					isAutoRun: true,
					modelOverride: 'opus',
					effortOverride: 'max',
				}
			);
			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			});
			const firstId = mockProcess.spawn.mock.calls[0][0].sessionId as string;
			expect(mockProcess.spawn.mock.calls[0][0].sessionCustomEffort).toBe('max');

			observeEffortRejection(firstId, refusal('max'));
			await act(async () => {
				(onExitHandler as (sid: string, code: number) => void)(firstId, 1);
			});

			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
			});
			const retry = mockProcess.spawn.mock.calls[1][0];
			// The override is gone, so the session's own effort is what is sent.
			expect(retry.sessionCustomEffort).toBe('medium');
			// Everything else about the task is unchanged.
			expect(retry.sessionCustomModel).toBe('opus');
			expect(retry.prompt).toBe('Do the task');
			expect(retry.querySource).toBe('auto');

			onDataHandler?.(retry.sessionId, 'done');
			await act(async () => {
				(onExitHandler as (sid: string, code: number) => void)(retry.sessionId, 0);
			});

			const outcome = await spawnPromise;
			expect(outcome.success).toBe(true);
			expect(outcome.response).toBe('done');
		});

		it.each([
			['Auto Run override, equal inherited effort', true, 'LOW', 'low', 1],
			['Auto Run override, distinct but unqualified fallback', true, 'LOW', 'high', 1],
			['explicit override', false, 'LOW', 'high', 1],
			['unknown override provenance', true, 'LOW', undefined, 1],
			['explicit session effort and zero exit', false, undefined, 'LOW', 0],
			['provider effort unknown to renderer', true, undefined, undefined, 1],
		] as const)(
			'preserves Grok refusal without retry for %s',
			async (_name, isAutoRun, effortOverride, customEffort, exitCode) => {
				vi.mocked(window.maestro.agents.get).mockResolvedValue({
					id: 'grok',
					command: 'grok',
					args: [],
				} as Awaited<ReturnType<typeof window.maestro.agents.get>>);
				const session = createMockSession({
					toolType: 'grok',
					customModel: 'grok-test-model',
					customEffort,
					customEnvVars: { GROK_HOME: 'synthetic-account' },
					sessionSshRemoteConfig: { enabled: true, remoteId: 'synthetic-host' },
				});
				const unsubscribeError = vi.fn();
				mockProcess.onAgentError.mockImplementationOnce((handler) => {
					onAgentErrorHandler = handler;
					return unsubscribeError;
				});
				const { result } = renderExecution(session);
				const spawnPromise = result.current.spawnAgentForSession(
					session.id,
					'Do the task',
					undefined,
					{ isAutoRun, effortOverride }
				);
				await waitFor(() => expect(mockProcess.spawn).toHaveBeenCalledTimes(1));
				const first = mockProcess.spawn.mock.calls[0][0];
				expect(first).toMatchObject({
					toolType: 'grok',
					command: 'grok',
					cwd: session.cwd,
					sessionCustomModel: session.customModel,
					sessionCustomEffort: effortOverride ?? customEffort,
					sessionCustomEnvVars: session.customEnvVars,
					sessionSshRemoteConfig: session.sessionSshRemoteConfig,
					querySource: isAutoRun ? 'auto' : 'user',
				});
				// These origins share an API with no hint-provenance or validated-menu
				// input. Even diagnostic supported values cannot authorize a retry.
				const nativeError = {
					agentId: 'grok',
					message: "--effort/--reasoning-effort: unknown effort level 'LOW'; use one of: high",
				};
				expect(isEffortFallbackArmed(first.sessionId)).toBe(false);
				expect(observeEffortRejection(first.sessionId, nativeError)?.value).toBe('LOW');
				expect(getEffortRejection('grok', 'low')?.value).toBe('LOW');
				await act(async () => {
					onAgentErrorHandler?.('unrelated-process', { message: 'unrelated failure' });
					onAgentErrorHandler?.(first.sessionId, nativeError);
					onAgentErrorHandler?.(first.sessionId, { message: 'later generic exit error' });
					(onExitHandler as (sid: string, code: number) => void)(first.sessionId, exitCode);
				});
				expect(await spawnPromise).toMatchObject({
					success: false,
					response: '',
					error: nativeError.message,
					errorKind: 'process-exit',
				});
				expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
				expect(unsubscribeError).toHaveBeenCalledOnce();
				expect(isEffortFallbackArmed(first.sessionId)).toBe(false);
			}
		);

		it('preserves a resumed Grok synopsis refusal without dropping inherited effort', async () => {
			vi.mocked(window.maestro.agents.get).mockResolvedValue({
				id: 'grok',
				command: 'grok',
				args: [],
			} as Awaited<ReturnType<typeof window.maestro.agents.get>>);
			const session = createMockSession({ toolType: 'grok' });
			const config = {
				customModel: 'grok-test-model',
				customEffort: 'LOW',
				customEnvVars: { GROK_HOME: 'synthetic-account' },
				sessionSshRemoteConfig: { enabled: true, remoteId: 'synthetic-host' },
			};
			const { result } = renderExecution(session);
			const spawnPromise = result.current.spawnBackgroundSynopsis(
				session.id,
				session.cwd,
				'resume-grok',
				'Summarize session',
				'grok',
				config
			);
			await waitFor(() => expect(mockProcess.spawn).toHaveBeenCalledTimes(1));
			const first = mockProcess.spawn.mock.calls[0][0];
			expect(first).toMatchObject({
				toolType: 'grok',
				agentSessionId: 'resume-grok',
				cwd: session.cwd,
				sessionCustomModel: config.customModel,
				sessionCustomEffort: 'LOW',
				sessionCustomEnvVars: config.customEnvVars,
				sessionSshRemoteConfig: config.sessionSshRemoteConfig,
			});
			expect(isEffortFallbackArmed(first.sessionId)).toBe(false);
			const nativeError = {
				agentId: 'grok',
				message: "--effort/--reasoning-effort: unknown effort level 'LOW'; use one of: high",
			};
			observeEffortRejection(first.sessionId, nativeError);
			await act(async () => {
				onAgentErrorHandler?.(first.sessionId, nativeError);
				(onExitHandler as (sid: string, code: number) => void)(first.sessionId, 1);
			});
			expect(await spawnPromise).toMatchObject({ success: false, error: nativeError.message });
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			expect(isEffortFallbackArmed(first.sessionId)).toBe(false);
		});

		it('does not retry a task that sent no effort override', async () => {
			// The session's own configured effort was refused. That is the user's
			// setting to change, and there is nothing of Maestro's left to drop.
			const session = createMockSession({ customEffort: 'max' });
			const { result } = renderExecution(session);

			const spawnPromise = result.current.spawnAgentForSession(
				session.id,
				'Do the task',
				undefined,
				{
					isAutoRun: true,
				}
			);
			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			});
			const firstId = mockProcess.spawn.mock.calls[0][0].sessionId as string;

			observeEffortRejection(firstId, refusal('max'));
			await act(async () => {
				(onExitHandler as (sid: string, code: number) => void)(firstId, 1);
			});

			const outcome = await spawnPromise;
			expect(outcome.success).toBe(false);
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		it('does not retry an armed task that failed for another reason', async () => {
			const session = createMockSession();
			const { result } = renderExecution(session);

			const spawnPromise = result.current.spawnAgentForSession(
				session.id,
				'Do the task',
				undefined,
				{
					isAutoRun: true,
					effortOverride: 'max',
				}
			);
			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			});
			const firstId = mockProcess.spawn.mock.calls[0][0].sessionId as string;

			observeEffortRejection(firstId, { agentId: 'claude-code', message: 'Not logged in' });
			await act(async () => {
				(onExitHandler as (sid: string, code: number) => void)(firstId, 1);
			});

			const outcome = await spawnPromise;
			expect(outcome.success).toBe(false);
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});

		it('re-runs a synopsis once the cheap effort is refused', async () => {
			const session = createMockSession();
			const { result } = renderExecution(session);

			const spawnPromise = result.current.spawnBackgroundSynopsis(
				session.id,
				session.cwd,
				'resume-123',
				'Summarize session',
				'claude-code',
				{ customModel: 'opus', customEffort: 'high' }
			);
			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			});
			const first = mockProcess.spawn.mock.calls[0][0];
			expect(first.sessionCustomEffort).toBe('low');

			observeEffortRejection(first.sessionId, refusal('low'));
			await act(async () => {
				(onExitHandler as (sid: string, code: number) => void)(first.sessionId, 1);
			});

			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(2);
			});
			const retry = mockProcess.spawn.mock.calls[1][0];
			// The ladder no longer hands out `low`, so the tab's own effort stands.
			expect(retry.sessionCustomEffort).toBe('high');
			// The cheap MODEL is still wanted; only the effort was refused.
			expect(retry.sessionCustomModel).toBe('haiku');
			expect(retry.agentSessionId).toBe('resume-123');

			onDataHandler?.(retry.sessionId, 'A summary');
			await act(async () => {
				(onExitHandler as (sid: string, code: number) => void)(retry.sessionId, 0);
			});

			const outcome = await spawnPromise;
			expect(outcome.success).toBe(true);
			expect(outcome.response).toBe('A summary');
		});

		it('does not loop when the refusal is not one the ladder can act on', async () => {
			// A refusal of some OTHER value leaves `low` in the ladder, so a retry
			// would send the same effort again. It must fail once, not spin.
			const session = createMockSession();
			const { result } = renderExecution(session);

			const spawnPromise = result.current.spawnBackgroundSynopsis(
				session.id,
				session.cwd,
				'resume-123',
				'Summarize session',
				'claude-code'
			);
			await waitFor(() => {
				expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
			});
			const first = mockProcess.spawn.mock.calls[0][0];

			observeEffortRejection(first.sessionId, refusal('ultra'));
			await act(async () => {
				(onExitHandler as (sid: string, code: number) => void)(first.sessionId, 1);
			});

			const outcome = await spawnPromise;
			expect(outcome.success).toBe(false);
			expect(mockProcess.spawn).toHaveBeenCalledTimes(1);
		});
	});
});
