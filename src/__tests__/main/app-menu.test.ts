import { describe, it, expect, vi, beforeEach } from 'vitest';

const { setApplicationMenu, buildFromTemplate, send, getFocusedWindow, FakeBrowserWindow } =
	vi.hoisted(() => {
		const send = vi.fn();
		return {
			setApplicationMenu: vi.fn(),
			buildFromTemplate: vi.fn((template: unknown) => ({ template })),
			send,
			getFocusedWindow: vi.fn(),
			FakeBrowserWindow: class {
				isDestroyed = () => false;
				webContents = { isDestroyed: () => false, send };
			},
		};
	});

vi.mock('electron', () => ({
	app: { quit: vi.fn() },
	Menu: {
		setApplicationMenu: (...args: unknown[]) => setApplicationMenu(...args),
		buildFromTemplate: (...args: unknown[]) => buildFromTemplate(args[0]),
	},
	BrowserWindow: Object.assign(FakeBrowserWindow, {
		getFocusedWindow: () => getFocusedWindow(),
	}),
}));

let isMac = true;
vi.mock('../../shared/platformDetection', () => ({
	isMacOS: () => isMac,
}));

import {
	installApplicationMenu,
	setMenuShortcutKeys,
	setMenuEncoreFeatures,
	setMenuWindowCycler,
	resetMenuShortcutKeysForTesting,
} from '../../main/app-menu';

interface TemplateItem {
	label?: string;
	role?: string;
	type?: string;
	accelerator?: string;
	registerAccelerator?: boolean;
	submenu?: TemplateItem[];
	click?: (item: unknown, window: unknown, event?: unknown) => void;
}

/** Last template handed to Menu.buildFromTemplate. */
function lastTemplate(): TemplateItem[] {
	return buildFromTemplate.mock.calls.at(-1)?.[0] as TemplateItem[];
}

function menuNamed(label: string): TemplateItem {
	const found = lastTemplate().find((item) => item.label === label);
	if (!found) throw new Error(`no "${label}" menu in template`);
	return found;
}

/**
 * Find an item by its command name. Labels carry the keystroke appended after a
 * run of en-spaces (see `labelWithShortcut`), so match on the name portion.
 */
function itemNamed(menu: TemplateItem, label: string): TemplateItem {
	const found = menu.submenu?.find((item) => nameOf(item) === label);
	if (!found) throw new Error(`no "${label}" item in "${menu.label}" menu`);
	return found;
}

/** The command name half of a menu label, with any keystroke stripped. */
function nameOf(item: TemplateItem): string {
	return (item.label ?? '').split('\u2002')[0];
}

/** The keystroke half of a menu label, or undefined when none is shown. */
function shortcutOf(item: TemplateItem): string | undefined {
	const parts = (item.label ?? '').split(/\u2002+/);
	return parts.length > 1 ? parts[1] : undefined;
}

