/**
 * @file groupchat/spawn.ts
 * @description Everything a group chat or consult turn decides before its process exists.
 *
 * Every spawn site in a round (moderator, participant, synthesis, recovery) and every consult
 * follows one sequence: maybe warm the remote maestro-p probe, pick the Claude token source and
 * realize it, SSH-wrap the command when the agent runs on a remote, apply the Windows shell and
 * stdin rules, and start the turn clock. `prepareGroupChatSpawn` is that sequence, so each call
 * site only describes the semantic intent (`GroupChatSpawn`) and a host only turns the answer into
 * a process: the desktop through its `ProcessManager`, the headless runtime through
 * `planPipeSpawn`.
 *
 * The three collaborators that differ per host are inputs (`GroupChatSpawnDeps`): the Claude
 * decision, whose usage snapshot and remote probe cache are native on the desktop; the remote
 * probe warm-up; and the turn clock.
 */

import { STEERING_SOCKET_ENV_VAR, type RemoteSteeringChannel } from '../../chatSteering';
import { isWindows } from '../../platformDetection';
import type { ClaudeTokenMode } from '../../claudeTokenMode';
import { getAgentDisplayName } from '../../agentMetadata';
import type { SshRemoteConfig } from '../../types';
import type { AgentModelRef } from '../../usageStats';
import { logger } from '../host';
import {
	applyAgentConfigOverrides,
	getContextWindowValue,
	type AgentConfigOverrides,
	type AgentConfigResolution,
} from '../launch/agent-args';
import {
	buildNativeRpcBaseArgs,
	nativeRpcProtocol,
	supportsNativeSteering,
	type NativeRpcProtocol,
} from '../providers/native-control';
import type { AgentLaunchInput } from '../launch/launch-plan';
import {
	resolvePromptDelivery,
	selectPromptFileDestination,
	type PromptDelivery,
} from '../launch/prompt-delivery';
import { newRemotePromptFileDestination } from '../launch/ssh-command-builder';
import {
	applyClaudeSpawnDecision,
	buildRemoteInteractiveSpawn,
	type ClaudeSpawnDecision,
	type ResolveClaudeSpawnModeCoreInput,
} from '../launch/interactive-mode';
import {
	getSshRemoteConfig,
	type SshRemoteSettingsStore,
	type SshRemoteResolveResult,
} from '../launch/ssh-remote-resolver';
import { bindProjectKnowledge } from '../translation/knowledge-binding';
import { promptGoesOverStdin } from '../launch/prompt-delivery';
import {
	sshUnresolvedRemoteMessage,
	withQuerySource,
	wrapSpawnWithSsh,
} from '../launch/ssh-spawn-wrapper';
import type { WindowsSpawnConfig } from './windows-spawn';
import type { GroupChatNativeTurn, GroupChatSpawn } from './types';

const LOG_CONTEXT = '[GroupChatSpawn]';

/** What the host contributes to preparing a spawn. */
export interface GroupChatSpawnDeps {
	/** Where the SSH remotes are, or null when the host has none. Required when a spawn names a remote. */
	sshStore: SshRemoteSettingsStore | null;
	/** Decides the Claude token source (the maestro-p TUI or `claude --print`) for one spawn. */
	resolveClaudeSpawnMode(
		input: Omit<ResolveClaudeSpawnModeCoreInput, 'agent'> & { agent: GroupChatSpawn['agent'] }
	): ClaudeSpawnDecision;
	/**
	 * Warm the remote maestro-p probe BEFORE the decision is made, so a remote TUI selection falls
	 * back to the API instead of exiting 127 when maestro-p is not installed there. A host with no
	 * probe cache leaves it out; the decision then stays optimistic.
	 */
	probeRemoteMaestroP?(remote: NonNullable<SshRemoteResolveResult['config']>): Promise<unknown>;
	/** The Windows shell and stdin choices, with the host's custom shell path applied. */
	windowsSpawnConfig(agentId: string, ssh: GroupChatSpawn['sshRemoteConfig']): WindowsSpawnConfig;
	/**
	 * Starts the turn clock for a process id, at the one choke point every turn shape goes through.
	 * `agent` is what prices the turn when its provider reports no cost.
	 */
	beginTurn(processId: string, agent: AgentModelRef): void;
	/**
	 * Where a local maestro-p turn opens its steering socket, keyed by process id, so the host can
	 * type a user message into the running turn (group chat steering). A host that cannot steer
	 * leaves it out and the turn opens no channel.
	 */
	steeringSocketPath?(processId: string): string;
	/**
	 * The host runs the native control adapters (the SDK and RPC spawners) a `nativeTurn` asks
	 * for. A host without them leaves it out and every turn stays on its CLI transport.
	 */
	nativeControl?: boolean;
	/**
	 * Steering a maestro-p turn on an SSH remote through the relay its maestro-p serves: whether
	 * the probed remote's maestro-p advertised it (`undefined` when never probed), and a fresh
	 * socket for one turn. A host that cannot steer remote turns leaves it out.
	 */
	remoteSteering?: {
		canSteer(remoteId: string): boolean | undefined;
		socketFor(processId: string): string;
	};
}

