import { BrowserWindow } from 'electron';
import Store from 'electron-store';
import * as os from 'os';
import * as path from 'path';
import { ProcessManager } from '../../../process-manager';
import { AgentDetector } from '../../../agents';
import { checkBinaryExists, checkCustomPath } from '../../../agents/path-prober';
import { withOpenCodeUserDenyRules } from '../../../agents/opencode-config';
import { resolveMaestroCliScriptPath } from '../../../cue/cue-cli-executor';
import {
	getActivePluginManager,
	isPluginsFeatureEnabled,
} from '../../../plugins/plugin-manager-singleton';
import { MCP_CONFIG_BY_AGENT } from '../../../../shared/plugins/mcp-agent-config';
import type { InteractiveReplayController } from '../../../agents/claude-interactive-replay';
import type { ProcessConfig as ProcessSpawnConfig } from '../../../process-manager/types';
import type { AgentConfigsData } from '../../../stores/types';
import { logger } from '../../../utils/logger';
import { isWindows } from '../../../../shared/platformDetection';
import { embedSystemPromptInPrompt } from '../../../../shared/embeddedSystemPrompt';
import {
	buildCallerIdentityEnv,
	withoutCallerIdentityEnv,
} from '../../../../shared/agentDelegation';
import { QUERY_USER_ENV_VAR } from '../../../../shared/webLogin';
import { getActingUser } from '../../../web-server/auth/acting-user';
import { noteTurnActor } from '../../../web-server/auth/turn-attribution';
import { REGEX_AI_SUFFIX } from '../../../constants';
import { addBreadcrumb } from '../../../utils/sentry';
import { isWebContentsAvailable } from '../../../utils/safe-send';
import { withEffortSupport } from '../../../agents/opencode-effort';
import { inheritedSpawnEnv, getContextWindowValue } from '../../../utils/agent-args';
import { requireProcessManager, requireDependency } from '../../../utils/ipcHandler';
import { getPrompt } from '../../../prompt-manager';
import { getWindowsShellForAgentExecution } from '../../../process-manager/utils/shellEscape';
import { buildChildProcessEnv } from '../../../process-manager/utils/envBuilder';
import { awaitSynopsisWriters } from '../../../process-manager/utils/synopsisWriterGate';
import { probeClaudeSlashCommandsCached } from '../../../agents/claude-slash-command-probe';
import { buildExpandedEnv } from '../../../../shared/pathUtils';
import type { SshRemoteConfig } from '../../../../shared/types';
import {
	getSshRemoteConfig,
	createSshRemoteStoreAdapter,
} from '../../../utils/ssh-remote-resolver';
import { sshUnresolvedRemoteMessage } from '../../../utils/ssh-spawn-wrapper';
import { MaestroSettings } from '../persistence';
import { getDefaultShell } from '../../../stores/defaults';
import { sanitizeClaudeTranscriptBeforeApiResume } from './claude-transcript-sanitize';
import { resolveClaudeSpawnContext } from './resolve-claude-spawn-context';
import { isMaestroPBinaryPath, type ClaudeSpawnEnvLayers } from '../../../agents/claudeSpawnCore';
import { applyLocalInteractiveSpawnDecision } from './apply-local-interactive-spawn';
import { assembleTurnArgs, type AssembleTurnArgsInput } from './assemble-turn-args';
import { persistClaudeInteractiveMode } from './persist-claude-interactive-mode';
import { spawnTurn } from './spawn-turn';
import { wrapSpawnForSsh } from './wrap-spawn-for-ssh';
import {
	primeOmpModelCatalog,
	computeOmpCatalogKey,
	buildOmpPrimeEnv,
} from '../../../agents/omp-model-catalog';
import type { SpawnProcessConfig } from './spawn-types';

const LOG_CONTEXT = '[ProcessManager]';

/** Dependencies injected into the `process:spawn` orchestration handler. */
export interface SpawnHandlerDependencies {
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	agentConfigsStore: Store<AgentConfigsData>;
	settingsStore: Store<MaestroSettings>;
	getMainWindow: () => BrowserWindow | null;
	safeSend?: (channel: string, ...args: unknown[]) => void;
	sessionsStore: Store<{ sessions: unknown[] }>;
	interactiveReplayController?: InteractiveReplayController<ProcessSpawnConfig>;
}

/**
 * The full env a local Windows agent is spawned with, so PATH covers every
 * binary location.
 *
 * The expanded env carries every INHERITED variable, and custom vars are applied
 * after the global shell layer. An inherited copy of a key the global layer sets
 * would therefore beat it, which no other platform does (and which sent the
 * API-resume sanitizer, keyed off the global CLAUDE_CONFIG_DIR, to a different
 * transcript than claude used). Drop those inherited copies so the global value
 * wins. PATH stays expanded.
 */
function expandWindowsAgentEnv(
	customEnvVars: Record<string, string> | undefined,
	globalShellEnvVars: Record<string, string>
): Record<string, string> {
	const explicitKeys = new Set(Object.keys(customEnvVars ?? {}).map((k) => k.toUpperCase()));
	const globalKeys = new Set(Object.keys(globalShellEnvVars).map((k) => k.toUpperCase()));
	return Object.fromEntries(
		Object.entries(buildExpandedEnv(customEnvVars)).filter(([key, value]) => {
			if (value === undefined) return false;
			const upper = key.toUpperCase();
			return upper === 'PATH' || explicitKeys.has(upper) || !globalKeys.has(upper);
		})
	) as Record<string, string>;
}

/**
 * Orchestrate a full agent/terminal spawn: resolve Claude mode, build args,
 * apply config overrides, wrap SSH, and delegate to ProcessManager.spawn().
 */
