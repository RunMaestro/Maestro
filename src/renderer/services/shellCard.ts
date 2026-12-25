/**
 * The transcript card of a `!command`: drawing it and changing it in place. Shared by the two ways
 * a command runs, here (`shellCommand.ts`) and on a hosted agent's host (`hostedShellCommand.ts`).
 */

import type { LogEntry } from '../types';
import { updateAiTab } from '../stores/sessionStore';
import { sentFromFields } from './thisComputer';

export type ShellCard = NonNullable<LogEntry['shellCommand']>;

/** Add a running card with no output yet. `originHost` is the sender when another computer asked. */
export function drawShellCard(
	sessionId: string,
	tabId: string,
	run: {
		logId: string;
		startedAt: number;
		command: string;
		request?: string;
		cwd: string;
		originHost?: string;
	}
): void {
	const entry: LogEntry = {
		id: run.logId,
		timestamp: run.startedAt,
		source: 'stdout',
		text: '',
		...sentFromFields(run.originHost),
		shellCommand: {
			command: run.command,
			// Only stamped when there IS one, so the field's presence is exactly
			// "this command was generated, not typed".
			...(run.request && { request: run.request }),
			cwd: run.cwd,
			status: 'running',
		},
	};
	updateAiTab(sessionId, tabId, (tab) => ({ ...tab, logs: [...tab.logs, entry] }));
}

/** Patch a card in place (text append and/or shellCommand fields). A card that is gone stays gone. */
export function patchShellCard(
	sessionId: string,
	tabId: string,
	logId: string,
	patch: (entry: LogEntry) => LogEntry
): void {
	updateAiTab(sessionId, tabId, (tab) => {
		const index = tab.logs.findIndex((l) => l.id === logId);
		if (index === -1) return tab;
		const patched = patch(tab.logs[index]);
		if (patched === tab.logs[index]) return tab;
		const logs = [...tab.logs];
		logs[index] = patched;
		return { ...tab, logs };
	});
}
