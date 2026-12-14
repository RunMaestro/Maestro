/**
 * Shared builders and predicates for Cue engine lease-blocked reasons.
 * Kept in `src/shared/cue/` so main, renderer, and CLI share one definition
 * without drifting on string matching.
 */

const UNREADABLE_LEASE_REASON_PREFIX = 'Could not read the Cue engine lease';

/** Format the blocked reason when an existing lease file cannot be read. */
export function formatUnreadableLeaseReason(detail: string): string {
	return `${UNREADABLE_LEASE_REASON_PREFIX} (${detail}), retrying`;
}

/** Whether `reason` describes an unreadable lease file rather than a live peer. */
export function isUnreadableLeaseReason(reason: string): boolean {
	return reason.startsWith(UNREADABLE_LEASE_REASON_PREFIX);
}
