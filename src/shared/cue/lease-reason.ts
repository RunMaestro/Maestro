/**
 * Shared builders and predicates for the reasons a switched-on Cue engine is
 * idle: a lease held by another process, or a database that would not open.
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

/*
 * Start failures. The engine reports these through the same "why is Cue idle"
 * reason as a lease conflict, but unlike a peer holding the lease they do not
 * clear on their own, so the UI must not promise an automatic takeover.
 */

const START_FAILURE_PREFIX = 'Cue is not running';

/** The SQLite user functions newer builds register on cue.db, e.g. `maestro_cue_receipt_reader`. */
const NEWER_BUILD_UDF_PATTERN = /no such function: maestro_cue_\w+/i;

/**
 * Whether opening cue.db failed because a newer Maestro build (a Release
 * Candidate) upgraded it past what this build can read. Newer builds fence the
 * database with views over a SQLite function only they register, so an older
 * build fails on purpose instead of misreading the newer data.
 */
export function isCueDbFromNewerBuildError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return NEWER_BUILD_UDF_PATTERN.test(message);
}

/**
 * The idle reason for a Cue engine whose database could not be opened. Like
 * every idle reason it has no closing period: callers append their own.
 */
export function formatCueStartFailureReason(error: unknown): string {
	if (isCueDbFromNewerBuildError(error)) {
		return (
			`${START_FAILURE_PREFIX}: its database (cue.db) was upgraded by a newer Maestro build, ` +
			'such as a Release Candidate, and this version cannot read it. Install that newer build ' +
			'again to bring Cue back, or quit Maestro and move cue.db out of the Maestro data folder ' +
			'to start Cue fresh without its past activity'
		);
	}
	const detail = error instanceof Error ? error.message : String(error);
	return `${START_FAILURE_PREFIX}: its database (cue.db) could not be opened (${detail})`;
}

/** Whether `reason` is a start failure rather than a lease held by another process. */
export function isCueStartFailureReason(reason: string): boolean {
	return reason.startsWith(START_FAILURE_PREFIX);
}
