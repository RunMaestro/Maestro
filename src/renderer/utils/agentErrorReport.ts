/**
 * Plain-text report of an agent error, for the clipboard.
 *
 * The error modal shows a summary line and a JSON viewer that truncates long
 * strings, so neither is enough to paste into a bug report or another agent.
 * This builds one block with everything the error carries: title, context,
 * time, message, classification, the full (untruncated) JSON payload, and the
 * raw process output.
 */

import type { AgentError } from '../types';
import { getErrorTitleForType } from '../hooks/agent/internal/helpers/errorTitles';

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
	sections.push(facts.join('\n'));

	if (error.parsedJson !== undefined) {
		sections.push(`Error details (JSON):\n${stringifyDetails(error.parsedJson)}`);
	}
	if (error.raw?.errorLine) sections.push(`Error line:\n${error.raw.errorLine}`);
	if (error.raw?.stderr) sections.push(`stderr:\n${error.raw.stderr}`);
	if (error.raw?.stdout) sections.push(`stdout:\n${error.raw.stdout}`);

	return sections.join('\n\n');
}
