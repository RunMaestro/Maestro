import { app, type BrowserWindow } from 'electron';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AgentConfig } from '../../../agents/definitions';
import { resolveMaestroCliScriptPath } from '../../../cue/cue-cli-executor';
import { preparePermissionRelayArgs } from '../../../permission-relay';
import { isWindows } from '../../../../shared/platformDetection';
import {
	buildMcpInjection,
	MCP_CONFIG_BY_AGENT,
} from '../../../../shared/plugins/mcp-agent-config';
import { applyAgentConfigOverrides, buildAgentArgs } from '../../../utils/agent-args';
import { logger } from '../../../utils/logger';
import { isWebContentsAvailable } from '../../../utils/safe-send';
import { captureException } from '../../../utils/sentry';
import type { ClaudeSpawnContext } from './resolve-claude-spawn-context';
import type { SpawnProcessConfig } from './spawn-types';

const LOG_CONTEXT = '[ProcessManager]';

export interface AssembleTurnArgsInput {
	/** The turn as it was sent. Its `agentSessionId` is the session to resume. */
	config: SpawnProcessConfig;
	agent: AgentConfig | null;
	/** The token source to assemble for: maestro-p's TUI or `claude --print`. */
	claudeContext: Pick<
		ClaudeSpawnContext,
		| 'isClaudeCode'
		| 'isSshEnabled'
		| 'baseSessionId'
		| 'claudeResolvedMode'
		| 'resolvedMaestroPBinPath'
	>;
	/** Model, effort, custom args and env, read once when the turn was sent. */
	overrides: Parameters<typeof applyAgentConfigOverrides>[2];
	/** Plugin tools registered when the turn was sent. */
	pluginToolCount: number;
	getMainWindow: () => BrowserWindow | null;
}

export interface AssembledTurnArgs {
	/** Headless arg list, before any maestro-p or SSH transform. */
	args: string[];
	configResolution: ReturnType<typeof applyAgentConfigOverrides>;
	/** Env the MCP bridge needs on top of the turn's own. */
	mcpEnvVars: Record<string, string>;
	/** Temp file carrying the system prompt (Windows local only). */
	systemPromptTempFile: string | undefined;
}

/**
 * Build every CLI argument of one agent turn.
 *
 * The first spawn and the quota replay (`claude --print` after maestro-p exits
 * 2) both come through here. The replay used to rebuild the list by hand and
 * lost the model, effort, custom args, permission relay and system prompt, so
 * an argument added anywhere else will be missing from replays again.
 *
 * Call it once per process, never reuse a result: the MCP config, relay config
 * and system prompt files it writes are deleted on a timer or when the process
 * exits, and the relay token is bound to a single spawn.
 *
 * Returns null, after telling the user why, when the turn cannot start.
 */
