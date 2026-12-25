import type { LogEntry } from '../types';
import { ASK_USER_QUESTION_TOOL } from '../../shared/askUserQuestion';

/** What a tool call needs from the user before it can go on. */
function requestOf(tool: string): string {
	if (tool === ASK_USER_QUESTION_TOOL) return 'your answer to a question';
	if (/^(bash|shell|exec|powershell|execute_command|run_command)/i.test(tool)) {
		return 'permission to run a command';
	}
	if (/^(edit|multiedit|write|notebookedit|apply_patch)/i.test(tool)) {
		return 'permission to edit a file';
	}
	if (/^web/i.test(tool)) return 'permission to use the web';
	return `permission to use ${tool}`;
}

/**
 * The transcript's line while a turn waits on the user. The prompt itself never
 * leaves the desktop app, so the kind of request is read from the tool calls
 * still open in this turn, which every client already shows as rows. Open calls
 * of different kinds leave the kind unnamed: any of them may be the one asking.
 *
 * `answerOn` is set in a browser, which cannot answer: the computer that can.
 */
export function studioWaitingLabel(
	logs: readonly LogEntry[],
	answerOn?: { computer?: string }
): string {
	const requests = new Set<string>();
	for (let i = logs.length - 1; i >= 0 && logs[i].source !== 'user'; i--) {
		const log = logs[i];
		if (log.source === 'tool' && log.metadata?.toolState?.status === 'running') {
			requests.add(requestOf(log.text));
		}
	}
	const [only] = requests;
	const label = `Waiting for ${requests.size === 1 ? only : 'your answer'}`;
	if (!answerOn) return label;
	return `${label}. Answer in the Maestro app${answerOn.computer ? ` on ${answerOn.computer}` : ''}`;
}
