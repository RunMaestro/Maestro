// src/main/process-manager/runners/SshCommandRunner.ts

import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import { logger } from '../../utils/logger';
import { matchSshErrorPattern } from '../../parsers/error-patterns';
import { shellEscapeForDoubleQuotes, shellEscapeRemotePath } from '../../utils/shell-escape';
import { getExpandedEnv, resolveSshPath } from '../../utils/cliDetection';
import { expandTilde } from '../../../shared/pathUtils';
import { killProcessTreeNow } from '../utils/commandKill';
import type { CommandResult } from '../types';
import type { SshRemoteConfig } from '../../../shared/types';
import { buildSshOptionArgs } from '../../../shared/sshOptions';
import { noteSshExit } from '../../ssh-reachability';

/** Exit code for a command we SIGKILLed. 128+9, the shell convention. */
const SIGKILL_EXIT_CODE = 137;

/**
 * Runs terminal commands on remote hosts via SSH.
 */
export class SshCommandRunner {
	/**
	 * In-flight SSH commands keyed by sessionId. Killing the local `ssh` client
	 * drops the channel, which terminates the remote command. Entries are
	 * removed on exit. Mirrors LocalCommandRunner's registry.
	 */
	/**
	 * In-flight SSH commands keyed by a unique per-run token so overlapping runs
	 * on the same sessionId never overwrite or erase each other, and registered
	 * BEFORE `await resolveSshPath()` so main-side restart checks see them
	 * immediately.
	 */
	private nextRunId = 0;
	private running = new Map<number, { sessionId: string; cancel: () => void }>();

	constructor(private emitter: EventEmitter) {}

	/** Whether any SSH `runCommand()` process is currently running. */
	hasActiveCommands(): boolean {
		return this.running.size > 0;
	}

	/**
	 * Terminate in-flight SSH command(s) started by `run()` for `sessionId`.
	 * Returns false when nothing is running under that sessionId.
	 */
	cancel(sessionId: string): boolean {
		const matches: Array<() => void> = [];
		for (const entry of this.running.values()) {
			if (entry.sessionId === sessionId) {
				matches.push(entry.cancel);
			}
		}
		if (matches.length === 0) return false;
		for (const kill of matches) {
			kill();
		}
		return true;
	}

