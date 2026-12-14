/**
 * Shared Electron-free scrubbed-env + bounded-output subprocess runner for Maestro Crew
 * (`crew-cli-bridge`, `crew-setup-service`, and `reward-reinforcement-bridge`).
 *
 * Security & Termination Invariants:
 * - Zero `electron` imports (safe in Electron main, `maestro-cli`, and Vitest).
 * - Always spawns with `shell: false`, `windowsHide: true`, and explicit allowlisted env.
 * - Bounds stdout and stderr collection to `maxBufferBytes`.
 * - Terminates timed-out, cancelled, or overflowed children via Maestro's canonical
 *   `stopProcess()` (`SIGTERM` -> grace -> `SIGKILL` / Windows `taskkill /t /f`) with
 *   a final bounded force-settle safeguard so serialized write queues never hang.
 */

import { spawn } from 'child_process';
import * as os from 'os';
import { stopProcess, type StopHandle } from '../../shared/maestro-lib/control/termination';
import { buildSpawnPath } from '../utils/spawnPath';

// ---------------------------------------------------------------------------
// Scrubbed Child Environment Builder
// ---------------------------------------------------------------------------

export interface ScrubbedSubprocessEnvOptions {
	/** Source environment to filter (defaults to `process.env`). */
	baseEnv?: NodeJS.ProcessEnv;
	/** Case-insensitive allowlist of env var names forwarded on all platforms. */
	allowedCommonKeys: readonly string[];
	/** Case-insensitive allowlist of additional env var names forwarded on `win32`. */
	allowedWin32Keys?: readonly string[];
	/** Platform override for cross-platform tests (defaults to `process.platform`). */
	platform?: NodeJS.Platform;
	/** Expand `PATH` via `buildSpawnPath()` when `baseEnv === process.env` (default `false`). */
	expandSpawnPath?: boolean;
	/** Ensure `HOME` (and `USERPROFILE` on `win32`) fall back to `os.homedir()` when missing. */
	ensureHome?: boolean;
	/** Explicit key/value pairs applied after filtering. */
	extraEnv?: Record<string, string>;
	/** Pin `GIT_TERMINAL_PROMPT`, `GIT_CONFIG_NOSYSTEM`, and `GIT_CONFIG_GLOBAL` last. */
	pinGitSafety?: boolean;
}

/**
 * Build a strictly allowlisted child-process environment. Strips ambient API keys,
 * tokens, Electron variables, and loader/hook overrides (`NODE_OPTIONS`, `LD_PRELOAD`, etc.).
 */
export function buildScrubbedSubprocessEnv(
	options: ScrubbedSubprocessEnvOptions
): NodeJS.ProcessEnv {
	const baseEnv = options.baseEnv ?? process.env;
	const platform = options.platform ?? process.platform;
	const allowedKeys = new Set<string>(
		(platform === 'win32' && options.allowedWin32Keys
			? [...options.allowedCommonKeys, ...options.allowedWin32Keys]
			: options.allowedCommonKeys
		).map((k) => k.toUpperCase())
	);

	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (typeof value !== 'string' || value.length === 0) continue;
		const upper = key.toUpperCase();
		if (!allowedKeys.has(upper)) continue;
		const canonicalKey = upper === 'PATH' ? 'PATH' : upper;
		if (canonicalKey === 'PATH' && clean.PATH !== undefined) continue;
		clean[canonicalKey] = value;
	}

	if (
		options.expandSpawnPath &&
		baseEnv === process.env &&
		!(options.extraEnv && 'PATH' in options.extraEnv)
	) {
		const expanded = buildSpawnPath();
		if (expanded) {
			clean.PATH = expanded;
		}
	}

	if (options.ensureHome) {
		const homeValue =
			platform === 'win32'
				? (baseEnv.USERPROFILE ?? baseEnv.HOME ?? os.homedir())
				: (baseEnv.HOME ?? os.homedir());
		if (typeof homeValue === 'string' && homeValue.length > 0) {
			clean.HOME = homeValue;
			if (platform === 'win32') {
				clean.USERPROFILE = homeValue;
			}
		}
	}

	if (options.extraEnv) {
		for (const [key, value] of Object.entries(options.extraEnv)) {
			clean[key] = value;
		}
	}

	if (options.pinGitSafety) {
		clean.GIT_TERMINAL_PROMPT = '0';
		clean.GIT_CONFIG_NOSYSTEM = '1';
		clean.GIT_CONFIG_GLOBAL = platform === 'win32' ? 'NUL' : '/dev/null';
	}

	return clean;
}

// ---------------------------------------------------------------------------
// Bounded Subprocess Runner
// ---------------------------------------------------------------------------

export interface BoundedSubprocessRequest {
	command: string;
	args: readonly string[];
	cwd?: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	maxBufferBytes: number;
	killGraceMs?: number;
	forceSettleMs?: number;
	signal?: AbortSignal;
	stdin?: string;
	label?: string;
}

export interface BoundedSubprocessResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	cancelled: boolean;
	overflowed: boolean;
	notFound: boolean;
	terminationUnconfirmed: boolean;
	errorMessage?: string;
}

/**
 * Spawn a child process with `shell: false`, bounded stdout/stderr buffers, independent
 * timeout + optional `AbortSignal`, and canonical Maestro `stopProcess()` termination.
 */
