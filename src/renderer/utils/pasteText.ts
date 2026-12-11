/**
 * Text-paste helpers for Maestro's message boxes (AI composer, group chat
 * input, Prompt Composer).
 */

import { stripBlankLineEdges } from '../../shared/stringUtils';

type TextField = HTMLTextAreaElement | HTMLInputElement;

function isTextField(target: EventTarget | null): target is TextField {
	return target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement;
}

/**
 * Insert `text` at the field's selection as if the user typed it. Prefers
 * `execCommand('insertText')`, which keeps the native undo stack; where that is
 * unavailable it splices the value through the prototype setter and fires an
 * `input` event so a React-controlled field still sees the change.
 */
export function insertTextIntoField(field: TextField, text: string): void {
	field.focus();
	if (
		typeof document.execCommand === 'function' &&
		document.execCommand('insertText', false, text)
	) {
		return;
	}
	const start = field.selectionStart ?? field.value.length;
	const end = field.selectionEnd ?? start;
	const next = field.value.slice(0, start) + text + field.value.slice(end);
	const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set;
	if (setValue) setValue.call(field, next);
	else field.value = next;
	field.selectionStart = field.selectionEnd = start + text.length;
	field.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Paste plain text without the blank lines around it (see
 * `stripBlankLineEdges`). Returns true when it took the paste over; false
 * leaves the native paste alone (nothing to strip, no text, or not a text
 * field).
 */
export function pasteTextWithoutBlankLineEdges(e: React.ClipboardEvent): boolean {
	const field = e.target;
	if (!isTextField(field)) return false;
	const text = e.clipboardData.getData('text/plain');
	if (!text) return false;
	const cleaned = stripBlankLineEdges(text);
	// Unchanged, or nothing but blank lines: let the native paste run.
	if (cleaned === text || cleaned === '') return false;
	e.preventDefault();
	insertTextIntoField(field, cleaned);
	return true;
}
