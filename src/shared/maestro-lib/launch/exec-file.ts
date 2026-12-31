import { execFile, execFileSync, spawn } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import { isWindows } from '../../platformDetection';
import { cmdShellArgsRefusal, quoteCommandForCmdShell } from './windows-command';
import { escapeCmdArgs } from './windows-shell-escape';
// Cycle-safe: processTree only reaches back into this module from inside its
// own function bodies, so neither module's top level depends on the other.
import { killProcessTreeNow } from '../control/process-tree';

const execFileAsync = promisify(execFile);

export interface ExecOptions {
	input?: string; // Content to write to stdin
	/** Timeout in milliseconds. If the process exceeds this, it is killed and an error is returned. */
	timeout?: number;
	/**
	 * Environment for the child process. Replaces the parent env entirely, so
	 * spread `process.env` in when you want to inherit it. Only honored on the
	 * ExecOptions form of the signature (the legacy bare-env form still works).
	 */
	env?: NodeJS.ProcessEnv;
}

// Maximum buffer size for command output (100MB).
// Sized to comfortably hold large remote-fs reads (e.g., multi-MB session
// transcripts streamed back over SSH via `cat`) without truncating mid-file.
const EXEC_MAX_BUFFER = 100 * 1024 * 1024;

export interface ExecResult {
	stdout: string;
	stderr: string;
	/**
	 * The exit code of the process.
	 * - A number (0 for success, non-zero for failure) when the process ran and exited
	 * - A string error code ('ENOENT', 'EPERM', 'EACCES', etc.) when the process couldn't be spawned
	 */
	exitCode: number | string;
	/**
	 * The signal that ended the process, when one did. A signal kill has no exit
	 * code, so `exitCode` reads 1 then; check this to tell the two apart.
	 */
	signal?: string;
	/**
	 * Set when the process was killed for exceeding `timeout`. `exitCode` alone
	 * does not say so: ssh traps the kill signal and exits 255, which reads as an
	 * unreachable host.
	 */
	timedOut?: true;
}

/**
 * Determine if a command needs shell execution on Windows
 * - Batch files (.cmd, .bat) always need shell
 * - Commands without extensions normally need PATHEXT resolution via shell,
 *   BUT we avoid shell for known commands that have .exe variants (git, node, etc.)
 *   to prevent percent-sign escaping issues in arguments
 * - Executables (.exe, .com) can run directly
 */
/** Return whether Windows must use a shell, including quoted npm shim paths. */
export function needsWindowsShell(command: string): boolean {
	const lowerCommand = command.toLowerCase();
	const commandForDetection =
		lowerCommand.startsWith('"') && lowerCommand.endsWith('"')
			? lowerCommand.slice(1, -1)
			: lowerCommand;

	// Batch files always need shell
	if (commandForDetection.endsWith('.cmd') || commandForDetection.endsWith('.bat')) {
		return true;
	}

	// Known executables don't need shell
	if (commandForDetection.endsWith('.exe') || commandForDetection.endsWith('.com')) {
		return false;
	}

	// Commands without extension: skip shell for known commands that have .exe variants
	// This prevents issues like % being interpreted as environment variables on Windows
	// Extract basename to handle full paths like 'C:\Program Files\Git\bin\git'
	// Use regex to handle both Unix (/) and Windows (\) path separators
	const knownExeCommands = new Set([
		'git',
		'gh',
		'node',
		'npm',
		'npx',
		'yarn',
		'pnpm',
		'python',
		'python3',
		'pip',
		'pip3',
		'where',
		'ssh',
		'scp',
		'powershell',
		'pwsh',
		'cloudflared',
		'taskkill',
	]);
	const commandBaseName = commandForDetection.split(/[\\/]/).pop() || commandForDetection;
	if (knownExeCommands.has(commandBaseName)) {
		return false;
	}

	// Other commands without extension still need shell for PATHEXT resolution
	const hasExtension = path.extname(commandForDetection).length > 0;
	return !hasExtension;
}

/**
 * Keyed by `keyof ExecOptions` so adding a field to the interface without
 * listing it here is a compile error, not a silent misclassification.
 */
const EXEC_OPTIONS_FIELD_NAMES: Record<keyof ExecOptions, true> = {
	input: true,
	timeout: true,
	env: true,
};
const EXEC_OPTIONS_FIELDS = new Set(Object.keys(EXEC_OPTIONS_FIELD_NAMES));

