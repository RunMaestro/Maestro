import Store from 'electron-store';
import type { AgentConfig } from '../../../agents/definitions';
import { buildRemoteInteractiveSpawn } from '../../../agents/resolveClaudeSpawnMode';
import { isWindows } from '../../../../shared/platformDetection';
import { logger } from '../../../utils/logger';
import {
	getSshRemoteConfig,
	createSshRemoteStoreAdapter,
} from '../../../utils/ssh-remote-resolver';
import { buildSshCommandWithStdin } from '../../../utils/ssh-command-builder';
import { DEFAULT_QUERY_SOURCE, QUERY_SOURCE_ENV_VAR } from '../../../../shared/querySource';
import { buildStreamJsonMessage } from '../../../process-manager/utils/streamJsonBuilder';
import type { SshRemoteConfig } from '../../../../shared/types';
import {
	planAcpSshLaunch,
	type AcpSshLaunch,
} from '../../../../shared/maestro-lib/harness/acp/ssh-launch';
import type { CodexTransport } from '../../../../shared/codexTransport';
import { wantsCodexAppServer } from '../../../codex-app-server/invocation';
import {
	buildCodexAppServerSshLaunch,
	type CodexAppServerSshLaunch,
} from '../../../codex-app-server/ssh-launch';
import { MaestroSettings } from '../persistence';
import type { ClaudeSpawnContext } from './resolve-claude-spawn-context';
import type { SpawnProcessConfig } from './spawn-types';
import type { ProcessConfig } from '../../../process-manager/types';
import {
	remoteSteeringSocketFor,
	type RemoteSteeringChannel,
} from '../../../process-manager/steering-client';
import { STEERING_SOCKET_ENV_VAR } from '../../../../shared/chatSteering';

const LOG_CONTEXT = '[ProcessManager]';

export interface SshSpawnWrapInput {
	config: SpawnProcessConfig;
	agent: AgentConfig | null;
	claudeContext: ClaudeSpawnContext;
	commandToSpawn: string;
	argsToSpawn: string[];
	/** Headless arg list before any local maestro-p transform (used for SSH). */
	headlessArgs: string[];
	customEnvVarsToPass: Record<string, string> | undefined;
	effectiveCustomEnvVars: Record<string, string> | undefined;
	effectivePrompt: string | undefined;
	/** Private host-planned artifact; the remote script is its only materializer. */
	promptArtifact?: ProcessConfig['promptArtifact'];
	/** Snapshot selected by the file plan, so async preparation cannot change hosts. */
	resolvedRemote?: SshRemoteConfig;
	globalShellEnvVars: Record<string, string>;
	useShell: boolean;
	shellToUse: string | undefined;
	settingsStore: Store<MaestroSettings>;
	/** Resolved Codex transport for this turn; `app-server` adds an app-server launch. */
	codexTransport?: CodexTransport;
	/** Arguments of an agent that runs only over ACP. It speaks on stdin, so it takes no script. */
	acpArgs?: string[];
}

export interface SshSpawnWrapResult {
	commandToSpawn: string;
	argsToSpawn: string[];
	sshRemoteUsed: SshRemoteConfig | null;
	customEnvVarsToPass: Record<string, string> | undefined;
	sshStdinScript: string | undefined;
	sshRemoteCommand: string | undefined;
	useShell: boolean;
	shellToUse: string | undefined;
	/** The app-server launch for a Codex turn that wants it, beside the exec wrapper. */
	codexAppServerSsh: CodexAppServerSshLaunch | undefined;
	/**
	 * The steering channel of a Claude TUI turn whose remote maestro-p serves the
	 * steering relay; `undefined` for every other turn.
	 */
	remoteSteering: RemoteSteeringChannel | undefined;
	/** The launch of an `acp` turn. */
	acpSsh?: AcpSshLaunch;
	/** Why nothing may be started. */
	refusal?: string;
}

/**
 * Detect SSH remote config and wrap the spawn command for stdin-script execution.
 */
