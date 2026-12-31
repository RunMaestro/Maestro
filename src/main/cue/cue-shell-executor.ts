/**
 * Cue Shell Executor - runs an `action: command` subscription whose
 * `command.mode` is `'shell'`.
 *
 * The command string is substituted with template variables and then spawned
 * through the user's shell (`shell: true`) so PATH and quoting/pipes/globs
 * resolve as if typed in a terminal. cwd is the owning session's project root.
 * Output, exit code, and timeout handling mirror the agent executor so chained
 * `agent.completed` subscriptions can read shell stdout via {{CUE_SOURCE_OUTPUT}}.
 */

import type { CueEvent, CueRunResult, CueRunStatus, CueSubscription } from './cue-types';
import type { AgentSshRemoteConfig, SessionInfo } from '../../shared/types';
import { substituteTemplateVariables, type TemplateContext } from '../../shared/templateVariables';
import { buildCueTemplateContext } from './cue-template-context-builder';
import { captureException, captureMessage } from '../utils/sentry';
import { resolveShellSpawn, runShellSpawn } from '../utils/shell-command-runner';
import type { SshRemoteSettingsStore } from '../utils/ssh-remote-resolver';
import { getShellPath } from '../runtime/getShellPath';
import { buildSpawnPath } from '../utils/spawnPath';
import { killCueProcess, trackCueProcess } from './cue-process-lifecycle';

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
	/** Store adapter that resolves the SSH remote. Required for SSH mode. */
	sshStore?: SshRemoteSettingsStore;
}

/**
 * Execute a Cue-triggered shell command. Spawns via `shell: true` in
 * `projectRoot`, captures stdout/stderr/exitCode, and enforces timeout
 * (SIGTERM → SIGKILL after 5s).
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
	} = config;

	const startedAt = new Date().toISOString();
	const startTime = Date.now();

	const failedResult = (message: string): CueRunResult => ({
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

	const trimmed = shellCommand?.trim();
	if (!trimmed) {
		const message = `Cue subscription "${subscription.name}" has no shell command`;
		onLog('error', message);
		return failedResult(message);
	}

	templateContext.cue = buildCueTemplateContext(event, subscription, runId);
	const substitutedCommand = substituteTemplateVariables(trimmed, templateContext);

	onLog(
		'cue',
		`[CUE] Executing shell run ${runId}: "${subscription.name}" → ${substitutedCommand} (${event.type})`
	);

	const resolved = await resolveShellSpawn({
		command: substitutedCommand,
		cwd: projectRoot,
		localEnv: shellActionEnv,
		sshConfig: sshRemoteConfig,
		sshStore,
	});
	if (!resolved.ok) {
		if (resolved.error !== undefined) {
			captureException(resolved.error, { operation: 'cue:shell:sshWrap', runId });
		} else {
			onLog('error', `[CUE] Shell run ${runId} not started: ${resolved.message}`);
		}
		return failedResult(resolved.message);
	}
	const target = resolved.spawn;
	if (target.sshRemote) {
		onLog('cue', `[CUE] Shell run ${runId} executing on SSH remote "${target.sshRemote.name}"`);
	}

	let stdout = '';
	let stderr = '';
	let untrack: (() => void) | undefined;

	const outcome = await runShellSpawn(target, {
		timeoutMs,
		kill: killCueProcess,
		// Registered with the shared Cue registry so the Process Monitor lists
		// the run and Stop reaches it. A shell command has no agent behind it,
		// so it reports as a terminal process.
		onStart: (child) => {
			untrack = trackCueProcess(runId, {
				child,
				command: target.command,
				args: target.args,
				cwd: target.cwd,
				toolType: 'terminal',
				startTime,
				getStdout: () => stdout,
				getStderr: () => stderr,
			});
		},
		onTimeout: () =>
			onLog('cue', `[CUE] Shell run ${runId} timed out after ${timeoutMs}ms, killing process`),
		onOutput: (data, stream) => {
			if (stream === 'stdout') stdout += data;
			else stderr += data;
		},
	});
	untrack?.();

	if (outcome.ended === 'error') {
		const { error, errorPhase } = outcome;
		captureException(error, {
			operation: errorPhase === 'spawn' ? 'cue:shell:spawn' : 'cue:shell:childProcess:error',
			runId,
			command: substitutedCommand,
		});
		const message = `Spawn error: ${error instanceof Error ? error.message : String(error)}`;
		if (errorPhase === 'spawn') return failedResult(message);
		stderr += `\n${message}`;
	}

	const status: CueRunStatus =
		outcome.ended === 'timeout'
			? 'timeout'
			: outcome.ended === 'exit' && outcome.exitCode === 0
				? 'completed'
				: 'failed';

	return {
		runId,
		sessionId: session.id,
		sessionName: session.name,
		subscriptionName: subscription.name,
		pipelineName: subscription.pipeline_name,
		event,
		status,
		stdout,
		stderr,
		exitCode: outcome.exitCode,
		durationMs: Date.now() - startTime,
		startedAt,
		endedAt: new Date().toISOString(),
	};
}

/**
 * Environment for a shell action that runs on this machine.
 *
 * macOS GUI apps inherit a minimal launchd PATH (no `~/.local/bin`,
 * `/opt/homebrew/bin`, etc.), so shell commands that rely on user-installed
 * binaries fail with "command not found". Source the user's login-shell PATH
 * to match terminal behavior. When the probe fails (a slow `.zshrc` blows its
 * 2s budget), fall back to the expanded spawn PATH rather than the inherited
 * one: that IS the launchd PATH, which is exactly what broke (#1573).
 */
async function shellActionEnv(): Promise<NodeJS.ProcessEnv> {
	let shellPath = '';
	try {
		shellPath = await getShellPath();
	} catch (err) {
		captureMessage(
			`cue:shell falling back to expanded PATH: ${err instanceof Error ? err.message : String(err)}`,
			'warning'
		);
	}
	return { ...process.env, PATH: shellPath || buildSpawnPath() };
}
