// src/main/process-manager/ProcessManager.ts

import { EventEmitter } from 'events';
import { execFile, execFileSync } from 'child_process';
import type {
	ProcessConfig,
	ManagedProcess,
	SpawnResult,
	CommandResult,
	ParsedEvent,
	AgentOutputParser,
} from './types';
import { PtySpawner } from './spawners/PtySpawner';
import { ChildProcessSpawner } from './spawners/ChildProcessSpawner';
import { OpencodeServerSpawner } from './spawners/OpencodeServerSpawner';
import { DataBufferManager } from './handlers/DataBufferManager';
import { pushResolvedOmpContextWindow } from './handlers/StdoutHandler';
import { LocalCommandRunner } from './runners/LocalCommandRunner';
import { SshCommandRunner } from './runners/SshCommandRunner';
import { opencodeServerManager } from '../opencode-server/OpencodeServerManager';
import { logger } from '../utils/logger';
import { isPidAlive } from './utils/childProcessInfo';
import { isWindows } from '../../shared/platformDetection';
import { expandTilde } from '../../shared/pathUtils';
import { agentAlreadyRunningMessage } from '../../shared/processErrors';
import type { AgentError, SshRemoteConfig } from '../../shared/types';
import { unusableCwdReason } from './utils/spawnCwd';
import { getDefaultShell } from '../stores/defaults';
import { captureException } from '../utils/sentry';
import {
	COWORKING_SESSION_ID_ENV_VAR,
	COWORKING_SOCKET_OVERRIDE_ENV_VAR,
} from '../coworking/coworking-types';
import { resolveOwningMaestroSessionId } from '../coworking/coworking-session-id';
import { getBridgeSocketPath } from '../coworking/coworking-socket-path';
import { killPty } from './utils/commandKill';
import { emitAgentErrorAfterOutput } from './utils/agentErrorEmit';
import { signalRemoteAgent, type RemoteSignalMode } from '../utils/ssh-remote-signal';

/** Time (ms) to wait for a PTY process to exit after SIGTERM before sending SIGKILL. */
const PTY_KILL_ESCALATION_MS = 2000;

/**
 * ProcessManager orchestrates spawning and managing processes for sessions.
 *
 * Responsibilities:
 * - Spawn PTY and child processes
 * - Route data events from processes
 * - Provide process lifecycle management (write, resize, interrupt, kill)
 * - Execute commands (local and SSH remote)
 */
export class ProcessManager extends EventEmitter {
	private processes: Map<string, ManagedProcess> = new Map();
	private bufferManager: DataBufferManager;
	private ptySpawner: PtySpawner;
	private childProcessSpawner: ChildProcessSpawner;
	private opencodeServerSpawner: OpencodeServerSpawner;
	private localCommandRunner: LocalCommandRunner;
	private sshCommandRunner: SshCommandRunner;

	constructor(
		/**
		 * Live read of the `encoreFeatures.opencodeServer` gate. Defaults to off so
		 * tests and any caller that builds ProcessManager without the wiring never
		 * route to the SDK-serve path. Read on every spawn so toggling the plugin
		 * takes effect without an app restart.
		 */
		private readonly isOpencodeServerEnabled: () => boolean = () => false
	) {
		super();
		this.bufferManager = new DataBufferManager(this.processes, this);
		this.ptySpawner = new PtySpawner(this.processes, this, this.bufferManager);
		this.childProcessSpawner = new ChildProcessSpawner(this.processes, this, this.bufferManager);
		// The OpenCode SDK path falls back to the CLI spawner when the shared
		// server can't start, so local OpenCode never regresses to "broken".
		this.opencodeServerSpawner = new OpencodeServerSpawner(
			this.processes,
			this,
			this.bufferManager,
			(config) => this.childProcessSpawner.spawn(config)
		);
		this.localCommandRunner = new LocalCommandRunner(this);
		this.sshCommandRunner = new SshCommandRunner(this);
	}

