/**
 * Context Grooming Utility
 *
 * Shared utility for context summarization/grooming operations.
 * Used by both the context merge handlers and group chat reset functionality.
 *
 * This module provides a consistent way to spawn a batch-mode agent process
 * with a prompt and collect the response. It handles:
 * - Spawning the agent with proper batch mode args
 * - SSH remote execution when the session is configured for it
 * - Collecting the response until the process exits, which is what ends the turn
 * - Failing the turn, instead of returning part of an answer, when the process
 *   fails or runs past its deadline
 * - Proper cleanup on completion or error
 *
 * A turn that belongs to a hosted agent (`ownerAgentId`) spawns nothing here: it
 * runs on the agent's host (`groomOnHost`), unless it is a stateless helper.
 */

import { generateUUID as uuidv4 } from '../../shared/uuid';
import { GROOMER_SESSION_PREFIX } from '../../shared/groomerSession';
import { logger } from './logger';
import { withEffortSupport } from '../agents/opencode-effort';
import { buildAgentArgs, applyAgentConfigOverrides, inheritedSpawnEnv } from './agent-args';
import { wrapSpawnWithSsh, sshUnresolvedRemoteMessage } from './ssh-spawn-wrapper';
import type { AgentErrorType, SshRemoteConfig } from '../../shared/types';
import { isWindows } from '../../shared/platformDetection';
import { parseEffortRejection } from '../../shared/effortRejection';
import type { AgentDetector } from '../agents';
import {
	resolveClaudeSpawnMode,
	applyClaudeSpawnDecision,
	buildRemoteInteractiveSpawn,
	type ClaudeSpawnDecision,
} from '../agents/resolveClaudeSpawnMode';
import { ensureRemoteMaestroPProbed } from '../agents/probeRemoteMaestroP';
import { planAcpBackgroundTurn } from '../agents/acp-background-turn';
import {
	canStartProvider,
	isNativeOnlyProvider,
} from '../../shared/maestro-lib/providers/native-control';
import { getSshRemoteConfig, type SshRemoteSettingsStore } from './ssh-remote-resolver';
import { getClaudeTokenMode, type ClaudeTokenSourceFields } from '../../shared/claudeTokenMode';
import type { ProcessConfig, ProcessManagerEvents } from '../process-manager/types';
import {
	resolvePromptDelivery,
	selectPromptFileDestination,
	type PromptDelivery,
} from '../../shared/maestro-lib/launch/prompt-delivery';
import { newRemotePromptFileDestination } from '../../shared/maestro-lib/launch/ssh-command-builder';
import { argsResumeSession, resumeIdFromArgs } from '../../shared/maestro-lib/run/pipe-spawn';
import {
	isHostedStatelessHelper,
	type HostedLaunchFeature,
} from '../../shared/maestro-lib/agents/hosted-launch';
import {
	checkHostedAgentLaunch,
	hostedTurnRunner,
	type HostedTurnRunner,
} from './hosted-launch-guard';

const LOG_CONTEXT = '[ContextGroomer]';

/**
 * A grooming run the agent itself reported as failed (an `agent-error` event).
 * Carries the error category the provider's parser already assigned, so a
 * caller can tell an expired login or a rate limit apart from a real fault
 * without re-matching the provider-specific wording of the message.
 */
export class GroomingAgentError extends Error {
	constructor(
		message: string,
		readonly agentErrorType: AgentErrorType | undefined
	) {
		// `name` stays 'Error' on purpose: it is the exception type Sentry groups
		// by, and renaming it would split every existing grooming issue in two.
		super(message);
	}
}

/** The spawn config a grooming turn hands the process manager. */
export interface GroomingSpawnConfig extends Pick<
	ProcessConfig,
	| 'promptArtifact'
	| 'agentSessionId'
	| 'harnessControlMode'
	| 'nativeAcpArgs'
	| 'acpPresetId'
	| 'acpTurnAudience'
	| 'permissionMode'
	| 'onAcpSession'
	| 'modelId'
	| 'effort'
> {
	sessionId: string;
	toolType: string;
	cwd: string;
	command: string;
	args: string[];
	prompt?: string;
	promptArgs?: (prompt: string) => string[];
	noPromptSeparator?: boolean;
	// Send prompt as stream-json via stdin (for agents supporting it, e.g. with images)
	sendPromptViaStdin?: boolean;
	// Send prompt as raw text via stdin (used on Windows to avoid command-line length limits)
	sendPromptViaStdinRaw?: boolean;
	// Script piped to the remote shell's stdin for SSH execution (built by wrapSpawnWithSsh)
	sshStdinScript?: string;
	// Human-readable remote agent invocation (shown in Process Details)
	sshRemoteCommand?: string;
	// Resolved SSH remote identity, for Process Details / logging
	sshRemoteId?: string;
	sshRemoteHost?: string;
	// Custom environment variables (resolved via applyAgentConfigOverrides)
	customEnvVars?: Record<string, string>;
	// Global Shell Configuration vars, the lowest env layer
	shellEnvVars?: Record<string, string>;
}

/** `error` is the process manager's reason for a refused spawn, written for the user. */
interface GroomingSpawnResult {
	pid: number;
	success?: boolean;
	error?: string;
}

/**
 * The final reply inside an `agent-error` raised from a flagged `result` envelope,
 * or undefined for any other error. Read from the envelope, not from the error's
 * `message`: an error pattern that matches a word of the reply replaces the message.
 */
