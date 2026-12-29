/**
 * The one Next / Previous Unread Tab action, reachable from outside App.
 *
 * The walk lives in App's hook tree (it clears the current agent's unreads,
 * stops on an unfinished inline wizard, and activates through App's own
 * `setActiveSessionId`). The keyboard shortcut and the command palette call it
 * there; the voice Operator ("next unread") and the phone composer sheet reach
 * it through here, so all of them walk the Left Bar the same way. Same arrangement as `batchResumer.ts`:
 * one registry, registered once by App.
 */

import type { UnreadNavDirection } from '../utils/tabHelpers';

/** Where the walk landed. `jumped: false` means there was nothing to go to. */
export interface UnreadJump {
	jumped: boolean;
	agentSessionId?: string;
	tabId?: string;
}

export type GoToUnreadHandler = (direction: UnreadNavDirection) => UnreadJump;

let handler: GoToUnreadHandler | null = null;

/** Wire the walk. Called by App with its `goToUnreadTab`, and with `null` on teardown. */
export function registerGoToUnread(fn: GoToUnreadHandler | null): void {
	handler = fn;
}

/**
 * Walk to the next or previous unread tab. Reports `jumped: false` when nothing
 * is registered (tests, a window without App) rather than pretending it moved.
 */
export function goToUnread(direction: UnreadNavDirection): UnreadJump {
	return handler ? handler(direction) : { jumped: false };
}
