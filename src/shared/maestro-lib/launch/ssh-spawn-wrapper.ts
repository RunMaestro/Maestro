/**
 * SSH Spawn Wrapper Utility
 *
 * Provides a reusable function to wrap spawn configurations with SSH remote execution.
 * This extracts the SSH wrapping logic from the process:spawn IPC handler so it can be
 * used by other components like Group Chat that spawn processes directly.
 *
 * IMPORTANT: Any feature that spawns agent processes must use this utility to properly
 * support SSH remote execution. Without it, agents will always run locally even when
 * the session is configured for SSH remote execution.
 */

import * as os from 'os';
import type { SshRemoteConfig, AgentSshRemoteConfig } from '../../types';
import { getSshRemoteConfig, SshRemoteSettingsStore } from './ssh-remote-resolver';
import { buildSshCommand, buildSshCommandWithStdin } from './ssh-command-builder';
import {
	buildPromptArgv,
	promptExceedsArgvLimit,
	WINDOWS_PROMPT_ARGV_MAX_CHARS,
	windowsCommandLineLength,
	type PromptDelivery,
} from './prompt-delivery';
import { logger, resolveSshTranslationFs } from '../host';
import {
	bindTranslationKnowledge,
	resolveTranslationKnowledgeBinding,
	TRANSLATION_KNOWLEDGE_ENV_VAR,
	TRANSLATION_KNOWLEDGE_REMOTE_ENV_VAR,
} from '../translation/knowledge-binding';
import { assertTranslationTarget } from '../translation/resource-projections';
import { DEFAULT_QUERY_SOURCE, QUERY_SOURCE_ENV_VAR, type QuerySource } from '../../querySource';
import { stripBlankEnvVars } from '../../agentEnvironment';
import { isWindows } from '../../platformDetection';

/**
 * Add the turn-origin marker to the env exported to the remote host. Stamped
 * last so the agent's own overrides cannot relabel a Cue run as interactive.
 *
 * Blank values are dropped rather than exported. Nothing of the local env
 * crosses the SSH boundary, so a blank here can only ever produce `export FOO=''`
 * on the remote - never a meaningful override of a Maestro layer - and a
 * set-but-empty variable is what crashes an agent that reads it as a path.
 *
 * Exported for a host that opens a second launch beside the wrapper's script on the
 * same remote (the Codex app-server launch of a group chat turn), so both export
 * the same env.
 */
export function withQuerySource(
	customEnvVars: Record<string, string> | undefined,
	querySource: QuerySource | undefined
): Record<string, string> {
	return {
		...stripBlankEnvVars(customEnvVars),
		[QUERY_SOURCE_ENV_VAR]: querySource ?? DEFAULT_QUERY_SOURCE,
	};
}

const LOG_CONTEXT = '[SshSpawnWrapper]';

/**
 * The message every caller should use when {@link wrapSpawnWithSsh} came back
 * with `sshRemoteUsed: null` despite SSH being enabled.
 *
 * The wrapper degrades to a local spawn in that case, which is never what the
 * user asked for: they opted into a remote host, so running the agent on their
 * own machine (with the remote's cwd, no less) is a wrong answer dressed up as a
 * working one. Callers must check `sshRemoteUsed` and fail with this.
 */
export function sshUnresolvedRemoteMessage(sshConfig: AgentSshRemoteConfig): string {
	const remoteLabel = sshConfig.remoteId ? ` "${sshConfig.remoteId}"` : '';
	return (
		`SSH remote execution is enabled for this session but the configured remote${remoteLabel} ` +
		`could not be resolved. Check that the remote exists, is enabled, and that the ` +
		`session's remoteId points at a valid SSH remote.`
	);
}

/**
 * Whether an inline ssh command line is too long to start. Two machines limit
 * it. The one running ssh: Windows caps the whole command line, Linux and
 * macOS cap each argument. And the remote host, whose sshd hands the remote
 * command to the login shell as ONE `-c` argument, so the POSIX per-argument
 * cap applies there as well. Off Windows the per-argument check covers both
 * ends; on Windows the whole-line cap, measured as Node quotes the line, is
 * far tighter than the remote one.
 */
