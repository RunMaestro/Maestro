// Goal-verify command
// Runs a goal run's verify command once, before launch: the CLI form of the Test
// button in the Auto Run dialog.

import { getSessionById } from '../services/storage';
import { hostedRunRefusal } from '../services/headless-run';
import { runSessionVerifyCommand } from '../services/goal-verify';
import { emitError, emitJsonl } from '../output/jsonl';
import { formatError, formatInfo, formatSuccess, formatWarning } from '../output/formatter';
import {
	describeGoalVerifyTest,
	goalVerifyCommandProblem,
	goalVerifyPassed,
} from '../../shared/goalDriven/goalVerification';

interface GoalVerifyOptions {
	json?: boolean;
}

/**
 * Exits 0 whenever the check was made, whatever its result: a failing check is
 * the expected answer before the work is done. `passed` in the JSON output says
 * which it was.
 */
export async function goalVerify(
	agentId: string,
	rawCommand: string,
	options: GoalVerifyOptions
): Promise<void> {
	const useJson = options.json ?? false;
	const fail = (message: string, code: string): never => {
		if (useJson) emitError(message, code);
		else console.error(formatError(message));
		// A signal has already set 128+n; anything else is a plain failure.
		process.exit(process.exitCode ?? 1);
	};

	const command = rawCommand.trim();
	if (!command) return fail('A non-empty command is required.', 'EMPTY_VERIFY_COMMAND');
	const problem = goalVerifyCommandProblem(command);
	if (problem) return fail(problem, 'INVALID_VERIFY_COMMAND');

	const agent = getSessionById(agentId);
	if (!agent) return fail(`Agent "${agentId}" not found.`, 'AGENT_NOT_FOUND');

	// Its directory is on the host's disk, so a test here would check the wrong files.
	const hosted = hostedRunRefusal(agent);
	if (hosted) return fail(hosted, 'AGENT_HOSTED');

	if (!useJson) console.log(formatInfo(`Running in ${agent.cwd}: ${command}`));

	let result: Awaited<ReturnType<typeof runSessionVerifyCommand>>;
	try {
		result = await runSessionVerifyCommand(agent, command);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return fail(`Failed to run the verify command: ${message}`, 'EXECUTION_ERROR');
	}
	if (!result) return fail('Stopped before the command finished.', 'CANCELLED');

	const { tone, message } = describeGoalVerifyTest(result);
	if (useJson) {
		const { fingerprint: _fingerprint, ...reported } = result;
		emitJsonl({
			type: 'goal_verify_test',
			agentId: agent.id,
			...reported,
			passed: goalVerifyPassed(result),
			message,
		});
		return;
	}
	if (result.output) console.log(result.output);
	console.log(tone === 'expected' ? formatSuccess(message) : formatWarning(message));
}
