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
 *
 * The budget is the entry cap itself, so "Load more" raises `.maestro` along
 * with the rest of the tree.
 */

/**
 * How many files the `.maestro` subtree may load under an entry cap: the cap
 * itself, and unlimited when there is no cap (`Load all`, or a non-positive cap).
 */
export function maestroDirEntryBudget(maxEntries: number): number {
	if (!(maxEntries > 0) || !Number.isFinite(maxEntries)) return Number.POSITIVE_INFINITY;
	return maxEntries;
}
