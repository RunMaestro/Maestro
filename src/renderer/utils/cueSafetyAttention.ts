/**
 * The Cue runs that wait for the user, one entry per question.
 *
 * Every run of a job that lacks full access asks the same thing, so those runs
 * share an entry and one answer covers them all. Any other parked run stands on
 * its own, because its approval is for that delivery only.
 */

import type { CuePendingEscalationSummary } from '../../shared/cue/policy-contracts';
import { cuePolicyPinsAccessOnly } from '../../shared/cue/policy-registry';

export interface CueEscalationGroup {
	key: string;
	/** Newest first. Never empty. */
	escalations: CuePendingEscalationSummary[];
	/** One approval covers every run in the group, now and later. */
	coversJob: boolean;
}

/** Pending escalations, most severe first, then newest first. */
export function pendingCueEscalations(
	escalations: readonly CuePendingEscalationSummary[]
): CuePendingEscalationSummary[] {
	return escalations
		.filter((e) => e.status === 'pending')
		.sort((a, b) => (b.tier !== a.tier ? b.tier - a.tier : b.createdAt - a.createdAt));
}

export function groupPendingCueEscalations(
	escalations: readonly CuePendingEscalationSummary[]
): CueEscalationGroup[] {
	const groups = new Map<string, CueEscalationGroup>();
	for (const escalation of pendingCueEscalations(escalations)) {
		const coversJob = cuePolicyPinsAccessOnly(escalation.policyId);
		const key = coversJob
			? JSON.stringify([escalation.policyId, escalation.sessionId, escalation.subscriptionName])
			: escalation.escalationId;
		const group = groups.get(key);
		if (group) group.escalations.push(escalation);
		else groups.set(key, { key, escalations: [escalation], coversJob });
	}
	return [...groups.values()];
}
