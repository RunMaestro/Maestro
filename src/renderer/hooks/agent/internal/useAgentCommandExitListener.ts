/**
 * useAgentCommandExitListener - registers `window.maestro.process.onCommandExit`
 *
 * Fires when a shell command spawned via `runCommand` finishes. If any AI
 * tab is still busy the session stays busy (the exit code only governs the
 * shell side); otherwise the session transitions to idle. Non-zero exit
 * codes are appended to `shellLogs` as a system log.
 *
 * Skips the no-op render when the session does not exist.
 */

import type { LogEntry } from '../../../types';
import { getSessionById, updateSessionWith } from '../../../stores/sessionStore';
import { generateId } from '../../../utils/ids';
import { settleAgentStateFromTabs } from '../../../utils/tabHelpers';
import { useOwnedProcessEvent } from './useOwnedSessionGate';

export function useAgentCommandExitListener(): void {
	useOwnedProcessEvent(
		'onCommandExit',
		(sessionId: string, code: number) => {
			if (!getSessionById(sessionId)) return;

			updateSessionWith(sessionId, (s) => {
				const settled = settleAgentStateFromTabs(s);
				if (code === 0) return settled;

				const exitLog: LogEntry = {
					id: generateId(),
					timestamp: Date.now(),
					source: 'system',
					text: `Command exited with code ${code}`,
				};
				return {
					...settled,
					// TODO: Remove shellLogs once terminal tabs migration is complete
					...(!s.terminalTabs?.length && { shellLogs: [...s.shellLogs, exitLog] }),
				};
			});
		},
		{ sideEffectOnly: true }
	);
}