export function runBoundedSubprocess(
	request: BoundedSubprocessRequest
): Promise<BoundedSubprocessResult> {
	return new Promise<BoundedSubprocessResult>((resolvePromise) => {
		if (request.signal?.aborted === true) {
			resolvePromise({
				exitCode: null,
				signal: null,
				stdout: '',
				stderr: 'Operation cancelled',
				timedOut: false,
				cancelled: true,
				overflowed: false,
				notFound: false,
				terminationUnconfirmed: false,
			});
			return;
		}

		const timeoutMs = Math.max(1, Math.floor(request.timeoutMs));
		const maxBuffer = Math.max(1024, Math.floor(request.maxBufferBytes));
		const killGraceMs = Math.max(
			50,
			Math.floor(request.killGraceMs ?? Math.min(1_000, Math.max(150, Math.floor(timeoutMs / 4))))
		);
		const forceSettleMs = Math.max(100, Math.floor(request.forceSettleMs ?? 500));

		let settled = false;
		let timedOut = false;
		let cancelled = false;
		let overflowed = false;
		let terminating = false;
		let stdoutBytes = 0;
		let stderrBytes = 0;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];

		let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
		let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;
		let stopHandle: StopHandle | null = null;

		let child: ReturnType<typeof spawn>;

		const cleanup = (): void => {
			if (deadlineTimer !== null) {
				clearTimeout(deadlineTimer);
				deadlineTimer = null;
			}
			if (forceSettleTimer !== null) {
				clearTimeout(forceSettleTimer);
				forceSettleTimer = null;
			}
			stopHandle?.dispose();
			stopHandle = null;
			request.signal?.removeEventListener('abort', onAbort);
		};

		const finish = (result: BoundedSubprocessResult): void => {
			if (settled) return;
			settled = true;
			cleanup();
			resolvePromise(result);
		};

		const terminateChild = (): void => {
			if (settled || terminating) return;
			terminating = true;
			stopHandle = stopProcess(
				{ child },
				{
					from: 'terminate',
					graceMs: killGraceMs,
					upTo: 'kill',
					label: request.label ?? request.command,
				}
			);
			forceSettleTimer = setTimeout(() => {
				if (settled) return;
				finish({
					exitCode: null,
					signal: null,
					stdout: Buffer.concat(stdoutChunks).toString('utf8'),
					stderr: Buffer.concat(stderrChunks).toString('utf8'),
					timedOut,
					cancelled: !timedOut && cancelled,
					overflowed,
					notFound: false,
					terminationUnconfirmed: true,
				});
			}, killGraceMs + forceSettleMs);
			if (typeof forceSettleTimer.unref === 'function') {
				forceSettleTimer.unref();
			}
		};

		const onAbort = (): void => {
			cancelled = true;
			terminateChild();
		};

		try {
			child = spawn(request.command, [...request.args], {
				cwd: request.cwd,
				env: request.env,
				shell: false,
				windowsHide: true,
				stdio: [request.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
			});
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			finish({
				exitCode: null,
				signal: null,
				stdout: '',
				stderr: '',
				timedOut: false,
				cancelled: Boolean(request.signal?.aborted),
				overflowed: false,
				notFound: e?.code === 'ENOENT',
				terminationUnconfirmed: false,
				errorMessage: e?.message ?? String(err),
			});
			return;
		}

		const appendChunk = (
			chunk: Buffer | string,
			target: Buffer[],
			currentBytes: number
		): number => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
			if (currentBytes + buf.byteLength > maxBuffer) {
				const remaining = Math.max(0, maxBuffer - currentBytes);
				if (remaining > 0) target.push(buf.subarray(0, remaining));
				overflowed = true;
				terminateChild();
				return maxBuffer;
			}
			target.push(buf);
			return currentBytes + buf.byteLength;
		};

		child.stdout?.on('data', (chunk: Buffer | string) => {
			stdoutBytes = appendChunk(chunk, stdoutChunks, stdoutBytes);
		});
		child.stderr?.on('data', (chunk: Buffer | string) => {
			stderrBytes = appendChunk(chunk, stderrChunks, stderrBytes);
		});

		request.signal?.addEventListener('abort', onAbort, { once: true });

		deadlineTimer = setTimeout(() => {
			timedOut = true;
			terminateChild();
		}, timeoutMs);
		if (typeof deadlineTimer.unref === 'function') {
			deadlineTimer.unref();
		}

		if (request.stdin !== undefined && child.stdin) {
			child.stdin.on('error', () => {
				// Ignore EPIPE if child exits before consuming stdin
			});
			child.stdin.end(request.stdin, 'utf8');
		}

		child.on('error', (err: NodeJS.ErrnoException) => {
			finish({
				exitCode: null,
				signal: null,
				stdout: Buffer.concat(stdoutChunks).toString('utf8'),
				stderr: Buffer.concat(stderrChunks).toString('utf8'),
				timedOut,
				cancelled: !timedOut && (cancelled || request.signal?.aborted === true),
				overflowed,
				notFound: err.code === 'ENOENT',
				terminationUnconfirmed: false,
				errorMessage: err.message,
			});
		});

		child.on('close', (code, signal) => {
			finish({
				exitCode: code,
				signal,
				stdout: Buffer.concat(stdoutChunks).toString('utf8'),
				stderr: Buffer.concat(stderrChunks).toString('utf8'),
				timedOut,
				cancelled: !timedOut && (cancelled || request.signal?.aborted === true),
				overflowed,
				notFound: false,
				terminationUnconfirmed: false,
			});
		});
	});
}
