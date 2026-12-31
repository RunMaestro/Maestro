import path from 'path';
import { Menu, shell, clipboard, session, type BrowserWindow } from 'electron';
import { logger } from '../utils/logger';
import { isAllowedBrowserTabPartition } from '../../shared/browserTabPartition';
import { applyBrowserTunnelGuestPolicy, browserPartitionAttachProblem } from '../browser-tunnel';
import {
	isPluginPanelPartition,
	isAllowedPluginPanelAttachment,
} from '../../shared/plugins/panel-host';
import {
	hardenPluginPanelWebPreferences,
	hardenPluginPanelSession,
	attachPluginPanelGuestSecurity,
	isPluginPanelSession,
	type PluginPanelGuestContents,
} from '../plugins/plugin-panel-host';
import {
	DATAVIEW_GUEST_PARTITION_PREFIX,
	isAllowedDataviewGuestAttachment,
} from '../../shared/dataview/sandboxHost';
import {
	DATAVIEW_GUEST_PRELOAD_FILE,
	attachDataviewGuestSecurity,
	hardenDataviewGuestSession,
	hardenDataviewGuestWebPreferences,
	isDataviewGuestSession,
	isDataviewJsServing,
	type DataviewGuestContents,
} from '../dataview/guest-host';

// `file:` is allowed so users can open local HTML they just generated
// (Plotly dashboards, etc.) inside Maestro instead of bouncing to the system
// browser. The webview is still hardened (sandbox, no node, webSecurity true)
// and only renders content the user explicitly opens.
const ALLOWED_BROWSER_TAB_EMBED_PROTOCOLS = new Set(['http:', 'https:', 'file:']);
const ALLOWED_BROWSER_TAB_ABOUT_URLS = new Set(['about:blank']);
// A modifier pressed on its own is never an app shortcut. Browser-tab key
// forwarding must skip it, see the before-input-event handler below.
const BARE_MODIFIER_KEYS = new Set(['Meta', 'Control', 'Alt', 'Shift']);

type BrowserTabWebPreferences = Record<string, unknown> & {
	partition?: string;
	preload?: string;
	nodeIntegration?: boolean;
	nodeIntegrationInSubFrames?: boolean;
	contextIsolation?: boolean;
	sandbox?: boolean;
	webSecurity?: boolean;
	allowRunningInsecureContent?: boolean;
};

interface BrowserTabGuestContents {
	getType?: () => string;
	setWindowOpenHandler: (
		handler: ({ url }: { url: string }) => { action: 'deny' | 'allow' }
	) => void;
	on(
		event: 'will-navigate' | 'will-redirect',
		handler: (event: { preventDefault: () => void }, url: string) => void
	): void;
	on(
		event: 'before-input-event',
		handler: (
			event: { preventDefault: () => void },
			input: {
				meta: boolean;
				control: boolean;
				alt: boolean;
				shift: boolean;
				type: string;
				key: string;
				code: string;
			}
		) => void
	): void;
	on(event: string, handler: (...args: unknown[]) => void): void;
	executeJavaScript(code: string): Promise<unknown>;
	// Privileged Electron paste: bypasses the web-facing `clipboard-read`
	// permission that the permission handler denies to webviews (issue #1063).
	paste(): void;
}

export function isAllowedBrowserTabUrl(rawUrl: string): boolean {
	if (ALLOWED_BROWSER_TAB_ABOUT_URLS.has(rawUrl)) return true;

	try {
		return ALLOWED_BROWSER_TAB_EMBED_PROTOCOLS.has(new URL(rawUrl).protocol);
	} catch {
		return false;
	}
}

function hardenBrowserTabWebPreferences(webPreferences: BrowserTabWebPreferences): void {
	delete webPreferences.preload;
	delete (webPreferences as Record<string, unknown>).preloadURL;

	webPreferences.nodeIntegration = false;
	webPreferences.nodeIntegrationInSubFrames = false;
	webPreferences.contextIsolation = true;
	webPreferences.sandbox = true;
	webPreferences.webSecurity = true;
	webPreferences.allowRunningInsecureContent = false;
}