/**
 * The settings a native control adapter needs for one group chat turn, read from the same
 * resolution that built its CLI args so both transports run the same model, effort and access.
 * Pi/OMP also get their RPC launch args, built from the same overrides.
 */
export function groupChatNativeTurn(
	agent: GroupChatSpawn['agent'],
	resolution: Pick<AgentConfigResolution, 'modelId' | 'effort'>,
	overrides: AgentConfigOverrides,
	permissionMode: GroupChatNativeTurn['permissionMode']
): GroupChatNativeTurn {
	const rpcBaseArgs = buildNativeRpcBaseArgs(agent, permissionMode);
	return {
		permissionMode,
		...(resolution.modelId ? { modelId: resolution.modelId } : {}),
		...(resolution.effort ? { effort: resolution.effort } : {}),
		...(rpcBaseArgs
			? {
					nativeRpcArgs: applyAgentConfigOverrides(agent, rpcBaseArgs, {
						...overrides,
						readOnlyMode: permissionMode === 'readonly',
					}).args,
				}
			: {}),
	};
}

/** The provider and model a turn runs, as pricing reads them. The model is the one its CLI args select. */
export function groupChatTurnAgent(
	spawn: Pick<GroupChatSpawn, 'providerId' | 'nativeTurn'>
): AgentModelRef {
	return { toolType: spawn.providerId, customModel: spawn.nativeTurn?.modelId };
}

/**
 * A turn's SSH launch as planned, for a host that opens a second launch on the same remote
 * beside the wrapper's script (the Codex app-server launch, which takes `turn/steer`).
 */
export interface GroupChatRemoteTurn {
	remote: SshRemoteConfig;
	/** The agent's binary on the remote. */
	remoteCommand: string;
	/** The headless args the wrapper's script runs. */
	args: string[];
	/** The turn's working directory on the remote. */
	cwd: string;
	/** The env the wrapper's script exports. */
	env: Record<string, string>;
	prompt?: string;
}

/** The process a turn starts, in the fields both hosts read. */
export interface PreparedGroupChatSpawn {
	processId: string;
	providerId: string;
	cwd: string;
	command: string;
	args: string[];
	prompt?: string;
	/** Private final file plan; remote artifacts must never reach the local materializer. */
	promptDelivery?: Extract<PromptDelivery, { via: 'file' }>;
	/** Remote cleanup ownership, passed to the existing PID/signal owner. */
	promptArtifactPath?: string;
	customEnvVars?: Record<string, string>;
	/** A read-only turn (moderator, synthesis, a read-only delegation). */
	readOnlyMode: boolean;
	contextWindow: number;
	promptArgs?: (prompt: string) => string[];
	noPromptSeparator?: boolean;
	/** Windows shell, stdin, and SSH script choices. */
	shell?: string;
	runInShell?: boolean;
	sendPromptViaStdin?: boolean;
	sendPromptViaStdinRaw?: boolean;
	sshStdinScript?: string;
	sshRemoteCommand?: string;
	/**
	 * Run on the provider's native control adapter, which takes a steer mid-turn. Set only for a
	 * `nativeTurn` the host can carry; the CLI args stay as the adapter's fallback.
	 */
	native?: GroupChatNativeTurn & { nativeRpcProtocol?: NativeRpcProtocol };
	/** The steering relay of a maestro-p turn on an SSH remote. */
	remoteSteering?: RemoteSteeringChannel;
	/** The SSH launch as planned, when the turn runs on a remote. */
	remoteTurn?: GroupChatRemoteTurn;
	/**
	 * Why a steer cannot reach this turn, when the plan already knows (no transport for the
	 * provider here, an outdated remote maestro-p). Worded to follow "not steerable: ".
	 */
	steeringUnavailable?: string;
}