export async function assembleTurnArgs(
	input: AssembleTurnArgsInput
): Promise<AssembledTurnArgs | null> {
	const { config, agent, overrides, pluginToolCount, getMainWindow } = input;
	const { isClaudeCode, isSshEnabled, baseSessionId, claudeResolvedMode, resolvedMaestroPBinPath } =
		input.claudeContext;

	const baseArgs = buildAgentArgs(agent, {
		baseArgs: config.args,
		prompt: config.prompt,
		cwd: config.cwd,
		readOnlyMode: config.readOnlyMode,
		modelId: config.modelId,
		yoloMode: config.yoloMode,
		permissionMode: config.permissionMode,
		agentSessionId: config.agentSessionId,
		additionalDirectories: config.sessionAdditionalDirectories,
	});

	// Session-level overrides take precedence over agent-level config.
	const configResolution = applyAgentConfigOverrides(agent, baseArgs, overrides);
	let finalArgs = configResolution.args;
	let mcpEnvVars: Record<string, string> = {};

	// MCP plugin-tool bridge: when the plugins feature is on, this agent
	// supports a verified ephemeral MCP config, and at least one plugin tool
	// is registered, point the agent at `maestro-cli mcp serve` so its model
	// can call plugin tools (each call risk-gated in the app). Local spawns
	// only - the bridge reaches the app over a localhost WebSocket + discovery
	// file an SSH-remote agent cannot see. Best-guess (unverified) agents are
	// intentionally skipped to avoid breaking their startup with a wrong shape.
	const mcpCap = MCP_CONFIG_BY_AGENT[config.toolType];
	if (
		mcpCap?.verified &&
		pluginToolCount > 0 &&
		!isSshEnabled &&
		// Skip the electron-as-node interactive path (claude maestro-p): there
		// argv[0] is a script path, so prepending global flags ahead of it would
		// make Node reject the launch. API-mode/codex spawn the agent binary
		// directly, where leading flags are valid.
		!(claudeResolvedMode === 'interactive' && resolvedMaestroPBinPath)
	) {
		const mcpSpec = {
			command: process.execPath,
			args: [resolveMaestroCliScriptPath(), 'mcp', 'serve', '--tab', baseSessionId],
			env: {
				ELECTRON_RUN_AS_NODE: '1',
				// The agent's MCP client forwards only a sanitized env subset to
				// the spawned bridge; forward the data-dir overrides the app
				// itself honors so the bridge resolves the SAME discovery file
				// (else custom-data-dir / dev installs silently connect nowhere
				// and advertise zero tools).
				...(process.env.MAESTRO_USER_DATA
					? { MAESTRO_USER_DATA: process.env.MAESTRO_USER_DATA }
					: {}),
				...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
			},
		};
		// Cheap pure pre-build to learn whether this strategy needs temp
		// files; only then allocate a unique per-spawn dir (so concurrent
		// spawns never share/clobber a config) and rebuild with real paths.
		let mcpInjection = buildMcpInjection(mcpCap, mcpSpec, {
			tmpDir: os.tmpdir(),
			join: path.join,
		});
		if (mcpInjection.files.length > 0) {
			const mcpTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'maestro-mcp-'));
			mcpInjection = buildMcpInjection(mcpCap, mcpSpec, {
				tmpDir: mcpTmpDir,
				join: path.join,
			});
			for (const file of mcpInjection.files) {
				await fsp.writeFile(file.path, file.content, 'utf-8');
			}
			setTimeout(() => {
				fsp.rm(mcpTmpDir, { recursive: true, force: true }).catch((err: unknown) => {
					if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
						captureException(err instanceof Error ? err : new Error(String(err)), {
							context: 'mcp config temp dir cleanup',
							dir: mcpTmpDir,
						});
					}
				});
			}, 30_000);
		}
		finalArgs = [...mcpInjection.globalArgs, ...finalArgs];
		mcpEnvVars = mcpInjection.env;
		logger.debug(
			`[Plugins] MCP tool bridge enabled for ${config.toolType} (${pluginToolCount} tools)`,
			LOG_CONTEXT
		);
	}

	// ========================================================================
	// Standard permission mode (Claude Code, API/print path): route tool
	// permission prompts through the Maestro relay. Without this, Claude
	// aborts the whole run on the first non-allowed tool call. The relay
	// injects `--permission-prompt-tool` + `--mcp-config` pointing at a
	// stdio bridge that dials Maestro's loopback socket for a user
	// decision. Not applicable to full/read-only modes, non-claude agents,
	// or the interactive (maestro-p/TUI) path, which renders its own
	// native prompts.
	// ========================================================================
	if (isClaudeCode && claudeResolvedMode === 'api' && config.permissionMode === 'standard') {
		if (isSshEnabled) {
			// Fail loud: never silently downgrade to full/unsafe over SSH.
			// The relay socket is local-only, so it cannot mediate a remote
			// spawn's tool calls; running standard mode remotely without it
			// would leave the agent unable to act. Matches the SSH fail-loud
			// convention (see CLAUDE.md / agent-spawner sshUnresolvedFailure).
			logger.error('Claude Code standard permission mode is not supported over SSH', LOG_CONTEXT, {
				sessionId: config.sessionId,
			});
			const win = getMainWindow();
			if (win && isWebContentsAvailable(win)) {
				win.webContents.send(
					'process:data',
					config.sessionId,
					'\r\n[Maestro] Standard permission mode is not available for Claude Code over SSH. ' +
						'Switch this agent to Full Access or Read-Only, or disable SSH.\r\n'
				);
			}
			return null;
		}
		try {
			const relayArgs = await preparePermissionRelayArgs({
				sessionId: config.sessionId,
				tabId: config.tabId,
				userDataDir: app.getPath('userData'),
				execPath: process.execPath,
			});
			finalArgs = [...finalArgs, ...relayArgs];
		} catch (e) {
			// Fail loud: don't spawn standard mode without the relay (it would
			// abort on the first tool call).
			logger.error('Failed to prepare permission relay', LOG_CONTEXT, {
				sessionId: config.sessionId,
				error: e instanceof Error ? e.message : String(e),
			});
			const win = getMainWindow();
			if (win && isWebContentsAvailable(win)) {
				win.webContents.send(
					'process:data',
					config.sessionId,
					'\r\n[Maestro] Could not start the permission relay for Standard mode. ' +
						'Switch to Full Access or Read-Only to continue.\r\n'
				);
			}
			return null;
		}
	}

	// ========================================================================
	// Native system prompt delivery. Agents without the flag get it embedded in
	// the user prompt by the caller instead.
	// On Windows local execution, use --append-system-prompt-file with a temp
	// file to avoid exceeding the ~32K CreateProcess command-line length limit.
	// SSH sessions are exempt (the command runs inside a stdin script, not the
	// OS command line) and always use inline --append-system-prompt.
	// ========================================================================
	let systemPromptTempFile: string | undefined;
	if (config.appendSystemPrompt && agent?.capabilities?.supportsAppendSystemPrompt) {
		if (isWindows() && !isSshEnabled) {
			// Windows local: write to temp file to avoid CLI length limits
			const tmpDir = os.tmpdir();
			systemPromptTempFile = path.join(
				tmpDir,
				`maestro-sysprompt-${config.sessionId}-${Date.now()}.txt`
			);
			await fsp.writeFile(systemPromptTempFile, config.appendSystemPrompt, 'utf-8');
			// Schedule cleanup early so the file is removed even if spawn fails.
			// 30s gives the agent plenty of time to read it after spawning.
			// Fire-and-forget unlink mirrors process-manager/utils/imageUtils.cleanupTempFiles:
			// silence ENOENT (file already gone), capture other codes via Sentry.
			const tempFileToClean = systemPromptTempFile;
			setTimeout(() => {
				fsp.unlink(tempFileToClean).catch((cleanupErr: unknown) => {
					if ((cleanupErr as NodeJS.ErrnoException).code !== 'ENOENT') {
						captureException(
							cleanupErr instanceof Error ? cleanupErr : new Error(String(cleanupErr)),
							{
								context: 'systemPromptTempFile cleanup (safety)',
								file: tempFileToClean,
							}
						);
					}
				});
			}, 30_000);
			finalArgs = [...finalArgs, '--append-system-prompt-file', systemPromptTempFile];
			logger.debug(
				'Using --append-system-prompt-file for system prompt delivery (Windows)',
				LOG_CONTEXT,
				{
					agentId: agent.id,
					systemPromptLength: config.appendSystemPrompt.length,
					tempFile: systemPromptTempFile,
				}
			);
		} else {
			// Non-Windows or SSH: pass inline (no command-line length concern)
			finalArgs = [...finalArgs, '--append-system-prompt', config.appendSystemPrompt];
			logger.debug('Using --append-system-prompt for system prompt delivery', LOG_CONTEXT, {
				agentId: agent.id,
				systemPromptLength: config.appendSystemPrompt.length,
			});
		}
	}

	return { args: finalArgs, configResolution, mcpEnvVars, systemPromptTempFile };
}
