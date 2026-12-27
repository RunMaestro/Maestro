import type { LogEntry } from '../types';
import { ASK_USER_QUESTION_TOOL } from '../../shared/askUserQuestion';

interface ToolAction {
	/** Before the command or path: "Run git push". */
	verb: string;
	/** On its own, when the command itself is not known here. */
	summary: string;
	/** After "Waiting for". */
	request: string;
}

/** What a tool call needs from the user before it can go on. */
export function toolAction(tool: string): ToolAction {
	if (tool === ASK_USER_QUESTION_TOOL) {
		return { verb: 'Asks', summary: 'Asks a question', request: 'your answer to a question' };
	}
	if (/^(bash|shell|exec|powershell|execute_command|run_command)/i.test(tool)) {
		return {
			verb: 'Run',
			summary: 'Wants to run a command',
			request: 'permission to run a command',
		};
	}
	if (/^(edit|multiedit|write|notebookedit|apply_patch)/i.test(tool)) {
		return { verb: 'Edit', summary: 'Wants to edit a file', request: 'permission to edit a file' };
	}
	if (/^web/i.test(tool)) {
		return { verb: 'Open', summary: 'Wants to use the web', request: 'permission to use the web' };
	}
	return { verb: tool, summary: `Wants to use ${tool}`, request: `permission to use ${tool}` };
}

/** The tools whose calls are still open in this turn, once each. */
export function openRequests(logs: readonly LogEntry[]): string[] {
	const tools = new Map<string, string>();
	for (let i = logs.length - 1; i >= 0 && logs[i].source !== 'user'; i--) {
		const log = logs[i];
		if (log.source === 'tool' && log.metadata?.toolState?.status === 'running') {
			tools.set(toolAction(log.text).request, log.text);
		}
	}
	return [...tools.values()];
}

/**
 * The transcript's line while a turn waits on the user. The prompt itself never
 * leaves the desktop app, so the kind of request is read from the tool calls
 * still open in this turn, which every client already shows as rows. Open calls
 * of different kinds leave the kind unnamed: any of them may be the one asking.
 *
 * `answerOn` is set where the request itself is not drawn: a browser, which cannot
 * answer, names the computer that can, and a second window names the main one.
 */
export function studioWaitingLabel(
	logs: readonly LogEntry[],
	answerOn?: { computer?: string } | 'main window'
): string {
	const tools = openRequests(logs);
	const label = `Waiting for ${tools.length === 1 ? toolAction(tools[0]).request : 'your answer'}`;
	if (!answerOn) return label;
	if (answerOn === 'main window') return `${label}. Answer in the main window`;
	return `${label}. Answer in the Maestro app${answerOn.computer ? ` on ${answerOn.computer}` : ''}`;
}
