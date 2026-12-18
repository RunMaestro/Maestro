/**
 * macOS application menu.
 *
 * Maestro is keyboard-first and every shortcut is matched in the renderer's
 * window keydown handler (`useMainKeyboardHandler`). That makes the native menu
 * a discovery surface rather than a dispatch surface: it exists so users can
 * *find* features and *learn* the keystroke, not so macOS can own the keystroke.
 *
 * Two rules follow from that, and both are load-bearing:
 *
 * 1. No command item sets `accelerator`. The keystroke is drawn as part of the
 *    LABEL instead, so it is visible without being registered with NSMenu and
 *    the keydown still reaches the renderer exactly as it does today. This is
 *    the same trap documented below for `role: 'close'` (Cmd+W) and `role: 'undo'`
 *    (Cmd+Z) - a registered accelerator is swallowed at the OS layer before the
 *    web contents ever sees it.
 *
 *    `registerAccelerator: false` is NOT a way around this. Electron marks that
 *    property `@platform linux,win32` (see electron.d.ts) and macOS ignores it
 *    outright, because NSMenuItem has no notion of an accelerator that displays
 *    but does not fire. Since this menu only exists on macOS, setting it would
 *    do nothing at all while reading like protection. There is no supported
 *    Electron API for a display-only accelerator; a label is the workaround.
 *
 *    This is not hypothetical. `Alt+N` (New File Tab) is Option+N on a Mac,
 *    which composes 'n' - registering it would eat the dead key and stop users
 *    typing accented characters into the composer. Every other item would lose
 *    its focus context too: an intercepted keystroke never reaches the focused
 *    xterm or browser webview, and the replayed synthetic event targets
 *    `window` rather than whatever the user was actually typing into.
 *
 * 2. Clicking an item does not call a handler directly. It sends the command's
 *    shortcut id to the focused window, and the renderer replays it as a
 *    synthetic keydown (see `useAppMenuBridge`). Menu clicks therefore run the
 *    exact same, already-tested code path as the keystroke - no parallel
 *    dispatch tree to keep in sync with App.tsx's handlers.
 *
 * The keystrokes shown are the user's *current* bindings, not the bundled
 * defaults: the renderer pushes its merged shortcut map over IPC on mount and
 * whenever the user remaps something, and the menu is rebuilt from it.
 */

import { app, BrowserWindow, Menu } from 'electron';
import { isMacOS } from '../shared/platformDetection';
import { formatShortcutKeysFor } from '../shared/shortcutKeys';
import { resolveEncoreFeatures, type EncoreFeatureDefaults } from '../shared/encoreFeatureDefaults';
import { logger } from './utils/logger';
import type { WindowCycleDirection } from './window-cycle';

/** Map of shortcut id -> key array, e.g. `{ toggleMode: ['Meta', 'j'] }`. */
export type MenuShortcutKeys = Record<string, string[]>;

/** IPC channel the renderer listens on for menu clicks. */
export const MENU_COMMAND_CHANNEL = 'menu:command';

/**
 * IPC channel for menu items that open a registered UI surface (see
 * `shared/uiSurfaces.ts`) rather than replay a keystroke. Used by surfaces with
 * no shortcut to replay, such as About; the renderer opens them through
 * `openUiSurface`, the same path `maestro-cli open` takes.
 */
export const MENU_OPEN_SURFACE_CHANNEL = 'menu:openSurface';

interface MenuCommand {
	label: string;
	/** Id from DEFAULT_SHORTCUTS / TAB_SHORTCUTS / FIXED_SHORTCUTS. */
	shortcutId: string;
	/** Encore Feature this item opens; the item is left out while it is off. */
	encoreFlag?: keyof EncoreFeatureDefaults;
}

type MenuEntry = MenuCommand | 'separator';

/**
 * Items appended to the app (Maestro) menu, after About. macOS users expect
 * Preferences to live here, and it is the one place nobody thinks to look for
 * an in-app button.
 */
const APP_MENU_COMMANDS: MenuEntry[] = [
	{ label: 'Settings...', shortcutId: 'settings' },
	{ label: 'Agent Settings...', shortcutId: 'agentSettings' },
	{ label: 'Keyboard Shortcuts', shortcutId: 'help' },
];

