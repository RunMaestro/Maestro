/**
 * Entry budget for the always-visible `.maestro` subtree of a file tree.
 *
 * Every file tree loader (the main-process local walk and the renderer's two
 * SSH loaders) reads `.maestro` first and counts its files against a budget of
 * its own, so Cue and Auto Run content is never crowded out by the rest of the
 * project and never crowds it out in turn. That budget used to be unlimited,
 * on the assumption that `.maestro` holds a `cue.yaml` and some playbooks.
 * Agents also park scratch checkouts there: one project's `.maestro` reached
 * 1.5 million entries, every three-minute Files panel refresh walked all of it
 * and sent it to the renderer as one tree, and the renderer died at its V8
 * heap limit.
 */

/** Fewest files `.maestro` may load, however low the entry cap is set. */
export const MAESTRO_DIR_MIN_ENTRY_BUDGET = 10_000;

/**
 * How many files the `.maestro` subtree may load under an entry cap: at least
 * {@link MAESTRO_DIR_MIN_ENTRY_BUDGET}, more when the user raised the cap, and
 * unlimited when there is no cap at all (`Load all`, or a non-positive cap).
 */
export function maestroDirEntryBudget(maxEntries: number): number {
	if (!(maxEntries > 0) || !Number.isFinite(maxEntries)) return Number.POSITIVE_INFINITY;
	return Math.max(maxEntries, MAESTRO_DIR_MIN_ENTRY_BUDGET);
}
