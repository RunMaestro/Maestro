/**
 * Cue CLI Executor - runs an `action: command` subscription whose
 * `command.mode` is `'cli'`.
 *
 * Delivers a message to a target session via
 * `maestro-cli dispatch <target> <message>`. Both `target` and `message`
 * (default: `{{CUE_SOURCE_OUTPUT}}`) go through Cue template substitution
 * before spawning. The same low-level {@link runMaestroCliSend} helper
 * backs the legacy `cli_output` Phase 3 post-completion side effect in
 * `cue-run-manager.ts` so both paths share one implementation.
 *
 * Historically this called `maestro-cli send <target> <message> --live`;
 * `--live` was renamed to the dedicated `dispatch` verb in PR1 of the CLI
 * surface refactor. The desktop `send_command` WebSocket message that
 * underlies the dispatch is unchanged, so behavior is identical.
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import type { CueCommandCliCall, CueEvent, CueRunResult, CueSubscription } from './cue-types';
import type { SessionInfo } from '../../shared/types';
import { substituteTemplateVariables, type TemplateContext } from '../../shared/templateVariables';
import { buildCueTemplateContext } from './cue-template-context-builder';
import { captureException } from '../utils/sentry';
import { isWindows } from '../../shared/platformDetection';
import {
	POSIX_PROMPT_ARGV_MAX_BYTES,
	WINDOWS_PROMPT_ARGV_MAX_CHARS,
} from '../../shared/maestro-lib/launch/prompt-delivery';
import { killCueProcess, trackCueProcess } from './cue-process-lifecycle';
import {
	BoundedRingBuffer,
	CUE_LIVE_OUTPUT_IPC_MAX_BYTES,
	CUE_LIVE_STREAM_MAX_BYTES,
} from './cue-ring-buffer';
import type { StopHandle } from '../../shared/maestro-lib/control/termination';
import { isLaunchCancelled, stoppedBeforeLaunchResult } from './cue-launch-cancel';
import { filterServerProcessEnv, isServerModeActive } from '../../shared/maestro-lib/launch/env';
import { sanitizeInheritedEnv } from './cue-env-sanitizer';
import { QUERY_SOURCE_ENV_VAR } from '../../shared/querySource';
import { buildCallerIdentityEnv } from '../../shared/agentDelegation';

/** Default timeout for a single maestro-cli send invocation when unset. */
const CLI_SEND_TIMEOUT_MS = 30_000;
/** Hard upper bound for configurable CLI send timeout (120s). */
export const MAX_CLI_SEND_TIMEOUT_MS = 120_000;
/** Minimum configurable CLI send timeout (5s). */
export const MIN_CLI_SEND_TIMEOUT_MS = 5_000;
/**
 * Cap on how much of the source output we forward - protects the CLI argv.
 *
 * Platform-aware because `maestro-cli send <agent-id> <message>` takes the
 * message as a positional argv, so it is held to the same argv limits as an
 * agent prompt (see `prompt-delivery.ts`). The message is truncated by
 * characters, so the POSIX byte limit is applied here as a character count,
 * as it always has been.
 */
const CLI_SEND_OUTPUT_MAX_CHARS = isWindows()
	? WINDOWS_PROMPT_ARGV_MAX_CHARS
	: POSIX_PROMPT_ARGV_MAX_BYTES;
/** Default message body when the user didn't override it. */
const DEFAULT_CLI_MESSAGE_TEMPLATE = '{{CUE_SOURCE_OUTPUT}}';

export interface CueCliExecutionConfig {
	runId: string;
	session: SessionInfo;
	subscription: CueSubscription;
	event: CueEvent;
	/** The structured cli call (target, optional message override). */
	cli: CueCommandCliCall;
	templateContext: TemplateContext;
	timeoutMs: number;
	onLog: (level: string, message: string) => void;
	/** Inherit only the server-mode env allowlist (see `filterServerProcessEnv`). */
	isServerMode?: boolean;
	/** Aborted when the run is stopped: a call not yet spawned returns `stopped` (see cue-launch-cancel.ts). */
	signal?: AbortSignal;
	/**
	 * Called when `cli.tab` named a tab that no longer exists and the message
	 * went to a new tab instead. The caller raises the toast; `newTabId` is null
	 * when the fallback itself failed (the run then reports `failed`).
	 */
	onTabFallback?: (info: {
		/** Agent the message went to (resolved id when dispatch reported one). */
		agentId: string;
		requestedTab: string;
		newTabId: string | null;
	}) => void;
}

