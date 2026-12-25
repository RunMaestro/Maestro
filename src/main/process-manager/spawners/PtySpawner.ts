import { EventEmitter } from 'events';
import type * as PtyModule from 'node-pty';
import { stripControlSequences } from '../../utils/terminalFilter';
import { logger } from '../../utils/logger';
import { needsWindowsShell } from '../../utils/execFile';
import type { ProcessConfig, ManagedProcess, SpawnResult } from '../types';
import type { DataBufferManager } from '../handlers/DataBufferManager';
import {
	buildPtyTerminalEnv,
	buildChildProcessEnv,
	collectMaestroEnvVars,
} from '../utils/envBuilder';
import { DEFAULT_QUERY_SOURCE } from '../../../shared/querySource';
import { resolveShellPath } from '../utils/pathResolver';
import { escapeArgsForShell, isPowerShellShell } from '../utils/shellEscape';
import { isWindows } from '../../../shared/platformDetection';
import { nextSpawnGeneration, isSupersededGeneration } from '../generation';
import { createRemoteShellPidReader } from '../utils/remoteShellPid';
import { sshRemoteLabel } from '../../../shared/sshConnection';

let cachedPtyModule: typeof PtyModule | null = null;

// Under Vitest ESM, `vi.mock('node-pty', ...)` only intercepts ES `import()`,
// not raw CJS `require()`. Pre-bind the test module in Vitest while keeping
// production startup completely lazy (zero `node-pty` load until first PTY spawn).
if (process.env.VITEST) {
	void import('node-pty')
		.then((mod) => {
			cachedPtyModule = mod;
		})
		.catch(() => {});
}

/**
 * Lazily load the native `node-pty` addon on first PTY spawn instead of at
 * module import time during main-process startup. Shared with
 * `LocalCommandRunner` so neither module loads `node-pty` eagerly.
 */
export function getNodePty(): typeof PtyModule {
	if (!cachedPtyModule) {
		cachedPtyModule = require('node-pty') as typeof PtyModule;
	}
	return cachedPtyModule;
}

/**
 * Handles spawning of PTY (pseudo-terminal) processes.
 * Used for terminal mode and AI agents that require TTY support.
 */
export class PtySpawner {
	constructor(
		private processes: Map<string, ManagedProcess>,
		private emitter: EventEmitter,
		private bufferManager: DataBufferManager
	) {}

