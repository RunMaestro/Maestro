// Goal-run command
// Launches a Goal-Driven Auto Run for an agent and streams events to stdout.

import { getSessionById } from '../services/storage';
import { emitError, emitJsonl } from '../output/jsonl';
import { formatError, formatInfo, formatSuccess } from '../output/formatter';
import { checkAgentBusy, waitForAgentAvailable } from '../services/agent-busy';
import { runGoal } from '../services/goal-runner';
import {
	failJsonl,
	printRunOverrideInfo,
	requireRunnableAgent,
	streamHeadlessRun,
} from '../services/headless-run';
import {
	withMaestroClient,
	UnsupportedCommandError,
	CommandTimeoutError,
	CommandRefusedError,
} from '../services/maestro-client';
import { shellEscape } from '../../shared/maestro-lib/launch/shell-escape';
import { MaestroNotRunningError } from '../services/maestro-not-running';
import { CallerRunUnavailableError } from '../services/caller-run-unavailable';
import type { GoalRunConfig } from '../../shared/goalDriven/types';
import { ExitCode } from '../exit-codes';
import { readRunOnFlags, reportedRunOnFlagContext } from '../services/run-on';
import type { RunOnTarget } from '../../shared/local-models/run-on';
import {
	formatGoalPersistHours,
	goalPersistHoursProblem,
	parseGoalPersistWindow,
} from '../../shared/goalDriven/goalPersistence';
import {
	goalVerifyCommandField,
	goalVerifyCommandProblem,
} from '../../shared/goalDriven/goalVerification';

interface GoalRunOptions {
	exitCriteria?: string;
	/** Command Maestro runs to check a completion claim; exit 0 ends the run. */
	verify?: string;
	maxIterations?: string; // commander passes option values as strings
	/** How long the run persists whatever the agent reports (`--persist 6h|12h|18h|1d..7d`). */
	persist?: string;
	json?: boolean;
	verbose?: boolean;
	history?: boolean; // --no-history -> history: false
	/**
	 * Run-scoped model/effort overrides. When set they win over the agent's
	 * configured `customModel` / `customEffort` for this run's spawns only and
	 * are never written back to the stored session.
	 */
	model?: string;
	effort?: string;
	/** This run's model source (`<source id>:<model>` or `provider`), and its context. */
	modelSource?: string;
	modelSourceContext?: string;
	/**
	 * Hand the run to the running desktop app instead of executing it in this
	 * process. The run then behaves exactly like one started from the Auto Run
	 * modal's Go button: visible in the Auto Run surface, stoppable with
	 * `stop-auto-run`, listed by `session list`.
	 */
	visible?: boolean;
	/** Poll until the agent is free instead of failing immediately when busy. */
	wait?: boolean;
}

/**
 * Parse the --max-iterations option into a finite positive integer, or null for
 * an infinite run (the default when the flag is omitted).
 */
function parseMaxIterations(raw: string | undefined, useJson: boolean): number | null {
	if (raw === undefined) return null;
	const parsed = parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed < 1) {
		failJsonl(
			`--max-iterations must be a positive integer (got "${raw}")`,
			'INVALID_MAX_ITERATIONS',
			useJson
		);
	}
	return parsed;
}

/**
 * Parse --persist (`6h`, `12h`, `18h`, `1d` ... `7d`) into one of the
 * persistence hour steps, or null when the flag is omitted. Persistence runs
 * with no iteration cap, so asking for both is refused rather than one
 * silently winning.
 */
function parsePersistHours(options: GoalRunOptions, useJson: boolean): number | null {
	const raw = options.persist;
	if (raw === undefined) return null;
	const parsed = parseGoalPersistWindow(raw);
	const problem = goalPersistHoursProblem(parsed ?? Number.NaN);
	if (problem || parsed === null) {
		failJsonl(`--persist: ${problem} (got "${raw}")`, 'INVALID_PERSIST_WINDOW', useJson);
	}
	if (options.maxIterations !== undefined) {
		failJsonl(
			'--persist runs until its window closes, with no iteration cap. Drop --max-iterations.',
			'PERSIST_WITH_MAX_ITERATIONS',
			useJson
		);
	}
	return parsed;
}

