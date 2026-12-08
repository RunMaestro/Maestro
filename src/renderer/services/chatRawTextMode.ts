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
import { shortcutSuffix } from '../components/ui/ShortcutHint';

/** Set chat Raw Text mode from a user action, flashing the new state when it changed. */
export function setChatRawTextModeFromUser(raw: boolean): void {
	const { chatRawTextMode, setChatRawTextMode, shortcuts } = useSettingsStore.getState();
	if (chatRawTextMode === raw) return;
	setChatRawTextMode(raw);
	const undo = shortcutSuffix(shortcuts?.toggleMarkdownMode?.keys);
	notifyCenterFlash({
		message: raw ? 'Chat Raw Text: ON' : 'Chat Raw Text: OFF',
		detail: raw
			? `Every chat now shows raw Markdown. Toggle again to restore formatting${undo}`
			: 'Every chat now shows formatted Markdown',
		color: 'theme',
	});
}

/** Toggle chat Raw Text mode and flash the new state. Returns whether raw text is now on. */
export function toggleChatRawTextMode(): boolean {
	const raw = !useSettingsStore.getState().chatRawTextMode;
	setChatRawTextModeFromUser(raw);
	return raw;
}