function inlineSshCommandTooLong(command: string, args: string[], windowsHost: boolean): boolean {
	if (windowsHost) return windowsCommandLineLength(command, args) > WINDOWS_PROMPT_ARGV_MAX_CHARS;
	return args.some((arg) => promptExceedsArgvLimit(arg, false));
}

/**
 * Configuration for wrapping a spawn with SSH.
 */
export interface SshSpawnWrapConfig {
	/** The command to execute */
	command: string;
	/** Arguments for the command */
	args: string[];
	/** Working directory */
	cwd: string;
	/** The prompt to send (if any) */
	prompt?: string;
	/** Final private file source; args already contain its canonical file arguments. */
	promptArtifact?: Extract<PromptDelivery, { via: 'file' }>['artifact'];
	/** Custom environment variables */
	customEnvVars?: Record<string, string>;
	/** Agent's promptArgs function (for building prompt flags) */
	promptArgs?: (prompt: string) => string[];
	/** Whether agent uses -- separator before prompt */
	noPromptSeparator?: boolean;
	/** Agent's binary name (used for SSH remote command) */
	agentBinaryName?: string;
	/**
	 * Who asked for this turn. Only `customEnvVars` crosses the SSH boundary -
	 * the local process env that {@link buildChildProcessEnv} stamps the marker
	 * into never reaches the remote host - so the origin has to be exported
	 * explicitly here or every remote turn arrives looking hand-typed.
	 */
	querySource?: QuerySource;
	/**
	 * Launch through the stdin script even when the prompt is small enough to
	 * ride the command line. Only a stdin-script launch can record the remote
	 * agent's pid for a later Stop (see `withRemotePidRecord` in
	 * `src/main/utils/ssh-remote-signal.ts`); an inline `ssh host 'cmd'` spawn
	 * leaves Stop reaching only the local ssh client. The prompt still travels
	 * as an argument, exactly as on the inline path.
	 */
	launchViaStdinScript?: boolean;
	/** Whether the machine that spawns ssh is Windows, for its command-line limit. Defaults to `isWindows()`. */
	isWindowsHost?: boolean;
}

/**
 * Result of wrapping a spawn config with SSH.
 */
export interface SshSpawnWrapResult {
	/** The command to spawn (may be 'ssh' if SSH is enabled) */
	command: string;
	/** Arguments for the command */
	args: string[];
	/** Working directory (local home for SSH, original for local) */
	cwd: string;
	/** Custom environment variables (undefined for SSH since they're in the command) */
	customEnvVars?: Record<string, string>;
	/** The prompt to pass to ProcessManager (undefined for SSH prompts sent via stdinScript) */
	prompt?: string;
	/** Private local artifact, unchanged when SSH is not used. */
	promptArtifact?: Extract<PromptDelivery, { via: 'file' }>['artifact'];
	/** Private remote cleanup metadata; bind through recordRemoteAgent before spawning. */
	promptArtifactPath?: string;
	/** Script to send via stdin for SSH execution (includes PATH setup + prompt passthrough) */
	sshStdinScript?: string;
	/** Human-readable remote agent invocation (shown in Process Details above the SSH command) */
	sshRemoteCommand?: string;
	/** Whether SSH remote was used */
	sshRemoteUsed: SshRemoteConfig | null;
}

/**
 * Wrap a spawn configuration with SSH remote execution if configured.
 *
 * This function handles:
 * 1. Resolving the SSH remote configuration from session config
 * 2. Building the SSH command wrapper for remote execution
 * 3. Handling prompt embedding (small prompts in command line, large via stdin)
 * 4. Adjusting cwd and env vars for SSH execution
 *
 * @param config The original spawn configuration
 * @param sshConfig Session-level SSH configuration (if any)
 * @param sshStore Store adapter for resolving SSH remote settings
 * @returns Wrapped spawn configuration ready for ProcessManager
 *
 * @example
 * const wrapped = await wrapSpawnWithSsh(
 *   { command: 'claude', args: ['--print'], cwd: '/project', prompt: 'Hello' },
 *   { enabled: true, remoteId: 'my-server' },
 *   createSshRemoteStoreAdapter(settingsStore)
 * );
 * processManager.spawn(wrapped);
 */
