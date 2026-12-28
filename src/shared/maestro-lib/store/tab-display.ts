/**
 * What an AI tab is called on screen.
 *
 * The desktop's tab strip and the TUI's tab switcher share this, so a tab the
 * user never named reads the same in both: its provider session id, shortened
 * to the form each provider's ids take.
 */

/** The two tab fields the label depends on. */
export interface TabLabelFields {
	name?: string | null;
	agentSessionId?: string | null;
}

/**
 * Format a session/tab ID into a short display label.
 */
export function formatSessionId(id: string): string {
	// OpenCode format: ses_XXXX... or SES_XXXX...
	if (id.toLowerCase().startsWith('ses_')) {
		return `SES_${id.slice(4, 8).toUpperCase()}`;
	}
	// Codex format: thread_XXXX...
	if (id.toLowerCase().startsWith('thread_')) {
		return `THR_${id.slice(7, 11).toUpperCase()}`;
	}
	// UUID format: has dashes, return first octet
	if (id.includes('-')) {
		return id.split('-')[0].toUpperCase();
	}
	// Generic fallback: first 8 chars uppercase
	return id.slice(0, 8).toUpperCase();
}

/**
 * The display name for a tab. Strictly per-tab: the title only reflects THIS
 * tab's own state, never another tab's id from the agent level.
 *
 * Resolution order:
 *   1. `tab.name` if set (auto-rename or manual rename)
 *   2. `tab.agentSessionId` formatted (e.g. `SES_4BCD`, `THR_ABC1`, first UUID octet)
 *   3. "New Session"
 */
export function getTabDisplayName(tab: TabLabelFields): string {
	if (tab.name) return tab.name;
	if (tab.agentSessionId) return formatSessionId(tab.agentSessionId);
	return 'New Session';
}

/**
 * Whether a name is really just the id label {@link getTabDisplayName} falls back
 * to when a tab has no name at all (`8535E0E3`, `SES_4BCD`, `THR_ABC1`).
 *
 * Surfaces that RECORD a tab's display name - the history entry's `sessionName`,
 * the session-origins store - capture whatever was on screen, so an unnamed tab
 * records its own fallback. Anything that later restores a name from one of
 * those records has to ask this first: writing the label back as `tab.name`
 * turns a placeholder into a CUSTOM name, and a tab with a custom name is never
 * auto-named again. It renders identically, so the tab looks merely unnamed
 * while quietly having opted out of ever getting a real name.
 *
 * Compares against the formatter rather than matching a hex pattern: only one of
 * the four id shapes it produces is 8 hex characters, so a regex silently lets
 * the OpenCode and Codex labels through.
 */
export function isSessionIdLabel(
	name: string | null | undefined,
	agentSessionId?: string | null
): boolean {
	if (!name || !agentSessionId) return false;
	return name === formatSessionId(agentSessionId);
}

/**
 * The tab name a History entry records for a turn of the tab: the tab's own name (auto or
 * manual), else the short form of `agentSessionId`, else nothing. The same rule on the desktop
 * (a local or SSH turn's exit) and on a Federation host (`createTurnRecorder()` and the synopsis
 * that writes the entry), so the History chip of a hosted turn reads what a local one does.
 */
export function historyEntryTabName(
	tab: Pick<TabLabelFields, 'name'> | undefined,
	agentSessionId?: string | null
): string | undefined {
	if (tab?.name) return tab.name;
	return agentSessionId ? formatSessionId(agentSessionId) : undefined;
}
