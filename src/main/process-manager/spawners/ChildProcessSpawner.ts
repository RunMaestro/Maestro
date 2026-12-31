// src/main/process-manager/spawners/ChildProcessSpawner.ts

import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as path from 'path';
import * as os from 'os';
import { logger } from '../../utils/logger';
import { createOutputParser } from '../../parsers';
import { getAgentCapabilities } from '../../agents';
import { getAgentDefinition } from '../../agents/definitions';
import type { ProcessConfig, ManagedProcess, SpawnResult } from '../types';
import { DataBufferManager } from '../handlers/DataBufferManager';
import { StdoutHandler } from '../handlers/StdoutHandler';
import { StderrHandler } from '../handlers/StderrHandler';
import { ExitHandler } from '../handlers/ExitHandler';
import { buildChildProcessEnv, collectMaestroEnvVars } from '../utils/envBuilder';
import {
	buildPromptArgv,
	encodeStdinPrompt,
	promptGoesOverStdin,
} from '../../../shared/maestro-lib/launch/prompt-delivery';
import { DEFAULT_QUERY_SOURCE } from '../../../shared/querySource';
import { resolveAgentAccountDir } from '../../../shared/agentAccountDir';
import { readClaudeTurnBaseline } from '../../../shared/claudeCostTracker';
import {
	saveImageToTempFile,
	savePromptToTempFile,
	buildImagePromptPrefix,
	cleanupTempFiles,
} from '../utils/imageUtils';
import { buildStreamJsonMessage } from '../utils/streamJsonBuilder';
import { stripNulBytesFromArgs } from '../utils/argvNulBytes';
import { isPowerShellShell } from '../utils/shellEscape';
import { planSpawnShell } from '../utils/windowsSpawnShell';
import { argsResumeSession } from '../utils/resumeArgs';
import { emitAgentErrorAfterOutput } from '../utils/agentErrorEmit';
import { armStdioCloseWatchdog } from '../utils/stdioCloseWatchdog';
import {
	buildPreLaunchReapScript,
	confirmCarriedRemoteReaps,
	newRemotePidFilePath,
	newRemoteTurnDir,
	PRE_LAUNCH_REAP_REFUSED_EXIT_CODE,
	reapRemoteAgent,
	signalRemoteAgent,
	sshConnectionArgs,
	takePendingRemoteReaps,
	withRemotePidRecord,
	type RemoteSignalTarget,
} from '../../utils/ssh-remote-signal';
import { isWindows } from '../../../shared/platformDetection';
import { isSshConnectionFailure } from '../../../shared/sshConnection';
import type { WindowsShellReason } from '../../../shared/maestro-lib/launch/windows-command';
import { captureException } from '../../utils/sentry';
import { nextSpawnGeneration, isSupersededGeneration } from '../generation';
import {
	startTurn,
	type TurnExit,
	type TurnHandlers,
} from '../../../shared/maestro-lib/run/start-turn';
import {
	buildDurableLaunchScript,
	runDurableSshTurn,
	type DurableTurnExit,
	type DurableTurnOffsets,
} from '../../../shared/maestro-lib/control/ssh-durable-turn';
import {
	forgetDurableTurn,
	keepDurableOffsetsCurrent,
	noteDurableTurn,
	updateDurableTurn,
	recordedDurableTurns,
	type DurableTurnRecord,
} from '../durable-turn-records';
import { noteSshExit } from '../../ssh-reachability';
import {
	INTERACTIVE_STOP_GRACE_MS,
	stopProcess,
} from '../../../shared/maestro-lib/control/termination';
import { superviseAgentProcess } from '../../../shared/maestro-lib/control/agent-process-supervisor';
import type { ParsedEvent } from '../../parsers/agent-output-parser';
import {
	CODEX_STARTUP_TIMEOUT_MS,
	HEADLESS_IDLE_PROFILE,
} from '../../../shared/plugins/headless-agent-timeouts';

// The log line each Windows shell promotion writes (see windowsShellReason).
const WINDOWS_SHELL_LOG_MESSAGES: Record<WindowsShellReason, string> = {
	'bare-exe':
		'[ProcessManager] Auto-enabling shell for Windows to allow PATH resolution of basename exe',
	'batch-file': '[ProcessManager] Auto-enabling shell for Windows to spawn batch-file command',
	'shebang-script': '[ProcessManager] Auto-enabling shell for Windows to execute shell script',
};

/** Prompts longer than this go through a file on Windows; well under PowerShell's ~32K argv cap. */
const PROMPT_FILE_THRESHOLD_CHARS = 24_000;

/**
 * Handles spawning of child processes (non-PTY).
 * Used for AI agents in batch mode and interactive mode.
 */
export class ChildProcessSpawner {
	private stdoutHandler: StdoutHandler;
	private stderrHandler: StderrHandler;
	private exitHandler: ExitHandler;
	private readonly supervisions = new Map<string, () => void>();

	constructor(
		private processes: Map<string, ManagedProcess>,
		private emitter: EventEmitter,
		private bufferManager: DataBufferManager
	) {
		this.stdoutHandler = new StdoutHandler({
			processes: this.processes,
			emitter: this.emitter,
			bufferManager: this.bufferManager,
		});
		this.stderrHandler = new StderrHandler({
			processes: this.processes,
			emitter: this.emitter,
		});
		this.exitHandler = new ExitHandler({
			processes: this.processes,
			emitter: this.emitter,
			bufferManager: this.bufferManager,
		});
	}

