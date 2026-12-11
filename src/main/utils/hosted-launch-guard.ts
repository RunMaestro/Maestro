/**
 * The main-process check every provider launch for an existing agent record passes through when
 * it does not go through `process:spawn` (group chat, a consult, a Cue run, a groomed one-shot).
 *
 * It is keyed on the AGENT id, not on a process id prefix, so a launch under any id is seen. A
 * hosted agent's launch of a feature that `HOSTED_STATELESS_HELPERS` and `HOSTED_SSH_RUNS` do not
 * allow is reported
 * through Sentry with the feature name: a future path cannot start a real turn of a hosted agent
 * from this machine unnoticed. A station pointer has no provider on this machine and is refused.
 *
 * The records come from the desktop's stores, installed once by the process handlers. A process
 * with no stores installed (the headless Cue engine, a test) reads every agent as not hosted.
 */

import {
	hostedLaunchVerdict,
	type HostedLaunchFeature,
} from '../../shared/maestro-lib/agents/hosted-launch';
import { liftedSendRefusal } from '../../shared/maestro-lib/agents/lift-pointer';
import { captureMessage } from './sentry';
import { logger } from './logger';

const LOG_CONTEXT = '[HostedLaunchGuard]';

interface HostedLaunchRecord {
	id: string;
	name?: string;
	liftedTo?: unknown;
}

export interface HostedLaunchRecords {
	/** The stored agent records. */
	sessions(): readonly HostedLaunchRecord[];
	/** `HOSTED_AGENTS_SETTING`, read at the launch. */
	hostedEnabled(): boolean;
}

let records: HostedLaunchRecords | null = null;

/** Point the check at the desktop's stores. Called once, where those stores are wired. */
export function installHostedLaunchGuard(source: HostedLaunchRecords | null): void {
	records = source;
}

/**
 * Check one launch of `feature` for agent record `agentId`. Absent `agentId` (a launch that runs
 * for no agent, such as a moderator) is not checked.
 */
export function checkHostedAgentLaunch(
	agentId: string | undefined,
	feature: HostedLaunchFeature
): 'not-hosted' | 'allowed' | 'unlisted' {
	const source = records;
	if (!agentId || !source) return 'not-hosted';
	let agent: ReturnType<HostedLaunchRecords['sessions']>[number] | undefined;
	let verdict: ReturnType<typeof hostedLaunchVerdict>;
	try {
		agent = source.sessions().find((session) => session?.id === agentId);
		verdict = hostedLaunchVerdict(agent, feature, () => source.hostedEnabled());
	} catch (error) {
		// Preserve the diagnostic behavior for legacy launches if a store cannot be read.
		logger.warn('Hosted launch check could not read the agent records', LOG_CONTEXT, {
			agentId,
			feature,
			error,
		});
		return 'not-hosted';
	}
	if (verdict === 'blocked') throw new Error(agent && liftedSendRefusal(agent));
	if (verdict === 'unlisted') {
		logger.warn('A hosted agent launched a provider on this machine', LOG_CONTEXT, {
			agentId,
			feature,
		});
		void captureMessage(`Hosted agent launch on this machine: ${feature}`, 'warning', {
			feature,
			agentId,
		});
	}
	return verdict;
}
