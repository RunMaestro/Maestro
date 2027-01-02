import type { StreamCallTimer, TokenSpeedSample } from '../../shared/tokenSpeed';
import type { ChildProcess } from 'child_process';
import type { IPty } from 'node-pty';
import type { OpencodeClient } from '@opencode-ai/sdk';
import type { AgentOutputParser, ParsedEvent } from '../parsers';
import type { AgentError, CallUsage, SshRemoteConfig } from '../../shared/types';
import type { AcpObservedSession } from '../../shared/acp/capabilities';
import type { AcpMcpGrant } from '../../shared/maestro-lib/harness/acp/workspace';
import type { UsageAccumulator } from '../../shared/maestro-lib/streaming/usage-accumulator';
import type { TurnOutcome } from '../../shared/maestro-lib/streaming/turn-outcome';
import type { CodexAppServerSshLaunch } from '../codex-app-server/ssh-launch';
import type { AcpSshLaunch } from '../../shared/maestro-lib/harness/acp/ssh-launch';
import type { RemoteSteeringChannel } from './steering-client';
import type { CodexAppServerProcessHandle } from '../codex-app-server/protocol';
import type { HarnessControlHandle } from '../../shared/harness-control/types';
import type { NativeSessionBinding } from '../../shared/maestro-lib/agents/providerSwap';
import type { LaunchPermissionMode } from '../../shared/maestro-lib/launch/env';
import type { LaunchPermissionDecision } from '../../shared/maestro-lib/launch/launch-plan';
import type { PromptDelivery } from '../../shared/maestro-lib/launch/prompt-delivery';
import type { BaseProcessConfig } from '../../shared/processConfigTypes';
import type { RingStringBuffer } from './utils/bufferUtils';

export { grokLaunchArgsProblem } from '../../shared/maestro-lib/launch/agent-args';

/**
 * The three-way permission mode a spawn asks for, as the renderer sends it
 * (`SpawnProcessConfig.permissionMode`) and the argument builder reads it.
 */
export type SpawnPermissionMode = LaunchPermissionMode;

/**
 * The mode a spawn request asks for, by the argument builder's own rules
 * (`buildAgentArgs`): an explicit `permissionMode` wins; without one the
 * legacy booleans are honored, full access first; a request that says
 * nothing runs the provider's own prompting, which is `standard`.
 */
export function requestedPermissionMode(config: {
	permissionMode?: SpawnPermissionMode;
	readOnlyMode?: boolean;
	yoloMode?: boolean;
}): SpawnPermissionMode {
	if (config.permissionMode) return config.permissionMode;
	if (config.yoloMode === true) return 'full';
	if (config.readOnlyMode === true) return 'readonly';
	return 'standard';
}

/**
 * Whether a desktop spawn runs on the Grok ACP stdio route: any spawn carrying
 * a forwarded native command, or a Grok turn whose launch plan asked for the
 * provider's own prompting. Read off
 * the final config the sink receives, so the permission decision is the
 * plan's (`config.permission`, stamped by the spawn handler after custom
 * arguments were joined), never a flag the renderer sent. The one rule for
 * which Grok turns take ACP; `wantsGrokAcp` in the spawner names the same.
 */
export function runsOnGrokAcpRoute(
	config: Pick<ProcessConfig, 'toolType' | 'grokNativeCommand' | 'permission'>
): boolean {
	return (
		config.grokNativeCommand !== undefined ||
		(config.toolType === 'grok' && config.permission?.requested === 'standard')
	);
}

/**
 * Kill/interrupt handle for server-backed processes, whose stop starts with a
 * protocol call rather than a signal: the OpenCode SDK path (no OS child) and
 * the Codex app-server path (`turn/interrupt`, then the stop ladder on its
 * child). ProcessManager routes kill()/interrupt() here when
 * `ManagedProcess.sdkController` is set.
 */
export interface SdkProcessController {
	/** Abort the in-flight turn; the session/stream stays alive. */
	interrupt: () => void;
	/**
	 * Hard stop: abort the turn and tear down the transport. `sync` and
	 * `shutdown` carry `ProcessManager.kill()`'s options through to a
	 * controller that owns an OS child.
	 */
	kill: (options?: { sync?: boolean; shutdown?: boolean }) => void;
}