describe('app menu', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetMenuShortcutKeysForTesting();
		isMac = true;
	});

	it('installs File, Edit, View and Window menus on macOS', () => {
		installApplicationMenu();

		const labels = lastTemplate().map((item) => item.label ?? item.role);
		expect(labels).toEqual(['appMenu', 'File', 'Edit', 'View', 'Window']);
	});

	it('removes the menu bar entirely off macOS', () => {
		isMac = false;
		installApplicationMenu();

		expect(setApplicationMenu).toHaveBeenCalledWith(null);
		expect(buildFromTemplate).not.toHaveBeenCalled();
	});

	// The whole design rests on the renderer keeping ownership of every
	// keystroke. An `accelerator` on a command item hands it to NSMenu instead,
	// which swallows the keydown before the web contents ever sees it -
	// including Option+N, which macOS users press to type an 'n'.
	//
	// `registerAccelerator: false` does NOT prevent that here: Electron marks it
	// `@platform linux,win32` and macOS ignores it, so the only safe answer is
	// to not set an accelerator at all. Quit and the Cmd+` window cycle are the
	// exceptions, both deliberate: Cmd+Q is a real OS-level action and its
	// handler reads the click event's modifier flags to swallow Opt+Cmd+Q, and
	// Cmd+` is a reserved system hotkey that never reaches the renderer anyway.
	it('never sets an accelerator on a command item', () => {
		setMenuShortcutKeys({ toggleMode: ['Meta', 'j'], closeTab: ['Meta', 'w'] });

		const exceptions = ['Quit Maestro', 'Cycle Through Windows', 'Cycle Through Windows Backwards'];
		const commands = lastTemplate()
			.flatMap((menu) => menu.submenu ?? [])
			.filter((item) => item.click && !exceptions.includes(item.label ?? ''));

		expect(commands.length).toBeGreaterThan(0);
		for (const item of commands) {
			expect(item.accelerator).toBeUndefined();
		}
	});

	it('still shows the keystroke, as label text rather than an accelerator', () => {
		setMenuShortcutKeys({ toggleMode: ['Meta', 'j'] });

		const item = itemNamed(menuNamed('View'), 'Switch AI / Shell Mode');
		expect(item.label).toContain('⌘J');
		expect(item.accelerator).toBeUndefined();
	});

	it('takes Cmd+` and Cmd+Shift+` in the Window menu to cycle Maestro windows', () => {
		const cycle = vi.fn();
		setMenuWindowCycler(cycle);
		installApplicationMenu();

		const next = itemNamed(menuNamed('Window'), 'Cycle Through Windows');
		const previous = itemNamed(menuNamed('Window'), 'Cycle Through Windows Backwards');
		expect(next.accelerator).toBe('Cmd+`');
		expect(previous.accelerator).toBe('Cmd+Shift+`');

		next.click?.({}, undefined);
		previous.click?.({}, undefined);
		expect(cycle.mock.calls).toEqual([['next'], ['previous']]);
	});

	it('keeps Cmd+W and Cmd+Z out of the natively-registered roles', () => {
		installApplicationMenu();

		const windowRoles = menuNamed('Window').submenu?.map((item) => item.role);
		expect(windowRoles).not.toContain('close');

		const editRoles = menuNamed('Edit').submenu?.map((item) => item.role);
		expect(editRoles).not.toContain('undo');
		expect(editRoles).not.toContain('redo');
	});

	it('renders the keystroke the renderer reported, in macOS symbols', () => {
		setMenuShortcutKeys({
			toggleMode: ['Meta', 'j'],
			toggleSidebar: ['Alt', 'Meta', 'ArrowLeft'],
			goToAutoRun: ['Meta', 'Shift', '1'],
			killInstance: ['Meta', 'Shift', 'Backspace'],
		});

		const view = menuNamed('View');
		expect(shortcutOf(itemNamed(view, 'Switch AI / Shell Mode'))).toBe('⌘J');
		expect(shortcutOf(itemNamed(view, 'Toggle Left Panel'))).toBe('⌥⌘←');
		expect(shortcutOf(itemNamed(view, 'Auto Run'))).toBe('⌘⇧1');
		expect(shortcutOf(itemNamed(menuNamed('File'), 'Remove Agent'))).toBe('⌘⇧⌫');
	});

	it('follows a user remap instead of showing the bundled default', () => {
		setMenuShortcutKeys({ toggleMode: ['Meta', 'j'] });
		expect(shortcutOf(itemNamed(menuNamed('View'), 'Switch AI / Shell Mode'))).toBe('⌘J');

		setMenuShortcutKeys({ toggleMode: ['Alt', 'Meta', 't'] });
		expect(shortcutOf(itemNamed(menuNamed('View'), 'Switch AI / Shell Mode'))).toBe('⌥⌘T');
	});

	it('shows a bare name for shortcuts the renderer has not reported', () => {
		setMenuShortcutKeys({ toggleMode: ['Meta', 'j'] });

		const item = itemNamed(menuNamed('File'), 'New Agent');
		expect(item.label).toBe('New Agent');
		expect(shortcutOf(item)).toBeUndefined();
	});

	it('ignores a repeated push of identical bindings', () => {
		setMenuShortcutKeys({ toggleMode: ['Meta', 'j'] });
		setMenuShortcutKeys({ toggleMode: ['Meta', 'j'] });

		expect(buildFromTemplate).toHaveBeenCalledTimes(1);
	});

	it('sends the clicked item shortcut id to the window it was invoked from', () => {
		installApplicationMenu();
		const window = new FakeBrowserWindow();

		itemNamed(menuNamed('View'), 'Switch AI / Shell Mode').click?.({}, window);

		expect(send).toHaveBeenCalledWith('menu:command', 'toggleMode');
		expect(getFocusedWindow).not.toHaveBeenCalled();
	});

	it('falls back to the focused window for app-menu items', () => {
		installApplicationMenu();
		const focused = new FakeBrowserWindow();
		getFocusedWindow.mockReturnValue(focused);

		const appMenu = lastTemplate().find((item) => item.role === 'appMenu')!;
		itemNamed(appMenu, 'Settings...').click?.({}, undefined);

		expect(send).toHaveBeenCalledWith('menu:command', 'settings');
	});

	// A switched-off Encore Feature leaves no trace: the renderer refuses its
	// keystroke, so its menu item would be visible and dead.
	it('leaves out the item of an Encore Feature that is off, and follows the flag live', () => {
		const viewItems = () => menuNamed('View').submenu!.map(nameOf);

		setMenuEncoreFeatures({ usageStats: false });
		installApplicationMenu();
		expect(viewItems()).not.toContain('Usage Dashboard');
		expect(viewItems()).toContain('System Log Viewer');

		buildFromTemplate.mockClear();
		setMenuEncoreFeatures({ usageStats: true });
		expect(buildFromTemplate).toHaveBeenCalledTimes(1);
		expect(viewItems()).toContain('Usage Dashboard');

		// An unchanged push does not rebuild the menu.
		buildFromTemplate.mockClear();
		setMenuEncoreFeatures({ usageStats: true });
		expect(buildFromTemplate).not.toHaveBeenCalled();
	});

	it('offers New Sketch Book and Sketch Books in the File menu only while Sketch Book is on', () => {
		const fileItems = () => menuNamed('File').submenu!.map(nameOf);

		setMenuEncoreFeatures({ sketchBook: false });
		installApplicationMenu();
		expect(fileItems()).not.toContain('New Sketch Book');
		expect(fileItems()).not.toContain('Sketch Books...');

		setMenuEncoreFeatures({ sketchBook: true });
		expect(fileItems()).toContain('New Sketch Book');
		expect(fileItems()).toContain('Sketch Books...');

		itemNamed(menuNamed('File'), 'New Sketch Book').click?.({}, new FakeBrowserWindow());
		expect(send).toHaveBeenCalledWith('menu:command', 'newSketchBook');
		itemNamed(menuNamed('File'), 'Sketch Books...').click?.({}, new FakeBrowserWindow());
		expect(send).toHaveBeenCalledWith('menu:command', 'showSketchBooks');
	});

	// The stock `role: 'about'` panel shows only Electron's name/version box.
	// The menu promises Maestro's own About window (uiSurfaces 'about', docs),
	// so the item must route to that surface instead.
	it('opens the About Maestro surface instead of the stock About panel', () => {
		installApplicationMenu();
		const focused = new FakeBrowserWindow();
		getFocusedWindow.mockReturnValue(focused);

		const appMenu = lastTemplate().find((item) => item.role === 'appMenu')!;
		expect(appMenu.submenu?.map((item) => item.role)).not.toContain('about');

		itemNamed(appMenu, 'About Maestro').click?.({}, undefined);

		expect(send).toHaveBeenCalledWith('menu:openSurface', 'about');
	});

	it('does not send to a destroyed window', () => {
		installApplicationMenu();
		getFocusedWindow.mockReturnValue(null);

		itemNamed(menuNamed('File'), 'New Agent').click?.({}, undefined);

		expect(send).not.toHaveBeenCalled();
	});
});
