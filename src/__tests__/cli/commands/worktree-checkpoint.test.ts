/**
 * @file worktree-checkpoint.test.ts
 * @description Tests for `maestro-cli worktree checkpoint create|list|restore|delete`.
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies, mockMaestroClientReply } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));
vi.mock('../../../cli/services/storage', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliStorage()
);

import {
	worktreeCheckpointCreate,
	worktreeCheckpointDelete,
	worktreeCheckpointList,
	worktreeCheckpointRestore,
} from '../../../cli/commands/worktree-checkpoint';
import {
	CommandTimeoutError,
	MaestroNotRunningError,
	withMaestroClient,
} from '../../../cli/services/maestro-client';
import { readLiveSessions, resolveAgentId } from '../../../cli/services/storage';

interface Options {
	agent?: string;
	json?: boolean;
}

const VERBS: Array<[string, (options: Options) => Promise<void>]> = [
	['create', (options) => worktreeCheckpointCreate(options)],
	['list', (options) => worktreeCheckpointList(options)],
	['restore', (options) => worktreeCheckpointRestore('ckpt-1', options)],
	['delete', (options) => worktreeCheckpointDelete('ckpt-1', options)],
];

describe('worktree checkpoint', () => {
	const spies = useCliProcessSpies(
		{
			exitBehavior: (code) => {
				throw new Error(`__exit__${code}`);
			},
		},
		() => {
			vi.mocked(resolveAgentId).mockImplementation((id: string) => id);
			vi.mocked(readLiveSessions).mockReturnValue([]);
		}
	);

	/** The one JSON document a script reads from stdout. */
	const onlyJson = () => {
		expect(spies.consoleSpy).toHaveBeenCalledTimes(1);
		expect(spies.consoleErrorSpy).not.toHaveBeenCalled();
		return spies.getJsonOutput();
	};

	describe.each(VERBS)('%s', (_verb, run) => {
		it.each(['Agent not found: nope', "Ambiguous agent name 'nope'. Matches:\n  a\n  b"])(
			'reports a bad --agent as JSON (%s)',
			async (message) => {
				vi.mocked(resolveAgentId).mockImplementation(() => {
					throw new Error(message);
				});

				await expect(run({ agent: 'nope', json: true })).rejects.toThrow('__exit__1');

				expect(onlyJson()).toEqual({ success: false, error: message });
				expect(withMaestroClient).not.toHaveBeenCalled();
			}
		);

		it('reports a bad --agent as text without --json', async () => {
			vi.mocked(resolveAgentId).mockImplementation(() => {
				throw new Error('Agent not found: nope');
			});

			await expect(run({ agent: 'nope' })).rejects.toThrow('__exit__1');

			expect(spies.consoleSpy).not.toHaveBeenCalled();
			expect(spies.getErrorOutput()).toBe('Error: Agent not found: nope');
		});

		it('reports a directory no agent owns as JSON', async () => {
			await expect(run({ json: true })).rejects.toThrow('__exit__1');

			expect(onlyJson()).toMatchObject({
				success: false,
				error: expect.stringContaining("not inside any agent's working directory"),
			});
		});

		it('exits 3 when the desktop app is not running', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(
				new MaestroNotRunningError('no-discovery-file')
			);

			await expect(run({ agent: 'agent-1', json: true })).rejects.toThrow('__exit__3');

			expect(onlyJson()).toMatchObject({ success: false, code: 'MAESTRO_NOT_RUNNING' });
		});
	});

	it.each([VERBS[0], VERBS[2]])(
		'says a timed-out %s may still finish, and how to check',
		async (_verb, run) => {
			vi.mocked(withMaestroClient).mockRejectedValue(
				new CommandTimeoutError('worktree_checkpoint')
			);

			await expect(run({ agent: 'agent-1', json: true })).rejects.toThrow('__exit__5');

			expect(onlyJson().error).toContain('worktree checkpoint list --agent agent-1');
		}
	);

	it('names the kept nested repositories and the undo command after a restore', async () => {
		mockMaestroClientReply(withMaestroClient, () => ({
			success: true,
			safetyCheckpoint: { id: 'safety-1' },
			keptNestedRepositories: ['vendor/lib'],
		}));

		await worktreeCheckpointRestore('ckpt-1', { agent: 'agent-1' });

		expect(spies.getLogOutput()).toContain(
			'maestro-cli worktree checkpoint restore safety-1 --agent agent-1'
		);
		expect(spies.getLogOutput()).toContain('vendor/lib');
	});

	it('says which agent turn asks for the restore, so the desktop can let it through', async () => {
		vi.stubEnv('MAESTRO_CALLER_AGENT_ID', 'agent-1');
		const sendCommand = vi.fn(async () => ({ success: true }));
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({ sendCommand } as unknown as Parameters<typeof action>[0])
		);

		await worktreeCheckpointRestore('ckpt-1', { agent: 'agent-1' });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'worktree_checkpoint_restore', fromSessionId: 'agent-1' }),
			'worktree_checkpoint_restore_result',
			expect.any(Number)
		);
		vi.unstubAllEnvs();
	});
});
