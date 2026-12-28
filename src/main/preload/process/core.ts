import type { PendingPermissionSnapshot } from '../../../shared/pendingPermissions';
import type { HeadlessAgentActivity } from '../../../shared/headlessAgentActivity';
import { ipcRenderer } from 'electron';
import { subscribeIpc } from '../ipc-helpers';
import type { CallUsage, UsageStats } from '../../../shared/types';
import type { ParsedQuestion } from '../../permission-relay/types';
import type { SteeringResultFrame, SteeringUnavailableReason } from '../../../shared/chatSteering';
import type { CodexTransport } from '../../../shared/codexTransport';
import type { ModelRefusal } from '../../../shared/modelRefusal';
import type {
	HarnessInteractionRequest,
	HarnessInteractionResolveResult,
	HarnessInteractionResponse,
	HarnessInteractionSettledEvent,
} from '../../../shared/harness-control/types';
import type { NativeSessionLaunch } from '../../process-manager/types';
import type {
	IpcProcessConfig as ProcessConfig,
	SessionSshRemoteConfig,
} from '../../../shared/processConfigTypes';
import { generateUUID } from '../../../shared/uuid';

export type { ProcessConfig };

/** Local correlation only; ownership still comes from the host's launch receipt. */
export type ProcessSpawnAttempt = Readonly<{
	sessionId: string;
	tabId?: string;
	toolType: string;
	requestedNativeSessionId?: string;
	nativeSessionRequestId: string;
}>;

// Shared by API instances in this preload lifetime, including colliding UUIDs.
let nativeSessionRequestSequence = 0;

/**
 * Response from spawning a process
 */
export interface ProcessSpawnResponse {
	error?: string;
	pianolaRunId?: string;
	pianolaQueueReconciled?: boolean;
	pid: number;
	success: boolean;
	sshRemote?: { id: string; name: string; host: string };
}

/**
 * Configuration for running a single command
 */
export interface RunCommandConfig {
	sessionId: string;
	command: string;
	cwd: string;
	shell?: string;
	sessionSshRemoteConfig?: SessionSshRemoteConfig;
	/** The run's card id: main adds the variables another computer sent for that run, if any. */
	runId?: string;
}

/**
 * Active process information
 */
export interface ActiveProcess {
	sessionId: string;
	toolType: string;
	/** OS PID, or 0 for a Host-owned Relay turn cancelled by session ID. */
	pid: number;
	cwd: string;
	isTerminal: boolean;
	isBatchMode: boolean;
	/** Actual transport of this running Codex turn, including exec fallbacks. */
	codexTransport?: CodexTransport;
	startTime: number;
	command?: string;
	args?: string[];
	/** True if this is a Cue automation run process */
	isCueRun?: boolean;
	/** The Cue run ID (for stopping via cue:stopRun) */
	cueRunId?: string;
	/** Target session name for this Cue run */
	cueSessionName?: string;
	/** Subscription name that triggered this Cue run */
	cueSubscriptionName?: string;
	/** Event type that triggered this Cue run */
	cueEventType?: string;
	/** Child processes running inside this process (e.g., commands in a terminal shell) */
	childProcesses?: Array<{ pid: number; command: string }>;
	/** True when main could not enumerate child processes for this terminal (e.g. wmic + PowerShell failed). */
	childProcessesUnknown?: boolean;
	/** With `includeUnsentAnswer`: the answer text main holds until the turn ends. */
	unsentAnswer?: string;
	/** With `includeUnsentAnswer`: a durable SSH turn a quit leaves running on its remote. */
	outlivesQuit?: boolean;
	/** CPU of the process and its descendants; 100 is one core. Needs `includeUsage`. */
	cpuPercent?: number;
	/** Resident memory of the process and its descendants. Needs `includeUsage`. */
	memoryBytes?: number;
}

/**
 * Agent error information
 */
export interface AgentError {
	type: string;
	message: string;
	recoverable: boolean;
	agentId: string;
	sessionId?: string;
	timestamp: number;
	raw?: {
		exitCode?: number;
		stderr?: string;
		stdout?: string;
		errorLine?: string;
	};
	parsedJson?: unknown;
	/** The agent's last terminal screen, for the error modal only. */
	failureScreen?: string;
	/** Set when the failing process ran over SSH. */
	sshRemoteId?: string;
	/** Set when machine sleep cut the turn off (see AgentError.interruption). */
	interruption?: 'system-sleep';
}

/**
 * Tool execution event
 */
