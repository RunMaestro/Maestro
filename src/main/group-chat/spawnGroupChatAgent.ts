/**
 * @file spawnGroupChatAgent.ts
 * @description Centralized spawn helper for Group Chat agent processes.
 *
 * Every spawn site in the Group Chat router (moderator, participant, synthesis,
 * recovery) follows the same pattern: maybe SSH-wrap the command, apply
 * Windows-specific shell/stdin config, then call `processManager.spawn`. The first two
 * steps are `prepareGroupChatSpawn` in the library (the headless runtime runs the same
 * ones); this helper supplies the desktop's collaborators and hands the result to the
 * `ProcessManager`.
 */

import { IProcessManager } from './group-chat-moderator';
import type { SshRemoteSettingsStore } from '../utils/ssh-remote-resolver';
import { ensureRemoteMaestroPProbed } from '../agents/probeRemoteMaestroP';
import { getWindowsSpawnConfig } from './group-chat-config';
import { beginGroupChatTurn } from './group-chat-turn-metrics';
import type { AgentConfig } from '../agents/definitions';
import type { AgentSshRemoteConfig } from '../../shared/types';
import { resolveClaudeSpawnMode } from '../agents/resolveClaudeSpawnMode';
import type { ClaudeTokenMode } from '../../shared/claudeTokenMode';
import type { AgentLaunchInput } from '../../shared/maestro-lib/launch/launch-plan';
import {
	argsResumeSession,
	resumeIdFromArgs,
	withoutResumeArgs,
} from '../../shared/maestro-lib/run/pipe-spawn';
import { prepareGroupChatSpawn } from '../../shared/maestro-lib/groupchat/spawn';
import { applySystemPromptDelivery } from '../utils/system-prompt-delivery';
import { remoteSteeringSocketFor, steeringSocketPathFor } from '../process-manager/steering-client';
import { resolveSshLaunchTarget } from '../../shared/maestro-lib/launch/ssh-remote-resolver';
import { applyAgentGatewayToSpawn } from '../local-models/proxy/service';
import { applyAgentRunOnToSpawn, logRunOnLaunch, storedAgentRunOn } from '../local-models/run-on';
import { createDesktopSideStep } from '../local-models/refusal-side-step';
import { runOnHarnessMode, type RunOnTarget } from '../../shared/local-models/run-on';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { withoutProviderFallback } from '../../shared/refusalSideStep';
import { replaceModelArg } from '../../shared/maestro-lib/launch/agent-args';
import type { SideStepAttempt } from '../../shared/maestro-lib/refusal/unattended';
import type { RefusalSideStepRequest } from '../process-manager/refusal-hold';
import { getRemoteMaestroPCanSteer } from '../agents/remoteMaestroPCache';
import { parseCodexAppServerInvocation, wantsCodexAppServer } from '../codex-app-server/invocation';
import { buildCodexAppServerSshLaunch } from '../codex-app-server/ssh-launch';

/** The remote's display name for a refusal message; its id when it cannot be resolved. */
function sshRemoteName(
	store: SshRemoteSettingsStore | null | undefined,
	config: AgentSshRemoteConfig
): string {
	const target = resolveSshLaunchTarget(store ?? undefined, config);
	return target.kind === 'remote' ? target.remote.name : (config.remoteId ?? 'unknown');
}
import type { ProcessConfig } from '../process-manager/types';
import type { GroupChatSpawn } from '../../shared/maestro-lib/groupchat/types';
import { checkHostedAgentLaunch } from '../utils/hosted-launch-guard';

export interface SpawnGroupChatAgentConfig extends Pick<
	AgentLaunchInput,
	'remoteCommand' | 'promptBlocks' | 'embeddedImageSupport' | 'hasImages' | 'promptFileDestination'