	/**
	 * Spawn a new process for a session.
	 *
	 * Live AI processes own their sessionId until they exit. Terminal processes
	 * retain replacement semantics so shell restarts continue to work.
	 */
	spawn(config: ProcessConfig): SpawnResult {
		// Expand a leading `~` in the working directory before spawning. node-pty
		// and child_process hand `cwd` straight to the OS, which - unlike a shell -
		// does not expand `~`. A session whose cwd is persisted as `~/project` (or
		// bare `~`) would otherwise make the child's chdir() fail, leaving the shell
		// in an invalid/unreadable directory. On macOS that surfaces on every shell
		// startup as `Error: The current working directory must be readable to
		// <user> to run brew`. The spawned process is always local (even the SSH
		// client runs locally, with the remote `cd` injected into its args), so a
		// literal `~` cwd is never intentional here. See issue #1173.
		if (config.cwd) {
			const expandedCwd = expandTilde(config.cwd);
			if (expandedCwd !== config.cwd) {
				config = { ...config, cwd: expandedCwd };
			}
		}

		// Refuse a working directory that is not there, rather than handing it to
		// the OS. node-pty's Windows path throws ERROR_DIRECTORY asynchronously
		// from a callback nothing can catch, which crashes the main process and
		// leaves the caller retrying - see utils/spawnCwd.ts for the full trace.
		//
		// Failing is the right answer rather than falling back to the home
		// directory: an agent silently pointed at the wrong tree would read and
		// edit files nobody asked it to.
		const cwdProblem = unusableCwdReason(config.cwd);
		if (cwdProblem) {
			logger.error(`[ProcessManager] Refusing to spawn: ${cwdProblem}`, 'ProcessManager', {
				sessionId: config.sessionId,
				toolType: config.toolType,
				cwd: config.cwd,
			});
			this.emit('agent-error', config.sessionId, {
				type: 'unknown',
				message: cwdProblem,
				recoverable: false,
				agentId: config.toolType,
				sessionId: config.sessionId,
				timestamp: Date.now(),
			} satisfies AgentError);
			return { pid: -1, success: false };
		}

		// Never replace an AI process while it still owns the session entry. Node's
		// `exit` event can set exitCode before `close` drains stdout, so exitCode is
		// not enough to prove that the final response has been reconciled. The exit
		// handler removes the entry before emitting `exit`, which lets replay flows
		// start the next process without racing the old process's trailing output.
		// Terminals intentionally keep their existing restart behavior.
		const existing = this.processes.get(config.sessionId);
		if (existing) {
			const childProcessRunning =
				existing.childProcess !== undefined &&
				existing.childProcess.exitCode === null &&
				(existing.childProcess.signalCode === null ||
					existing.childProcess.signalCode === undefined);
			const existingProcessRunning =
				childProcessRunning ||
				existing.ptyProcess !== undefined ||
				existing.sdkController !== undefined;

			if (!existing.isTerminal) {
				// An agent entry is only ever removed by the exit handler, so an entry
				// that is still here while its OS process is gone means `close` never
				// arrived and never will (reported after the machine idled for hours:
				// the child died without us seeing the event). Left alone, that entry
				// owns the session id forever and every later turn throws, with no way
				// back short of restarting the app. See issue #1339.
				//
				// The reconciliation is deliberately narrow so it cannot reopen the
				// lost-response race from #1249. There, node HAD seen the child exit
				// (`exitCode` is set) while `close` was still draining trailing stdout
				// microseconds later, so anything node knows has exited stays refused.
				// We only reclaim the opposite state: node still believes the child is
				// running, yet the OS says the PID is gone. The two are disjoint, so
				// the drain window keeps its protection.
				//
				// SDK-backed turns have no OS child of their own, so a liveness probe
				// would be meaningless (and could match an unrelated recycled PID);
				// they keep the strict refusal.
				const nodeObservedExit = existing.childProcess !== undefined && !childProcessRunning;
				const isStaleEntry =
					!nodeObservedExit && existing.sdkController === undefined && !isPidAlive(existing.pid);

				if (!isStaleEntry) {
					logger.warn(
						'[ProcessManager] Refusing to replace owned agent process',
						'ProcessManager',
						{
							sessionId: config.sessionId,
							existingPid: existing.pid,
							existingToolType: existing.toolType,
							requestedToolType: config.toolType,
						}
					);
					throw new Error(agentAlreadyRunningMessage(config.sessionId));
				}

				logger.warn(
					'[ProcessManager] Reclaiming stale agent process entry (PID no longer exists)',
					'ProcessManager',
					{
						sessionId: config.sessionId,
						stalePid: existing.pid,
						existingToolType: existing.toolType,
						requestedToolType: config.toolType,
					}
				);
				// Drop the dead entry and let the spawn below take the session id. No
				// kill() here: there is no process left to signal, and kill() would
				// emit a spurious exit for a turn that ended long ago.
				this.processes.delete(config.sessionId);
			} else if (existingProcessRunning) {
				logger.warn('[ProcessManager] Restarting existing terminal process', 'ProcessManager', {
					sessionId: config.sessionId,
					existingPid: existing.pid,
				});
				this.kill(config.sessionId);
			} else {
				this.processes.delete(config.sessionId);
			}
		}

		// Decide the OpenCode SDK-serve path on the RAW config, before any coworking
		// env injection. The serve transport uses a single, process-wide `opencode
		// serve` keyed by an env fingerprint (OpencodeServerManager.buildServerKey);
		// injecting the per-session MAESTRO_COWORKING_SESSION_ID here would fingerprint
		// into a distinct server per session, fragmenting the shared server. Coworking
		// over the serve transport needs a per-request mechanism (tracked follow-up),
		// so we skip injection on this path. The coworking bridge fails closed for the
		// resulting env-less MCP subprocess (its parent is the shared serve PID, not a
		// tracked agent CLI), so the tools are cleanly unavailable, never mis-scoped.
		if (this.shouldUseOpencodeServer(config)) {
			return this.opencodeServerSpawner.spawn(config);
		}

		// Inject the *owning Maestro session id* into the agent CLI's env so the
		// coworking MCP subprocess (spawned by the agent's MCP client, inheriting
		// parent env) can announce the correct caller key to the bridge. We must
		// strip the `-ai-{tabId}[-fp-{ts}]` composite suffix that ProcessManager
		// uses for AI-tab spawns, because the registry pushes terminal records
		// keyed by the bare Session.id from the renderer. Without this, the
		// bridge handshake binds to a session id that never has records in the
		// registry → `list_terminals` returns [] for the caller's own session.
		// Terminals don't run MCP clients, so we skip them. Spawn-callers can
		// override by passing the var explicitly in customEnvVars.
		//
		// We ALSO inject the owning window's bridge socket path
		// (MAESTRO_COWORKING_SOCKET_OVERRIDE). The socket baked into the shared
		// user-level MCP config is a single global value (last install wins), so
		// with multiple windows open an agent could dial the wrong window's bridge.
		// This override is recomputed per spawn from THIS window's userData and the
		// MCP server script prefers it, so env-propagating CLIs (Claude Code,
		// OpenCode) bind to the window that spawned them and self-heal when the
		// config socket is stale. Codex does not propagate env and falls back to the
		// config socket (single-window).
		const configWithCoworkingSession =
			config.toolType === 'terminal'
				? config
				: {
						...config,
						customEnvVars: {
							[COWORKING_SESSION_ID_ENV_VAR]: resolveOwningMaestroSessionId(config.sessionId),
							[COWORKING_SOCKET_OVERRIDE_ENV_VAR]: getBridgeSocketPath(),
							...(config.customEnvVars ?? {}),
						},
					};

		const usePty = this.shouldUsePty(configWithCoworkingSession);
		const result = usePty
			? this.ptySpawner.spawn(configWithCoworkingSession)
			: this.childProcessSpawner.spawn(configWithCoworkingSession);

		// Emit a spawn event AFTER the spawner returns so the agent-run capture
		// service only records a running run for a process that actually started
		// (symmetric with the 'exit' seam; no orphan on spawn failure). Guarded:
		// a capture listener throwing must never break spawning.
		try {
			this.emit('spawn', config);
		} catch {
			// Capture is best-effort; never let it break process spawning.
		}

		return result;
	}