export interface ToolExecutionEvent {
	toolName: string;
	state?: unknown;
	timestamp: number;
	/** Stable correlation id from the agent. When present, the renderer
	 *  merges `running` and `completed`/`failed` events into a single log
	 *  entry instead of appending two bubbles. */
	toolCallId?: string;
}

export interface ProcessUserInputBroadcast {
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
}

/**
 * SSH remote info
 */
export interface SshRemoteInfo {
	id: string;
	name: string;
	host: string;
}

/**
 * Local desktop process lifecycle: spawn, write, resize, kill, and the
 * associated event listeners. Not web-interface related - see the sibling
 * `*Remote.ts` files for the `remote:*` channels forwarded from the web
 * client bridge.
 */
export function createProcessCoreApi() {
	const spawnAttemptListeners = new Set<(attempt: ProcessSpawnAttempt) => void>();
	const pendingSpawns: Array<() => void> = [];
	let deliveringSpawns = false;
	return {
		/**
		 * Spawn a new process (agent or terminal)
		 */
		spawn: async (config: ProcessConfig): Promise<ProcessSpawnResponse> => {
			if (config.toolType === 'terminal') return ipcRenderer.invoke('process:spawn', config);
			if (!Number.isSafeInteger(++nativeSessionRequestSequence)) {
				throw new Error('Process spawn request sequence exhausted');
			}
			const nativeSessionRequestId = `${generateUUID()}-${nativeSessionRequestSequence}`;
			// Fast path: when no spawn-attempt listeners are mounted and no queued
			// delivery is active, skip deep structuredClone(config) since Electron's
			// ipcRenderer.invoke clones the payload synchronously on entry anyway.
			if (spawnAttemptListeners.size === 0 && !deliveringSpawns) {
				return ipcRenderer.invoke('process:spawn', { ...config, nativeSessionRequestId });
			}
			// Capture before notifying renderer callbacks, which can change their own
			// settings or request object. No caller-supplied correlation token survives.
			let captured: ProcessConfig | undefined;
			let captureError: unknown;
			try {
				captured = structuredClone(config);
			} catch (error) {
				captureError = error;
			}
			// Even a request with uncloneable payload must fence its predecessor.
			// The primitive notification can be delivered, but that request never invokes IPC.
			const source = captured ?? config;
			const attempt: ProcessSpawnAttempt = Object.freeze({
				sessionId: source.sessionId,
				toolType: source.toolType,
				...(source.tabId === undefined ? {} : { tabId: source.tabId }),
				...(source.agentSessionId === undefined
					? {}
					: { requestedNativeSessionId: source.agentSessionId }),
				nativeSessionRequestId,
			});
			return new Promise<ProcessSpawnResponse>((resolve, reject) => {
				pendingSpawns.push(() => {
					try {
						// Synchronous, before IPC: even a non-Grok successor fences queued IDs.
						// Unsubscribing during another callback takes effect immediately.
						let callbackFailure: { error: unknown } | undefined;
						for (const callback of [...spawnAttemptListeners]) {
							if (!spawnAttemptListeners.has(callback)) continue;
							try {
								callback(attempt);
							} catch (error) {
								// Every subscriber must fence even a failed attempt.
								callbackFailure ??= { error };
							}
						}
						if (callbackFailure) throw callbackFailure.error;
						if (!captured) throw captureError;
						// Do not restore a predecessor on rejection/false, or clear on kill/exit.
						// Only a matching host receipt can establish native ownership, including
						// a confirmed allocation that drains after cancellation.
						Promise.resolve(
							ipcRenderer.invoke('process:spawn', { ...captured, nativeSessionRequestId })
						).then(resolve, reject);
					} catch (error) {
						// A callback or invoke failure rejects only this job, not queued successors.
						reject(error);
					}
				});
				if (deliveringSpawns) return;
				deliveringSpawns = true;
				try {
					// A reentrant spawn waits only for this synchronous delivery, never for
					// IPC completion. All listeners see A then B, and IPC uses the same order.
					while (pendingSpawns.length > 0) pendingSpawns.shift()!();
				} finally {
					deliveringSpawns = false;
				}
			});
		},

		/** Local subscription, without replay across renderer reloads or cleanup. */
		onSpawnAttempt: (callback: (attempt: ProcessSpawnAttempt) => void): (() => void) => {
			spawnAttemptListeners.add(callback);
			return () => {
				spawnAttemptListeners.delete(callback);
			};
		},

		/**
		 * Spawn a terminal tab PTY (convenience wrapper for xterm.js terminal tabs)
		 */
		spawnTerminalTab: (config: {
			sessionId: string;
			cwd: string;
			oneShotCommand?: string;
			oneShotSshBinding?: string;
			shell?: string;
			shellArgs?: string;
			shellEnvVars?: Record<string, string>;
			toolType?: string;
			sessionCustomEnvVars?: Record<string, string>;
			/** Leave out the env configured on this computer (global and per provider). */
			omitLocalEnv?: boolean;
			cols?: number;
			rows?: number;
			sessionSshRemoteConfig?: {
				enabled: boolean;
				remoteId: string | null;
				workingDirOverride?: string;
			};
		}): Promise<{
			pid: number;
			success: boolean;
			attached?: boolean;
			error?: string;
			/** The computer the shell is on, by name. */
			computer?: string;
		}> => ipcRenderer.invoke('process:spawnTerminalTab', config),

		/**
		 * Write data to a process stdin
		 */
		write: (sessionId: string, data: string): Promise<boolean> =>
			ipcRenderer.invoke('process:write', sessionId, data),

		/**
		 * Steer a Claude turn that is already running: type `text` into the live TUI so
		 * claude can fold it into the loop in flight.
		 *
		 * Resolves with a verdict rather than a boolean, and the distinction matters to
		 * the caller - only `absorbed` means the running turn changed course, `queued`
		 * means it will run as a follow-up turn, and `refused` means the message was NOT
		 * delivered and is still the caller's to send. See SteeringResultFrame.
		 */
		steer: (sessionId: string, text: string): Promise<SteeringResultFrame> =>
			ipcRenderer.invoke('process:steer', sessionId, text),

		broadcastUserInput: (payload: ProcessUserInputBroadcast): Promise<void> =>
			ipcRenderer.invoke('process:broadcast-user-input', payload),

		/**
		 * Tell this Maestro's Federation clients that a tab's transcript grew outside a turn, so they
		 * read it again (a `/skills` or `/history` run for one of them).
		 */
		broadcastTranscriptChanged: (sessionId: string, tabId: string): Promise<void> =>
			ipcRenderer.invoke('process:broadcast-transcript-changed', sessionId, tabId),

		/**
		 * Send interrupt signal (Ctrl+C) to a process
		 */
		interrupt: (sessionId: string): Promise<boolean> =>
			ipcRenderer.invoke('process:interrupt', sessionId),

		/**
		 * Kill a process
		 */
		kill: (sessionId: string): Promise<boolean> => ipcRenderer.invoke('process:kill', sessionId),

		closeAgent: (agentId: string): Promise<boolean> =>
			ipcRenderer.invoke('process:closeAgent', agentId),

		/**
		 * Resize process terminal
		 */
		resize: (sessionId: string, cols: number, rows: number): Promise<boolean> =>
			ipcRenderer.invoke('process:resize', sessionId, cols, rows),

		/**
		 * Run a single command and capture only stdout/stderr (no PTY echo/prompts)
		 * Supports SSH remote execution when sessionSshRemoteConfig is provided
		 */
		runCommand: (config: RunCommandConfig): Promise<{ exitCode: number }> =>
			ipcRenderer.invoke('process:runCommand', config),

		/**
		 * Terminate an in-flight runCommand. Returns false when nothing is running
		 * under that sessionId (already exited, or never started).
		 */
		cancelCommand: (sessionId: string): Promise<boolean> =>
			ipcRenderer.invoke('process:cancelCommand', { sessionId }),

		/**
		 * Get all active processes from ProcessManager
		 */
		getHeadlessActivity: (): Promise<HeadlessAgentActivity> =>
			ipcRenderer.invoke('process:getHeadlessActivity'),
		onHeadlessActivity: (handler: (activity: HeadlessAgentActivity) => void): (() => void) =>
			subscribeIpc('process:headlessActivity', handler),
		getActiveProcesses: (options?: {
			includeChildProcesses?: boolean;
			includeUnsentAnswer?: boolean;
			bypassCache?: boolean;
			/** For SSH terminals, ask the remote what the shell runs (fresh, one ssh call each). */
			includeRemoteTerminalWork?: boolean;
			includeUsage?: boolean;
		}): Promise<ActiveProcess[]> =>
			options === undefined
				? ipcRenderer.invoke('process:getActiveProcesses')
				: ipcRenderer.invoke('process:getActiveProcesses', options),

		/**
		 * Check whether a terminal tab's PTY has a non-shell foreground process
		 * (i.e. is actively running a command). Returns false if no PTY is found.
		 */
		isTerminalBusy: (sessionId: string): Promise<boolean> =>
			ipcRenderer.invoke('process:isTerminalBusy', sessionId),

		// Event listeners

		/**
		 * Subscribe to process data output
		 */
		onData: (callback: (sessionId: string, data: string) => void): (() => void) =>
			subscribeIpc('process:data', callback),

		onUserInput: (callback: (payload: ProcessUserInputBroadcast) => void): (() => void) =>
			subscribeIpc('process:user-input', callback),

		/**
		 * Subscribe to process exit events.
		 * `signal` is present only when the process was killed by a signal.
		 * `neverStarted` is true only for an SSH terminal whose remote shell never started.
		 * `canceled` is true when a person stopped the turn.
		 */
		onExit: (
			callback: (
				sessionId: string,
				code: number,
				signal?: number,
				neverStarted?: boolean,
				canceled?: boolean
			) => void
		): (() => void) => subscribeIpc('process:exit', callback),

		/**
		 * Subscribe to Claude Code permission-relay requests (standard mode).
		 * The renderer shows a prompt and replies via respondPermission().
		 */
		getPendingPermissions: (): Promise<PendingPermissionSnapshot> =>
			ipcRenderer.invoke('process:getPendingPermissions'),
		onPendingPermissionsChanged: (callback: (snapshot: PendingPermissionSnapshot) => void) =>
			subscribeIpc('process:pending-permissions', callback),
		onPermissionRequest: (
			callback: (request: {
				requestId: string;
				sessionId: string;
				tabId?: string;
				toolName: string;
				input: Record<string, unknown>;
				createdAt: number;
				// AskUserQuestion requests carry a parsed question payload; ordinary
				// permission requests omit both fields (unchanged shape).
				kind?: 'question';
				questions?: ParsedQuestion[];
			}) => void
		): (() => void) => subscribeIpc('process:permission-request', callback),

		/**
		 * Send the user's allow/deny decision for a relayed permission request.
		 */
		respondPermission: (
			requestId: string,
			decision:
				| { behavior: 'allow'; updatedInput?: Record<string, unknown> }
				| { behavior: 'deny'; message: string }
		): Promise<boolean> => ipcRenderer.invoke('permission:respond', requestId, decision),

		onHarnessInteractionRequest: (
			callback: (request: HarnessInteractionRequest) => void
		): (() => void) => subscribeIpc('process:harness-interaction-request', callback),

		onHarnessInteractionSettled: (
			callback: (event: HarnessInteractionSettledEvent) => void
		): (() => void) => subscribeIpc('process:harness-interaction-settled', callback),

		listHarnessInteractions: (): Promise<HarnessInteractionRequest[]> =>
			ipcRenderer.invoke('harnessControl:listPending'),

		respondHarnessInteraction: (
			response: HarnessInteractionResponse
		): Promise<HarnessInteractionResolveResult> =>
			ipcRenderer.invoke('harnessControl:respond', response),

		/**
		 * Subscribe to agent session ID events. Observed native launch ownership is
		 * optional; its absence cannot be filled from the current agent settings.
		 */
		onSessionId: (
			callback: (
				sessionId: string,
				agentSessionId: string,
				nativeSessionLaunch?: NativeSessionLaunch,
				copiedFromSessionId?: string
			) => void
		): (() => void) =>
			subscribeIpc(
				'process:session-id',
				(
					sessionId: string,
					agentSessionId: string,
					nativeSessionLaunch?: NativeSessionLaunch,
					copiedFromSessionId?: string
				) => {
					if (nativeSessionLaunch) callback(sessionId, agentSessionId, nativeSessionLaunch);
					else if (typeof copiedFromSessionId === 'string' && copiedFromSessionId)
						callback(sessionId, agentSessionId, undefined, copiedFromSessionId);
					else callback(sessionId, agentSessionId);
				}
			),

		/**
		 * Subscribe to slash commands discovered from agent
		 */
		onSlashCommands: (
			callback: (sessionId: string, slashCommands: string[]) => void
		): (() => void) => subscribeIpc('process:slash-commands', callback),

		/**
		 * Subscribe to the model the provider reported a turn runs on
		 */
		onServedModel: (callback: (sessionId: string, model: string) => void): (() => void) => {
			const handler = (_: unknown, sessionId: string, model: string) => callback(sessionId, model);
			ipcRenderer.on('process:served-model', handler);
			return () => ipcRenderer.removeListener('process:served-model', handler);
		},

		/**
		 * Subscribe to turns that ended with the model refusing them. Arrives before
		 * the turn's agent error (when it has one) and its exit.
		 */
		onModelRefusal: (callback: (sessionId: string, refusal: ModelRefusal) => void): (() => void) =>
			subscribeIpc('process:model-refusal', callback),

		/**
		 * Subscribe to the transcript-observed outcome of a steer (absorbed, queued,
		 * dropped). Arrives after `steer()` resolved `delivered`; see SteeringVerdict.
		 */
		onSteeringVerdict: (
			callback: (sessionId: string, verdict: SteeringResultFrame) => void
		): (() => void) => subscribeIpc('process:steering-verdict', callback),
		/** Actual Codex transport, reported at spawn and after an exec fallback. */
		onCodexTransport: (
			callback: (sessionId: string, transport: CodexTransport) => void
		): (() => void) => subscribeIpc('process:codex-transport', callback),

		/**
		 * Subscribe to thinking/streaming content chunks from AI agents
		 * Emitted when agents produce partial text events (isPartial: true)
		 * Renderer decides whether to display based on tab's showThinking setting
		 * `answer`: the chunk is also answer text. `retryNotice`: the provider CLI
		 * says it is reconnecting, which is not model output.
		 */
		onThinkingChunk: (
			callback: (
				sessionId: string,
				content: string,
				answer?: boolean,
				retryNotice?: boolean
			) => void
		): (() => void) => subscribeIpc('process:thinking-chunk', callback),

		/**
		 * Subscribe to tool execution events
		 */
		onToolExecution: (
			callback: (sessionId: string, toolEvent: ToolExecutionEvent) => void
		): (() => void) => subscribeIpc('process:tool-execution', callback),

		/**
		 * Subscribe to SSH remote execution status
		 * Emitted when a process starts executing via SSH on a remote host
		 */
		onSshRemote: (
			callback: (sessionId: string, sshRemote: SshRemoteInfo | null) => void
		): (() => void) => subscribeIpc('process:ssh-remote', callback),

		/**
		 * Subscribe to Claude headless-mode resolution.
		 * Emitted after a Claude Code spawn succeeds, carrying the mode the spawner
		 * actually picked (`api` vs `interactive`/maestro-p), the reason tag for
		 * persistence, and the canonical CLAUDE_CONFIG_DIR key the snapshot was
		 * consulted under. Non-Claude agents and SSH Claude spawns don't fire this.
		 */
		onClaudeModeResolved: (
			callback: (
				sessionId: string,
				resolution: {
					mode: 'interactive' | 'api';
					reason: 'auto' | 'limit';
					configDirKey: string;
					steeringUnavailable?: SteeringUnavailableReason;
				}
			) => void
		): (() => void) => subscribeIpc('process:claude-mode-resolved', callback),

		/**
		 * Subscribe to stderr from runCommand (separate stream)
		 */
		onStderr: (callback: (sessionId: string, data: string) => void): (() => void) =>
			subscribeIpc('process:stderr', callback),

		/**
		 * Subscribe to command exit from runCommand (separate from PTY exit)
		 */
		onCommandExit: (callback: (sessionId: string, code: number) => void): (() => void) =>
			subscribeIpc('process:command-exit', callback),

		/**
		 * Subscribe to usage statistics from AI responses
		 */
		onUsage: (callback: (sessionId: string, usageStats: UsageStats) => void): (() => void) =>
			subscribeIpc('process:usage', callback),

		onModelReported: (callback: (sessionId: string, model: string) => void): (() => void) =>
			subscribeIpc('process:model-reported', callback),

		/**
		 * Subscribe to one API call's new spend, sent mid-turn (claude-code only).
		 * A live progress signal; the turn's `onUsage` still reports the whole turn.
		 */
		onCallUsage: (callback: (sessionId: string, usage: CallUsage) => void): (() => void) =>
			subscribeIpc('process:call-usage', callback),

		/**
		 * Subscribe to agent error events (auth expired, token exhaustion, rate limits, etc.)
		 */
		onAgentError: (callback: (sessionId: string, error: AgentError) => void): (() => void) =>
			subscribeIpc('agent:error', callback),

		/**
		 * Subscribe to expired-credentials notices raised outside the agent
		 * streaming path - today, Cue pipeline runs, which spawn their agents
		 * directly and therefore never emit `agent:error`.
		 */
		onAuthExpired: (
			callback: (payload: {
				sessionId: string;
				agentId: string;
				message: string;
				fromPipeline?: boolean;
			}) => void
		): (() => void) => subscribeIpc('agent:authExpired', callback),
	};
}