> {
	/** Host capability: final synchronous fence after all asynchronous preparation. */
	beforeSpawn?: () => void;
	/** Stable session id for the process manager */
	sessionId: string;
	/** Agent id (e.g. 'claude-code', 'codex') - used as `toolType` */
	agentId: string;
	/** Resolved agent definition */
	agent: AgentConfig;
	/** Base command - defaults to agent.path ?? agent.command */
	command?: string;
	/** Fully-formed args (after buildAgentArgs + any extras) */
	args: string[];
	/** Working directory */
	cwd: string;
	/** Prompt to send (via CLI arg or stdin) */
	prompt?: string;
	/** Resolved custom env vars to inject */
	customEnvVars?: Record<string, string>;
	/** See `GroupChatSpawn.projectKnowledge`. */
	projectKnowledge?: GroupChatSpawn['projectKnowledge'];
	/**
	 * The Left Bar agent this process runs AS, when there is one (a participant,
	 * a cross-agent consult target). Its model source, or failing that its Local
	 * Models gateway, is applied to the spawn, so the turn runs on the same model
	 * by the same route as that agent's own tab. Omit for a process that is
	 * nobody's agent (the moderator, synthesis): both are per-agent settings and
	 * there is none to read.
	 */
	maestroAgentId?: string;
	/** Agent config values (used for context window resolution) */
	agentConfigValues?: Record<string, any>;
	/** SSH remote config (from chat moderator or matching session); null/undefined = local */
	sshRemoteConfig?: AgentSshRemoteConfig | null;
	/** SSH settings store (required when sshRemoteConfig is active) */
	sshStore?: SshRemoteSettingsStore | null;
	/**
	 * Claude token source for this agent (Claude Code only). Drives the
	 * maestro-p TUI vs `claude --print` choice. Ignored for non-Claude agents
	 * and SSH spawns (the TUI wrapper needs the local claude binary).
	 */
	tokenMode?: ClaudeTokenMode;
	/** Optional per-agent maestro-p script override. */
	maestroPPath?: string;
	/** Process manager to invoke */
	processManager: IProcessManager;
	/** Whether the spawned process is read-only (moderator / synthesis = true) */
	readOnlyMode?: boolean;
	/** Optional label for debug logs (e.g. 'moderator', 'participant: Alice') */
	debugLabel?: string;
	/**
	 * Overall idle budget for a maestro-p (interactive/dynamic) run, in seconds,
	 * forwarded as `--max-wait`. Group Chat is a background/orchestrated caller, so
	 * it MUST pass this to match the router's own supervising timeout - otherwise
	 * maestro-p falls back to its 300s idle default and silently kills a
	 * still-working moderator/participant whose JSONL output stalls past 300s
	 * (long tool runs or extended thinking), even though the router would wait the
	 * full 10 minutes. Same contract Cue follows. Ignored on the API path.
	 */
	maxWaitSeconds?: number;
	/**
	 * Maestro system prompt for this agent. Delivered by
	 * `applySystemPromptDelivery`, exactly like a tab spawn: the native flag
	 * (temp file on Windows local) when the agent supports it, otherwise embedded
	 * into `prompt`, and not re-embedded when `isResume`.
	 */
	appendSystemPrompt?: string;
	/** True when `args` resume an existing provider session. */
	isResume?: boolean;
	/** Provider session identity before SSH wrapping hides the original resume arguments. */
	agentSessionId?: ProcessConfig['agentSessionId'];
	/** The agent record this process runs as, and why: see `GroupChatSpawn.ownerAgentId`. */
	ownerAgentId?: GroupChatSpawn['ownerAgentId'];
	launchFeature?: GroupChatSpawn['launchFeature'];
	/** A round turn's request for a steerable transport: see `GroupChatSpawn.nativeTurn`. */
	nativeTurn?: GroupChatSpawn['nativeTurn'];
}

export interface SpawnGroupChatAgentResult {
	pid: number;
	success: boolean;
}

/** Launch settings of one attempt of a refused turn (`refusal-hold.ts`). */
interface GroupChatAttempt {
	/** Where the turn runs in place of the agent's stored model source. */
	runOn?: RunOnTarget;
	hold?: RefusalSideStepRequest;
}

