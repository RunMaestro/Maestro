/** Transcript entries of a delegation cascade, as the app writes them. */

import type { LogEntry } from '../../renderer/types';
import { DEFAULT_CALLBACK_PROMPT } from '../../shared/dispatchCallbackCard';

let nextId = 0;

export function logEntry(
	source: LogEntry['source'],
	text: string,
	extra: Partial<LogEntry> = {}
): LogEntry {
	nextId++;
	return { id: `log-${nextId}`, timestamp: nextId, source, text, ...extra };
}

/** The pill of a dispatch to `agent`, in its tab `<agent>-<tab>`. */
export function handoffEntry(
	agent: string,
	tab = '1',
	extra: Partial<NonNullable<LogEntry['delegation']>> = {}
): LogEntry {
	return logEntry('system', `Delegated to ${agent}`, {
		delegation: {
			kind: 'dispatch',
			toSessionId: agent,
			toTabId: `${agent}-${tab}`,
			toAgentName: agent.toUpperCase(),
			toToolType: 'claude-code',
			subject: `task for ${agent}`,
			reportsBack: true,
			...extra,
		},
	});
}

/** The turn that dispatch's result comes back as. */
export function callbackEntry(agent: string, tab = '1', status = 'completed'): LogEntry {
	const fields: Record<string, string> = {
		TARGET_NAME: agent.toUpperCase(),
		TARGET_ID: agent,
		TAB_ID: `${agent}-${tab}`,
		STATUS: status,
		EXIT_CODE: '0',
		DURATION: '1m 2s',
		TASKS_COMPLETED: 'n/a',
		TASKS_TOTAL: 'n/a',
		PROMPT: `full task for ${agent}`,
		OUTPUT: `report from ${agent}-${tab}`,
	};
	return logEntry(
		'user',
		DEFAULT_CALLBACK_PROMPT.replace(/\{\{DISPATCH_([A-Z_]+)\}\}/g, (_, key: string) => fields[key])
	);
}
