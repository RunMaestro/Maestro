/**
 * Records what each Auto Run turn is dispatched with on the run's state, for the
 * model and effort pills of the Playbook view. Both runners (documents and
 * goals) wrap their spawn with {@link recordingAutoRunTurns}.
 */

import type { BatchRunState } from '../types';
import type {
	AutoRunSpawnAgentFn,
	AutoRunTurnOverrides,
} from '../hooks/batch/useDocumentProcessor';
import { describeAutoRunTurn, type AutoRunTurn } from '../../shared/autoRunTurn';
import { turnRunOnTarget } from '../../shared/autorunTurnSettings';
import { useBatchStore } from '../stores/batchStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { readEffortFromConfig } from '../utils/agentEffort';
import { logger } from '../utils/logger';

type UpdateBatchState = (
	sessionId: string,
	updater: (prev: Record<string, BatchRunState>) => Record<string, BatchRunState>
) => void;

/**
 * The turn's settings on the ladder the spawn uses: the turn's own, then the
 * agent's, then the provider's configured default.
 */
async function readAutoRunTurn(
	sessionId: string,
	overrides: AutoRunTurnOverrides | undefined
): Promise<AutoRunTurn> {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const model = overrides?.modelOverride || session?.customModel;
	const effort = overrides?.effortOverride || session?.customEffort;
	const config =
		session && (!model || !effort)
			? await window.maestro.agents.getConfig(session.toolType)
			: undefined;
	return describeAutoRunTurn(
		{
			model: model || config?.model,
			effort: effort || readEffortFromConfig(config),
			runOn: turnRunOnTarget({ runOn: overrides?.runOnOverride }, session?.runOn),
		},
		useSettingsStore.getState().localModelEndpoints ?? []
	);
}

/**
 * `spawn`, recording each turn's settings on the run as it starts. The spawn
 * never waits for the record, and a record that fails leaves the run alone.
 */
export function recordingAutoRunTurns(
	spawn: AutoRunSpawnAgentFn,
	updateBatchState: UpdateBatchState
): AutoRunSpawnAgentFn {
	let latest = 0;
	return (sessionId, prompt, cwdOverride, turnSettings) => {
		const turn = ++latest;
		readAutoRunTurn(sessionId, turnSettings)
			.then((currentTurn) => {
				// The next turn started, or the run ended, while this one was read.
				if (turn !== latest) return;
				if (!useBatchStore.getState().batchRunStates[sessionId]?.isRunning) return;
				// Debounced: an immediate update drops the last task's progress still waiting there.
				updateBatchState(sessionId, (prev) => ({
					...prev,
					[sessionId]: { ...prev[sessionId], currentTurn },
				}));
			})
			.catch((error) =>
				logger.warn('[AutoRun] Could not record the turn settings', undefined, error)
			);
		return spawn(sessionId, prompt, cwdOverride, turnSettings);
	};
}