/**
 * Spawn a Group Chat or consult turn, and ask it again on the Refusal model when its
 * model refuses it and the user turned that on. Only a model of the turn's own
 * provider can take it: the caller reads the output as that provider's.
 */
export async function spawnGroupChatAgent(
	config: SpawnGroupChatAgentConfig
): Promise<SpawnGroupChatAgentResult> {
	const { sessionId, agentId, agent, prompt, maestroAgentId } = config;
	const resumed = config.agentSessionId ?? resumeIdFromArgs(config.args);
	const sideStep =
		prompt === undefined
			? null
			: createDesktopSideStep({
					turn: {
						provider: agentId,
						model: modelFromArgs(agent, config.args),
						runOn: maestroAgentId ? storedAgentRunOn(maestroAgentId) : undefined,
					},
					agentId: maestroAgentId ?? agentId,
					prompt,
					resumeSessionId: resumed,
					where: { surface: 'group-chat', sessionId, turn: config.debugLabel },
					cannotRun: (target) =>
						target.provider === agentId
							? null
							: `A group chat or consult turn stays on ${getAgentDisplayName(agentId)}.`,
				});
	if (!sideStep) return spawnGroupChatTurn(config);
	return spawnGroupChatTurn(configForAttempt(config, sideStep.first), {
		hold: {
			provider: agentId,
			sideStep,
			respawn: (attempt) =>
				spawnGroupChatTurn(
					// The caller's fence admitted the turn, and this is the same turn.
					{ ...configForAttempt(config, attempt), beforeSpawn: undefined },
					{ runOn: attempt.target?.runOn }
				),
		},
	});
}

/** `config` on an attempt's session and model. Its model source is applied by the spawn. */
function configForAttempt(
	config: SpawnGroupChatAgentConfig,
	{ kind, prompt, resumeSessionId, target, disableProviderFallback }: SideStepAttempt
): SpawnGroupChatAgentConfig {
	const customEnvVars = disableProviderFallback
		? withoutProviderFallback(config.customEnvVars)
		: config.customEnvVars;
	if (kind === 'own') return { ...config, customEnvVars };

	const { agent } = config;
	const args = withoutResumeArgs(config.args);
	const model = target?.runOn.type === 'provider' ? target.model : undefined;
	return {
		...config,
		customEnvVars,
		prompt,
		args: [
			...(model ? (replaceModelArg(agent, args, model) ?? args) : args),
			...(resumeSessionId ? (agent.resumeArgs?.(resumeSessionId) ?? []) : []),
		],
		agentSessionId: resumeSessionId,
		isResume: !!resumeSessionId,
		// A native adapter takes its model from elsewhere, and cannot run on a source.
		...(target ? { nativeTurn: undefined } : {}),
	};
}

function modelFromArgs(agent: AgentConfig, args: readonly string[]): string | undefined {
	const flag = agent.modelArgs?.('')[0];
	const at = flag ? args.indexOf(flag) : -1;
	return at < 0 ? undefined : args[at + 1];
}

/**
 * Spawn a Group Chat agent process with SSH + Windows shell handling applied.
 *
 * The helper:
 * 1. Prepares the spawn in the library: optional SSH wrapping (when `sshRemoteConfig.enabled`),
 *    the Claude token source, and the Windows shell/stdin config (skipped for SSH)
 * 2. Calls `processManager.spawn` with the prepared config
 *
 * All four legacy call sites (moderator, participant, synthesis, recovery) used
 * this exact sequence with only cosmetic differences - see git history for the
 * inline versions this replaces.
 */
