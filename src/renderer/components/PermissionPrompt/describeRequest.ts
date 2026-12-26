import type { PermissionRequestUI } from '../../stores/permissionRequestStore';
import type { AITab, Session } from '../../types';
import { parseSessionId } from '../../utils/sessionIdParser';

/** The command or path a request names, else its whole input as JSON (`indent` spaces deep). */
export function describeAction(request: PermissionRequestUI, indent?: number): string {
	const input = request.input || {};
	const command = input.command;
	if (typeof command === 'string' && command.trim().length > 0) {
		return command;
	}
	const filePath = input.file_path ?? input.path ?? input.filePath;
	if (typeof filePath === 'string' && filePath.length > 0) {
		return filePath;
	}
	try {
		return JSON.stringify(input, null, indent);
	} catch {
		return '(unable to display input)';
	}
}

/**
 * The thread whose turn is asking, or null for a request no open thread shows (an Auto Run task,
 * a closed tab still draining, a hidden consult): that one is asked in a dialog.
 */
export function threadOfRequest(
	request: PermissionRequestUI,
	sessions: Session[]
): { session: Session; tab: AITab } | null {
	const { baseSessionId, tabId } = parseSessionId(request.sessionId);
	const session = sessions.find((candidate) => candidate.id === baseSessionId);
	const tab = session?.aiTabs.find((candidate) => candidate.id === tabId && !candidate.hidden);
	return session && tab ? { session, tab } : null;
}