/**
 * The banner line for the run's limits: the persistence window, or the cap.
 */
function describeRunLimit(goalConfig: GoalRunConfig): string {
	if (typeof goalConfig.persistHours === 'number') {
		return `Persistence: ${formatGoalPersistHours(goalConfig.persistHours)} (no iteration cap)`;
	}
	return `Iterations: ${goalConfig.maxIterations === null ? '∞ (infinite)' : `max ${goalConfig.maxIterations}`}`;
}

/**
 * Assemble the run config from parsed options. Shared by the headless and
 * `--visible` paths so a goal launched either way is described identically -
 * same trimming, same infinite-iteration default.
 */
function buildGoalConfig(
	trimmedGoal: string,
	options: GoalRunOptions,
	useJson: boolean
): GoalRunConfig {
	const persistHours = parsePersistHours(options, useJson);
	const verifyProblem =
		options.verify !== undefined && !options.verify.trim()
			? '--verify needs a command. Leave the flag out to run without a check.'
			: goalVerifyCommandProblem(options.verify);
	if (verifyProblem) failJsonl(verifyProblem, 'INVALID_VERIFY_COMMAND', useJson);
	return {
		goal: trimmedGoal,
		exitCriteria: options.exitCriteria?.trim() ?? '',
		...goalVerifyCommandField(options.verify),
		maxIterations: parseMaxIterations(options.maxIterations, useJson),
		...(persistHours !== null && { persistHours }),
	};
}

/** Response shape of the desktop's `launch_goal_run_result` message. */
interface LaunchGoalRunResult {
	type: string;
	success: boolean;
	sessionId?: string;
	tabId?: string;
	/** The verify command the desktop will enforce, echoed back. */
	verifyCommand?: string;
	code?: string;
	error?: string;
}

/**
 * Build the deep link that reopens a launched run. Tab-less form is a valid
 * target on its own, so an agent whose active tab the desktop could not report
 * still gets a usable link rather than a `.../tab/undefined` string.
 */
function goalRunDeepLink(agentId: string, tabId?: string): string {
	return tabId ? `maestro://session/${agentId}/tab/${tabId}` : `maestro://session/${agentId}`;
}

/**
 * Hand a Goal-Driven Auto Run to the running desktop app (`--visible`).
 *
 * The desktop owns the run from here: it spawns the agent, arbitrates busy
 * state, and answers `stop-auto-run` / `session list`. This function's job is
 * only to deliver the request and report back stable identifiers, so it returns
 * as soon as the desktop confirms the run is running rather than streaming
 * iterations the way the headless path does.
 */
