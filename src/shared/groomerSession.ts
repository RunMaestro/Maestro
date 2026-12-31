/**
 * The process ids of one-shot background turns (`groomContext()` in
 * `src/main/utils/context-groomer.ts`): a synopsis, a compaction, a routing
 * question.
 *
 * Such a turn has no tab, and whoever asked for it gets its answer from
 * `groomContext()` directly. Its stream may hold what the asker was allowed to
 * read and nobody else was: a Director's Notes synopsis reads Computer History
 * digests. So its process events never go to a browser or another machine.
 */
export const GROOMER_SESSION_PREFIX = 'groomer-';

export function isGroomerSessionId(value: unknown): boolean {
	return typeof value === 'string' && value.startsWith(GROOMER_SESSION_PREFIX);
}