function flaggedReplyOf(error: unknown): string | undefined {
	const envelope = (error as { parsedJson?: unknown } | null | undefined)?.parsedJson as
		| { type?: unknown; result?: unknown }
		| null
		| undefined;
	return envelope?.type === 'result' && typeof envelope.result === 'string'
		? envelope.result
		: undefined;
}

/**
 * Minimal process manager interface required for context grooming.
 * This is compatible with both ProcessManager and GenericProcessManager.
 */
export interface GroomingProcessManager {
	spawn(config: GroomingSpawnConfig): GroomingSpawnResult | null;
	on(event: string, handler: (...args: unknown[]) => void): void;
	off(event: string, handler: (...args: unknown[]) => void): void;
	kill(sessionId: string): void;
}

/**
 * Default timeout for grooming operations (5 minutes)
 */
const DEFAULT_GROOMING_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Track active grooming sessions for debugging/monitoring and cancellation
 */
const activeGroomingSessions = new Map<
	string,
	{
		groomerSessionId: string;
		startTime: number;
		cancel?: () => void;
	}
>();

/**
 * Cancel all active grooming sessions.
 * Called when user cancels a summarization operation.
 */
export function cancelAllGroomingSessions(): void {
	logger.info('Cancelling all grooming sessions', LOG_CONTEXT, {
		count: activeGroomingSessions.size,
	});

	for (const [sessionId, session] of activeGroomingSessions) {
		if (session.cancel) {
			logger.debug('Cancelling grooming session', LOG_CONTEXT, { sessionId });
			session.cancel();
		}
	}
}

/**
 * SSH remote configuration for grooming.
 */
export interface GroomingSshRemoteConfig {
	/** Whether SSH remote execution is enabled */
	enabled: boolean;
	/** The SSH remote ID (from settings) */
	remoteId: string | null;
	/** Optional working directory override on the remote host */
	workingDirOverride?: string;
}

/**
 * Progress update emitted during grooming operations
 */
export interface GroomProgressUpdate {
	/** Number of data chunks received so far */
	chunkCount: number;
	/** Total bytes of response collected so far */
	bytesReceived: number;
	/** Elapsed time in ms since grooming started */
	elapsedMs: number;
}

/**
 * Options for grooming context
 */
export interface GroomContextOptions {
	/** Project root / working directory */
	projectRoot: string;
	/** Agent type to use (e.g., 'claude-code') */
	agentType: string;
	/** The prompt to send to the agent */
	prompt: string;
	/** Optional session ID to resume (for context access) */
	agentSessionId?: string;
	/**
	 * Resume `agentSessionId` as a throwaway fork (see `ephemeralForkArgs`): the
	 * turn reads the conversation but never writes to it. Throws when the agent
	 * cannot fork, rather than resume, and append to, the real session.
	 */
	ephemeralFork?: boolean;
	/** Use read-only mode (default: false) */
	readOnlyMode?: boolean;
	/** Optional model ID override (e.g., when using a utility agent) */
	modelId?: string;
	/** Custom timeout in ms (default: 5 minutes) */
	timeoutMs?: number;
	/** SSH remote config for running grooming on a remote host */
	sessionSshRemoteConfig?: GroomingSshRemoteConfig;
	/**
	 * SSH settings store used to resolve `sessionSshRemoteConfig.remoteId`.
	 * REQUIRED whenever `sessionSshRemoteConfig.enabled` is true - grooming
	 * throws rather than silently running the prompt on the local machine.
	 */
	sshStore?: SshRemoteSettingsStore;
	/** Custom path to the agent binary */
	sessionCustomPath?: string;
	/** Custom arguments for the agent */
	sessionCustomArgs?: string;
	/** Custom environment variables for the agent */
	sessionCustomEnvVars?: Record<string, string>;
	/**
	 * Global Shell Configuration vars (`settingsStore.get('shellEnvVars')`), the
	 * lowest env layer, the same one a chat spawn applies. Left undefined the
	 * turn gets only the agent and session vars.
	 */
	globalShellEnvVars?: Record<string, string>;
	/**
	 * Model the caller wants this one-shot turn to run under, resolved the same
	 * way a chat spawn resolves it (tab override, then agent override). Left
	 * undefined the agent's own default applies, which is what every caller did
	 * before AI command mode needed to honour the tab's current model.
	 */
	sessionCustomModel?: string;
	/** Effort / reasoning level for this turn. Same resolution as the model. */
	sessionCustomEffort?: string;
	/** Codex Cyber access program (Daybreak); unset is Off. */
	sessionCyberAccessProgram?: string;
	/**
	 * Strip the agent's tool access for this turn (claude: `--tools ""`).
	 *
	 * Set it for pure text transforms. Without it, a task-shaped prompt makes the
	 * model run a full agentic session - reading files, grepping - instead of
	 * answering, which blows the timeout and returns nothing.
	 *
	 * Best effort: an agent with `noToolsArgs` gets them. An agent that defines
	 * none is left untouched on a legacy route; on a prompt-file route (Grok) the
	 * turn falls back to the provider's CLI-enforced read-only arguments, and
	 * refuses when those are not enforced. Tools stay available on that fallback
	 * (Grok has no verified all-tools-off flag; `--tools ""` is ignored and a
	 * `--disallowed-tools` list is never invented). A caller that cannot accept
	 * tools at all sets `requireDisabledTools` instead.
	 */
	disableTools?: boolean;
	/**
	 * The turn MUST run with every tool disabled. Refused before any spawn for an
	 * agent with no verified `noToolsArgs`, on every route; never downgraded to
	 * the read-only fallback `disableTools` takes.
	 */
	requireDisabledTools?: boolean;
	/** Agent-level config values (from agent config store) for override resolution */
	agentConfigValues?: Record<string, any>;
	/**
	 * Claude token source of the agent this turn runs for (see
	 * getClaudeTokenSourceFields). Set it whenever the turn belongs to one agent,
	 * so an agent set to TUI runs this turn through maestro-p like its chat
	 * turns. Left undefined the turn runs `claude --print`, which is right for a
	 * caller with no owning agent (Director's Notes, a utility agent).
	 */
	claudeTokenSource?: ClaudeTokenSourceFields;
	/** Optional callback for progress updates during grooming */
	onProgress?: (update: GroomProgressUpdate) => void;
	/**
	 * Decides whether the reply of a turn the provider flagged as FAILED is still a
	 * complete answer. Claude Code can end a finished turn with `is_error: true` and
	 * exit 1 (it refused a tool call along the way), and the whole answer is then in
	 * the `result` string of the failed envelope. A provider failure arrives in the
	 * same envelope with its message as `result`, so only a caller that can check the
	 * answer's format may set this. Left undefined, a flagged turn always rejects.
	 */
	acceptFlaggedReply?: (reply: string) => boolean;
	/**
	 * The Maestro agent record this turn runs for, and the feature asking. Set whenever the turn
	 * belongs to one agent: a hosted agent's turn runs on its host, and only a feature
	 * `HOSTED_STATELESS_HELPERS` names still launches from here (see `checkHostedAgentLaunch`).
	 */
	ownerAgentId?: string;
	launchFeature?: HostedLaunchFeature;
}

