import { beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnAgent } = vi.hoisted(() => ({ spawnAgent: vi.fn() }));
vi.mock('../../../cli/services/agent-spawner', () => ({ spawnAgent }));
vi.mock('../../../cli/services/storage', () => ({
	readSessions: () => [
		{ id: 'a1', toolType: 'acp', acpPresetId: 'codex-acp', customArgs: '--acp' },
	],
	readAgentConfig: () => ({ customEnvVars: { REFUSED: 'yes' } }),
}));

import { runCueAcpTurn } from '../../../cli/services/cue-acp-run';
import type { SpawnAgentOptions } from '../../../cli/services/agent-spawner';
import type { AcpBackgroundRun } from '../../../main/agents/acp-background-run';
import { acpTimeoutMessage } from '../../../shared/maestro-lib/harness/acp/failure';

const run = (overrides: Partial<AcpBackgroundRun> = {}): AcpBackgroundRun => ({
	sessionId: 'cue-run-r1',
	cwd: '/project',
	prompt: 'hello',
	ownerAgentId: 'a1',
	command: 'codex-acp',
	args: ['--acp'],
	customEnvVars: { KEPT: 'yes' },
	permissionMode: 'readonly',
	audience: 'background',
	timeoutMs: 0,
	...overrides,
});

/** A turn that ends only when it is stopped, as the real one does. */
function hang() {
	spawnAgent.mockImplementation(
		(_type, _cwd, _prompt, _session, options: SpawnAgentOptions) =>
			new Promise((resolve) => {
				options.onProcessStarted?.(42);
				options.signal?.addEventListener('abort', () =>
					resolve({ success: false, outcome: 'interrupted' })
				);
			})
	);
}

describe('runCueAcpTurn', () => {
	beforeEach(() => vi.clearAllMocks());

	it("runs a new session with the agent's launch settings and the permission of the run", async () => {
		const usageStats = { inputTokens: 5 };
		spawnAgent.mockResolvedValue({
			success: true,
			response: 'done',
			agentSessionId: 's1',
			usageStats,
		});
		await expect(runCueAcpTurn(run())).resolves.toEqual({
			status: 'completed',
			answer: 'done',
			agentSessionId: 's1',
			usage: usageStats,
		});
		expect(spawnAgent).toHaveBeenCalledExactlyOnceWith(
			'acp',
			'/project',
			'hello',
			undefined,
			expect.objectContaining({
				sessionCustomPath: 'codex-acp',
				acpPresetId: 'codex-acp',
				customArgs: '--acp',
				customEnvVars: { KEPT: 'yes' },
				// Cue refused some variables of the provider. They must not come back here.
				agentConfigValues: { customEnvVars: undefined },
				permissionMode: 'readonly',
				querySource: 'cue',
			})
		);
	});

	it('reports a failure, and whether the agent had started', async () => {
		spawnAgent.mockResolvedValue({ success: false, error: 'no command' });
		await expect(runCueAcpTurn(run())).resolves.toEqual({
			status: 'failed',
			error: 'no command',
			started: false,
		});
	});

	it('tells a stop from a timeout', async () => {
		hang();
		const stop = new AbortController();
		const stopped = runCueAcpTurn(run({ signal: stop.signal }));
		stop.abort();
		await expect(stopped).resolves.toEqual({ status: 'stopped', started: true });

		vi.useFakeTimers();
		try {
			const late = runCueAcpTurn(run({ timeoutMs: 1_000 }));
			await vi.advanceTimersByTimeAsync(1_000);
			await expect(late).resolves.toEqual({
				status: 'timeout',
				error: acpTimeoutMessage(1_000),
				started: true,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it('passes the remote of the agent on, so the turn cannot run on this machine', async () => {
		spawnAgent.mockResolvedValue({ success: false, error: 'No such remote.' });
		const sshRemoteConfig = { enabled: true, remoteId: 'r1' };
		await expect(runCueAcpTurn(run({ sshRemoteConfig }))).resolves.toEqual({
			status: 'failed',
			error: 'No such remote.',
			started: false,
		});
		expect(spawnAgent.mock.calls[0][4]).toMatchObject({
			sshRemoteConfig,
			sessionCustomPath: 'codex-acp',
		});
	});
});
