/**
 * Goal-run verify command IPC: run one check, or stop one.
 *
 * The renderer names each check, so a Stop can reach it while the run call is
 * still pending. The work is `src/main/utils/goal-verify-runner.ts`, which the
 * CLI's headless goal runs call directly.
 */

import { ipcMain } from 'electron';
import type Store from 'electron-store';
import type { GoalVerifyResult, GoalVerifyRunRequest } from '../../../shared/goalDriven/types';
import type { AgentConfigLookup } from '../../agents/agent-config-lookup';
import type { MaestroSettings } from '../../stores/types';
import { cancelGoalVerify, runGoalVerify } from '../../utils/goal-verify-runner';
import { hostedTurnRunner } from '../../utils/hosted-launch-guard';
import { createSshRemoteStoreAdapter } from '../../utils/ssh-remote-resolver';

export interface GoalVerifyHandlerDependencies {
	settingsStore: Store<MaestroSettings>;
	getCustomEnvVarsForAgent: AgentConfigLookup['getCustomEnvVarsForAgent'];
}

export function registerGoalVerifyHandlers({
	settingsStore,
	getCustomEnvVarsForAgent,
}: GoalVerifyHandlerDependencies): void {
	// Not wrapped in createHandler: a failed check is a result, and an unexpected
	// throw should reach Sentry rather than read as one.
	ipcMain.handle(
		'autorun:runVerifyCommand',
		async (_event, request: GoalVerifyRunRequest): Promise<GoalVerifyResult | null> =>
			runGoalVerify({
				...request,
				providerEnvVars: getCustomEnvVarsForAgent(request.toolType),
				globalShellEnvVars: settingsStore.get('shellEnvVars', {}) as Record<string, string>,
				sshStore: createSshRemoteStoreAdapter(settingsStore),
				runOnHost: request.ownerAgentId ? hostedTurnRunner(request.ownerAgentId) : undefined,
			})
	);

	ipcMain.handle('autorun:cancelVerifyCommand', (_event, id: string): boolean =>
		cancelGoalVerify(id)
	);
}