export interface CliSendOptions {
	/** Aborted when the run is stopped: cancels before spawn or kills child in flight. */
	signal?: AbortSignal;
	/** Inherit only the server-mode env allowlist (see `filterServerProcessEnv`). */
	isServerMode?: boolean;
	/** Internal Maestro env vars (e.g. delegation caller identity) stamped after filtering. */
	extraEnv?: Record<string, string>;
}

export interface CliSendResult {
	ok: boolean;
	/** Exit code from child process - number when the process ran, string error code (e.g. 'ENOENT', 'EINVAL', 'ABORTED') when spawn was skipped or failed. */
	exitCode: number | string;
	stdout: string;
	stderr: string;
	resolvedTarget: string;
	/** True when the run was killed by the timeout timer (vs exiting on its own). */
	timedOut?: boolean;
	/** True when cancelled via AbortSignal before or during execution. */
	cancelled?: boolean;
}

/**
 * Validate a `maestro-cli dispatch` target before spawning. Rejects empty
 * values, leading `-` (option injection), and NUL/newline control chars.
 */
export function validateCliDispatchTarget(target: string): string | null {
	if (!target || target.trim().length === 0) {
		return 'CLI dispatch target must be a non-empty string';
	}
	if (target.startsWith('-')) {
		return `CLI dispatch target "${target}" must not start with "-" (option injection blocked)`;
	}
	if (/[\0\r\n]/.test(target)) {
		return 'CLI dispatch target must not contain NUL or newline characters';
	}
	return null;
}

/**
 * Validate a `maestro-cli dispatch --tab <id>` value before spawning. Rejects
 * empty values, leading `-` (option injection), and NUL/newline control chars.
 */
export function validateCliDispatchTab(tab: string): string | null {
	if (!tab || tab.trim().length === 0) {
		return 'CLI dispatch tab must be a non-empty string';
	}
	if (tab.startsWith('-')) {
		return `CLI dispatch tab "${tab}" must not start with "-" (option injection blocked)`;
	}
	if (/[\0\r\n]/.test(tab)) {
		return 'CLI dispatch tab must not contain NUL or newline characters';
	}
	return null;
}

/**
 * Where in the target agent a dispatch lands. Omitted: the agent's active tab
 * (plain `dispatch`). `tab`: that existing tab, waiting behind a busy turn
 * (`--tab <id> --queue`). `newTab`: a fresh tab (`--new-tab`).
 */
export type CliSendDelivery = { tab: string } | { newTab: true };

/** The dispatch flags a {@link CliSendDelivery} adds after `<target> <message>`. */
function deliveryArgs(delivery: CliSendDelivery | undefined): string[] {
	if (!delivery) return [];
	if ('tab' in delivery) return ['--tab', delivery.tab, '--queue'];
	// Cue Agent messages promise a tab in the target's tab strip while
	// preserving the user's view. Visibility is separate from placement;
	// ordinary background dispatches keep their existing hidden default.
	return ['--new-tab', '--visible'];
}

/**
 * The `{ code, agentId, tabId }` a `maestro-cli dispatch` run printed. Dispatch writes
 * one JSON object to stdout on success and on failure alike, so this is how a
 * caller tells "tab gone" from any other refusal. `null` when stdout is not
 * that JSON (spawn failure, a crash before output).
 */
export function parseDispatchOutput(
	stdout: string
): { code?: string; agentId?: string; tabId?: string } | null {
	try {
		const parsed: unknown = JSON.parse(stdout.trim());
		if (!parsed || typeof parsed !== 'object') return null;
		const record = parsed as Record<string, unknown>;
		return {
			...(typeof record.code === 'string' ? { code: record.code } : {}),
			...(typeof record.agentId === 'string' ? { agentId: record.agentId } : {}),
			...(typeof record.tabId === 'string' ? { tabId: record.tabId } : {}),
		};
	} catch {
		return null;
	}
}

/**
 * Resolve the bundled `maestro-cli.js` script path. Mirrors the candidate list
 * in `maestro-cli-manager.ts` so dev/test environments (where
 * `process.resourcesPath` is undefined or points at electron's built-in
 * resources) still find the compiled script at `dist/cli/maestro-cli.js`.
 */
