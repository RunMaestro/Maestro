/**
 * Harness rules IPC (`harnessRules:*`).
 *
 * Thin pass-throughs to the one HarnessRulesService (src/main/harness-rules/),
 * which `maestro-cli harness-rules` reaches over the WS bridge as well. The
 * setting itself is an ordinary app setting (`harnessRuleUpdates`); the service
 * follows it through the settings store.
 */

import { ipcMain } from 'electron';
import { createHandlerOpts, requireDependency, withIpcErrorLogging } from '../../utils/ipcHandler';
import {
	getHarnessRulesService,
	type HarnessRulesService,
} from '../../harness-rules/harness-rules-service';

const LOG_CONTEXT = '[HarnessRules]';

let serviceFactory: (() => HarnessRulesService | null) | null = null;

/**
 * Register a lazy service factory so IPC calls during the startup deferral
 * window construct HarnessRulesService immediately (without starting its
 * background timer until deferred startup runs).
 */
export function setHarnessRulesServiceFactory(
	factory: (() => HarnessRulesService | null) | null
): void {
	serviceFactory = factory;
}

const resolveService = (): HarnessRulesService | null =>
	getHarnessRulesService() ?? serviceFactory?.() ?? null;

const requireService = () =>
	requireDependency(
		resolveService,
		'Harness rules',
		'Harness rules are not available in this session'
	);

const opts = createHandlerOpts(LOG_CONTEXT);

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
