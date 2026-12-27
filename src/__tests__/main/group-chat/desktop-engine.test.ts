/**
 * @file desktop-engine.test.ts
 * @description The desktop's binding of the group chat engine: the launcher it hands
 * the engine, and the agent directory its setters fill.
 *
 * What the engine does with them is covered in
 * `src/shared/maestro-lib/groupchat/__tests__/router.test.ts` and, end to end through
 * the shims, `group-chat-router.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: vi.fn(() => '/tmp/maestro-test') } }));
vi.mock('electron-store', async () =>
	(await import('../../helpers/mockElectronStore')).createElectronStoreMock()
);
vi.mock('../../../main/prompt-manager', () => ({ getPrompt: vi.fn(() => '') }));

const mockSpawnGroupChatAgent = vi.fn();
vi.mock('../../../main/group-chat/spawnGroupChatAgent', () => ({
	spawnGroupChatAgent: (...args: unknown[]) => mockSpawnGroupChatAgent(...args),
}));

import {
	createDesktopGroupChatLauncher,
	desktopGroupChatEngine,
	desktopLauncherFor,
	setSshStore,
} from '../../../main/group-chat/desktop-engine';
import {
	finishGroupChatTurn,
	resetGroupChatTurnMetricsForTests,
} from '../../../main/group-chat/group-chat-turn-metrics';
import { installHostedLaunchGuard } from '../../../main/utils/hosted-launch-guard';
import type { IProcessManager } from '../../../main/group-chat/group-chat-moderator';
import type { GroupChatSpawn } from '../../../shared/maestro-lib/groupchat/types';

describe('desktop group chat launcher', () => {
	let processManager: IProcessManager;
	const detector = { getAgent: vi.fn() };

	beforeEach(() => {
		vi.clearAllMocks();
		processManager = {
			spawn: vi.fn().mockReturnValue({ pid: 1, success: true }),
			write: vi.fn().mockReturnValue(true),
			kill: vi.fn().mockReturnValue(true),
		};
	});

	const spawn: GroupChatSpawn = {
		processId: 'group-chat-abc-moderator-1',
		providerId: 'claude-code',
		agent: { id: 'claude-code', command: 'claude', args: [] } as never,
		command: '/usr/local/bin/claude',
		args: ['--print'],
		cwd: '/home/me',
		prompt: 'hello',
		customEnvVars: { A: '1' },
		agentConfigValues: { model: 'x' },
		sshRemoteConfig: { enabled: true, remoteId: 'r1' },
		tokenMode: 'interactive',
		maestroPPath: '/opt/maestro-p',
		readOnlyMode: true,
		debugLabel: 'moderator',
		maxWaitSeconds: 600,
	};

	it('starts a turn through spawnGroupChatAgent with the process manager and registered SSH store', async () => {
		const sshStore = { getSshRemotes: vi.fn(() => []) };
		setSshStore(sshStore as never);
		mockSpawnGroupChatAgent.mockResolvedValue({ pid: 77, success: true });

		const launcher = createDesktopGroupChatLauncher(processManager, detector);
		const result = await launcher.runner.start(spawn);

		expect(result).toEqual({ pid: 77, success: true });
		expect(mockSpawnGroupChatAgent).toHaveBeenCalledWith({
			sessionId: 'group-chat-abc-moderator-1',
			agentId: 'claude-code',
			agent: spawn.agent,
			command: '/usr/local/bin/claude',
			args: ['--print'],
			cwd: '/home/me',
			prompt: 'hello',
			customEnvVars: { A: '1' },
			agentConfigValues: { model: 'x' },
			sshRemoteConfig: { enabled: true, remoteId: 'r1' },
			sshStore,
			tokenMode: 'interactive',
			maestroPPath: '/opt/maestro-p',
			processManager,
			readOnlyMode: true,
			debugLabel: 'moderator',
			maxWaitSeconds: 600,
		});
	});

	it('stops a turn by killing its full process id', () => {
		const launcher = createDesktopGroupChatLauncher(processManager, detector);

		launcher.runner.stop('group-chat-abc-moderator-1');

		expect(processManager.kill).toHaveBeenCalledWith('group-chat-abc-moderator-1');
	});

	describe('a hosted participant', () => {
		const runTurn = vi.fn();
		const processId = 'group-chat-abc-participant-Docs-1';
		const participant: GroupChatSpawn = {
			...spawn,
			processId,
			launchFeature: 'group-chat-participant',
			ownerAgentId: 'agent-1',
			readOnlyMode: false,
			resumeProviderSessionId: 's0',
		};
		const reports = () => ({
			session: vi.spyOn(desktopGroupChatEngine, 'sessionAnnounced').mockResolvedValue(undefined),
			ended: vi.spyOn(desktopGroupChatEngine, 'turnEnded').mockResolvedValue(undefined as never),
		});

		beforeEach(() => {
			installHostedLaunchGuard({
				sessions: () => [{ id: 'agent-1', liftedTo: { peer: 'box', agentId: 'h1', at: 1 } }],
				hostedEnabled: () => true,
				runTurn,
			});
		});
		afterEach(() => {
			installHostedLaunchGuard(null);
			resetGroupChatTurnMetricsForTests();
			vi.restoreAllMocks();
		});

		it('takes its turn on the host, resuming its session, and reports the answer', async () => {
			const { session, ended } = reports();
			runTurn.mockResolvedValue({ status: 'completed', answer: 'I agree', agentSessionId: 's1' });
			const launcher = createDesktopGroupChatLauncher(processManager, detector);

			await expect(launcher.runner.start(participant)).resolves.toEqual({ success: true });
			await vi.waitFor(() => expect(ended).toHaveBeenCalled(), { interval: 5 });

			expect(runTurn).toHaveBeenCalledWith(
				expect.objectContaining({ prompt: 'hello', permissionMode: 'full', resumeSessionId: 's0' })
			);
			expect(session).toHaveBeenCalledWith(processId, 's1');
			expect(ended).toHaveBeenCalledWith(
				{ processId, text: 'I agree', rawOutput: '', exitCode: 0 },
				launcher
			);
			expect(mockSpawnGroupChatAgent).not.toHaveBeenCalled();
		});

		it('measures and prices the turn, which no local spawn would start the clock for', async () => {
			const { ended } = reports();
			// Only a real chat id parses to its owner, so this turn carries a UUID.
			const chatId = '550e8400-e29b-41d4-a716-446655440000';
			runTurn.mockResolvedValue({
				status: 'completed',
				answer: 'Done',
				usage: {
					inputTokens: 1_000_000,
					outputTokens: 10_000,
					cacheReadInputTokens: 900_000,
					cacheCreationInputTokens: 0,
					totalCostUsd: 0,
					contextWindow: 0,
				},
			});
			await createDesktopGroupChatLauncher(processManager, detector).runner.start({
				...participant,
				processId: `group-chat-${chatId}-participant-Docs-1702934567890`,
				providerId: 'codex',
			});
			await vi.waitFor(() => expect(ended).toHaveBeenCalled(), { interval: 5 });
			await desktopGroupChatEngine.drainUsageUpdates();

			const measured = finishGroupChatTurn(chatId, 'Docs');
			expect(measured.tokenCount).toBe(1_010_000);
			expect(measured.cost).toBeGreaterThan(0);
			expect(measured.costEstimated).toBe(true);
		});

		it('ends the turn with the reason when the host cannot run it, and starts nothing here', async () => {
			const { ended } = reports();
			runTurn.mockResolvedValue({ status: 'failed', error: 'box is offline', started: false });
			await createDesktopGroupChatLauncher(processManager, detector).runner.start(participant);
			await vi.waitFor(() => expect(ended).toHaveBeenCalled(), { interval: 5 });
			expect(ended.mock.calls[0][0]).toMatchObject({
				text: expect.stringContaining('box is offline'),
				exitCode: null,
			});
			expect(mockSpawnGroupChatAgent).not.toHaveBeenCalled();
		});

		it('stops the turn on the host, not a process here', async () => {
			const { ended } = reports();
			runTurn.mockImplementation(
				({ signal }: { signal: AbortSignal }) =>
					new Promise((resolve) =>
						signal.addEventListener('abort', () => resolve({ status: 'stopped', started: true }))
					)
			);
			const launcher = createDesktopGroupChatLauncher(processManager, detector);
			await launcher.runner.start(participant);
			launcher.runner.stop(processId);
			await vi.waitFor(() => expect(ended).toHaveBeenCalled(), { interval: 5 });
			expect(processManager.kill).not.toHaveBeenCalled();
		});
	});

	it('resolves an agent through the detector', async () => {
		detector.getAgent.mockResolvedValue({ id: 'codex' });
		const launcher = createDesktopGroupChatLauncher(processManager, detector);

		await expect(launcher.resolveAgent('codex')).resolves.toEqual({ id: 'codex' });
		expect(detector.getAgent).toHaveBeenCalledWith('codex');
	});

	it('builds a launcher only when both the process manager and the detector exist', () => {
		expect(desktopLauncherFor(processManager, detector)).toBeDefined();
		expect(desktopLauncherFor(processManager, undefined)).toBeUndefined();
		expect(desktopLauncherFor(null, detector)).toBeUndefined();
		expect(desktopLauncherFor(undefined, null)).toBeUndefined();
	});
});