export function resolveMaestroCliScriptPath(): string {
	const candidates: string[] = [];
	if (process.resourcesPath) {
		candidates.push(path.join(process.resourcesPath, 'maestro-cli.js'));
	}
	// Dev/preserved-layout: this file compiles to dist/main/cue/cue-cli-executor.js,
	// while the CLI is built to dist/cli/maestro-cli.js - two levels up, then `cli`.
	candidates.push(path.resolve(__dirname, '..', '..', 'cli', 'maestro-cli.js'));
	// Legacy single-level fallback (kept for any flattened/bundled layout).
	candidates.push(path.resolve(__dirname, '..', 'cli', 'maestro-cli.js'));
	// Outside Electron this code runs INSIDE a maestro-cli bundle (`maestro-cli
	// host`, `maestro-cli cue engine`), which can sit in any directory, not only
	// one named `cli`. The running script is that bundle, or sits beside it.
	const runningScript = process.argv[1];
	if (runningScript) {
		if (path.basename(runningScript) === 'maestro-cli.js') {
			candidates.push(path.resolve(runningScript));
		}
		candidates.push(path.resolve(path.dirname(runningScript), 'maestro-cli.js'));
	}

	for (const candidate of candidates) {
		try {
			fs.accessSync(candidate, fs.constants.R_OK);
			return candidate;
		} catch {
			continue;
		}
	}
	// Fall back to the first candidate so execFile surfaces a clear ENOENT
	// with the attempted path rather than a bare filename.
	return candidates[0] ?? path.resolve(__dirname, '..', 'cli', 'maestro-cli.js');
}

/**
 * Spawn `node maestro-cli.js dispatch --background [delivery flags] -- <target> <message>`.
 * Used by both the primary cli executor and the legacy cli_output Phase 3
 * path. When `runId` is provided, the child joins the shared Cue registry
 * ({@link trackCueProcess}) so the Process Monitor lists it and Stop reaches
 * it. Preserves `cliScriptPath` as `args[0]`, rejects leading-`-` targets/tabs,
 * inserts `--` before positional arguments, and filters inherited `process.env`
 * via `filterServerProcessEnv` / `sanitizeInheritedEnv` BEFORE stamping
 * internal `ELECTRON_RUN_AS_NODE: '1'`.
 */
