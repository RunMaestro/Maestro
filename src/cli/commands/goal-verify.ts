// Goal-verify command
// Runs a goal run's verify command once, before launch: the CLI form of the Test
// button in the Auto Run dialog.

import { getSessionById } from '../services/storage';
import { PeerResolveError, liftedPeerTarget, peerErrorCode } from '../services/peer-resolver';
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

	let result: Awaited<ReturnType<typeof runSessionVerifyCommand>>;
	try {
		if (!useJson) {
			const host = liftedPeerTarget(agent);
			const where = host ? `${agent.cwd} on ${host.peer}` : agent.cwd;
			console.log(formatInfo(`Running in ${where}: ${command}`));
		}
		result = await runSessionVerifyCommand(agent, command);
	} catch (error) {
		if (error instanceof PeerResolveError) return fail(error.message, peerErrorCode(error.code));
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
