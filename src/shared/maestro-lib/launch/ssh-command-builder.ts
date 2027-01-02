/**
 * SSH Command Builder utilities for remote agent execution.
 *
 * Provides functions to construct SSH command invocations that wrap
 * agent commands for remote execution. These utilities work with
 * SshRemoteManager and ProcessManager to enable executing AI agents
 * on remote hosts via SSH.
 */

import { createHash, randomUUID } from 'node:crypto';
import { SshRemoteConfig } from '../../types';
import {
	shellEscape,
	buildShellCommand,
	shellEscapeRemoteArg,
	shellEscapeRemotePath,
} from './shell-escape';
import { expandTilde } from '../../pathUtils';
import { logger } from '../host';
import { resolveSshPath } from './ssh-path';
import { buildSshOptionArgs } from '../../sshOptions';
import { parseDataUrl, buildImagePromptPrefix } from './image-refs';
import { stripBlankEnvVars } from '../../agentEnvironment';
import type { PromptDelivery, PromptFileDestination } from './prompt-delivery';
import { buildRemoteFolderTrustLine, folderTrustEnv } from './folder-trust';
import { newRemotePidFilePath, remotePidRecordLines } from '../control/ssh-remote-signal';
import {
	SSH_PROTOCOL_NO_CWD,
	SSH_PROTOCOL_NO_TEMP_DIR,
	SSH_PROTOCOL_START_MARKER,
} from './ssh-protocol-start';

/** Select in the supported remote Linux namespace, never the local temp/home directory. */
export function newRemotePromptFileDestination(
	sshRemoteId: string,
	format: 'text' | 'acp-json' = 'acp-json'
): PromptFileDestination {
	if (!sshRemoteId) throw new Error('Prompt-file delivery requires a selected remote host.');
	return {
		owner: 'remote',
		sshRemoteId,
		path: `/tmp/maestro-prompt-${randomUUID()}.${format === 'acp-json' ? 'json' : 'txt'}`,
	};
}

/**
 * Base PATH directories that are always added to the remote PATH.
 * These cover common binary locations that don't require dynamic detection.
 */
/**
 * The maestro-cli Federation installs (`remote-host install`). Prepended AFTER the version-manager
 * setup, which prepends directories of its own, so it stays first and wins over an older copy.
 */
const MAESTRO_INSTALL_PATH_LINE = 'export PATH="$HOME/.maestro/bin:$PATH"';

const BASE_SSH_PATH_DIRS = [
	'$HOME/.local/bin',
	'$HOME/.opencode/bin',
	'$HOME/.kilo/bin',
	'$HOME/.claude/local',
	'$HOME/bin',
	'/usr/local/bin',
	'/opt/homebrew/bin',
	'$HOME/.cargo/bin',
	'$HOME/go/bin',
	'$HOME/.bun/bin',
	'$HOME/.deno/bin',
	'$HOME/.nix-profile/bin',
	'/snap/bin',
];

/**
 * Build a multi-line shell snippet that dynamically detects Node version manager
 * bin paths on the remote host and prepends them to PATH.
 *
 * This handles nvm, fnm, volta, mise, asdf, and n installations where binaries like
 * `codex`, `claude`, etc. may be installed via npm/npx into version-specific dirs.
 *
 * The snippet runs on the remote host and:
 * 1. Checks for nvm (current symlink + all installed versions, newest first)
 * 2. Checks for fnm (aliases/default + all installed versions)
 * 3. Checks for volta (~/.volta/bin)
 * 4. Checks for mise (~/.local/share/mise/shims)
 * 5. Checks for asdf (~/.asdf/shims)
 * 6. Checks for n (N_PREFIX/bin or /usr/local/bin)
 *
 * Used by buildSshCommandWithStdin() which sends a multi-line script via stdin.
 *
 * @returns Array of shell script lines (one statement per line)
 */
function buildNodeVersionManagerPathLines(): string[] {
	// This mirrors the logic in pathUtils.ts detectNodeVersionManagerBinPaths() but
	// runs as shell commands on the remote host rather than Node.js filesystem calls.
	return [
		// nvm: check for current symlink, then iterate installed versions (newest first)
		'_nvm_dir="${NVM_DIR:-$HOME/.nvm}"',
		'if [ -d "$_nvm_dir" ]; then',
		'  [ -d "$_nvm_dir/current/bin" ] && PATH="$_nvm_dir/current/bin:$PATH"',
		'  if [ -d "$_nvm_dir/versions/node" ]; then',
		'    for _v in $(ls "$_nvm_dir/versions/node/" 2>/dev/null | sort -rV); do',
		'      [ -d "$_nvm_dir/versions/node/$_v/bin" ] && PATH="$_nvm_dir/versions/node/$_v/bin:$PATH"',
		'    done',
		'  fi',
		'fi',
		// fnm: check aliases/default, then iterate node-versions
		'for _fnm_dir in "$HOME/Library/Application Support/fnm" "$HOME/.local/share/fnm" "$HOME/.fnm"; do',
		'  if [ -d "$_fnm_dir" ]; then',
		'    [ -d "$_fnm_dir/aliases/default/bin" ] && PATH="$_fnm_dir/aliases/default/bin:$PATH"',
		'    if [ -d "$_fnm_dir/node-versions" ]; then',
		'      for _v in $(ls "$_fnm_dir/node-versions/" 2>/dev/null | sort -rV); do',
		'        [ -d "$_fnm_dir/node-versions/$_v/installation/bin" ] && PATH="$_fnm_dir/node-versions/$_v/installation/bin:$PATH"',
		'      done',
		'    fi',
		'    break',
		'  fi',
		'done',
		// volta
		'[ -d "$HOME/.volta/bin" ] && PATH="$HOME/.volta/bin:$PATH"',
		// mise
		'[ -d "$HOME/.local/share/mise/shims" ] && PATH="$HOME/.local/share/mise/shims:$PATH"',
		// asdf
		'[ -d "$HOME/.asdf/shims" ] && PATH="$HOME/.asdf/shims:$PATH"',
		// n: check for N_PREFIX or default /usr/local
		'_n_prefix="${N_PREFIX:-/usr/local}"',
		'[ -d "$_n_prefix/n/versions" ] && [ -d "$_n_prefix/bin" ] && PATH="$_n_prefix/bin:$PATH"',
	];
}