	/**
	 * Spawn a PTY process for a session
	 */
	spawn(config: ProcessConfig): SpawnResult {
		const {
			sessionId,
			toolType,
			cwd,
			command,
			args,
			shell,
			shellArgs,
			oneShotCommand,
			shellEnvVars,
			customEnvVars,
			terminalSshRemote,
		} = config;

		const isTerminal = toolType === 'terminal';

		try {
			let ptyCommand: string;
			let ptyArgs: string[];
			let windowsCommandLine: string | undefined;

			if (isTerminal) {
				if (!shell) {
					// No shell specified - use the explicit command/args directly (e.g. ssh for remote terminals)
					ptyCommand = command;
					ptyArgs = args;
				} else {
					// Full shell emulation: launch the shell with login+interactive flags
					// Resolve shell ID to executable name (e.g. 'powershell' -> 'powershell.exe' on Windows)
					ptyCommand = resolveShellPath(shell);
					ptyArgs = isWindows() ? [] : ['-l', '-i'];

					// Append custom shell arguments from user configuration
					if (shellArgs && shellArgs.trim()) {
						const customShellArgsArray = shellArgs.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
						const cleanedArgs = customShellArgsArray.map((arg) => {
							if (
								(arg.startsWith('"') && arg.endsWith('"')) ||
								(arg.startsWith("'") && arg.endsWith("'"))
							) {
								return arg.slice(1, -1);
							}
							return arg;
						});
						if (cleanedArgs.length > 0) {
							logger.debug('Appending custom shell args', 'ProcessManager', {
								shellArgs: cleanedArgs,
							});
							ptyArgs = [...ptyArgs, ...cleanedArgs];
						}
					}
					if (oneShotCommand) {
						// Pass the whole script as an argument so a later line can never be
						// consumed by a prompt raised by an earlier line.
						if (isWindows() && isPowerShellShell(ptyCommand)) {
							ptyArgs.push(
								'-EncodedCommand',
								Buffer.from(oneShotCommand, 'utf16le').toString('base64')
							);
						} else if (isWindows() && /(?:^|[/\\])cmd(?:\.exe)?$/i.test(ptyCommand)) {
							if (/[\r\n]/.test(oneShotCommand)) {
								return {
									success: false,
									pid: 0,
									error:
										'Command Prompt cannot run a multiline code block. Select PowerShell or another shell and try again.',
								};
							}
							// cmd strips the outer quotes with /s. Passing a string to
							// node-pty preserves the script's inner quotes verbatim.
							const flags = shellArgs?.trim();
							windowsCommandLine = `${flags ? `${flags} ` : ''}/d /s /c "${oneShotCommand}"`;
							ptyArgs.push('/d', '/s', '/c', oneShotCommand);
						} else if (isWindows() && /(?:^|[/\\])wsl(?:\.exe)?$/i.test(ptyCommand)) {
							ptyArgs.push('--exec', 'bash', '-l', '-i', '-c', oneShotCommand);
						} else {
							ptyArgs.push('-c', oneShotCommand);
						}
					}
				}
			} else {
				// Spawn the AI agent directly with PTY support
				if (isWindows() && needsWindowsShell(command)) {
					ptyCommand = process.env.ComSpec || 'cmd.exe';
					ptyArgs = [
						'/d',
						'/s',
						'/c',
						escapeArgsForShell([command, ...args], ptyCommand).join(' '),
					];
				} else {
					ptyCommand = command;
					ptyArgs = args;
				}
			}

			// Build environment for PTY process
			let ptyEnv: NodeJS.ProcessEnv;
			if (isTerminal) {
				ptyEnv = buildPtyTerminalEnv(shellEnvVars);

				// Log environment variable application for terminal sessions
				if (shellEnvVars && Object.keys(shellEnvVars).length > 0) {
					const globalVarKeys = Object.keys(shellEnvVars);
					logger.debug(
						'[ProcessManager] Applying global environment variables to terminal session',
						'ProcessManager',
						{
							sessionId,
							globalVarCount: globalVarKeys.length,
							globalVarKeys: globalVarKeys.slice(0, 10), // First 10 keys for visibility
						}
					);
				}
			} else {
				// For AI agents in PTY mode: use same env building logic as child processes
				// This ensures tilde expansion (~/ paths), Electron var stripping, and consistent
				// global shell environment variable handling across all spawner types
				ptyEnv = buildChildProcessEnv(
					customEnvVars,
					false,
					shellEnvVars,
					config.extraPathDirs,
					config.querySource
				);
			}

			const ptyProcess = getNodePty().spawn(ptyCommand, windowsCommandLine ?? ptyArgs, {
				name: 'xterm-256color',
				cols: config.cols || 100,
				rows: config.rows || 30,
				cwd: cwd,
				env: ptyEnv as Record<string, string>,
			});

			const managedProcess: ManagedProcess = {
				sessionId,
				toolType,
				ptyProcess,
				cwd,
				pid: ptyProcess.pid,
				isTerminal,
				startTime: Date.now(),
				command: ptyCommand,
				...(!oneShotCommand && { args: ptyArgs }),
				...(terminalSshRemote && { terminalSshRemote }),
				// Terminal PTY env only honors shellEnvVars; agents-in-PTY also honor customEnvVars.
				maestroEnvVars: collectMaestroEnvVars(
					shellEnvVars,
					isTerminal ? undefined : customEnvVars,
					false,
					isTerminal ? undefined : (config.querySource ?? DEFAULT_QUERY_SOURCE)
				),
			};

			// A killed PTY can still deliver data and its exit after ProcessManager
			// has registered a replacement under the same sessionId key (`spawn()`
			// kills the predecessor first, then the spawner re-uses the key). Late
			// events keyed by sessionId alone would land on the live successor:
			// the predecessor's exit code would be reported as the successor dying
			// and the `delete` below would orphan a process that is still running.
			//
			// Generation, not map identity - see process-manager/generation.ts for
			// why "am I still the map entry?" stops working once the successor
			// finishes and removes its own entry.
			managedProcess.spawnGeneration = nextSpawnGeneration(sessionId);
			this.processes.set(sessionId, managedProcess);

			const isSuperseded = (): boolean =>
				isSupersededGeneration(sessionId, managedProcess.spawnGeneration);

			// Terminal session IDs use the format {sessionId}-terminal-{tabId} (desktop)
			// or {sessionId}-terminal (web). xterm.js renders escape sequences itself,
			// so raw PTY data must be forwarded without any stripping.
			// All other sessions go through stripControlSequences.
			const isTerminalTab =
				!!oneShotCommand || sessionId.includes('-terminal-') || sessionId.endsWith('-terminal');
			// An SSH terminal reports its remote shell's pid in its first output;
			// take it out before the output reaches xterm.js.
			const readRemoteShellPid = terminalSshRemote
				? createRemoteShellPidReader((pid) => {
						managedProcess.remoteShellPid = pid;
					})
				: undefined;

			// Handle output: emit directly to ProcessManager so data-listener.ts's
			// single 16ms / 64 KB coalescing window owns batching without adding a
			// redundant 50ms DataBufferManager delay on interactive PTY echo.
			ptyProcess.onData((data) => {
				if (isSuperseded()) return;
				if (isTerminalTab) {
					// Raw pass-through for xterm.js terminal tabs - no filtering
					// (beyond an SSH terminal's own pid report).
					if (readRemoteShellPid) data = readRemoteShellPid(data);
					if (data.length > 0) {
						logger.debug('[ProcessManager] PTY onData (raw)', 'ProcessManager', {
							sessionId,
							pid: ptyProcess.pid,
							dataLength: data.length,
						});
						this.emitter.emit('data', sessionId, data);
					}
				} else {
					const managedProc = this.processes.get(sessionId);
					const cleanedData = stripControlSequences(data, managedProc?.lastCommand, isTerminal);
					logger.debug('[ProcessManager] PTY onData', 'ProcessManager', {
						sessionId,
						pid: ptyProcess.pid,
						dataPreview: cleanedData.substring(0, 100),
					});
					// Only emit if there's actual content after filtering
					if (cleanedData.trim()) {
						this.emitter.emit('data', sessionId, cleanedData);
					}
				}
			});

			ptyProcess.onExit(({ exitCode, signal }) => {
				if (isSuperseded()) {
					logger.warn('[ProcessManager] Ignoring exit from superseded PTY', 'ProcessManager', {
						sessionId,
						pid: ptyProcess.pid,
						exitCode,
						signal,
					});
					return;
				}

				// Flush any remaining buffered data before exit
				this.bufferManager.flushDataBuffer(sessionId, managedProcess);

				// flushDataBuffer() above synchronously emits 'data', and EventEmitter
				// runs listeners in-line - a listener that reacts to output by
				// re-spawning this session id (e.g. a Cue completion chain) can claim
				// the key before we get here. Re-check before the side effects below,
				// which are both keyed by sessionId alone and would otherwise land on
				// the successor: `exit` would report this process's code as the live
				// agent dying, and the unconditional delete would untrack it.
				if (isSuperseded()) {
					logger.warn(
						'[ProcessManager] Session re-spawned during PTY final flush, suppressing exit',
						'ProcessManager',
						{ sessionId, pid: ptyProcess.pid, exitCode, signal }
					);
					return;
				}

				logger.debug('[ProcessManager] PTY onExit', 'ProcessManager', {
					sessionId,
					exitCode,
					signal,
				});
				// Forward `signal` so consumers can tell a shell the user exited from
				// one that was killed out from under them (OOM killer, SIGHUP, crash).
				// Only settle OUR entry: a successor that already claimed the key must
				// not be untracked, or the user is left with a process they cannot
				// stop. Released before the emit so a listener that synchronously
				// spawns the next process owns the key uncontested.
				const currentProcess = this.processes.get(sessionId);
				if (currentProcess && currentProcess !== managedProcess) return;
				if (currentProcess === managedProcess) this.processes.delete(sessionId);
				if (terminalSshRemote && managedProcess.remoteShellPid === undefined) {
					// The host never answered, refused the sign-in, or has no such folder.
					this.emitter.emit('exit', sessionId, exitCode, signal, undefined, true);
				} else {
					this.emitter.emit('exit', sessionId, exitCode, signal);
				}
			});

			// ssh prints nothing while it dials, which can take many seconds.
			if (terminalSshRemote) {
				this.emitter.emit(
					'data',
					sessionId,
					`\r\x1b[2K\x1b[2mConnecting to ${sshRemoteLabel(terminalSshRemote)}...\x1b[0m\r\n`
				);
			}

			logger.debug('[ProcessManager] PTY process created', 'ProcessManager', {
				sessionId,
				toolType,
				isTerminal,
				requiresPty: config.requiresPty || false,
				pid: ptyProcess.pid,
				command: ptyCommand,
				...(!oneShotCommand && { args: ptyArgs }),
				cwd,
			});

			return { pid: ptyProcess.pid, success: true };
		} catch (error) {
			logger.error('[ProcessManager] Failed to spawn PTY process', 'ProcessManager', {
				...(!oneShotCommand && { error: String(error), args }),
				sessionId,
				toolType,
				command,
				cwd,
				shell: shell ?? '(none)',
				isTerminal,
				// Include errno/code when available (e.g., ENOENT, EMFILE)
				...(error instanceof Error && 'code' in error && { code: (error as any).code }),
				...(error instanceof Error && 'errno' in error && { errno: (error as any).errno }),
			});
			return { pid: -1, success: false };
		}
	}
}