/**
 * Result from grooming operation
 */
export interface GroomContextResult {
	/** The response text from the agent */
	response: string;
	/** Duration of the operation in ms */
	durationMs: number;
	/** Reason the operation completed */
	completionReason: string;
}

/**
 * Spawn a batch-mode agent process with a prompt and collect the response.
 *
 * This is the core grooming utility used for context summarization.
 * It handles spawning the agent, collecting output, and cleanup.
 *
 * @param options - Grooming options
 * @param processManager - The process manager instance
 * @param agentDetector - The agent detector instance
 * @returns Promise resolving to the grooming result
 */
export async function groomContext(
	options: GroomContextOptions,
	processManager: GroomingProcessManager,
	agentDetector: AgentDetector
): Promise<GroomContextResult> {
	const { ownerAgentId, launchFeature = 'groom-context' } = options;
	const runOnHost =
		ownerAgentId && !isHostedStatelessHelper(launchFeature)
			? hostedTurnRunner(ownerAgentId)
			: undefined;
	if (ownerAgentId && !runOnHost) checkHostedAgentLaunch(ownerAgentId, launchFeature);
	let groomerSessionId = `${GROOMER_SESSION_PREFIX}${uuidv4()}`;
	const controller = new AbortController();
	activeGroomingSessions.set(groomerSessionId, {
		groomerSessionId,
		startTime: Date.now(),
		cancel: () => controller.abort(new Error('Grooming cancelled by user')),
	});
	try {
		if (runOnHost) return await groomOnHost(options, runOnHost, controller.signal);
		return await groomContextOnce(
			options,
			processManager,
			agentDetector,
			groomerSessionId,
			controller.signal
		);
	} catch (error) {
		// Grok callers provide no automatic-hint provenance or validated distinct
		// fallback. Clearing this value can inherit the same refusal or silently
		// change an explicit selection. The process error listener still records it.
		// A host retries a refused effort itself, so its failure is final here.
		if (runOnHost || options.agentType === 'grok' || controller.signal.aborted) throw error;

		// The provider refused the effort level this turn asked for (see
		// `shared/effortRejection.ts`). Callers pass an effort Maestro picked off
		// a static ladder for a throwaway turn, and a provider can retire a rung
		// without notice - so run it once more at the agent's own effort rather
		// than lose the summary. Only when an effort was actually sent, so a
		// refusal of the agent's own configured value cannot loop.
		const rejection =
			options.sessionCustomEffort !== undefined && options.sessionCustomEffort !== ''
				? parseEffortRejection(error instanceof Error ? error.message : String(error))
				: null;
		if (!rejection) throw error;

		logger.warn(
			'Grooming effort rejected by the provider; retrying at the agent default',
			LOG_CONTEXT,
			{ agentType: options.agentType, effort: options.sessionCustomEffort, ...rejection }
		);
		activeGroomingSessions.delete(groomerSessionId);
		groomerSessionId = `${GROOMER_SESSION_PREFIX}${uuidv4()}`;
		activeGroomingSessions.set(groomerSessionId, {
			groomerSessionId,
			startTime: Date.now(),
			cancel: () => controller.abort(new Error('Grooming cancelled by user')),
		});
		return await groomContextOnce(
			{ ...options, sessionCustomEffort: undefined },
			processManager,
			agentDetector,
			groomerSessionId,
			controller.signal
		);
	} finally {
		activeGroomingSessions.delete(groomerSessionId);
	}
}

