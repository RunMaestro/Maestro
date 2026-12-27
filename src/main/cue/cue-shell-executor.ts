/**
 * Cue Shell Executor - runs an `action: command` subscription whose
 * `command.mode` is `'shell'`.
 *
 * The command string is substituted with template variables and then spawned
 * through the user's shell (`shell: true`) so PATH and quoting/pipes/globs
 * resolve as if typed in a terminal. cwd is the owning session's project root.
 * Output, exit code, and timeout handling mirror the agent executor so chained
 * `agent.completed` subscriptions can read shell stdout via {{CUE_SOURCE_OUTPUT}}.
 *
 * Template values never become shell syntax: they ride in environment
 * variables and each placeholder becomes a quoted expansion
 * (`substituteShellTemplateVariables`), because many of them carry text a
 * stranger wrote (a pull request title, a comment, a webhook body).
 *
 * A hosted agent's command runs on its host (`hostedTurnRunner`), so this machine can sleep while
 * it works. Only the finished output comes back: there is no live output to show for such a run.
 */

import { spawn, type ChildProcess } from 'child_process';
import type { CueEvent, CueRunResult, CueRunStatus, CueSubscription } from './cue-types';
import type { CueShellArgMode } from '../../shared/cue/contracts';
import { isUntrustedExternalTrigger } from '../../shared/cue/policy-contracts';
import type { AgentSshRemoteConfig, SessionInfo } from '../../shared/types';
import {
	findCueUntrustedTemplateVariables,
	substituteTemplateVariables,
	type TemplateContext,
} from '../../shared/templateVariables';
import {
	ShellTemplateError,
	substitutePosixQuotedShellTemplateVariables,
	substituteShellTemplateVariables,
} from '../../shared/shellTemplateVariables';
import { isWindows } from '../../shared/platformDetection';
import {
	buildCueEnvVars,
	buildCueTemplateContext,
	MAX_CUE_ENV_VAR_CHARS,
} from './cue-template-context-builder';
import { resolveSourceOutputMaxChars } from './cue-output-filter';
import { sanitizeInheritedEnv } from './cue-env-sanitizer';
import { captureException, captureMessage } from '../utils/sentry';
import {
	wrapSpawnWithSsh,
	sshUnresolvedRemoteMessage,
	type SshSpawnWrapResult,
} from '../utils/ssh-spawn-wrapper';
import type { SshRemoteSettingsStore } from '../utils/ssh-remote-resolver';
import { noteSshExit } from '../ssh-reachability';
import { hostedTurnRunner } from '../utils/hosted-launch-guard';
import { MAX_AGENT_RUN_TIMEOUT_MS } from '../../shared/maestro-lib/client/agent-run';
import { isStationPointer, liftedSendRefusal } from '../../shared/maestro-lib/agents/lift-pointer';
import { getShellPath } from '../runtime/getShellPath';
import { buildSpawnPath } from '../utils/spawnPath';
import { filterServerProcessEnv, isServerModeActive } from '../../shared/maestro-lib/launch/env';
import { killCueProcess, trackCueProcess } from './cue-process-lifecycle';
import {
	BoundedRingBuffer,
	CUE_LIVE_OUTPUT_IPC_MAX_BYTES,
	CUE_LIVE_STREAM_MAX_BYTES,
} from './cue-ring-buffer';
import type { StopHandle } from '../../shared/maestro-lib/control/termination';
import { isLaunchCancelled, stoppedBeforeLaunchResult } from './cue-launch-cancel';
import { QUERY_SOURCE_ENV_VAR } from '../../shared/querySource';
import type { CuePolicyService } from './policy/cue-policy-service';
import { getDesktopCuePolicyService } from './policy/cue-policy-runtime';
import { resolveSavedSubscriptionPolicyIdentity } from './cue-spawn-builder';

