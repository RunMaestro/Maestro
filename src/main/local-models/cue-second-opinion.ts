/**
 * Asks System One about a text the local prompt-injection classifiers flagged,
 * before Cue stops the run. Handed to the Cue engine as
 * `CueEngineDeps.secondOpinion`, as the scorer is (`cue-injection-screen.ts`).
 *
 * The local screen promises that text stays on the user's own machines, so this
 * is a switch of its own (`cueInjectionSecondOpinion`, off by default), and with
 * it on, an engine that is not on this computer is sent only text from a GitHub
 * repository GitHub confirms is public. Webhook and workspace text never goes.
 *
 * It returns what the engine said or why there is no answer. What that does to
 * the run is `screenCueInjectionTargets()`, so no failure here can clear a hit.
 */

import {
	cueSecondOpinionRequest,
	readCueSecondOpinion,
	DEFAULT_CUE_INJECTION_SECOND_OPINION,
	type CueSecondOpinion,
} from '../../shared/cue/injection-second-opinion';
import type { CueEvent } from '../../shared/cue/contracts';
import { isCueGitHubEventType } from '../../shared/cue/outside-text';
import { modelsSettingsLocation } from '../../shared/local-models/settings-location';
import { isSystemOneEngineCalibrated } from '../../shared/local-models/system-one';
import { isInPublicGitHubRepo } from '../cue/cue-gh-repo';
import { getSettingsStore } from '../stores/getters';
import { injectionSourceFromSystemOne } from './injection-screen';
import { chargeSystemOneBudget, systemOneBudgetRefusal } from './system-one/agent-service';
import { askSystemOneBesideTask } from './task-router';

/**
 * Far longer than a gate's budget (1.5 s): a whole pull request body takes Jev
 * seconds, nobody is waiting, and no answer means a stopped run.
 */
const TIMEOUT_MS = 20_000;

export interface CueSecondOpinionRequest {
	/** The text as the classifiers read it. */
	text: string;
	event: Pick<CueEvent, 'type' | 'payload'>;
	/** A hit on this text stops the run unless it is cleared. False for a review bot's comments. */
	stopsRun: boolean;
	/** The agent that owns the subscription. */
	agentId?: string;
}

export async function askCueSecondOpinion({
	text,
	event,
	stopsRun,
	agentId,
}: CueSecondOpinionRequest): Promise<CueSecondOpinion> {
	const enabled = getSettingsStore().get(
		'cueInjectionSecondOpinion',
		DEFAULT_CUE_INJECTION_SECOND_OPINION
	);
	if (enabled !== true) return { verdict: 'off' };

	const result = await askSystemOneBesideTask('injection-screen', cueSecondOpinionRequest(text), {
		timeoutMs: TIMEOUT_MS,
		// What no answer does here, so the decision ledger records what happened.
		failPolicy: stopsRun ? 'closed' : 'open',
		...(agentId ? { agentId } : {}),
		allowEngine: async (engine, engineLabel) => {
			if (!isSystemOneEngineCalibrated(engine.id)) {
				return `${engineLabel} cannot clear a hit. Choose Jev or OpenJev in ${modelsSettingsLocation('system-one')}.`;
			}
			if (injectionSourceFromSystemOne(engine, engineLabel).locality === 'cloud') {
				const isPublic =
					isCueGitHubEventType(event.type) && (await isInPublicGitHubRepo(event.payload));
				if (!isPublic) {
					return `Only text of a public GitHub repository is sent to ${engineLabel}.`;
				}
			}
			return systemOneBudgetRefusal(agentId);
		},
	});

	switch (result.status) {
		case 'ok':
			chargeSystemOneBudget(result.costUsd, agentId);
			return readCueSecondOpinion(result, result.engineLabel);
		case 'cancelled':
			return { verdict: 'none', reason: `${result.engineLabel} was stopped before it answered.` };
		default:
			return {
				verdict: 'none',
				reason:
					result.code === 'off'
						? `System One is off. Choose an engine in ${modelsSettingsLocation('system-one')}.`
						: result.reason,
			};
	}
}
