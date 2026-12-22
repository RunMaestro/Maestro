import { isMacOSPlatform } from './platformUtils';

/**
 * "Is the caret in a text field right now?"
 *
 * A keyboard shortcut that calls `preventDefault()` takes the key away from
 * whatever the user is typing into. For chords the OS already owns inside a
 * text field - `Cmd+Left`/`Cmd+Right` are beginning/end-of-line on macOS,
 * `Cmd+A` is select-all - claiming the key while an input has focus breaks
 * editing in a way that reads as the app randomly misbehaving.
 *
 * This is a FOCUS question and nothing else. It is deliberately separate from
 * questions like "is this file editable", which are properties of the DOCUMENT
 * and are decided once when the file loads. Confusing the two is what let the
 * file preview walk its breadcrumb history while the caret sat in the find bar:
 * the guard there tested a file-type flag and never looked at focus.
 */

/** Whether the event target is a control that owns raw keyboard input. */
export function isEditingTextTarget(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLInputElement ||
		target instanceof HTMLTextAreaElement ||
		(target instanceof HTMLElement && target.isContentEditable)
	);
}

/**
 * Same question asked of whatever currently holds focus, for handlers bound to
 * `window`/`document` where the event target is the body rather than the field.
 */
export function isEditingTextFocused(doc: Document = document): boolean {
	return isEditingTextTarget(doc.activeElement);
}

/** The parts of a keydown the text-editing checks read (native or React). */
type TextEditingKeyEvent = Pick<
	KeyboardEvent,
	'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'target'
>;

/** Keys that move the caret or delete text, with any modifier held. */
const CARET_KEYS = new Set([
	'ArrowUp',
	'ArrowDown',
	'ArrowLeft',
	'ArrowRight',
	'Home',
	'End',
	'PageUp',
	'PageDown',
	'Backspace',
	'Delete',
]);

/** macOS binds these Ctrl chords in every text field (Ctrl+E = end of line). */
const MAC_CTRL_KEYS = new Set('abdefhknoptvy');
/** The subset that also extends the selection when Shift is held. */
const MAC_CTRL_SHIFT_KEYS = new Set('abefnp');

/**
 * Whether this is one of the Ctrl+letter chords macOS gives a focused text
 * field. App shortcuts accept Ctrl as a stand-in for Cmd, so without this check
 * Ctrl+K opens the command palette instead of deleting to the end of the line.
 * Always false off macOS, where Ctrl really is the app's modifier.
 */
export function isMacTextEditingChord(e: TextEditingKeyEvent): boolean {
	if (!e.ctrlKey || e.metaKey || e.altKey) return false;
	const keys = e.shiftKey ? MAC_CTRL_SHIFT_KEYS : MAC_CTRL_KEYS;
	return keys.has(e.key.toLowerCase()) && isMacOSPlatform() && isEditingTextTarget(e.target);
}

/**
 * Whether a keydown edits text or moves the caret in the field that has focus.
 * A surface that scrolls or navigates on these keys returns early on this, so
 * the field inside it keeps every chord built on them (Cmd+Backspace,
 * Option+Left, Shift+Up). App chords such as Cmd+S are not editing keys.
 */
export function isTextEditingKey(e: TextEditingKeyEvent): boolean {
	return (CARET_KEYS.has(e.key) && isEditingTextTarget(e.target)) || isMacTextEditingChord(e);
}
