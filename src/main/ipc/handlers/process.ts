import { ipcMain, BrowserWindow } from 'electron';
import Store from 'electron-store';
import type { AgentConfigsData } from '../../stores/types';
import * as os from 'os';
import * as path from 'path';
import { ProcessManager } from '../../process-manager';
import { AgentDetector } from '../../agents';
import type { InteractiveReplayController } from '../../agents/claude-interactive-replay';
import type { ProcessConfig as ProcessSpawnConfig, SpawnResult } from '../../process-manager/types';
import { logger } from '../../utils/logger';
import { getChildProcesses } from '../../process-manager/utils/childProcessInfo';
import { sampleProcessUsage } from '../../process-manager/utils/processUsage';
import { addBreadcrumb } from '../../utils/sentry';
import { isWebContentsAvailable } from '../../utils/safe-send';
import {
	withIpcErrorLogging,
	requireProcessManager,
	CreateHandlerOptions,
} from '../../utils/ipcHandler';
import { getSshRemoteConfig, createSshRemoteStoreAdapter } from '../../utils/ssh-remote-resolver';
import { shellEscape, shellEscapeRemotePath } from '../../utils/shell-escape';
import { resolveSshPath } from '../../utils/cliDetection';
import type { SshRemoteConfig } from '../../../shared/types';
import { buildSshOptionArgs } from '../../../shared/sshOptions';
import { noteSshExit } from '../../ssh-reachability';
import { MaestroSettings } from './persistence';
import { getDefaultShell, resolveConfiguredShell } from '../../stores/defaults';
import { handleProcessSpawn } from './process/handle-spawn';
import type { SpawnProcessConfig } from './process/spawn-types';
import {
	initPermissionRelay,
	resolvePermissionResponse,
	type PermissionDecision,
} from '../../permission-relay';
import { DEFAULT_CUE_AUTO_GRANT_PRIVILEGES } from '../../../shared/cue/auto-privilege';
import { releaseConcertoHtmlDocument, restoreConcertoHtmlDocument } from '../../concerto-html';

const LOG_CONTEXT = '[ProcessManager]';

/**
 * Helper to create handler options with consistent context
 */
const handlerOpts = (
	operation: string,
	extra?: Partial<CreateHandlerOptions>
): Pick<CreateHandlerOptions, 'context' | 'operation'> => ({
	context: LOG_CONTEXT,
	operation,
	...extra,
});

/**
 * How long a terminal spawn waits for its real PID. node-pty on Windows reports
 * pid 0 until ConPTY has connected, which happens asynchronously and gives up
 * after node-pty's own 5 s timeout; a little longer than that covers it.
 */
const TERMINAL_PID_WAIT_MS = 6000;
const TERMINAL_PID_POLL_MS = 25;

/**
 * Resolve a terminal spawn to its real PID before it reaches the renderer.
 *
 * On Windows, node-pty's `IPty.pid` is 0 until the ConPTY connection completes
 * ("Not available until `ready` event emitted", node-pty windowsTerminal), but
 * PtySpawner reads it synchronously. The renderer treats `pid === 0` as "this
 * tab never spawned" (terminalSpawn.ts: "`pid !== 0` is the durable guard"), so
 * a successful Windows spawn reported as pid 0 is spawned again on the next
 * render, which kills the previous PTY, which reports pid 0 again: a respawn
 * loop at render rate that ends with the app crashing.
 *
 * Waits for the PTY this call created (not a successor that may have taken the
 * session id meanwhile), records the PID on the managed process so kill paths
 * that use it (`taskkill /pid`) see the real one, and turns a PTY that never
 * produced a PID, or exited first, into a failed spawn, which the renderer
 * handles without retrying.
 */
async function settleTerminalPid(
	processManager: ProcessManager,
	sessionId: string,
	result: SpawnResult
): Promise<SpawnResult> {
	if (!result.success || result.pid > 0) return result;
	const proc = processManager.get(sessionId);
	const pty = proc?.ptyProcess;
	if (!proc || !pty) return { success: false, pid: 0 };
	const deadline = Date.now() + TERMINAL_PID_WAIT_MS;
	while (Date.now() < deadline) {
		if (processManager.get(sessionId) !== proc) {
			// Exited (or was replaced) before its PID arrived.
			return { success: false, pid: 0 };
		}
		if (pty.pid > 0) {
			proc.pid = pty.pid;
			return { success: true, pid: pty.pid };
		}
		await new Promise((resolve) => setTimeout(resolve, TERMINAL_PID_POLL_MS));
	}
	logger.warn('Terminal PTY reported no PID; treating the spawn as failed', LOG_CONTEXT, {
		sessionId,
		waitedMs: TERMINAL_PID_WAIT_MS,
	});
	if (processManager.get(sessionId) === proc) processManager.kill(sessionId);
	return { success: false, pid: 0 };
}

