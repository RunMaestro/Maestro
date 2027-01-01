/**
 * Whether an element takes typed text. Structural, so a guest preload (built without the DOM lib) and the
 * renderer's `isTextEntryTarget()` read one copy.
 */

/** `<input>` types that swallow typed characters. Everything else (range,
 *  color, checkbox, radio, button) reacts to keys but never accepts text. */
const TEXT_ENTRY_INPUT_TYPES = new Set([
	'text',
	'search',
	'url',
	'email',
	'password',
	'number',
	'tel',
	'date',
	'datetime-local',
	'month',
	'time',
	'week',
]);

/** The element fields {@link acceptsTypedText} reads. */
export interface TextEntryCandidate {
	tagName?: string;
	/** An `<input>`'s type. */
	type?: string;
	isContentEditable?: boolean;
}

export function acceptsTypedText(element: TextEntryCandidate): boolean {
	if (element.isContentEditable) return true;
	if (element.tagName === 'TEXTAREA') return true;
	if (element.tagName !== 'INPUT') return false;
	// A bare <input> with no type attribute is a text field.
	return TEXT_ENTRY_INPUT_TYPES.has(element.type?.toLowerCase() || 'text');
}