	/**
	 * Spawn a child process for a session
	 */
	spawn(config: ProcessConfig): SpawnResult {
		const {
			sessionId,
			toolType,
			cwd,
			command,
			args,
			prompt,
			images,
			imageArgs,
			imagePromptBuilder,
			promptArgs,
			promptFileArgs,
			contextWindow,
			ompModelCatalogKey,
			customEnvVars,
			shellEnvVars,
			noPromptSeparator,
			sendPromptViaStdin,
		} = config;

		const hasImages = images && images.length > 0;
		const capabilities = getAgentCapabilities(toolType);
		const promptArtifact = config.promptArtifact ? { ...config.promptArtifact } : undefined;
		if (promptArtifact) {
			const remote = promptArtifact.owner === 'remote';
			let fileArgs: string[] | undefined;
			try {
				if (!remote) fileArgs = getAgentDefinition(toolType)?.promptFileArgs?.(promptArtifact.path);
			} catch {
				return { pid: -1, success: false, error: 'Prompt-file arguments could not be validated.' };
			}
			if (
				remote
					? !config.sshStdinScript ||
						!config.sshRemoteId ||
						promptArtifact.sshRemoteId !== config.sshRemoteId ||
						!sshConnectionArgs(args)
					: !!config.sshRemoteId ||
						!!config.sshStdinScript ||
						!fileArgs?.length ||
						fileArgs.length > args.length ||
						!fileArgs.every((arg, index) => args[args.length - fileArgs.length + index] === arg)
			) {
				return {
					pid: -1,
					success: false,
					error: 'Prompt-file delivery does not match its host plan.',
				};
			}
		} else if (getAgentDefinition(toolType)?.promptFile && (prompt !== undefined || hasImages)) {
			return {
				pid: -1,
				success: false,
				error: 'Explicit prompt-file delivery must be planned before child spawning.',
			};
		}

		// Check if prompt will be sent via stdin instead of command line
		// This is critical for SSH remote execution to avoid shell escaping issues
		// Also critical on Windows: when using stream-json output mode, the prompt is sent
		// via stdin (see stream-json stdin write below). Adding it as a CLI arg too would
		// exceed cmd.exe's ~8191 character command line limit, causing immediate exit code 1.
		//
		// IMPORTANT: Only match --input-format stream-json, NOT --output-format stream-json.
		// Matching --output-format caused promptViaStdin to be always true for Claude Code
		// (whose default args include --output-format stream-json), which prevented
		// --input-format stream-json from being added when sending images, causing Claude
		// to interpret the raw JSON+base64 blob as plain text and blow the token limit.
		const argsHaveInputStreamJson = args.some(
			(arg, i) => arg === 'stream-json' && i > 0 && args[i - 1] === '--input-format'
		);

		// The launch plan (`resolvePromptDelivery`) already decides this. It is the
		// safety net for a caller that skips the plan (tab naming, grooming): on
		// Linux and macOS a prompt past the argv limit fails the spawn with E2BIG
		// (MAESTRO-VR), and a provider with `keepPromptOffArgv` never shows its
		// prompt in the process list. Local spawns only: an SSH spawn's prompt
		// belongs to the remote command or script.
		const promptMovedToStdin =
			!!prompt &&
			!hasImages &&
			!isWindows() &&
			!sendPromptViaStdin &&
			!argsHaveInputStreamJson &&
			!config.sendPromptViaStdinRaw &&
			!config.promptAlreadyInArgs &&
			!config.sshStdinScript &&
			!config.sshRemoteCommand &&
			!config.sshRemoteId &&
			promptGoesOverStdin({ ...getAgentDefinition(toolType), capabilities }, prompt, {
				isWindowsHost: false,
			});
		const sendPromptViaStdinRaw = !!config.sendPromptViaStdinRaw || promptMovedToStdin;

		const promptViaStdin = sendPromptViaStdin || sendPromptViaStdinRaw || argsHaveInputStreamJson;

		// Build final args based on batch mode and images
		// Track whether the prompt was added to CLI args (used later to decide stdin behavior)
		let finalArgs: string[];
		let tempFiles: string[] = [];
		// effectivePrompt may be modified (e.g., image path prefix prepended for resume mode)
		let effectivePrompt = promptArtifact ? undefined : prompt;
		// If the caller pre-embedded the prompt in args (e.g., SSH tab naming wraps it
		// inside bash -c), skip the appending paths below and treat it as already-added.
		let promptAddedToArgs = !!config.promptAlreadyInArgs;

		const deliverPromptFile = promptFileArgs ?? getAgentDefinition(toolType)?.promptFileArgs;
		const appendPromptArgs = (text: string): void => {
			// File-backed delivery avoids both Windows' argv length limit AND shell
			// argument word-splitting (e.g. PowerShell 5.1 stripping double quotes when
			// invoking native .exe binaries like `omp.exe`, which otherwise splits one
			// quoted/multiline prompt or synopsis into 4-18 separate positional turns).
			const needsFileOnWindows =
				isWindows() &&
				!!deliverPromptFile &&
				(text.length > PROMPT_FILE_THRESHOLD_CHARS || /["\r\n&|<>^%!]/.test(text));
			const promptFilePath = needsFileOnWindows ? savePromptToTempFile(text) : null;
			if (promptFilePath && deliverPromptFile) {
				tempFiles.push(promptFilePath);
				finalArgs = [...finalArgs, ...deliverPromptFile(promptFilePath)];
				logger.info('[ProcessManager] Delivering prompt through a temp file', 'ProcessManager', {
					sessionId,
					toolType,
					promptLength: text.length,
				});
			} else {
				finalArgs = [...finalArgs, ...buildPromptArgv({ promptArgs, noPromptSeparator }, text)];
			}
			promptAddedToArgs = true;
		};

		if (promptArtifact) {
			// The canonical plan already owns the complete content and file argv.
			// No image files, stdin prompt or legacy Windows attachment may compete.
			finalArgs = [...args];
			promptAddedToArgs = true;
		} else if (hasImages && prompt && capabilities.supportsStreamJsonInput) {
			// For agents that support stream-json input (like Claude Code)
			// Always add --input-format stream-json when sending images via stdin.
			// This flag is required for Claude Code to parse the JSON+base64 message
			// correctly; without it, the raw JSON is treated as plain text prompt.
			const needsInputFormat = !args.includes('--input-format')
				? ['--input-format', 'stream-json']
				: [];
			finalArgs = [...args, ...needsInputFormat];
			// Prompt will be sent via stdin as stream-json with embedded images (not in CLI args)
		} else if (hasImages && prompt && (imageArgs || imagePromptBuilder)) {
			// For agents that use file-based image args (like Codex, OpenCode) or
			// prompt-embedded image mentions (like Copilot's @path syntax)
			finalArgs = [...args];
			tempFiles = [];
			for (let i = 0; i < images.length; i++) {
				const tempPath = saveImageToTempFile(images[i], i);
				if (tempPath) {
					tempFiles.push(tempPath);
				}
			}

			const isResumeWithPromptEmbed =
				capabilities.imageResumeMode === 'prompt-embed' && args.some((a) => a === 'resume');
			const shouldEmbedImagesInPrompt = !!imagePromptBuilder || isResumeWithPromptEmbed;

			if (shouldEmbedImagesInPrompt) {
				// Some agents consume images by mentioning temp file paths inside the prompt
				// instead of accepting a dedicated CLI image flag.
				const imagePrefix = imagePromptBuilder
					? imagePromptBuilder(tempFiles)
					: buildImagePromptPrefix(tempFiles);
				effectivePrompt = imagePrefix + prompt;
				if (!promptViaStdin) {
					appendPromptArgs(effectivePrompt);
				}
				logger.debug('[ProcessManager] Embedded image paths in prompt', 'ProcessManager', {
					sessionId,
					imageCount: images.length,
					tempFiles: tempFiles,
					embedMode: imagePromptBuilder ? 'prompt-builder' : 'resume-prompt-embed',
					promptViaStdin,
				});
			} else {
				// Initial spawn: use -i flag as before
				for (const tempPath of tempFiles) {
					if (!imageArgs) {
						continue;
					}
					finalArgs = [...finalArgs, ...imageArgs(tempPath)];
				}
				if (!promptViaStdin) {
					appendPromptArgs(prompt);
				}
				logger.debug('[ProcessManager] Using file-based image args', 'ProcessManager', {
					sessionId,
					imageCount: images.length,
					tempFiles: tempFiles,
					promptViaStdin,
				});
			}
		} else if (prompt && !promptViaStdin && !promptAddedToArgs) {
			finalArgs = args;
			appendPromptArgs(prompt);
		} else {
			finalArgs = args;
		}

		// Some CLIs need an explicit query source to avoid opening their interactive UI.
		// SSH scripts own their remote arguments and must not receive local stdin flags.
		if (
			sendPromptViaStdinRaw &&
			effectivePrompt &&
			!config.sshStdinScript &&
			!config.promptAlreadyInArgs
		) {
			const stdinPromptArgs = getAgentDefinition(toolType)?.stdinPromptArgs;
			if (stdinPromptArgs) finalArgs = [...finalArgs, ...stdinPromptArgs];
		}

		// A NUL byte anywhere in argv makes Node refuse the spawn outright (MAESTRO-153).
		const nulSafe = stripNulBytesFromArgs(finalArgs);
		if (nulSafe.stripped > 0) {
			finalArgs = nulSafe.args;
			logger.warn('[ProcessManager] Dropped NUL bytes from agent arguments', 'ProcessManager', {
				sessionId,
				toolType,
				strippedCount: nulSafe.stripped,
			});
		}

		// Log metadata only: prompts and argv can contain private user or playbook text.
		const spawnConfigLogFn = isWindows() ? logger.info.bind(logger) : logger.debug.bind(logger);
		spawnConfigLogFn('[ProcessManager] spawn() config', 'ProcessManager', {
			sessionId,
			toolType,
			platform: process.platform,
			hasPrompt: !!prompt,
			promptLength: prompt?.length,
			hasImages,
			hasImageArgs: !!imageArgs,
			tempFilesCount: tempFiles.length,
			command,
			commandHasExtension: path.extname(command).length > 0,
			baseArgsCount: args.length,
			finalArgsCount: finalArgs.length,
		});

		try {
			// Build environment
			const isResuming = argsResumeSession(args);
			const env = buildChildProcessEnv(
				customEnvVars,
				isResuming,
				shellEnvVars,
				config.extraPathDirs,
				config.querySource
			);

			// Log environment variable application for troubleshooting
			if (shellEnvVars && Object.keys(shellEnvVars).length > 0) {
				const globalVarKeys = Object.keys(shellEnvVars);
				logger.debug('[ProcessManager] Applying global environment variables', 'ProcessManager', {
					sessionId: config.sessionId,
					globalVarCount: globalVarKeys.length,
					globalVarKeys: globalVarKeys.slice(0, 10), // First 10 keys for visibility
					hasCustomVars: !!(customEnvVars && Object.keys(customEnvVars).length > 0),
					customVarCount: customEnvVars ? Object.keys(customEnvVars).length : 0,
				});
			}

			logger.debug('[ProcessManager] About to spawn child process', 'ProcessManager', {
				command,
				argsCount: finalArgs.length,
				cwd,
				PATH: env.PATH?.substring(0, 150),
				hasStdio: 'default (pipe)',
			});

			// Handle Windows shell requirements. Respect an explicit runInShell, and
			// auto-enable a shell on Windows when the command cannot be spawned
			// directly: a bare .exe (PATH resolution), a .cmd/.bat shim (spawn EINVAL
			// since the CVE-2024-27980 fix, MAESTRO-Q8), or an extensionless shebang
			// script. The decision lives in planSpawnShell(); the logging stays here.
			const shellPlan = planSpawnShell(command, finalArgs, {
				runInShell: config.runInShell,
				shell: config.shell,
			});
			const { command: spawnCommand, args: spawnArgs, shell: spawnShell } = shellPlan;

			if (shellPlan.autoReason) {
				logger.info(
					WINDOWS_SHELL_LOG_MESSAGES[shellPlan.autoReason],
					'ProcessManager',
					shellPlan.shebang !== undefined ? { command, shebang: shellPlan.shebang } : { command }
				);
			}

			if (isWindows() && spawnShell !== false) {
				logger.debug(
					'[ProcessManager] Forcing shell=true for agent spawn on Windows (runInShell or auto)',
					'ProcessManager',
					{ command }
				);
				const shellPath = typeof config.shell === 'string' ? config.shell : undefined;
				const shellType = isPowerShellShell(shellPath) ? 'PowerShell' : 'cmd.exe';
				logger.info(`[ProcessManager] Escaped args for ${shellType}`, 'ProcessManager', {
					originalArgsCount: finalArgs.length,
					escapedArgsCount: spawnArgs.length,
					escapedPromptArgLength: spawnArgs[spawnArgs.length - 1]?.length,
					argsModified: finalArgs.some((arg, i) => arg !== spawnArgs[i]),
				});
			}

			// Log spawn details
			const spawnLogFn = isWindows() ? logger.info.bind(logger) : logger.debug.bind(logger);
			spawnLogFn('[ProcessManager] About to spawn with shell option', 'ProcessManager', {
				sessionId,
				spawnCommand,
				// show the actual shell value passed to spawn (boolean or shell path)
				spawnShell: typeof spawnShell === 'string' ? spawnShell : !!spawnShell,
				isWindows: isWindows(),
				argsCount: spawnArgs.length,
				promptArgLength: prompt ? spawnArgs[spawnArgs.length - 1]?.length : undefined,
			});

			const isBatchMode = !!promptArtifact || !!prompt;
			// Detect JSON streaming mode from args or config flag
			// IMPORTANT: SSH stdin script mode (sshStdinScript) MUST enable stream-json parsing
			// because the SSH command wraps the actual agent command. Without this, the output
			// parser won't process JSON output from remote agents, causing raw JSON to display.
			// NOTE: sendPromptViaStdinRaw sends RAW text (not JSON), so it should NOT set isStreamJsonMode
			// Use the pre-prompt args for detection to avoid false positives from prompt content
			// (e.g., a prompt like "Explain --json" should not flip isStreamJsonMode)
			const cliArgs = promptAddedToArgs ? args : finalArgs;
			const argsContain = (pattern: string) => cliArgs.some((arg) => arg.includes(pattern));
			const argsHaveFlagValue = (flag: string, value: string) =>
				cliArgs.some(
					(arg, index) =>
						arg === `${flag}=${value}` || (arg === flag && cliArgs[index + 1] === value)
				);

			// Create a fresh output parser instance for this process (not the shared singleton)
			// to isolate mutable state like tool name tracking across concurrent sessions
			const outputParser = createOutputParser(toolType) || undefined;

			// Claude reports its cost and per-model usage as running SESSION totals.
			// Hand its parser the session's total as this turn starts, read from
			// the transcript it resumes, so the usage it emits is this turn's
			// alone (see src/shared/claudeCostTracker.ts).
			const resumeSessionId = config.agentSessionId ?? resumeIdFromArgs(args);
			if (toolType === 'claude-code' && resumeSessionId && outputParser?.primeResumedSession) {
				outputParser.primeResumedSession(
					resumeSessionId,
					readClaudeTurnBaseline({
						resumeSessionId,
						cwd,
						env,
						homeDir: os.homedir(),
						remote: !!config.sshRemoteId,
					})
				);
			}

			const isStreamJsonMode =
				argsContain('stream-json') ||
				argsContain('--json') ||
				argsHaveFlagValue('--format', 'json') ||
				argsHaveFlagValue('--output-format', 'json') ||
				(hasImages && !!prompt) ||
				!!config.sendPromptViaStdin ||
				!!config.sshStdinScript ||
				!!outputParser; // Agents with output parsers use streaming JSONL, not batch JSON

			// What travels on stdin, decided before the process exists:
			// - SSH stdin script mode sends the entire script to /bin/bash on the
			//   remote, which bypasses all shell escaping issues.
			// - Raw stdin mode sends the prompt as literal text (non-stream-json
			//   agents on Windows). PowerShell treats the input as literal text, NOT
			//   as code to parse, so no escaping is needed.
			// - Stream-json mode sends the message as JSON, but only when the prompt
			//   was NOT already added to the CLI args. Without that guard, agents like
			//   Codex (whose --json flag sets isStreamJsonMode for output parsing)
			//   would receive the prompt both as a CLI arg and as stream-json stdin.
			// - Anything written here is the whole of what the process gets on
			//   stdin, so stdin is closed behind it. That includes the SSH script
			//   of a turn that carries no local prompt: the remote shell and the
			//   agent it starts both wait for the end of input.
			// - Batch mode with nothing to write closes stdin at once; interactive
			//   mode with nothing to write leaves it open for `ProcessManager.write()`.
			// A stdin-script SSH spawn records the remote agent's pid so Stop can
			// reach it: signalling only the local ssh client leaves it running.
			const remoteArtifactPath =
				promptArtifact?.owner === 'remote' ? promptArtifact.path : undefined;
			const sshRemotePidFile =
				config.sshStdinScript && sshConnectionArgs(finalArgs)
					? newRemotePidFilePath(remoteArtifactPath !== undefined)
					: undefined;

			// "Keep turns running when the connection drops" (off by default): the
			// launch wraps today's script so the agent outlives a lost link, and
			// this machine reattaches to it. Only for a turn whose stdin ends with
			// the prompt and whose remote pid record is the plain one; Codex is
			// left out while its host supervision would read a reconnect's
			// silence as a hung turn. See ssh-durable-turn.ts.
			const durableTurnDir =
				config.sshKeepTurnsOnDisconnect &&
				sshRemotePidFile &&
				remoteArtifactPath === undefined &&
				toolType !== 'codex'
					? newRemoteTurnDir()
					: undefined;

			let stdinText: string | undefined;
			// The earlier turns' reaps this launch carries: a durable launch hands
			// them back to the retry loop when it never reached its agent.
			let takenReaps: RemoteSignalTarget[] = [];
			if (config.sshStdinScript) {
				// An earlier turn on this tab whose connection dropped may still be
				// running remotely, on the session this launch resumes. Stop it here,
				// on the connection that is about to prove the host answers. A
				// prompt-owner launch must stay one compound, so its turn leaves the
				// orphan to the reap's own retries.
				if (sshRemotePidFile && remoteArtifactPath === undefined)
					takenReaps = takePendingRemoteReaps(sessionId, command, finalArgs);
				const orphanReap = buildPreLaunchReapScript(takenReaps);
				// A durable launch runs the reaps before its envelope stages the
				// turn, so a staging failure (a full disk) cannot skip them.
				stdinText = sshRemotePidFile
					? durableTurnDir
						? orphanReap +
							buildDurableLaunchScript(
								withRemotePidRecord(config.sshStdinScript, sshRemotePidFile),
								durableTurnDir,
								sshRemotePidFile
							)
						: orphanReap +
							withRemotePidRecord(config.sshStdinScript, sshRemotePidFile, remoteArtifactPath)
					: config.sshStdinScript;
				logger.debug('[ProcessManager] Sending SSH stdin script', 'ProcessManager', {
					sessionId,
					scriptLength: config.sshStdinScript.length,
				});
			} else if (sendPromptViaStdinRaw && effectivePrompt) {
				stdinText = encodeStdinPrompt(getAgentDefinition(toolType), effectivePrompt);
				logger.debug('[ProcessManager] Sending raw prompt via stdin', 'ProcessManager', {
					sessionId,
					promptLength: effectivePrompt.length,
				});
			} else if (isStreamJsonMode && effectivePrompt && !promptAddedToArgs) {
				const streamJsonMessage = buildStreamJsonMessage(effectivePrompt, images || []);
				stdinText = streamJsonMessage + '\n';
				logger.debug('[ProcessManager] Sending stream-json message via stdin', 'ProcessManager', {
					sessionId,
					messageLength: streamJsonMessage.length,
					imageCount: (images || []).length,
					hasImages: !!(images && images.length > 0),
				});
			} else if (isBatchMode) {
				logger.debug('[ProcessManager] Closing stdin for batch mode', 'ProcessManager', {
					sessionId,
				});
			}

			// The process is started, streamed and settled by the library's run
			// layer, the same one the CLI and Cue use. Everything the renderer
			// hears is still produced here, from the run layer's callbacks, in the
			// same order as before: raw stdout, then the stdout handler; stderr;
			// then exit. A killed predecessor's late events are dropped by the
			// generation check below. `managedProcess` is built once the process
			// exists; every callback that reads it runs later, from the event loop.
			const isSuperseded = (): boolean =>
				isSupersededGeneration(sessionId, managedProcess.spawnGeneration);

			const turnSpec = {
				command: spawnCommand,
				args: spawnArgs,
				cwd,
				env,
				stdin: stdinText,
				shell: spawnShell,
				...(promptArtifact?.owner === 'local' ? { promptArtifact } : {}),
			};
			const turnHandlers: TurnHandlers = {
				onStdout: (output) => {
					if (isSuperseded()) return;
					// Emit raw stdout before processing for live-streaming consumers (e.g., group chat peek).
					// Wrapped in try/catch so a failing listener cannot prevent stdoutHandler from running.
					try {
						this.emitter.emit('raw-stdout', sessionId, output);
					} catch (err) {
						const reported = promptArtifact
							? new Error('Prompt-file output listener failed.')
							: err;
						void captureException(reported);
						logger.error('[ProcessManager] raw-stdout listener error', 'ProcessManager', {
							sessionId,
							error: String(reported),
						});
					}
					this.stdoutHandler.handleData(sessionId, output);
				},
				onStderr: (stderrData) => {
					if (isSuperseded()) return;
					this.stderrHandler.handleData(sessionId, stderrData);
				},
			};
			const turnOptions = {
				// The desktop stops through ProcessManager.interrupt() / kill(),
				// which run the same ladder on this child; the turn's own stop
				// methods are not used here.
				stopGraceMs: INTERACTIVE_STOP_GRACE_MS,
				keepStdinOpen: stdinText === undefined && !isBatchMode,
				// The stdout and stderr handlers keep what the desktop needs; a
				// second copy here would only grow for as long as the process lives.
				stdoutTailLimit: 0,
				stderrTailLimit: 0,
				// The app has no terminal whose Ctrl+C or hangup the agent would
				// miss, so it gets its own group and a Stop ends every tool it
				// started, even one started just before it exited (#1689).
				processGroup: true,
				sessionId,
				label: toolType,
			};
			// Set when the app quit with this durable turn still running: it is
			// recorded for the next launch, so this run neither settles nor cleans it.
			let durableDetached = false;
			const turn: {
				child: ChildProcess;
				done: Promise<TurnExit>;
				restartOffsets?: () => DurableTurnOffsets;
			} = durableTurnDir
				? this.startDurableSshTurn({
						sessionId,
						stdin: stdinText!,
						dir: durableTurnDir,
						pidFile: sshRemotePidFile!,
						sshRemoteId: config.sshRemoteId,
						startAttempt: (stdin, bytes) => startTurn({ ...turnSpec, stdin }, bytes, turnOptions),
						handlers: turnHandlers,
						onAttempt: (child) => {
							managedProcess.childProcess = child;
							managedProcess.pid = child.pid || -1;
							logStreamErrors(child);
							// A reattach has no remote agent of its own to stop at a forced close.
							armStdioCloseWatchdog(child);
						},
						stopReason: () =>
							isSuperseded() || this.processes.get(sessionId) !== managedProcess
								? 'kill'
								: managedProcess.interrupted
									? 'interrupt'
									: null,
					})
				: startTurn(turnSpec, turnHandlers, turnOptions);
			const childProcess = turn.child;

			// A stream error with no listener is an uncaught exception. stdin's is
			// the common one: EPIPE, from a prompt written to a process that has
			// already gone; the exit that follows reports what happened.
			const logStreamErrors = (child: ChildProcess): void => {
				child.stdin?.on('error', (err) => {
					const errorCode = (err as NodeJS.ErrnoException).code;
					if (errorCode === 'EPIPE') {
						logger.debug(
							'[ProcessManager] stdin EPIPE - process closed before write completed',
							'ProcessManager',
							{ sessionId }
						);
					} else {
						logger.error('[ProcessManager] stdin error', 'ProcessManager', {
							sessionId,
							error: promptArtifact ? 'Prompt-file process stdin failed.' : String(err),
							code: errorCode,
						});
					}
				});
				child.stdout?.on('error', (err) => {
					logger.error('[ProcessManager] stdout error', 'ProcessManager', {
						sessionId,
						error: promptArtifact ? 'Prompt-file process stdout failed.' : String(err),
					});
				});
				child.stderr?.on('error', (err) => {
					logger.error('[ProcessManager] stderr error', 'ProcessManager', {
						sessionId,
						error: promptArtifact ? 'Prompt-file process stderr failed.' : String(err),
					});
				});
			};
			logStreamErrors(childProcess);

			logger.debug('[ProcessManager] Child process spawned', 'ProcessManager', {
				sessionId,
				pid: childProcess.pid,
				hasStdout: !!childProcess.stdout,
				hasStderr: !!childProcess.stderr,
				hasStdin: !!childProcess.stdin,
				killed: childProcess.killed,
				exitCode: childProcess.exitCode,
			});

			logger.debug('[ProcessManager] Output parser lookup', 'ProcessManager', {
				sessionId,
				toolType,
				hasParser: !!outputParser,
				parserId: outputParser?.agentId,
				isStreamJsonMode,
				isBatchMode,
				hasSshStdinScript: !!config.sshStdinScript,
				command: config.command,
				argsCount: finalArgs.length,
			});

			const managedProcess: ManagedProcess = {
				sessionId,
				toolType,
				childProcess,
				cwd,
				pid: childProcess.pid || -1,
				isTerminal: false,
				isBatchMode,
				isStreamJsonMode,
				jsonBuffer: isBatchMode ? '' : undefined,
				startTime: Date.now(),
				outputParser,
				stderrBuffer: '',
				stdoutBuffer: '',
				contextWindow,
				ompModelCatalogKey,
				tempFiles: tempFiles.length > 0 ? tempFiles : undefined,
				command,
				// Local argv is display metadata here; withhold the private file path.
				// Remote argv only names SSH and is retained for the existing stop owner.
				args: promptArtifact?.owner === 'local' ? [] : finalArgs,
				querySource: config.querySource,
				tabId: config.tabId,
				projectPath: config.projectPath,
				sshRemoteId: config.sshRemoteId,
				sshRemoteHost: config.sshRemoteHost,
				accountDir: config.sshRemoteId
					? config.accountDir
					: resolveAgentAccountDir({ toolType }, { env, homeDir: os.homedir() }),
				sshRemoteCommand: promptArtifact ? undefined : config.sshRemoteCommand,
				sshRemotePidFile,
				sshRemotePromptArtifactPath: remoteArtifactPath,
				// Only an SSH spawn that opened a steering channel on its remote carries one.
				remoteSteering: config.sshRemoteId ? config.remoteSteering : undefined,
				// Seed from config on resume. Copilot emits `session.resume`
				// (no sessionId) instead of `session.start` when --resume=<id>
				// is set, so StdoutHandler can't populate this from the stream
				// for resumed sessions - without the seed, the post-exit disk
				// reconciliation (`ExitHandler.awaitCopilotShutdown` →
				// `readCopilotFinalAnswer` + `readCopilotShutdownUsage`)
				// short-circuits at its `if (!agentSessionId) return` guard and
				// the renderer falls back to the streamed commentary deltas
				// instead of the authoritative task_complete.summary, and the
				// context-window gauge never receives the on-disk currentTokens
				// snapshot. The stream-derived assignment in
				// `StdoutHandler.emitSessionIdIfNeeded` remains the source of
				// truth for fresh sessions.
				agentSessionId: config.agentSessionId,
				maestroEnvVars: collectMaestroEnvVars(
					shellEnvVars,
					customEnvVars,
					isResuming,
					config.querySource ?? DEFAULT_QUERY_SOURCE
				),
			};

			// A killed process keeps emitting stdio and fires `close` well after
			// ProcessManager has registered a replacement under the same sessionId
			// key (`spawn()` kills the predecessor first, then the spawner re-uses
			// the key). Everything downstream is keyed by sessionId alone, so those
			// late events get attributed to the live successor: its `close` reports
			// the dead turn's exit code (143 after SIGTERM) as the live agent
			// crashing AND deletes the successor's tracking entry, orphaning a
			// process the user can no longer stop.
			//
			// Generation, not map identity: the map answers "am I still the entry?",
			// which stops working the moment the successor finishes and deletes its
			// own entry - at which point a predecessor still draining would look
			// current again. See process-manager/generation.ts.
			this.supervisions.get(sessionId)?.();
			managedProcess.spawnGeneration = nextSpawnGeneration(sessionId);
			this.processes.set(sessionId, managedProcess);
			if (durableTurnDir && sshRemotePidFile) {
				const record = (offsets: DurableTurnOffsets): DurableTurnRecord => ({
					sessionId,
					toolType,
					cwd,
					sshCommand: command,
					sshArgs: finalArgs,
					dir: durableTurnDir,
					pidFile: sshRemotePidFile,
					...offsets,
					isStreamJsonMode,
					isBatchMode,
					tabId: config.tabId,
					projectPath: config.projectPath,
					sshRemoteId: config.sshRemoteId,
					sshRemoteHost: config.sshRemoteHost,
					accountDir: config.accountDir,
					agentSessionId: managedProcess.agentSessionId,
					contextWindow,
					querySource: config.querySource,
					startTime: managedProcess.startTime,
				});
				managedProcess.durableSshTurn = true;
				managedProcess.durableTurnDir = durableTurnDir;
				noteDurableTurn(record({ outOffset: 0, errOffset: 0 }));
				const restartOffsets = () => turn.restartOffsets?.() ?? { outOffset: 0, errOffset: 0 };
				keepDurableOffsetsCurrent(
					{ done: turn.done, restartOffsets },
					{ outOffset: 0, errOffset: 0 },
					(offsets) => updateDurableTurn(record(offsets)),
					() => durableDetached
				);
				managedProcess.detachDurableTurn = () => {
					durableDetached = true;
					updateDurableTurn(record(restartOffsets()));
				};
				// The record goes at once: a quit right behind this kill must not
				// leave the turn for the next launch to pick up again.
				managedProcess.reapDurableTurn = () => {
					forgetDurableTurn(sessionId, durableTurnDir);
					reapRemoteAgent({
						sshCommand: command,
						sshArgs: finalArgs,
						pidFile: sshRemotePidFile,
						sessionId,
						turnDir: durableTurnDir,
					});
				};
			}

			// The run layer settles once the streams have ended, so every line the
			// process wrote has been read by then. A process that never started is
			// reported once, as an error, rather than as an error and then a close.
			let forceCompletion!: () => void;
			const forced = new Promise<undefined>((resolve) => {
				forceCompletion = () => resolve(undefined);
			});
			// Codex exec is one process per turn. Bound startup and semantic silence
			// without an absolute ceiling on healthy desktop turns. Other
			// providers and interactive terminal shells keep their own lifecycle.
			let supervisionFailed = false;
			let supervisionFailure: string | undefined;
			const supervision =
				toolType === 'codex' && (isBatchMode || stdinText !== undefined)
					? superviseAgentProcess(childProcess, {
							startupMs: CODEX_STARTUP_TIMEOUT_MS,
							idle: HEADLESS_IDLE_PROFILE,
							onStop: (reason) => {
								supervisionFailed = true;
								if (isSuperseded()) return;
								if (sshRemotePidFile)
									signalRemoteAgent(
										{
											sshCommand: command,
											sshArgs: finalArgs,
											pidFile: sshRemotePidFile,
											sessionId,
										},
										'terminate'
									);
								// Record failure now, but let termination drain its last bytes.
								// Suppress generic exit classification without suppressing text.
								supervisionFailure = reason;
								managedProcess.errorEmitted = true;
							},
							onForcedStop: forceCompletion,
						})
					: undefined;
			// The existing channel includes whole lines, error envelopes and final
			// unterminated lines. Generation and identity keep a predecessor from
			// consuming a replacement's events under the same session id.
			const onParsedEvent = (sid: string, event: ParsedEvent): void => {
				if (sid === sessionId && !isSuperseded() && this.processes.get(sid) === managedProcess)
					supervision?.observe(event);
			};
			const disposeSupervision = (): void => {
				this.emitter.off('parsed-event', onParsedEvent);
				supervision?.dispose();
				if (this.supervisions.get(sessionId) === supersedeSupervision)
					this.supervisions.delete(sessionId);
			};
			const supersedeSupervision = (): void => {
				// Disposal cancels the supervisor's shared stop ladder. Finish an
				// already-failed predecessor first so SIGTERM resistance cannot leave
				// an unowned writer behind when a replacement takes this session.
				if (supervisionFailed)
					stopProcess(
						{ child: childProcess },
						{ from: 'terminate', graceMs: INTERACTIVE_STOP_GRACE_MS, immediate: true }
					);
				disposeSupervision();
				forceCompletion();
			};
			if (supervision) {
				this.emitter.on('parsed-event', onParsedEvent);
				this.supervisions.set(sessionId, supersedeSupervision);
			}
			void Promise.race([turn.done, forced]).then((completed) => {
				disposeSupervision();
				// Detached at quit: the agent runs on, and the next launch owns the turn.
				if (durableDetached) return;
				// A durable turn has settled (or was given up): its remote dir goes,
				// with the agent if one still runs, retried until the host answers.
				// After a Stop the agent first gets the grace a Stop gives it, but
				// the reap is registered now, before the tab is released, so a next
				// turn launched inside the grace runs it before its own agent.
				if (durableTurnDir && sshRemotePidFile) {
					forgetDurableTurn(sessionId, durableTurnDir);
					reapRemoteAgent(
						{
							sshCommand: command,
							sshArgs: finalArgs,
							pidFile: sshRemotePidFile,
							sessionId,
							turnDir: durableTurnDir,
						},
						undefined,
						managedProcess.interrupted ? INTERACTIVE_STOP_GRACE_MS : 0
					);
				}
				// The launch never reached its agent, refused to start it beside an
				// earlier agent it could not stop, or lost its link or was stopped (it
				// may never have run them): the earlier turns' reaps it carried go back
				// to their retry loop. A reap that already ran ends quietly next time.
				// Until then they stay visible to a successor launch on the tab.
				if (takenReaps.length === 0) {
					// Nothing carried.
				} else if (
					!completed ||
					completed.spawnError ||
					(durableTurnDir && (completed as DurableTurnExit).outcome === 'not-started') ||
					completed.exitCode === PRE_LAUNCH_REAP_REFUSED_EXIT_CODE ||
					// A plain launch proves its reaps ran only by ending cleanly: a
					// lost link, a Stop or a signal may have come before them.
					(!durableTurnDir &&
						(completed.exitCode === null ||
							completed.signal !== null ||
							isSshConnectionFailure(completed.exitCode)))
				)
					for (const target of takenReaps) reapRemoteAgent(target);
				else confirmCarriedRemoteReaps(takenReaps);
				const exit = completed
					? { ...completed, exitCode: supervisionFailed ? 1 : completed.exitCode }
					: {
							exitCode: 1,
							signal: null,
							interrupted: false,
							spawnError: undefined,
							stdinError: undefined,
						};
				if (
					remoteArtifactPath &&
					sshRemotePidFile &&
					(isSuperseded() ||
						managedProcess.interrupted ||
						exit.interrupted ||
						exit.spawnError ||
						exit.stdinError ||
						(exit.exitCode ?? 0) !== 0 ||
						exit.signal)
				) {
					signalRemoteAgent(
						{
							sshCommand: command,
							sshArgs: finalArgs,
							pidFile: sshRemotePidFile,
							sessionId,
							promptArtifactPath: remoteArtifactPath,
						},
						'terminate'
					);
				}
				if (isSuperseded()) {
					// Release only this generation's files, never the current map entry's.
					logger.warn('[ProcessManager] Ignoring exit from superseded process', 'ProcessManager', {
						sessionId,
						pid: childProcess.pid,
						exitCode: exit.exitCode,
						error: exit.spawnError
							? promptArtifact
								? 'Prompt-file process failed to start.'
								: String(exit.spawnError)
							: undefined,
					});
					cleanupTempFiles(managedProcess.tempFiles ?? []);
					managedProcess.tempFiles = undefined;
					return;
				}
				if (exit.spawnError) {
					this.exitHandler.handleError(
						sessionId,
						promptArtifact ? new Error('Prompt-file process failed to start.') : exit.spawnError
					);
					return;
				}
				// The local ssh client failed on its own (a dropped connection, a dead
				// ControlMaster) while the agent on the remote may still be working.
				// The turn settles here regardless, so the agent must stop too: left
				// running it is a second writer on the session, and the next resume
				// (the synopsis, or the user's next send) is refused. A Stop already
				// signalled the remote; a finished agent leaves nothing to signal.
				// The outage that dropped the turn usually refuses the first signal
				// too, so the reap retries until the host answers.
				if (
					sshRemotePidFile &&
					!remoteArtifactPath &&
					!durableTurnDir &&
					!managedProcess.interrupted &&
					((exit.exitCode ?? 0) !== 0 || exit.signal)
				) {
					reapRemoteAgent({
						sshCommand: command,
						sshArgs: finalArgs,
						pidFile: sshRemotePidFile,
						sessionId,
					});
				}
				// Hand the exiting process in explicitly: it may already have been
				// unregistered, and handleExit must settle THIS process rather than
				// whatever currently owns the session id.
				// `signal` is what tells a kill from a clean exit once `code || 0` has
				// turned the killed process's null code into 0. `stdinError` says the
				// prompt never fully reached the agent.
				// ExitHandler parses the final unterminated line and flushes data
				// before exit. Publish our host failure first among exit observers,
				// after that drain, so late output cannot hide or overtake the error.
				const onSupervisedExit = (sid: string): void => {
					if (sid !== sessionId || isSuperseded()) return;
					this.emitter.off('exit', onSupervisedExit);
					if (!supervisionFailure || managedProcess.interrupted) return;
					try {
						emitAgentErrorAfterOutput(
							this.emitter,
							this.bufferManager,
							sessionId,
							managedProcess,
							{
								type: 'agent_crashed',
								source: 'host-supervision',
								message: supervisionFailure,
								recoverable: true,
								agentId: toolType,
								sessionId,
								timestamp: Date.now(),
							},
							{ flushStreamedText: true }
						);
					} catch (error) {
						void captureException(error);
					}
				};
				if (supervisionFailure) this.emitter.prependListener('exit', onSupervisedExit);
				return this.exitHandler
					.handleExit(
						sessionId,
						exit.exitCode || 0,
						managedProcess,
						exit.signal,
						promptArtifact && exit.stdinError
							? new Error('Prompt-file process input failed.')
							: exit.stdinError
					)
					.catch((err) => {
						const reported = promptArtifact
							? new Error('Prompt-file process settlement failed.')
							: err;
						void captureException(reported);
						logger.error('[ProcessManager] handleExit threw', 'ProcessManager', {
							sessionId,
							error: String(reported),
						});
						// handleExit releases the entry immediately before emitting `exit`,
						// so an entry that is still ours means it threw before getting there.
						// Left alone, that entry owns the tab forever: every later spawn is
						// refused as "already running" and the renderer never learns the turn
						// ended. Release it and report the exit so the turn settles.
						if (this.processes.get(sessionId) === managedProcess) {
							this.processes.delete(sessionId);
							this.emitter.emit('exit', sessionId, exit.exitCode || 0);
						}
					})
					.finally(() => this.emitter.off('exit', onSupervisedExit));
			});

			// The run layer settles on `close`, which waits on every holder of the
			// stdio pipes, and an SSH ControlMaster or a stray grandchild can hold
			// them long after the child itself is dead. Without this, a stopped SSH
			// turn left its entry behind and the tab's queue hot-looped against the
			// spawn refusal. Supervised Codex turns already use the shared exit-drain
			// watchdog and remote termination callback above.
			if (!supervision)
				armStdioCloseWatchdog(childProcess, {
					onForceClose: () => {
						logger.warn(
							'[ProcessManager] stdio still open after exit, forcing close',
							'ProcessManager',
							{ sessionId, pid: childProcess.pid }
						);
						// For SSH the open stdio usually means the remote agent is still
						// running behind a ControlMaster. Settling the turn while it keeps
						// working would put a second writer on the session next turn.
						// A durable turn's agent is meant to outlive this channel.
						if (sshRemotePidFile && !durableTurnDir) {
							signalRemoteAgent(
								{
									sshCommand: command,
									sshArgs: finalArgs,
									pidFile: sshRemotePidFile,
									sessionId,
									promptArtifactPath: remoteArtifactPath,
								},
								'terminate'
							);
						}
					},
				});

			return { pid: childProcess.pid || -1, success: !!childProcess.pid };
		} catch (error) {
			cleanupTempFiles(tempFiles);
			const reported = promptArtifact
				? new Error('Prompt-file process could not be started.')
				: error;
			void captureException(reported);
			logger.error('[ProcessManager] Failed to spawn process', 'ProcessManager', {
				error: String(reported),
			});
			return {
				pid: -1,
				success: false,
				error: reported instanceof Error ? reported.message : String(reported),
			};
		}
	}

	/**
	 * Start a durable SSH turn ("Keep turns running when the connection
	 * drops"): the launch, then a reattach after each lost link, as one turn.
	 * The caller's handlers hear one continuous stream; the turn's entry stays
	 * registered, so the tab stays busy and nothing else starts on its session
	 * until the agent ends or the user stops it.
	 */
	private startDurableSshTurn(input: {
		sessionId: string;
		stdin: string;
		dir: string;
		pidFile: string;
		sshRemoteId: string | undefined;
		startAttempt: Parameters<typeof runDurableSshTurn>[1]['startAttempt'];
		handlers: TurnHandlers;
		onAttempt: (child: ChildProcess) => void;
		stopReason: () => 'interrupt' | 'kill' | null;
		resume?: DurableTurnOffsets;
		onReplayStdout?: (text: string) => void;
	}): {
		child: ChildProcess;
		done: Promise<TurnExit>;
		restartOffsets: () => DurableTurnOffsets;
	} {
		const { sessionId, handlers } = input;
		const durable = runDurableSshTurn(input.stdin, {
			dir: input.dir,
			pidFile: input.pidFile,
			startAttempt: input.startAttempt,
			onStdout: (text) => handlers.onStdout?.(text),
			onStderr: (text) => handlers.onStderr?.(text),
			onAttempt: (child) => {
				logger.info('[ProcessManager] Reattached to a durable SSH turn', 'ProcessManager', {
					sessionId,
					pid: child.pid,
				});
				input.onAttempt(child);
			},
			onLinkLost: (exit) => {
				logger.warn(
					'[ProcessManager] SSH link lost under a running turn; reattaching',
					'ProcessManager',
					{
						sessionId,
						exitCode: exit.exitCode,
						signal: exit.signal,
					}
				);
				// The existing outage path: probe the host, raise the unreachable state.
				noteSshExit(input.sshRemoteId, exit.exitCode ?? 255);
			},
			onAttemptError: (error) => {
				void captureException(error);
			},
			stopReason: input.stopReason,
			resume: input.resume,
			onReplayStdout: input.onReplayStdout,
		});
		const done = durable.done.then((exit) => {
			logger.info('[ProcessManager] Durable SSH turn settled', 'ProcessManager', {
				sessionId,
				outcome: exit.outcome,
				exitCode: exit.exitCode,
			});
			return exit;
		});
		return { child: durable.first.child, done, restartOffsets: durable.restartOffsets };
	}

	/**
	 * Durable SSH turns an earlier run of this app left running at quit (see
	 * durable-turn-records.ts). Each is registered at once, so its tab reads
	 * busy to the renderer's first look at the live turns and nothing else
	 * starts on its session (D4), and is reattached by
	 * {@link startRestoredDurableTurns} once a renderer can hear its output.
	 */
	private readonly restoredDurableTurns = new Map<string, () => void>();

	restoreRecordedDurableTurns(): number {
		for (const record of recordedDurableTurns()) {
			if (this.processes.has(record.sessionId)) continue;
			const managedProcess: ManagedProcess = {
				sessionId: record.sessionId,
				toolType: record.toolType,
				cwd: record.cwd,
				pid: -1,
				isTerminal: false,
				isBatchMode: record.isBatchMode,
				isStreamJsonMode: record.isStreamJsonMode,
				jsonBuffer: record.isBatchMode ? '' : undefined,
				startTime: record.startTime,
				outputParser: createOutputParser(record.toolType) || undefined,
				stderrBuffer: '',
				stdoutBuffer: '',
				contextWindow: record.contextWindow,
				command: record.sshCommand,
				args: record.sshArgs,
				querySource: record.querySource,
				tabId: record.tabId,
				projectPath: record.projectPath,
				sshRemoteId: record.sshRemoteId,
				sshRemoteHost: record.sshRemoteHost,
				accountDir: record.accountDir,
				sshRemotePidFile: record.pidFile,
				agentSessionId: record.agentSessionId,
				durableSshTurn: true,
				durableTurnDir: record.dir,
			};
			managedProcess.spawnGeneration = nextSpawnGeneration(record.sessionId);
			this.processes.set(record.sessionId, managedProcess);
			this.restoredDurableTurns.set(record.sessionId, () => {
				managedProcess.stopPendingDurableTurn = undefined;
				this.reattachRestoredTurn(record, managedProcess);
			});
			managedProcess.stopPendingDurableTurn = (how) =>
				this.stopPendingDurableTurn(record, managedProcess, how);
			logger.info(
				'[ProcessManager] Restored a durable SSH turn from the last run',
				'ProcessManager',
				{
					sessionId: record.sessionId,
				}
			);
		}
		return this.restoredDurableTurns.size;
	}

	/** Reattach every turn {@link restoreRecordedDurableTurns} registered. Runs once. */
	startRestoredDurableTurns(): void {
		const starts = [...this.restoredDurableTurns.values()];
		this.restoredDurableTurns.clear();
		for (const start of starts) start();
	}

	/**
	 * Stop or close a restored turn before it reattached. The app quitting
	 * leaves it as it is: the record and the remote turn wait for the next
	 * launch. A close forgets it and reaps its agent and dir at once. A Stop
	 * asks the agent to stop as a Stop does (SIGINT, then the reap after the
	 * grace) and settles the turn as stopped.
	 */
	private stopPendingDurableTurn(
		record: DurableTurnRecord,
		managedProcess: ManagedProcess,
		how: 'interrupt' | 'kill' | 'shutdown'
	): void {
		const { sessionId } = record;
		if (!this.restoredDurableTurns.delete(sessionId)) return;
		managedProcess.stopPendingDurableTurn = undefined;
		if (how === 'shutdown') return;
		const target = {
			sshCommand: record.sshCommand,
			sshArgs: record.sshArgs,
			pidFile: record.pidFile,
			sessionId,
		};
		forgetDurableTurn(sessionId, record.dir);
		if (how === 'interrupt') signalRemoteAgent({ ...target, turnDir: record.dir }, 'interrupt');
		reapRemoteAgent(
			{ ...target, turnDir: record.dir },
			undefined,
			how === 'interrupt' ? INTERACTIVE_STOP_GRACE_MS : 0
		);
		if (how !== 'interrupt') return;
		void this.exitHandler.handleExit(sessionId, 0, managedProcess, 'SIGINT').catch((err) => {
			void captureException(err);
			if (this.processes.get(sessionId) === managedProcess) {
				this.processes.delete(sessionId);
				this.emitter.emit('exit', sessionId, 0);
			}
		});
	}

	private reattachRestoredTurn(record: DurableTurnRecord, managedProcess: ManagedProcess): void {
		const { sessionId } = record;
		const cleanup = (firstDelayMs = 0) =>
			reapRemoteAgent(
				{
					sshCommand: record.sshCommand,
					sshArgs: record.sshArgs,
					pidFile: record.pidFile,
					sessionId,
					turnDir: record.dir,
				},
				undefined,
				firstDelayMs
			);
		const isSuperseded = (): boolean =>
			isSupersededGeneration(sessionId, managedProcess.spawnGeneration);
		// Closed or stopped before a renderer was ready: the user ended the turn.
		if (isSuperseded() || this.processes.get(sessionId) !== managedProcess) {
			forgetDurableTurn(sessionId, record.dir);
			cleanup();
			return;
		}
		const env = buildChildProcessEnv(undefined, true, undefined, undefined, record.querySource);
		const shellPlan = planSpawnShell(record.sshCommand, record.sshArgs, {});
		let detached = false;
		// The output this app received before it restarted is read again into a
		// handler that emits nothing: the new parser and the turn's buffers get
		// back what a reply needs, and the tab hears each byte once.
		const silent = new EventEmitter();
		const replayHandler = new StdoutHandler({
			processes: this.processes,
			emitter: silent,
			bufferManager: new SilentDataBufferManager(this.processes, silent),
		});
		const turn = this.startDurableSshTurn({
			sessionId,
			stdin: '',
			dir: record.dir,
			pidFile: record.pidFile,
			sshRemoteId: record.sshRemoteId,
			resume: { outOffset: record.outOffset, errOffset: record.errOffset },
			onReplayStdout: (output) => {
				if (!isSuperseded()) replayHandler.handleData(sessionId, output);
			},
			startAttempt: (stdin, bytes) =>
				startTurn(
					{
						command: shellPlan.command,
						args: shellPlan.args,
						// ssh needs no working directory; the agent's is on the remote.
						cwd: os.homedir(),
						env,
						stdin,
						shell: shellPlan.shell,
					},
					bytes,
					{
						stopGraceMs: INTERACTIVE_STOP_GRACE_MS,
						keepStdinOpen: false,
						stdoutTailLimit: 0,
						stderrTailLimit: 0,
						processGroup: true,
						sessionId,
						label: record.toolType,
					}
				),
			handlers: {
				onStdout: (output) => {
					if (isSuperseded()) return;
					try {
						this.emitter.emit('raw-stdout', sessionId, output);
					} catch (err) {
						void captureException(err);
					}
					this.stdoutHandler.handleData(sessionId, output);
				},
				onStderr: (text) => {
					if (isSuperseded()) return;
					this.stderrHandler.handleData(sessionId, text);
				},
			},
			onAttempt: (child) => {
				managedProcess.childProcess = child;
				managedProcess.pid = child.pid || -1;
				armStdioCloseWatchdog(child);
			},
			stopReason: () =>
				isSuperseded() || this.processes.get(sessionId) !== managedProcess
					? 'kill'
					: managedProcess.interrupted
						? 'interrupt'
						: null,
		});
		managedProcess.childProcess = turn.child;
		managedProcess.pid = turn.child.pid || -1;
		armStdioCloseWatchdog(turn.child);
		const recordAt = (offsets: DurableTurnOffsets): DurableTurnRecord => ({
			...record,
			...offsets,
			agentSessionId: managedProcess.agentSessionId,
		});
		keepDurableOffsetsCurrent(
			turn,
			{ outOffset: record.outOffset, errOffset: record.errOffset },
			(offsets) => updateDurableTurn(recordAt(offsets)),
			() => detached
		);
		managedProcess.detachDurableTurn = () => {
			detached = true;
			updateDurableTurn(recordAt(turn.restartOffsets()));
		};
		managedProcess.reapDurableTurn = () => {
			forgetDurableTurn(sessionId, record.dir);
			cleanup();
		};
		void turn.done.then((exit) => {
			if (detached) return;
			forgetDurableTurn(sessionId, record.dir);
			cleanup(managedProcess.interrupted ? INTERACTIVE_STOP_GRACE_MS : 0);
			if (isSuperseded()) return;
			if (exit.spawnError) {
				this.exitHandler.handleError(sessionId, exit.spawnError);
				return;
			}
			return this.exitHandler
				.handleExit(sessionId, exit.exitCode || 0, managedProcess, exit.signal)
				.catch((err) => {
					void captureException(err);
					// As in spawn(): an entry left behind would own the tab forever.
					if (this.processes.get(sessionId) === managedProcess) {
						this.processes.delete(sessionId);
						this.emitter.emit('exit', sessionId, exit.exitCode || 0);
					}
				});
		});
	}
}

/**
 * The buffer manager of a durable turn's replay after a restart: the replayed
 * output was delivered before the restart, so none of it is buffered or sent.
 */
class SilentDataBufferManager extends DataBufferManager {
	override emitDataBuffered(): void {}
	override flushDataBuffer(): void {}
}

/** The session id a `--resume <id>` (or `--resume=<id>`) argument names, if any. */
function resumeIdFromArgs(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === '--resume') return args[i + 1] || undefined;
		if (arg.startsWith('--resume=')) return arg.slice('--resume='.length) || undefined;
	}
	return undefined;
}