// AgentConfigsData imported from stores/types

/**
 * Dependencies required for process handler registration
 */
/** Cue process info returned by the getCueProcesses callback */
export interface CueProcessEntry {
	runId: string;
	pid: number;
	command: string;
	args: string[];
	cwd: string;
	toolType: string;
	startTime: number;
	sessionName: string;
	subscriptionName: string;
	eventType: string;
	/** For SSH spawns: the agent invocation running on the remote host. */
	sshRemoteCommand?: string;
}

interface ProcessQuery {
	includeChildProcesses?: boolean;
	/** Sample CPU and memory too. Off by default: only the Process Monitor shows them. */
	includeUsage?: boolean;
}

export interface ProcessHandlerDependencies {
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	agentConfigsStore: Store<AgentConfigsData>;
	settingsStore: Store<MaestroSettings>;
	getMainWindow: () => BrowserWindow | null;
	safeSend?: (channel: string, ...args: unknown[]) => void;
	sessionsStore: Store<{ sessions: any[] }>;
	/** Optional callback to get active Cue run processes for Process Monitor */
	getCueProcesses?: () => CueProcessEntry[];
	/**
	 * Optional reactive limit replay controller. When `maestro-p` exits with
	 * code 2 (Max-plan quota hit mid-turn), the controller respawns the same
	 * turn under `claude --print` so the user sees one continuous response.
	 * Optional so test harnesses and CLI paths that don't run the replay flow
	 * can omit it cleanly.
	 */
	interactiveReplayController?: InteractiveReplayController<ProcessSpawnConfig>;
}

/**
 * Register all Process-related IPC handlers.
 *
 * These handlers manage process lifecycle operations:
 * - spawn: Start a new process for a session
 * - write: Send input to a process
 * - interrupt: Send SIGINT to a process
 * - kill: Terminate a process
 * - resize: Resize PTY dimensions
 * - getActiveProcesses: List all running processes
 * - runCommand: Execute a single command and capture output
 */