export interface CueShellExecutionConfig {
	runId: string;
	session: SessionInfo;
	subscription: CueSubscription;
	event: CueEvent;
	/** Shell command, pre-template-substitution. */
	shellCommand: string;
	projectRoot: string;
	templateContext: TemplateContext;
	timeoutMs: number;
	onLog: (level: string, message: string) => void;
	/**
	 * Session-level SSH remote config. When `enabled`, the shell command runs
	 * on the remote host (via `bash -c` through the SSH wrapper) with
	 * `projectRoot` as the remote cwd.
	 */
	sshRemoteConfig?: AgentSshRemoteConfig;
	/** Store adapter used by {@link wrapSpawnWithSsh}. Required for SSH mode. */
	sshStore?: SshRemoteSettingsStore;
	/** Inherit only the server-mode env allowlist (see `filterServerProcessEnv`). */
	isServerMode?: boolean;
	/** Aborted when the run is stopped: a command not yet spawned returns `stopped` (see cue-launch-cancel.ts). */
	signal?: AbortSignal;
	/** Optional policy service instance used to verify waivers (e.g. `shell_arg_mode: 'raw-legacy'`). */
	policyService?: CuePolicyService;
	/** Owning/dispatching agent session ID for policy waiver evaluation (defaults to session.id). */
	policySessionId?: string;
	/** Owning/dispatching agent project root for policy hash & cue.yaml lookup (defaults to projectRoot). */
	policyProjectRoot?: string;
	/** Owning/dispatching agent Auto Run folder for policy hash lookup (defaults to session.autoRunFolderPath). */
	policyAutoRunFolderPath?: string;
}

const WINDOWS_CMD_UNSAFE_VALUE_REGEX = /[%&|<>^\r\n\0]/;

/**
 * Pick only the `CUE_*` environment variables explicitly referenced as
 * `$CUE_*` or `${CUE_*}` in `command`, so SSH commands can use direct env-only
 * references without exporting dozens of unused variables over the SSH line.
 */
function pickReferencedCueEnvVars(
	command: string,
	cueEnvVars: Record<string, string>
): Record<string, string> {
	const referenced: Record<string, string> = {};
	const pattern = /\$(?:\{)?(CUE_[A-Z0-9_]+)\b/g;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(command)) !== null) {
		const name = match[1];
		if (Object.prototype.hasOwnProperty.call(cueEnvVars, name)) {
			referenced[name] = cueEnvVars[name];
		}
	}
	return referenced;
}

/**
 * Execute a Cue-triggered shell command. Spawns via `shell: true` in
 * `projectRoot`, captures stdout/stderr/exitCode, and enforces timeout
 * (SIGTERM -> SIGKILL after 5s).
 */