// The only web permissions a browser-tab page gets: clipboard writes (copy
// buttons) and fullscreen (video players). Every other kind is denied, named
// or not: camera and microphone (`media`), geolocation, notifications, MIDI,
// HID / serial / USB, display capture, launching OS apps (`openExternal`),
// idle detection, storage access, window management, keyboard and pointer
// lock, clipboard reads, the File System Access API, and any kind Electron
// adds later.
const BROWSER_TAB_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
	'clipboard-sanitized-write',
	'fullscreen',
]);

/** What asked for a permission. Electron names no webContents for some checks. */
export type PermissionRequester = { getType?: () => string } | null;

/**
 * Whether a browser-tab session grants `permission` to `requester`. An allowed kind goes only to the
 * tab's own `<webview>` guest: the offscreen relay page that shares the session (browser-pages.ts) and a
 * check that names no webContents get nothing.
 */
export function isBrowserTabPermissionGranted(
	requester: PermissionRequester,
	permission: string
): boolean {
	return BROWSER_TAB_ALLOWED_PERMISSIONS.has(permission) && requester?.getType?.() === 'webview';
}

/** The part of an Electron Session the browser-tab permission policy is installed on (structural). */
export interface BrowserTabPermissionSession {
	setPermissionRequestHandler(
		handler: (
			requester: PermissionRequester,
			permission: string,
			callback: (granted: boolean) => void
		) => void
	): void;
	setPermissionCheckHandler(
		handler: (requester: PermissionRequester, permission: string) => boolean
	): void;
}

const hardenedBrowserTabSessions = new WeakSet<BrowserTabPermissionSession>();

/**
 * Install {@link isBrowserTabPermissionGranted} on a browser-tab session as its permission request AND
 * check handler. Electron grants every permission on a session with no handler. Only the first call for
 * a session installs anything (it returns false after that), so the webview attach gate and the
 * offscreen relay page can both call it without replacing each other's handler.
 */
export function hardenBrowserTabSession(ses: BrowserTabPermissionSession): boolean {
	if (hardenedBrowserTabSessions.has(ses)) return false;
	hardenedBrowserTabSessions.add(ses);
	ses.setPermissionRequestHandler((requester, permission, callback) => {
		const granted = isBrowserTabPermissionGranted(requester, permission);
		if (!granted) {
			logger.warn(`Blocked browser-tab permission request: ${permission}`, 'Window', {
				permission,
				type: requester?.getType?.() ?? 'unknown',
			});
		}
		callback(granted);
	});
	ses.setPermissionCheckHandler((requester, permission) =>
		isBrowserTabPermissionGranted(requester, permission)
	);
	return true;
}

function attachBrowserTabGuestSecurity(guestContents: BrowserTabGuestContents): void {
	const denyBrowserTabNavigation = (
		eventName: 'will-navigate' | 'will-redirect',
		event: { preventDefault: () => void },
		url: string
	) => {
		if (isAllowedBrowserTabUrl(url)) return;

		event.preventDefault();
		logger.warn(`Blocked browser-tab ${eventName}: ${url}`, 'Window', {
			url,
			type: guestContents.getType?.() ?? 'unknown',
		});
	};

	guestContents.setWindowOpenHandler(({ url }) => {
		logger.warn(`Blocked browser-tab popup: ${url}`, 'Window', {
			url,
			type: guestContents.getType?.() ?? 'unknown',
		});
		return { action: 'deny' };
	});

	guestContents.on('will-navigate', (event, url) => {
		denyBrowserTabNavigation('will-navigate', event, url);
	});

	guestContents.on('will-redirect', (event, url) => {
		denyBrowserTabNavigation('will-redirect', event, url);
	});
}
/** The guest surface {@link forwardGuestShortcuts} uses (structural). */
interface ShortcutForwardingGuest {
	on(
		event: 'before-input-event',
		handler: (
			event: { preventDefault: () => void },
			input: {
				meta: boolean;
				control: boolean;
				alt: boolean;
				shift: boolean;
				type: string;
				key: string;
				code: string;
			}
		) => void
	): void;
	paste(): void;
}

