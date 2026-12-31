// src/main/process-manager/spawners/ChildProcessSpawner.ts

import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { logger } from '../../utils/logger';
import { createOutputParser } from '../../parsers';
import { getAgentCapabilities } from '../../agents';
import { getAgentDefinition } from '../../agents/definitions';
import type { ProcessConfig, ManagedProcess, SpawnResult } from '../types';
import type { DataBufferManager } from '../handlers/DataBufferManager';
import { StdoutHandler } from '../handlers/StdoutHandler';
import { StderrHandler } from '../handlers/StderrHandler';
import { ExitHandler } from '../handlers/ExitHandler';
import { buildChildProcessEnv, collectMaestroEnvVars } from '../utils/envBuilder';
import { DEFAULT_QUERY_SOURCE } from '../../../shared/querySource';
import { readClaudeTurnBaseline } from '../../../shared/claudeCostTracker';
import { saveImageToTempFile, buildImagePromptPrefix } from '../utils/imageUtils';
import { buildStreamJsonMessage } from '../utils/streamJsonBuilder';
import { stripNulBytesFromArgs } from '../utils/argvNulBytes';
import { promptExceedsPosixArgvLimit } from '../utils/promptArgvLimit';
import { escapeArgsForShell, isPowerShellShell } from '../utils/shellEscape';
import { armStdioCloseWatchdog } from '../utils/stdioCloseWatchdog';
import {
	newRemotePidFilePath,
	signalRemoteAgent,
	sshConnectionArgs,
	withRemotePidRecord,
} from '../../utils/ssh-remote-signal';
import { isWindows } from '../../../shared/platformDetection';
import { captureException } from '../../utils/sentry';
import { nextSpawnGeneration, isSupersededGeneration } from '../generation';

/**
 * Handles spawning of child processes (non-PTY).
 * Used for AI agents in batch mode and interactive mode.
 */
