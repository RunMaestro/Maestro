/**
 * The settings keys that hold leaderboard time this install still owes the server
 * (`src/renderer/services/leaderboard.ts` owns the reads and writes).
 *
 * They are a debt, not a preference: settings copied to a second profile must leave them behind, or
 * both profiles submit the same time.
 */

/** The queue of deltas that failed to submit. */
export const LEADERBOARD_OUTBOX_KEY = 'leaderboardDeltaOutbox';
/** Locally-credited Auto Run time not yet submitted. */
export const LEADERBOARD_UNCOMMITTED_KEY = 'leaderboardUncommittedAutoRunMs';