/**
 * Build a compact single-line shell snippet that detects Node version manager
 * bin paths on the remote host.
 *
 * This is the single-line equivalent of buildNodeVersionManagerPathLines(),
 * designed for use with `bash -c '...'` where newlines aren't available.
 *
 * Used by buildSshCommand() which passes the command as a single `-c` argument.
 *
 * @returns A single shell string with semicolons separating statements
 */
function buildNodeVersionManagerPathSnippet(): string {
	// Same logic as the multi-line version, but formatted for single-line execution.
	// Shell control structures use semicolons: if ...; then ...; fi
	const parts: string[] = [
		// nvm
		'_nvm_dir="${NVM_DIR:-$HOME/.nvm}"',
		'if [ -d "$_nvm_dir" ]; then ' +
			'[ -d "$_nvm_dir/current/bin" ] && PATH="$_nvm_dir/current/bin:$PATH"; ' +
			'if [ -d "$_nvm_dir/versions/node" ]; then ' +
			'for _v in $(ls "$_nvm_dir/versions/node/" 2>/dev/null | sort -rV); do ' +
			'[ -d "$_nvm_dir/versions/node/$_v/bin" ] && PATH="$_nvm_dir/versions/node/$_v/bin:$PATH"; ' +
			'done; ' +
			'fi; ' +
			'fi',
		// fnm
		'for _fnm_dir in "$HOME/Library/Application Support/fnm" "$HOME/.local/share/fnm" "$HOME/.fnm"; do ' +
			'if [ -d "$_fnm_dir" ]; then ' +
			'[ -d "$_fnm_dir/aliases/default/bin" ] && PATH="$_fnm_dir/aliases/default/bin:$PATH"; ' +
			'if [ -d "$_fnm_dir/node-versions" ]; then ' +
			'for _v in $(ls "$_fnm_dir/node-versions/" 2>/dev/null | sort -rV); do ' +
			'[ -d "$_fnm_dir/node-versions/$_v/installation/bin" ] && PATH="$_fnm_dir/node-versions/$_v/installation/bin:$PATH"; ' +
			'done; ' +
			'fi; ' +
			'break; ' +
			'fi; ' +
			'done',
		// volta, mise, asdf
		'[ -d "$HOME/.volta/bin" ] && PATH="$HOME/.volta/bin:$PATH"',
		'[ -d "$HOME/.local/share/mise/shims" ] && PATH="$HOME/.local/share/mise/shims:$PATH"',
		'[ -d "$HOME/.asdf/shims" ] && PATH="$HOME/.asdf/shims:$PATH"',
		// n
		'_n_prefix="${N_PREFIX:-/usr/local}"; [ -d "$_n_prefix/n/versions" ] && [ -d "$_n_prefix/bin" ] && PATH="$_n_prefix/bin:$PATH"',
	];
	return parts.join('; ');
}

/**
 * Wrap a remote shell command so it runs under `/bin/bash --norc --noprofile`
 * with the PATH an agent spawn gets: the base directories above plus the Node
 * version managers. A non-interactive SSH shell reads no profile, so its PATH
 * is short; this is how `claude`, `codex` and `maestro-cli` are found there
 * without sourcing rc files that break `-c` embedding. The whole command is
 * single-quoted, so the remote login shell (often zsh) passes it to bash
 * untouched. Shared by every one-shot SSH command that must find a binary the
 * user installed (agent spawns, Federation's remote host discovery).
 */
export function wrapRemoteCommandWithPath(
	remoteCommand: string,
	options?: { includeNodeVersionManagers?: boolean }
): string {
	const pathSetup = `export PATH="${BASE_SSH_PATH_DIRS.join(':')}:$PATH"`;
	const fullBashCommand =
		options?.includeNodeVersionManagers === false
			? `${pathSetup}; ${MAESTRO_INSTALL_PATH_LINE}; ${remoteCommand}`
			: `${pathSetup}; ${buildNodeVersionManagerPathSnippet()}; ${MAESTRO_INSTALL_PATH_LINE}; ${remoteCommand}`;
	return `/bin/bash --norc --noprofile -c ${shellEscape(fullBashCommand)}`;
}

/** The ssh arguments that name a remote: identity file, `-o` options, port, destination. */
function sshDestinationArgs(
	config: SshRemoteConfig,
	options?: Parameters<typeof buildSshOptionArgs>[1]
): string[] {
	const args: string[] = [];
	// SSH uses ~/.ssh/config or ssh-agent when no key is given.
	if (config.privateKeyPath && config.privateKeyPath.trim()) {
		args.push('-i', expandTilde(config.privateKeyPath));
	}
	args.push(...buildSshOptionArgs(config.sshOptions, options));
	// With "use SSH config" the port comes from that file, unless one was set here.
	if (!config.useSshConfig || config.port !== 22) {
		args.push('-p', config.port.toString());
	}
	// Without a username, SSH uses ~/.ssh/config or the current user.
	args.push(config.username?.trim() ? `${config.username}@${config.host}` : config.host);
	return args;
}

/**
 * Result of building an SSH command.
 * Contains the command and arguments to pass to spawn().
 */