/**
 * Who an `acp` turn runs for, which decides what happens when the agent asks for permission or
 * has no read-only mode.
 *
 * - `user`: the user reads the turn and can answer.
 * - `background`: the turn is the user's, but nobody can answer, so its mode answers. A turn that
 *   stops before its answer is finished fails, because nobody reads the notice that says so.
 * - `maestro`: as `background`, and Maestro picked Read-Only for a turn of its own. An agent with
 *   no read-only mode then runs with every request denied. A Read-Only turn of the user is refused.
 */
export type AcpTurnAudience = 'user' | 'background' | 'maestro';

/** Observed launch ownership before a provider has allocated its native ID. */
export type NativeSessionLaunchScope =
	| Extract<NativeSessionBinding, { state: 'unknown' }>
	| Omit<Extract<NativeSessionBinding, { state: 'bound' }>, 'nativeSessionId'>;

/** Kept through stream drainage, including after kill removes the live process. */
export interface NativeSessionLaunch {
	readonly scope: NativeSessionLaunchScope;
	readonly processGeneration: number;
	readonly tabId?: string;
	readonly requestedNativeSessionId?: string;
	/**
	 * Echo of the caller's per-spawn correlation token, when valid. Identifies
	 * the renderer attempt before a native ID arrives; not native ownership.
	 * Absent on legacy/headless callers, never synthesized.
	 * Valid tokens contain 1-128 ASCII letters, digits, underscores or hyphens.
	 */
	readonly nativeSessionRequestId?: string;
}

/**
 * Configuration for spawning a new process in ProcessManager.
 * Extends the shared {@link BaseProcessConfig} with main-process internal fields.
 */
