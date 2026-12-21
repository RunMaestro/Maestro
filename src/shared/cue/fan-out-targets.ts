/**
 * Which agents a fan-out subscription runs on, by the rule the dispatcher
 * applies (`cue-dispatch-service.ts`): for each `fan_out[i]`, the agent whose
 * id is `fan_out_ids[i]` when that id still exists, else the agent whose name
 * or id is `fan_out[i]`. The id survives a rename; the name covers YAML
 * written before `fan_out_ids` existed and an id that no longer resolves.
 *
 * Every reader that asks "does this fan-out run on agent X" goes through here,
 * so the Dashboard, the Pipeline List badges and the dispatcher cannot
 * disagree about where a run lands.
 */

import type { CueSubscription } from './contracts';

export interface CueFanOutTarget<T> {
	index: number;
	/** The `fan_out[i]` entry as written. */
	name: string;
	/** The agent it resolves to, or undefined when none matches. */
	agent: T | undefined;
}

export function resolveFanOutTargets<T extends { id: string; name: string }>(
	sub: Pick<CueSubscription, 'fan_out' | 'fan_out_ids'>,
	agents: readonly T[]
): CueFanOutTarget<T>[] {
	return (sub.fan_out ?? []).map((name, index) => {
		const id = sub.fan_out_ids?.[index];
		const agent =
			(id ? agents.find((a) => a.id === id) : undefined) ??
			agents.find((a) => a.name === name || a.id === name);
		return { index, name, agent };
	});
}

/** Ids of the agents a fan-out runs on, deduplicated, in `fan_out` order. */
export function fanOutTargetIds<T extends { id: string; name: string }>(
	sub: Pick<CueSubscription, 'fan_out' | 'fan_out_ids'>,
	agents: readonly T[]
): string[] {
	const ids: string[] = [];
	for (const { agent } of resolveFanOutTargets(sub, agents)) {
		if (agent && !ids.includes(agent.id)) ids.push(agent.id);
	}
	return ids;
}