export class ChildProcessSpawner {
	private stdoutHandler: StdoutHandler;
	private stderrHandler: StderrHandler;
	private exitHandler: ExitHandler;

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
			contextWindow,
			ompModelCatalogKey,
			customEnvVars,
			shellEnvVars,
			noPromptSeparator,
			sendPromptViaStdin,
		} = config;

		const hasImages = images && images.length > 0;
		const capabilities = getAgentCapabilities(toolType);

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

		// Callers move the prompt to stdin only on Windows. On Linux and macOS a
		// prompt past the argv limit (a long group chat history, a big Cue
		// payload) fails the spawn with E2BIG (MAESTRO-VR), so send it as raw
		// stdin instead when the agent reads its prompt there. Local spawns only:
		// an SSH spawn's prompt belongs to the remote command or script.
		const promptTooLongForArgv =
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
			capabilities.supportsPromptViaStdin &&
			promptExceedsPosixArgvLimit(prompt);
		const sendPromptViaStdinRaw = !!config.sendPromptViaStdinRaw || promptTooLongForArgv;
		if (promptTooLongForArgv) {
			logger.info(
				'[ProcessManager] Prompt too long for argv, sending via stdin',
				'ProcessManager',
				{
					sessionId,
					toolType,
					promptLength: prompt?.length,
				}
			);
		}

		const promptViaStdin = sendPromptViaStdin || sendPromptViaStdinRaw || argsHaveInputStreamJson;

		// Build final args based on batch mode and images
		// Track whether the prompt was added to CLI args (used later to decide stdin behavior)
		let finalArgs: string[];
		let tempImageFiles: string[] = [];
		// effectivePrompt may be modified (e.g., image path prefix prepended for resume mode)
		let effectivePrompt = prompt;
		// If the caller pre-embedded the prompt in args (e.g., SSH tab naming wraps it
		// inside bash -c), skip the appending paths below and treat it as already-added.
		let promptAddedToArgs = !!config.promptAlreadyInArgs;

		if (hasImages && prompt && capabilities.supportsStreamJsonInput) {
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
			tempImageFiles = [];
			for (let i = 0; i < images.length; i++) {
				const tempPath = saveImageToTempFile(images[i], i);
				if (tempPath) {
					tempImageFiles.push(tempPath);
				}
			}

			const isResumeWithPromptEmbed =
				capabilities.imageResumeMode === 'prompt-embed' && args.some((a) => a === 'resume');
			const shouldEmbedImagesInPrompt = !!imagePromptBuilder || isResumeWithPromptEmbed;

			if (shouldEmbedImagesInPrompt) {
				// Some agents consume images by mentioning temp file paths inside the prompt
				// instead of accepting a dedicated CLI image flag.
				const imagePrefix = imagePromptBuilder
					? imagePromptBuilder(tempImageFiles)
					: buildImagePromptPrefix(tempImageFiles);
				effectivePrompt = imagePrefix + prompt;
				if (!promptViaStdin) {
					if (promptArgs) {
						finalArgs = [...finalArgs, ...promptArgs(effectivePrompt)];
					} else if (noPromptSeparator) {
						finalArgs = [...finalArgs, effectivePrompt];
					} else {
						finalArgs = [...finalArgs, '--', effectivePrompt];
					}
					promptAddedToArgs = true;
				}
				logger.debug('[ProcessManager] Embedded image paths in prompt', 'ProcessManager', {
					sessionId,
					imageCount: images.length,
					tempFiles: tempImageFiles,
					embedMode: imagePromptBuilder ? 'prompt-builder' : 'resume-prompt-embed',
					promptViaStdin,
				});
			} else {
				// Initial spawn: use -i flag as before
				for (const tempPath of tempImageFiles) {
					if (!imageArgs) {
						continue;
					}
					finalArgs = [...finalArgs, ...imageArgs(tempPath)];
				}
				if (!promptViaStdin) {
					if (promptArgs) {
						finalArgs = [...finalArgs, ...promptArgs(prompt)];
					} else if (noPromptSeparator) {
						finalArgs = [...finalArgs, prompt];
					} else {
						finalArgs = [...finalArgs, '--', prompt];
					}
					promptAddedToArgs = true;
				}
				logger.debug('[ProcessManager] Using file-based image args', 'ProcessManager', {
					sessionId,
					imageCount: images.length,
					tempFiles: tempImageFiles,
					promptViaStdin,
				});
			}
		} else if (prompt && !promptViaStdin && !promptAddedToArgs) {
			// Regular batch mode - prompt as CLI arg
			// SKIP this when prompt is sent via stdin to avoid shell escaping issues,
			// or when the caller already embedded the prompt in args (promptAlreadyInArgs).
			if (promptArgs) {
				finalArgs = [...args, ...promptArgs(prompt)];
			} else if (noPromptSeparator) {
				finalArgs = [...args, prompt];
			} else {
				finalArgs = [...args, '--', prompt];
			}
			promptAddedToArgs = true;
		} else {
			finalArgs = args;
		}

		// Some CLIs need an explicit query source to avoid opening their interactive UI,
		// or an input-format flag whose line shape stdinPromptMessage then writes.
		// SSH scripts own their remote arguments and must not receive local stdin flags.
		let formatStdinPrompt: ((prompt: string) => string) | undefined;
		if (
			sendPromptViaStdinRaw &&
			effectivePrompt &&
			!config.sshStdinScript &&
			!config.promptAlreadyInArgs
		) {
			const agentDef = getAgentDefinition(toolType);
			if (agentDef?.stdinPromptArgs) finalArgs = [...finalArgs, ...agentDef.stdinPromptArgs];
			formatStdinPrompt = agentDef?.stdinPromptMessage;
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
			tempImageFilesCount: tempImageFiles.length,
			command,
			commandHasExtension: path.extname(command).length > 0,
			baseArgsCount: args.length,
			finalArgsCount: finalArgs.length,
		});

		try {
			// Build environment
			const isResuming =
				args.some((arg) => arg === '--resume' || arg.startsWith('--resume=')) ||
				args.includes('--session');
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

			// Handle Windows shell requirements
			let spawnCommand = command;
			let spawnArgs = finalArgs;
			// Respect explicit request from caller, but also be defensive: if caller
			// did not set runInShell and we're on Windows with a bare .exe basename,
			// enable shell so PATH resolution occurs. This avoids ENOENT when callers
			// rewrite the command to basename (or pass a basename) but forget to set
			// the runInShell flag.
			let useShell = !!config.runInShell;

			// Auto-enable shell for Windows when command is a bare .exe (no path)
			const commandHasPath = /\\|\//.test(spawnCommand);
			const commandExt = path.extname(spawnCommand).toLowerCase();
			if (isWindows() && !useShell && !commandHasPath && commandExt === '.exe') {
				useShell = true;
				logger.info(
					'[ProcessManager] Auto-enabling shell for Windows to allow PATH resolution of basename exe',
					'ProcessManager',
					{ command: spawnCommand }
				);
			}

			// Auto-enable shell for Windows when command is a batch file (.cmd/.bat).
			// Node.js refuses to spawn .cmd/.bat directly (throws "spawn EINVAL") after
			// the CVE-2024-27980 fix - they must be launched through a shell. npm-installed
			// agent CLIs resolve to shims like claude.cmd / codex.cmd / opencode.cmd, which
			// is exactly what tab naming spawns on Windows. Fixes MAESTRO-Q8.
			if (isWindows() && !useShell && (commandExt === '.cmd' || commandExt === '.bat')) {
				useShell = true;
				logger.info(
					'[ProcessManager] Auto-enabling shell for Windows to spawn batch-file command',
					'ProcessManager',
					{ command: spawnCommand }
				);
			}

			// Auto-enable shell for Windows when command is a shell script (extensionless with shebang)
			// This handles tools like OpenCode installed via npm with shell scripts
			if (isWindows() && !useShell && !commandExt && commandHasPath) {
				try {
					const fileContent = fs.readFileSync(spawnCommand, 'utf8');
					if (fileContent.startsWith('#!')) {
						useShell = true;
						logger.info(
							'[ProcessManager] Auto-enabling shell for Windows to execute shell script',
							'ProcessManager',
							{ command: spawnCommand, shebang: fileContent.split('\n')[0] }
						);
					}
				} catch {
					// If we can't read the file, just continue without special handling
				}
			}

			if (isWindows() && useShell) {
				logger.debug(
					'[ProcessManager] Forcing shell=true for agent spawn on Windows (runInShell or auto)',
					'ProcessManager',
					{ command: spawnCommand }
				);

				// Use the shell escape utility for proper argument escaping
				const shellPath = typeof config.shell === 'string' ? config.shell : undefined;
				spawnArgs = escapeArgsForShell(finalArgs, shellPath);

				const shellType = isPowerShellShell(shellPath) ? 'PowerShell' : 'cmd.exe';
				logger.info(`[ProcessManager] Escaped args for ${shellType}`, 'ProcessManager', {
					originalArgsCount: finalArgs.length,
					escapedArgsCount: spawnArgs.length,
					escapedPromptArgLength: spawnArgs[spawnArgs.length - 1]?.length,
					argsModified: finalArgs.some((arg, i) => arg !== spawnArgs[i]),
				});
			}

			// Determine shell option to pass to child_process.spawn.
			// If the caller provided a specific shell path, prefer that (string).
			// Otherwise pass a boolean indicating whether to use the default shell.
			let spawnShell: boolean | string = !!useShell;
			if (useShell && typeof config.shell === 'string' && config.shell.trim()) {
				spawnShell = config.shell.trim();
			}

			// When spawning through the default Windows shell (cmd.exe via ComSpec),
			// Node concatenates the command and args into a single command line without
			// quoting the command itself. A command path that contains spaces - e.g. an
			// npm shim under "C:\Users\First Last\AppData\Roaming\npm\claude.cmd" - would
			// be split by cmd.exe and fail. Quote it defensively. We only do this for the
			// boolean (cmd.exe) shell path; an explicit shell string carries its own
			// quoting rules and is the caller's responsibility.
			if (
				isWindows() &&
				spawnShell === true &&
				/\s/.test(spawnCommand) &&
				!spawnCommand.startsWith('"')
			) {
				spawnCommand = `"${spawnCommand}"`;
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

			const childProcess = spawn(spawnCommand, spawnArgs, {
				cwd,
				env,
				shell: spawnShell,
				stdio: ['pipe', 'pipe', 'pipe'],
			});

			logger.debug('[ProcessManager] Child process spawned', 'ProcessManager', {
				sessionId,
				pid: childProcess.pid,
				hasStdout: !!childProcess.stdout,
				hasStderr: !!childProcess.stderr,
				hasStdin: !!childProcess.stdin,
				killed: childProcess.killed,
				exitCode: childProcess.exitCode,
			});

			const isBatchMode = !!prompt;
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

			// A stdin-script SSH spawn records the remote agent's pid so Stop can
			// reach it: signalling only the local ssh client leaves it running.
			const sshRemotePidFile =
				config.sshStdinScript && sshConnectionArgs(finalArgs) ? newRemotePidFilePath() : undefined;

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
				tempImageFiles: tempImageFiles.length > 0 ? tempImageFiles : undefined,
				command,
				args: finalArgs,
				querySource: config.querySource,
				tabId: config.tabId,
				projectPath: config.projectPath,
				sshRemoteId: config.sshRemoteId,
				sshRemoteHost: config.sshRemoteHost,
				sshRemoteCommand: config.sshRemoteCommand,
				sshRemotePidFile,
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
				// Codex resolves a relative value against its own working directory.
				codexHome:
					toolType === 'codex' && env.CODEX_HOME ? path.resolve(cwd, env.CODEX_HOME) : undefined,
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
			managedProcess.spawnGeneration = nextSpawnGeneration(sessionId);
			this.processes.set(sessionId, managedProcess);

			const isSuperseded = (): boolean =>
				isSupersededGeneration(sessionId, managedProcess.spawnGeneration);

			logger.debug('[ProcessManager] Setting up stdout/stderr/exit handlers', 'ProcessManager', {
				sessionId,
				hasStdout: childProcess.stdout ? 'exists' : 'null',
				hasStderr: childProcess.stderr ? 'exists' : 'null',
			});

			// Handle stdin errors
			if (childProcess.stdin) {
				childProcess.stdin.on('error', (err) => {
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
							error: String(err),
							code: errorCode,
						});
					}
				});
			}

			// Handle stdout
			if (childProcess.stdout) {
				logger.debug('[ProcessManager] Attaching stdout data listener', 'ProcessManager', {
					sessionId,
				});
				childProcess.stdout.setEncoding('utf8');
				childProcess.stdout.on('error', (err) => {
					logger.error('[ProcessManager] stdout error', 'ProcessManager', {
						sessionId,
						error: String(err),
					});
				});
				childProcess.stdout.on('data', (data: Buffer | string) => {
					if (isSuperseded()) return;
					const output = data.toString();
					// Emit raw stdout before processing for live-streaming consumers (e.g., group chat peek).
					// Wrapped in try/catch so a failing listener cannot prevent stdoutHandler from running.
					try {
						this.emitter.emit('raw-stdout', sessionId, output);
					} catch (err) {
						void captureException(err);
						logger.error('[ProcessManager] raw-stdout listener error', 'ProcessManager', {
							sessionId,
							error: String(err),
						});
					}
					this.stdoutHandler.handleData(sessionId, output);
				});
			} else {
				logger.warn('[ProcessManager] childProcess.stdout is null', 'ProcessManager', {
					sessionId,
				});
			}

			// Handle stderr
			if (childProcess.stderr) {
				logger.debug('[ProcessManager] Attaching stderr data listener', 'ProcessManager', {
					sessionId,
				});
				childProcess.stderr.setEncoding('utf8');
				childProcess.stderr.on('error', (err) => {
					logger.error('[ProcessManager] stderr error', 'ProcessManager', {
						sessionId,
						error: String(err),
					});
				});
				childProcess.stderr.on('data', (data: Buffer | string) => {
					if (isSuperseded()) return;
					const stderrData = data.toString();
					this.stderrHandler.handleData(sessionId, stderrData);
				});
			}

			// Handle close (NOT exit) to ensure all stdout/stderr data is fully consumed.
			// The 'exit' event can fire before the stdio streams have been drained,
			// which causes data loss for short-lived processes where the result is
			// emitted near the end of stdout (e.g., tab-naming, batch operations).
			// The 'close' event guarantees all stdio streams are closed first.
			childProcess.on('close', (code) => {
				if (isSuperseded()) {
					logger.warn('[ProcessManager] Ignoring exit from superseded process', 'ProcessManager', {
						sessionId,
						pid: childProcess.pid,
						exitCode: code,
					});
					return;
				}
				// Hand the exiting process in explicitly: it may already have been
				// unregistered, and handleExit must settle THIS process rather than
				// whatever currently owns the session id.
				void this.exitHandler.handleExit(sessionId, code || 0, managedProcess).catch((err) => {
					void captureException(err);
					logger.error('[ProcessManager] handleExit threw', 'ProcessManager', {
						sessionId,
						error: String(err),
					});
					// handleExit releases the entry immediately before emitting `exit`,
					// so an entry that is still ours means it threw before getting there.
					// Left alone, that entry owns the tab forever: every later spawn is
					// refused as "already running" and the renderer never learns the turn
					// ended. Release it and report the exit so the turn settles.
					if (this.processes.get(sessionId) === managedProcess) {
						this.processes.delete(sessionId);
						this.emitter.emit('exit', sessionId, code || 0);
					}
				});
			});

			// `close` waits on every holder of the stdio pipes, and an SSH
			// ControlMaster or a stray grandchild can hold them long after the child
			// itself is dead. Without this, a stopped SSH turn left its entry behind
			// and the tab's queue hot-looped against the spawn refusal.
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
					if (sshRemotePidFile) {
						signalRemoteAgent(
							{ sshCommand: command, sshArgs: finalArgs, pidFile: sshRemotePidFile, sessionId },
							'terminate'
						);
					}
				},
			});

			// Handle errors
			childProcess.on('error', (error) => {
				if (isSuperseded()) {
					logger.warn('[ProcessManager] Ignoring error from superseded process', 'ProcessManager', {
						sessionId,
						pid: childProcess.pid,
						error: String(error),
					});
					return;
				}
				this.exitHandler.handleError(sessionId, error);
			});

			if (config.sshStdinScript) {
				// SSH stdin script mode: send the entire script to /bin/bash on remote
				// This bypasses all shell escaping issues by piping the script via stdin
				logger.debug('[ProcessManager] Sending SSH stdin script', 'ProcessManager', {
					sessionId,
					scriptLength: config.sshStdinScript.length,
				});
				childProcess.stdin?.write(
					sshRemotePidFile
						? withRemotePidRecord(config.sshStdinScript, sshRemotePidFile)
						: config.sshStdinScript
				);
				childProcess.stdin?.end();
			} else if (sendPromptViaStdinRaw && effectivePrompt) {
				// Raw stdin mode: send prompt as literal text (non-stream-json agents on Windows),
				// or in the agent's own stdin line format when it declares one (Antigravity).
				// Note: When sending via stdin, PowerShell treats the input as literal text,
				// NOT as code to parse. No escaping is needed for special characters.
				logger.debug('[ProcessManager] Sending raw prompt via stdin', 'ProcessManager', {
					sessionId,
					promptLength: effectivePrompt.length,
					agentFormatted: !!formatStdinPrompt,
				});
				childProcess.stdin?.write(
					formatStdinPrompt ? formatStdinPrompt(effectivePrompt) : effectivePrompt
				);
				childProcess.stdin?.end();
			} else if (isStreamJsonMode && effectivePrompt && !promptAddedToArgs) {
				// Stream-json mode: send the message via stdin as JSON.
				// Only write when prompt was NOT already added to CLI args.
				// Without this guard, agents like Codex (whose --json flag sets isStreamJsonMode
				// for output parsing) would receive the prompt both as a CLI arg and as stream-json
				// stdin, causing unexpected behavior.
				const streamJsonMessage = buildStreamJsonMessage(effectivePrompt, images || []);
				logger.debug('[ProcessManager] Sending stream-json message via stdin', 'ProcessManager', {
					sessionId,
					messageLength: streamJsonMessage.length,
					imageCount: (images || []).length,
					hasImages: !!(images && images.length > 0),
				});
				childProcess.stdin?.write(streamJsonMessage + '\n');
				childProcess.stdin?.end();
			} else if (isBatchMode) {
				// Regular batch mode: close stdin immediately
				logger.debug('[ProcessManager] Closing stdin for batch mode', 'ProcessManager', {
					sessionId,
				});
				childProcess.stdin?.end();
			}

			return { pid: childProcess.pid || -1, success: true };
		} catch (error) {
			void captureException(error);
			logger.error('[ProcessManager] Failed to spawn process', 'ProcessManager', {
				error: String(error),
			});
			return { pid: -1, success: false };
		}
	}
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