async function spawnGroupChatTurn(
	config: SpawnGroupChatAgentConfig,
	attempt: GroupChatAttempt = {}
): Promise<SpawnGroupChatAgentResult> {
	// A hosted agent's launch from here is refused (throws) unless its feature may run here.
	if (config.ownerAgentId && config.launchFeature) {
		checkHostedAgentLaunch(config.ownerAgentId, config.launchFeature);
	}
	// Snapshot private input before system delivery or SSH preparation yields.
	config = {
		...config,
		agent: {
			...config.agent,
			capabilities: { ...config.agent.capabilities },
			promptFile: config.agent.promptFile
				? {
						...config.agent.promptFile,
						exclusivePromptFlags: [...config.agent.promptFile.exclusivePromptFlags],
					}
				: undefined,
		},
		args: [...config.args],
		customEnvVars: config.customEnvVars ? { ...config.customEnvVars } : undefined,
		agentConfigValues: config.agentConfigValues ? { ...config.agentConfigValues } : undefined,
		sshRemoteConfig: config.sshRemoteConfig
			? { ...config.sshRemoteConfig }
			: config.sshRemoteConfig,
		promptFileDestination: config.promptFileDestination
			? { ...config.promptFileDestination }
			: undefined,
		embeddedImageSupport: config.embeddedImageSupport
			? {
					...config.embeddedImageSupport,
					mimeTypes: Array.isArray(config.embeddedImageSupport.mimeTypes)
						? [...config.embeddedImageSupport.mimeTypes]
						: config.embeddedImageSupport.mimeTypes,
				}
			: undefined,
	};
	const { processManager, sshStore } = config;
	const { sessionId, agentId, agent, sshRemoteConfig } = config;
	let promptBlocks = Array.isArray(config.promptBlocks)
		? config.promptBlocks.map((block) => ({ ...block }))
		: config.promptBlocks;
	if (promptBlocks !== undefined && config.prompt !== undefined) {
		throw new Error('Supply either prompt text or ordered content blocks, not both.');
	}
	const argumentSessionId = resumeIdFromArgs(config.args);
	if (
		config.agent.promptFile &&
		config.agentSessionId !== undefined &&
		config.agentSessionId !== argumentSessionId
	) {
		throw new Error('Prompt-file resume identity does not match its launch arguments.');
	}
	const agentSessionId = config.agentSessionId ?? argumentSessionId;
	const isResume =
		!!config.isResume ||
		!!agentSessionId ||
		(!!config.agent.promptFile && argsResumeSession(config.args));
	if (config.agent.promptFile && isResume && !agentSessionId) {
		throw new Error('Prompt-file resume requires an explicit provider session identity.');
	}
	// Apply the canonical system placement once to the first text block; every
	// other block keeps its order and bytes. Image-only turns can gain a system
	// text block, but malformed/empty blocks still reach canonical validation.
	const textIndex = Array.isArray(promptBlocks)
		? promptBlocks.findIndex((block) => block?.type === 'text' && typeof block.text === 'string')
		: -1;
	const textBlock = promptBlocks?.[textIndex];

	// System prompt first, so every later step (maestro-p rewrite, SSH wrap,
	// Windows stdin) sees the final args and prompt.
	const delivered = await applySystemPromptDelivery({
		args: config.args,
		prompt:
			promptBlocks === undefined
				? config.prompt
				: textBlock?.type === 'text'
					? textBlock.text
					: undefined,
		systemPrompt: config.appendSystemPrompt,
		supportsAppendSystemPrompt: !!config.agent.capabilities?.supportsAppendSystemPrompt,
		isResume,
		isSshSession: !!config.sshRemoteConfig?.enabled,
		sessionId: config.sessionId,
		agentId: config.agentId,
		logContext: '[GroupChat:Spawn]',
	}).catch((error: unknown) => {
		if (config.agent.promptFile || promptBlocks !== undefined) {
			throw new Error('Prompt-file system preparation unavailable.');
		}
		throw error;
	});
	// Where the agent's model runs, applied before anything below reads the
	// arguments or the env, so the local, maestro-p and SSH paths all carry it:
	// its model source first, and its Local Models gateway only when it has
	// none (a model source takes the gateway's place, since the gateway routes
	// to the provider). Either one that cannot be used (a source that is down, a
	// loopback address for a remote host, a proxy that will not start) refuses
	// the turn by name rather than running it somewhere the user did not choose.
	let args = delivered.args;
	let customEnvVars = config.customEnvVars;
	if (config.maestroAgentId || attempt.runOn) {
		const remote = sshRemoteConfig?.enabled
			? { name: sshRemoteName(sshStore, sshRemoteConfig) }
			: null;
		const runOn = await applyAgentRunOnToSpawn({
			agentId: config.maestroAgentId ?? '',
			toolType: agentId,
			agent,
			args,
			customEnvVars,
			remote,
			target: attempt.runOn,
		});
		if (!runOn.ok) throw new Error(runOn.error);
		args = runOn.args;
		customEnvVars = runOn.customEnvVars;
		if (runOn.runOn) {
			logRunOnLaunch('[GroupChat:Spawn]', { sessionId, toolType: agentId }, runOn.runOn);
		} else if (config.maestroAgentId) {
			const gateway = await applyAgentGatewayToSpawn({
				agentId: config.maestroAgentId,
				toolType: agentId,
				agent,
				args,
				customEnvVars,
				remote,
			});
			if (!gateway.ok) throw new Error(gateway.error);
			args = gateway.args;
			customEnvVars = gateway.customEnvVars;
		}
	}
	if (Array.isArray(promptBlocks) && promptBlocks.length > 0 && delivered.prompt !== undefined) {
		promptBlocks =
			textIndex >= 0
				? promptBlocks.map((block, index) =>
						index === textIndex ? { type: 'text', text: delivered.prompt! } : block
					)
				: [{ type: 'text', text: delivered.prompt }, ...promptBlocks];
	}

	const prepared = await prepareGroupChatSpawn(
		{
			processId: config.sessionId,
			providerId: config.agentId,
			agent: config.agent,
			command: config.command,
			remoteCommand: config.remoteCommand,
			args,
			cwd: config.cwd,
			prompt: promptBlocks === undefined ? delivered.prompt : undefined,
			promptBlocks,
			embeddedImageSupport: config.embeddedImageSupport,
			hasImages: config.hasImages,
			promptFileDestination: config.promptFileDestination,
			customEnvVars,
			projectKnowledge: config.projectKnowledge,
			agentConfigValues: config.agentConfigValues,
			sshRemoteConfig: config.sshRemoteConfig,
			tokenMode: runOnHarnessMode(
				attempt.runOn ??
					(config.maestroAgentId ? storedAgentRunOn(config.maestroAgentId) : undefined),
				config.tokenMode ?? 'api',
				'api'
			),
			maestroPPath: config.maestroPPath,
			readOnlyMode: config.readOnlyMode,
			debugLabel: config.debugLabel,
			maxWaitSeconds: config.maxWaitSeconds,
			isResume,
			nativeTurn: config.nativeTurn,
		},
		{
			sshStore: sshStore ?? null,
			resolveClaudeSpawnMode,
			probeRemoteMaestroP: ensureRemoteMaestroPProbed,
			windowsSpawnConfig: getWindowsSpawnConfig,
			beginTurn: beginGroupChatTurn,
			steeringSocketPath: steeringSocketPathFor,
			nativeControl: true,
			remoteSteering: { canSteer: getRemoteMaestroPCanSteer, socketFor: remoteSteeringSocketFor },
		}
	).catch((error: unknown) => {
		if (config.agent.promptFile || promptBlocks !== undefined) {
			throw new Error('Prompt-file group chat preparation unavailable.');
		}
		throw error;
	});

	const promptArtifact = prepared.promptDelivery?.artifact;
	if (
		promptArtifact?.owner === 'remote' &&
		(!config.sshRemoteConfig?.enabled ||
			promptArtifact.sshRemoteId !== config.sshRemoteConfig.remoteId ||
			prepared.promptArtifactPath !== promptArtifact.path)
	) {
		throw new Error('Prompt-file delivery does not match its host plan.');
	}
	const spawnConfig: ProcessConfig & Pick<Parameters<IProcessManager['spawn']>[0], 'readOnlyMode'> =
		{
			sessionId: prepared.processId,
			toolType: prepared.providerId,
			cwd: prepared.cwd,
			command: prepared.command,
			args: prepared.args,
			readOnlyMode: prepared.readOnlyMode,
			prompt: promptArtifact ? undefined : prepared.prompt,
			...(promptArtifact ? { promptArtifact } : {}),
			...(promptArtifact?.owner === 'remote' ? { sshRemoteId: promptArtifact.sshRemoteId } : {}),
			...(agentSessionId ? { agentSessionId } : {}),
			contextWindow: prepared.contextWindow,
			customEnvVars: prepared.customEnvVars,
			promptArgs: prepared.promptArgs,
			noPromptSeparator: prepared.noPromptSeparator,
			shell: prepared.shell,
			runInShell: prepared.runInShell,
			sendPromptViaStdin: promptArtifact ? false : prepared.sendPromptViaStdin,
			sendPromptViaStdinRaw: promptArtifact ? false : prepared.sendPromptViaStdinRaw,
			sshStdinScript: prepared.sshStdinScript,
			sshRemoteCommand: prepared.sshRemoteCommand,
			...steerableTransport(prepared, config, delivered.delivery),
		};
	// A Codex turn on an SSH remote steers through `codex app-server` there, launched beside
	// the exec wrapper exactly as a tab's SSH turn is (the wrapper stays as the fallback).
	if (prepared.remoteTurn && wantsCodexAppServer(spawnConfig)) {
		const { remote, remoteCommand, args, cwd, env, prompt } = prepared.remoteTurn;
		const launch = await buildCodexAppServerSshLaunch(remote, {
			remoteCommand,
			execArgs: args,
			cwd,
			env,
			prompt,
		});
		if (launch) spawnConfig.codexAppServerSsh = launch;
	}
	// Codex: name the reason when app-server cannot carry the turn, so a steer says why.
	if (spawnConfig.toolType === 'codex' && !spawnConfig.steeringUnavailable) {
		const invocation = wantsCodexAppServer(spawnConfig)
			? parseCodexAppServerInvocation(spawnConfig)
			: ({ ok: false, reason: 'this turn runs on codex exec' } as const);
		if (!invocation.ok) {
			spawnConfig.steeringUnavailable = `Codex app-server cannot carry this turn (${invocation.reason}), so it runs on codex exec, which takes no steer`;
		}
	}
	config.beforeSpawn?.();
	if (attempt.hold) spawnConfig.refusalSideStep = attempt.hold;
	return processManager.spawn(spawnConfig);
}