/**
 * Distinguish the legacy `options: NodeJS.ProcessEnv` signature from the
 * structured `ExecOptions` form. Key presence alone is ambiguous - a real
 * environment variable can be named `input`, `timeout`, or `env` - and value
 * type alone isn't enough either: a real ExecOptions.input and a same-named
 * env var are both strings, and `{ timeout: undefined }` is valid
 * ExecOptions that no type check can distinguish from "key absent".
 *
 * What actually is unambiguous: every real caller's legacy env dict carries
 * other environment variables alongside anything that happens to collide
 * with a reserved name (PATH, HOME, ... - checked against every call site in
 * this codebase). So if literally every key present is one of the three
 * ExecOptions fields, it cannot be a real environment - a lone `{ input:
 * 'x' }` is ExecOptions, but `{ input: 'x', PATH: '/bin' }` is a legacy env
 * dict that happens to define a var called `input`. Combined with the
 * value-shape checks (which still catch the case where an ExecOptions value
 * is typed but sits alongside a field this function doesn't know about) that
 * closes the gap for both known collision shapes.
 */
function resolveExecOptions(options: ExecOptions | NodeJS.ProcessEnv | undefined): {
	env: NodeJS.ProcessEnv | undefined;
	input: string | undefined;
	timeout: number | undefined;
} {
	if (!options) {
		return { env: undefined, input: undefined, timeout: undefined };
	}

	const opts = options as ExecOptions;
	const keys = Object.keys(opts);
	const allKeysAreExecOptionsFields =
		keys.length > 0 && keys.every((k) => EXEC_OPTIONS_FIELDS.has(k));
	const isExecOptions =
		allKeysAreExecOptionsFields ||
		('timeout' in opts && typeof opts.timeout === 'number') ||
		('env' in opts && opts.env !== null && typeof opts.env === 'object');

	if (isExecOptions) {
		return { env: opts.env, input: opts.input, timeout: opts.timeout };
	}
	// Legacy signature: the whole object is the env to use.
	return { env: options as NodeJS.ProcessEnv, input: undefined, timeout: undefined };
}

/**
 * Safely execute a command without shell injection vulnerabilities
 * Uses execFile instead of exec to prevent shell interpretation
 *
 * On Windows, batch files and commands without extensions are handled
 * by enabling shell mode, since execFile cannot directly execute them.
 *
 * @param command - The command to execute
 * @param args - Arguments to pass to the command
 * @param cwd - Working directory for the command
 * @param options - Additional options (input for stdin, env for environment)
 */
type PreparedExec =
	| { ok: true; command: string; args: string[]; shell: boolean }
	| { ok: false; error: string };

/**
 * When a Windows command requires cmd.exe (`needsWindowsShell`), quote the
 * command path, reject arguments cmd.exe cannot pass intact (newlines,
 * `%VAR%` pairs, carets), and escape shell metacharacters before spawning.
 */
function prepareExecCommand(command: string, args: string[]): PreparedExec {
	const useShell = isWindows() && needsWindowsShell(command);
	if (!useShell) return { ok: true, command, args, shell: false };
	const refusal = cmdShellArgsRefusal(args);
	if (refusal) {
		return {
			ok: false,
			error: `${command} only starts through cmd.exe, which ${refusal}`,
		};
	}
	return {
		ok: true,
		command: quoteCommandForCmdShell(command),
		args: escapeCmdArgs(args),
		shell: true,
	};
}

export async function execFileNoThrow(
	command: string,
	args: string[] = [],
	cwd?: string,
	options?: ExecOptions | NodeJS.ProcessEnv
): Promise<ExecResult> {
	const { env, input, timeout } = resolveExecOptions(options);

	// If input is provided, use spawn instead of execFile to write to stdin
	if (input !== undefined) {
		return execFileWithInput(command, args, cwd, input, timeout, env);
	}

	const prepared = prepareExecCommand(command, args);
	if (!prepared.ok) {
		return {
			stdout: '',
			stderr: prepared.error,
			exitCode: 1,
		};
	}

	try {
		const { stdout, stderr } = await execFileAsync(prepared.command, prepared.args, {
			cwd,
			env,
			encoding: 'utf8',
			maxBuffer: EXEC_MAX_BUFFER,
			shell: prepared.shell,
			timeout,
		});

		return {
			stdout,
			stderr,
			exitCode: 0,
		};
	} catch (error: any) {
		// execFile throws on non-zero exit codes
		// Use ?? instead of || to correctly handle exit code 0 (which is falsy but valid)

		// When execFile kills a process due to timeout, error.killed is true and
		// error.code is undefined (process didn't exit normally). We surface this
		// as 'ETIMEDOUT' so callers (e.g., remote-fs retry logic) can detect it.
		// Note: maxBuffer kills also set error.killed, but those have
		// error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', so we exclude them.
		const isTimeout = timeout && error.killed && !error.code;
		const timedOut = timeout && error.killed && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

		return {
			stdout: error.stdout || '',
			stderr: isTimeout
				? `${error.stderr || ''}\nETIMEDOUT: process timed out after ${timeout}ms`
				: error.stderr || error.message || '',
			exitCode: isTimeout ? 'ETIMEDOUT' : (error.code ?? 1),
			...(error.signal ? { signal: String(error.signal) } : {}),
			...(timedOut ? { timedOut: true as const } : {}),
		};
	}
}

