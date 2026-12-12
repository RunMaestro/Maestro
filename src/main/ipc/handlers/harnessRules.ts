/**
 * Harness rules IPC (`harnessRules:*`).
 *
 * Thin pass-throughs to the one HarnessRulesService (src/main/harness-rules/),
 * which `maestro-cli harness-rules` reaches over the WS bridge as well. The
 * setting itself is an ordinary app setting (`harnessRuleUpdates`); the service
 * follows it through the settings store.
 */

import { ipcMain } from 'electron';
import { withIpcErrorLogging } from '../../utils/ipcHandler';
import {
	getHarnessRulesService,
	type HarnessRulesService,
} from '../../harness-rules/harness-rules-service';

const LOG_CONTEXT = '[HarnessRules]';

function requireService(): HarnessRulesService {
	const service = getHarnessRulesService();
	if (!service) throw new Error('Harness rules are not available in this session');
	return service;
}

function opts(operation: string) {
	return { context: LOG_CONTEXT, operation };
}

export function registerHarnessRulesHandlers(): void {
	ipcMain.handle(
		'harnessRules:status',
		withIpcErrorLogging(opts('status'), async () => requireService().getStatus())
	);
	ipcMain.handle(
		'harnessRules:check',
		withIpcErrorLogging(opts('check'), async () => requireService().check('cli'))
	);
	// A Claude TUI turn failed in a way a new dialog could explain. Forces a check
	// (throttled) and says whether a pack newer than the one it ran with landed.
	ipcMain.handle(
		'harnessRules:recoverFromTuiFailure',
		withIpcErrorLogging(opts('recoverFromTuiFailure'), async (ranWithSerial: number | null) =>
			requireService().recoverFromTuiFailure(
				typeof ranWithSerial === 'number' ? ranWithSerial : null
			)
		)
	);
}