export interface SshCommandResult {
	/** The command to execute ('ssh') */
	command: string;
	/** Arguments for the SSH command */
	args: string[];
	/** Script to send via stdin (for stdin-based execution) */
	stdinScript?: string;
	/** Remote temp file paths created during image decoding (for informational/logging purposes) */
	remoteTempImagePaths?: string[];
	/** Human-readable remote command line (the actual agent invocation that runs on the
	 *  remote host, without the PATH/version-manager bootstrap or the `exec` wrapper).
	 *  Surfaced in the Process Details modal above the local SSH command. */
	remoteCommandLine?: string;
}

/**
 * Options for building the remote command.
 */
export interface RemoteCommandOptions {
	/** The command to execute on the remote host */
	command: string;
	/** Arguments for the command */
	args: string[];
	/** Working directory on the remote host (optional) */
	cwd?: string;
	/** Environment variables to set on the remote (optional) */
	env?: Record<string, string>;
	/** Indicates the caller will send input via stdin to the remote command (optional) */
	useStdin?: boolean;
	/** Private file plan. Its remote PID/stop owner must bind the returned script before spawn. */
	promptArtifact?: Extract<PromptDelivery, { via: 'file' }>['artifact'];
	/**
	 * Whether to run the dynamic Node version-manager PATH scan (`nvm`/`fnm` `ls | sort -rV`).
	 * Defaults to `true` for agent spawns; pass `false` for hot-path system commands
	 * (`git`, `find`, `sh` probes) that never need nvm/fnm and should avoid subshell forks.
	 */
	includeNodeVersionManagers?: boolean;
	/** Optional POSIX ControlPath socket from `sshControlPool` for OpenSSH multiplexing. */
	controlPath?: string;
}

/**
 * Build the remote shell command string from command, args, cwd, and env.
 *
 * This function constructs a properly escaped shell command that:
 * 1. Changes to the specified working directory (if provided)
 * 2. Sets environment variables (if provided)
 * 3. Executes the command with its arguments
 *
 * The result is a single shell command string that can be passed to SSH.
 * All user-provided values are properly escaped to prevent shell injection.
 *
 * @param options Command options including command, args, cwd, and env
 * @returns Properly escaped shell command string for remote execution
 *
 * @example
 * buildRemoteCommand({
 *   command: 'claude',
 *   args: ['--print', '--verbose'],
 *   cwd: '/home/user/project',
 *   env: { ANTHROPIC_API_KEY: 'sk-...' }
 * })
 * // => "cd '/home/user/project' && ANTHROPIC_API_KEY='sk-...' 'claude' '--print' '--verbose'"
 */
export function buildRemoteCommand(options: RemoteCommandOptions): string {
	const { command, args, cwd, env } = options;

	const parts: string[] = [];

	// Add cd command if working directory is specified. Tilde-aware, so a
	// home-relative remote path expands on the remote instead of failing on
	// a directory literally named `~`.
	if (cwd) {
		parts.push(`cd ${shellEscapeRemotePath(cwd)}`);
	}

	// Build environment variable exports
	const envExports: string[] = [];
	if (env && Object.keys(env).length > 0) {
		for (const [key, value] of Object.entries(env)) {
			// Environment variable names are validated (alphanumeric + underscore)
			// but we still escape the value to be safe
			if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
				envExports.push(`${key}=${shellEscape(value)}`);
			}
		}
	}

	// Build the command with arguments
	const commandWithArgs = buildShellCommand(command, args);

	// Handle stdin input modes
	let finalCommandWithArgs: string;
	if (options.useStdin) {
		const hasStreamJsonInput =
			Array.isArray(args) && args.includes('--input-format') && args.includes('stream-json');
		if (hasStreamJsonInput) {
			// Stream-JSON mode: use exec to avoid shell control sequences
			finalCommandWithArgs = `exec ${commandWithArgs}`;
		} else {
			// Raw prompt mode: pipe stdin directly to the command
			finalCommandWithArgs = commandWithArgs;
		}
	} else {
		finalCommandWithArgs = commandWithArgs;
	}

	// Combine env exports with command
	let fullCommand: string;
	if (envExports.length > 0) {
		// Prepend env vars inline: VAR1='val1' VAR2='val2' command args
		fullCommand = `${envExports.join(' ')} ${finalCommandWithArgs}`;
	} else {
		fullCommand = finalCommandWithArgs;
	}

	parts.push(fullCommand);

	// Join with && to ensure cd succeeds before running command
	return parts.join(' && ');
}

/**
 * Build an SSH command that executes a script via stdin.
 *
 * This approach completely bypasses shell escaping issues by:
 * 1. SSH connects and runs `/bin/bash` on the remote
 * 2. The script (with PATH setup, cd, env vars, command) is sent via stdin
 * 3. The prompt (if any) is appended after the script, passed through to the exec'd command
 *
 * This is the preferred method for SSH remote execution as it:
 * - Handles any prompt content (special chars, newlines, quotes, etc.)
 * - Avoids command-line length limits
 * - Works regardless of the remote user's login shell (bash, zsh, fish, etc.)
 * - Eliminates the escaping nightmare of nested shell contexts
 * - No heredoc or delimiter collision detection needed
 *
 * How stdin passthrough works:
 * - Bash reads and executes the script lines
 * - The `exec` command replaces bash with the target process
 * - Any remaining stdin (the prompt) is inherited by the exec'd command
 * - The prompt is NEVER parsed by any shell - it flows through as raw bytes
 *
 * @param config SSH remote configuration
 * @param remoteOptions Options for the remote command
 * @returns SSH command/args plus the script+prompt to send via stdin
 *
 * @example
 * const result = await buildSshCommandWithStdin(config, {
 *   command: 'opencode',
 *   args: ['run', '--format', 'json'],
 *   cwd: '/home/user/project',
 *   env: { OPENCODE_CONFIG_CONTENT: '{"permission":{"*":"allow"}}' },
 *   stdinInput: 'Write hello world to a file'
 * });
 * // result.command = 'ssh'
 * // result.args = ['-o', 'BatchMode=yes', ..., 'user@host', '/bin/bash']
 * // result.stdinScript = 'export PATH=...\ncd /home/user/project\nexport OPENCODE_CONFIG_CONTENT=...\nexec opencode run --format json\nWrite hello world to a file'
 */