/**
 * Forward app shortcuts from a focused `<webview>` guest to its window. When a webview has focus, keyboard
 * events stay in its guest process and never reach the renderer's keydown handler, so main intercepts them
 * here, BEFORE Chromium's built-in handlers consume them (some keys, Cmd+L among them, never reach page
 * scripts at all), and sends them to the renderer as `browser-tab:shortcutKey`. Standard text editing (select
 * all, copy, cut, undo, redo) stays with the page. `before-input-event` fires only for real input, so page
 * scripts can never forge a forwarded shortcut.
 *
 * `privilegedPaste` drives Cmd/Ctrl+V through `guest.paste()`; without it the keystroke stays with the page.
 */
export function forwardGuestShortcuts(
	guest: ShortcutForwardingGuest,
	resolveOwner: () => BrowserWindow,
	options: { privilegedPaste: boolean }
): void {
	guest.on('before-input-event', (event, input) => {
		if (!input.meta && !input.control && !input.alt) return;
		if (input.type !== 'keyDown') return;
		// Pressing Cmd alone fires a keyDown for "Meta" before the V of Cmd+V.
		// Forwarding it made the renderer blur the webview, so the V landed
		// outside the page and paste did nothing in any browser-tab field.
		if (BARE_MODIFIER_KEYS.has(input.key)) return;
		const k = input.key.toLowerCase();
		// Cmd/Ctrl+V: drive paste through the trusted guest webContents API.
		// Chromium's native paste needs the `clipboard-read` permission, which
		// the permission handler denies to webviews as a security boundary, so
		// native paste silently fails inside browser-tab form fields (issue
		// #1063). guest.paste() is a privileged Electron call that bypasses
		// that web-facing permission, mirroring the right-click Paste menu
		// item (issue #1065).
		const isPaste = (input.meta || input.control) && !input.alt && !input.shift && k === 'v';
		if (isPaste) {
			if (!options.privilegedPaste) return;
			event.preventDefault();
			guest.paste();
			return;
		}
		// Let the remaining standard text-editing shortcuts pass through to
		// the page. `f` is intentionally NOT in this list: Cmd+F must reach
		// the renderer so the in-page find bar can open.
		const isTextEditing =
			(input.meta || input.control) && !input.alt && !input.shift && 'acxz'.includes(k);
		const isRedo = (input.meta || input.control) && !input.alt && input.shift && k === 'z';
		if (isTextEditing || isRedo) return;
		event.preventDefault();
		resolveOwner().webContents.send('browser-tab:shortcutKey', {
			key: input.key,
			code: input.code,
			meta: input.meta,
			control: input.control,
			alt: input.alt,
			shift: input.shift,
		});
	});
}

