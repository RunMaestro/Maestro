/**
 * Preload API for harness rules (`window.maestro.harnessRules`).
 *
 * Mirrors the `harnessRules:*` channels in `src/main/ipc/handlers/harnessRules.ts`.
 */

import { ipcRenderer } from 'electron';
import type {
	HarnessRulesCheckOutcome,
	HarnessRulesStatus,
} from '../../shared/harness-rules/status';

export function createHarnessRulesApi() {
	return {
		/** Setting, effective state, the pack in force and the rules it applies. */
		status: (): Promise<HarnessRulesStatus> => ipcRenderer.invoke('harnessRules:status'),
		/** Check for a newer pack now. */
		check: (): Promise<HarnessRulesCheckOutcome> => ipcRenderer.invoke('harnessRules:check'),
		/**
		 * After a TUI turn failed (ready_timeout, quit before the turn finished, an
		 * unanswered dialog): force a check and say whether a pack newer than
		 * `ranWithSerial` (the failed turn's, null for the built-ins) is in force.
		 */
		recoverFromTuiFailure: (
			ranWithSerial: number | null
		): Promise<{ newer: boolean; serial: number | null }> =>
			ipcRenderer.invoke('harnessRules:recoverFromTuiFailure', ranWithSerial),
	};
}

export type HarnessRulesApi = ReturnType<typeof createHarnessRulesApi>;
