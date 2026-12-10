/**
 * Change chat Raw Text mode (raw Markdown source instead of formatted replies)
 * and say so.
 *
 * `chatRawTextMode` is one persisted setting that covers EVERY chat, and it is
 * reachable by a single keystroke (`toggleMarkdownMode`, Cmd+E by default, also
 * the macOS "Use Selection for Find" reflex) and by the hover icon on every
 * message. A silent flip therefore reads as "formatting broke on its own"
 * (#2278). Every user-facing path that changes it goes through here, so the
 * user always sees what changed and how to undo it. Settings-sync and restore
 * paths keep calling the store setter directly: they are not user actions.
 */

import { notifyCenterFlash } from '../stores/centerFlashStore';
import { useSettingsStore } from '../stores/settingsStore';
import { formatShortcutKeys } from '../utils/shortcutFormatter';

/**
 * Set chat Raw Text mode from a user action, flashing the new state when it changed.
 * The detail line sits inside a single truncated line (CenterFlash), so the undo key
 * comes first and the copy stays short. Raw mode strips Markdown in group chat
 * assistant replies, so the copy says formatting is off rather than promising source.
 */
export function setChatRawTextModeFromUser(raw: boolean): void {
	const { chatRawTextMode, setChatRawTextMode, shortcuts } = useSettingsStore.getState();
	if (chatRawTextMode === raw) return;
	setChatRawTextMode(raw);
	const keys = shortcuts?.toggleMarkdownMode?.keys;
	const undoKey = keys?.length ? formatShortcutKeys(keys) : '';
	notifyCenterFlash({
		message: raw ? 'Chat Raw Text: ON' : 'Chat Raw Text: OFF',
		detail: raw
			? undoKey
				? `${undoKey} restores formatting in all chats`
				: 'Toggle again to restore formatting in all chats'
			: 'Markdown formatting is back in all chats',
		color: 'theme',
	});
}

/** Toggle chat Raw Text mode and flash the new state. Returns whether raw text is now on. */
export function toggleChatRawTextMode(): boolean {
	const raw = !useSettingsStore.getState().chatRawTextMode;
	setChatRawTextModeFromUser(raw);
	return raw;
}
