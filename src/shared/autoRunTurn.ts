/**
 * The model and effort an Auto Run's current turn was sent with, as the pills in
 * the Playbook view name them.
 *
 * A run does not keep one setting: a `MAESTRO:MODEL` marker, the Auto model or an
 * edit to the agent can change it at any task. So the runners record what each
 * turn was really dispatched with (`BatchRunState.currentTurn`), and every client
 * that mirrors the run reads that record. Nothing resolves the document again to
 * guess it.
 */

import { AUTO_MODEL_LABEL, isAutoModel } from './autoModel';
import type { LocalModelEndpoint } from './local-models/endpoints';
import { runOnPillLabel, runOnSourceOf } from './local-models/run-on';

export interface AutoRunTurn {
	/** The model asked for. Absent: the provider's own default. */
	model?: string;
	/** The effort asked for. Absent: the provider's own default. */
	effort?: string;
	/** The model and source label, when the turn runs on a model source. */
	runOn?: string;
}

/** What a turn was dispatched with, as an {@link AutoRunTurn}. `runOn` is the stored target. */
export function describeAutoRunTurn(
	turn: { model?: string; effort?: string; runOn?: unknown },
	endpoints: readonly Pick<LocalModelEndpoint, 'id' | 'name'>[]
): AutoRunTurn {
	const source = runOnSourceOf(turn.runOn);
	const model = isAutoModel(turn.model) ? AUTO_MODEL_LABEL : turn.model;
	return {
		...(model ? { model } : {}),
		...(turn.effort ? { effort: turn.effort } : {}),
		...(source ? { runOn: runOnPillLabel(source, endpoints) } : {}),
	};
}