/**
 * Decide how one turn starts: the SSH wrap, the Claude token source, the Windows shell. Throws
 * when the agent is set to run on an SSH remote that cannot be used, never degrading to a local
 * run against the remote's directory.
 */
export async function prepareGroupChatSpawn(
	spawn: GroupChatSpawn &
		Pick<
			AgentLaunchInput,
			| 'remoteCommand'
			| 'promptBlocks'
			| 'embeddedImageSupport'
			| 'hasImages'
			| 'promptFileDestination'
		>,
	deps: GroupChatSpawnDeps
): Promise<PreparedGroupChatSpawn> {
	// Hold the caller's selected account, executable and SSH selection across
	// probe/wrapper awaits. The remote's own mutable records are captured below.
	spawn = {
		...spawn,
		args: [...spawn.args],
		customEnvVars: spawn.customEnvVars ? { ...spawn.customEnvVars } : undefined,
		sshRemoteConfig: spawn.sshRemoteConfig ? { ...spawn.sshRemoteConfig } : spawn.sshRemoteConfig,
		// A remote turn gets it from the SSH wrapper, which checks the files on that host.
		...(spawn.prompt !== undefined && !spawn.sshRemoteConfig?.enabled
			? { prompt: bindProjectKnowledge(spawn.prompt, spawn.projectKnowledge) }
			: {}),
	};
	const {
		processId,
		providerId,
		agent,
		args,
		cwd,
		prompt,
		customEnvVars,
		agentConfigValues,
		sshRemoteConfig,
		readOnlyMode = false,
		debugLabel,
	} = spawn;
	const selectedRemote =
		sshRemoteConfig?.enabled && deps.sshStore
			? getSshRemoteConfig(deps.sshStore, { sessionSshConfig: sshRemoteConfig }).config
			: null;
	// One target owns the probe, private destination and final SSH command, even
	// if settings replace the same ID or mutate its options/environment in place.
	// Give collaborators copies so they cannot change the captured target either.
	const remote = selectedRemote ? structuredClone(selectedRemote) : null;
	const sshStore: SshRemoteSettingsStore | null = deps.sshStore
		? { getSshRemotes: () => (remote ? [structuredClone(remote)] : []) }
		: null;

	const baseCommand = spawn.command ?? agent.path ?? agent.command;
	const remoteCommand = spawn.remoteCommand ?? agent.binaryName;

	let spawnCommand = baseCommand;
	let spawnArgs = args;
	let spawnCwd = cwd;
	let spawnPrompt: string | undefined = prompt;
	let spawnEnvVars = customEnvVars;
	let spawnSshStdinScript: string | undefined;
	let spawnSshRemoteCommand: string | undefined;
	let promptArtifactPath: string | undefined;
	let fileDelivery: Extract<PromptDelivery, { via: 'file' }> | undefined;

	// Ordered blocks must already include composed text and replace prompt.
	// Resolve the exact composed input before asynchronous preparation. This only
	// chooses private bytes and a fresh name; the admitted sink owns every write.
	if (agent.promptFile || spawn.promptBlocks !== undefined) {
		if (sshRemoteConfig?.enabled && !remote) {
			throw new Error(sshUnresolvedRemoteMessage(sshRemoteConfig));
		}
		const destination =
			spawn.promptFileDestination ??
			(remote && agent.promptFile
				? newRemotePromptFileDestination(remote.id, agent.promptFile.format)
				: selectPromptFileDestination(agent, undefined));
		const delivery = resolvePromptDelivery({
			agent,
			prompt,
			args,
			promptBlocks: spawn.promptBlocks,
			embeddedImageSupport: spawn.embeddedImageSupport,
			hasImages: spawn.hasImages,
			promptFileDestination: destination,
			sshRemote: !!remote,
			sshRemoteId: remote?.id,
			// Explicit files take precedence on every platform; Windows legacy
			// delivery still comes from the host collaborator below.
			isWindowsHost: false,
		});
		if (delivery.via === 'refused') throw new Error(delivery.error);
		if (delivery.via === 'file') {
			fileDelivery = delivery;
			spawnArgs = [...args, ...delivery.args];
			spawnPrompt = undefined;
		}
	}

	const fileArgs = fileDelivery ? spawnArgs : undefined;

	// Over SSH, warm the remote maestro-p probe BEFORE resolving so a remote TUI
	// selection falls back to API instead of exiting 127 when maestro-p isn't
	// installed on the remote (the resolver reads this from the cache).
	if (remote && deps.probeRemoteMaestroP) {
		try {
			await deps.probeRemoteMaestroP(structuredClone(remote));
		} catch (error) {
			if (fileDelivery) throw new Error('Remote prompt preparation unavailable.');
			throw error;
		}
	}

	// Resolve the Claude token source (maestro-p TUI vs `claude --print`) and,
	// for the interactive/dynamic case, rewrite the spawn to run maestro-p via
	// process.execPath. The resolver returns API for non-Claude agents and SSH
	// spawns, so this is a no-op outside the local Claude Code interactive path.
	// maestro-p reads the prompt the same way claude does (positional after the
	// args the process manager appends), so prompt delivery is unchanged.
	const tokenMode: ClaudeTokenMode = spawn.tokenMode ?? 'api';
	const claudeDecision = deps.resolveClaudeSpawnMode({
		agent,
		tokenMode,
		sshEnabled: !!sshRemoteConfig?.enabled,
		// Lets the resolver fall a remote TUI spawn back to API when the remote
		// has no maestro-p on its PATH (avoids exit 127).
		sshRemoteId: sshRemoteConfig?.remoteId ?? undefined,
		command: baseCommand,
		sessionCustomEnvVars: customEnvVars,
		maestroPPath: spawn.maestroPPath,
		now: new Date(),
	});
	if (claudeDecision.mode === 'interactive' && claudeDecision.maestroPBinPath) {
		const applied = applyClaudeSpawnDecision({
			decision: claudeDecision,
			interactiveModeArgs: agent.interactiveModeArgs,
			command: baseCommand,
			args: spawnArgs,
			customEnvVars,
			maxWaitSeconds: spawn.maxWaitSeconds,
		});
		spawnCommand = applied.command;
		spawnArgs = applied.args;
		spawnEnvVars = applied.customEnvVars;
		// The socket is local, so a turn on an SSH remote never gets one.
		if (deps.steeringSocketPath && !sshRemoteConfig?.enabled) {
			spawnEnvVars = {
				...(spawnEnvVars ?? {}),
				[STEERING_SOCKET_ENV_VAR]: deps.steeringSocketPath(processId),
			};
		}
		if (debugLabel) {
			logger.debug(
				`[GroupChat:Debug] ${debugLabel} resolved to maestro-p (tokenMode=${spawn.tokenMode})`,
				LOG_CONTEXT
			);
		}
	}

	// A round turn asks for a transport the user can steer. maestro-p already is one (the socket
	// above, or the remote relay below); otherwise the provider's native adapter is, where it
	// has one that takes a steer and the host runs it. The token source is never changed: a
	// Claude API turn moves from `claude --print` to the Agent SDK, which bills the same way.
	const providerName = getAgentDisplayName(providerId);
	let native: PreparedGroupChatSpawn['native'];
	let steeringUnavailable: string | undefined;
	if (spawn.nativeTurn && claudeDecision.mode !== 'interactive') {
		if (!supportsNativeSteering(providerId)) {
			// Codex steers through app-server, which the host routes itself.
			if (providerId !== 'codex') {
				steeringUnavailable = `${providerName} has no transport that takes a message mid-turn`;
			}
		} else if (!deps.nativeControl) {
			steeringUnavailable = `this host does not run ${providerName}'s native control transport`;
		} else if (sshRemoteConfig?.enabled) {
			steeringUnavailable =
				`${providerName} takes a steer only on its native control transport, which runs on ` +
				'this computer only, and this agent runs on an SSH remote';
		} else if (fileDelivery || spawn.promptBlocks !== undefined) {
			steeringUnavailable = `${providerName}'s native control transport cannot carry this turn's prompt`;
		} else {
			const rpcProtocol = nativeRpcProtocol(providerId);
			native = {
				...spawn.nativeTurn,
				...(rpcProtocol ? { nativeRpcProtocol: rpcProtocol } : {}),
			};
		}
	}
	let remoteSteering: RemoteSteeringChannel | undefined;
	let remoteTurn: GroupChatRemoteTurn | undefined;

	// Apply SSH wrapping if configured
	if (sshRemoteConfig?.enabled && !sshStore) {
		throw new Error(
			`SSH remote is enabled but sshStore is not available for ${debugLabel ?? processId}`
		);
	}
	if (sshStore && sshRemoteConfig?.enabled) {
		if (debugLabel) {
			logger.debug(`[GroupChat:Debug] Applying SSH wrapping for ${debugLabel}...`, LOG_CONTEXT);
		}
		// Claude interactive/dynamic over SSH runs maestro-p on the remote host
		// (must be on its PATH) to drive the remote TUI on the Max subscription.
		// Returns null for the API path, leaving the SSH config untouched.
		const remoteInteractive = buildRemoteInteractiveSpawn({
			decision: claudeDecision,
			interactiveModeArgs: agent.interactiveModeArgs,
			remoteClaudeBin: claudeDecision.claudeRealBinPath,
			maxWaitSeconds: spawn.maxWaitSeconds,
		});
		if (remoteInteractive && debugLabel) {
			logger.debug(
				`[GroupChat:Debug] ${debugLabel} resolved to remote maestro-p over SSH (tokenMode=${spawn.tokenMode})`,
				LOG_CONTEXT
			);
		}
		const remoteArgs = fileArgs ?? args;
		// Steering a remote maestro-p turn: the same rule a tab spawn follows (a TUI turn gets a
		// channel when its maestro-p serves the relay), with the socket on the REMOTE.
		if (remoteInteractive && remote && !deps.remoteSteering) {
			steeringUnavailable = `this host cannot reach the steering relay of the maestro-p on ${remote.name}`;
		} else if (remoteInteractive && remote && deps.remoteSteering) {
			const canSteer = deps.remoteSteering.canSteer(remote.id);
			if (canSteer === true) {
				remoteSteering = {
					remote: structuredClone(remote),
					command: remoteInteractive.command,
					socket: deps.remoteSteering.socketFor(processId),
				};
			} else {
				steeringUnavailable =
					canSteer === false
						? `the maestro-p on ${remote.name} predates steering - update it there to steer its turns`
						: `Maestro could not confirm that the maestro-p on ${remote.name} takes a steer`;
			}
		}
		const remoteEnvVars: Record<string, string> = {
			...(customEnvVars ?? {}),
			...(remoteInteractive?.env ?? {}),
			...(remoteSteering ? { [STEERING_SOCKET_ENV_VAR]: remoteSteering.socket } : {}),
		};
		// The turn expands its socket's `~/` with the HOME it runs under; the relay must too.
		if (remoteSteering && remoteEnvVars.HOME) remoteSteering.env = { HOME: remoteEnvVars.HOME };
		if (remote) {
			remoteTurn = {
				remote: structuredClone(remote),
				remoteCommand,
				args: [...remoteArgs],
				cwd,
				env: withQuerySource(remoteEnvVars, undefined),
				...(spawnPrompt !== undefined ? { prompt: spawnPrompt } : {}),
			};
		}
		const sshWrapped = await wrapSpawnWithSsh(
			{
				command: baseCommand,
				args: remoteInteractive ? [...remoteInteractive.prependArgs, ...remoteArgs] : remoteArgs,
				cwd,
				prompt: spawnPrompt,
				...(fileDelivery ? { promptArtifact: fileDelivery.artifact } : {}),
				customEnvVars: remoteInteractive || remoteSteering ? remoteEnvVars : customEnvVars,
				promptArgs: agent.promptArgs,
				noPromptSeparator: agent.noPromptSeparator,
				agentBinaryName: remoteInteractive ? remoteInteractive.command : remoteCommand,
				projectKnowledge: spawn.projectKnowledge,
			},
			sshRemoteConfig,
			sshStore
		).catch((error: unknown) => {
			if (fileDelivery) throw new Error('Remote prompt preparation unavailable.');
			throw error;
		});
		// wrapSpawnWithSsh quietly hands back the unmodified local config when the
		// remote cannot be resolved. Taking it would run this agent on the user's
		// own machine against the REMOTE's cwd - the participant would either fail
		// on a missing directory or, worse, succeed against the wrong files. The
		// user opted into a remote host, so fail loudly instead of degrading.
		if (!sshWrapped.sshRemoteUsed) {
			throw new Error(sshUnresolvedRemoteMessage(sshRemoteConfig));
		}
		if (remoteTurn && sshWrapped.deliveredPrompt !== undefined)
			remoteTurn.prompt = sshWrapped.deliveredPrompt;
		spawnCommand = sshWrapped.command;
		spawnArgs = sshWrapped.args;
		spawnCwd = sshWrapped.cwd;
		spawnPrompt = sshWrapped.prompt;
		spawnEnvVars = sshWrapped.customEnvVars;
		spawnSshStdinScript = sshWrapped.sshStdinScript;
		spawnSshRemoteCommand = sshWrapped.sshRemoteCommand;
		promptArtifactPath = sshWrapped.promptArtifactPath;
		if (debugLabel) {
			logger.debug(
				`[GroupChat:Debug] SSH remote used for ${debugLabel}: ${sshWrapped.sshRemoteUsed.name}`,
				LOG_CONTEXT
			);
		}
	}

	// Get Windows-specific spawn config (shell, stdin mode) - skipped for SSH
	const winConfig = deps.windowsSpawnConfig(providerId, sshRemoteConfig ?? undefined);
	if (winConfig.shell && debugLabel) {
		logger.debug(
			`[GroupChat:Debug] Windows shell config for ${debugLabel}: ${winConfig.shell}`,
			LOG_CONTEXT
		);
	}

	// The Windows config above already sends every Windows prompt over stdin; this covers Linux and
	// macOS, for an agent whose prompt never rides argv and for one too long for it (a synthesis or
	// a consult carrying a long history otherwise fails the spawn with E2BIG). An SSH turn is skipped: its prompt already travels in the remote script.
	// A prompt delivered as a file (the Grok route) is never also sent over stdin.
	const sendPromptViaStdin = fileDelivery ? false : winConfig.sendPromptViaStdin;
	let sendPromptViaStdinRaw = fileDelivery ? false : winConfig.sendPromptViaStdinRaw;
	if (
		!fileDelivery &&
		spawnPrompt &&
		!spawnSshStdinScript &&
		!sshRemoteConfig?.enabled &&
		!sendPromptViaStdin &&
		!sendPromptViaStdinRaw &&
		promptGoesOverStdin(agent, spawnPrompt, { isWindowsHost: false, hostIsWindows: isWindows() })
	) {
		sendPromptViaStdinRaw = true;
		logger.debug(`Sending the prompt for ${debugLabel ?? processId} over stdin`, LOG_CONTEXT, {
			promptLength: spawnPrompt.length,
		});
	}

	// Start the clock at the single choke point every turn shape goes through
	// (moderator, participant, synthesis, recovery), so a new spawn site is
	// measured without having to remember to opt in.
	deps.beginTurn(processId, groupChatTurnAgent(spawn));

	return {
		processId,
		providerId,
		cwd: spawnCwd,
		command: spawnCommand,
		args: spawnArgs,
		prompt: spawnPrompt,
		...(fileDelivery ? { promptDelivery: fileDelivery } : {}),
		...(promptArtifactPath !== undefined ? { promptArtifactPath } : {}),
		customEnvVars: spawnEnvVars,
		readOnlyMode,
		contextWindow: getContextWindowValue(agent, agentConfigValues ?? {}),
		promptArgs: agent.promptArgs,
		noPromptSeparator: agent.noPromptSeparator,
		shell: winConfig.shell,
		runInShell: winConfig.runInShell,
		sendPromptViaStdin,
		sendPromptViaStdinRaw,
		sshStdinScript: spawnSshStdinScript,
		sshRemoteCommand: spawnSshRemoteCommand,
		...(native ? { native } : {}),
		...(remoteSteering ? { remoteSteering } : {}),
		...(remoteTurn ? { remoteTurn } : {}),
		...(steeringUnavailable ? { steeringUnavailable } : {}),
	};
}

export type { WindowsSpawnConfig };