export function registerProcessHandlers(deps: ProcessHandlerDependencies): void {
	const {
		getProcessManager,
		getAgentDetector,
		agentConfigsStore,
		settingsStore,
		getMainWindow,
		safeSend,
	} = deps;

	// Wire the Claude Code permission relay: auto-grant tool permissions by
	// default (controlled by `cueAutoGrantPrivileges`), or surface to the
	// PermissionPrompt modal when disabled; clean up per-spawn bindings on exit.
	initPermissionRelay(getMainWindow, getProcessManager(), {
		isAutoGrantEnabled: () =>
			settingsStore.get('cueAutoGrantPrivileges', DEFAULT_CUE_AUTO_GRANT_PRIVILEGES) !== false,
	});

	// Manual renderer closes are ownership events, not remote Movement/Cadenza
	// mutations. Release their isolated documents explicitly so closed mockups do
	// not retain memory or consume the bounded registry.
	ipcMain.on('concerto-html:release', (_event, surface: unknown, id: unknown) => {
		if ((surface !== 'movement' && surface !== 'cadenza') || typeof id !== 'string' || !id) {
			return;
		}
		releaseConcertoHtmlDocument(surface, id);
	});

	ipcMain.handle(
		'concerto-html:restore',
		withIpcErrorLogging(
			handlerOpts('restoreConcertoHtmlDocument'),
			async (surface: unknown, id: unknown, html: unknown) => {
				if (
					(surface !== 'movement' && surface !== 'cadenza') ||
					typeof id !== 'string' ||
					!id ||
					typeof html !== 'string'
				) {
					throw new Error('Invalid Concerto HTML restore request');
				}
				return restoreConcertoHtmlDocument(surface, id, html);
			}
		)
	);

	// Renderer -> main: the user's allow/deny decision for a relayed request.
	ipcMain.handle(
		'permission:respond',
		(_event, requestId: string, decision: PermissionDecision) => {
			return resolvePermissionResponse(requestId, decision);
		}
	);

	// Spawn a new process for a session
	// Supports agent-specific argument builders for batch mode, JSON output, resume, read-only mode, YOLO mode
	ipcMain.handle(
		'process:spawn',
		withIpcErrorLogging(handlerOpts('spawn'), (config: SpawnProcessConfig) =>
			handleProcessSpawn(config, {
				getProcessManager,
				getAgentDetector,
				agentConfigsStore,
				settingsStore,
				getMainWindow,
				safeSend,
				sessionsStore: deps.sessionsStore,
				interactiveReplayController: deps.interactiveReplayController,
			})
		)
	);

	// Write data to a process
	ipcMain.handle(
		'process:write',
		withIpcErrorLogging(handlerOpts('write'), async (sessionId: string, data: string) => {
			const processManager = requireProcessManager(getProcessManager);
			logger.debug(`Writing to process: ${sessionId}`, LOG_CONTEXT, {
				sessionId,
				dataLength: data.length,
			});
			return processManager.write(sessionId, data);
		})
	);

	ipcMain.handle(
		'process:broadcast-user-input',
		withIpcErrorLogging(
			handlerOpts('broadcast-user-input'),
			async (payload: {
				originId: string;
				sessionId: string;
				tabId?: string;
				inputMode: 'ai' | 'terminal';
				entry: {
					id: string;
					timestamp: number;
					source: 'user';
					text: string;
					images?: string[];
					readOnly?: boolean;
					forceParallel?: boolean;
				};
			}) => {
				if (safeSend) {
					safeSend('process:user-input', payload);
					return;
				}
				const mainWindow = getMainWindow();
				if (mainWindow && isWebContentsAvailable(mainWindow)) {
					mainWindow.webContents.send('process:user-input', payload);
				}
			}
		)
	);

	// Send SIGINT to a process
	ipcMain.handle(
		'process:interrupt',
		withIpcErrorLogging(handlerOpts('interrupt'), async (sessionId: string) => {
			const processManager = requireProcessManager(getProcessManager);
			logger.info(`Interrupting process: ${sessionId}`, LOG_CONTEXT, { sessionId });
			return processManager.interrupt(sessionId);
		})
	);

	// Kill a process
	ipcMain.handle(
		'process:kill',
		withIpcErrorLogging(handlerOpts('kill'), async (sessionId: string) => {
			const processManager = requireProcessManager(getProcessManager);
			logger.info(`Killing process: ${sessionId}`, LOG_CONTEXT, { sessionId });
			// Detach any interactive replay listener. A user-initiated kill
			// shouldn't trigger an API-mode replay even if it happens to exit 2.
			deps.interactiveReplayController?.clearInteractiveReplay(sessionId);
			// Add breadcrumb for crash diagnostics (MAESTRO-5A/4Y)
			await addBreadcrumb('agent', `Kill: ${sessionId}`, { sessionId });
			return processManager.kill(sessionId);
		})
	);

	// Resize PTY dimensions
	ipcMain.handle(
		'process:resize',
		withIpcErrorLogging(
			handlerOpts('resize'),
			async (sessionId: string, cols: number, rows: number) => {
				const processManager = requireProcessManager(getProcessManager);
				return processManager.resize(sessionId, cols, rows);
			}
		)
	);

	// Get all active processes managed by the ProcessManager (and Cue runs if available)
	ipcMain.handle(
		'process:getActiveProcesses',
		withIpcErrorLogging(handlerOpts('getActiveProcesses'), async (options?: ProcessQuery) => {
			const processManager = requireProcessManager(getProcessManager);
			const processes = processManager.getAll();
			// Return serializable process info (exclude non-serializable PTY/child process objects)
			// For terminal processes, also fetch child processes to show what's running inside the shell
			const result: Array<Record<string, unknown>> = await Promise.all(
				processes.map(async (p) => {
					const entry: Record<string, unknown> = {
						sessionId: p.sessionId,
						toolType: p.toolType,
						pid: p.pid,
						cwd: p.cwd,
						isTerminal: p.isTerminal,
						isBatchMode: p.isBatchMode || false,
						startTime: p.startTime,
						command: p.command,
						args: p.args,
						maestroEnvVars: p.maestroEnvVars,
						sshRemoteCommand: p.sshRemoteCommand,
					};
					if (options?.includeChildProcesses !== false && p.isTerminal && p.pid) {
						const children = await getChildProcesses(p.pid);
						if (children.length > 0) {
							entry.childProcesses = children;
						}
					}
					return entry;
				})
			);

			// Append active Cue run processes if available
			const cueProcesses = deps.getCueProcesses?.() ?? [];
			for (const cue of cueProcesses) {
				result.push({
					sessionId: `cue-run-${cue.runId}`,
					toolType: cue.toolType,
					pid: cue.pid,
					cwd: cue.cwd,
					isTerminal: false,
					isBatchMode: false,
					startTime: cue.startTime,
					command: cue.command,
					args: cue.args,
					sshRemoteCommand: cue.sshRemoteCommand,
					isCueRun: true,
					cueRunId: cue.runId,
					cueSessionName: cue.sessionName,
					cueSubscriptionName: cue.subscriptionName,
					cueEventType: cue.eventType,
				});
			}

			if (options?.includeUsage) {
				// An SSH process is only the local ssh client. Its figures would pass for
				// the remote agent's, so it reports none.
				const remotePids = new Set([
					...processes.filter((p) => p.sshRemoteCommand || p.sshRemoteId).map((p) => p.pid),
					...cueProcesses.filter((cue) => cue.sshRemoteCommand).map((cue) => cue.pid),
				]);
				const localPids = result
					.map((entry) => entry.pid as number)
					.filter((pid) => !remotePids.has(pid));
				const usage = await sampleProcessUsage(localPids);
				for (const entry of result) {
					Object.assign(entry, usage.get(entry.pid as number));
				}
			}

			return result;
		})
	);

	// Check whether a terminal tab's PTY currently has a non-shell foreground process.
	// Compares node-pty's `process` (foreground process name) to the basename of the
	// shell we spawned. Used by Cmd+W to warn before closing a busy terminal.
	ipcMain.handle(
		'process:isTerminalBusy',
		withIpcErrorLogging(handlerOpts('isTerminalBusy'), async (sessionId: string) => {
			const processManager = requireProcessManager(getProcessManager);
			const managed = processManager.get(sessionId);
			if (!managed?.ptyProcess || !managed.command) return false;
			const foreground = managed.ptyProcess.process;
			if (!foreground) return false;
			return path.basename(managed.command) !== foreground;
		})
	);

	// Spawn a terminal tab PTY process.
	// Uses session ID format {sessionId}-terminal-{tabId} so PtySpawner forwards raw output.
	// SSH remote support: if the session has SSH config enabled, the shell command is
	// wrapped with ssh to execute on the remote host.
	ipcMain.handle(
		'process:spawnTerminalTab',
		withIpcErrorLogging(
			handlerOpts('spawnTerminalTab'),
			async (config: {
				sessionId: string;
				cwd: string;
				shell?: string;
				shellArgs?: string;
				shellEnvVars?: Record<string, string>;
				cols?: number;
				rows?: number;
				// Agent type (e.g. 'claude-code') - used to resolve agent-level customEnvVars
				toolType?: string;
				// Session-level custom env vars (override agent-level)
				sessionCustomEnvVars?: Record<string, string>;
				// Per-session SSH remote config
				sessionSshRemoteConfig?: {
					enabled: boolean;
					remoteId: string | null;
					workingDirOverride?: string;
				};
			}) => {
				const processManager = requireProcessManager(getProcessManager);

				// Resolve shell: prefer config.shell, then settings default
				const globalShellEnvVars = settingsStore.get('shellEnvVars', {}) as Record<string, string>;
				let shellToUse = config.shell || settingsStore.get('defaultShell', getDefaultShell());
				const customShellPath = settingsStore.get('customShellPath', '');
				if (customShellPath && (customShellPath as string).trim()) {
					shellToUse = (customShellPath as string).trim();
				}

				// Resolve agent-level custom env vars from agent config store
				let agentCustomEnvVars: Record<string, string> = {};
				if (config.toolType) {
					const allConfigs = agentConfigsStore.get('configs', {});
					const agentConfig = allConfigs[config.toolType];
					if (agentConfig?.customEnvVars) {
						agentCustomEnvVars = agentConfig.customEnvVars;
					}
				}

				// Merge env vars: global → agent-level → session-level → per-invocation
				// Each layer takes precedence over the previous
				const mergedEnvVars = {
					...globalShellEnvVars,
					...agentCustomEnvVars,
					...(config.sessionCustomEnvVars || {}),
					...(config.shellEnvVars || {}),
				};

				logger.info(`Spawning terminal tab: ${config.sessionId}`, LOG_CONTEXT, {
					sessionId: config.sessionId,
					cwd: config.cwd,
					shell: shellToUse,
					cols: config.cols,
					rows: config.rows,
					hasSshConfig: !!config.sessionSshRemoteConfig?.enabled,
				});

				// SSH remote support for terminal tabs
				if (config.sessionSshRemoteConfig?.enabled) {
					const sshStoreAdapter = createSshRemoteStoreAdapter(settingsStore);
					const sshResult = getSshRemoteConfig(sshStoreAdapter, {
						sessionSshConfig: config.sessionSshRemoteConfig,
					});
					if (sshResult.config) {
						logger.info(`Terminal tab will connect via SSH`, LOG_CONTEXT, {
							sessionId: config.sessionId,
							remoteName: sshResult.config.name,
							remoteHost: sshResult.config.host,
							hasWorkingDirOverride: !!config.sessionSshRemoteConfig.workingDirOverride,
						});
						// For SSH terminal tabs we spawn ssh interactively so xterm.js can interact
						const sshArgs: string[] = [];

						// SSH options for reliable connection, plus this remote's overrides.
						// The 'interactive' context deliberately drops BatchMode (the user is
						// at the keyboard and may need to answer a passphrase prompt),
						// RequestTTY (the -t below does that job), and LogLevel (someone is
						// watching this terminal, so SSH's own warnings are the diagnostics).
						sshArgs.push(
							...buildSshOptionArgs(sshResult.config.sshOptions, { context: 'interactive' })
						);

						if (sshResult.config.privateKeyPath) {
							sshArgs.push('-i', sshResult.config.privateKeyPath);
						}
						if (sshResult.config.port && sshResult.config.port !== 22) {
							sshArgs.push('-p', String(sshResult.config.port));
						}

						// -t forces PTY allocation, required for interactive SSH terminals
						// regardless of whether a remote command is specified.
						sshArgs.push('-t');

						const workingDirOverride = config.sessionSshRemoteConfig.workingDirOverride;

						// Destination: user@host or just host
						sshArgs.push(
							sshResult.config.username
								? `${sshResult.config.username}@${sshResult.config.host}`
								: sshResult.config.host
						);

						// Build remote command parts
						const remoteParts: string[] = [];

						// Remote command (must come after destination)
						if (workingDirOverride) {
							// Tilde-aware: `~/proj` reaches the remote as `"$HOME/proj"` so the
							// shell expands it. The same rule every other remote `cd` uses.
							remoteParts.push(`cd ${shellEscapeRemotePath(workingDirOverride)}`);
						}

						// Export merged env vars on the remote side
						const envExports: string[] = [];
						for (const [key, value] of Object.entries(mergedEnvVars)) {
							if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
								envExports.push(`export ${key}=${shellEscape(value)}`);
							}
						}
						if (envExports.length > 0) {
							remoteParts.push(envExports.join(' && '));
						}

						// `-l` makes the remote shell a LOGIN shell, matching what the user gets from
						// a plain `ssh host`. Because we pass a remote command, sshd runs it under a
						// non-login shell, so without `-l` the login profiles never run. On macOS that
						// means /etc/zprofile never calls /usr/libexec/path_helper, and the terminal is
						// missing every /etc/paths + /etc/paths.d entry (/opt/homebrew/bin, TeX, etc.)
						// while still having the ~/.zshrc additions. Local terminals already spawn with
						// `-l -i` (see PtySpawner), so this keeps remote terminals consistent.
						remoteParts.push('exec "$SHELL" -l');
						sshArgs.push(remoteParts.join(' && '));

						// The terminal shows ssh's own error text; also tell the reachability
						// tracker, so a host that dropped raises the same dialog as an agent.
						const terminalSessionId = config.sessionId;
						const remoteId = sshResult.config.id;
						const onTerminalExit = (exitedId: string, exitCode: number) => {
							if (exitedId !== terminalSessionId) return;
							processManager.off('exit', onTerminalExit);
							noteSshExit(remoteId, exitCode);
						};
						processManager.on('exit', onTerminalExit);
						return settleTerminalPid(
							processManager,
							config.sessionId,
							processManager.spawn({
								sessionId: config.sessionId,
								toolType: 'terminal',
								cwd: os.homedir(),
								command: await resolveSshPath(),
								args: sshArgs,
								shellEnvVars: mergedEnvVars,
								cols: config.cols || 80,
								rows: config.rows || 24,
							})
						);
					}
					// SSH is enabled but the remote config was not found (deleted or disabled).
					// Fail explicitly rather than silently falling through to a local terminal,
					// which would give the user a local shell they didn't ask for.
					logger.error(`Terminal tab SSH config not found or disabled`, LOG_CONTEXT, {
						sessionId: config.sessionId,
						remoteId: config.sessionSshRemoteConfig.remoteId,
					});
					return { success: false, pid: 0 };
				}

				return settleTerminalPid(
					processManager,
					config.sessionId,
					processManager.spawnTerminalTab({
						sessionId: config.sessionId,
						cwd: config.cwd,
						shell: shellToUse,
						shellArgs: config.shellArgs || settingsStore.get('shellArgs', ''),
						shellEnvVars: mergedEnvVars,
						cols: config.cols || 80,
						rows: config.rows || 24,
					})
				);
			}
		)
	);

	// Run a single command and capture only stdout/stderr (no PTY echo/prompts)
	// Supports SSH remote execution when sessionSshRemoteConfig is provided
	// TODO: Remove this handler once all callers migrate to process:spawnTerminalTab for persistent PTY sessions
	ipcMain.handle(
		'process:runCommand',
		withIpcErrorLogging(
			handlerOpts('runCommand'),
			async (config: {
				sessionId: string;
				command: string;
				cwd: string;
				shell?: string;
				// Per-session SSH remote config (same as process:spawn)
				sessionSshRemoteConfig?: {
					enabled: boolean;
					remoteId: string | null;
					workingDirOverride?: string;
				};
			}) => {
				logger.warn(
					'process:runCommand is deprecated - use process:spawnTerminalTab for persistent PTY sessions'
				);
				const processManager = requireProcessManager(getProcessManager);

				// Get the shell from settings if not provided. Shared with AI command
				// mode, which has to name this exact shell to the model.
				const shell = config.shell || resolveConfiguredShell(settingsStore);

				// Get shell env vars for passing to runCommand
				const shellEnvVars = settingsStore.get('shellEnvVars', {}) as Record<string, string>;

				// ========================================================================
				// SSH Remote Execution: Resolve SSH config if provided
				// ========================================================================
				let sshRemoteConfig: SshRemoteConfig | null = null;

				if (config.sessionSshRemoteConfig?.enabled && config.sessionSshRemoteConfig?.remoteId) {
					const sshStoreAdapter = createSshRemoteStoreAdapter(settingsStore);
					const sshResult = getSshRemoteConfig(sshStoreAdapter, {
						sessionSshConfig: config.sessionSshRemoteConfig,
					});

					if (sshResult.config) {
						sshRemoteConfig = sshResult.config;
						logger.info(`Terminal command will execute via SSH`, LOG_CONTEXT, {
							sessionId: config.sessionId,
							remoteName: sshResult.config.name,
							remoteHost: sshResult.config.host,
							source: sshResult.source,
						});
					}
				}

				logger.debug(`Running command: ${config.command}`, LOG_CONTEXT, {
					sessionId: config.sessionId,
					cwd: config.cwd,
					shell,
					hasCustomEnvVars: Object.keys(shellEnvVars).length > 0,
					sshRemote: sshRemoteConfig?.name || null,
				});

				return processManager.runCommand(
					config.sessionId,
					config.command,
					config.cwd,
					shell,
					shellEnvVars,
					sshRemoteConfig
				);
			}
		)
	);

	// Terminate an in-flight process:runCommand. Needed because a one-shot
	// command can block forever (a program waiting on stdin, `tail -f`, a
	// runaway build) and runCommand's child isn't in the ProcessManager's
	// process map, so process:kill can't reach it.
	ipcMain.handle(
		'process:cancelCommand',
		withIpcErrorLogging(
			handlerOpts('cancelCommand'),
			async (config: { sessionId: string }): Promise<boolean> => {
				const processManager = requireProcessManager(getProcessManager);
				const cancelled = processManager.cancelCommand(config.sessionId);
				logger.debug(`Cancel command requested`, LOG_CONTEXT, {
					sessionId: config.sessionId,
					cancelled,
				});
				return cancelled;
			}
		)
	);
}