export async function buildSshCommandWithStdin(
	config: SshRemoteConfig,
	remoteOptions: RemoteCommandOptions & {
		prompt?: string;
		stdinInput?: string;
		/** Base64 data URL images to decode into remote temp files (for file-based agents like Codex/OpenCode) */
		images?: string[];
		/** Function to build CLI args for each image path (e.g., (path) => ['-i', path]) */
		imageArgs?: (imagePath: string) => string[];
		/** Function to embed image references into the prompt/stdinInput (e.g., Copilot @mentions). */
		imagePromptBuilder?: (imagePaths: string[]) => string;
		/** When set to 'prompt-embed', embed image paths in the prompt/stdinInput instead of adding -i CLI args.
		 * Used for resumed Codex sessions where the resume command doesn't support -i flag. */
		imageResumeMode?: 'prompt-embed';
	}
): Promise<SshCommandResult> {
	// Snapshot private bytes and arguments before the first asynchronous operation.
	const artifact = remoteOptions.promptArtifact ? { ...remoteOptions.promptArtifact } : undefined;
	if (artifact) {
		remoteOptions = {
			...remoteOptions,
			args: [...remoteOptions.args],
			env: { ...remoteOptions.env },
		};
		if (
			artifact.owner !== 'remote' ||
			artifact.sshRemoteId !== config.id ||
			!/^\/tmp\/maestro-prompt-[0-9a-f-]{36}\.(json|txt)$/.test(artifact.path) ||
			artifact.encoding !== 'utf8' ||
			artifact.mode !== 0o600 ||
			artifact.flag !== 'wx' ||
			artifact.cleanup !== 'turn' ||
			typeof artifact.content !== 'string' ||
			!remoteOptions.args.includes(artifact.path) ||
			remoteOptions.prompt !== undefined ||
			remoteOptions.stdinInput !== undefined ||
			remoteOptions.images?.length ||
			Object.keys({ ...config.remoteEnv, ...remoteOptions.env }).some((key) =>
				key.startsWith('_maestro_')
			)
		) {
			throw new Error(
				'Prompt-file delivery requires an exclusive artifact on the selected remote without other prompt sources.'
			);
		}
	}
	const args: string[] = [];

	// Resolve the SSH binary path
	const sshPath = await resolveSshPath();

	// For stdin-based execution, we never need TTY (stdin is the script, not user input)
	// TTY would interfere with piping the script

	// Default SSH options plus this remote's overrides. RequestTTY stays 'no'
	// for stdin mode (a TTY would interfere with piping the script), which the
	// reserved-key rule in sshOptions.ts guarantees no override can change.
	args.push(...sshDestinationArgs(config));

	// Run bash without rc/profile files so remote shell init can't inject control
	// sequences into the agent stream before the script executes.
	args.push('/bin/bash', '--norc', '--noprofile', '-s');

	// Build the script to send via stdin
	const scriptLines: string[] = [];

	// PATH setup - base directories + dynamic Node version manager detection
	scriptLines.push(`export PATH="${BASE_SSH_PATH_DIRS.join(':')}:$PATH"`);
	// Dynamically detect Node version manager paths (nvm, fnm, volta, etc.)
	scriptLines.push(...buildNodeVersionManagerPathLines());
	scriptLines.push(MAESTRO_INSTALL_PATH_LINE);

	// Change directory if specified
	if (remoteOptions.cwd) {
		// Tilde-aware: a `~/proj` cwd must reach the remote as `"$HOME/proj"`,
		// or the script fails at its first line on a directory named `~`.
		scriptLines.push(`cd ${shellEscapeRemotePath(remoteOptions.cwd)} || exit 1`);
	}

	// Merge environment variables. Last, the env that pre-answers the provider's
	// folder-trust question (Gemini CLI, Copilot CLI): see folder-trust.ts.
	const mergedEnv: Record<string, string> = {
		...(config.remoteEnv || {}),
		...(remoteOptions.env || {}),
		...folderTrustEnv([], remoteOptions.command, remoteOptions.args),
	};

	// Export environment variables
	for (const [key, value] of Object.entries(mergedEnv)) {
		if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
			scriptLines.push(`export ${key}=${shellEscape(value)}`);
		}
	}

	// Trust the remote cwd for a provider whose folder trust lives in a file
	// (Qwen Code, Antigravity). After the `cd` and the exports, so it sees both.
	const folderTrustLine = buildRemoteFolderTrustLine(remoteOptions.command, remoteOptions.args);
	if (folderTrustLine) scriptLines.push(folderTrustLine);

	if (artifact) {
		const bytes = Buffer.from(artifact.content, 'utf8');
		const digest = createHash('sha256').update(bytes).digest('hex');
		const fail =
			"printf '%s\\n' 'Could not prepare the private remote prompt artifact.' >&2; exit 1";
		// withRemotePidRecord supplies the ownership binding. A caller that drops it
		// cannot create a file. Keep the whole payload in one parsed compound so a
		// truncated stdin script cannot begin preparation or execute a partial prompt.
		scriptLines.push(
			`[ "\${_maestro_prompt_path-}" = ${shellEscape(artifact.path)} ] && [ -n "\${_maestro_prompt_pid_file-}" ] && [ -f /proc/$$/fd/8 ] || { ${fail}; }`,
			`command -v base64 >/dev/null && command -v sha256sum >/dev/null || { ${fail}; }`,
			'_maestro_prompt_cleanup() {',
			'  _maestro_status=$?',
			'  trap - EXIT',
			'  if [ -f /proc/$$/fd/9 ]; then',
			'    if [ ! -L "$_maestro_prompt_path" ] && [ "$_maestro_prompt_path" -ef /proc/$$/fd/9 ]; then',
			'      rm -f -- "$_maestro_prompt_path" 2>/dev/null || printf "%s\\n" "Could not remove an owned remote prompt artifact." >&2',
			'    elif [ -e "$_maestro_prompt_path" ] || [ -L "$_maestro_prompt_path" ]; then',
			'      printf "%s\\n" "Remote prompt artifact changed ownership; cleanup skipped." >&2',
			'    fi',
			'  fi',
			'  if [ ! -L "$_maestro_prompt_pid_file" ] && [ "$_maestro_prompt_pid_file" -ef /proc/$$/fd/8 ]; then',
			'    rm -f -- "$_maestro_prompt_pid_file" 2>/dev/null || printf "%s\\n" "Could not remove the remote ownership record." >&2',
			'  fi',
			'  exec 9>&- 8>&-',
			'  exit "$_maestro_status"',
			'}',
			'trap _maestro_prompt_cleanup EXIT',
			"trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP",
			`[ ! -e "$_maestro_prompt_path" ] && [ ! -L "$_maestro_prompt_path" ] || { ${fail}; }`,
			'_maestro_mask=$(umask); umask 077; set -C',
			`{ exec 9>"$_maestro_prompt_path"; } 2>/dev/null || { ${fail}; }`,
			'set +C; umask "$_maestro_mask"',
			`[ -f /proc/$$/fd/9 ] && [ "$(stat -Lc %a /proc/$$/fd/9 2>/dev/null)" = 600 ] || { ${fail}; }`,
			`base64 -d >&9 2>/dev/null <<'MAESTRO_PROMPT_EOF' || { ${fail}; }`,
			bytes.toString('base64'),
			'MAESTRO_PROMPT_EOF',
			'_maestro_hash=$(sha256sum /proc/$$/fd/9 2>/dev/null)',
			`[ "\${_maestro_hash%% *}" = '${digest}' ] && [ ! -L "$_maestro_prompt_path" ] && [ "$_maestro_prompt_path" -ef /proc/$$/fd/9 ] || { ${fail}; }`,
			`${shellEscapeRemotePath(remoteOptions.command)} ${remoteOptions.args.map(shellEscapeRemoteArg).join(' ')} </dev/null 8>&- 9>&-`,
			'exit $?'
		);
		logger.info('SSH command built with private prompt artifact', '[ssh-command-builder]', {
			sshArgsCount: args.length,
		});
		return {
			command: sshPath,
			args,
			stdinScript: `{\n${scriptLines.join('\n')}\n}\n`,
			// The actual argv contains a private artifact destination. Do not expose it in UI/logs.
			remoteCommandLine: `${shellEscapeRemotePath(remoteOptions.command)} [private prompt file]`,
		};
	}

	// Decode images into remote temp files for file-based agents (Codex, OpenCode)
	// This creates temp files on the remote host from base64 data, then either:
	// - Adds CLI args (e.g., -i /tmp/image.png) for initial spawns
	// - Embeds paths in the prompt/stdinInput for resumed sessions (imageResumeMode === 'prompt-embed')
	const imageArgParts: string[] = [];
	const remoteImagePaths: string[] = [];
	/** All remote temp file paths created during image decoding (for cleanup) */
	const allRemoteTempPaths: string[] = [];
	if (
		remoteOptions.images &&
		remoteOptions.images.length > 0 &&
		(remoteOptions.imageArgs || remoteOptions.imagePromptBuilder)
	) {
		// The folder is shared with every account on the remote, so the names cannot be guessed.
		const batch = randomUUID();
		for (let i = 0; i < remoteOptions.images.length; i++) {
			const parsed = parseDataUrl(remoteOptions.images[i]);
			if (!parsed) continue;
			const ext = parsed.mediaType.split('/')[1] || 'png';
			const remoteTempPath = `/tmp/maestro-image-${batch}-${i}.${ext}`;
			allRemoteTempPaths.push(remoteTempPath);
			// Use heredoc + base64 decode to create the file on the remote host
			// Heredoc avoids shell argument length limits for large images
			// Only the base64 alphabet (A-Za-z0-9+/=) goes in, so no line of it can be the end mark.
			// The file is the user's alone, and noclobber refuses one that is already there.
			scriptLines.push(
				`(umask 077; set -C; base64 -d > ${shellEscape(remoteTempPath)}) <<'MAESTRO_IMG_${i}_EOF'`
			);
			scriptLines.push(parsed.base64.replace(/[^A-Za-z0-9+/=]+/g, ''));
			scriptLines.push(`MAESTRO_IMG_${i}_EOF`);
			if (remoteOptions.imagePromptBuilder || remoteOptions.imageResumeMode === 'prompt-embed') {
				// Resume mode: collect paths for prompt embedding instead of CLI args
				remoteImagePaths.push(remoteTempPath);
			} else {
				if (!remoteOptions.imageArgs) {
					continue;
				}
				// Normal mode: add -i (or equivalent) CLI args
				imageArgParts.push(
					...remoteOptions.imageArgs(remoteTempPath).map((arg) => shellEscape(arg))
				);
			}
		}
		logger.info('SSH: embedded remote image decode commands', '[ssh-command-builder]', {
			imageCount: remoteOptions.images.length,
			decodedCount:
				remoteOptions.imageResumeMode === 'prompt-embed'
					? remoteImagePaths.length
					: imageArgParts.length / 2,
			imageResumeMode: remoteOptions.imageResumeMode || 'default',
		});
	}

	// For prompt-embed mode (resumed sessions), prepend image paths to stdinInput/prompt
	if (remoteImagePaths.length > 0) {
		const imagePrefix = remoteOptions.imagePromptBuilder
			? remoteOptions.imagePromptBuilder(remoteImagePaths)
			: buildImagePromptPrefix(remoteImagePaths);
		if (remoteOptions.stdinInput !== undefined) {
			remoteOptions.stdinInput = imagePrefix + remoteOptions.stdinInput;
		} else if (remoteOptions.prompt) {
			remoteOptions.prompt = imagePrefix + remoteOptions.prompt;
		}
	}

	// Build the command line
	// For the script, we use simple quoting since we're not going through shell parsing layers
	// A home-relative path argument (a `~/ref` Additional Directory grant) keeps its `~`
	// expandable, since only the remote knows its own home.
	const cmdParts = [remoteOptions.command, ...remoteOptions.args.map(shellEscapeRemoteArg)];

	// Add image args for file-based agents (decoded temp files on remote)
	if (imageArgParts.length > 0) {
		cmdParts.push(...imageArgParts);
	}

	// Add prompt as final argument if provided and not sending via stdin passthrough
	const hasStdinInput = remoteOptions.stdinInput !== undefined;
	if (remoteOptions.prompt && !hasStdinInput) {
		cmdParts.push(shellEscape(remoteOptions.prompt));
	}

	// Capture the bare agent invocation (command + args) for display in Process Details.
	// This excludes the PATH bootstrap, the `exec` wrapper, and any temp-file cleanup.
	const remoteCommandLine = cmdParts.join(' ');

	// When remote temp files exist, don't use exec (which replaces the shell) so that
	// cleanup commands can run after the agent exits. Bash reads the script a line at a time, and what
	// follows this line is the prompt, so the SAME line ends the shell: otherwise bash would run what the
	// agent left unread. It ends with the agent's status, not that of `rm`. When no temp files, use exec for
	// a cleaner process tree. When stdinInput is provided, the prompt will be appended
	// after the script and passed through to the command via stdin inheritance.
	if (allRemoteTempPaths.length > 0) {
		const rmPaths = allRemoteTempPaths.map((p) => shellEscape(p)).join(' ');
		scriptLines.push(
			`${cmdParts.join(' ')}; __maestro_status=$?; rm -f ${rmPaths}; exit "$__maestro_status"`
		);
	} else {
		scriptLines.push(`exec ${cmdParts.join(' ')}`);
	}

	// Build the final stdin content: script + optional prompt passthrough
	// The script ends with exec, which replaces bash with the target command
	// Any content after the script (the prompt) is read by the exec'd command from stdin
	let stdinScript = scriptLines.join('\n') + '\n';

	if (hasStdinInput && remoteOptions.stdinInput) {
		// Append the prompt after the script - it will be passed through to the exec'd command
		// No escaping needed - the prompt is never parsed by any shell
		stdinScript += remoteOptions.stdinInput;
	}

	logger.info('SSH command built with stdin script', '[ssh-command-builder]', {
		host: config.host,
		username: config.username || '(using SSH config/system default)',
		port: config.port,
		sshPath,
		sshArgsCount: args.length,
		scriptLineCount: scriptLines.length,
		stdinLength: stdinScript.length,
		hasStdinInput,
		stdinInputLength: remoteOptions.stdinInput?.length,
	});

	return {
		command: sshPath,
		args,
		stdinScript,
		remoteTempImagePaths: allRemoteTempPaths.length > 0 ? allRemoteTempPaths : undefined,
		remoteCommandLine,
	};
}