export async function handleProcessSpawn(
	config: SpawnProcessConfig,
	deps: SpawnHandlerDependencies
) {
	const {
		getProcessManager,
		getAgentDetector,
		agentConfigsStore,
		settingsStore,
		getMainWindow,
		safeSend,
	} = deps;

	const processManager = requireProcessManager(getProcessManager);
	const agentDetector = requireDependency(getAgentDetector, 'Agent detector');

	// Get agent definition to access config options and argument builders
	const agent = await agentDetector.getAgent(config.toolType);
	let invalidLocalCustomPath = false;
	if (config.sessionCustomPath && !config.sessionSshRemoteConfig?.enabled) {
		const requestedCustomPath = config.sessionCustomPath;
		const detection = await checkCustomPath(requestedCustomPath);
		if (detection.exists && detection.path) {
			config = { ...config, sessionCustomPath: detection.path };
			if (detection.path !== requestedCustomPath) {
				logger.info(`Resolved updated local custom path for ${config.toolType}`, LOG_CONTEXT, {
					requestedCustomPath,
					resolvedCustomPath: detection.path,
				});
			}
		} else {
			invalidLocalCustomPath = true;
			config = { ...config, sessionCustomPath: undefined };
			logger.warn(`Ignoring invalid local custom path for ${config.toolType}`, LOG_CONTEXT, {
				requestedCustomPath,
				fallbackPath: agent?.path || config.command,
			});
		}
	}
	// Use INFO level on Windows for better visibility in logs

	const logFn = isWindows() ? logger.info.bind(logger) : logger.debug.bind(logger);
	logFn(`Spawn config received`, LOG_CONTEXT, {
		platform: process.platform,
		configToolType: config.toolType,
		configCommand: config.command,
		agentId: agent?.id,
		agentCommand: agent?.command,
		agentPath: agent?.path,
		agentPathExtension: agent?.path ? require('path').extname(agent.path) : 'none',
		hasAgentSessionId: !!config.agentSessionId,
		hasPrompt: !!config.prompt,
		promptLength: config.prompt?.length,
		// On Windows, show prompt preview to help debug truncation issues
		promptPreview:
			config.prompt && isWindows()
				? {
						first50: config.prompt.substring(0, 50),
						last50: config.prompt.substring(Math.max(0, config.prompt.length - 50)),
						containsHash: config.prompt.includes('#'),
						containsNewline: config.prompt.includes('\n'),
					}
				: undefined,
		// SSH remote config logging
		hasSessionSshRemoteConfig: !!config.sessionSshRemoteConfig,
		sessionSshRemoteConfig: config.sessionSshRemoteConfig
			? {
					enabled: config.sessionSshRemoteConfig.enabled,
					remoteId: config.sessionSshRemoteConfig.remoteId,
					hasWorkingDirOverride: !!config.sessionSshRemoteConfig.workingDirOverride,
				}
			: null,
	});

	// The user opted this agent into a remote host. If that remote was
	// deleted or disabled, refuse the spawn up front: the local fallback
	// would run the agent on this machine against the REMOTE's cwd, and
	// nothing (session mode, token resolution) should be persisted for a
	// turn that never starts. Terminal tabs are always local here.
	if (
		config.toolType !== 'terminal' &&
		config.sessionSshRemoteConfig?.enabled &&
		!getSshRemoteConfig(createSshRemoteStoreAdapter(settingsStore), {
			sessionSshConfig: config.sessionSshRemoteConfig,
		}).config
	) {
		throw new Error(sshUnresolvedRemoteMessage(config.sessionSshRemoteConfig));
	}

	// Env layers the spawned process receives beyond its own custom vars:
	// the provider-level config (`agentConfigValues.customEnvVars`) and the
	// global Shell Configuration vars. Read once here because the Claude
	// config-dir lookups in resolveClaudeSpawnContext (spawn-mode resolution
	// and the API-resume sanitizer) must see the same env the child will, and
	// both layers are applied again at spawn further down.
	const allConfigs = agentConfigsStore.get('configs', {});
	const agentConfigValues = allConfigs[config.toolType] || {};
	const globalShellEnvVars = settingsStore.get('shellEnvVars', {}) as Record<string, string>;
	const claudeEnvLayers: ClaudeSpawnEnvLayers = {
		agentDefaultEnvVars: agent?.defaultEnvVars,
		globalShellEnvVars,
		agentCustomEnvVars: agentConfigValues.customEnvVars as Record<string, string> | undefined,
		sessionCustomEnvVars: config.sessionCustomEnvVars,
	};

	const claudeContext = await resolveClaudeSpawnContext(config, agent, {
		sessionsStore: deps.sessionsStore,
		settingsStore,
		envLayers: claudeEnvLayers,
	});
	const {
		baseSessionId,
		claudeResolvedMode,
		resolvedMaestroPBinPath,
		resolvedConfigDirKey,
		isSshEnabled,
	} = claudeContext;

	// ========================================================================
	// CLI arguments. Everything read here is fixed for the turn: a quota replay
	// may run minutes later and has to be the turn the user sent, not one built
	// from settings they changed since.
	// ========================================================================
	// Derive effective read-only state, honoring the legacy boolean flag only
	// when permissionMode wasn't explicitly set (back-compat for older configs).
	const hasExplicitPermissionMode = config.permissionMode !== undefined;
	const isReadOnly =
		config.permissionMode === 'readonly' ||
		(!hasExplicitPermissionMode && config.readOnlyMode === true);

	// The agent binary, before any TUI, shell or SSH transform further down.
	const agentBinary =
		config.sessionCustomPath ||
		(invalidLocalCustomPath ? agent?.path : undefined) ||
		config.command;
	const assembleInput: AssembleTurnArgsInput = {
		config,
		agent,
		claudeContext,
		overrides: await withEffortSupport(
			config.toolType,
			{ command: agentBinary, remote: isSshEnabled },
			{
				agentConfigValues,
				sessionCustomModel: config.sessionCustomModel,
				sessionCustomEffort: config.sessionCustomEffort,
				sessionCustomArgs: config.sessionCustomArgs,
				sessionCustomEnvVars: config.sessionCustomEnvVars,
				sessionCyberAccessProgram: config.sessionCyberAccessProgram,
				readOnlyMode: isReadOnly,
				inheritedEnv: inheritedSpawnEnv({ remote: isSshEnabled, globalShellEnvVars }),
			}
		),
		pluginToolCount:
			MCP_CONFIG_BY_AGENT[config.toolType]?.verified && isPluginsFeatureEnabled()
				? (getActivePluginManager()?.getContributions().tools?.length ?? 0)
				: 0,
		getMainWindow,
	};
	const assembled = await assembleTurnArgs(assembleInput);
	if (!assembled) return { success: false, pid: 0 };
	const { args: finalArgs, configResolution, systemPromptTempFile } = assembled;

	if (configResolution.modelSource === 'session' && config.sessionCustomModel) {
		logger.debug(`Using session-level model for ${config.toolType}`, LOG_CONTEXT, {
			model: config.sessionCustomModel,
		});
	}

	if (configResolution.customArgsSource !== 'none') {
		logger.debug(
			`Appending custom args for ${config.toolType} (${configResolution.customArgsSource}-level)`,
			LOG_CONTEXT
		);
	}

	// ========================================================================
	// Prompt delivery: argv vs stdin. Decided HERE, never by the caller.
	//
	// Windows spawns hand the prompt to the child over stdin instead of argv to
	// stay under the ~32K CreateProcess command-line limit. That is a property of
	// the machine that runs the CLI and of the CLI itself, so the renderer must
	// not decide it: a web-desktop client is a browser that can sit on a
	// completely different OS than the host (`window.maestro.platform` there is
	// derived from the browser's user agent), so a Windows browser driving a Linux
	// host used to request stdin delivery. Agents that only accept a positional
	// prompt then started with no prompt at all - omp emitted its session line and
	// exited 0, which left the tab holding an agent session id omp never persisted,
	// so every later turn failed to resume it too.
	// ========================================================================
	// An agent that has not declared the capability keeps its prompt in argv: an
	// over-long command line fails loudly at spawn, while stdin delivery to a CLI
	// that ignores stdin fails silently and poisons the tab's session id.
	const hostDeliversPromptViaStdin =
		isWindows() && !isSshEnabled && (agent?.capabilities?.supportsPromptViaStdin ?? false);
	const promptHasImages = !!config.images?.length;
	const supportsStreamJsonInput = agent?.capabilities?.supportsStreamJsonInput ?? false;
	const sendPromptViaStdin =
		hostDeliversPromptViaStdin && supportsStreamJsonInput && promptHasImages;
	const sendPromptViaStdinRaw =
		hostDeliversPromptViaStdin && (!supportsStreamJsonInput || !promptHasImages);

	// In read-only mode, apply agent-specific env var overrides to strip blanket
	// permission grants.
	let effectiveCustomEnvVars = configResolution.effectiveCustomEnvVars;
	if (isReadOnly && agent?.readOnlyEnvOverrides) {
		effectiveCustomEnvVars = {
			...(effectiveCustomEnvVars || {}),
			...agent.readOnlyEnvOverrides,
		};
	}
	// Keep the user's own OpenCode deny rules in force (#2265): Maestro's blanket
	// auto-approve would otherwise override every deny in their opencode.json.
	// Local only: an SSH spawn's OpenCode reads the remote host's config.
	if (
		config.toolType === 'opencode' &&
		effectiveCustomEnvVars &&
		!config.sessionSshRemoteConfig?.enabled
	) {
		effectiveCustomEnvVars = await withOpenCodeUserDenyRules(
			effectiveCustomEnvVars,
			config.cwd,
			globalShellEnvVars
		);
	}
	if (configResolution.customEnvSource !== 'none' && effectiveCustomEnvVars) {
		logger.debug(
			`Custom env vars configured for ${config.toolType} (${configResolution.customEnvSource}-level)`,
			LOG_CONTEXT,
			{ keys: Object.keys(effectiveCustomEnvVars) }
		);
	}

	// Pianola manager agent: expose the bundled maestro-cli to the agent's
	// Bash (via MAESTRO_CLI_JS) so it can orchestrate other agents - list,
	// create, dispatch, watch, and set rules - without any PATH assumptions,
	// and tell it its own id (MAESTRO_AGENT_ID) so it never acts on itself.
	// Injected into effectiveCustomEnvVars so it flows through both the local
	// and SSH env-merge paths below.
	const isPianolaSession = (
		deps.sessionsStore.get('sessions', []) as Array<{ id?: string; isPianola?: boolean }>
	).some((s) => s?.id === baseSessionId && s?.isPianola === true);
	if (isPianolaSession) {
		effectiveCustomEnvVars = {
			...(effectiveCustomEnvVars || {}),
			MAESTRO_CLI_JS: resolveMaestroCliScriptPath(),
			MAESTRO_AGENT_ID: baseSessionId,
		};
	}

	// Tell the agent's shell who it is, so a `maestro-cli dispatch` or `ask` it
	// runs can be marked in its own transcript (see shared/agentDelegation.ts).
	// Same injection point as Pianola's id, for the same reason: it has to reach
	// both the local and the SSH env-merge paths. A terminal is a shell the user
	// drives, not an agent turn, so it is never stamped.
	if (config.toolType !== 'terminal') {
		effectiveCustomEnvVars = {
			...(effectiveCustomEnvVars || {}),
			...buildCallerIdentityEnv(baseSessionId, config.tabId),
		};

		// Who asked for this turn, when the spawn came from a logged-in browser.
		// This is the ONLY point where the answer is in scope: the History entry
		// and the stats row for the turn are written later by the DESKTOP
		// renderer's exit listener, which owns one-shot turn effects, and by
		// then no acting user exists. So note it here keyed by agent + tab and
		// let those handlers look it up (see web-server/auth/turn-attribution).
		// A desktop-started spawn passes `undefined`, which CLEARS the entry -
		// deliberately, so a phone's earlier turn is never credited to a later
		// one typed at the keyboard. A terminal is a shell the user drives, not
		// an agent turn, so it is neither noted nor stamped.
		const actingUser = getActingUser();
		noteTurnActor(baseSessionId, config.tabId, actingUser);
		if (actingUser) {
			// Same injection point as the caller identity above, for the same
			// reason: it has to reach both the local and the SSH env-merge paths.
			effectiveCustomEnvVars = {
				...effectiveCustomEnvVars,
				[QUERY_USER_ENV_VAR]: actingUser.username,
			};
		}
	}

	// The env this turn runs under, whichever token source it runs on.
	const turnEnvVars = effectiveCustomEnvVars;
	if (Object.keys(assembled.mcpEnvVars).length > 0) {
		effectiveCustomEnvVars = { ...effectiveCustomEnvVars, ...assembled.mcpEnvVars };
	}

	// ========================================================================
	// System prompt fallback: assembleTurnArgs() already passed it by flag to the
	// agents that support one; the rest get it embedded in the user prompt.
	//
	// Resume behavior: for agents WITHOUT native --append-system-prompt support,
	// the fallback path embeds the system prompt into the first user turn. That
	// turn is preserved in the agent's session transcript, so on resume we skip
	// re-embedding to avoid polluting every subsequent user message with the
	// full system prompt (which would be redundant context and waste tokens).
	// Agents with native support re-send per invocation - that flag is metadata,
	// not conversation content, and some agents (e.g. Claude Code) require it
	// every turn because it isn't persisted into the session transcript.
	// ========================================================================
	let effectivePrompt = config.prompt;
	const isResume = !!config.agentSessionId;
	if (config.appendSystemPrompt && !agent?.capabilities?.supportsAppendSystemPrompt) {
		if (isResume) {
			// Resume path for agents without native --append-system-prompt:
			// the system prompt was embedded in the first user turn at initial
			// spawn and is preserved in the agent's session transcript. Skip
			// re-embedding to avoid polluting every subsequent user message.
			logger.debug(
				'Skipping system prompt re-injection on resume (already in transcript)',
				LOG_CONTEXT,
				{
					agentId: agent?.id,
					systemPromptLength: config.appendSystemPrompt.length,
				}
			);
		} else if (effectivePrompt) {
			// Fallback: embed system prompt in user message. The envelope is
			// built by the shared helper because the transcript renderer has
			// to take it back apart again when a tab is hydrated from disk
			// (see src/shared/embeddedSystemPrompt.ts).
			effectivePrompt = embedSystemPromptInPrompt(config.appendSystemPrompt, effectivePrompt);
			logger.debug('Embedding system prompt in user message (fallback)', LOG_CONTEXT, {
				agentId: agent?.id,
				systemPromptLength: config.appendSystemPrompt.length,
			});
		} else {
			// No user message to embed into - send system prompt as sole content
			effectivePrompt = config.appendSystemPrompt;
			logger.warn(
				'appendSystemPrompt provided without a user prompt; using as sole prompt',
				LOG_CONTEXT,
				{
					agentId: agent?.id,
					systemPromptLength: config.appendSystemPrompt.length,
				}
			);
		}
	}

	// Copilot-CLI batch-mode preamble.
	//
	// Copilot's `-p` mode auto-flips into autopilot, where the model ends
	// each run by calling the `task_complete` tool. The built-in autopilot
	// system prompt biases the model toward calling that tool *early*,
	// which manifests in Maestro as "the turn came back to me but the
	// task wasn't actually done". The remedy isn't a CLI flag - it's a
	// user-message preamble injected on every batch invocation that
	// pushes back on premature completion and instructs the model to
	// put its real conclusion in `task_complete.summary` (which is what
	// CopilotShutdownWaiter.readCopilotFinalAnswer surfaces to the user).
	//
	// Repeated every turn intentionally: each batch spawn is a fresh
	// Copilot process with its own system prompt reload, and the
	// preamble has to ride in the user prompt to be in-context for
	// that turn's reasoning. The text is user-editable via Maestro
	// Prompts (`copilot-preamble`); an empty customization disables it.
	if (agent?.id === 'copilot-cli' && effectivePrompt) {
		try {
			const preamble = getPrompt('copilot-preamble').trim();
			if (preamble) {
				effectivePrompt = `${preamble}\n\n${effectivePrompt}`;
				logger.debug('Prepended copilot-preamble to user prompt', LOG_CONTEXT, {
					preambleLength: preamble.length,
				});
			}
		} catch (err) {
			// Prompt not loaded yet (initializePrompts not called) - skip silently.
			// This path is hit by tests that stub the IPC handler without bootstrapping
			// prompts. Production code always runs initializePrompts() at app start.
			logger.debug('copilot-preamble unavailable; skipping injection', LOG_CONTEXT, {
				error: String(err),
			});
		}
	}

	// If no shell is specified and this is a terminal session, use the default shell from settings
	// For terminal sessions, we also load custom shell path, args, and env vars
	let shellToUse =
		config.shell ||
		(config.toolType === 'terminal'
			? settingsStore.get('defaultShell', getDefaultShell())
			: undefined);
	let shellArgsStr: string | undefined;

	// Load global shell environment variables for ALL process types (terminals and agents)
	//
	// IMPORTANT: These are the user-defined global env vars from Settings → General → Shell Configuration.
	// They apply to BOTH terminal sessions AND agent processes. This allows users to set API keys,
	// proxy settings, and other environment variables once and have them apply everywhere.
	//
	// Precedence order (highest to lowest):
	// 1. Session-level overrides (config.sessionCustomEnvVars)
	// 2. Global vars (shellEnvVars from Settings) - loaded here
	// 3. Process defaults (with Electron/IDE vars stripped for agents)
	//
	// The actual merging happens in buildChildProcessEnv() or buildPtyTerminalEnv().
	// (`globalShellEnvVars` itself is read before resolveClaudeSpawnContext above.)

	// Debug logging when global env vars are configured
	if (Object.keys(globalShellEnvVars).length > 0) {
		logger.debug(
			`Applying ${Object.keys(globalShellEnvVars).length} global environment variables to ${config.toolType}`,
			LOG_CONTEXT,
			{
				sessionId: config.sessionId,
				toolType: config.toolType,
				globalEnvVarKeys: Object.keys(globalShellEnvVars).join(', '),
			}
		);
	}

	if (config.toolType === 'terminal') {
		// Custom shell path overrides the detected/selected shell path
		const customShellPath = settingsStore.get('customShellPath', '');
		if (customShellPath && customShellPath.trim()) {
			shellToUse = customShellPath.trim();
			logger.debug('Using custom shell path for terminal', LOG_CONTEXT, { customShellPath });
		}
		// Load additional shell args (env vars are loaded globally for both terminals and agents)
		shellArgsStr = settingsStore.get('shellArgs', '');
	}

	// Extract session ID from args for logging (supports both --resume and --session flags)
	const resumeArgIndex = finalArgs.indexOf('--resume');
	const sessionArgIndex = finalArgs.indexOf('--session');
	const agentSessionId =
		resumeArgIndex !== -1
			? finalArgs[resumeArgIndex + 1]
			: sessionArgIndex !== -1
				? finalArgs[sessionArgIndex + 1]
				: config.agentSessionId;

	// Redact system prompt content from logged args (can be large and sensitive)
	const appendPromptIdx = finalArgs.indexOf('--append-system-prompt');
	const argsToLog =
		appendPromptIdx !== -1
			? [
					...finalArgs.slice(0, appendPromptIdx + 1),
					`<${finalArgs[appendPromptIdx + 1]?.length ?? 0} chars>`,
					...finalArgs.slice(appendPromptIdx + 2),
				]
			: finalArgs;

	logger.info(`Spawning process: ${config.command}`, LOG_CONTEXT, {
		sessionId: config.sessionId,
		toolType: config.toolType,
		cwd: config.cwd,
		command: config.command,
		fullCommand: `${config.command} ${argsToLog.join(' ')}`,
		args: argsToLog,
		requiresPty: agent?.requiresPty || false,
		shell: shellToUse,
		...(agentSessionId && { agentSessionId }),
		...(config.readOnlyMode && { readOnlyMode: true }),
		...(config.yoloMode && { yoloMode: true }),
		...(config.permissionMode && { permissionMode: config.permissionMode }),
		...(config.modelId && { modelId: config.modelId }),
		...(config.prompt && {
			prompt: config.prompt.length > 500 ? config.prompt.substring(0, 500) + '...' : config.prompt,
		}),
		...(config.appendSystemPrompt && {
			systemPromptDelivery: agent?.capabilities?.supportsAppendSystemPrompt
				? systemPromptTempFile
					? 'file'
					: 'cli-arg'
				: 'embedded',
			...(systemPromptTempFile && { systemPromptFile: systemPromptTempFile }),
			effectivePromptLength: effectivePrompt?.length ?? 0,
		}),
	});

	// Add breadcrumb for crash diagnostics (MAESTRO-5A/4Y)
	await addBreadcrumb('agent', `Spawn: ${config.toolType}`, {
		sessionId: config.sessionId,
		toolType: config.toolType,
		command: config.command,
		hasPrompt: !!config.prompt,
	});

	// Get contextWindow: session-level override takes priority over agent-level config
	// Falls back to the agent's configOptions default (e.g., 400000 for Codex, 128000 for OpenCode)
	const contextWindow = getContextWindowValue(
		agent,
		agentConfigValues,
		config.sessionCustomContextWindow
	);

	// ========================================================================
	// Command Resolution: Apply session-level custom path override if set
	// This allows users to override the detected agent path per-session
	//
	// NEW: Always use shell execution for agent processes on Windows (except SSH),
	// so PATH and other environment variables are available. This ensures cross-platform
	// compatibility and correct agent behavior.
	// ========================================================================
	let commandToSpawn = agentBinary;
	let argsToSpawn = finalArgs;
	let useShell = false;
	let sshRemoteUsed: SshRemoteConfig | null = null;
	let customEnvVarsToPass: Record<string, string> | undefined = effectiveCustomEnvVars;

	const interactiveSpawn = applyLocalInteractiveSpawnDecision({
		config,
		agent,
		claudeContext,
		commandToSpawn,
		argsToSpawn,
		customEnvVarsToPass,
	});
	({ commandToSpawn, argsToSpawn, customEnvVarsToPass } = interactiveSpawn);
	const interactiveClaudeBinPath = interactiveSpawn.claudeBinPath;

	persistClaudeInteractiveMode(config, claudeContext, {
		sessionsStore: deps.sessionsStore,
		safeSend,
		getMainWindow,
	});

	if (config.sessionCustomPath) {
		logger.debug(`Using session-level custom path for ${config.toolType}`, LOG_CONTEXT, {
			customPath: config.sessionCustomPath,
			originalCommand: config.command,
		});
	}

	// On Windows (except SSH), always use shell execution for agents
	// This avoids cmd.exe command line length limits (~8191 chars) which can cause
	// "Die Befehlszeile ist zu lang" errors with long prompts
	const isLocalWindows = isWindows() && !config.sessionSshRemoteConfig?.enabled;
	if (isLocalWindows) {
		customEnvVarsToPass = expandWindowsAgentEnv(customEnvVarsToPass, globalShellEnvVars);

		// Get the preferred shell for Windows (custom -> current -> PowerShell)
		// PowerShell is preferred over cmd.exe to avoid command line length limits
		const customShellPath = settingsStore.get('customShellPath', '') as string;
		const shellConfig = getWindowsShellForAgentExecution({
			customShellPath,
			currentShell: shellToUse,
		});
		shellToUse = shellConfig.shell;
		useShell = shellConfig.useShell;

		logger.info(`Forcing shell execution for agent on Windows for PATH access`, LOG_CONTEXT, {
			agentId: agent?.id,
			command: commandToSpawn,
			args: argsToSpawn,
			shell: shellToUse,
			shellSource: shellConfig.source,
		});
	}

	const sshWrap = await wrapSpawnForSsh({
		config,
		agent,
		claudeContext,
		commandToSpawn,
		argsToSpawn,
		headlessArgs: finalArgs,
		customEnvVarsToPass,
		effectiveCustomEnvVars,
		effectivePrompt,
		globalShellEnvVars,
		useShell,
		shellToUse,
		settingsStore,
	});
	const sshStdinScript = sshWrap.sshStdinScript;
	const sshRemoteCommand = sshWrap.sshRemoteCommand;
	commandToSpawn = sshWrap.commandToSpawn;
	argsToSpawn = sshWrap.argsToSpawn;
	sshRemoteUsed = sshWrap.sshRemoteUsed;
	customEnvVarsToPass = sshWrap.customEnvVarsToPass;
	useShell = sshWrap.useShell;
	shellToUse = sshWrap.shellToUse;

	// Debug logging for shell configuration
	logger.info(`Shell configuration before spawn`, LOG_CONTEXT, {
		sessionId: config.sessionId,
		useShell,
		shellToUse,
		isWindows: isWindows(),
		isSshCommand: !!sshRemoteUsed,
		globalEnvVarsCount: Object.keys(globalShellEnvVars).length,
	});

	// For local (non-SSH) spawns, prepend the parent dir of the binary
	// we're actually about to spawn to PATH. Covers npm-style script
	// agents (codex, claude, etc.) installed alongside a non-standard
	// `node` that's outside our hardcoded version-manager paths -
	// the script's `#!/usr/bin/env node` shebang needs that node on
	// PATH. SSH path is built separately on the remote and must not
	// inherit any local directories.
	//
	// Prefer the session's effective custom path over the detected
	// agent path: if the user overrode the binary, the co-located
	// runtime belongs to *that* dir, not the auto-detected one.
	// Skip non-absolute paths so `path.dirname("codex")` doesn't
	// inject "." into PATH (which would let a binary in cwd shadow
	// system tools).
	const localSpawnBinaryPath = !sshRemoteUsed ? config.sessionCustomPath || agent?.path : undefined;
	const localAgentBinDir =
		localSpawnBinaryPath && path.isAbsolute(localSpawnBinaryPath)
			? path.dirname(localSpawnBinaryPath)
			: undefined;

	// Warm the omp model -> context-window catalog for local runs so the first
	// turn's usage can resolve the model's real window (e.g. opus 1M) rather than
	// the static fallback. Keyed to this binary + env overrides so one config's
	// catalog is never served to another (see computeOmpCatalogKey). SSH remotes
	// are skipped (their catalog may differ) and fall back to the configured window.
	let ompModelCatalogKey: string | undefined;
	// Set only when the prime outran the spawn cap: the spawn continues without a
	// catalog, so the first turn emits the fallback window and we push a corrected
	// one once this settles (see below, after the process exists).
	let ompLatePrime: Promise<void> | undefined;
	if (config.toolType === 'omp' && !sshRemoteUsed) {
		// The prime needs an ABSOLUTE binary path (buildOmpPrimeEnv prepends its
		// dirname, and the catalog key must identify one binary). A bare or
		// relative path used to skip the whole block silently, which left
		// ompModelCatalogKey undefined and latched the 200k fallback for the life
		// of the process. Resolve it instead, reusing the same probes detection
		// uses (they already cover ~/.bun/bin), and warn if it still cannot be.
		let ompPrimeBinaryPath =
			localSpawnBinaryPath && path.isAbsolute(localSpawnBinaryPath)
				? localSpawnBinaryPath
				: undefined;
		if (!ompPrimeBinaryPath) {
			const relativeDetection = localSpawnBinaryPath
				? await checkCustomPath(localSpawnBinaryPath)
				: undefined;
			if (relativeDetection?.exists && relativeDetection.path) {
				ompPrimeBinaryPath = relativeDetection.path;
			} else {
				const probed = await checkBinaryExists(agent?.binaryName || localSpawnBinaryPath || 'omp');
				if (probed.exists && probed.path && path.isAbsolute(probed.path)) {
					ompPrimeBinaryPath = probed.path;
				}
			}
		}

		if (!ompPrimeBinaryPath) {
			logger.warn(`Skipped omp model catalog prime: no absolute binary path`, LOG_CONTEXT, {
				sessionId: config.sessionId,
				sessionCustomPath: config.sessionCustomPath,
				agentPath: agent?.path,
				binaryName: agent?.binaryName,
			});
		} else {
			// Identity uses the session's stable custom env overrides (not the
			// platform-expanded `customEnvVarsToPass`, which on Windows is the whole
			// env) so the same logical config maps to one catalog across platforms and
			// matches the detector's default-identity warm-up. The caller identity is
			// dropped for the same reason: it names the agent, not its configuration.
			ompModelCatalogKey = computeOmpCatalogKey(
				ompPrimeBinaryPath,
				withoutCallerIdentityEnv(effectiveCustomEnvVars)
			);
			// Bounded await: block the spawn only briefly so the first turn resolves
			// correctly on a warm/fast catalog, and proceed (letting the prime finish
			// in the background for later turns) when it is slow or fails.
			const OMP_PRIME_SPAWN_CAP_MS = 3500;
			// Prime with the platform-expanded env (mirroring the Windows agent path
			// above) so the bun-based `omp` binary resolves in a packaged app: packaged
			// Electron apps do not inherit the shell PATH, so a raw `process.env` lacks
			// user-local bin dirs like `~/.bun/bin`. buildOmpPrimeEnv also prepends the
			// binary's own dir so a co-located runtime is found first, and the detector's
			// warm-up shares it so both prime sites build an identical env.
			const primeEnv = buildOmpPrimeEnv(ompPrimeBinaryPath, customEnvVarsToPass);
			const primeStartedAt = Date.now();
			// retryFailedPrime: a user starting an agent must get a fresh attempt
			// rather than inheriting a negative-cached failure (e.g. from a cold
			// packaged start) that would pin the fallback window for 5 minutes.
			const prime = primeOmpModelCatalog(ompPrimeBinaryPath, primeEnv, ompModelCatalogKey, {
				retryFailedPrime: true,
			});
			const primeExceededCap = await Promise.race([
				prime.then(() => false),
				new Promise<boolean>((resolve) => setTimeout(() => resolve(true), OMP_PRIME_SPAWN_CAP_MS)),
			]);
			if (primeExceededCap) {
				// Makes the cold-start theory checkable in the packaged app's log:
				// the first turn will show the fallback window until the prime lands.
				logger.warn(`omp prime exceeded spawn cap, continuing in background`, LOG_CONTEXT, {
					sessionId: config.sessionId,
					command: ompPrimeBinaryPath,
					elapsedMs: Date.now() - primeStartedAt,
					capMs: OMP_PRIME_SPAWN_CAP_MS,
				});
				ompLatePrime = prime;
			}
		}
	}

	// A background synopsis may still be writing the provider session this
	// spawn resumes. Two writers on one session fail the turn on Codex and
	// interleave the transcript on Claude, so wait it out (see the helper).
	if (agentSessionId) {
		const gate = await awaitSynopsisWriters(processManager, agentSessionId);
		if (gate.waitedFor.length > 0) {
			logger.info('Spawn waited for a synopsis writing the same provider session', LOG_CONTEXT, {
				sessionId: config.sessionId,
				agentSessionId,
				waitedFor: gate.waitedFor,
				killed: gate.killed,
				elapsedMs: gate.elapsedMs,
			});
		}
	}

	const spawnConfig: ProcessSpawnConfig = {
		...config,
		command: commandToSpawn,
		args: argsToSpawn,
		// When using SSH, use user's home directory as local cwd
		// The remote working directory is embedded in the SSH stdin script
		// This fixes ENOENT errors when session.cwd is a remote-only path
		cwd: sshRemoteUsed ? os.homedir() : config.cwd,
		// When using SSH, disable PTY (SSH provides its own terminal handling)
		requiresPty: sshRemoteUsed ? false : agent?.requiresPty,
		// For SSH, prompt is included in the stdin script, not passed separately
		// For local execution, pass prompt (with system prompt embedded for non-append-system-prompt agents)
		prompt: sshRemoteUsed ? undefined : effectivePrompt,
		// Host-authoritative (see above): overrides whatever the caller sent.
		sendPromptViaStdin,
		sendPromptViaStdinRaw,
		shell: shellToUse,
		runInShell: useShell,
		shellArgs: shellArgsStr, // Shell-specific CLI args (for terminal sessions)
		shellEnvVars: globalShellEnvVars, // Global shell env vars (for both terminals and agents)
		contextWindow, // Pass configured context window to process manager
		ompModelCatalogKey, // Identity for the omp model catalog (local omp only)
		// When using SSH, env vars are passed in the stdin script, not locally
		customEnvVars: customEnvVarsToPass,
		imageArgs: agent?.imageArgs, // Function to build image CLI args (for Codex, OpenCode)
		imagePromptBuilder: agent?.imagePromptBuilder, // Function to embed image refs into prompts (for Copilot)
		promptArgs: agent?.promptArgs, // Function to build prompt args (e.g., ['-p', prompt] for OpenCode)
		noPromptSeparator: agent?.noPromptSeparator, // Some agents don't support '--' before prompt
		// Stats tracking: use cwd as projectPath if not explicitly provided
		projectPath: config.cwd,
		// SSH remote context (for SSH-specific error messages)
		sshRemoteId: sshRemoteUsed?.id,
		sshRemoteHost: sshRemoteUsed?.host,
		// SSH stdin script - the entire command is sent via stdin to /bin/bash on remote
		sshStdinScript,
		// Human-readable remote agent invocation (shown in Process Details)
		sshRemoteCommand,
		// Extra dirs to prepend to spawn PATH (local non-SSH only)
		extraPathDirs: localAgentBinDir ? [localAgentBinDir] : undefined,
	};
	const result = spawnTurn(processManager, spawnConfig);

	// The prime outran the spawn cap, so the process started without a usable
	// catalog and its first usage event carries the 200k fallback. Close the loop:
	// when the prime lands, re-emit that turn's usage with the real window instead
	// of leaving the gauge wrong until the next turn. Attached AFTER spawn so the
	// managed process exists; the push itself no-ops if it already exited.
	if (ompLatePrime && ompModelCatalogKey) {
		const latePrimeCatalogKey = ompModelCatalogKey;
		void ompLatePrime
			.then(() => {
				processManager.pushResolvedOmpContextWindow(config.sessionId, latePrimeCatalogKey);
			})
			.catch(() => {
				// primeOmpModelCatalog already warn-logs its own failures.
			});
	}

	// Report what actually happened. This used to log success
	// unconditionally, so a refused spawn (pid -1) read as a healthy one
	// and the real reason had to be dug out of the ProcessManager line
	// above it.
	logger[result.success ? 'info' : 'error'](
		result.success ? `Process spawned successfully` : `Process spawn failed`,
		LOG_CONTEXT,
		{
			sessionId: config.sessionId,
			pid: result.pid,
			...(sshRemoteUsed && {
				sshRemoteId: sshRemoteUsed.id,
				sshRemoteName: sshRemoteUsed.name,
			}),
		}
	);

	// A `claude --print` turn names the folder's slash commands in its init
	// event; a maestro-p turn drives the TUI, which names none. Probe for them
	// (cached, so once per folder in a while, not once per turn) and hand them
	// to the renderer on the same channel the init event uses. Local only: the
	// probe would run this machine's claude, not the remote host's.
	if (interactiveClaudeBinPath && !sshRemoteUsed && safeSend) {
		// The probe runs claude itself, never maestro-p driving claude, so the
		// wrapper's pointer is stripped from the FINAL env: it can arrive through
		// the user's custom vars or be inherited from whatever launched Maestro.
		const probeEnv = buildChildProcessEnv(customEnvVarsToPass, false, globalShellEnvVars);
		delete probeEnv.MAESTRO_CLAUDE_BIN;
		void probeClaudeSlashCommandsCached(interactiveClaudeBinPath, config.cwd, probeEnv).then(
			(commands) => {
				if (commands && commands.length > 0) {
					safeSend('process:slash-commands', config.sessionId, commands);
				}
			}
		);
	}

	// Arm the interactive-mode replay controller when this turn ran
	// through maestro-p. If the wrapper exits with code 2 (Max-plan
	// quota hit mid-turn), the controller re-spawns the same prompt
	// under `claude --print` so the user sees one continuous response
	// after a single visible mode switch. A refused spawn emits no exit, so
	// arming it would leave this prompt waiting on some other turn's exit.
	if (
		result.success &&
		claudeResolvedMode === 'interactive' &&
		resolvedMaestroPBinPath &&
		resolvedConfigDirKey &&
		deps.interactiveReplayController &&
		agent
	) {
		// maestro-p's claude, so the rerun is the same binary. Only a setup whose
		// every path points at maestro-p leaves that name here.
		const headlessCommand =
			interactiveClaudeBinPath && !isMaestroPBinaryPath(interactiveClaudeBinPath)
				? interactiveClaudeBinPath
				: (agent.apiCommand ?? 'claude');

		deps.interactiveReplayController.registerInteractiveReplay(config.sessionId, {
			configDirKey: resolvedConfigDirKey,
			prompt: config.prompt ?? '',
			buildApiSpawnConfig: async (): Promise<ProcessSpawnConfig | null> => {
				// Pull the freshest agentSessionId for this session/tab off the
				// sessions store - maestro-p's session-id watcher may have stamped
				// one between spawn and exit.
				let freshAgentSessionId: string | undefined = config.agentSessionId;
				try {
					const sessions = deps.sessionsStore.get('sessions', []) as Array<{
						id?: string;
						aiTabs?: Array<{ id?: string; agentSessionId?: string | null }>;
					}>;
					// Same compound-id caveat as the token-mode lookup above: the
					// replay config carries the `{agentId}-ai-{tabId}` spawn id, but
					// sessions are keyed by the bare agent id. Strip the suffix or the
					// owner lookup misses and we never pick up the fresh agentSessionId.
					const ownerSessionId = config.sessionId.replace(REGEX_AI_SUFFIX, '');
					const ownerSession = sessions.find((s) => s?.id === ownerSessionId);
					const targetTab = ownerSession?.aiTabs?.find((t) => t?.id === config.tabId);
					if (targetTab?.agentSessionId) {
						freshAgentSessionId = targetTab.agentSessionId;
					}
				} catch {
					// Best-effort: stale agentSessionId is fine; resume will fall back to a new session.
				}

				// Sanitize the transcript we're about to `--resume` before the API
				// turn re-sends it (see helper for the full thinking-block 400
				// rationale). Best-effort: a failure must not abort the replay.
				if (freshAgentSessionId) {
					await sanitizeClaudeTranscriptBeforeApiResume({
						configDirKey: resolvedConfigDirKey,
						cwd: config.cwd,
						agentSessionId: freshAgentSessionId,
						sessionId: config.sessionId,
					});
				}

				const replay = await assembleTurnArgs({
					...assembleInput,
					config: { ...config, agentSessionId: freshAgentSessionId },
					claudeContext: {
						...claudeContext,
						claudeResolvedMode: 'api',
						resolvedMaestroPBinPath: null,
					},
				});
				if (!replay) return null;

				// Built from the turn's env, not the spawned one: that carries what
				// maestro-p needs (Electron as Node, its claude pointer).
				const replayEnv = { ...turnEnvVars, ...replay.mcpEnvVars };
				const customEnvVars = isLocalWindows
					? expandWindowsAgentEnv(replayEnv, globalShellEnvVars)
					: replayEnv;
				delete customEnvVars.MAESTRO_CLAUDE_BIN;

				// The original spawn with the token source swapped. Anything else that
				// spawn carries (images, stdin delivery, shell, PATH) comes along.
				return {
					...spawnConfig,
					command: headlessCommand,
					args: replay.args,
					customEnvVars,
					agentSessionId: freshAgentSessionId,
				};
			},
		});
	}

	// Temp file cleanup is scheduled at creation time (30s safety net)
	// so it's cleaned up even if spawn fails above.

	// Emit SSH remote status event for renderer to update session state
	// This is emitted for all spawns (sshRemote will be null for local execution)
	const sshRemoteInfo = sshRemoteUsed
		? {
				id: sshRemoteUsed.id,
				name: sshRemoteUsed.name,
				host: sshRemoteUsed.host,
			}
		: null;
	if (safeSend) {
		safeSend('process:ssh-remote', config.sessionId, sshRemoteInfo);
	} else {
		const mainWindow = getMainWindow();
		if (isWebContentsAvailable(mainWindow)) {
			mainWindow.webContents.send('process:ssh-remote', config.sessionId, sshRemoteInfo);
		}
	}

	// Return spawn result with SSH remote info if used
	return {
		...result,
		sshRemote: sshRemoteUsed
			? {
					id: sshRemoteUsed.id,
					name: sshRemoteUsed.name,
					host: sshRemoteUsed.host,
				}
			: undefined,
	};
}