export async function wrapSpawnForSsh(input: SshSpawnWrapInput): Promise<SshSpawnWrapResult> {
	const {
		config,
		agent,
		claudeContext,
		commandToSpawn: initialCommand,
		argsToSpawn: initialArgs,
		headlessArgs: inputHeadlessArgs,
		customEnvVarsToPass: initialCustomEnvVars,
		effectiveCustomEnvVars,
		effectivePrompt,
		globalShellEnvVars,
		useShell: initialUseShell,
		shellToUse: initialShellToUse,
		settingsStore,
		codexTransport,
	} = input;

	const promptArtifact = input.promptArtifact ? { ...input.promptArtifact } : undefined;
	const headlessArgs = [...inputHeadlessArgs];
	let commandToSpawn = initialCommand;
	let argsToSpawn = initialArgs;
	let useShell = initialUseShell;
	let shellToUse = initialShellToUse;
	let sshRemoteUsed: SshRemoteConfig | null = null;
	let customEnvVarsToPass = initialCustomEnvVars;
	let sshStdinScript: string | undefined;
	let sshRemoteCommand: string | undefined;
	let codexAppServerSsh: CodexAppServerSshLaunch | undefined;
	let remoteSteering: RemoteSteeringChannel | undefined;

	const {
		isClaudeCode,
		claudeResolvedMode,
		claudeResolvedReason,
		claudeDecisionRealBinPath,
		claudeResolvedRemote,
		remoteMaestroPCanSteer,
	} = claudeContext;

	// ========================================================================
	// SSH Remote Execution: Detect and wrap command for remote execution
	// Terminal sessions are always local (they need PTY for shell interaction)
	// ========================================================================
	// Only consider SSH remote for non-terminal AI agent sessions
	// SSH is session-level ONLY - no agent-level or global defaults
	// Log SSH evaluation on Windows for debugging
	if (isWindows()) {
		logger.info(`Evaluating SSH remote config`, LOG_CONTEXT, {
			toolType: config.toolType,
			isTerminal: config.toolType === 'terminal',
			hasSessionSshRemoteConfig: !!config.sessionSshRemoteConfig,
			sshEnabled: config.sessionSshRemoteConfig?.enabled,
			willUseSsh: config.toolType !== 'terminal' && config.sessionSshRemoteConfig?.enabled,
		});
	}
	if (input.acpArgs && config.sessionSshRemoteConfig?.enabled) {
		const plan = await planAcpSshLaunch(
			{
				command: config.sessionCustomPath ?? '',
				args: input.acpArgs,
				cwd: config.cwd,
				envVars: { ...globalShellEnvVars, ...effectiveCustomEnvVars },
				querySource: config.querySource,
			},
			config.sessionSshRemoteConfig,
			createSshRemoteStoreAdapter(settingsStore)
		);
		return {
			commandToSpawn: plan.ok ? plan.launch.command : '',
			argsToSpawn: plan.ok ? plan.launch.args : [],
			sshRemoteUsed: plan.ok ? plan.launch.remote : null,
			sshRemoteCommand: plan.ok ? plan.launch.remoteCommandLine : undefined,
			customEnvVarsToPass: undefined,
			sshStdinScript: undefined,
			useShell: false,
			shellToUse: undefined,
			codexAppServerSsh: undefined,
			remoteSteering: undefined,
			...(plan.ok ? { acpSsh: plan.launch } : { refusal: plan.error }),
		};
	}
	if (config.toolType !== 'terminal' && config.sessionSshRemoteConfig?.enabled) {
		// Session-level SSH config provided - resolve and use it
		logger.info(`Using session-level SSH config`, LOG_CONTEXT, {
			sessionId: config.sessionId,
			enabled: config.sessionSshRemoteConfig.enabled,
			remoteId: config.sessionSshRemoteConfig.remoteId,
		});

		// Resolve effective SSH remote configuration
		const sshStoreAdapter = createSshRemoteStoreAdapter(settingsStore);
		const sshResult = input.resolvedRemote
			? { config: input.resolvedRemote }
			: getSshRemoteConfig(sshStoreAdapter, {
					sessionSshConfig: config.sessionSshRemoteConfig,
				});

		if (sshResult.config) {
			// SSH remote is configured - use stdin-based execution
			// This completely bypasses shell escaping issues by sending the script via stdin
			sshRemoteUsed = sshResult.config;

			// Claude interactive/dynamic over SSH: run maestro-p on the remote
			// host (it strips the headless flags, drives the remote claude TUI
			// on the Max subscription, and reads the prompt from the stdin
			// passthrough below) instead of `claude --print`. maestro-p must be
			// installed on the remote PATH. For the API path this is null and
			// the spawn stays on the plain claude binary.
			const remoteInteractive =
				isClaudeCode && claudeResolvedMode === 'interactive' && claudeResolvedRemote
					? buildRemoteInteractiveSpawn({
							decision: {
								mode: 'interactive',
								reason: claudeResolvedReason,
								maestroPBinPath: null,
								remote: true,
								claudeRealBinPath: claudeDecisionRealBinPath,
							},
							interactiveModeArgs: agent?.interactiveModeArgs,
							remoteClaudeBin: claudeDecisionRealBinPath,
							maxWaitSeconds: config.maestroPMaxWaitSeconds,
						})
					: null;

			// Chat steering over SSH: the same decision the local interactive spawn
			// makes (a TUI turn gets a channel), with the socket on the REMOTE, where
			// maestro-p binds it. Only for a maestro-p that serves the steering relay;
			// an older one gets no channel, and the spawn context's write-back tells
			// the Steer controls why. Derived from the process key, as locally, so the
			// steer finds it without being handed it.
			if (remoteInteractive && remoteMaestroPCanSteer === true) {
				remoteSteering = {
					remote: sshResult.config,
					command: remoteInteractive.command,
					socket: remoteSteeringSocketFor(config.sessionId),
				};
			}

			// Determine the command to run on the remote host
			const remoteCommand =
				remoteInteractive?.command ||
				config.sessionCustomPath ||
				agent?.binaryName ||
				config.command;

			// Build the SSH command with stdin script
			// The script contains PATH setup, cd, env vars, and the actual command
			// This eliminates all shell escaping issues
			//
			// IMPORTANT: ALL agent prompts are passed via stdin passthrough for SSH.
			// Benefits:
			// - Avoids CLI argument length limits (128KB-2MB depending on OS)
			// - No shell escaping needed - prompt is never parsed by any shell
			// - Works with any prompt content (quotes, newlines, special chars)
			// - Simpler code - no heredoc or delimiter collision detection
			//
			// How it works: bash reads the script, `exec` replaces bash with the agent,
			// and the agent reads the remaining stdin (the prompt) directly.
			//
			// IMAGE SUPPORT: When images are present, the approach depends on the agent:
			// - Stream-json agents (Claude Code): Images are embedded as base64 in the
			//   stream-json message sent via stdin passthrough. --input-format stream-json
			//   is added to args so the agent parses the JSON+base64 message correctly.
			// - File-based agents (Codex, OpenCode): Images are decoded from base64 into
			//   temp files on the remote host via the SSH script, then passed as CLI args
			//   (e.g., -i /tmp/image.png for Codex, -f /tmp/image.png for OpenCode).
			const hasImages = !promptArtifact && config.images && config.images.length > 0;
			// Prepend the interactive flags ahead of the headless arg list when
			// running maestro-p on the remote (it forwards the interactive flags
			// to the TUI and strips the headless ones). No-op for the API path.
			let sshArgs = remoteInteractive
				? [...remoteInteractive.prependArgs, ...headlessArgs]
				: headlessArgs;
			let stdinInput: string | undefined = promptArtifact ? undefined : effectivePrompt;

			if (hasImages && effectivePrompt && agent?.capabilities?.supportsStreamJsonInput) {
				// Stream-json agent (Claude Code): embed images in the stdin message
				stdinInput = buildStreamJsonMessage(effectivePrompt, config.images!) + '\n';
				if (!sshArgs.includes('--input-format')) {
					sshArgs = [...sshArgs, '--input-format', 'stream-json'];
				}
				logger.info(`SSH: using stream-json stdin for images`, LOG_CONTEXT, {
					sessionId: config.sessionId,
					imageCount: config.images!.length,
				});
			}

			// Determine if this is a resume with prompt-embed images
			// agentSessionId presence indicates resume; imageResumeMode tells us to embed paths in prompt
			const isResumeWithImages =
				hasImages &&
				agent?.capabilities?.imageResumeMode === 'prompt-embed' &&
				config.agentSessionId;

			// Merge global environment variables with session custom env vars
			// Session vars take precedence over global vars. Remote interactive
			// adds MAESTRO_CLAUDE_BIN only when a custom remote claude path is
			// set (otherwise maestro-p defaults to `claude` on the remote PATH).
			const mergedSshEnvVars = {
				...globalShellEnvVars,
				...(effectiveCustomEnvVars || {}),
				...(remoteInteractive?.env || {}),
				...(remoteSteering ? { [STEERING_SOCKET_ENV_VAR]: remoteSteering.socket } : {}),
				// Only this map crosses to the remote host, so the turn-origin
				// marker that buildChildProcessEnv() stamps locally has to be
				// re-stated here or every SSH turn looks hand-typed.
				[QUERY_SOURCE_ENV_VAR]: config.querySource ?? DEFAULT_QUERY_SOURCE,
			};

			// The turn expands its socket's `~/` with the HOME it runs under; a relay
			// that ran under another would look in a different folder.
			const turnHome = (mergedSshEnvVars as Record<string, string | undefined>).HOME;
			if (remoteSteering && turnHome) {
				remoteSteering.env = { HOME: turnHome };
			}

			if (
				promptArtifact &&
				wantsCodexAppServer({
					toolType: config.toolType,
					codexTransport,
					querySource: config.querySource,
				})
			) {
				throw new Error(
					'Prompt-file delivery is unavailable on this transport. Nothing was started.'
				);
			}
			const sshCommand = await buildSshCommandWithStdin(sshResult.config, {
				command: remoteCommand,
				args: sshArgs,
				cwd: config.cwd,
				env: mergedSshEnvVars,
				// prompt is not passed as CLI arg - it goes via stdinInput
				stdinInput,
				promptArtifact,
				// File-based image agents (Codex, OpenCode): pass images for remote temp file creation
				// Also needed for resume-with-prompt-embed (still creates temp files, just no -i args)
				images:
					hasImages &&
					(agent?.imageArgs || agent?.imagePromptBuilder) &&
					!agent?.capabilities?.supportsStreamJsonInput
						? config.images
						: undefined,
				imageArgs:
					hasImages && agent?.imageArgs && !agent?.capabilities?.supportsStreamJsonInput
						? agent.imageArgs
						: undefined,
				imagePromptBuilder:
					hasImages && agent?.imagePromptBuilder && !agent?.capabilities?.supportsStreamJsonInput
						? agent.imagePromptBuilder
						: undefined,
				// Signal resume mode for prompt embedding instead of -i CLI args
				imageResumeMode: isResumeWithImages ? 'prompt-embed' : undefined,
			}).catch((error: unknown) => {
				if (promptArtifact)
					throw new Error('Could not prepare private prompt-file delivery. Nothing was started.');
				throw error;
			});

			commandToSpawn = sshCommand.command;
			argsToSpawn = sshCommand.args;
			sshStdinScript = sshCommand.stdinScript;
			sshRemoteCommand = sshCommand.remoteCommandLine;

			// A Codex turn on app-server needs its own launch: the script above
			// ends in `codex exec` with the prompt behind it. Built from the same
			// remote, binary, cwd and env; the exec wrapper stays as the fallback.
			if (
				wantsCodexAppServer({
					toolType: config.toolType,
					codexTransport,
					querySource: config.querySource,
				})
			) {
				codexAppServerSsh =
					(await buildCodexAppServerSshLaunch(sshResult.config, {
						remoteCommand,
						execArgs: headlessArgs,
						cwd: config.cwd,
						env: mergedSshEnvVars,
						prompt: effectivePrompt,
						images: config.images,
					})) ?? undefined;
			}

			// For SSH, env vars are passed in the stdin script, not locally
			customEnvVarsToPass = undefined;

			// CRITICAL: When using SSH, do NOT use shell execution
			// SSH needs direct stdin/stdout/stderr access for the script passthrough to work
			// Running SSH through a shell breaks stdin passthrough and the agent never gets the script
			useShell = false;
			shellToUse = undefined;

			logger.info(`SSH command built with stdin passthrough`, LOG_CONTEXT, {
				sessionId: config.sessionId,
				toolType: config.toolType,
				sshBinary: sshCommand.command,
				sshArgsCount: sshCommand.args.length,
				remoteCommand,
				remoteCwd: config.cwd,
				promptLength: config.prompt?.length,
				stdinScriptLength: sshCommand.stdinScript?.length,
				hasImages,
				imageCount: config.images?.length,
			});
		}
	}

	return {
		commandToSpawn,
		argsToSpawn,
		sshRemoteUsed,
		customEnvVarsToPass,
		sshStdinScript,
		sshRemoteCommand,
		useShell,
		shellToUse,
		codexAppServerSsh,
		remoteSteering,
	};
}