	private shouldUsePty(config: ProcessConfig): boolean {
		const { toolType, requiresPty, prompt } = config;
		return (toolType === 'terminal' || requiresPty === true) && !prompt;
	}

	/**
	 * Route local, interactive OpenCode prompt turns through the SDK server path,
	 * gated behind the default-off `encoreFeatures.opencodeServer` plugin.
	 *
	 * Excluded (stay on the CLI path):
	 * - SSH-remote sessions (the SDK server spawn is local-only; deferred).
	 * - Image prompts (handled by the CLI's file-based `-f` args; the SDK path is
	 *   text-only for now and falls back anyway).
	 * - Non-prompt spawns (the SDK path is prompt-driven).
	 */
	private shouldUseOpencodeServer(config: ProcessConfig): boolean {
		return (
			// Default-off plugin gate (encoreFeatures.opencodeServer). While it is
			// off, OpenCode stays on the CLI path - which keeps the Coworking MCP
			// working, since the serve transport can't inject per-session env.
			this.isOpencodeServerEnabled() &&
			config.toolType === 'opencode' &&
			!!config.prompt &&
			!config.sshRemoteId &&
			!(config.images && config.images.length > 0)
		);
	}

	/**
	 * Write data to a process's stdin
	 */
	write(sessionId: string, data: string): boolean {
		const process = this.processes.get(sessionId);
		if (!process) {
			logger.error('[ProcessManager] write() - No process found for session', 'ProcessManager', {
				sessionId,
			});
			return false;
		}

		try {
			if (process.isTerminal && process.ptyProcess) {
				const command = data.replace(/\r?\n$/, '');
				if (command.trim()) {
					process.lastCommand = command.trim();
				}
				process.ptyProcess.write(data);
				return true;
			} else if (process.childProcess?.stdin) {
				process.childProcess.stdin.write(data);
				return true;
			}
			return false;
		} catch (error) {
			void captureException(error);
			logger.error('[ProcessManager] Failed to write to process', 'ProcessManager', {
				sessionId,
				error: String(error),
			});
			return false;
		}
	}