const FILE_MENU_COMMANDS: MenuEntry[] = [
	{ label: 'New Agent', shortcutId: 'newInstance' },
	{ label: 'New Agent (Wizard)...', shortcutId: 'openWizard' },
	{ label: 'New Group Chat', shortcutId: 'newGroupChat' },
	'separator',
	{ label: 'New Tab', shortcutId: 'newTab' },
	{ label: 'New File Tab', shortcutId: 'newFileTab' },
	{ label: 'New Browser Tab', shortcutId: 'newBrowserTab' },
	{ label: 'New Sketch Book', shortcutId: 'newSketchBook', encoreFlag: 'sketchBook' },
	{ label: 'Sketch Books...', shortcutId: 'showSketchBooks', encoreFlag: 'sketchBook' },
	'separator',
	{ label: 'Find File...', shortcutId: 'fuzzyFileSearch' },
	{ label: 'Rename Tab', shortcutId: 'renameTab' },
	'separator',
	{ label: 'Close Tab', shortcutId: 'closeTab' },
	{ label: 'Close Other Tabs', shortcutId: 'closeOtherTabs' },
	{ label: 'Close All Tabs', shortcutId: 'closeAllTabs' },
	{ label: 'Reopen Closed Tab', shortcutId: 'reopenClosedTab' },
	'separator',
	{ label: 'Remove Agent', shortcutId: 'killInstance' },
];

const VIEW_MENU_COMMANDS: MenuEntry[] = [
	{ label: 'Toggle Left Panel', shortcutId: 'toggleSidebar' },
	{ label: 'Toggle Right Panel', shortcutId: 'toggleRightPanel' },
	'separator',
	{ label: 'Switch AI / Shell Mode', shortcutId: 'toggleMode' },
	{ label: 'Jump to Nearest Terminal', shortcutId: 'jumpToTerminal' },
	{ label: 'Clear Terminal', shortcutId: 'clearTerminal' },
	'separator',
	{ label: 'Files', shortcutId: 'goToFiles' },
	{ label: 'History', shortcutId: 'goToHistory' },
	{ label: 'Auto Run', shortcutId: 'goToAutoRun' },
	'separator',
	{ label: 'Previous Tab', shortcutId: 'prevTab' },
	{ label: 'Next Tab', shortcutId: 'nextTab' },
	{ label: 'Previous Agent', shortcutId: 'cyclePrev' },
	{ label: 'Next Agent', shortcutId: 'cycleNext' },
	'separator',
	{ label: 'Quick Actions...', shortcutId: 'quickAction' },
	{ label: 'Switch Agent...', shortcutId: 'agentSwitcher' },
	'separator',
	{ label: 'Usage Dashboard', shortcutId: 'usageDashboard', encoreFlag: 'usageStats' },
	{
		label: 'Throughput Gauge',
		shortcutId: 'toggleThroughputGauge',
		encoreFlag: 'throughputGauge',
	},
	{ label: 'System Log Viewer', shortcutId: 'systemLogs' },
	{ label: 'Process Monitor', shortcutId: 'processMonitor' },
	'separator',
	{ label: 'Increase Font Size', shortcutId: 'fontSizeIncrease' },
	{ label: 'Decrease Font Size', shortcutId: 'fontSizeDecrease' },
	{ label: 'Reset Font Size', shortcutId: 'fontSizeReset' },
];

/** Last shortcut map pushed by the renderer, used on every menu rebuild. */
let shortcutKeys: MenuShortcutKeys = {};
/** Serialized form of the above, so redundant pushes don't rebuild the menu. */
let shortcutKeysSignature = '';
/**
 * Encore flags the menu was last built for. Starts at the defaults; main pushes
 * the stored flags before the first install and again on every change.
 */
let encoreFeatures: EncoreFeatureDefaults = resolveEncoreFeatures(undefined);
/** What Cmd+` does; main wires it to the window registry before install. */
let cycleWindowsHandler: ((direction: WindowCycleDirection) => void) | null = null;

/**
 * Gap between an item's name and its keystroke in the menu label.
 *
 * NSMenu right-aligns a real accelerator in its own column, but this is plain
 * label text, so the spacing is ours to choose. Wide enough to read as a
 * separate column at the widths these menus actually render at; U+2002 EN SPACE
 * rather than a tab because NSMenu does not expand tab stops in item titles.
 */
const LABEL_SHORTCUT_GAP = '\u2002\u2002\u2002';