/**
 * The remote and env for a one-shot command that runs as one agent (a discovery
 * probe): the agent's vars over the remote's, and a blank agent value cancels
 * the remote's value instead of falling back to it. {@link buildSshCommand}
 * merges `config.remoteEnv` under `env`, so the config returned carries none:
 * the layering is done once, here.
 */
export function agentEnvOverRemote(
	config: SshRemoteConfig,
	agentEnv: Record<string, string | undefined> = {}
): { config: SshRemoteConfig; env: Record<string, string> } {
	const layered: Record<string, string> = { ...(config.remoteEnv || {}) };
	for (const [key, value] of Object.entries(agentEnv)) {
		if (value !== undefined) layered[key] = value;
	}
	return { config: { ...config, remoteEnv: {} }, env: stripBlankEnvVars(layered) };
}

/**
 * Build SSH command and arguments for remote execution.
 *
 * This function constructs the complete SSH invocation to execute
 * a command on a remote host. It uses the SSH config for authentication
 * details and builds a properly escaped remote command string.
 *
 * When config.useSshConfig is true, the function relies on ~/.ssh/config
 * for connection settings (User, IdentityFile, Port, HostName) and only
 * passes the Host pattern to SSH. This allows leveraging existing SSH
 * configurations including ProxyJump for bastion hosts.
 *
 * @param config SSH remote configuration
 * @param remoteOptions Options for the remote command (command, args, cwd, env)
 * @returns Object with 'ssh' command and arguments array
 *
 * @example
 * // Direct connection (no SSH config)
 * buildSshCommand(
 *   { host: 'dev.example.com', port: 22, username: 'user', privateKeyPath: '~/.ssh/id_ed25519', ... },
 *   { command: 'claude', args: ['--print', 'hello'], cwd: '/home/user/project' }
 * )
 * // => {
 * //   command: 'ssh',
 * //   args: [
 * //     '-i', '/Users/me/.ssh/id_ed25519',
 * //     '-o', 'BatchMode=yes',
 * //     '-o', 'StrictHostKeyChecking=accept-new',
 * //     '-o', 'ConnectTimeout=10',
 * //     '-p', '22',
 * //     'user@dev.example.com',
 * //     "cd '/home/user/project' && 'claude' '--print' 'hello'"
 * //   ]
 * // }
 *
 * @example
 * // Using SSH config (useSshConfig: true)
 * buildSshCommand(
 *   { host: 'dev-server', useSshConfig: true, ... },
 *   { command: 'claude', args: ['--print', 'hello'] }
 * )
 * // => {
 * //   command: 'ssh',
 * //   args: [
 * //     '-o', 'BatchMode=yes',
 * //     '-o', 'StrictHostKeyChecking=accept-new',
 * //     '-o', 'ConnectTimeout=10',
 * //     'dev-server',  // SSH will look up settings from ~/.ssh/config
 * //     "'claude' '--print' 'hello'"
 * //   ]
 * // }
 */
