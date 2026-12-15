/**
 * Whether the Starred or Bookmarks collapse flag hides that section's rows.
 *
 * Classic draws starred tabs and bookmarked agents in two collapsible
 * sections. Studio draws them in one Pinned group with no collapse control,
 * while both flags stay saved for Classic. Every reader that decides whether
 * those rows are on screen (jump numbers, Cmd+[ / Cmd+], the arrow keys, the
 * jump-to-agent reveal) asks here, so a flag left on in Classic never makes
 * the keyboard skip rows Studio draws.
 */
export function isPinnedSectionCollapsed(collapsed: boolean, studio: boolean): boolean {
	return collapsed && !studio;
}