/**
 * Build a menu label with the command's current keystroke appended.
 *
 * Returns the bare label when the shortcut is unknown or unbound, so an item
 * with no binding simply shows its name rather than a dangling separator.
 *
 * This is deliberately a label and not an `accelerator` - see rule 1 in the
 * module comment. Passing `true` for `isMac` is safe because nothing builds
 * this menu off macOS (`installApplicationMenu` bails first).
 */
function labelWithShortcut(label: string, shortcutId: string): string {
	const keys = shortcutKeys[shortcutId];
	if (!keys || keys.length === 0) return label;
	return `${label}${LABEL_SHORTCUT_GAP}${formatShortcutKeysFor(keys, true, '')}`;
}

/**
 * Route a menu click to the window it was invoked from (falling back to the
 * focused window, which is what the app menu reports since it has no owning
 * window, and what a non-BrowserWindow BaseWindow would leave us with).
 */
function sendToMenuTarget(
	clickedWindow: Electron.BaseWindow | undefined,
	channel: string,
	payload: string
): void {
	const target =
		clickedWindow instanceof BrowserWindow ? clickedWindow : BrowserWindow.getFocusedWindow();
	if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
	target.webContents.send(channel, payload);
}

function sendMenuCommand(clickedWindow: Electron.BaseWindow | undefined, shortcutId: string): void {
	sendToMenuTarget(clickedWindow, MENU_COMMAND_CHANNEL, shortcutId);
}

function buildSubmenu(entries: MenuEntry[]): Electron.MenuItemConstructorOptions[] {
	// A switched-off Encore Feature gets no item: the renderer refuses its
	// keystroke, so the item would be visible and dead.
	const offered = entries.filter(
		(entry) => entry === 'separator' || !entry.encoreFlag || encoreFeatures[entry.encoreFlag]
	);
	return offered.map((entry) =>
		entry === 'separator'
			? { type: 'separator' as const }
			: {
					// The keystroke goes in the LABEL, never in `accelerator` -
					// see rule 1 in the module comment. Registering it would let
					// NSMenu swallow the keydown before the renderer sees it.
					label: labelWithShortcut(entry.label, entry.shortcutId),
					click: (_item: Electron.MenuItem, window: Electron.BaseWindow | undefined) =>
						sendMenuCommand(window, entry.shortcutId),
				}
	);
}

