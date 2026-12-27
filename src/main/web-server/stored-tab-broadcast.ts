/**
 * The desktop's `tabs_changed` frame while Live Mode is off (#2462). With Live Mode on, the
 * renderer sends the frame (`useRemoteIntegration`): it alone knows a live tab's state and an
 * explicit desktop selection. With Live Mode off the renderer stays silent, but a paired device
 * and `maestro-cli` still hold sockets on this server, so main sends the inventory when a write of
 * the stored agents changes it, as it does for `session_added` and `session_state_change`.
 */

import { canonicalJson } from '../../shared/canonicalJson';

/** The fields of a stored agent the comparison reads. */
export interface StoredTabAgent {
	id: string;
	activeTabId?: string;
	aiTabs?: ReadonlyArray<{
		id: string;
		name?: string | null;
		starred?: boolean;
		hasUnread?: boolean;
		hidden?: boolean;
	}>;
}

/** The part of the web server the broadcast uses. */
export interface StoredTabBroadcaster {
	/** Listening on the LAN, which is what Live Mode is: the renderer broadcasts tabs then. */
	isLanAccessible(): boolean;
	hasNonBridgeClients(): boolean;
	/** Send these agents' tabs, as `get_sessions` reports them. */
	broadcastStoredTabs(sessionIds: ReadonlySet<string>): void;
}

/** What a tab list draws. Drafts, usage and turn state change far more often and are left out. */
function tabInventoryKey(agent: StoredTabAgent): string {
	return canonicalJson([
		agent.activeTabId ?? '',
		(agent.aiTabs ?? []).map((tab) => [
			// `canonicalJson` throws on undefined, and a bridge client can store a tab with no id.
			tab.id ?? '',
			tab.name ?? '',
			tab.starred === true,
			tab.hasUnread === true,
			tab.hidden === true,
		]),
	]);
}

/** Send `tabs_changed` for each agent whose tabs differ between two writes of the stored agents. */
export function broadcastStoredTabChanges(
	server: StoredTabBroadcaster | null | undefined,
	previous: readonly StoredTabAgent[],
	next: readonly StoredTabAgent[]
): void {
	if (!server || server.isLanAccessible() || !server.hasNonBridgeClients()) return;
	const before = new Map(previous.map((agent) => [agent.id, agent]));
	const changed = new Set<string>();
	for (const agent of next) {
		const prev = before.get(agent.id);
		if (prev === agent) continue;
		if (!prev || tabInventoryKey(prev) !== tabInventoryKey(agent)) changed.add(agent.id);
	}
	if (changed.size > 0) server.broadcastStoredTabs(changed);
}