	/**
	 * Run a terminal command on a remote host via SSH
	 */
	async run(
		sessionId: string,
		command: string,
		cwd: string,
		sshConfig: SshRemoteConfig,
		shellEnvVars?: Record<string, string>
	): Promise<CommandResult> {
		// Build SSH arguments
		const sshArgs: string[] = [];

		// Force disable TTY allocation
		sshArgs.push('-T');

		// Private key - only add if explicitly provided
		// SSH will use ~/.ssh/config or ssh-agent if no key is specified
		if (sshConfig.privateKeyPath && sshConfig.privateKeyPath.trim()) {
			sshArgs.push('-i', expandTilde(sshConfig.privateKeyPath));
		}

		// Default SSH options for non-interactive operation, plus this remote's
		// overrides (ProxyCommand, a longer ConnectTimeout for a tunnelled host).
		sshArgs.push(...buildSshOptionArgs(sshConfig.sshOptions));

		// Port specification
		if (!sshConfig.useSshConfig || sshConfig.port !== 22) {
			sshArgs.push('-p', sshConfig.port.toString());
		}

		// Build destination - use user@host if username provided, otherwise just host
		// SSH will use current user or ~/.ssh/config User directive if no username specified
		if (sshConfig.username && sshConfig.username.trim()) {
			sshArgs.push(`${sshConfig.username}@${sshConfig.host}`);
		} else {
			sshArgs.push(sshConfig.host);
		}

		// Determine the working directory on the remote. Rendered through the
		// tilde-aware escaper below: the old single-quoted `'~'` default could
		// never expand, so a command with no cwd failed on `cd` before it ran.
		const remoteCwd = cwd || '~';

		// Merge environment variables: SSH config's remoteEnv + shell env vars
		const mergedEnv: Record<string, string> = {
			...(sshConfig.remoteEnv || {}),
			...(shellEnvVars || {}),
		};

		// Build the remote command with cd and env vars
		const envExports = Object.entries(mergedEnv)
			.filter(([key]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key))
			.map(([key, value]) => `${key}='${value.replace(/'/g, "'\\''")}'`)
			.join(' ');

		// Escape the user's command for the remote shell
		const escapedCommand = shellEscapeForDoubleQuotes(command);
		const escapedCwd = shellEscapeRemotePath(remoteCwd);
		let remoteCommand: string;
		if (envExports) {
			remoteCommand = `cd ${escapedCwd} && ${envExports} $SHELL -lc "${escapedCommand}"`;
		} else {
			remoteCommand = `cd ${escapedCwd} && $SHELL -lc "${escapedCommand}"`;
		}

		// Wrap the entire thing for SSH
		const wrappedForSsh = `$SHELL -c "${shellEscapeForDoubleQuotes(remoteCommand)}"`;
		sshArgs.push(wrappedForSsh);

		logger.info('[ProcessManager] runCommandViaSsh spawning', 'ProcessManager', {
			sessionId,
			sshHost: sshConfig.host,
			remoteCwd,
			command,
			// Names only: a value can be a credential, and the log is kept on disk.
			envKeys: Object.keys(mergedEnv),
		});

		// Register the run BEFORE awaiting resolveSshPath() so main-side restart
		// checks see it immediately even while SSH path resolution is in flight.
		// Wrap the whole setup + spawn lifecycle so cancelling during lookup settles
		// immediately with SIGKILL_EXIT_CODE and any throw cleans up the token.
		const runToken = ++this.nextRunId;
		return new Promise((resolve, reject) => {
			let settled = false;

			/** Report the run as finished exactly once. */
			const settle = (exitCode: number) => {
				if (settled) return;
				settled = true;
				this.running.delete(runToken);
				this.emitter.emit('command-exit', sessionId, exitCode);
				resolve({ exitCode });
			};

			const failSetup = (error: unknown) => {
				if (settled) return;
				settled = true;
				this.running.delete(runToken);
				reject(error);
			};

			this.running.set(runToken, {
				sessionId,
				cancel: () => {
					settle(SIGKILL_EXIT_CODE);
				},
			});

			void (async () => {
				let sshPath: string;
				let childProcess: ReturnType<typeof spawn>;
				try {
					sshPath = await resolveSshPath();
					if (settled) return;
					const expandedEnv = getExpandedEnv();
					childProcess = spawn(sshPath, sshArgs, {
						env: {
							...expandedEnv,
							HOME: process.env.HOME,
							SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
						},
					});
				} catch (error) {
					failSetup(error);
					return;
				}

				if (settled) {
					if (childProcess.pid) {
						killProcessTreeNow(childProcess.pid, { sessionId });
					}
					try {
						childProcess.kill('SIGKILL');
					} catch {
						// Already gone.
					}
					return;
				}

				// Killing the local ssh client drops the channel, which is what ends the
				// remote command - we have no other handle on it. SIGKILL immediately,
				// same contract as the local runner: Stop means stopped, now.
				this.running.set(runToken, {
					sessionId,
					cancel: () => {
						if (childProcess.pid) {
							killProcessTreeNow(childProcess.pid, { sessionId });
						}
						try {
							childProcess.kill('SIGKILL');
						} catch {
							// Already gone.
						}
						settle(SIGKILL_EXIT_CODE);
					},
				});

				// Handle stdout
				childProcess.stdout?.on('data', (data: Buffer) => {
					const output = data.toString();
					if (output.trim()) {
						logger.debug('[ProcessManager] runCommandViaSsh stdout', 'ProcessManager', {
							sessionId,
							length: output.length,
						});
						this.emitter.emit('data', sessionId, output);
					}
				});

				// Handle stderr
				childProcess.stderr?.on('data', (data: Buffer) => {
					const output = data.toString();
					logger.debug('[ProcessManager] runCommandViaSsh stderr', 'ProcessManager', {
						sessionId,
						output: output.substring(0, 200),
					});

					// Check for SSH-specific errors
					const sshError = matchSshErrorPattern(output);
					if (sshError) {
						logger.warn(
							'[ProcessManager] SSH error detected in terminal command',
							'ProcessManager',
							{
								sessionId,
								errorType: sshError.type,
								message: sshError.message,
							}
						);
					}

					this.emitter.emit('stderr', sessionId, output);
				});

				// Handle process exit
				childProcess.on('exit', (code) => {
					logger.debug('[ProcessManager] runCommandViaSsh exit', 'ProcessManager', {
						sessionId,
						exitCode: code,
					});
					// null means the user stopped it; that says nothing about the host.
					noteSshExit(sshConfig, code);
					settle(code || 0);
				});

				// Handle errors
				childProcess.on('error', (error) => {
					logger.error('[ProcessManager] runCommandViaSsh error', 'ProcessManager', {
						sessionId,
						error: error.message,
					});
					this.emitter.emit('stderr', sessionId, `SSH Error: ${error.message}`);
					settle(1);
				});
			})();
		});
	}
}
