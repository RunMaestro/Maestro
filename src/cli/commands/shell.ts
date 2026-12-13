// Shell commands - read back, or stop, a command-mode (`!`) card in an AI chat.
//
// `dispatch --shell` starts one and returns its run id; these are the other two
// halves: what the card shows, and its Stop button. They work on any card in the
// chat, including one the user started, because the run lives in the transcript.

import { withMaestroClient } from '../services/maestro-client';
import { failCommand, resolveAgentOrFail, sendSimpleCommand } from '../services/session-command';
import { formatSuccess } from '../output/formatter';
import { isQuiet } from '../output/verbosity';
import { formatElapsedTime } from '../../shared/formatters';
import type {
	ChatShellCommandRequest,
	ChatShellCommandResult,
	ChatShellRun,
} from '../../shared/chatShellCommands';

/** How often `--wait` re-reads the card. */
const POLL_INTERVAL_MS = 500;
/** How long `--wait` waits when the caller names no limit. */
export const DEFAULT_SHELL_WAIT_SECONDS = 120;

export interface ShellTargetOptions {
	tab?: string;
	json?: boolean;
}

export interface ShellReadOptions extends ShellTargetOptions {
	tail?: string;
	wait?: boolean;
	timeout?: string;
}

function toMessage(request: ChatShellCommandRequest): Record<string, unknown> {
	return { type: 'chat_shell_command', ...request };
}

function describeStatus(run: ChatShellRun): string {
	const parts: string[] = [run.status];
	if (run.exitCode !== undefined) parts.push(`exit ${run.exitCode}`);
	if (run.durationMs !== undefined) parts.push(formatElapsedTime(run.durationMs));
	if (run.truncated) parts.push('output capped');
	return parts.join(', ');
}

/** `maestro-cli shell read <agent-id> [run-id]` */
export async function shellRead(
	agentIdArg: string,
	runId: string | undefined,
	options: ShellReadOptions
): Promise<void> {
	const positive = (value: string | undefined, flag: string): number | undefined => {
		if (value === undefined) return undefined;
		const parsed = Number(value);
		if (!Number.isInteger(parsed) || parsed < 1) {
			return failCommand(
				`Invalid ${flag} value: ${value} (expected a positive whole number)`,
				options.json
			);
		}
		return parsed;
	};
	const tail = positive(options.tail, '--tail');
	const timeout = positive(options.timeout, '--timeout');
	if (timeout !== undefined && !options.wait) {
		return failCommand('--timeout only applies with --wait', options.json);
	}
	const waitSeconds = timeout ?? DEFAULT_SHELL_WAIT_SECONDS;
	const sessionId = resolveAgentOrFail(agentIdArg, options.json);

	let result: ChatShellCommandResult;
	try {
		result = await withMaestroClient(async (client) => {
			const deadline = Date.now() + waitSeconds * 1000;
			let request: ChatShellCommandRequest = {
				action: 'read',
				sessionId,
				...(options.tab ? { tabId: options.tab } : {}),
				...(runId ? { runId } : {}),
				...(tail ? { tail } : {}),
			};
			for (;;) {
				const reply = await client.sendCommand<ChatShellCommandResult>(
					toMessage(request),
					'chat_shell_command_result'
				);
				if (!reply.success || !options.wait || reply.run.status !== 'running') return reply;
				if (Date.now() >= deadline) return reply;
				// Pin the run: "the newest one" can become a different command mid-wait.
				request = { ...request, runId: reply.run.runId };
				await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
			}
		});
	} catch (error) {
		return failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
	if (!result.success) return failCommand(result.error, options.json);

	const { run } = result;
	const timedOut = options.wait === true && run.status === 'running';
	if (options.json) {
		console.log(
			JSON.stringify(
				timedOut
					? { success: false, error: `Still running after ${waitSeconds}s`, run }
					: { success: true, run },
				null,
				2
			)
		);
	} else {
		if (run.output) console.log(run.output);
		// On stderr, so stdout stays exactly the command's own output.
		if (timedOut) console.error(`Still running after ${waitSeconds}s (run ${run.runId})`);
		else if (!isQuiet()) console.error(`[${describeStatus(run)}]`);
	}
	if (timedOut) process.exit(1);
}

/** `maestro-cli shell stop <agent-id> [run-id]` */
export async function shellStop(
	agentIdArg: string,
	runId: string | undefined,
	options: ShellTargetOptions
): Promise<void> {
	const sessionId = resolveAgentOrFail(agentIdArg, options.json);
	let result: ChatShellCommandResult;
	try {
		result = await sendSimpleCommand<ChatShellCommandResult>(
			toMessage({
				action: 'stop',
				sessionId,
				...(options.tab ? { tabId: options.tab } : {}),
				...(runId ? { runId } : {}),
			}),
			'chat_shell_command_result'
		);
	} catch (error) {
		return failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
	if (!result.success) return failCommand(result.error, options.json);

	if (options.json) console.log(JSON.stringify({ success: true, run: result.run }, null, 2));
	else if (!isQuiet()) console.log(formatSuccess(`Stopping: ${result.run.command}`));
}
