import * as os from 'os';
import type { SshRemoteConfig } from '../../shared/types';
import { startTurn } from '../../shared/maestro-lib/run/start-turn';
import { agentEnvOverRemote, buildSshCommand } from '../utils/ssh-command-builder';
import { CodexAppServerRpc } from '../codex-app-server/rpc-client';
import { isCodexResponse } from '../codex-app-server/protocol';
import { planSpawnShell } from '../process-manager/utils/windowsSpawnShell';

/** Where Codex runs for an SSH agent: the remote, and the env to set there. */
export interface CodexQueryRemote {
	config: SshRemoteConfig;
	/** Set on the remote before `codex app-server` starts (the agent's own vars). */
	env?: Record<string, string>;
}

export interface CodexQueryOptions {
	/** The Codex binary, on the remote when there is one. */
	command: string;
	/** The folder Codex starts in, on the remote when there is one. Its home folder by default. */
	cwd?: string;
	/** The local process env: Codex's own, or the ssh client's. */
	env: NodeJS.ProcessEnv;
	remote?: CodexQueryRemote;
	/** Names the process in logs. */
	label: string;
}

const HANDSHAKE_TIMEOUT_MS = 5000;

/**
 * Start `codex app-server`, ask it something, and stop it. For questions about
 * Codex itself: no thread and no model turn is started.
 *
 * Codex runs where the agent runs: on this machine, or, with `remote`, on the
 * SSH remote. The RPC is the same either way: ssh carries the JSON lines.
 */
export async function queryCodexAppServer<T>(
	options: CodexQueryOptions,
	ask: (rpc: Pick<CodexAppServerRpc, 'request'>) => Promise<T>
): Promise<T> {
	const { command, cwd, env, remote, label } = options;
	const rpc = new CodexAppServerRpc((line) => {
		if (!turn.child.stdin?.writable) throw new Error('Codex stdin is closed');
		turn.child.stdin.write(`${line}\n`);
	});
	// A blank agent value cancels the remote's layer, then is dropped.
	const target = remote ? agentEnvOverRemote(remote.config, remote.env) : null;
	const launch = target
		? await buildSshCommand(target.config, {
				command,
				args: ['app-server'],
				cwd,
				env: target.env,
				useStdin: true,
			}).then((ssh) => ({
				...planSpawnShell(ssh.command, ssh.args, {}),
				cwd: os.homedir(),
			}))
		: { ...planSpawnShell(command, ['app-server'], {}), cwd: cwd ?? os.homedir() };
	const turn = startTurn(
		{ ...launch, env },
		{
			onLine: (line) => {
				try {
					const message = JSON.parse(line);
					if (isCodexResponse(message)) rpc.handleResponse(message);
				} catch {
					// Older CLIs may print diagnostic lines alongside JSON.
				}
			},
			onStdinError: (error) => rpc.close(error.message),
		},
		{
			keepStdinOpen: true,
			stopGraceMs: 250,
			stdoutTailLimit: 0,
			stderrTailLimit: 0,
			maxLineLength: 4 * 1024 * 1024,
			label,
		}
	);
	void turn.done.then(() => rpc.close(`${label} exited`));
	try {
		await rpc.request(
			'initialize',
			{ clientInfo: { name: 'maestro', version: '1.0.0' } },
			{ timeoutMs: HANDSHAKE_TIMEOUT_MS }
		);
		rpc.notify('initialized');
		return await ask(rpc);
	} finally {
		rpc.close(`${label} finished`);
		turn.terminate();
		await turn.done;
	}
}
