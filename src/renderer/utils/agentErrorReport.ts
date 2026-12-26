/**
 * Plain-text report of an agent error, for the clipboard.
 *
 * The error modal shows a summary line and a JSON viewer that truncates long
 * strings, so neither is enough to paste into a bug report or another agent.
 * This builds one block with everything the error carries: title, context,
 * time, message, classification, the full (untruncated) JSON payload, and the
 * raw process output.
 */

import type { AgentError, Session } from '../types';
import { getErrorTitleForType } from '../hooks/agent/internal/helpers/errorTitles';
import { stripJsonEventLines } from '../../shared/agentErrorPatterns';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { withoutFailureScreen } from '../../shared/failureScreen';
import { stripAnsiCodes, tailLines } from '../../shared/stringUtils';

/** Lines of a failed process's output the error details show. */
const OUTPUT_TAIL_LINES = 40;

export interface AgentErrorReportContext {
	agentName?: string;
	sessionName?: string;
}

function stringifyDetails(value: unknown): string {
	if (typeof value === 'string') return value;
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

export function formatAgentErrorReport(
	error: AgentError,
	context: AgentErrorReportContext = {}
): string {
	const sections: string[] = [];

	const header = [getErrorTitleForType(error.type)];
	const where = [context.agentName, context.sessionName].filter(Boolean).join(' • ');
	if (where) header.push(where);
	header.push(new Date(error.timestamp).toLocaleString());
	sections.push(header.join('\n'));

	sections.push(error.message);

	const facts = [
		`Type: ${error.type}`,
		`Agent: ${error.agentId}`,
		`Recoverable: ${error.recoverable ? 'yes' : 'no'}`,
	];
	if (error.sessionId) facts.push(`Session: ${error.sessionId}`);
	if (error.sshRemoteId) facts.push(`SSH remote: ${error.sshRemoteId}`);
	if (error.raw?.exitCode !== undefined) facts.push(`Exit code: ${error.raw.exitCode}`);
	if (error.raw?.command) facts.push(`Program: ${error.raw.command}`);
	sections.push(facts.join('\n'));

	if (error.parsedJson !== undefined) {
		sections.push(`Error details (JSON):\n${stringifyDetails(error.parsedJson)}`);
	}
	if (error.raw?.errorLine) sections.push(`Error line:\n${error.raw.errorLine}`);
	if (error.raw?.stderr) sections.push(`stderr:\n${error.raw.stderr}`);
	if (error.raw?.stdout) sections.push(`stdout:\n${error.raw.stdout}`);

	return sections.join('\n\n');
}

/** What the process printed last, as a person reads it: no event lines, no color codes. */
export function agentErrorOutput(error: AgentError): string {
	const printed = [error.raw?.stderr, error.raw?.stdout]
		.map((text) =>
			stripJsonEventLines(stripAnsiCodes(text ?? ''))
				.split('\n')
				// A cut-off event line. `[ERROR] ...` is what the process has to say.
				.filter((line) => !/^\s*(?:\{|\[\s*[{["])/.test(line))
				.join('\n')
				.trim()
		)
		.filter(Boolean)
		.join('\n');
	return tailLines(printed, OUTPUT_TAIL_LINES).content;
}

/**
 * Why a turn failed, in one sentence. A crash Maestro only knows by its exit code is named by the
 * last line the agent printed, which is where a CLI says what went wrong.
 */
export function agentErrorCause(error: AgentError): string {
	const message = withoutFailureScreen(error.message).trim();
	const exit = error.type === 'agent_crashed' && /exited with code (-?\d+)$/.exec(message);
	if (!exit) return message;
	const name = getAgentDisplayName(error.agentId);
	const lastLine = agentErrorOutput(error).split('\n').pop();
	return lastLine
		? `${name} stopped: ${lastLine}`
		: `${name} stopped with exit code ${exit[1]} and did not say why.`;
}

/** The last command the failed turn ran, when it got as far as running one. */
export function lastCommandOfFailedTurn(
	session: Pick<Session, 'aiTabs'> | null | undefined,
	error: AgentError
): string | undefined {
	for (const { logs } of session?.aiTabs ?? []) {
		const failedAt = logs.findIndex((log) => log.agentError?.timestamp === error.timestamp);
		for (let i = failedAt - 1; i >= 0 && logs[i].source !== 'user'; i--) {
			const input = logs[i].metadata?.toolState?.input as { command?: unknown } | undefined;
			if (typeof input?.command === 'string') return input.command;
		}
	}
	return undefined;
}