async function runVisibleGoalRun(
	agent: { id: string; name: string },
	runOn: RunOnTarget | undefined,
	goalConfig: GoalRunConfig,
	options: GoalRunOptions
): Promise<void> {
	const useJson = options.json ?? false;

	// Busy arbitration happens twice on purpose. Here it is advisory - it is what
	// makes `--wait` possible, since polling from inside the desktop would just
	// hold the IPC round-trip open. The desktop re-checks authoritatively and can
	// still answer AGENT_BUSY if something claimed the agent in between.
	const busyCheck = checkAgentBusy(agent.id);
	if (busyCheck.busy) {
		if (!options.wait) {
			failJsonl(`Agent "${agent.name}" is busy: ${busyCheck.reason}.`, 'AGENT_BUSY', useJson);
		}
		await waitForAgentAvailable(agent, busyCheck, { useJson });
	}

	if (!useJson) {
		console.log(formatInfo('Goal-Driven Auto Run (visible)'));
		console.log(formatInfo(`Agent: ${agent.name}`));
		console.log(formatInfo(`Goal: ${goalConfig.goal}`));
		if (goalConfig.exitCriteria) {
			console.log(formatInfo(`Exit criteria: ${goalConfig.exitCriteria}`));
		}
		if (goalConfig.verifyCommand) {
			console.log(formatInfo(`Verify command: ${goalConfig.verifyCommand}`));
		}
		console.log(formatInfo(describeRunLimit(goalConfig)));
		console.log('');
	}

	let result: LaunchGoalRunResult;
	try {
		result = await withMaestroClient((client) =>
			client.sendCommand<LaunchGoalRunResult>(
				{
					type: 'launch_goal_run',
					sessionId: agent.id,
					goal: goalConfig.goal,
					exitCriteria: goalConfig.exitCriteria || undefined,
					...goalVerifyCommandField(goalConfig.verifyCommand),
					maxIterations: goalConfig.maxIterations,
					...(typeof goalConfig.persistHours === 'number' && {
						persistHours: goalConfig.persistHours,
					}),
					...(options.model?.trim() && { model: options.model.trim() }),
					...(options.effort?.trim() && { effort: options.effort.trim() }),
					...(runOn && { runOn }),
				},
				'launch_goal_run_result',
				// The desktop waits for the run to actually reach a running state
				// before replying (it loads the goal prompt template and reads git
				// status first), so this must outlast the renderer's own wait.
				30000
			)
		);
	} catch (error) {
		if (error instanceof CallerRunUnavailableError) {
			if (useJson) {
				emitError(error.message, error.code);
			} else {
				console.error(formatError(error.message));
			}
			console.error(error.hint);
			return process.exit(ExitCode.GeneralError);
		}
		// Fail closed. Never fall back to a headless run: the caller asked for a
		// run they could watch, and a silent headless substitute is invisible in
		// exactly the surface they were pointing at.
		if (error instanceof MaestroNotRunningError) {
			failJsonl(
				`${error.message}. Start Maestro and retry, or drop --visible to run headlessly.`,
				error.code,
				useJson,
				ExitCode.NotRunning
			);
		}
		if (error instanceof UnsupportedCommandError) {
			failJsonl(error.message, 'UNSUPPORTED_COMMAND', useJson);
		}
		if (error instanceof CommandTimeoutError) {
			failJsonl(error.message, 'LAUNCH_TIMEOUT', useJson);
		}
		if (error instanceof CommandRefusedError) {
			failJsonl(error.message, 'VISIBLE_LAUNCH_REJECTED', useJson);
		}
		const message = error instanceof Error ? error.message : String(error);
		failJsonl(
			`Maestro desktop app is not reachable: ${message}. ` +
				'Start Maestro and retry, or drop --visible to run headlessly.',
			'MAESTRO_NOT_RUNNING',
			useJson
		);
	}

	if (!result.success) {
		failJsonl(
			result.error || 'The desktop app rejected the goal run',
			result.code || 'VISIBLE_LAUNCH_REJECTED',
			useJson
		);
	}

	// An app from before the check existed drops the field and starts the run
	// anyway, and the caller would trust a completion nobody verified.
	if (goalConfig.verifyCommand && result.verifyCommand !== goalConfig.verifyCommand) {
		const stopped = await withMaestroClient((client) =>
			client.sendCommand<{ success: boolean }>(
				{ type: 'stop_auto_run', sessionId: agent.id },
				'stop_auto_run_result'
			)
		).then(
			(reply) => reply.success,
			() => false
		);
		failJsonl(
			'The running Maestro app does not support --verify, so nothing would check the result. ' +
				(stopped
					? 'The goal run was asked to stop; its current turn may still finish. '
					: `The goal run is still going. Stop it with: maestro-cli stop-auto-run -a ${agent.id}. `) +
				'Restart Maestro to finish its update.',
			'VERIFY_UNSUPPORTED',
			useJson
		);
	}

	const tabId = result.tabId;
	const uri = goalRunDeepLink(agent.id, tabId);

	if (useJson) {
		// Keys are camelCase to match the rest of this command's JSONL stream
		// (`taskIndex`, `elapsedMs`, `agentSessionId`) rather than the snake_case
		// sketched in the feature request.
		emitJsonl({
			type: 'visible_launch',
			ok: true,
			mode: 'goal',
			visible: true,
			agentId: agent.id,
			sessionId: agent.id,
			tabId: tabId ?? null,
			status: 'running',
			uri,
			...goalVerifyCommandField(goalConfig.verifyCommand),
		});
	} else {
		console.log(formatSuccess(`Goal run started in Maestro on agent "${agent.name}"`));
		console.log(formatInfo(`Open: ${uri}`));
		console.log(formatInfo(`Stop with: maestro-cli stop-auto-run -a ${agent.id}`));
	}
}

