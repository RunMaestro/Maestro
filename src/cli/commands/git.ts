import type { Command } from 'commander';
import { readLiveSessions, readSshRemotes, resolveAgentId } from '../services/storage';
import { failFromError, reportResult } from '../services/session-command';
import { commitGitAll, runGitPathAction, type GitPathAction } from '../../main/services/gitActions';
import { execGit } from '../../main/utils/remote-git';

export async function gitCommand(
	action: GitPathAction | 'commit' | 'status',
	agent: string,
	paths: string[],
	options: { json?: boolean; yes?: boolean; message?: string }
): Promise<void> {
	try {
		if (action === 'revert' && !options.yes) {
			throw new Error(
				'Revert discards staged and working-tree changes and deletes new files. Pass --yes to confirm.'
			);
		}
		const sessions = readLiveSessions();
		const sessionId = resolveAgentId(agent, sessions);
		const session = sessions.find((candidate) => candidate.id === sessionId)!;
		const config = session.sessionSshRemoteConfig;
		const remoteId = session.sshRemoteId || (config?.enabled ? config.remoteId : undefined);
		const sshRemote = remoteId
			? readSshRemotes().find((remote) => remote.id === remoteId)
			: undefined;
		if ((remoteId || config?.enabled) && !sshRemote)
			throw new Error(`SSH remote not found: ${remoteId || '(not configured)'}`);
		const cwd = config?.enabled ? config.workingDirOverride || session.cwd : session.cwd;
		const target = { cwd, sshRemote };
		if (action === 'status') {
			const result = await execGit(
				['status', '--porcelain'],
				cwd,
				sshRemote,
				sshRemote ? cwd : undefined
			);
			reportResult(
				{ success: result.exitCode === 0, error: result.stderr },
				{
					json: options.json,
					successMessage: result.stdout || 'Working tree clean',
					jsonExtra: { sessionId, cwd, status: result.stdout },
				}
			);
			return;
		}
		const result =
			action === 'commit'
				? await commitGitAll(target, options.message || '')
				: await runGitPathAction(target, action, paths);
		reportResult(
			{ ...result },
			{
				json: options.json,
				successMessage: `Git ${action} completed in ${cwd}`,
				jsonExtra: { sessionId, cwd, ...result },
			}
		);
	} catch (error) {
		failFromError(error, options.json);
	}
}

export function registerGitCommands(program: Command): void {
	const git = program
		.command('git')
		.description('Review and change an agent repository (local or SSH)');
	for (const action of ['stage', 'unstage', 'revert'] as const) {
		const command = git
			.command(`${action} <agent> <paths...>`)
			.description(
				action === 'revert'
					? 'Discard selected changes and delete selected new files (requires --yes)'
					: `${action === 'stage' ? 'Stage' : 'Unstage'} repository-relative paths`
			)
			.option('--json', 'Output as JSON (for scripting)');
		if (action === 'revert')
			command.option('--yes', 'Confirm discarding changes and deleting new files');
		command.action((agent, paths, options) => gitCommand(action, agent, paths, options));
	}
	git
		.command('commit <agent>')
		.description('Stage and commit all pending changes, including new files')
		.requiredOption('-m, --message <message>', 'Commit message')
		.option('--json', 'Output as JSON (for scripting)')
		.action((agent, options) => gitCommand('commit', agent, [], options));
	git
		.command('status <agent>')
		.description('Read staged, working-tree, and untracked file status')
		.option('--json', 'Output as JSON (for scripting)')
		.action((agent, options) => gitCommand('status', agent, [], options));
}