/**
 * Run a hosted agent's grooming turn on the agent's host, with the agent's own provider, account and
 * binary there. The caller's `agentType`, SSH config, path, arguments and environment describe a
 * launch from this machine and are not sent.
 *
 * Always read-only: a groomed turn only answers. What the host cannot be told is refused, never
 * dropped.
 */
async function groomOnHost(
	options: GroomContextOptions,
	runOnHost: HostedTurnRunner,
	signal: AbortSignal
): Promise<GroomContextResult> {
	if (options.disableTools || options.requireDisabledTools || options.ephemeralFork) {
		throw new Error(
			'This turn must run without tools or as a fork, which a Federation host cannot do. Nothing was run.'
		);
	}
	const startTime = Date.now();
	const model = options.sessionCustomModel || options.modelId;
	logger.info('Grooming on the host of a hosted agent', LOG_CONTEXT, {
		ownerAgentId: options.ownerAgentId,
		promptLength: options.prompt.length,
	});
	const turn = await runOnHost({
		prompt: options.prompt,
		permissionMode: 'readonly',
		timeoutMs: options.timeoutMs ?? DEFAULT_GROOMING_TIMEOUT_MS,
		signal,
		...(options.agentSessionId ? { resumeSessionId: options.agentSessionId } : {}),
		...(model ? { model } : {}),
		...(options.sessionCustomEffort ? { effort: options.sessionCustomEffort } : {}),
	});
	signal.throwIfAborted();
	if (turn.status === 'stopped') throw new Error('Grooming cancelled by user');
	if (turn.status !== 'completed') throw new Error(turn.error);
	return {
		response: turn.answer,
		durationMs: Date.now() - startTime,
		completionReason: 'completed on the host',
	};
}

