/**
 * Which usage figures an ACP agent gave, for every surface that shows them.
 *
 * ACP makes token counts, cost and context use optional, so an agent can send any of
 * them or none. The stored `UsageStats` holds a number in each field either way, and a 0
 * there reads as "free" or "empty". A surface asks here first, and shows
 * {@link NOT_REPORTED} (or hides the control) for a figure the agent did not give.
 *
 * Every other provider answers yes to all three: its displays keep their own rules.
 */

import type { UsageStats } from '../types';
import { usageCostUsd } from '../maestro-lib/streaming/usage-totals';
import { hasUsage } from '../usageStats';
import {
	capabilityProviderId,
	negotiatedCapabilitiesOf,
	type CapabilitySubject,
} from './capabilities';

export const NOT_REPORTED = 'Not reported';

export interface ReportedUsage {
	tokens: boolean;
	cost: boolean;
	/** The size of the context window. Without it there is no percentage to show. */
	context: boolean;
}

export function reportedUsage(
	agent: CapabilitySubject | null | undefined,
	usage: UsageStats | null | undefined
): ReportedUsage {
	if (capabilityProviderId(agent) !== 'acp') return { tokens: true, cost: true, context: true };
	return {
		tokens: hasUsage(usage),
		cost:
			(usage?.totalCostUsd ?? 0) > 0 ||
			(usage?.accounting !== undefined && usageCostUsd(usage.accounting.cost) !== undefined) ||
			// The agent is known to report its cost, so a zero is its own figure.
			(!!agent && negotiatedCapabilitiesOf(agent)?.supportsCostTracking === true),
		context: (usage?.contextWindow ?? 0) > 0,
	};
}

/** `value` when the agent gave the figure, else {@link NOT_REPORTED}. */
export function orNotReported(reported: boolean, value: string): string {
	return reported ? value : NOT_REPORTED;
}