/** Apply the same browser policy to canonical offscreen pages and browser guests. */
export function attachBrowserPageSecurity(
	guestContents: Electron.WebContents,
	browserWindow: BrowserWindow,
	resolveOwner: () => BrowserWindow = () => browserWindow
): void {
	attachBrowserTabGuestSecurity(guestContents);
	applyBrowserTunnelGuestPolicy(guestContents);
	attachBrowserTabContextMenu(guestContents, resolveOwner);
	// Forward app shortcuts from the webview guest process to the renderer.
	// When a <webview> has focus, keyboard events are trapped in its guest
	// Chromium process and never reach the renderer's window keydown handler.
	//
	// Strategy: inject a bubble-phase keydown listener into the guest page.
	// After all page handlers have run, if the page did NOT call preventDefault
	// on a Meta/Ctrl keystroke, it means the page doesn't use that shortcut -
	// so we forward it to the app. If the page DID preventDefault, the page's
	// shortcut takes precedence and we leave it alone.
	const guest = guestContents;

	// Intercept app shortcuts BEFORE Chromium's built-in handlers consume them.
	// Some keys (e.g. Cmd+L for address bar focus) are handled by Chromium
	// internally and never reach the injected JS listener below.
	forwardGuestShortcuts(guest, resolveOwner, { privilegedPaste: true });

	// Capture-phase listener: intercepts app shortcuts BEFORE the page
	// can handle them.  We preventDefault+stopPropagation so the page
	// never sees the event, then forward it to the app via console.log.
	const shortcutInjection = `(function(){
		if(window.__maestroShortcutListenerInstalled)return;
		window.__maestroShortcutListenerInstalled=true;
		document.addEventListener('keydown',function(e){
			var hasMod=e.metaKey||e.ctrlKey;
			var hasAlt=e.altKey;
			if((!hasMod&&!hasAlt)||/^(Meta|Control|Alt|Shift)$/.test(e.key))return;
			var k=e.key.toLowerCase();
			var te=hasMod&&!hasAlt&&!e.shiftKey&&'acxz'.indexOf(k)!==-1;
			var re=hasMod&&!hasAlt&&e.shiftKey&&k==='z';
			if(te||re)return;
			e.preventDefault();
			e.stopPropagation();
			console.log('__MAESTRO_KEY__'+JSON.stringify({
				key:e.key,code:e.code,
				meta:e.metaKey,control:e.ctrlKey,
				alt:e.altKey,shift:e.shiftKey
			}));
		},true);
	})();`;
	const injectShortcutListener = () => {
		guest.executeJavaScript(shortcutInjection).catch(() => {});
	};
	guest.on('dom-ready', injectShortcutListener);
	guest.on('did-navigate', injectShortcutListener);
	// console-message args: (event, level, message, line, sourceId)
	guest.on('console-message', (...args: unknown[]) => {
		const message = typeof args[2] === 'string' ? args[2] : String(args[2] ?? '');
		const prefix = '__MAESTRO_KEY__';
		if (!message.startsWith(prefix)) return;
		try {
			const input = JSON.parse(message.slice(prefix.length));
			resolveOwner().webContents.send('browser-tab:shortcutKey', input);
		} catch {
			// Malformed message, ignore
		}
	});
}

// Protocols we're willing to hand to the system browser from a browser-tab
// link's "Open Link in Browser" action. Anything else (file:, javascript:,
// custom schemes) is dropped so a malicious page can't smuggle a dangerous URL
// into shell.openExternal via the context menu.
const EXTERNAL_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

function isExternallyOpenableLink(rawUrl: string): boolean {
	try {
		return EXTERNAL_LINK_PROTOCOLS.has(new URL(rawUrl).protocol);
	} catch {
		return false;
	}
}

/**
 * Builds the right-click context-menu template for embedded browser-tab
 * (`<webview>`) content. Electron does not render any default context menu for
 * guest webContents, so without this the right-click does nothing inside a
 * browser tab (issue #1065).
 *
 * All actions operate on the *guest* webContents, not the host app window:
 * edit roles can't be used here because a menu popped over the main window
 * would target the wrong webContents, so each item calls the guest's edit /
 * navigation methods directly. The privileged `guest.paste()` mirrors the
 * Cmd/Ctrl+V handler above, which bypasses the web-facing clipboard-read
 * permission the permission handler denies to webviews (issue #1063).
 */