export async function runMaestroCliSend(
	target: string,
	message: string,
	timeoutMs: number = CLI_SEND_TIMEOUT_MS,
	runId?: string,
	delivery?: CliSendDelivery,
	options?: CliSendOptions
): Promise<CliSendResult> {
	const targetError = validateCliDispatchTarget(target);
	if (targetError) {
		return {
			ok: false,
			exitCode: 'EINVAL',
			stdout: '',
			stderr: targetError,
			resolvedTarget: target,
		};
	}
	if (delivery && 'tab' in delivery) {
		const tabError = validateCliDispatchTab(delivery.tab);
		if (tabError) {
			return {
				ok: false,
				exitCode: 'EINVAL',
				stdout: '',
				stderr: tabError,
				resolvedTarget: target,
			};
		}
	}
	if (isLaunchCancelled(options?.signal)) {
		return {
			ok: false,
			exitCode: 'ABORTED',
			stdout: '',
			stderr: '',
			resolvedTarget: target,
			cancelled: true,
		};
	}

	const cliScriptPath = resolveMaestroCliScriptPath();
	const truncated = message.substring(0, CLI_SEND_OUTPUT_MAX_CHARS);
	const effectiveTimeout = timeoutMs > 0 ? timeoutMs : CLI_SEND_TIMEOUT_MS;
	const extraArgs = deliveryArgs(delivery);
	const rawInheritedEnv = isServerModeActive(options?.isServerMode)
		? filterServerProcessEnv(process.env)
		: process.env;
	const sanitizedInheritedEnv = sanitizeInheritedEnv(rawInheritedEnv).sanitized;
	const spawnEnv: Record<string, string> = {
		...sanitizedInheritedEnv,
		...(options?.extraEnv ?? {}),
		[QUERY_SOURCE_ENV_VAR]: 'cue',
		// In packaged Electron, `process.execPath` is the app binary, not
		// Node - without this flag the spawn would launch the app instead
		// of running maestro-cli.js. Stamped AFTER filtering inherited loader
		// vars so an untrusted inherited value never leaks through while
		// Maestro's own internal CLI invocation always runs as Node.
		ELECTRON_RUN_AS_NODE: '1',
	};

	return new Promise<CliSendResult>((resolve) => {
		let child: ChildProcess;
		const args = [cliScriptPath, 'dispatch', '--background', ...extraArgs, '--', target, truncated];
		try {
			child = spawn(process.execPath, args, {
				stdio: ['ignore', 'pipe', 'pipe'],
				env: spawnEnv,
			});
		} catch (err) {
			// Synchronous spawn throw is an unexpected process-launch failure
			// (permissions, bad ELECTRON_RUN_AS_NODE interaction, etc.). Report
			// to Sentry so it isn't lost - the caller still gets a `failed`
			// result so the run flow stays intact. ENOENT (bundle not found)
			// is already surfaced by the resolver and isn't captured.
			const errCode = (err as NodeJS.ErrnoException)?.code;
			if (errCode !== 'ENOENT') {
				captureException(err, {
					operation: 'cue:cli:spawn',
					cliScriptPath,
					target,
				});
			}
			resolve({
				ok: false,
				exitCode: errCode ?? 'spawnError',
				stdout: '',
				stderr: err instanceof Error ? err.message : String(err),
				resolvedTarget: target,
			});
			return;
		}

		const stdoutBuf = new BoundedRingBuffer(CUE_LIVE_STREAM_MAX_BYTES);
		const stderrBuf = new BoundedRingBuffer(CUE_LIVE_STREAM_MAX_BYTES);

		const untrack = runId
			? trackCueProcess(runId, {
					child,
					command: process.execPath,
					args: [cliScriptPath, 'dispatch', '--background', ...extraArgs, '--', target],
					cwd: process.cwd(),
					toolType: 'terminal',
					startTime: Date.now(),
					getStdout: () => stdoutBuf.tail(CUE_LIVE_OUTPUT_IPC_MAX_BYTES),
					getStderr: () => stderrBuf.tail(CUE_LIVE_OUTPUT_IPC_MAX_BYTES),
				})
			: undefined;
		let settled = false;
		let timedOut = false;
		let cancelled = false;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let stopHandle: StopHandle | undefined;

		const onAbort = () => {
			if (settled) return;
			cancelled = true;
			stopHandle = killCueProcess(child);
		};
		if (options?.signal) {
			if (options.signal.aborted) {
				onAbort();
			} else {
				options.signal.addEventListener('abort', onAbort, { once: true });
			}
		}

		const finish = (exitCode: number | string, sawError: Error | null) => {
			if (settled) return;
			settled = true;
			untrack?.();
			if (timeoutTimer) clearTimeout(timeoutTimer);
			stopHandle?.dispose();
			options?.signal?.removeEventListener('abort', onAbort);
			if (sawError) {
				stderrBuf.append(stderrBuf.isEmpty ? sawError.message : `\n${sawError.message}`);
			}
			resolve({
				ok: exitCode === 0 && !cancelled,
				exitCode,
				stdout: stdoutBuf.toString(),
				stderr: stderrBuf.toString(),
				resolvedTarget: target,
				timedOut,
				...(cancelled ? { cancelled: true } : {}),
			});
		};

		child.stdout?.setEncoding('utf8');
		child.stdout?.on('data', (data: string) => {
			stdoutBuf.append(data);
		});
		child.stderr?.setEncoding('utf8');
		child.stderr?.on('data', (data: string) => {
			stderrBuf.append(data);
		});

		child.on('close', (code) => {
			finish(code ?? 'null', null);
		});
		child.on('error', (error) => {
			// Async child-process error (e.g. spawn succeeded but the child
			// failed before emitting any output). Treat like the sync throw
			// above - report to Sentry unless it's the expected ENOENT from
			// a missing CLI bundle, then funnel into the normal failed path.
			const errCode = (error as NodeJS.ErrnoException).code;
			if (errCode !== 'ENOENT') {
				captureException(error, {
					operation: 'cue:cli:childProcess:error',
					cliScriptPath,
					pid: child.pid,
					target,
				});
			}
			finish(errCode ?? 'spawnError', error);
		});

		if (effectiveTimeout > 0) {
			timeoutTimer = setTimeout(() => {
				if (settled) return;
				timedOut = true;
				stopHandle = killCueProcess(child);
			}, effectiveTimeout);
		}
	});
}