export async function buildSshCommand(
	config: SshRemoteConfig,
	remoteOptions: RemoteCommandOptions
): Promise<SshCommandResult> {
	if (remoteOptions.promptArtifact) return buildSshCommandWithStdin(config, remoteOptions);
	const args: string[] = [];

	// Resolve the SSH binary path (handles packaged Electron apps where PATH is limited)
	const sshPath = await resolveSshPath();

	// Decide whether we need to force a TTY for the remote command.
	// Historically we forced a TTY for Claude Code when running with `--print`.
	// However, for stream-json input (sending JSON via stdin) a TTY injects terminal
	// control sequences that corrupt the stream. Only enable forced TTY for cases
	// that explicitly require it (e.g., `--print` without `--input-format stream-json`).
	const remoteArgs = remoteOptions.args || [];
	const hasPrintFlag = remoteArgs.includes('--print');
	const hasStreamJsonInput = remoteOptions.useStdin
		? true
		: remoteArgs.includes('--input-format') && remoteArgs.includes('stream-json');
	const forceTty = Boolean(hasPrintFlag && !hasStreamJsonInput);

	// Log the decision so callers can debug why a TTY was or was not forced
	logger.debug('SSH TTY decision', '[ssh-command-builder]', {
		host: config.host,
		useStdinFlag: !!remoteOptions.useStdin,
		hasPrintFlag,
		hasStreamJsonInput,
		forceTty,
	});

	if (forceTty) {
		// -tt must come first for reliable forced allocation in some SSH implementations
		args.push('-tt');
	}

	// Default SSH options for non-interactive operation, plus this remote's
	// overrides. These are always needed to ensure BatchMode behavior. When
	// `forceTty` is true RequestTTY becomes `force` so SSH allocates a TTY even
	// in non-interactive contexts.
	args.push(
		...sshDestinationArgs(config, {
			forceTty,
			...(remoteOptions.controlPath ? { controlPath: remoteOptions.controlPath } : {}),
		})
	);

	// Merge remote config's environment with the command-specific environment
	// Command-specific env takes precedence over remote config env
	const mergedEnv: Record<string, string> = {
		...(config.remoteEnv || {}),
		...(remoteOptions.env || {}),
	};

	// Use working directory from remoteOptions if provided
	// No cd if not specified - agent will start in remote home directory
	const effectiveCwd = remoteOptions.cwd;

	// Build the remote command string
	const remoteCommand = buildRemoteCommand({
		command: remoteOptions.command,
		args: remoteOptions.args,
		cwd: effectiveCwd,
		env: Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined,
	});

	// Wrap the command with explicit PATH setup instead of sourcing profile files.
	// Profile files often chain to zsh or contain syntax incompatible with -c embedding.
	//
	// CRITICAL: Use /bin/bash (full path) instead of just 'bash' because:
	// SSH passes the command to the remote's login shell (often zsh) which parses it.
	// If we use 'bash', zsh still sources its profile files while resolving the command.
	// Using /bin/bash directly bypasses this - zsh just executes the path without sourcing.
	//
	// We prepend common binary locations to PATH:
	// - ~/.local/bin: Claude Code, pip --user installs
	// - ~/.opencode/bin: OpenCode installer default location
	// - ~/.kilo/bin: Kilo installer default location
	// - ~/.claude/local: Claude Code local-install layout (auto-update bundle)
	// - ~/bin: User scripts
	// - /usr/local/bin: Homebrew on Intel Mac, manual installs
	// - /opt/homebrew/bin: Homebrew on Apple Silicon
	// - ~/.cargo/bin: Rust tools
	// - ~/go/bin: Go default GOBIN (Factory Droid and other Go-based CLIs)
	// - ~/.bun/bin: Bun runtime + bunx-installed CLIs
	// - ~/.deno/bin: Deno-installed CLIs
	// - ~/.nix-profile/bin: Nix user profile binaries
	// - /snap/bin: Linux snap-installed binaries
	// Plus dynamic detection of Node version managers (nvm, fnm, volta, mise, asdf, n)
	// to find npm-installed CLIs like codex, claude, etc.
	//
	// CRITICAL: Use single quotes for the -c argument to prevent the remote shell (often zsh)
	// from parsing the command content. SSH passes the command to the remote's login shell,
	// which parses it before executing. Double quotes allow zsh to interpret $, `, \, etc.
	// Single quotes are parsed literally by zsh - it just passes the content to bash as-is.
	//
	// The inner command uses shellEscape() which handles embedded single quotes via '\'' pattern.
	const wrapOpts =
		remoteOptions.includeNodeVersionManagers === false
			? { includeNodeVersionManagers: false }
			: undefined;
	const wrappedCommand = wrapRemoteCommandWithPath(remoteCommand, wrapOpts);
	args.push(wrappedCommand);

	// Log the command being built - use debug level for hot-path non-agent calls
	// (git/fs probes where includeNodeVersionManagers is false) and info level for
	// agent spawns so they appear in system logs.
	// Env values are masked: an agent's custom vars can carry a credential
	// (ANTHROPIC_API_KEY), and the log is kept in memory, on the console, and on disk.
	const loggedRemoteCommand =
		Object.keys(mergedEnv).length > 0
			? buildRemoteCommand({
					command: remoteOptions.command,
					args: remoteOptions.args,
					cwd: effectiveCwd,
					env: Object.fromEntries(Object.keys(mergedEnv).map((key) => [key, '***'])),
				})
			: remoteCommand;
	const loggedWrappedCommand =
		loggedRemoteCommand === remoteCommand
			? wrappedCommand
			: wrapRemoteCommandWithPath(loggedRemoteCommand, wrapOpts);
	const loggedArgs = [...args.slice(0, -1), loggedWrappedCommand];
	const logBuild =
		remoteOptions.includeNodeVersionManagers === false
			? logger.debug.bind(logger)
			: logger.info.bind(logger);
	logBuild('SSH command built for remote execution', '[ssh-command-builder]', {
		host: config.host,
		username: config.username || '(using SSH config/system default)',
		port: config.port,
		useSshConfig: config.useSshConfig,
		privateKeyPath: config.privateKeyPath ? '***configured***' : '(using SSH config/agent)',
		// Per-remote -o overrides run arbitrary local programs (ProxyCommand) and
		// outlive the session that wrote them, so name them in the log rather than
		// leaving them buried in the argv.
		sshOptionOverrides: config.sshOptions,
		remoteCommand: loggedRemoteCommand,
		wrappedCommand: loggedWrappedCommand,
		envKeys: Object.keys(mergedEnv),
		sshPath,
		sshArgs: args.slice(0, -1),
		sshArgsCount: args.length,
		// Full command for debugging - escape quotes for readability
		fullCommand: `${sshPath} ${loggedArgs.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`,
	});

	return {
		command: sshPath,
		args,
		// Bare agent invocation (command + args) for display in Process Details,
		// without the cd/env prefix or the bash PATH bootstrap wrapper.
		remoteCommandLine: buildShellCommand(remoteOptions.command, remoteOptions.args),
	};
}

