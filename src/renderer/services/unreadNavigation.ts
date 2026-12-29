/**
 * unreadNavigation - ask the app to jump to the next unread or draft tab.
 *
 * `App.tsx` owns the walk (`goToUnreadTab`): it needs the inline wizard context,
 * and the shortcut and the command palette already run it. This event lets a
 * surface deep in the tree, such as the phone composer sheet, fire the same walk
 * without a callback threaded through every component above it.
 */

export const NEXT_UNREAD_TAB_EVENT = 'maestro:next-unread-tab';

/** Jump to the next unread / draft tab, or flash that there is none. */
export function requestNextUnreadTab(): void {
	window.dispatchEvent(new CustomEvent(NEXT_UNREAD_TAB_EVENT));
}
