/**
 * Settings that describe ONE screen's layout, kept apart per client.
 *
 * The desktop app and every web-desktop client (the iPad, the phone, a laptop
 * browser) run the same renderer against the same settings store. Most settings
 * belong to the workspace and should follow the user everywhere: a theme, a
 * shortcut, an agent's model. These do not. A modal dragged to 1400px on a 27
 * inch monitor does not fit a 744pt iPad, and a modal shrunk on the iPad should
 * not come back small on the desktop. A size or a position is a fact about the
 * screen it was chosen on.
 *
 * So the desktop keeps these in the shared settings store, as it always has,
 * and a web-desktop client keeps its own copy in its own `localStorage` and
 * never reads or writes the shared one. A browser's first visit starts from the
 * built-in defaults, not from the desktop's numbers, for the same reason.
 *
 * Every caller sanitizes what it reads back: a value from `localStorage` is as
 * untrusted as one from disk.
 */

import { isWebDesktop } from './runtimeContext';
import { safeStorageGet, safeStorageSet } from './safeLocalStorage';

/**
 * The settings each client keeps for itself, named by their shared settings keys.
 * Add a key here only when its value is a size or position on screen.
 */
export const CLIENT_VIEW_SETTING_KEYS = [
	'leftSidebarWidth',
	'rightPanelWidth',
	'modalSizes',
	'textareaHeights',
	'mediaPlayerFloatRect',
	'concertoStagePosition',
] as const;

export type ClientViewSettingKey = (typeof CLIENT_VIEW_SETTING_KEYS)[number];

/** localStorage key holding a web-desktop client's own value for a setting. */
export function webClientViewSettingStorageKey(key: ClientViewSettingKey): string {
	return `maestro:web-desktop:${key}`;
}

/**
 * Remember a value where this client keeps it.
 *
 * Fire-and-forget on both paths: a failed write costs the next load its
 * remembered layout, never the surface.
 */
export function persistClientViewSetting(key: ClientViewSettingKey, value: unknown): void {
	if (isWebDesktop()) {
		safeStorageSet(webClientViewSettingStorageKey(key), JSON.stringify(value ?? null));
		return;
	}
	void window.maestro?.settings?.set(key, value);
}

/**
 * The value this client last saved, unsanitized, or `undefined` when it never
 * saved one (the caller keeps its default).
 *
 * `sharedValue` is what the shared settings store holds. The desktop returns it
 * as is. A web-desktop client ignores it on purpose and reads its own copy.
 */
export function readClientViewSetting(key: ClientViewSettingKey, sharedValue: unknown): unknown {
	if (!isWebDesktop()) return sharedValue;
	const raw = safeStorageGet(webClientViewSettingStorageKey(key));
	if (raw === null) return undefined;
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		// A hand-edited or truncated entry: behave as if nothing was saved.
		return undefined;
	}
}

/**
 * Whether a shared-store change to `key` describes another client's screen, so
 * this one must not apply it. Main pushes every settings write to every client,
 * and a web-desktop client keeps its own copy of these.
 */
export function isOtherClientViewSetting(key: string): boolean {
	return isWebDesktop() && (CLIENT_VIEW_SETTING_KEYS as readonly string[]).includes(key);
}
