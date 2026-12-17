/**
 * Where the Left Bar and Right Bar widths are remembered.
 *
 * On the desktop that is the shared settings store (`leftSidebarWidth`,
 * `rightPanelWidth`). A web-desktop client runs the same renderer against the
 * same store, so it used to write there too: dragging a panel on a tablet
 * resized the same panel on the desktop, and a width picked for a 27 inch
 * monitor came back on a 744pt iPad. A panel width is a fact about ONE screen,
 * not about the workspace.
 *
 * A web-desktop client therefore keeps its widths in its own `localStorage`
 * and never reads or writes the shared pair. Each browser (the iPad, the
 * phone, the laptop) gets its own layout, and the desktop keeps its own. The
 * storage itself is `clientViewSettings.ts`, shared with modal sizes and the
 * other per-screen layout settings; this module adds the numeric parsing.
 */

import {
	persistClientViewSetting,
	readClientViewSetting,
	webClientViewSettingStorageKey,
} from './clientViewSettings';

/** The two side panel widths, named by their shared settings keys. */
export type SidePanelWidthKey = 'leftSidebarWidth' | 'rightPanelWidth';

/**
 * Custom property each side panel publishes its width under.
 *
 * As a drawer the panel's `width` is owned by the stylesheet (`!important`, see
 * the drawer rules in index.css), so an inline width cannot move it. The drawer
 * rule reads this variable instead, which is what lets the same drag resize a
 * column and a drawer. `useResizablePanel` writes it live during a drag.
 */
export const SIDE_PANEL_WIDTH_CSS_VAR = '--maestro-side-panel-width';

/** localStorage key holding a web-desktop client's own width for a panel. */
export function webSidePanelWidthStorageKey(key: SidePanelWidthKey): string {
	return webClientViewSettingStorageKey(key);
}

/**
 * Remember a side panel width where this client keeps it.
 *
 * Fire-and-forget on both paths: a failed write costs the next load its
 * remembered width, never the panel.
 */
export function persistSidePanelWidth(key: SidePanelWidthKey, width: number): void {
	persistClientViewSetting(key, width);
}

/**
 * The width this client last chose for a panel, or `undefined` when it has
 * never chosen one (the caller keeps its default).
 *
 * `sharedValue` is what the shared settings store holds. A web-desktop client
 * ignores it on purpose. The caller clamps the result.
 */
export function readPersistedSidePanelWidth(
	key: SidePanelWidthKey,
	sharedValue: unknown
): number | undefined {
	const value = readClientViewSetting(key, sharedValue);
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}
