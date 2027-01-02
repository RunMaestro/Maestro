/**
 * Starting and stopping an `acp` agent on an SSH remote, for the desktop and `maestro-cli`.
 *
 * The agent runs with the remote's own command, in the remote's directory. Every way to
 * start one plans it here, so none of them can run it on this computer instead.
 */

import type { AgentSshRemoteConfig, SshRemoteConfig } from '../../../types';
import type { QuerySource } from '../../../querySource';
import { withoutCallerIdentityEnv } from '../../../agentDelegation';
import { canonicalJson } from '../../../canonicalJson';
import { reapRemoteAgent, SSH_STDIN_REMOTE_SHELL } from '../../control/ssh-remote-signal';
import type { SshProtocolCommand } from '../../launch/ssh-command-builder';
import type { SshRemoteSettingsStore } from '../../launch/ssh-remote-resolver';
import { sshUnresolvedRemoteMessage, wrapSpawnWithSsh } from '../../launch/ssh-spawn-wrapper';
import { ACP_NO_COMMAND_MESSAGE, type AcpLaunchRecord } from './failure';

/** One start of an agent on a remote. Holds environment values, so never log it. */
export interface AcpSshLaunch extends SshProtocolCommand {
	remote: SshRemoteConfig;
	/** What the remote runs. `command` is ssh. */
	agentCommand: string;
	/** The remote directory as the agent's settings name it. */
	cwd: string;
	/** The same for every start with the same settings, so a running process can be kept. */
	identity: string;
}

export interface AcpSshSpec {
	/** As the user typed it: only the remote can tell where it is. */
	command: string;
	args: string[];
	cwd: string;
	/** Start in a new empty directory of the remote instead of `cwd`. The remote removes it. */
	inTemporaryDirectory?: boolean;
	/** All of the environment that crosses to the remote, besides what the remote itself sets. */
	envVars?: Record<string, string>;
	querySource?: QuerySource;
}

export async function planAcpSshLaunch(
	{ command, args, cwd, inTemporaryDirectory, envVars, querySource }: AcpSshSpec,
	sshConfig: AgentSshRemoteConfig,
	store: SshRemoteSettingsStore
): Promise<{ ok: true; launch: AcpSshLaunch } | { ok: false; error: string }> {
	if (!command.trim()) return { ok: false, error: ACP_NO_COMMAND_MESSAGE };
	const wrapped = await wrapSpawnWithSsh(
		{
			command,
			args,
			cwd,
			inTemporaryDirectory,
			customEnvVars: envVars,
			querySource,
			stdioProtocol: true,
		},
		sshConfig,
		store
	);
	const { sshRemoteUsed: remote, sshProtocol } = wrapped;
	if (!remote || !sshProtocol) return { ok: false, error: sshUnresolvedRemoteMessage(sshConfig) };
	return {
		ok: true,
		launch: {
			...sshProtocol,
			command: wrapped.command,
			args: wrapped.args,
			remoteCommandLine: wrapped.sshRemoteCommand ?? command,
			remote,
			agentCommand: command,
			cwd,
			identity: canonicalJson({
				remote: remote.id,
				connection: sshProtocol.connectionArgs,
				remoteEnv: remote.remoteEnv ?? {},
				command,
				args,
				cwd,
				env: withoutCallerIdentityEnv(envVars) ?? {},
			}),
		},
	};
}

/**
 * Stop the agent on its remote. The end of the local ssh process does not do that. Safe to
 * call twice, and when the app quits. It tries again while the remote cannot be reached.
 */
export function stopAcpRemote(launch: AcpLaunchRecord, sessionId: string): void {
	const { ssh, exit, remote, remoteLost } = launch;
	if (!ssh) return;
	const mayStillRun = !exit || (remoteLost && remote !== undefined);
	if (!mayStillRun) return;
	reapRemoteAgent({
		sshCommand: ssh.command,
		sshArgs: [...ssh.connectionArgs, ...SSH_STDIN_REMOTE_SHELL],
		pidFile: ssh.pidFile,
		sessionId,
	});
}
