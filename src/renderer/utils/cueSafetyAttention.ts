/**
 * What the Cue Safety surfaces ask the user to look at, and what they have
 * already waved off.
 *
 * Three surfaces read this one model so they never disagree: the runtime alert
 * banner (hidden once every open item is acknowledged), the badge on the Safety
 * tab (counts every open item, acknowledged or not, so a dismissed banner still
 * leaves a way back), and the Safety tab's "Needs a decision" list.
 *
 * An acknowledgement is per-window view state: it hides a warning, it never
 * resolves the item. A parked run stays parked until it is allowed, stopped, or
 * expires.
 */

import type { CuePendingEscalationSummary } from '../../shared/cue/policy-contracts';

/** localStorage key holding the acknowledged attention keys (a JSON string array). */
export const CUE_SAFETY_ACKNOWLEDGED_STORAGE_KEY = 'cue.safety.acknowledged';

/** Attention key of the "SusFactor is fail-open" posture warning. */
export const CUE_FAIL_OPEN_ATTENTION_KEY = 'susfactor-fail-open';

/** Attention key of one parked escalation. */
export function escalationAttentionKey(escalationId: string): string {
	return `escalation:${escalationId}`;
}

export interface CueAttentionInput {
	escalations: readonly CuePendingEscalationSummary[];
	susFactorFailOpen: boolean;
}

/** Pending escalations, most severe first, then newest first. */
export function pendingCueEscalations(
	escalations: readonly CuePendingEscalationSummary[]
): CuePendingEscalationSummary[] {
	return escalations
		.filter((e) => e.status === 'pending')
		.sort((a, b) => (b.tier !== a.tier ? b.tier - a.tier : b.createdAt - a.createdAt));
}

/** Every key the banner would currently warn about. */
export function cueBannerAttentionKeys({
	escalations,
	susFactorFailOpen,
}: CueAttentionInput): string[] {
	const keys = pendingCueEscalations(escalations).map((e) =>
		escalationAttentionKey(e.escalationId)
	);
	if (susFactorFailOpen) keys.push(CUE_FAIL_OPEN_ATTENTION_KEY);
	return keys;
}

/**
 * True while at least one current item has not been acknowledged. One new
 * escalation therefore brings a dismissed banner back.
 */
export function hasUnacknowledgedAttention(
	currentKeys: readonly string[],
	acknowledged: ReadonlySet<string>
): boolean {
	return currentKeys.some((key) => !acknowledged.has(key));
}

/**
 * Drop acknowledgements whose item is gone. This is what makes a warning come
 * back the NEXT time its cause appears (fail-open switched off and on again).
 * Only call it once the policy state has loaded: an empty list during a load
 * would otherwise forget everything.
 */
export function pruneAcknowledgedKeys(
	acknowledged: readonly string[],
	currentKeys: readonly string[]
): string[] {
	const current = new Set(currentKeys);
	return acknowledged.filter((key) => current.has(key));
}

/** Parse the stored value. Anything that is not a string array reads as empty. */
export function parseAcknowledgedKeys(raw: string | null): string[] {
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === 'string');
	} catch {
		return [];
	}
}

export interface CueSafetyAttentionCount {
	/** Open items the Safety tab lists under "Needs a decision". */
	count: number;
	/** True when one of them is a Tier 3 (critical) escalation. */
	critical: boolean;
	/** SusFactor is fail-open and the user has not accepted that risk yet. */
	failOpen: boolean;
}

/**
 * How many open items the Safety tab badge reports. Acknowledging the fail-open
 * warning is accepting that posture, so it stops counting; a parked escalation
 * and a quarantined text count until they are resolved.
 */
export function countCueSafetyAttention(input: {
	escalations: readonly CuePendingEscalationSummary[];
	/** Quarantined texts, however many automations each one was held back from. */
	quarantinedItems: number;
	susFactorFailOpen: boolean;
	failOpenAcknowledged: boolean;
}): CueSafetyAttentionCount {
	const pending = pendingCueEscalations(input.escalations);
	const failOpen = input.susFactorFailOpen && !input.failOpenAcknowledged;
	return {
		count: pending.length + input.quarantinedItems + (failOpen ? 1 : 0),
		critical: pending.some((e) => e.tier === 3),
		failOpen,
	};
}