export interface ExecBufferResult {
	/** Raw stdout bytes, binary-safe (not decoded to a string). */
	stdout: Buffer;
	stderr: string;
	exitCode: number | string;
}

/**
 * Binary-safe sibling of `execFileNoThrow`: captures stdout as a raw Buffer
 * instead of a utf8 string. Use this for reading binary blobs (e.g. `git show`
 * of an image at a ref) where decoding to a string would corrupt the data.
 *
 * Crucially this is async (promisified `execFile`), so it does NOT block the
 * Electron main-process event loop the way `spawnSync` does - a large blob or a
 * slow git object lookup no longer freezes the whole UI.
 */
export async function execFileBufferNoThrow(
	command: string,
	args: string[] = [],
	cwd?: string,
	maxBuffer: number = EXEC_MAX_BUFFER
): Promise<ExecBufferResult> {
	const prepared = prepareExecCommand(command, args);
	if (!prepared.ok) {
		return {
			stdout: Buffer.alloc(0),
			stderr: prepared.error,
			exitCode: 1,
		};
	}

	try {
		const { stdout, stderr } = await execFileAsync(prepared.command, prepared.args, {
			cwd,
			encoding: 'buffer',
			maxBuffer,
			shell: prepared.shell,
		});

		return {
			// With `encoding: 'buffer'` Node returns Buffers at runtime even though
			// the promisified type signature still says string.
			stdout: stdout as unknown as Buffer,
			stderr: (stderr as unknown as Buffer)?.toString() ?? '',
			exitCode: 0,
		};
	} catch (error: any) {
		return {
			stdout: Buffer.isBuffer(error.stdout) ? error.stdout : Buffer.alloc(0),
			stderr: error.stderr?.toString() || error.message || '',
			exitCode: error.code ?? 1,
		};
	}
}

/** Which pipe a streamed chunk came from. */
export type ExecStreamName = 'stdout' | 'stderr';

export interface ExecStreamingOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	/** Called for every chunk as it arrives, decoded as utf8. */
	onChunk: (chunk: string, stream: ExecStreamName) => void;
}

export interface ExecStreamingHandle {
	/** Resolves once the process exits, with the full captured output. */
	result: Promise<ExecResult>;
	/** Terminate the running process. Resolves `result` with exitCode 'SIGTERM'. */
	cancel: () => void;
}

/**
 * Streaming sibling of `execFileNoThrow`: invokes `onChunk` as output arrives
 * instead of only handing back the buffered result at exit.
 *
 * Use this for long-running commands whose progress the user should watch live
 * (e.g. `git pull` / `git push` in the Git command modal). The full output is
 * still captured and returned so callers don't have to re-assemble chunks.
 */
export function execFileStreaming(
	command: string,
	args: string[],
	options: ExecStreamingOptions
): ExecStreamingHandle {
	const { cwd, env, onChunk } = options;
	const prepared = prepareExecCommand(command, args);
	if (!prepared.ok) {
		return {
			result: Promise.resolve({
				stdout: '',
				stderr: prepared.error,
				exitCode: 1,
			}),
			cancel: () => {},
		};
	}

	const child = spawn(prepared.command, prepared.args, {
		cwd,
		env,
		shell: prepared.shell,
		windowsHide: true,
		stdio: ['ignore', 'pipe', 'pipe'],
	});

	let stdout = '';
	let stderr = '';
	let cancelled = false;

	const collect = (stream: ExecStreamName) => (data: Buffer | string) => {
		const chunk = data.toString();
		if (stream === 'stdout') {
			stdout += chunk;
		} else {
			stderr += chunk;
		}
		onChunk(chunk, stream);
	};

	child.stdout?.on('data', collect('stdout'));
	child.stderr?.on('data', collect('stderr'));

	const result = new Promise<ExecResult>((resolve) => {
		// Spawn failures emit both 'error' and 'close'. Prefer the errno from
		// 'error' (ENOENT, EACCES, ...) over close's platform-specific sentinel
		// (null / -2 / 1), which would otherwise win the Promise race. That is why
		// 'close' is registered LAST in this block - do not hoist it.
		let spawnErr: NodeJS.ErrnoException | undefined;
		let settled = false;

		const settle = (payload: ExecResult) => {
			if (settled) return;
			settled = true;
			resolve(payload);
		};

		// A cancelled run resolves on `exit`, not `close`. `close` waits for every
		// copy of the stdio pipes to be released, and a grandchild that inherited
		// them (a pre-push hook, say) can hold them open past the kill. The tree
		// kill takes those grandchildren too, but this makes Cancel independent of
		// whether the OS finished tearing the pipes down.
		child.on('exit', () => {
			if (!cancelled) return;
			settle({ stdout, stderr, exitCode: 'SIGTERM' });
		});

		child.on('error', (err) => {
			spawnErr = err as NodeJS.ErrnoException;
			settle({
				stdout,
				stderr: stderr || err.message,
				// Node stamps spawn failures with a string code (ENOENT, EACCES, ...).
				exitCode: spawnErr.code ?? 1,
			});
		});

		child.on('close', (code) => {
			settle({
				stdout,
				stderr: stderr || spawnErr?.message || '',
				exitCode: cancelled ? 'SIGTERM' : (spawnErr?.code ?? code ?? 1),
			});
		});
	});

	return {
		result,
		cancel: () => {
			cancelled = true;
			// SIGTERM to the direct child is not enough: `git push` runs its hooks
			// as children, so signalling git alone leaves a pre-push test suite
			// running and the transfer neither dead nor finished. Kill the tree.
			// No pid means the spawn failed, and `child.kill()` would then signal
			// this process and its whole group on POSIX. `error` settles the result.
			if (child.pid) killProcessTreeNow(child.pid, { label: `exec:${command}` });
		},
	};
}