export interface ProcessConfig extends BaseProcessConfig {
	/** Attach to an existing terminal handle instead of replacing it. */
	reuseTerminal?: boolean;
	requiresPty?: boolean;
	/**
	 * Private, host-planned prompt file, retained through request copies. Local
	 * files belong to startTurn; remote files belong to the SSH script owner.
	 * Never log, persist or expose this artifact in Process Details, renderer
	 * responses or spawn capture events.
	 */
	promptArtifact?: Extract<PromptDelivery, { via: 'file' }>['artifact'];
	shellArgs?: string;
	oneShotCommand?: string;
	/**
	 * For an SSH terminal tab: the remote it connects to, as it was configured
	 * when the terminal connected. The PTY reads the remote shell's pid from its
	 * output (process-manager/utils/remoteShellPid.ts) so a quit or restart check
	 * can ask that same host what the shell is running, even after the remote's
	 * settings are edited. Kept apart from `sshRemoteId`, which marks an SSH
	 * agent spawn. Main-process only: never copy it into anything sent out.
	 */
	terminalSshRemote?: SshRemoteConfig;
	shellEnvVars?: Record<string, string>;
	imageArgs?: (imagePath: string) => string[];
	imagePromptBuilder?: (imagePaths: string[]) => string;
	promptArgs?: (prompt: string) => string[];
	promptFileArgs?: (promptFilePath: string) => string[];
	contextWindow?: number;
	customEnvVars?: Record<string, string>;
	noPromptSeparator?: boolean;
	sshRemoteId?: string;
	sshRemoteHost?: string;
	projectPath?: string;
	/**
	 * Identity key for the omp model->context-window catalog (see
	 * `computeOmpCatalogKey`). Set only for local omp spawns; carried onto the
	 * managed process so StdoutHandler resolves against the catalog primed for
	 * this exact binary + env, never another configuration's.
	 */
	ompModelCatalogKey?: string;
	/** If true, always spawn in a shell (for PATH resolution on Windows) */
	runInShell?: boolean;
	/** If true, the prompt is already embedded in `args` by the caller. The spawner
	 *  must not append it again. Used by SSH tab naming for non-stream-json agents:
	 *  the prompt has to live inside the `bash -c '<cmd>'` wrapper, otherwise it
	 *  ends up as a positional arg to the remote bash and never reaches the agent. */
	promptAlreadyInArgs?: boolean;
	/** Script to send via stdin for SSH execution (bypasses shell escaping) */
	sshStdinScript?: string;
	/** The remote's "Keep turns running when the connection drops" switch
	 *  (`SshRemoteConfig.keepTurnsOnDisconnect`). See ssh-durable-turn.ts. */
	sshKeepTurnsOnDisconnect?: boolean;
	/** Human-readable remote command line (the actual agent invocation running on the
	 *  remote host). Surfaced in Process Details above the local SSH command. */
	sshRemoteCommand?: string;
	/** PTY terminal width in columns (default 80) */
	cols?: number;
	/** PTY terminal height in rows (default 24) */
	rows?: number;
	/** Extra directories to prepend to the spawn-time PATH. Typically the
	 *  parent directory of the detected agent binary, so co-located runtimes
	 *  (e.g. the `node` next to an npm-installed `codex`) resolve via the
	 *  script's `#!/usr/bin/env node` shebang. Local spawn only - SSH builds
	 *  its remote PATH separately. */
	extraPathDirs?: string[];
	/** Caller correlation only; see NativeSessionLaunch.nativeSessionRequestId. */
	nativeSessionRequestId?: NativeSessionLaunch['nativeSessionRequestId'];
	/** Host-observed scope, never accepted from an IPC payload. */
	nativeSessionScope?: NativeSessionLaunchScope;
	/** Retained owner/tab binding that a Grok resume must match. */
	nativeSessionBinding?: NativeSessionBinding;
	/** The launch plan's permission decision for this spawn: the mode the turn
	 *  asked for. Stamped by the spawn handler off `plan.permission` after
	 *  custom arguments were joined (nothing the renderer sends names it), and
	 *  read by `runsOnGrokAcpRoute` to send a standard-mode Grok turn to ACP.
	 *  A terminal plans nothing and carries none. */
	permission?: LaunchPermissionDecision;
	/** Independently built ACP launch args for opt-in native protocol mode. */
	nativeAcpArgs?: string[];
	/** The session mode to open an ACP turn in, for a provider whose launch cannot name it. */
	acpModeId?: string;
	/** The preset an `acp` agent was set up from. It supplies the hints in a failure message. */
	acpPresetId?: string;
	/** Who an `acp` turn runs for. Absent means the user, as in a chat. */
	acpTurnAudience?: AcpTurnAudience;
	/** The turn is a Maestro Cue run. The agent's environment says so; the host counts it as `auto`. */
	isCueRun?: boolean;
	nativeRpcProtocol?: 'pi-rpc' | 'omp-rpc';
	nativeRpcArgs?: string[];
	/** Keep a warm persistent `omp --mode rpc-ui` process per tab across turns (OMP Workbench plugin). */
	ompWorkbenchWarmRpc?: boolean;
	/** Keep the native process of this chat tab open between turns. Every `acp` chat turn sets it. */
	persistentNativeProcess?: boolean;
	/** Prove to the host which agent such a process runs for. Called once as the process
	 *  starts; its owner disposes the proof when the process ends. */
	issueProcessCallerProof?: () => { runTokenFile: string; dispose(): void } | undefined;
	/** The MCP servers of the user's Maestro settings. Called each time an `acp` session opens;
	 *  the owner of the process disposes the grant when the process ends. */
	openAcpMcpServers?: () => Promise<AcpMcpGrant>;
	/** An `acp` turn's session opened, or showed something new. Called with its `initialize`
	 *  answer and everything the session has shown so far. */
	onAcpSession?: (initializeResult: unknown, observed: AcpObservedSession) => void;
	effort?: string;
	/** An app-server turn on an SSH remote: the launch the spawn handler built
	 *  beside the exec wrapper, set only when the turn wants app-server. The
	 *  app-server spawner runs it; exec ignores it. */
	codexAppServerSsh?: CodexAppServerSshLaunch;
	/** An `acp` turn on an SSH remote. `command` and `nativeAcpArgs` are then its ssh command. */
	acpSsh?: AcpSshLaunch;
	/** Steering channel of a Claude TUI turn on an SSH remote; see RemoteSteeringChannel. */
	remoteSteering?: RemoteSteeringChannel;
	/**
	 * Why a steer cannot reach this turn, when the spawn knows (no transport that takes one
	 * here). `steer()` refuses with it instead of the bare "no channel" answer. Only read when
	 * the turn opened no channel.
	 */
	steeringUnavailable?: string;
}

