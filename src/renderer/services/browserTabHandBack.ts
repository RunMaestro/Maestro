/**
 * Handing a streamed browser tab back to a real webview.
 *
 * A remote client (the web interface, a phone or tablet) that opens a browser
 * tab the desktop has not mounted gets a main-owned offscreen page, and the
 * desktop tab is marked `remotePage` so the page never runs twice. The desktop
 * then draws that tab as 8 fps JPEG frames the main process encodes, with every
 * click and key sent through main. Nothing cleared the mark, so a tab a remote
 * client touched once stayed a slow picture on the desktop until the app
 * restarted, and its offscreen window (never throttled) stayed alive with it.
 *
 * When the desktop user looks at such a tab, it goes back to a native webview.
 * Still one workload: the offscreen page is closed, and a remote client's next
 * frame resolves the native guest instead. The page loads again at its current
 * URL, so in-page state the remote client left (scroll, an unsent form) is lost.
 */

import { updateBrowserTab } from '../stores/sessionStore';
import type { BrowserRelayTarget } from '../../shared/browserRelay';

/** How long a hand-back waits for the native webview to mount. */
const NATIVE_GUEST_MOUNT_TIMEOUT_MS = 8000;
const NATIVE_GUEST_POLL_MS = 25;

/** Tabs between "back to native" and their webview being in the DOM. */
const handingBack = new Set<string>();

export type NativeBrowserGuestElement = HTMLElement & { getWebContentsId(): number };

/** The mounted native `<webview>` of a browser tab, if any. */
export function findNativeBrowserGuest(tabId: string): NativeBrowserGuestElement | undefined {
	return Array.from(document.querySelectorAll('webview[data-maestro-browser-tab]')).find(
		(element) => element.getAttribute('data-maestro-browser-tab') === tabId
	) as NativeBrowserGuestElement | undefined;
}

/**
 * Whether this tab is on its way back to a native webview. While it is, a relay
 * request waits for the webview instead of opening another offscreen page, and
 * the closing offscreen page's events cannot mark the tab streamed again.
 */
export function isBrowserTabHandingBack(tabId: string): boolean {
	return handingBack.has(tabId);
}

/** The tab's native webview once it mounts, or undefined after the timeout. */
export async function waitForNativeBrowserGuest(
	tabId: string,
	timeoutMs = NATIVE_GUEST_MOUNT_TIMEOUT_MS
): Promise<NativeBrowserGuestElement | undefined> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const guest = findNativeBrowserGuest(tabId);
		if (guest?.isConnected) return guest;
		if (Date.now() >= deadline) return undefined;
		await new Promise((resolve) => setTimeout(resolve, NATIVE_GUEST_POLL_MS));
	}
}

/**
 * Show a streamed tab as a native webview again and close its offscreen page.
 * The mark is cleared first, so the tab view mounts its webview while main
 * closes the page; a second call for the same tab while one runs does nothing.
 */
export async function handBrowserTabBackToDesktop(target: BrowserRelayTarget): Promise<void> {
	if (handingBack.has(target.tabId)) return;
	handingBack.add(target.tabId);
	try {
		updateBrowserTab(target.sessionId, target.tabId, { remotePage: false });
		await window.maestro.browserSession.pageClose(target);
		await waitForNativeBrowserGuest(target.tabId);
	} finally {
		handingBack.delete(target.tabId);
	}
}