function buildBrowserTabContextMenuTemplate(
	guest: Electron.WebContents,
	params: Electron.ContextMenuParams
): Electron.MenuItemConstructorOptions[] {
	const flags = params.editFlags;

	// Editable fields get the full text-editing menu (plus spellcheck
	// suggestions when Chromium flags a misspelled word). This is the path that
	// matters most for login/form workflows inside browser tabs.
	if (params.isEditable) {
		const template: Electron.MenuItemConstructorOptions[] = [];

		const suggestions = params.dictionarySuggestions ?? [];
		if (params.misspelledWord) {
			if (suggestions.length === 0) {
				template.push({ label: 'No suggestions', enabled: false });
			} else {
				for (const suggestion of suggestions) {
					template.push({
						label: suggestion,
						click: () => guest.replaceMisspelling(suggestion),
					});
				}
			}
			template.push(
				{
					label: 'Add to Dictionary',
					click: () => guest.session.addWordToSpellCheckerDictionary(params.misspelledWord),
				},
				{ type: 'separator' }
			);
		}

		template.push(
			{ label: 'Cut', enabled: flags.canCut, click: () => guest.cut() },
			{ label: 'Copy', enabled: flags.canCopy, click: () => guest.copy() },
			{ label: 'Paste', enabled: flags.canPaste, click: () => guest.paste() },
			{ type: 'separator' },
			{ label: 'Select All', enabled: flags.canSelectAll, click: () => guest.selectAll() }
		);
		return template;
	}

	// Non-editable content: assemble independent sections (link, image,
	// selection, navigation) and join them with separators so we never emit a
	// leading, trailing, or doubled divider.
	const sections: Electron.MenuItemConstructorOptions[][] = [];

	if (params.linkURL) {
		const linkURL = params.linkURL;
		const linkSection: Electron.MenuItemConstructorOptions[] = [
			{ label: 'Copy Link', click: () => clipboard.writeText(linkURL) },
		];
		if (isExternallyOpenableLink(linkURL)) {
			linkSection.push({
				label: 'Open Link in Browser',
				click: () => {
					void shell.openExternal(linkURL).catch((err) => {
						logger.warn(`Failed to open link in browser: ${linkURL}`, 'Window', {
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
			});
		}
		sections.push(linkSection);
	}

	if (params.mediaType === 'image' && params.srcURL) {
		const srcURL = params.srcURL;
		sections.push([
			{ label: 'Copy Image', click: () => guest.copyImageAt(params.x, params.y) },
			{ label: 'Copy Image Address', click: () => clipboard.writeText(srcURL) },
		]);
	}

	if (params.selectionText.trim().length > 0) {
		sections.push([{ label: 'Copy', enabled: flags.canCopy, click: () => guest.copy() }]);
	}

	// Navigation actions are always offered so right-clicking blank page
	// background still produces a useful menu. canGoBack/goBack live on
	// navigationHistory (the WebContents-level methods are deprecated).
	const nav = guest.navigationHistory;
	sections.push([
		{ label: 'Back', enabled: nav.canGoBack(), click: () => nav.goBack() },
		{ label: 'Forward', enabled: nav.canGoForward(), click: () => nav.goForward() },
		{ label: 'Reload', click: () => guest.reload() },
	]);

	const template: Electron.MenuItemConstructorOptions[] = [];
	sections.forEach((section, index) => {
		if (index > 0) template.push({ type: 'separator' });
		template.push(...section);
	});
	return template;
}

/**
 * Wires a context-menu handler onto an attached browser-tab guest so
 * right-clicking inside the embedded page shows a native menu whose actions
 * target the guest webContents.
 */
function attachBrowserTabContextMenu(
	guest: Electron.WebContents,
	resolveOwner: () => BrowserWindow
): void {
	guest.on('context-menu', (_event, params) => {
		const template = buildBrowserTabContextMenuTemplate(guest, params);
		// Defensive: the builder always emits a navigation section today, but guard
		// against a future code path returning [] so we never popup() an empty menu.
		if (template.length === 0) return;
		Menu.buildFromTemplate(template).popup({ window: resolveOwner() });
	});
}

/**
 * Restrict renderer-created webviews to the three sanctioned surfaces:
 * browser tabs (persist:maestro-browser-session-* and maestro-ephemeral-*,
 * whose sessions get {@link hardenBrowserTabSession}), plugin panels
 * (plugin:<id>, hardened by the plugin panel host), and DataviewJS guests
 * (dataview-guest:<hash>, hardened by the Dataview guest host). Anything else
 * is blocked before the guest exists.
 */
export function attachGuestWebviewSecurity(
	browserWindow: BrowserWindow,
	preloadPath: string
): void {
	// The guest preloads and the Dataview guest document live next to the main
	// preload bundle (dist/main, built by scripts/build-preload.mjs).
	const distDir = path.dirname(preloadPath);
	const pluginPanelPreloadPath = path.join(distDir, 'plugin-panel-preload.js');
	const dataviewGuestPreloadPath = path.join(distDir, DATAVIEW_GUEST_PRELOAD_FILE);

	browserWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
		const src = typeof params.src === 'string' ? params.src : '';
		const partition = typeof webPreferences.partition === 'string' ? webPreferences.partition : '';

		if (partition.startsWith(DATAVIEW_GUEST_PARTITION_PREFIX)) {
			// DataviewJS guest (D4): exactly the guest document on a guest
			// partition, and only while DataviewJS is on. Web prefs are forced
			// (no Node, isolation, sandbox, bridge-only preload), and the
			// per-root session gets its document handler plus egress and
			// permission denial.
			if (!isAllowedDataviewGuestAttachment(partition, src) || !isDataviewJsServing()) {
				event.preventDefault();
				logger.warn(`Blocked Dataview guest attachment: ${src || '<empty src>'}`, 'Window', {
					src,
					partition,
				});
				return;
			}
			hardenDataviewGuestWebPreferences(
				webPreferences as Record<string, unknown>,
				dataviewGuestPreloadPath
			);
			hardenDataviewGuestSession(partition, { documentDir: distDir });
			return;
		}

		if (isPluginPanelPartition(partition)) {
			// Per-plugin isolated surface: partition and document must belong
			// to the SAME plugin, web prefs are forced (no Node, isolation,
			// sandbox, broker-only preload), and the per-plugin session gets
			// its protocol handler + egress/permission denial installed.
			if (!isAllowedPluginPanelAttachment(partition, src)) {
				event.preventDefault();
				logger.warn(`Blocked unsafe plugin panel attachment: ${src || '<empty src>'}`, 'Window', {
					src,
					partition,
				});
				return;
			}
			hardenPluginPanelWebPreferences(
				webPreferences as Record<string, unknown>,
				pluginPanelPreloadPath
			);
			hardenPluginPanelSession(partition);
			return;
		}

		hardenBrowserTabWebPreferences(webPreferences as BrowserTabWebPreferences);

		if (!isAllowedBrowserTabUrl(src) || !isAllowedBrowserTabPartition(partition)) {
			event.preventDefault();
			logger.warn(`Blocked unsafe webview attachment: ${src || '<empty src>'}`, 'Window', {
				src,
				partition,
			});
			return;
		}
		// An agent on another machine loads its tabs through that machine. A page whose proxy is
		// not in place would load from this one instead, so it does not attach.
		const routeProblem = browserPartitionAttachProblem(partition);
		if (routeProblem) {
			event.preventDefault();
			logger.warn(`Blocked browser tab attachment: ${routeProblem}`, 'Window', { src, partition });
			return;
		}
		// Only a partition that passed the gate gets a session, and it gets the
		// permission policy before the guest exists, so no page on it can ask first.
		hardenBrowserTabSession(session.fromPartition(partition));
	});

	browserWindow.webContents.on('did-attach-webview', (_event, guestContents) => {
		// Plugin panel guests get the panel lockdown ONLY: no popups, no
		// navigation - and none of the browser-tab conveniences (shortcut
		// forwarding, JS injection, privileged paste) may ever run inside
		// plugin-controlled content.
		const panelGuest = guestContents as unknown as PluginPanelGuestContents;
		if (isPluginPanelSession(panelGuest.session)) {
			attachPluginPanelGuestSecurity(panelGuest);
			return;
		}

		// DataviewJS guests get the same lockdown, muted audio, and app shortcuts
		// forwarded out of a focused guest (real key presses only, seen in main
		// before the page). No JS injection, console bridge, or privileged paste.
		const dataviewGuest = guestContents as unknown as DataviewGuestContents;
		if (isDataviewGuestSession(dataviewGuest.session)) {
			attachDataviewGuestSecurity(dataviewGuest);
			forwardGuestShortcuts(guestContents, () => browserWindow, { privilegedPaste: false });
			return;
		}

		attachBrowserPageSecurity(guestContents, browserWindow);
	});
}