/**
 * Execute a Cue-triggered cli command (currently always `send`). Substitutes
 * `target` + `message` with template variables then invokes maestro-cli.
 */
export async function executeCueCli(config: CueCliExecutionConfig): Promise<CueRunResult> {
	const {
		runId,
		session,
		subscription,
		event,
		cli,
		templateContext,
		timeoutMs,
		onLog,
		isServerMode,
		signal,
	} = config;

	const startedAt = new Date().toISOString();
	const startTime = Date.now();

	const failedResult = (message: string, executionStarted = false): CueRunResult => ({
		executionStarted,
		runId,
		sessionId: session.id,
		sessionName: session.name,
		subscriptionName: subscription.name,
		pipelineName: subscription.pipeline_name,
		event,
		status: 'failed',
		stdout: '',
		stderr: message,
		exitCode: null,
		durationMs: Date.now() - startTime,
		startedAt,
		endedAt: new Date().toISOString(),
	});

	templateContext.cue = buildCueTemplateContext(event, subscription, runId);

	const resolvedTarget = substituteTemplateVariables(cli.target, templateContext).trim();
	if (!resolvedTarget) {
		const message = `Cue subscription "${subscription.name}" cli target resolved to empty string (raw="${cli.target}")`;
		onLog('warn', message);
		return failedResult(message);
	}
	const targetValidationError = validateCliDispatchTarget(resolvedTarget);
	if (targetValidationError) {
		const message = `Cue subscription "${subscription.name}" rejected: ${targetValidationError}`;
		onLog('warn', `[CUE] ${message}`);
		return failedResult(message);
	}

	const messageTemplate = cli.message ?? DEFAULT_CLI_MESSAGE_TEMPLATE;
	const resolvedMessage = substituteTemplateVariables(messageTemplate, templateContext);

	// A `tab` that substitutes to nothing (an unset template variable) is a
	// misconfiguration, not "use the active tab": delivering into whatever the
	// user is looking at would be the wrong conversation.
	let resolvedTab: string | undefined;
	if (cli.tab !== undefined) {
		resolvedTab = substituteTemplateVariables(cli.tab, templateContext).trim();
		if (!resolvedTab) {
			const message = `Cue subscription "${subscription.name}" cli tab resolved to empty string (raw="${cli.tab}")`;
			onLog('warn', message);
			return failedResult(message);
		}
		const tabValidationError = validateCliDispatchTab(resolvedTab);
		if (tabValidationError) {
			const message = `Cue subscription "${subscription.name}" rejected: ${tabValidationError}`;
			onLog('warn', `[CUE] ${message}`);
			return failedResult(message);
		}
	}

	// Surface argv truncation so users notice when output is cut - on
	// Windows this cap is much tighter (30K vs 100K on POSIX) to stay
	// under the 32K CreateProcessW command-line ceiling.
	if (resolvedMessage.length > CLI_SEND_OUTPUT_MAX_CHARS) {
		onLog(
			'warn',
			`[CUE] "${subscription.name}" cli message truncated from ${resolvedMessage.length} to ${CLI_SEND_OUTPUT_MAX_CHARS} chars (platform argv cap)`
		);
	}

	const tabNote = resolvedTab ? ` --tab ${resolvedTab} --queue` : '';
	onLog(
		'cue',
		`[CUE] Executing cli run ${runId}: "${subscription.name}" -> maestro-cli dispatch --background${tabNote} -- ${resolvedTarget} (message length=${resolvedMessage.length})`
	);

	try {
		// Respect subscription-configured `cli_send_timeout_ms` or caller-supplied
		// subscription timeout (clamped to MAX_CLI_SEND_TIMEOUT_MS = 120s instead
		// of the old rigid 30s ceiling). Treat <=0 as default 30s.
		const requestedTimeout =
			typeof subscription.cli_send_timeout_ms === 'number' &&
			Number.isFinite(subscription.cli_send_timeout_ms) &&
			subscription.cli_send_timeout_ms > 0
				? Math.max(MIN_CLI_SEND_TIMEOUT_MS, Math.floor(subscription.cli_send_timeout_ms))
				: timeoutMs > 0
					? timeoutMs
					: CLI_SEND_TIMEOUT_MS;
		if (requestedTimeout > MAX_CLI_SEND_TIMEOUT_MS) {
			onLog(
				'warn',
				`[CUE] "${subscription.name}" cli timeout ${requestedTimeout}ms clamped to ${MAX_CLI_SEND_TIMEOUT_MS}ms`
			);
		}
		const clampedTimeout = Math.min(requestedTimeout, MAX_CLI_SEND_TIMEOUT_MS);
		// Last check before the spawn: runMaestroCliSend spawns synchronously.
		if (isLaunchCancelled(signal)) {
			return stoppedBeforeLaunchResult({
				runId,
				sessionId: session.id,
				sessionName: session.name,
				subscriptionName: subscription.name,
				pipelineName: subscription.pipeline_name,
				event,
				startedAt,
			});
		}
		// `tab` (an existing tab) wins over `new_tab`; the validator refuses both.
		const delivery: CliSendDelivery | undefined = resolvedTab
			? { tab: resolvedTab }
			: cli.new_tab
				? { newTab: true }
				: undefined;
		const sendOptions: CliSendOptions = {
			signal,
			isServerMode,
			extraEnv: buildCallerIdentityEnv(session.id),
		};
		let result = await runMaestroCliSend(
			resolvedTarget,
			resolvedMessage,
			clampedTimeout,
			runId,
			delivery,
			sendOptions
		);
		// The tab was closed between scheduling and firing. The prompt still has
		// to land somewhere the user will see it: a new tab of the same agent,
		// announced by a toast so the move is not silent.
		if (
			resolvedTab &&
			!result.ok &&
			!result.timedOut &&
			!result.cancelled &&
			!isLaunchCancelled(signal) &&
			parseDispatchOutput(result.stdout)?.code === 'TAB_NOT_FOUND'
		) {
			onLog(
				'warn',
				`[CUE] "${subscription.name}" tab ${resolvedTab} no longer exists - delivering to a new tab`
			);
			result = await runMaestroCliSend(
				resolvedTarget,
				resolvedMessage,
				clampedTimeout,
				runId,
				{ newTab: true },
				sendOptions
			);
			const fallback = result.ok ? parseDispatchOutput(result.stdout) : null;
			config.onTabFallback?.({
				agentId: fallback?.agentId ?? resolvedTarget,
				requestedTab: resolvedTab,
				newTabId: fallback?.tabId ?? null,
			});
		}
		const status = result.timedOut
			? 'timeout'
			: result.cancelled
				? 'stopped'
				: result.ok
					? 'completed'
					: 'failed';
		if (result.timedOut) {
			onLog(
				'warn',
				`[CUE] "${subscription.name}" cli dispatch timed out after ${clampedTimeout}ms - process killed`
			);
		} else if (!result.ok) {
			onLog(
				'warn',
				`[CUE] "${subscription.name}" cli dispatch failed: exit=${result.exitCode} stderr=${result.stderr.slice(0, 500)}`
			);
		} else {
			onLog('cue', `[CUE] "${subscription.name}" cli dispatch delivered to ${resolvedTarget}`);
		}
		// CueRunResult only carries numeric exit codes; spawn-failure string codes
		// (ENOENT etc.) are reported in stderr and surface as exitCode=null.
		const numericExit = typeof result.exitCode === 'number' ? result.exitCode : null;
		return {
			runId,
			sessionId: session.id,
			sessionName: session.name,
			subscriptionName: subscription.name,
			pipelineName: subscription.pipeline_name,
			event,
			status,
			stdout: result.stdout,
			stderr: result.stderr,
			exitCode: numericExit,
			durationMs: Date.now() - startTime,
			startedAt,
			endedAt: new Date().toISOString(),
		};
	} catch (err) {
		captureException(err, {
			operation: 'cue:cliExecutor',
			subscription: subscription.name,
			target: resolvedTarget,
		});
		const message = `cli dispatch threw: ${err instanceof Error ? err.message : String(err)}`;
		onLog('warn', `[CUE] "${subscription.name}" ${message}`);
		return failedResult(message);
	}
}