/**
 * Internal representation of a managed process
 */
export interface ManagedProcess {
	sessionId: string;
	toolType: string;
	ptyProcess?: IPty;
	childProcess?: ChildProcess;
	cwd: string;
	pid: number;
	isTerminal: boolean;
	isBatchMode?: boolean;
	isStreamJsonMode?: boolean;
	jsonBuffer?: string;
	/** When true, the JSON buffer was force-cleared after exceeding size limits.
	 *  Subsequent chunks are discarded until a clean top-level `{` resync point. */
	jsonBufferCorrupted?: boolean;
	lastCommand?: string;
	sessionIdEmitted?: boolean;
	/** Agent-reported session id once extracted from the output stream.
	 *  Currently only populated for agents whose post-exit lifecycle we
	 *  need to inspect on disk (Copilot CLI events.jsonl). */
	agentSessionId?: string;
	/** The `CODEX_HOME` a local Codex process was started with, when one was set. */
	codexHome?: string;
	/**
	 * The resumed claude session this turn's session is a copy of (maestro-p's
	 * `copied_from_session_id`: claude carried the conversation to the signed-in
	 * account under a new id). Forwarded with `process:session-id` so the tab
	 * adopts the copy instead of keeping the resumed id.
	 */
	sessionCopiedFrom?: string;
	resultEmitted?: boolean;
	errorEmitted?: boolean;
	/** Set by `ProcessManager.interrupt()` before it sends SIGINT (or writes
	 *  Ctrl+C). Lets the exit path tell a user-initiated stop apart from a real
	 *  silent crash: an interrupted turn that exits with a null signal code
	 *  (coerced to 0 by the spawner's `close` handler) must NOT be surfaced as an
	 *  "exited without producing a response" error. */
	interrupted?: boolean;
	/** An in-turn error notice held until the turn shows whether the agent
	 *  recovered from it. See `AgentOutputParser.isProvisionalErrorNotice`. */
	provisionalError?: AgentError;
	startTime: number;
	outputParser?: AgentOutputParser;
	/** Times this process's model calls off its stream for token speed. Created
	 *  on the first timing mark; absent for agents not measured from the stream. */
	callTimer?: StreamCallTimer;
	stderrBuffer?: string;
	stdoutBuffer?: string;
	stdoutRingBuffer?: RingStringBuffer;
	streamedText?: string;
	contextWindow?: number;
	ompModelCatalogKey?: string;
	/** Last omp usage payload that was emitted WITHOUT a catalog-resolved context
	 *  window (the catalog prime had not landed yet, so the stats carry the static
	 *  fallback). Kept so a prime that completes after the spawn cap can re-emit a
	 *  corrected `usage` event immediately instead of the gauge staying wrong until
	 *  the next turn. Cleared once resolved or pushed, so no double emit. */
	pendingOmpUsagePush?: { model: string; stats: UsageStats };
	/** Temporary CLI attachments (images and prompt files), owned until process termination. */
	tempFiles?: string[];
	command?: string;
	args?: string[];
	lastUsageTotals?: UsageTotals;
	usageIsCumulative?: boolean;
	/**
	 * The maestro-lib UsageAccumulator instance doing the actual delta
	 * normalization for this process (see `normalizeUsageToDelta` in
	 * StdoutHandler.ts). `lastUsageTotals`/`usageIsCumulative` above are kept
	 * in sync from its `lastTotals`/`isCumulative` getters after every call -
	 * they still need to exist as their own fields because
	 * `plugin-event-listener.ts` and the existing test suite read them
	 * directly, not through the accumulator.
	 */
	usageAccumulator?: UsageAccumulator;
	emittedToolCallIds?: Set<string>;
	querySource?: 'user' | 'auto';
	tabId?: string;
	projectPath?: string;
	sshRemoteId?: string;
	sshRemoteHost?: string;
	/** Human-readable remote command line for SSH spawns (the agent invocation that
	 *  runs on the remote host). Shown in Process Details above the local SSH command. */
	sshRemoteCommand?: string;
	/** Remote file the launch script writes the agent's pid to, so Stop and kill
	 *  can signal the agent on its host rather than only the local ssh client.
	 *  See utils/ssh-remote-signal.ts. Set only for stdin-script SSH spawns. */
	sshRemotePidFile?: string;
	/** For an SSH terminal tab: the remote it connected to (see ProcessConfig). */
	terminalSshRemote?: SshRemoteConfig;
	/** For an SSH terminal tab: the pid of its shell on the remote, once reported. */
	remoteShellPid?: number;
	/** Private remote prompt cleanup metadata, bound to sshRemotePidFile ownership.
	 *  Never expose in Process Details, capture events or persisted diagnostics. */
	sshRemotePromptArtifactPath?: string;
	/**
	 * Set on a durable SSH turn ("Keep turns running when the connection
	 * drops"). Called when the app quits instead of the remote Stop: the turn
	 * is recorded for the next launch and its remote agent keeps running.
	 */
	detachDurableTurn?: () => void;
	/**
	 * Set on a durable SSH turn. A kill registers its reap (agent and turn dir,
	 * retried until the host answers) BEFORE the entry is released, so the
	 * next launch on the tab carries it even while the old ssh still closes.
	 */
	reapDurableTurn?: () => void;
	/**
	 * A durable SSH turn owns this entry. Its agent lives on the remote, so a
	 * local pid that is gone (between reattaches, or a turn restored at launch
	 * that has no ssh yet) never makes the entry stale: only its settle frees
	 * the session.
	 */
	durableSshTurn?: boolean;
	/** A durable SSH turn's remote dir: a Stop finds the agent through the record in it. */
	durableTurnDir?: string;
	/**
	 * Set on a durable SSH turn restored at launch until it reattaches (it has
	 * no ssh process yet). Stop and close end it here: `interrupt` and `kill`
	 * forget its record and reap its remote agent (a Stop also settles the
	 * turn); `shutdown` (the app quitting) keeps the record and the remote turn
	 * for the next launch.
	 */
	stopPendingDurableTurn?: (how: 'interrupt' | 'kill' | 'shutdown') => void;
	/**
	 * Steering channel of a Claude TUI turn on an SSH remote, copied from the spawn
	 * config. `steer()` delivers through it instead of the local socket.
	 */
	remoteSteering?: RemoteSteeringChannel;
	dataBuffer?: string;
	dataBufferTimeout?: NodeJS.Timeout;
	/** Env vars Maestro explicitly set on this process (global, then the session's own set or else the agent-level set),
	 *  with `~/` paths expanded and MAESTRO_SESSION_RESUMED included when applicable.
	 *  Inherited system env is NOT included - this is the actionable set shown in the
	 *  Process Details modal. */
	maestroEnvVars?: Record<string, string>;
	/** Kill/interrupt handle for server-backed processes (OpenCode SDK path). When
	 *  set, this process has no `ptyProcess`/`childProcess`; ProcessManager routes
	 *  lifecycle calls through here instead of OS signals. */
	sdkController?: SdkProcessController;
	/** OpenCode server session id for the SDK path (used to abort the turn). */
	opencodeSessionId?: string;
	/** OpenCode SDK client bound to the shared server, for abort calls. */
	opencodeClient?: OpencodeClient;
	/** Codex app-server turn state (thread id, turn id, request channel) for steering. */
	codexAppServer?: CodexAppServerProcessHandle;
	/** Optional native control mode. Absent means the current transport owns control. */
	harnessControl?: HarnessControlHandle;
	/** Native SDK completion is authoritative; no CLI on-disk shutdown marker is expected. */
	skipCopilotShutdownWait?: boolean;
	/** Monotonic spawn number for this session id, claimed at registration.
	 *  Lets a late event from a killed process recognize that a newer spawn owns
	 *  the session even after that newer spawn has removed its own map entry.
	 *  See `process-manager/generation.ts`. */
	spawnGeneration?: number;
	nativeSessionLaunch?: NativeSessionLaunch;
}