/**
 * Execute a command with input written to stdin
 * Uses spawn to allow writing to the process stdin
 */
/** Spawn with stdin, handle early closure, and terminate the whole tree on timeout. */
async function execFileWithInput(
	command: string,
	args: string[],
	cwd: string | undefined,
	input: string,
	timeout?: number,
	env?: NodeJS.ProcessEnv
): Promise<ExecResult> {
	const prepared = prepareExecCommand(command, args);
	if (!prepared.ok) {
		return {
			stdout: '',
			stderr: prepared.error,
			exitCode: 1,
		};
	}

	return new Promise((resolve) => {
		const child = spawn(prepared.command, prepared.args, {
			cwd,
			env,
			shell: prepared.shell,
			windowsHide: true,
			stdio: ['pipe', 'pipe', 'pipe'],
		});

		let stdout = '';
		let stderr = '';
		let killed = false;
		let settled = false;
		let stdinError: NodeJS.ErrnoException | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const settle = (result: ExecResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const timeoutResult = (): ExecResult => ({
			stdout,
			stderr: `${stderr}\nETIMEDOUT: process timed out after ${timeout}ms`,
			exitCode: 'ETIMEDOUT',
			timedOut: true,
		});

		if (timeout && timeout > 0) {
			timer = setTimeout(() => {
				killed = true;
				if (child.pid) killProcessTreeNow(child.pid, { label: `exec:${command}` });
				else child.kill();
			}, timeout);
		}

		child.stdout?.on('data', (data) => {
			stdout += data.toString();
		});
		child.stderr?.on('data', (data) => {
			stderr += data.toString();
		});
		// A cancelled run resolves on exit, not close: a descendant that inherited
		// the pipes must not hold the operation open after the tree is terminated.
		child.on('exit', () => {
			if (killed) settle(timeoutResult());
		});
		child.on('close', (code, signal) => {
			settle(
				killed
					? timeoutResult()
					: {
							stdout,
							stderr: stdinError ? `${stderr}${stderr ? '\n' : ''}${stdinError.message}` : stderr,
							exitCode: stdinError?.code ?? code ?? 1,
							...(signal ? { signal } : {}),
						}
			);
		});
		child.on('error', (err: NodeJS.ErrnoException) => {
			settle({ stdout, stderr: stderr || err.message, exitCode: err.code ?? 1 });
		});
		// stdin emits its own errors when a CLI exits before the prompt is written.
		// Without a listener, EPIPE is an uncaught exception in the host process.
		child.stdin?.on('error', (error) => {
			stdinError ??= error;
		});
		child.stdin?.write(input, (error) => {
			if (error) stdinError ??= error;
		});
		child.stdin?.end();
	});
}

/**
 * Synchronous, never-throwing variant. Returns '' on any failure.
 *
 * Blocking the main thread is normally the wrong call, so this exists for one
 * narrow case: reading state that becomes UNAVAILABLE if you wait. Killing a
 * process tree is the motivating example - once the parent dies its children
 * are re-parented to launchd/init, so a ppid snapshot taken asynchronously
 * (even a few ms later) can no longer find them. The read has to complete
 * before the kill, and it is only ever triggered by an explicit user action.
 */
export function execFileSyncNoThrow(command: string, args: string[] = [], timeout = 2000): string {
	try {
		return execFileSync(command, args, { timeout, encoding: 'utf-8' }).toString();
	} catch {
		return '';
	}
}