export async function executeCueShell(config: CueShellExecutionConfig): Promise<CueRunResult> {
	const {
		runId,
		session,
		subscription,
		event,
		shellCommand,
		projectRoot,
		templateContext,
		timeoutMs,
		onLog,
		sshRemoteConfig,
		sshStore,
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

	if (isStationPointer(session.liftedTo)) {
		return failedResult(liftedSendRefusal(session) ?? 'Run Cue on the linked Federation station.');
	}

	const trimmed = shellCommand?.trim();
	if (!trimmed) {
		const message = `Cue subscription "${subscription.name}" has no shell command`;
		onLog('error', message);
		return failedResult(message);
	}

	const configuredMaxValueChars = Math.max(
		MAX_CUE_ENV_VAR_CHARS,
		resolveSourceOutputMaxChars(subscription),
		typeof subscription.webhook_body_max_chars === 'number' &&
			Number.isFinite(subscription.webhook_body_max_chars) &&
			subscription.webhook_body_max_chars >= 1
			? Math.floor(subscription.webhook_body_max_chars)
			: 0
	);
	templateContext.cue = buildCueTemplateContext(event, subscription, runId);
	const cueEnvVars = buildCueEnvVars(templateContext.cue, {
		maxValueChars: configuredMaxValueChars,
	});

	// A hosted agent's command runs on its host, whatever SSH remote its record keeps.
	const runOnHost = hostedTurnRunner(session.id);
	const runsOnRemote = !!runOnHost || !!(sshRemoteConfig?.enabled && sshStore);
	const shellArgMode: CueShellArgMode =
		subscription.shell_arg_mode ??
		(subscription.command?.mode === 'shell' ? subscription.command.shell_arg_mode : undefined) ??
		'env-only';

	// Tier 0 hard floor (`cue.floor.shell-arg-safety`):
	// `posix-quoted` relies on POSIX single-quoting, which does NOT protect
	// `%VAR%`, `^`, `&`, or `|` in Windows `cmd.exe`. Always fail closed locally
	// on Windows.
	if (shellArgMode === 'posix-quoted' && !runsOnRemote && isWindows()) {
		const message =
			`Cue subscription "${subscription.name}" not started (cue.floor.shell-arg-safety): ` +
			`shell_arg_mode "posix-quoted" is forbidden on Windows cmd.exe because single quotes ` +
			`do not prevent %VAR%, ^, &, or | expansion. Use shell_arg_mode "env-only" or run on an SSH remote.`;
		onLog('error', `[CUE] ${message}`);
		return failedResult(message);
	}

	// `cue.risk.shell-untrusted-payload`: the same two cases the save-time check
	// (`CuePolicyService.evaluateConfig`) escalates - a shell action on an
	// untrusted external trigger, or raw-legacy interpolation. Re-checked here
	// because a cue.yaml edited on disk never passes through a save, so only a
	// waiver granted for this subscription lets the command run.
	const externalTrigger = isUntrustedExternalTrigger(subscription.event ?? '');
	if (shellArgMode === 'raw-legacy' || externalTrigger) {
		const gateReason =
			shellArgMode === 'raw-legacy'
				? `shell_arg_mode "raw-legacy" is refused without an active policy waiver for cue.risk.shell-untrusted-payload. ` +
					`Use "env-only" (default) or "posix-quoted" on POSIX shells.`
				: `a shell command on external trigger "${subscription.event}" is refused without an active policy waiver for cue.risk.shell-untrusted-payload. ` +
					`Approve it when you save the pipeline, or run "maestro-cli cue policy waive cue.risk.shell-untrusted-payload --scope subscription".`;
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

		const policyService = config.policyService ?? getDesktopCuePolicyService();
		if (!policyService) {
			const message =
				`Cue subscription "${subscription.name}" not started (cue.risk.shell-untrusted-payload): ` +
				gateReason;
			onLog('error', `[CUE] ${message}`);
			return failedResult(message);
		}

		const policySessionId = config.policySessionId ?? session.id;
		const policyProjectRoot = config.policyProjectRoot ?? projectRoot;
		const { subscriptionName, pipelineName, subscriptionHash, configHash, savedMismatch } =
			resolveSavedSubscriptionPolicyIdentity(
				config,
				policyService,
				'cue.risk.shell-untrusted-payload'
			);
		if (savedMismatch) {
			const message =
				`Cue subscription "${subscriptionName}" not started (cue.risk.shell-untrusted-payload): ` +
				`queued shell command no longer matches the saved subscription in cue.yaml ` +
				`and cannot reuse its policy approval.`;
			onLog('error', `[CUE] ${message}`);
			return failedResult(message);
		}
		const refusalFallback =
			`Cue subscription "${subscriptionName}" not started (cue.risk.shell-untrusted-payload): ` +
			gateReason;
		const decision = await policyService.evaluateAction({
			policyId: 'cue.risk.shell-untrusted-payload',
			chokePoint: 'execute',
			projectRoot: policyProjectRoot,
			sessionId: policySessionId,
			subscriptionName,
			pipelineName,
			subscriptionHash,
			...(configHash ? { configHash } : {}),
			currentValue: shellArgMode,
			limitValue: 'env-only',
			message: refusalFallback,
			consumeOnceWaiver: true,
			runId,
			blastRadius: {
				summary: `Shell command subscription "${subscriptionName}" running on ${subscription.event} with shell_arg_mode=${shellArgMode}`,
				affectedAgents: [session.name || session.id],
				affectedSubscriptions: [subscriptionName],
				triggerSource: event.type,
				shellCommands: [trimmed],
			},
		});
		if (!decision.allowed) {
			const message = decision.evaluation.violations[0]?.message ?? refusalFallback;
			onLog('error', `[CUE] ${message}`);
			return failedResult(message);
		}
	}

	let substitutedCommand: string;
	/** The template values, under the names `substitutedCommand` expands. */
	let templateEnv: Record<string, string> = {};
	if (shellArgMode === 'raw-legacy') {
		substitutedCommand = substituteTemplateVariables(trimmed, templateContext, {
			renderValue: (value) => {
				const withoutNul = value.includes('\0') ? value.replace(/\0/g, '') : value;
				return withoutNul.length > configuredMaxValueChars
					? withoutNul.slice(0, configuredMaxValueChars)
					: withoutNul;
			},
		});
	} else if (shellArgMode === 'posix-quoted') {
		try {
			substitutedCommand = substitutePosixQuotedShellTemplateVariables(trimmed, templateContext, {
				maxValueChars: configuredMaxValueChars,
			});
		} catch (err) {
			if (!(err instanceof ShellTemplateError)) throw err;
			const message = `Cue subscription "${subscription.name}" not started: ${err.message}`;
			onLog('error', `[CUE] ${message}`);
			return failedResult(message);
		}
	} else if (!runsOnRemote && isWindows()) {
		// Passing values as variables needs a POSIX shell. cmd.exe expands
		// `%NAME%` before it parses the line, and no quoting holds outside text
		// there, so a local Windows command refuses variables that carry outside
		// text as well as any interpolated value containing cmd.exe metacharacters.
		const untrusted = findCueUntrustedTemplateVariables([trimmed]);
		if (untrusted.length > 0) {
			const names = untrusted.map((entry) => `{{${entry.variable}}}`).join(', ');
			const message =
				`Cue subscription "${subscription.name}" not started (cue.floor.shell-arg-safety): ` +
				`a local Windows shell command cannot safely quote text from outside this machine, ` +
				`and this one uses ${names}. Read the sanitized CUE_* environment variables directly, ` +
				`use a prompt instead, or run the command on an SSH remote.`;
			onLog('error', `[CUE] ${message}`);
			return failedResult(message);
		}
		let unsafeWindowsVar: string | null = null;
		substitutedCommand = substituteTemplateVariables(trimmed, templateContext, {
			renderValue: (value, name) => {
				if (name === 'MAESTRO_CLI_PATH') return value;
				if (WINDOWS_CMD_UNSAFE_VALUE_REGEX.test(value)) {
					unsafeWindowsVar = unsafeWindowsVar ?? name;
				}
				return value;
			},
		});
		if (unsafeWindowsVar) {
			const message =
				`Cue subscription "${subscription.name}" not started (cue.floor.shell-arg-safety): ` +
				`{{${unsafeWindowsVar}}} contains Windows cmd.exe metacharacters (%, &, |, <, >, ^, newline, or NUL) ` +
				`and cannot be interpolated safely. Read the sanitized CUE_* environment variable instead.`;
			onLog('error', `[CUE] ${message}`);
			return failedResult(message);
		}
	} else {
		try {
			const substituted = substituteShellTemplateVariables(trimmed, templateContext, {
				maxValueChars: configuredMaxValueChars,
			});
			substitutedCommand = substituted.command;
			templateEnv = substituted.env;
			if (substituted.truncated && substituted.truncated.length > 0) {
				const summary = substituted.truncated
					.map((t) => `${t.name} (${t.originalChars} -> ${t.maxChars} chars)`)
					.join(', ');
				onLog(
					'warn',
					`[CUE] "${subscription.name}" truncated shell template value(s) to safety limit: ${summary}`
				);
			}
		} catch (err) {
			if (!(err instanceof ShellTemplateError)) throw err;
			const message = `Cue subscription "${subscription.name}" not started: ${err.message}`;
			onLog('error', `[CUE] ${message}`);
			return failedResult(message);
		}
	}

	onLog(
		'cue',
		`[CUE] Executing shell run ${runId}: "${subscription.name}" -> ${substitutedCommand} (${event.type})`
	);

	if (runOnHost) {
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
		onLog('cue', `[CUE] Shell run ${runId} executing on the agent's host`);
		// The variables the SSH remote adds to every command, as the command over SSH got them.
		const remote = sshStore
			?.getSshRemotes()
			.find((candidate) => candidate.id === sshRemoteConfig?.remoteId);
		const outcome = await runOnHost({
			prompt: substitutedCommand,
			permissionMode: 'full',
			querySource: 'cue',
			shell: {
				cwd: projectRoot,
				env: {
					...remote?.remoteEnv,
					...pickReferencedCueEnvVars(substitutedCommand, cueEnvVars),
					...templateEnv,
				},
			},
			timeoutMs: timeoutMs > 0 ? timeoutMs : MAX_AGENT_RUN_TIMEOUT_MS,
			signal,
		});
		if (outcome.status !== 'completed') {
			const error = 'error' in outcome ? outcome.error : '';
			if (error) onLog('error', `[CUE] Shell run ${runId}: ${error}`);
			return { ...failedResult(error, outcome.started), status: outcome.status };
		}
		const ended = outcome.shell;
		if (!ended) return failedResult('The host did not say how the command ended.', true);
		if (ended.timedOut) {
			onLog('cue', `[CUE] Shell run ${runId} timed out on the agent's host and was stopped`);
		}
		return {
			...failedResult(ended.stderr, true),
			status: ended.timedOut ? 'timeout' : ended.exitCode === 0 ? 'completed' : 'failed',
			stdout: ended.stdout,
			exitCode: ended.exitCode,
		};
	}

	// Resolve spawn parameters. For SSH-remote sessions, wrap the command so it
	// executes on the remote host inside `projectRoot` (which is a remote path).
	// We pass the user's shell string as `bash -c <cmd>` so the remote shell
	// still parses pipes/quotes/globs - mirroring local `shell: true` behavior.
	let spawnCommand = substitutedCommand;
	let spawnArgs: string[] = [];
	let spawnCwd = projectRoot;
	// In server mode the command sees only the allowlisted part of the engine's
	// environment, the same cut the Cue agent spawn makes. Always strip inherited
	// loader/hook vars (`BLOCKED_INHERITED_LOADER_VARS`) while keeping PATH/HOME/COMSPEC.
	const rawInheritedEnv = isServerModeActive(isServerMode)
		? filterServerProcessEnv(process.env)
		: process.env;
	const inheritedEnv = sanitizeInheritedEnv(rawInheritedEnv).sanitized;
	let spawnEnv: Record<string, string> = {
		...inheritedEnv,
		...cueEnvVars,
		...templateEnv,
	};
	let useLocalShell = true;
	/** The remote this run goes through, for the reachability tracker. */
	let sshRemoteId: string | undefined;

	if (sshRemoteConfig?.enabled && sshStore) {
		const sshCustomEnvVars = {
			...pickReferencedCueEnvVars(substitutedCommand, cueEnvVars),
			...templateEnv,
		};
		let wrapped: SshSpawnWrapResult;
		try {
			wrapped = await wrapSpawnWithSsh(
				{
					command: 'bash',
					args: ['-c', substitutedCommand],
					cwd: projectRoot,
					// Exported on the remote command line, each value single-quoted,
					// in front of `bash -c`.
					customEnvVars: sshCustomEnvVars,
				},
				sshRemoteConfig,
				sshStore
			);
		} catch (err) {
			captureException(err, { operation: 'cue:shell:sshWrap', runId });
			return failedResult(`SSH wrap error: ${err instanceof Error ? err.message : String(err)}`);
		}
		// A missing or disabled remote comes back unwrapped. Running it locally
		// would execute the user's command on this machine in a cwd that is a
		// REMOTE path, so fail the run instead.
		if (!wrapped.sshRemoteUsed) {
			const message = sshUnresolvedRemoteMessage(sshRemoteConfig);
			onLog('error', `[CUE] Shell run ${runId} not started: ${message}`);
			return failedResult(message);
		}
		spawnCommand = wrapped.command;
		spawnArgs = wrapped.args;
		spawnCwd = wrapped.cwd;
		spawnEnv = { ...inheritedEnv, ...(wrapped.customEnvVars || {}) } as Record<string, string>;
		useLocalShell = false;
		sshRemoteId = wrapped.sshRemoteUsed.id;
		onLog(
			'cue',
			`[CUE] Shell run ${runId} executing on SSH remote "${wrapped.sshRemoteUsed.name}"`
		);
	}

	// macOS GUI apps inherit a minimal launchd PATH (no `~/.local/bin`,
	// `/opt/homebrew/bin`, etc.), so shell commands that rely on user-installed
	// binaries fail with "command not found". Source the user's login-shell PATH
	// to match terminal behavior. When the probe fails (a slow `.zshrc` blows its
	// 2s budget), fall back to the expanded spawn PATH rather than the inherited
	// one: that IS the launchd PATH, which is exactly what broke (#1573). SSH mode
	// is unaffected - the remote shell resolves PATH on its own host.
	if (useLocalShell) {
		let shellPath = '';
		try {
			shellPath = await getShellPath();
		} catch (err) {
			captureMessage(
				`cue:shell falling back to expanded PATH: ${err instanceof Error ? err.message : String(err)}`,
				'warning'
			);
		}
		spawnEnv.PATH = shellPath || buildSpawnPath();
	}

	// A shell action is not an agent turn, but what it launches can start one
	// (`maestro-cli send`). Claiming the origin here is what lets that turn be
	// recorded as Cue's instead of as something the user typed.
	spawnEnv[QUERY_SOURCE_ENV_VAR] = 'cue';

	// Stopped while the SSH wrap or the PATH probe was awaited. Checked after
	// the last await, so nothing can stop the run between here and the spawn
	// without also reaching the registered child.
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

	return new Promise<CueRunResult>((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn(spawnCommand, spawnArgs, {
				cwd: spawnCwd,
				env: spawnEnv,
				// For local mode, `shell: true` makes the user's shell resolve
				// PATH and handle quoting/pipes/globs. For SSH mode, the remote
				// `/bin/bash -c` inside the wrapper already parses the command,
				// and the outer spawn just invokes `ssh` - no local shell needed.
				shell: useLocalShell,
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		} catch (err) {
			captureException(err, { operation: 'cue:shell:spawn', runId, command: substitutedCommand });
			resolve(failedResult(`Spawn error: ${err instanceof Error ? err.message : String(err)}`));
			return;
		}

		const stdoutBuf = new BoundedRingBuffer(CUE_LIVE_STREAM_MAX_BYTES);
		const stderrBuf = new BoundedRingBuffer(CUE_LIVE_STREAM_MAX_BYTES);

		// Registered with the shared Cue registry so the Process Monitor lists
		// the run and Stop reaches it. A shell command has no agent behind it,
		// so it reports as a terminal process.
		const untrack = trackCueProcess(runId, {
			child,
			command: spawnCommand,
			args: spawnArgs,
			cwd: spawnCwd,
			toolType: 'terminal',
			startTime,
			getStdout: () => stdoutBuf.tail(CUE_LIVE_OUTPUT_IPC_MAX_BYTES),
			getStderr: () => stderrBuf.tail(CUE_LIVE_OUTPUT_IPC_MAX_BYTES),
		});
		let settled = false;
		let spawned = false;
		let timedOut = false;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let stopHandle: StopHandle | undefined;

		const finish = (status: CueRunStatus, exitCode: number | null) => {
			if (settled) return;
			settled = true;

			untrack();
			if (timeoutTimer) clearTimeout(timeoutTimer);
			stopHandle?.dispose();

			resolve({
				runId,
				sessionId: session.id,
				sessionName: session.name,
				subscriptionName: subscription.name,
				pipelineName: subscription.pipeline_name,
				event,
				status,
				stdout: stdoutBuf.toString(),
				stderr: stderrBuf.toString(),
				exitCode,
				durationMs: Date.now() - startTime,
				startedAt,
				endedAt: new Date().toISOString(),
				executionStarted: spawned,
			});
		};

		child.once('spawn', () => {
			spawned = true;
		});

		child.stdout?.setEncoding('utf8');
		child.stdout?.on('data', (data: string) => {
			stdoutBuf.append(data);
		});

		child.stderr?.setEncoding('utf8');
		child.stderr?.on('data', (data: string) => {
			stderrBuf.append(data);
		});

		// Use a `timedOut` flag rather than swapping listeners. Swapping races
		// with a queued 'close' event: Node timers fire in the timers phase
		// before the I/O phase, so a child that exits naturally at nearly the
		// same instant as the timeout can have its 'close' event re-routed to
		// the new handler, falsely reporting a timeout.
		child.on('close', (code) => {
			// Our own timeout kill says nothing about the host.
			if (sshRemoteId && !timedOut) noteSshExit(sshRemoteId, code);
			finish(timedOut ? 'timeout' : code === 0 ? 'completed' : 'failed', code);
		});

		child.on('error', (error) => {
			// During a timeout-triggered kill the OS/process may emit 'error'
			// before 'close'. Short-circuit so the run is reported as 'timeout'
			// rather than 'failed'.
			if (timedOut) return;
			captureException(error, {
				operation: 'cue:shell:childProcess:error',
				runId,
				command: substitutedCommand,
			});
			stderrBuf.append(`\nSpawn error: ${error.message}`);
			finish('failed', null);
		});

		if (timeoutMs > 0) {
			timeoutTimer = setTimeout(() => {
				if (settled) return;
				onLog('cue', `[CUE] Shell run ${runId} timed out after ${timeoutMs}ms, killing process`);
				timedOut = true;
				stopHandle = killCueProcess(child);
			}, timeoutMs);
		}
	});
}