export interface UsageTotals {
	inputTokens: number;
	outputTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	reasoningTokens: number;
}

// Import and re-export UsageStats from canonical location
import type { UsageStats } from '../../shared/types';
export type { UsageStats } from '../../shared/types';

export interface SpawnResult {
	pid: number;
	success: boolean;
	error?: string;
	/** True when the existing terminal was reused; startup commands must not run again. */
	attached?: boolean;
	/** The computer a terminal tab's shell is on, by name (`process:spawnTerminalTab`). */
	computer?: string;
}

export interface CommandResult {
	exitCode: number;
}

export interface TurnSettlement {
	outcome: TurnOutcome;
	answerCaptured: boolean;
	/** Bounded, redacted final assistant text for consumers racing renderer persistence. */
	answerTail?: string;
	/** Native-only non-enumerable final output; never serialized to renderer or ledger. */
	readonly nativeAnswer?: string;
}

/**
 * Events emitted by ProcessManager
 */
export interface ProcessManagerEvents {
	data: (sessionId: string, data: string) => void;
	stderr: (sessionId: string, data: string) => void;
	/** `signal` is set only when the process was terminated by a signal
	 *  (WIFSIGNALED). node-pty reports those with `code` 0, so the code alone
	 *  cannot distinguish a clean exit from a kill. `neverStarted` is true only for
	 *  an SSH terminal that ended before its remote shell started. */
	exit: (
		sessionId: string,
		code: number,
		signal?: number,
		settlement?: TurnSettlement,
		neverStarted?: boolean
	) => void;
	spawn: (config: ProcessConfig) => void;
	'command-exit': (sessionId: string, code: number) => void;
	usage: (sessionId: string, stats: UsageStats) => void;
	/** One API call's new spend, mid-turn (see `CallUsage`). claude-code only. */
	'call-usage': (sessionId: string, usage: CallUsage) => void;
	/** One model API call timed off the live stream (see `StreamCallTimer`). */
	'token-speed': (sessionId: string, agentType: string, sample: TokenSpeedSample) => void;
	'session-id': (sessionId: string, agentSessionId: string) => void;
	'agent-error': (sessionId: string, error: AgentError) => void;
	/** `answer`: the chunk is also answer text (Claude streams its reply as thinking). */
	'thinking-chunk': (sessionId: string, text: string, answer?: boolean) => void;
	/** One parsed output line, as the parser built it and before anything
	 *  interprets it. Fires once per line, and only while something is
	 *  subscribed (see `utils/parsedEvent.ts`). */
	'parsed-event': (sessionId: string, event: ParsedEvent) => void;
	'tool-execution': (sessionId: string, tool: ToolExecution) => void;
	'slash-commands': (sessionId: string, commands: unknown[]) => void;
	'query-complete': (sessionId: string, data: QueryCompleteData) => void;
}

export interface ToolExecution {
	toolName: string;
	state: unknown;
	timestamp: number;
	/** Stable correlation id from the agent. When present, renderers
	 *  merge `running` and `completed`/`failed` events into a single
	 *  log entry keyed by this id instead of appending two bubbles. */
	toolCallId?: string;
	/** When this tool ran inside a subagent, the `toolCallId` of the entry to nest
	 *  under: the parent tool call that spawned it (claude-code's Task tool), or
	 *  for a child reported by session lineage alone (Grok ACP) the display entry
	 *  `subagentToolCallId(childSessionId)`, never a provider tool-call id.
	 *  Renderers nest the badge under that parent entry; absent for
	 *  main-transcript tool calls. */
	parentToolUseId?: string;
}

export interface QueryCompleteData {
	sessionId: string;
	agentType: string;
	source: 'user' | 'auto';
	startTime: number;
	duration: number;
	projectPath?: string;
	tabId?: string;
}

// Re-export for backwards compatibility
export type { ParsedEvent, AgentOutputParser } from '../parsers';
export type { AgentError, AgentErrorType, SshRemoteConfig } from '../../shared/types';