/** The shell statements that enter the directory of a protocol agent. */
function remoteDirectoryLines(remote: { cwd: string; inTemporaryDirectory?: boolean }): string[] {
	if (remote.inTemporaryDirectory) {
		return [
			`_maestro_dir=$(mktemp -d "\${TMPDIR:-/tmp}/maestro-agent-XXXXXX" 2>/dev/null) && cd "$_maestro_dir" || { echo ${SSH_PROTOCOL_NO_TEMP_DIR} >&2; exit 1; }`,
			// `exec` keeps the pid `$$` and leaves nothing behind to clean up, so another process
			// waits for the agent to end. A Stop signals the group of the agent and its children,
			// so this one has a group of its own (`set -m`), and its parent is gone. It holds no
			// pipe, so ssh does not wait for it.
			'(set -m; (while kill -0 $$ 2>/dev/null; do sleep 1; done; rm -rf -- "$_maestro_dir") </dev/null >/dev/null 2>&1 &)',
		];
	}
	// No directory is the remote user's home, where ssh starts.
	if (!remote.cwd) return [];
	return [
		`cd ${shellEscapeRemotePath(remote.cwd)} 2>/dev/null || { echo ${SSH_PROTOCOL_NO_CWD} >&2; exit 1; }`,
	];
}

export interface SshProtocolCommand {
	command: string;
	args: string[];
	/** `args` without the remote command, for a second ssh that reaches the same host. */
	connectionArgs: string[];
	/** Write this to stdin first. It holds the environment, so never log it. */
	stdinPrelude: string;
	/** Where the remote records the agent's pid, for a later stop. */
	pidFile: string;
	remoteCommandLine: string;
}