function buildTemplate(): Electron.MenuItemConstructorOptions[] {
	return [
		{
			// Explicit appMenu - uses a custom Quit item instead of `role: 'quit'`
			// so we can swallow Opt+Cmd+Q. macOS auto-binds Opt+Cmd+Q to any
			// quit role (as "Quit and Keep Windows"), and that keystroke sits
			// one modifier away from Opt+Q (Maestro Cue), causing accidental
			// quits. Click events from accelerators carry modifier flags, so
			// we can detect Option held and ignore the keystroke entirely.
			role: 'appMenu',
			submenu: [
				{
					// Not `role: 'about'`: that opens Electron's stock About panel.
					// Maestro has its own About window (version, build, lifetime
					// stats), opened as the 'about' UI surface.
					label: 'About Maestro',
					click: (_item, window) => sendToMenuTarget(window, MENU_OPEN_SURFACE_CHANNEL, 'about'),
				},
				{ type: 'separator' },
				...buildSubmenu(APP_MENU_COMMANDS),
				{ type: 'separator' },
				{ role: 'services' },
				{ type: 'separator' },
				{ role: 'hide' },
				{ role: 'hideOthers' },
				{ role: 'unhide' },
				{ type: 'separator' },
				{
					label: 'Quit Maestro',
					accelerator: 'Cmd+Q',
					click: (_item, _window, event) => {
						if (event?.altKey) {
							logger.info(
								'Ignoring Opt+Cmd+Q to prevent accidental quit (too close to Opt+Q for Maestro Cue)',
								'Menu'
							);
							return;
						}
						app.quit();
					},
				},
			],
		},
		{
			label: 'File',
			submenu: buildSubmenu(FILE_MENU_COMMANDS),
		},
		{
			// Custom Edit menu - equivalent to `role: 'editMenu'` minus
			// `undo` / `redo`. Those built-in roles register Cmd+Z /
			// Cmd+Shift+Z as NSMenu-level accelerators that intercept the
			// keystroke at the OS layer before the renderer can see it
			// (same trap as `role: 'close'` eating Cmd+W - see the note
			// at the top of this module). Removing them frees Cmd+Z for the
			// image annotator's stroke-undo handler.
			//
			// Side effect: Chromium in Electron relies on the Edit > Undo
			// menu role to deliver Cmd+Z to focused textareas/inputs on
			// macOS, so without it native text-field undo silently does
			// nothing. The renderer-side `useTextEditorUndo` hook
			// (src/renderer/hooks/keyboard/useTextEditorUndo.ts) restores
			// that behavior by calling `document.execCommand('undo')` on
			// text targets. The annotator's own Cmd+Z listener bails out
			// for text targets, so the two paths don't conflict.
			label: 'Edit',
			submenu: [
				{ role: 'cut' },
				{ role: 'copy' },
				{ role: 'paste' },
				{ role: 'pasteAndMatchStyle' },
				{ role: 'delete' },
				{ type: 'separator' },
				{ role: 'selectAll' },
			],
		},
		{
			label: 'View',
			submenu: buildSubmenu(VIEW_MENU_COMMANDS),
		},
		{
			// IMPORTANT: Do NOT add { role: 'close' } here. It registers Cmd+W as a
			// native accelerator, which intercepts the keystroke at the NSMenu level
			// before it reaches the renderer, breaking Cmd+W tab-close in both AI and
			// terminal modes. Window closing is handled by the app lifecycle (Cmd+Q
			// quits, red traffic light hides) so the native Close item is unnecessary.
			label: 'Window',
			submenu: [
				{ role: 'minimize' },
				{ role: 'zoom' },
				{ type: 'separator' },
				// The one place besides Quit where a real accelerator is right
				// (rule 1 in the module comment). macOS reserves Cmd+` as a
				// system hotkey, so Chromium does not hand it to the renderer
				// anyway, and AppKit's own cycle skips the Quick Chat panel.
				// See src/main/window-cycle.ts.
				{
					label: 'Cycle Through Windows',
					accelerator: 'Cmd+`',
					click: () => cycleWindowsHandler?.('next'),
				},
				{
					label: 'Cycle Through Windows Backwards',
					accelerator: 'Cmd+Shift+`',
					click: () => cycleWindowsHandler?.('previous'),
				},
			],
		},
	];
}

/**
 * Install the application menu.
 *
 * On macOS this also prevents the OS from injecting native "Show Previous Tab"
 * (Cmd+Shift+{) and "Show Next Tab" (Cmd+Shift+}) items into the default Window
 * menu - without a custom menu those are intercepted at the NSMenu level and
 * never reach the renderer.
 *
 * On Windows/Linux the menu bar is removed entirely; Maestro uses its own UI.
 */
export function installApplicationMenu(): void {
	if (!isMacOS()) {
		Menu.setApplicationMenu(null);
		return;
	}
	Menu.setApplicationMenu(Menu.buildFromTemplate(buildTemplate()));
}

/**
 * Store the renderer's current shortcut bindings and rebuild the menu so the
 * displayed accelerators match what the user actually has bound. No-ops when
 * the bindings are unchanged, so multiple windows pushing the same map (or a
 * settings write that didn't touch shortcuts) doesn't thrash the menu.
 */
export function setMenuShortcutKeys(keys: MenuShortcutKeys): void {
	if (!isMacOS()) return;
	const signature = JSON.stringify(keys);
	if (signature === shortcutKeysSignature) return;
	shortcutKeysSignature = signature;
	shortcutKeys = keys;
	installApplicationMenu();
}

/**
 * Store the current Encore flags and rebuild the menu when one that owns a menu
 * item changed. Takes the raw stored value; missing keys fall back to defaults.
 */
export function setMenuEncoreFeatures(raw: unknown): void {
	const next = resolveEncoreFeatures(raw);
	const changed = JSON.stringify(next) !== JSON.stringify(encoreFeatures);
	encoreFeatures = next;
	if (changed && isMacOS()) installApplicationMenu();
}

/** Set what the Window menu's Cmd+` items do (cycle Maestro's windows). */
export function setMenuWindowCycler(handler: (direction: WindowCycleDirection) => void): void {
	cycleWindowsHandler = handler;
}

/** Test seam: drop the cached bindings so the next push always rebuilds. */
export function resetMenuShortcutKeysForTesting(): void {
	shortcutKeys = {};
	shortcutKeysSignature = '';
	encoreFeatures = resolveEncoreFeatures(undefined);
}