/**
 * The transport fields that make a prepared turn steerable: the native control adapter (with
 * the system prompt it applies itself, since it ignores the `--append-system-prompt` arg), the
 * remote maestro-p relay, and why there is none when the plan knows.
 */
function steerableTransport(
	prepared: Awaited<ReturnType<typeof prepareGroupChatSpawn>>,
	config: SpawnGroupChatAgentConfig,
	delivery: string | undefined
): Partial<ProcessConfig> {
	const { native } = prepared;
	return {
		...(native
			? {
					harnessControlMode: 'native' as const,
					permissionMode: native.permissionMode,
					...(native.modelId ? { modelId: native.modelId } : {}),
					...(native.effort ? { effort: native.effort } : {}),
					...(native.nativeRpcProtocol
						? { nativeRpcProtocol: native.nativeRpcProtocol, nativeRpcArgs: native.nativeRpcArgs }
						: {}),
					// Placed as an arg (flag or Windows temp file): the adapter needs it handed over.
					...(config.appendSystemPrompt && (delivery === 'cli-arg' || delivery === 'file')
						? { appendSystemPrompt: config.appendSystemPrompt }
						: {}),
				}
			: {}),
		...(prepared.remoteSteering ? { remoteSteering: prepared.remoteSteering } : {}),
		...(prepared.steeringUnavailable ? { steeringUnavailable: prepared.steeringUnavailable } : {}),
	};
}
