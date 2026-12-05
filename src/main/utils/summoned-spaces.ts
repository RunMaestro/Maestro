/**
 * Which macOS spaces a floating window (Quick Chat, a floating widget, the
 * Cadenza HUD) appears in.
 *
 * A floating window follows the user across ordinary desktops, but enters a
 * full-screen app's space only when it is summoned there (a hotkey, a widget
 * shown, a cadenza delivered). Once the user moves to another space it leaves
 * full-screen spaces again, so a window left open does not follow them into
 * every full-screen app.
 *
 * Every window shares one `NSWorkspaceActiveSpaceDidChangeNotification`
 * subscription, taken with the first window and dropped with the last.
 *
 * Off macOS there are no full-screen spaces: the window is simply put on every
 * workspace, and nothing is subscribed.
 */

import { systemPreferences, type BrowserWindow } from 'electron';
import { isMacOS } from '../../shared/platformDetection';

const ACTIVE_SPACE_CHANGED = 'NSWorkspaceActiveSpaceDidChangeNotification';

/** Windows that leave full-screen spaces on the next active-space change. */
const followers = new Set<BrowserWindow>();
let subscription: number | null = null;

/**
 * Put the window on every ordinary desktop, and into full-screen spaces only
 * when `fullScreen` is set. Without skipTransformProcessType, Electron 41 turns
 * the whole app into a UIElement process (no Dock icon, no menu bar, no main
 * window) whenever full-screen visibility is switched on.
 */
function joinSpaces(win: BrowserWindow, fullScreen: boolean): void {
	if (win.isDestroyed()) return;
	win.setVisibleOnAllWorkspaces(true, {
		visibleOnFullScreen: fullScreen,
		skipTransformProcessType: true,
	});
}

function onActiveSpaceChanged(): void {
	for (const win of followers) joinSpaces(win, false);
}

function stopFollowing(win: BrowserWindow): void {
	followers.delete(win);
	if (followers.size === 0 && subscription !== null) {
		systemPreferences.unsubscribeWorkspaceNotification(subscription);
		subscription = null;
	}
}

export interface SummonedSpaces {
	/** Let the window into the current space, full screen or not. Call it right before a show. */
	summon(): void;
}

/**
 * Start a floating window on ordinary desktops only, and drop it out of
 * full-screen spaces whenever the active space changes. Call once, right after
 * the window is created; the window's `closed` event ends it.
 */
export function followSpacesWhenSummoned(win: BrowserWindow): SummonedSpaces {
	joinSpaces(win, false);
	if (isMacOS() && !followers.has(win)) {
		followers.add(win);
		if (subscription === null) {
			subscription = systemPreferences.subscribeWorkspaceNotification(
				ACTIVE_SPACE_CHANGED,
				onActiveSpaceChanged
			);
		}
		win.once('closed', () => stopFollowing(win));
	}
	return { summon: () => joinSpaces(win, true) };
}