	/**
	 * Resize terminal (for pty processes)
	 */
	resize(sessionId: string, cols: number, rows: number): boolean {
		const process = this.processes.get(sessionId);
		if (!process || !process.isTerminal || !process.ptyProcess) return false;

		try {
			process.ptyProcess.resize(cols, rows);
			return true;
		} catch (error) {
			void captureException(error);
			logger.error('[ProcessManager] Failed to resize terminal', 'ProcessManager', {
				sessionId,
				error: String(error),
			});
			return false;
		}
	}

	/**
	 * Send interrupt signal (SIGINT/Ctrl+C) to a process.
	 * For child processes, escalates to kill() if the process doesn't exit
	 * within a short timeout (Claude Code may not immediately exit on SIGINT).
	 *
	 * On Windows, POSIX signals are not supported for shell-spawned processes,
	 * so we write Ctrl+C (\x03) to stdin instead. If that doesn't work, the
	 * escalation timer falls through to kill() which uses taskkill /t /f.
	 */
	interrupt(sessionId: string): boolean {
		const process = this.processes.get(sessionId);
		if (!process) return false;

		// Mark the turn as user-interrupted BEFORE signalling. `interrupt()` (unlike
		// `kill()`) leaves the process in the map, so its `close` still reaches
		// ExitHandler - which coerces the null signal code to 0. Without this flag,
		// an instant stop (no output yet) would look identical to a clean silent
		// crash and trip the "exited without producing a response" guard.
		process.interrupted = true;

		try {
			if (process.sdkController) {
				// Server-backed (OpenCode SDK) process: abort the in-flight turn.
				process.sdkController.interrupt();
				return true;
			} else if (process.isTerminal && process.ptyProcess) {
				process.ptyProcess.write('\x03');
				return true;
			} else if (process.childProcess) {
				const child = process.childProcess;

				if (isWindows()) {
					// On Windows, child.kill('SIGINT') is unreliable for shell-spawned
					// processes. Write Ctrl+C to stdin as a gentle interrupt instead.
					if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
						child.stdin.write('\x03');
						logger.debug(
							'[ProcessManager] Wrote Ctrl+C to stdin for Windows interrupt',
							'ProcessManager',
							{ sessionId }
						);
					} else {
						logger.warn(
							'[ProcessManager] stdin unavailable for Windows interrupt, will escalate to kill',
							'ProcessManager',
							{ sessionId }
						);
					}
				} else {
					child.kill('SIGINT');
				}
				// The local child is only the ssh client for a remote agent; the agent
				// itself never sees that SIGINT. Ask its host to deliver one.
				this.signalRemote(sessionId, process, 'interrupt');

				// Escalate to forceful kill if the process doesn't exit promptly.
				// Some agents (e.g., Claude Code --print) may not exit on SIGINT alone.
				// Test for an observed exit, NOT `.killed`: node sets `.killed` as soon
				// as a signal is DELIVERED, so after the SIGINT above it was always true
				// on macOS and Linux and this escalation never fired there.
				const escalationTimer = setTimeout(() => {
					const stillRunning = this.processes.get(sessionId);
					const stillChild = stillRunning?.childProcess;
					if (
						stillChild &&
						stillChild === child &&
						stillChild.exitCode === null &&
						(stillChild.signalCode === null || stillChild.signalCode === undefined)
					) {
						logger.warn(
							'[ProcessManager] Process did not exit after interrupt, escalating to kill',
							'ProcessManager',
							{ sessionId, pid: stillRunning.pid }
						);
						this.kill(sessionId);
					}
				}, 2000);

				// Clear the timer if the process exits on its own
				child.once('exit', () => {
					clearTimeout(escalationTimer);
				});

				return true;
			}
			return false;
		} catch (error) {
			void captureException(error);
			logger.error('[ProcessManager] Failed to interrupt process', 'ProcessManager', {
				sessionId,
				error: String(error),
			});
			return false;
		}
	}

	/**
	 * Kill a specific process.
	 *
	 * PTY processes receive SIGTERM first; if the process hasn't exited after
	 * PTY_KILL_ESCALATION_MS, it is sent SIGKILL. The process is removed from
	 * the tracking map immediately so that a replacement can be spawned, but the
	 * escalation timer keeps a reference to ensure the OS-level process dies.
	 *
	 * `shutdown: true` switches PTYs to SIGKILL with no escalation timer or
	 * onExit listener. This collapses the window in which node-pty's worker
	 * thread is still posting via napi_threadsafe_function while Electron
	 * begins tearing down the Node environment - that race aborts inside
	 * `ThreadSafeFunction::~ThreadSafeFunction → uv_mutex_lock` on macOS
	 * (Sentry MAESTRO-3B). A SIGTERM grace period serves no purpose during
	 * shutdown anyway since the user has already confirmed quit.
	 */
	kill(
		sessionId: string,
		{ sync = false, shutdown = false }: { sync?: boolean; shutdown?: boolean } = {}
	): boolean {
		const proc = this.processes.get(sessionId);
		if (!proc) return false;

		try {
			if (proc.dataBufferTimeout) {
				clearTimeout(proc.dataBufferTimeout);
			}
			this.bufferManager.flushDataBuffer(sessionId);

			if (proc.sdkController) {
				// Server-backed (OpenCode SDK) process: no OS child to signal. Abort
				// the turn and tear down the SSE subscription; the stream ending emits
				// the exit event. Fall through to the map deletion below.
				proc.sdkController.kill();
			} else if (proc.isTerminal && proc.ptyProcess) {
				if (isWindows() && proc.pid) {
					// On Windows, node-pty's kill() only terminates the direct ConPTY
					// child (the shell), not grandchild processes it spawned (e.g., dev
					// servers, watchers). Use taskkill /t /f to kill the entire tree.
					this.killWindowsProcessTree(proc.pid, sessionId, sync);
				} else if (shutdown) {
					// Shutdown path: SIGKILL the pty child immediately so the master fd
					// reaches EOF, node-pty's worker thread exits, and its TSFN releases
					// before Electron's environment teardown runs CleanupHandles.
					try {
						killPty(proc.ptyProcess, 'SIGKILL');
					} catch {
						// Process may already be dead
					}
				} else {
					const ptyProc = proc.ptyProcess;
					const pid = proc.pid;

					// Use SIGTERM (not the default SIGHUP which shells may survive on macOS)
					try {
						killPty(ptyProc, 'SIGTERM');
					} catch {
						// Process may already be dead
					}

					// Escalate to SIGKILL if the process doesn't exit promptly.
					const escalationTimer = setTimeout(() => {
						try {
							killPty(ptyProc, 'SIGKILL');
							logger.warn(
								'[ProcessManager] PTY did not exit after SIGTERM, escalated to SIGKILL',
								'ProcessManager',
								{ sessionId, pid }
							);
						} catch {
							// Process already exited - expected after normal SIGTERM
						}
					}, PTY_KILL_ESCALATION_MS);

					// Cancel escalation if the PTY exits on its own
					ptyProc.onExit(() => {
						clearTimeout(escalationTimer);
					});
				}
			} else if (proc.childProcess) {
				this.signalRemote(sessionId, proc, 'terminate');
				const pid = proc.childProcess.pid;
				if (isWindows() && pid) {
					this.killWindowsProcessTree(pid, sessionId, sync);
				} else if (isWindows()) {
					logger.warn(
						'[ProcessManager] pid unavailable for Windows taskkill, falling back to SIGTERM',
						'ProcessManager',
						{ sessionId }
					);
					proc.childProcess.kill('SIGTERM');
				} else {
					proc.childProcess.kill('SIGTERM');
				}
			}
			this.processes.delete(sessionId);
			return true;
		} catch (error) {
			void captureException(error);
			logger.error('[ProcessManager] Failed to kill process', 'ProcessManager', {
				sessionId,
				error: String(error),
			});
			return false;
		}
	}

	/**
	 * End a turn that will never finish on its own (its connection died while the
	 * machine slept), reporting it through the normal `agent-error` path so the
	 * renderer recovers it like any other failed turn.
	 *
	 * Order matters, and it is the same order a real failure has: any partial
	 * answer, then the error, then the exit. The partial answer is flushed here
	 * (and the result marked emitted) because otherwise the exit-time flush would
	 * send it AFTER the error, which the renderer reads as the agent recovering.
	 * `interrupted` is set because the stop is ours: the exit must not be read as
	 * a crash, and an SSH client killed here says nothing about its remote.
	 *
	 * Returns false when the process is gone or its turn already ended.
	 */
	failStalledTurn(sessionId: string, agentError: AgentError): boolean {
		const proc = this.processes.get(sessionId);
		if (!proc || proc.resultEmitted || proc.errorEmitted) return false;
		emitAgentErrorAfterOutput(this, this.bufferManager, sessionId, proc, agentError, {
			flushStreamedText: true,
		});
		proc.interrupted = true;
		return this.kill(sessionId);
	}

	/**
	 * Deliver a signal to an SSH-hosted agent on its remote host. A no-op for
	 * local processes and for SSH spawns that recorded no remote pid.
	 */
	private signalRemote(sessionId: string, proc: ManagedProcess, mode: RemoteSignalMode): void {
		if (!proc.sshRemotePidFile || !proc.command || !proc.args) return;
		signalRemoteAgent(
			{
				sshCommand: proc.command,
				sshArgs: proc.args,
				pidFile: proc.sshRemotePidFile,
				sessionId,
			},
			mode
		);
	}

	/**
	 * Kill a process and its entire child tree on Windows using taskkill.
	 * This is necessary because POSIX signals (SIGINT/SIGTERM) don't reliably
	 * terminate shell-spawned processes on Windows.
	 */
	private killWindowsProcessTree(pid: number, sessionId: string, sync = false): void {
		logger.info(
			'[ProcessManager] Using taskkill to terminate process tree on Windows',
			'ProcessManager',
			{ sessionId, pid, sync }
		);
		if (sync) {
			// During shutdown, block until taskkill completes so the process tree
			// is actually dead before Electron exits.
			try {
				execFileSync('taskkill', ['/pid', String(pid), '/t', '/f'], {
					timeout: 5000,
				});
			} catch {
				// taskkill returns non-zero if the process is already dead, which is fine
			}
		} else {
			execFile('taskkill', ['/pid', String(pid), '/t', '/f'], (error) => {
				if (error) {
					// taskkill returns non-zero if the process is already dead, which is fine
					logger.debug(
						'[ProcessManager] taskkill exited with error (process may already be terminated)',
						'ProcessManager',
						{ sessionId, pid, error: String(error) }
					);
				}
			});
		}
	}

	/**
	 * Kill all managed processes.
	 * Snapshots the session IDs first because kill() deletes from the map.
	 *
	 * `shutdown: true` enables SIGKILL-immediate semantics for PTYs to avoid
	 * the libuv/N-API teardown race that aborts the main process during
	 * Electron environment cleanup (see kill() docs).
	 */
	killAll({ shutdown = false }: { shutdown?: boolean } = {}): void {
		const sessionIds = [...this.processes.keys()];
		for (const sessionId of sessionIds) {
			// Use sync kills so process trees are dead before the app exits.
			// On Windows this blocks briefly per process (taskkill is fast),
			// on POSIX this has no effect (SIGTERM is already non-blocking).
			this.kill(sessionId, { sync: true, shutdown });
		}
		// Tear down the shared OpenCode server(s) that back the SDK path.
		opencodeServerManager.shutdown();
	}

	/**
	 * Get all active processes
	 */
	getAll(): ManagedProcess[] {
		return Array.from(this.processes.values());
	}

	/**
	 * Get a specific process
	 */
	get(sessionId: string): ManagedProcess | undefined {
		return this.processes.get(sessionId);
	}

	/**
	 * Re-emit a corrected `usage` event for a local omp process whose model
	 * context window could not be resolved when its first usage arrived, because
	 * the catalog prime was still running. Called by the spawn handler when a
	 * prime that exceeded the spawn cap finally lands.
	 *
	 * @returns true when a corrected event was emitted.
	 */
	pushResolvedOmpContextWindow(sessionId: string, catalogKey: string): boolean {
		return pushResolvedOmpContextWindow(this.processes, this, sessionId, catalogKey);
	}

	/**
	 * Look up the *owning Maestro session id* for a given OS PID, or null if
	 * the PID does not match any tracked agent-CLI process. Used by the
	 * coworking bridge to bind a connection when an agent CLI (e.g. Codex)
	 * does not propagate `MAESTRO_COWORKING_SESSION_ID` into the MCP
	 * subprocess it spawned - the subprocess instead sends `process.ppid`
	 * during handshake and we walk the parent chain to find the owning agent.
	 *
	 * Terminals are excluded: they don't spawn MCP clients, and skipping them
	 * preserves the property that only AI-tab processes can ever satisfy a
	 * coworking handshake.
	 */
	getSessionIdByPid(pid: number): string | null {
		if (!Number.isInteger(pid) || pid <= 0) return null;
		for (const proc of this.processes.values()) {
			if (proc.pid === pid && proc.toolType !== 'terminal') {
				return resolveOwningMaestroSessionId(proc.sessionId);
			}
		}
		return null;
	}

	/**
	 * Get the output parser for a session's agent type
	 */
	getParser(sessionId: string): AgentOutputParser | null {
		const process = this.processes.get(sessionId);
		return process?.outputParser || null;
	}

	/**
	 * Parse a JSON line using the appropriate parser for the session
	 */
	parseLine(sessionId: string, line: string): ParsedEvent | null {
		const parser = this.getParser(sessionId);
		if (!parser) return null;
		return parser.parseJsonLine(line);
	}

	/**
	 * Convenience wrapper for spawning a terminal tab PTY.
	 * Uses the terminal tab session ID format {sessionId}-terminal-{tabId},
	 * which causes PtySpawner to forward raw PTY data without filtering.
	 */
	spawnTerminalTab(config: {
		sessionId: string;
		cwd: string;
		shell?: string;
		shellArgs?: string;
		shellEnvVars?: Record<string, string>;
		cols?: number;
		rows?: number;
	}): SpawnResult {
		const shell = config.shell || getDefaultShell();
		logger.info('[ProcessManager] Spawning terminal tab PTY', 'ProcessManager', {
			sessionId: config.sessionId,
			cwd: config.cwd,
			shell,
			cols: config.cols || 80,
			rows: config.rows || 24,
		});
		return this.spawn({
			sessionId: config.sessionId,
			toolType: 'terminal',
			cwd: config.cwd,
			command: shell,
			args: [],
			shell,
			shellArgs: config.shellArgs,
			shellEnvVars: config.shellEnvVars,
			cols: config.cols || 80,
			rows: config.rows || 24,
		});
	}

	/**
	 * Run a single command and capture stdout/stderr cleanly
	 */
	runCommand(
		sessionId: string,
		command: string,
		cwd: string,
		shell?: string,
		shellEnvVars?: Record<string, string>,
		sshRemoteConfig?: SshRemoteConfig | null
	): Promise<CommandResult> {
		if (sshRemoteConfig) {
			return this.sshCommandRunner.run(sessionId, command, cwd, sshRemoteConfig, shellEnvVars);
		}
		return this.localCommandRunner.run(sessionId, command, cwd, shell, shellEnvVars);
	}

	/**
	 * Terminate an in-flight `runCommand()` for a sessionId (local or SSH).
	 * Returns false when nothing is running under that id.
	 */
	cancelCommand(sessionId: string): boolean {
		return this.localCommandRunner.cancel(sessionId) || this.sshCommandRunner.cancel(sessionId);
	}
}