/**
 * Build an ssh command for an agent that speaks a protocol on stdin and stdout.
 *
 * The other two builders each spoil one of the pipes: a script on stdin is where the agent's
 * messages belong, and an inline environment shows its secrets in the local process list. Here
 * the remote command is an argument, and the environment is the first line of stdin. Bash's
 * `read` takes a pipe one byte at a time, so everything after that line is left for the agent.
 *
 * A login shell can print to stdout before our command runs, so the reader of stdout must go
 * through `createRemoteStartFilter()`.
 */
export async function buildSshProtocolCommand(
	config: SshRemoteConfig,
	remote: Pick<RemoteCommandOptions, 'command' | 'args' | 'env'> & {
		cwd: string;
		/** Start in a new empty directory instead of `cwd`. The remote removes it afterwards. */
		inTemporaryDirectory?: boolean;
	}
): Promise<SshProtocolCommand> {
	const sshPath = await resolveSshPath();
	const connectionArgs = sshDestinationArgs(config);
	const pidFile = newRemotePidFilePath();
	const agentCommand = [remote.command, ...remote.args].map(shellEscapeRemoteArg).join(' ');
	const env = {
		...config.remoteEnv,
		...remote.env,
		...folderTrustEnv([], remote.command, remote.args),
	};
	const exports = Object.entries(env)
		.filter(([key]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key))
		// One line, whatever the value: a newline leaves the quotes for `$'\n'`. A function
		// gives it, because `$'` in a replacement text has a meaning of its own.
		.map(([key, value]) => `${key}=${shellEscape(value).replace(/\n/g, () => `'$'\\n''`)}`);
	const folderTrustLine = buildRemoteFolderTrustLine(remote.command, remote.args);
	const script = [
		...remotePidRecordLines(pidFile),
		...remoteDirectoryLines(remote),
		'IFS= read -r _maestro_env || exit 1',
		'eval "$_maestro_env"',
		'unset _maestro_env',
		...(folderTrustLine ? [folderTrustLine] : []),
		`printf '\\n%s\\n%s\\n%s\\n' ${SSH_PROTOCOL_START_MARKER} "$HOME" "$(pwd -P)"`,
		`exec ${agentCommand}`,
	].join('; ');
	logger.info('SSH command built for a protocol agent', '[ssh-command-builder]', {
		host: config.host,
		port: config.port,
		sshPath,
		remoteCwd: remote.cwd,
	});
	return {
		command: sshPath,
		args: [...connectionArgs, wrapRemoteCommandWithPath(script)],
		connectionArgs,
		stdinPrelude: `${exports.length > 0 ? `export ${exports.join(' ')}` : ':'}\n`,
		pidFile,
		remoteCommandLine: agentCommand,
	};
}