async function groomContextOnce(
	options: GroomContextOptions,
	processManager: GroomingProcessManager,
	agentDetector: AgentDetector,
	groomerSessionId: string,
	signal: AbortSignal
): Promise<GroomContextResult> {
	// Hold the selected account and host across detector/probe/SSH awaits.
	const remotes = options.sessionSshRemoteConfig?.enabled
		? options.sshStore?.getSshRemotes().map((remote) => ({
				...remote,
				remoteEnv: remote.remoteEnv ? { ...remote.remoteEnv } : undefined,
				sshOptions: remote.sshOptions ? { ...remote.sshOptions } : undefined,
			}))
		: undefined;
	options = {
		...options,
		sessionSshRemoteConfig: options.sessionSshRemoteConfig
			? { ...options.sessionSshRemoteConfig }
			: undefined,
		sessionCustomEnvVars: options.sessionCustomEnvVars
			? { ...options.sessionCustomEnvVars }
			: undefined,
		agentConfigValues: options.agentConfigValues
			? {
					...options.agentConfigValues,
					customEnvVars: options.agentConfigValues.customEnvVars
						? { ...options.agentConfigValues.customEnvVars }
						: undefined,
				}
			: undefined,
		sshStore: remotes ? { getSshRemotes: () => remotes } : options.sshStore,
	};
	const {
		projectRoot,
		agentType,
		prompt,
		agentSessionId,
		ephemeralFork = false,
		readOnlyMode: requestedReadOnly = false,
		modelId,
		timeoutMs = DEFAULT_GROOMING_TIMEOUT_MS,
		sessionSshRemoteConfig,
		sshStore,
		sessionCustomPath,
		sessionCustomArgs,
		sessionCustomEnvVars,
		globalShellEnvVars,
		sessionCustomModel,
		sessionCustomEffort,
		sessionCyberAccessProgram,
		disableTools = false,
		requireDisabledTools = false,
		agentConfigValues,
		claudeTokenSource,
		onProgress,
		acceptFlaggedReply,
	} = options;

	const startTime = Date.now();

	logger.info('Starting context grooming', LOG_CONTEXT, {
		groomerSessionId,
		projectRoot,
		agentType,
		promptLength: prompt.length,
		hasSessionId: !!agentSessionId,
		hasSshConfig: !!sessionSshRemoteConfig?.enabled,
		sshRemoteId: sessionSshRemoteConfig?.remoteId,
	});

	// Get agent configuration
	// Local detection says nothing about an SSH remote: an agent installed only
	// on the remote host reads as unavailable here but runs fine there.
	const agent = await agentDetector.getAgent(agentType);
	signal.throwIfAborted();
	if (!agent || (!canStartProvider(agent) && !sessionSshRemoteConfig?.enabled)) {
		throw new Error(`Agent ${agentType} is not available`);
	}
	const canDisableTools = !!agent.noToolsArgs?.length;
	if (requireDisabledTools && !canDisableTools) {
		throw new Error(
			`${agent.name} cannot run this turn with tools disabled: it has no verified all-tools-off flag. Nothing was run.`
		);
	}
	// Best-effort `disableTools` on a prompt-file route with no all-off flag
	// falls back to enforced read-only (checked just below) instead of
	// refusing; a legacy route is left as it always was.
	const readOnlyFallback =
		disableTools && !requireDisabledTools && !canDisableTools && !!agent.promptFile;
	const readOnlyMode = requestedReadOnly || readOnlyFallback;
	if (readOnlyFallback && !requestedReadOnly) {
		logger.info('Tools cannot be disabled; grooming falls back to read-only', LOG_CONTEXT, {
			groomerSessionId,
			agentType,
		});
	}
	if (
		agent.promptFile &&
		readOnlyMode &&
		(!agent.readOnlyArgs?.length || agent.readOnlyCliEnforced === false)
	) {
		throw new Error('Prompt-file grooming cannot enforce read-only mode.');
	}

	// Keep provider cwd flags and the SSH shell on the same captured directory.
	// Remote paths belong to the remote host; preserve them without local resolution.
	const effectiveCwd = sessionSshRemoteConfig?.enabled
		? sessionSshRemoteConfig.workingDirOverride || projectRoot
		: projectRoot;

	if (ephemeralFork && agentSessionId && !agent.ephemeralForkArgs?.length) {
		throw new Error(`${agentType} cannot fork a session, so it cannot answer a side question`);
	}
	if (ephemeralFork && !agentSessionId && !agent.noPersistenceArgs?.length) {
		throw new Error(
			`${agentType} cannot run a turn without saving a session, so it cannot answer a side question`
		);
	}

	const nativeOnly = isNativeOnlyProvider(agentType);
	if (nativeOnly && agentSessionId) {
		throw new Error(
			`${agent.name} runs a background turn in a session of its own, so it cannot read an earlier conversation. Nothing was run.`
		);
	}

	// Build args using the unified buildAgentArgs utility
	const baseArgs = buildAgentArgs(agent, {
		baseArgs: agent.args || [],
		prompt: prompt,
		cwd: effectiveCwd,
		readOnlyMode,
		modelId,
		yoloMode: false,
		permissionMode: readOnlyMode ? 'readonly' : 'standard',
		forceBatchMode: !!agent.promptFile,
		agentSessionId,
		ephemeralFork,
	});

	// Prefer the absolute path the detector resolved over the static `command`
	// field from the agent definition. `agent.command` is a bare name like
	// `claude`, which is not spawnable on Windows: the npm install leaves a
	// `claude.cmd` shim in %APPDATA%\npm and there is no bare `claude` on PATH,
	// so spawn() fails with ENOENT. Every other spawn site already resolves
	// `agent.path || agent.command`; the fallback keeps working on platforms
	// where the bare command is already on PATH and `path` is unset.
	//
	// `agent.path` is local. Remote execution uses the explicit session custom
	// path or the agent's binaryName through wrapSpawnWithSsh below.
	const resolvedCommand = sessionCustomPath || agent.path || agent.command;

	// Apply agent config overrides (model, custom args, custom env vars)
	// This merges agent-level config with session-level overrides
	const configResolution = applyAgentConfigOverrides(
		agent,
		baseArgs,
		await withEffortSupport(
			agentType,
			{ command: resolvedCommand, remote: !!sessionSshRemoteConfig?.enabled },
			{
				agentConfigValues: agentConfigValues ?? {},
				sessionCustomArgs,
				sessionCustomEnvVars,
				sessionCustomModel,
				sessionCustomEffort,
				sessionCyberAccessProgram,
				readOnlyMode,
				inheritedEnv: inheritedSpawnEnv({
					remote: !!sessionSshRemoteConfig?.enabled,
					globalShellEnvVars,
				}),
			}
		)
	);
	const resolvedArgs =
		(disableTools || requireDisabledTools) && agent.noToolsArgs?.length
			? [...configResolution.args, ...agent.noToolsArgs]
			: configResolution.args;
	const resolvedEnvVars = configResolution.effectiveCustomEnvVars;

	// Apply SSH wrapping when the session runs on a remote host. ProcessManager
	// does NO SSH wrapping of its own - every spawn surface has to do this itself
	// (see spawnGroupChatAgent / cue-spawn-builder / the CLI agent-spawner), and
	// grooming used to just hand `sessionSshRemoteConfig` to spawn(), where it was
	// silently ignored. The prompt (and the transcript context it carries) then ran
	// on the local machine even though the user explicitly opted into SSH.
	let spawnCommand = resolvedCommand;
	let spawnArgs = resolvedArgs;
	let spawnCwd = effectiveCwd;
	let spawnPrompt: string | undefined = prompt;
	let spawnEnvVars = resolvedEnvVars;
	let sshStdinScript: string | undefined;
	let sshRemoteCommand: string | undefined;
	let sshRemoteUsed: SshRemoteConfig | null = null;
	let fileDelivery: Extract<PromptDelivery, { via: 'file' }> | undefined;
	let spawnAgentSessionId = agentSessionId;
	if (agent.promptFile) {
		const argumentSessionId = resumeIdFromArgs(resolvedArgs);
		if (
			(agentSessionId !== undefined && agentSessionId !== argumentSessionId) ||
			(argsResumeSession(resolvedArgs) && !argumentSessionId)
		) {
			throw new Error('Prompt-file resume identity does not match its launch arguments.');
		}
		spawnAgentSessionId = argumentSessionId;
		const remote = sessionSshRemoteConfig?.enabled
			? sshStore &&
				getSshRemoteConfig(sshStore, { sessionSshConfig: sessionSshRemoteConfig }).config
			: undefined;
		if (sessionSshRemoteConfig?.enabled && !remote) {
			throw new Error(sshUnresolvedRemoteMessage(sessionSshRemoteConfig));
		}
		let delivery: PromptDelivery;
		try {
			delivery = resolvePromptDelivery({
				agent,
				prompt,
				args: resolvedArgs,
				isWindowsHost: isWindows(),
				sshRemote: !!remote,
				sshRemoteId: remote?.id,
				promptFileDestination: remote
					? newRemotePromptFileDestination(remote.id, agent.promptFile.format)
					: selectPromptFileDestination(agent, undefined),
			});
		} catch {
			throw new Error('Prompt-file grooming preparation unavailable.');
		}
		if (delivery.via === 'refused') throw new Error(delivery.error);
		if (delivery.via !== 'file') throw new Error('Prompt-file grooming preparation unavailable.');
		fileDelivery = delivery;
		spawnArgs = [...resolvedArgs, ...delivery.args];
		spawnPrompt = undefined;
	}
	const deliveryArgs = spawnArgs;
	let acpTurn: ProcessConfig | undefined;
	if (nativeOnly) {
		const planned = await planAcpBackgroundTurn({
			sessionId: groomerSessionId,
			cwd: effectiveCwd,
			prompt,
			ownerAgentId: options.ownerAgentId,
			command: sessionCustomPath,
			args: resolvedArgs,
			customEnvVars: resolvedEnvVars,
			modelId: configResolution.modelId ?? modelId,
			effort: configResolution.effort,
			permissionMode: readOnlyMode ? 'readonly' : 'standard',
			audience: 'maestro',
			sshRemoteConfig: sessionSshRemoteConfig,
		});
		if (!planned.ok) throw new Error(planned.error);
		acpTurn = planned.config;
	}

	// Claude token source: an agent set to TUI runs this turn through maestro-p,
	// the same as its chat turns. Same resolve-then-apply sequence as
	// spawnGroupChatAgent; a non-Claude agent always resolves to API.
	let claudeDecision: ClaudeSpawnDecision | null = null;
	if (claudeTokenSource && agent.id === 'claude-code') {
		const sshEnabled = !!sessionSshRemoteConfig?.enabled;
		let sshMaestroPAvailable: boolean | undefined;
		if (sshEnabled && sshStore) {
			const sshRemote = getSshRemoteConfig(sshStore, {
				sessionSshConfig: sessionSshRemoteConfig,
			}).config;
			if (sshRemote) sshMaestroPAvailable = await ensureRemoteMaestroPProbed(sshRemote);
			signal.throwIfAborted();
		}
		claudeDecision = resolveClaudeSpawnMode({
			agent,
			tokenMode: getClaudeTokenMode(claudeTokenSource, { sshEnabled, sshMaestroPAvailable }),
			sshEnabled,
			sshRemoteId: sessionSshRemoteConfig?.remoteId ?? undefined,
			command: resolvedCommand,
			sessionCustomPath,
			sessionCustomEnvVars: resolvedEnvVars,
			maestroPPath: claudeTokenSource.maestroPPath,
			now: new Date(),
		});
		if (!sshEnabled && claudeDecision.mode === 'interactive' && claudeDecision.maestroPBinPath) {
			const applied = applyClaudeSpawnDecision({
				decision: claudeDecision,
				interactiveModeArgs: agent.interactiveModeArgs,
				command: resolvedCommand,
				args: deliveryArgs,
				customEnvVars: resolvedEnvVars,
				maxWaitSeconds: Math.ceil(timeoutMs / 1000),
			});
			spawnCommand = applied.command;
			spawnArgs = applied.args;
			spawnEnvVars = applied.customEnvVars;
		}
		logger.info('Grooming token source resolved', LOG_CONTEXT, {
			groomerSessionId,
			mode: claudeDecision.mode,
		});
	}

	if (sessionSshRemoteConfig?.enabled) {
		if (!sshStore) {
			throw new Error(
				'SSH remote execution is enabled for this session but no SSH settings store was ' +
					'provided to groomContext(). Refusing to run the prompt locally.'
			);
		}

		// Remote TUI: maestro-p on the remote host drives the remote claude.
		// Null for the API path, which leaves the plain claude spawn untouched.
		const remoteInteractive = claudeDecision
			? buildRemoteInteractiveSpawn({
					decision: claudeDecision,
					interactiveModeArgs: agent.interactiveModeArgs,
					remoteClaudeBin: claudeDecision.claudeRealBinPath,
					maxWaitSeconds: Math.ceil(timeoutMs / 1000),
				})
			: null;

		const wrapped = await wrapSpawnWithSsh(
			{
				command: resolvedCommand,
				args: remoteInteractive
					? [...remoteInteractive.prependArgs, ...deliveryArgs]
					: deliveryArgs,
				cwd: effectiveCwd,
				prompt: spawnPrompt,
				...(fileDelivery ? { promptArtifact: fileDelivery.artifact } : {}),
				// The remote shell has no global layer of its own, so it rides in
				// underneath the agent and session vars (as wrap-spawn-for-ssh does).
				customEnvVars: {
					...(globalShellEnvVars ?? {}),
					...(resolvedEnvVars ?? {}),
					...(remoteInteractive?.env ?? {}),
				},
				promptArgs: agent.promptArgs,
				noPromptSeparator: agent.noPromptSeparator,
				// Never send a locally-detected absolute path to the remote host -
				// it does not exist there. A session custom path IS honored (for an
				// SSH session the user configures it as the remote path), matching
				// what the `process:spawn` handler does; otherwise resolve the agent
				// by binary name against the remote PATH.
				agentBinaryName: remoteInteractive
					? remoteInteractive.command
					: sessionCustomPath || agent.binaryName,
			},
			sessionSshRemoteConfig,
			sshStore
		).catch((error: unknown) => {
			if (fileDelivery) throw new Error('Remote prompt preparation unavailable.');
			throw error;
		});
		signal.throwIfAborted();

		// wrapSpawnWithSsh falls back to the unmodified local config when the
		// remote can't be resolved. Fail loudly instead - the user opted into SSH,
		// so a local run is the wrong answer, not a graceful degradation.
		if (!wrapped.sshRemoteUsed) {
			throw new Error(sshUnresolvedRemoteMessage(sessionSshRemoteConfig));
		}
		if (
			fileDelivery &&
			(fileDelivery.artifact.owner !== 'remote' ||
				wrapped.sshRemoteUsed.id !== fileDelivery.artifact.sshRemoteId ||
				wrapped.promptArtifactPath !== fileDelivery.artifact.path ||
				!wrapped.sshStdinScript)
		) {
			throw new Error('Prompt-file delivery does not match its host plan.');
		}

		spawnCommand = wrapped.command;
		spawnArgs = wrapped.args;
		spawnCwd = wrapped.cwd;
		// The prompt now lives inside the SSH command line or the stdin script.
		spawnPrompt = wrapped.prompt;
		spawnEnvVars = wrapped.customEnvVars;
		sshStdinScript = wrapped.sshStdinScript;
		sshRemoteCommand = wrapped.sshRemoteCommand;
		sshRemoteUsed = wrapped.sshRemoteUsed;

		logger.info('Grooming will run on SSH remote', LOG_CONTEXT, {
			groomerSessionId,
			remoteId: sshRemoteUsed.id,
			remoteName: sshRemoteUsed.name,
			viaStdinScript: !!sshStdinScript,
		});
	}
	signal.throwIfAborted();

	// Create a promise that collects the response
	return new Promise<GroomContextResult>((resolve, reject) => {
		let responseBuffer = '';
		let overallTimeout: NodeJS.Timeout | null = null;
		let resolved = false;
		let chunkCount = 0;
		let cancelled = false;

		const cleanup = () => {
			signal.removeEventListener('abort', cancelOperation);
			if (overallTimeout) clearTimeout(overallTimeout);
			processManager.off('data', onData);
			processManager.off('exit', onExit);
			processManager.off('agent-error', onError);
			activeGroomingSessions.delete(groomerSessionId);
		};

		const cancelOperation = () => {
			if (resolved) return;
			cancelled = true;
			resolved = true;

			logger.info('Grooming cancelled by user', LOG_CONTEXT, { groomerSessionId });

			// Kill the process
			try {
				processManager.kill(groomerSessionId);
			} catch {
				// Process may have already exited
			}

			cleanup();
			reject(new Error('Grooming cancelled by user'));
		};

		// Keep the controller-backed callback registered by groomContext: Stop
		// must abort pending admission as well as stop an already-started reader.
		const activeSession = activeGroomingSessions.get(groomerSessionId);
		if (activeSession) activeSession.startTime = startTime;

		const finishWithResponse = (reason: string, response = responseBuffer) => {
			if (resolved || cancelled) return;
			resolved = true;
			cleanup();

			const durationMs = Date.now() - startTime;

			logger.info('Grooming response collected', LOG_CONTEXT, {
				groomerSessionId,
				responseLength: response.length,
				chunkCount,
				reason,
				durationMs,
			});

			resolve({
				response,
				durationMs,
				completionReason: reason,
			});
		};

		const failWith = (error: Error) => {
			if (resolved || cancelled) return;
			resolved = true;
			cleanup();
			reject(error);
		};

		const onData = (...args: unknown[]) => {
			const [eventSessionId, data] = args as [string, string];
			if (eventSessionId !== groomerSessionId) return;

			chunkCount++;
			responseBuffer += data;

			if (chunkCount % 10 === 0 || chunkCount === 1) {
				logger.debug('Grooming data chunk received', LOG_CONTEXT, {
					groomerSessionId,
					chunkCount,
					totalLength: responseBuffer.length,
				});
			}

			// Emit progress update if callback provided
			if (onProgress) {
				onProgress({
					chunkCount,
					bytesReceived: responseBuffer.length,
					elapsedMs: Date.now() - startTime,
				});
			}
		};

		const onExit = (...args: unknown[]) => {
			const [eventSessionId, exitCode, exitSignal, settlement] = args as Parameters<
				ProcessManagerEvents['exit']
			>;
			if (eventSessionId !== groomerSessionId) return;

			logger.info('Grooming process exited', LOG_CONTEXT, {
				groomerSessionId,
				exitCode,
				exitSignal,
				outcome: settlement?.outcome,
				responseLength: responseBuffer.length,
			});

			// The text of a turn that was stopped or failed is only part of an answer. Most
			// failures arrive as an `agent-error` first; a stopped turn never does, and neither
			// does a failed exit of a provider without an output parser.
			if (settlement?.outcome === 'interrupted') {
				failWith(new Error('Grooming cancelled by user'));
				return;
			}
			if (exitCode !== 0 || exitSignal || settlement?.outcome === 'crashed') {
				failWith(
					new GroomingAgentError(
						`Grooming error: the agent ${exitSignal ? 'was terminated' : `exited with code ${exitCode}`} before it finished`,
						'agent_crashed'
					)
				);
				return;
			}

			finishWithResponse(`process exited with code ${exitCode}`);
		};

		const onError = (...args: unknown[]) => {
			const [eventSessionId, error] = args as [string, unknown];
			if (eventSessionId !== groomerSessionId) return;

			// The reply stands alone: anything buffered is narration from before it.
			const flaggedReply = acceptFlaggedReply ? flaggedReplyOf(error) : undefined;
			if (flaggedReply !== undefined && acceptFlaggedReply?.(flaggedReply)) {
				finishWithResponse('complete reply in a turn flagged as an error', flaggedReply);
				return;
			}

			cleanup();
			if (!resolved) {
				resolved = true;
				// `agent-error` emits an AgentError plain object (sessionId, type,
				// message, ...), not a real Error - `String(error)` would yield
				// "[object Object]". Pull `.message` out when present.
				const errorMsg =
					error instanceof Error
						? error.message
						: typeof error === 'object' && error !== null && 'message' in error
							? String((error as { message: unknown }).message)
							: String(error);
				const errorType =
					typeof error === 'object' && error !== null && 'type' in error
						? ((error as { type: unknown }).type as AgentErrorType)
						: undefined;
				logger.error('Grooming error', LOG_CONTEXT, { groomerSessionId, error: errorMsg });
				reject(new GroomingAgentError(`Grooming error: ${errorMsg}`, errorType));
			}
		};

		// Listen for events BEFORE spawning
		processManager.on('data', onData);
		processManager.on('exit', onExit);
		processManager.on('agent-error', onError);
		signal.addEventListener('abort', cancelOperation, { once: true });
		if (signal.aborted) {
			cancelOperation();
			return;
		}

		// On Windows, grooming prompts often exceed cmd.exe's ~8KB command-line
		// limit (ENAMETOOLONG on spawn). Route the prompt via stdin instead.
		// SSH spawns already carry the prompt in the wrapped command (or in
		// `sshStdinScript`, which owns the child's stdin), so skip it there.
		const useStdinForPrompt = !fileDelivery && isWindows() && !sshRemoteUsed;

		// Spawn the process in batch mode
		let spawnResult: GroomingSpawnResult | null;
		try {
			spawnResult = processManager.spawn(
				acpTurn ?? {
					sessionId: groomerSessionId,
					toolType: agentType,
					cwd: spawnCwd,
					command: spawnCommand,
					args: spawnArgs,
					prompt: spawnPrompt, // Triggers batch mode (no PTY); undefined for SSH
					...(fileDelivery ? { promptArtifact: fileDelivery.artifact } : {}),
					...(spawnAgentSessionId ? { agentSessionId: spawnAgentSessionId } : {}),
					// For agents using flag-based prompt (e.g., OpenCode -p). Harmless for
					// SSH: the wrapper already applied them and `spawnPrompt` is undefined.
					promptArgs: agent.promptArgs,
					noPromptSeparator: agent.noPromptSeparator,
					sendPromptViaStdinRaw: useStdinForPrompt,
					// SSH remote execution (undefined for local spawns)
					sshStdinScript,
					sshRemoteCommand,
					sshRemoteId: sshRemoteUsed?.id,
					sshRemoteHost: sshRemoteUsed?.host,
					// Pass resolved env vars (merged from agent defaults + agent config + session overrides)
					customEnvVars: spawnEnvVars,
					// Global Shell Configuration vars. Local only: an SSH spawn already
					// carries them in the wrapped remote env above.
					shellEnvVars: sshRemoteUsed ? undefined : globalShellEnvVars,
				}
			);
		} catch (error) {
			cleanup();
			resolved = true;
			// A prompt-file spawn that throws may have left its artifact half-made;
			// report it as unavailable rather than leaking the spawner's wording.
			reject(fileDelivery ? new Error('Prompt-file grooming spawn unavailable.') : error);
			return;
		}

		// A failure the spawner already reported as an `agent-error` for this
		// session settled the promise through `onError`; nothing to add.
		if (resolved) return;
		if (!spawnResult || spawnResult.pid <= 0 || spawnResult.success === false) {
			cleanup();
			resolved = true;
			reject(
				new Error(
					`Failed to spawn grooming process for ${agentType}` +
						(spawnResult?.error ? `: ${spawnResult.error}` : '')
				)
			);
			return;
		}

		logger.debug('Spawned grooming batch process', LOG_CONTEXT, {
			groomerSessionId,
			pid: spawnResult.pid,
		});

		overallTimeout = setTimeout(() => {
			if (resolved) return;
			logger.warn('Grooming timeout', LOG_CONTEXT, {
				groomerSessionId,
				responseLength: responseBuffer.length,
			});

			failWith(
				new Error(
					responseBuffer
						? 'Grooming timed out before the answer was complete'
						: 'Grooming timed out with no response'
				)
			);
			// Nobody is waiting for this process anymore. Left running it keeps its
			// provider session open until it finishes on its own, which a caller with a
			// short deadline (tab routing) would stack up.
			try {
				processManager.kill(groomerSessionId);
			} catch {
				// Process may have already exited
			}
		}, timeoutMs);
	});
}

/**
 * Get the number of active grooming sessions (for debugging/monitoring)
 */
export function getActiveGroomingSessionCount(): number {
	return activeGroomingSessions.size;
}
