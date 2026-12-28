// Settling the desktop's AI tab inventory against what a browser client holds.

import type { Session } from '../../types';
import type { AITabData } from '../../../main/web-server/types';
import { resolveActiveTabRef } from '../panelLayout';

export interface TabInventoryContext {
	/** The last frame this client received for the same agent, if any. */
	lastFrame?: readonly AITabData[];
	/** Whether this client has the agent on screen. */
	isActiveAgent: boolean;
	/** Tabs with an unread mark made here that the desktop may not show yet. */
	heldUnreadTabIds?: ReadonlySet<string>;
}

/**
 * Settle a `tabs_changed` frame against what this client's user has done, and
 * return the frame's tabs with `name`, `starred` and `hasUnread` resolved.
 *
 * A frame carries EVERY tab of the agent, and one is sent when any of them
 * changes. So a field in it is news only when it differs from the last frame.
 * Applying the rest puts back a dot this client cleared, and reverts a name or
 * star that is still on its way to the desktop.
 *
 * - `name`, `starred`: the desktop's value when the desktop changed it, or when
 *   there is no last frame to compare with. Otherwise this client's.
 * - `hasUnread`: the desktop can always clear a dot. It raises one only when it
 *   has just raised its own, and never on the tab this client has in front. A
 *   tab in `heldUnreadTabIds` keeps this client's value.
 *
 * Snoozes are NOT settled here. A snooze made in the browser does not reach the
 * desktop, so its tab must come back: hiding it would only look like a snooze.
 */
export function reconcileTabInventory(
	session: Session,
	frame: readonly AITabData[],
	{ lastFrame, isActiveAgent, heldUnreadTabIds }: TabInventoryContext
): AITabData[] {
	const existingById = new Map(session.aiTabs.map((tab) => [tab.id, tab]));
	const lastById = new Map(lastFrame?.map((tab) => [tab.id, tab]));
	const frontRef = isActiveAgent ? resolveActiveTabRef(session) : null;

	return frame.map((tab) => {
		const existing = existingById.get(tab.id);
		if (!existing) return tab;
		const last = lastById.get(tab.id);
		const isInFront = frontRef?.type === 'ai' && frontRef.id === tab.id;
		const justRaised = last !== undefined && !last.hasUnread && !isInFront;
		return {
			...tab,
			name: last && last.name === tab.name ? existing.name : tab.name,
			starred: last && last.starred === tab.starred ? existing.starred : tab.starred,
			hasUnread: heldUnreadTabIds?.has(tab.id)
				? existing.hasUnread
				: Boolean(tab.hasUnread && (justRaised || existing.hasUnread)),
		};
	});
}
