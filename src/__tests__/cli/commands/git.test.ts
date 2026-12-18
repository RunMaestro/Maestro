import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerGitCommands } from '../../../cli/commands/git';
import { commitGitAll, runGitPathAction } from '../../../main/services/gitActions';
import { failFromError, reportResult } from '../../../cli/services/session-command';
import { readLiveSessions, readSshRemotes } from '../../../cli/services/storage';

vi.mock('../../../main/services/gitActions', () => ({
	commitGitAll: vi.fn(),
	runGitPathAction: vi.fn(),
}));
vi.mock('../../../main/utils/remote-git', () => ({ execGit: vi.fn() }));
vi.mock('../../../cli/services/session-command', () => ({
	reportResult: vi.fn(),
	failFromError: vi.fn(),
}));
vi.mock('../../../cli/services/storage', () => ({
	readLiveSessions: vi.fn(),
	readSshRemotes: vi.fn(),
	resolveAgentId: vi.fn(() => 'agent-123'),
}));

function parse(...args: string[]) {
	const program = new Command().exitOverride();
	registerGitCommands(program);
	return program.parseAsync(args, { from: 'user' });
}
beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(readLiveSessions).mockReturnValue([
		{ id: 'agent-123', name: 'Test', toolType: 'codex', cwd: '/repo', projectRoot: '/repo' },
	]);
	vi.mocked(readSshRemotes).mockReturnValue([]);
	vi.mocked(runGitPathAction).mockResolvedValue({ success: true });
	vi.mocked(commitGitAll).mockResolvedValue({
		success: true,
		committed: true,
		commitHash: 'abc1234',
	});
});

describe('git CLI commands', () => {
	it.each(['stage', 'unstage'] as const)(
		'parses %s agent paths and JSON output',
		async (action) => {
			await parse('git', action, 'agent', 'src/a.ts', 'file with spaces', '--json');
			expect(runGitPathAction).toHaveBeenCalledWith(
				{ cwd: '/repo', sshRemote: undefined },
				action,
				['src/a.ts', 'file with spaces']
			);
			expect(reportResult).toHaveBeenCalledWith(
				{ success: true },
				expect.objectContaining({
					json: true,
					jsonExtra: expect.objectContaining({ sessionId: 'agent-123' }),
				})
			);
		}
	);

	it('requires --yes before any revert side effect', async () => {
		await parse('git', 'revert', 'agent', 'a', '--json');
		expect(runGitPathAction).not.toHaveBeenCalled();
		expect(failFromError).toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringContaining('Pass --yes') }),
			true
		);
	});

	it('passes only the named paths to confirmed revert', async () => {
		await parse('git', 'revert', 'agent', 'a', 'b', '--yes', '--json');
		expect(runGitPathAction).toHaveBeenCalledWith(
			{ cwd: '/repo', sshRemote: undefined },
			'revert',
			['a', 'b']
		);
	});

	it('requires a message option and forwards its real value to shared commit', async () => {
		await parse('git', 'commit', 'agent', '-m', 'Fix review', '--json');
		expect(commitGitAll).toHaveBeenCalledWith({ cwd: '/repo', sshRemote: undefined }, 'Fix review');
		await expect(parse('git', 'commit', 'agent')).rejects.toThrow();
	});

	it('uses the configured SSH target and never falls back to local execution', async () => {
		vi.mocked(readLiveSessions).mockReturnValue([
			{
				id: 'agent-123',
				name: 'Test',
				toolType: 'codex',
				cwd: '/repo',
				projectRoot: '/repo',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'remote',
					workingDirOverride: '/remote/repo',
				},
			},
		]);
		await parse('git', 'stage', 'agent', 'a');
		expect(runGitPathAction).not.toHaveBeenCalled();
		expect(failFromError).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'SSH remote not found: remote' }),
			undefined
		);
		const remote = {
			id: 'remote',
			host: 'host',
			username: 'me',
			port: 22,
			name: 'Remote',
			enabled: true,
		};
		vi.mocked(readSshRemotes).mockReturnValue([remote]);
		await parse('git', 'stage', 'agent', 'a');
		expect(runGitPathAction).toHaveBeenCalledWith(
			{ cwd: '/remote/repo', sshRemote: remote },
			'stage',
			['a']
		);
	});
});
