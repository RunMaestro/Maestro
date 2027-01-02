/**
 * Reads which check screens outside text for Cue right now. One reader behind
 * the `cue:getScreenStatus` IPC channel and the `cue_screen_status` WS action,
 * so the Safety tab and `maestro-cli cue quarantine status` cannot disagree.
 *
 * Desktop only: it asks the Local Models service, which the standalone engine
 * does not load. Sends no text anywhere.
 */

import type { CueInjectionScreenStatus, CueScreenStatus } from '../../shared/cue/screen-status';
import { resolveTaskReadiness } from '../local-models/task-readiness';
import type { CueEngine } from './cue-engine';
import { ensureDesktopCuePolicyService } from './policy/cue-policy-runtime';

const TASK_ID = 'injection-screen';

/**
 * The task's own readiness, except that Off still screens with any installed
 * classifier (see `scoreCueInjectionText`, whose rule this mirrors).
 */
async function readInjectionStatus(): Promise<CueInjectionScreenStatus> {
	const assigned = await resolveTaskReadiness(TASK_ID);
	if (assigned.state !== 'off') {
		return assigned.state === 'ready'
			? { state: 'ready', detail: assigned.detail }
			: {
					state: 'unavailable',
					detail: assigned.detail,
					...(assigned.suggestedAction ? { suggestedAction: assigned.suggestedAction } : {}),
				};
	}
	const installed = await resolveTaskReadiness(TASK_ID, {
		assignments: { [TASK_ID]: { type: 'local-ensemble' } },
	});
	if (installed.state === 'ready') return { state: 'ready', detail: installed.detail };
	return {
		state: 'off',
		detail: 'No prompt-injection classifier is installed, so outside events run unscreened.',
		...(installed.suggestedAction ? { suggestedAction: installed.suggestedAction } : {}),
	};
}

export async function readCueScreenStatus(
	engine: Pick<CueEngine, 'countSusFactorAgents'> | null
): Promise<CueScreenStatus> {
	const [injection, policy] = await Promise.all([
		readInjectionStatus(),
		ensureDesktopCuePolicyService(),
	]);
	const { failMode, required } = policy.resolveSusFactorFailMode();
	return {
		injection,
		susFactor: { enabledAgents: engine?.countSusFactorAgents() ?? 0, required, failMode },
	};
}
