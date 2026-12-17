/**
 * Which macOS spaces a floating window (Quick Chat, a floating widget, the
 * Cadenza HUD) appears in.
 *
 * A floating window follows the user across ordinary desktops, but enters a
 * full-screen app's space only when it is summoned there (a hotkey, a widget
 * shown, a cadenza delivered). Full-screen visibility is on only for the show
 * itself: macOS places the window in the active space as it orders in, and the
 * window stays there after the flag drops. A window left open therefore never
 * follows the user into a full-screen app they enter later.
 *
 * The flag must not stay on until the next active-space change: entering a
 * full-screen app IS that change, and macOS carries a full-screen-auxiliary
 * window into the new space before the notification arrives, so a late drop
 * cannot pull it back out.
 *
 * Off macOS there are no full-screen spaces: the window is simply put on every
 * workspace.
 */

import type { BrowserWindow } from 'electron';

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

export interface SummonedSpaces {
	/**
	 * Run `show` (a `show()` or `showInactive()` of the window) so the window
	 * appears in the current space, full screen or not, and stays out of every
	 * full-screen space the user enters afterwards.
	 */
	summon(show: () => void): void;
}

/**
 * Start a floating window on ordinary desktops only. Call once, right after the
 * window is created, and show it through `summon` from then on.
 */
export function followSpacesWhenSummoned(win: BrowserWindow): SummonedSpaces {
	joinSpaces(win, false);
	return {
		summon: (show) => {
			joinSpaces(win, true);
			try {
				show();
			} finally {
				joinSpaces(win, false);
			}
		},
	};
}
