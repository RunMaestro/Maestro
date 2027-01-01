/**
 * The viewport preset this client shows a browser tab at.
 *
 * A tab's saved preset is shared: the desktop app, every browser client and the CLI
 * read it. A phone that picks Desktop to see the full site must not change what the
 * desktop app shows, so a browser client keeps its own pick, per tab, for as long as
 * its page is open. Until it picks, it follows the saved preset.
 */
import {
	DEFAULT_BROWSER_VIEWPORT_PRESET,
	parseBrowserViewportPreset,
	type BrowserViewportPreset,
} from '../../shared/browserViewport';
import type { BrowserTab } from '../../shared/browserPage';
import { isWebDesktop } from './runtimeContext';
import { safeSessionStorage, writeStorageValue } from './safeLocalStorage';

const storageKey = (tabId: string) => `maestro:web-desktop:browserViewport:${tabId}`;

export function getClientBrowserViewport(
	tab: Pick<BrowserTab, 'id' | 'viewportPreset'>
): BrowserViewportPreset {
	const own = isWebDesktop()
		? parseBrowserViewportPreset(safeSessionStorage()?.getItem(storageKey(tab.id)))
		: null;
	return own ?? tab.viewportPreset ?? DEFAULT_BROWSER_VIEWPORT_PRESET;
}

/** Keep a browser client's own pick. The desktop app saves its pick on the tab instead. */
export function keepClientBrowserViewport(tabId: string, preset: BrowserViewportPreset): void {
	writeStorageValue(safeSessionStorage(), storageKey(tabId), preset);
}