export async function wrapSpawnWithSsh(
	config: SshSpawnWrapConfig,
	sshConfig: AgentSshRemoteConfig | undefined,
	sshStore: SshRemoteSettingsStore
): Promise<SshSpawnWrapResult> {
	if (config.promptArtifact) {
		config = {
			...config,
			args: [...config.args],
			customEnvVars: config.customEnvVars ? { ...config.customEnvVars } : undefined,
			promptArtifact: { ...config.promptArtifact },
		};
	}
	// Check if SSH is enabled for this session
	if (!sshConfig?.enabled) {
		// A direct wrapper caller must not bypass the launch plan's host fence.
		resolveTranslationKnowledgeBinding(config.customEnvVars, '');
		// Local execution - return config unchanged
		return {
			command: config.command,
			args: config.args,
			cwd: config.cwd,
			customEnvVars: config.customEnvVars,
			prompt: config.promptArtifact ? undefined : config.prompt,
			...(config.promptArtifact ? { promptArtifact: config.promptArtifact } : {}),
			sshRemoteUsed: null,
		};
	}

	// Resolve the SSH remote configuration
	const sshResult = getSshRemoteConfig(sshStore, {
		sessionSshConfig: sshConfig,
	});

	if (!sshResult.config) {
		if (
			config.customEnvVars?.[TRANSLATION_KNOWLEDGE_ENV_VAR] ||
			config.customEnvVars?.[TRANSLATION_KNOWLEDGE_REMOTE_ENV_VAR]
		)
			throw new Error(sshUnresolvedRemoteMessage(sshConfig));
		// SSH config not found or disabled - fall back to local execution
		logger.warn('SSH remote config not found, falling back to local execution', LOG_CONTEXT, {
			remoteId: sshConfig.remoteId,
			source: sshResult.source,
		});
		return {
			command: config.command,
			args: config.args,
			cwd: config.cwd,
			customEnvVars: config.customEnvVars,
			prompt: config.promptArtifact ? undefined : config.prompt,
			...(config.promptArtifact ? { promptArtifact: config.promptArtifact } : {}),
			sshRemoteUsed: null,
		};
	}

	const knowledge = resolveTranslationKnowledgeBinding(config.customEnvVars, '', sshResult.config);
	if (knowledge) {
		const nativeFs = await resolveSshTranslationFs(sshResult.config);
		// Validate the stored home against the login host, not the local user's home.
		if ((await nativeFs.realpath('~')) !== (await nativeFs.realpath(knowledge.remoteHome!)))
			throw new Error('Provider knowledge belongs to a different SSH home');
		await assertTranslationTarget(knowledge.root, knowledge.remoteHome!, nativeFs);
		config = {
			...config,
			prompt: await bindTranslationKnowledge(
				config.prompt,
				knowledge.directory,
				knowledge.root,
				nativeFs
			),
			// Knowledge is file content. Keep it off SSH argv even when the index is short.
			launchViaStdinScript: config.prompt ? true : config.launchViaStdinScript,
		};
	}

	logger.info('Wrapping spawn with SSH remote execution', LOG_CONTEXT, {
		remoteId: sshResult.config.id,
		remoteName: sshResult.config.name,
		host: sshResult.config.host,
	});

	// Determine the command to run on the remote host:
	// Use agentBinaryName if provided (e.g., 'codex', 'claude'), otherwise use the command
	// This avoids using local paths like '/opt/homebrew/bin/codex' on the remote
	const remoteCommand = config.agentBinaryName || config.command;

	// For SSH execution, we need to include the prompt in the args or send via stdin.
	// Small prompts (<= 4000 chars) are embedded in the command line via buildSshCommand.
	// Large prompts use buildSshCommandWithStdin which sends everything (PATH setup,
	// cd, env vars, exec command, and prompt) via stdin to /bin/bash on the remote.
	// This matches the approach used by the process:spawn IPC handler.
	const isLargePrompt = config.prompt && config.prompt.length > 4000;

	if (!config.promptArtifact && config.prompt && isLargePrompt) {
		// Large prompt - use stdin passthrough via buildSshCommandWithStdin
		// The prompt is appended after the exec line in the stdin script, so the
		// exec'd agent reads it directly from stdin as raw text.
		logger.info('Using stdin passthrough for large prompt in SSH remote execution', LOG_CONTEXT, {
			promptLength: config.prompt.length,
			reason: 'avoid-command-line-length-limit',
		});

		const sshCommand = await buildSshCommandWithStdin(sshResult.config, {
			command: remoteCommand,
			args: [...config.args],
			cwd: config.cwd,
			env: withQuerySource(config.customEnvVars, config.querySource),
			stdinInput: config.prompt,
		});

		return {
			command: sshCommand.command,
			args: sshCommand.args,
			cwd: os.homedir(),
			customEnvVars: undefined,
			prompt: undefined,
			sshStdinScript: sshCommand.stdinScript,
			sshRemoteCommand: sshCommand.remoteCommandLine,
			sshRemoteUsed: sshResult.config,
		};
	}

	// Small or no prompt - embed in command line via buildSshCommand
	const sshArgs =
		!config.promptArtifact && config.prompt
			? [...config.args, ...buildPromptArgv(config, config.prompt)]
			: [...config.args];

	// The inline form carries every argument on the LOCAL ssh command line. A
	// small prompt is no guarantee it fits: an agent with the native system
	// prompt flag gets Maestro's whole system prompt inline over SSH (tens of
	// KB), which overruns the Windows CreateProcess cap and fails the spawn with
	// ENAMETOOLONG. Such a launch goes through the stdin script instead, which
	// carries the same command line to the remote shell with no local limit.
	// The limit is the host's own, so on Linux and macOS that same command still
	// launches inline: only a command that could not have started changes path.
	// File delivery is final, including empty content: never append the original
	// prompt or send it as raw stdin; the remote owner consumes only the artifact.
	const inlineSshCommand =
		config.promptArtifact || config.launchViaStdinScript
			? undefined
			: await buildSshCommand(sshResult.config, {
					command: remoteCommand,
					args: sshArgs,
					cwd: config.cwd,
					env: withQuerySource(config.customEnvVars, config.querySource),
				});
	const inlineTooLong =
		!!inlineSshCommand &&
		inlineSshCommandTooLong(
			inlineSshCommand.command,
			inlineSshCommand.args,
			config.isWindowsHost ?? isWindows()
		);
	if (inlineSshCommand && inlineTooLong) {
		logger.info(
			'Using the stdin script for an SSH command line too long to pass inline',
			LOG_CONTEXT,
			{
				commandLineLength: [inlineSshCommand.command, ...inlineSshCommand.args].join(' ').length,
				reason: 'avoid-command-line-length-limit',
			}
		);
	}

	if (!inlineSshCommand || inlineTooLong) {
		const sshCommand = await buildSshCommandWithStdin(sshResult.config, {
			command: remoteCommand,
			args: sshArgs,
			cwd: config.cwd,
			env: withQuerySource(config.customEnvVars, config.querySource),
			...(config.promptArtifact ? { promptArtifact: config.promptArtifact } : {}),
		});

		return {
			command: sshCommand.command,
			args: sshCommand.args,
			cwd: os.homedir(),
			customEnvVars: undefined,
			prompt: undefined,
			sshStdinScript: sshCommand.stdinScript,
			sshRemoteCommand: sshCommand.remoteCommandLine,
			sshRemoteUsed: sshResult.config,
			...(config.promptArtifact ? { promptArtifactPath: config.promptArtifact.path } : {}),
		};
	}

	const sshCommand = inlineSshCommand;

	logger.debug('SSH command built', LOG_CONTEXT, {
		sshBinary: sshCommand.command,
		sshArgsCount: sshCommand.args.length,
		remoteCommand,
		remoteArgs: sshArgs,
		remoteCwd: config.cwd,
	});

	return {
		command: sshCommand.command,
		args: sshCommand.args,
		cwd: os.homedir(),
		customEnvVars: undefined,
		prompt: undefined,
		sshRemoteCommand: sshCommand.remoteCommandLine,
		sshRemoteUsed: sshResult.config,
	};
}