export async function goalRun(
	agentId: string,
	goal: string,
	options: GoalRunOptions
): Promise<void> {
	const useJson = options.json ?? false;

	try {
		const trimmedGoal = goal.trim();
		if (!trimmedGoal) {
			failJsonl('A non-empty goal is required.', 'EMPTY_GOAL', useJson);
		}

		const agent = getSessionById(agentId);
		if (!agent) {
			failJsonl(`Agent "${agentId}" not found.`, 'AGENT_NOT_FOUND', useJson);
		}

		// `--wait` polls for the agent to free up, which only the desktop handoff
		// does. Rejecting it outright beats silently ignoring it: a script that
		// passes `--wait` expecting a queue would otherwise just fail on a busy
		// agent and look flaky. The headless path is deliberately left alone.
		if (options.wait && !options.visible) {
			failJsonl('--wait requires --visible.', 'WAIT_REQUIRES_VISIBLE', useJson);
		}

		// `--visible` hands the run to the desktop, which spawns the agent itself.
		// Branch BEFORE the local-binary checks below: the desktop resolves the
		// provider (and honors SSH remotes), so a CLI-side `detectAgent` here would
		// reject a perfectly runnable agent just because this machine lacks the
		// binary. Everything after this point is the headless path.
		// The run's model source, by the rules `update-agent --model-source` follows.
		let runOn: RunOnTarget | undefined;
		if (options.modelSource !== undefined || options.modelSourceContext !== undefined) {
			const edit = readRunOnFlags(options, agent, await reportedRunOnFlagContext(options));
			if (edit.kind === 'refused') {
				failJsonl(edit.error, 'BAD_RUN_ON', useJson);
			}
			if (edit.kind === 'set') runOn = edit.target ?? { type: 'provider' };
		}

		if (options.visible) {
			await runVisibleGoalRun(
				agent,
				runOn,
				buildGoalConfig(trimmedGoal, options, useJson),
				options
			);
			return;
		}

		await requireRunnableAgent(agent, {
			wait: false,
			useJson,
			busyWaitHint: false,
			hostCommand: `maestro-cli goal-run ${agent.id} ${shellEscape(trimmedGoal)} --visible`,
		});

		const goalConfig = buildGoalConfig(trimmedGoal, options, useJson);

		if (!useJson) {
			console.log(formatInfo(`Goal-Driven Auto Run`));
			console.log(formatInfo(`Agent: ${agent.name}`));
			console.log(formatInfo(`Goal: ${goalConfig.goal}`));
			if (goalConfig.exitCriteria) {
				console.log(formatInfo(`Exit criteria: ${goalConfig.exitCriteria}`));
			}
			if (goalConfig.verifyCommand) {
				console.log(formatInfo(`Verify command: ${goalConfig.verifyCommand}`));
			}
			console.log(formatInfo(describeRunLimit(goalConfig)));
			printRunOverrideInfo({ model: options.model, effort: options.effort });
			console.log('');
		}

		let completed = false;
		await streamHeadlessRun(
			(signal) =>
				runGoal(agent, goalConfig, {
					writeHistory: options.history !== false, // --no-history sets history to false
					verbose: options.verbose,
					model: options.model?.trim() || undefined,
					effort: options.effort?.trim() || undefined,
					...(runOn ? { runOn } : {}),
					signal,
				}),
			{
				useJson,
				debug: false,
				exitOnAbort: true,
				onEvent: (event) => {
					if (event.type === 'goal_complete') completed = event.exitReason === 'completed';
				},
			}
		);

		// A script that passes --verify reads the exit code as the check's answer, so
		// a run that persisted for its whole window without a passing last check fails
		// here, although its `success` is true. Without the flag every ending exits 0,
		// which existing scripts rely on. Set the code instead of calling
		// process.exit(), which would cut off output still queued for a pipe, and keep
		// the code a stop signal already set.
		if (goalConfig.verifyCommand && !completed) {
			process.exitCode ||= ExitCode.GeneralError;
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		failJsonl(`Failed to run goal: ${message}`, 'EXECUTION_ERROR', useJson);
	}
}
