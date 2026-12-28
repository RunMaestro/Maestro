import type React from 'react';

/**
 * How long after `compositionend` a keyCode-229 key still counts as part of the
 * composition. macOS Safari dispatches the Enter that confirms a candidate right
 * after `compositionend`, in the same burst of events, so a few tens of ms is
 * ample while a deliberate second keypress always lands well outside it.
 */
export const IME_COMPOSITION_END_GRACE_MS = 50;

let compositionActive = false;
let compositionEndedAt = Number.NEGATIVE_INFINITY;

/**
 * Record a composition event. A capture listener on `document` calls this for
 * every `compositionstart` and `compositionend` in the window, so one tracker
 * serves every text field.
 */
export function noteCompositionEvent(type: string): void {
	if (type === 'compositionstart') {
		compositionActive = true;
	} else if (type === 'compositionend') {
		compositionActive = false;
		compositionEndedAt = performance.now();
	}
}

/** Forget any tracked composition. Tests call it between cases. */
export function resetImeCompositionTracking(): void {
	compositionActive = false;
	compositionEndedAt = Number.NEGATIVE_INFINITY;
}

if (typeof document !== 'undefined') {
	const onComposition = (event: Event) => noteCompositionEvent(event.type);
	document.addEventListener('compositionstart', onComposition, true);
	document.addEventListener('compositionend', onComposition, true);
}

/**
 * Whether an IME composition is in progress anywhere in the window. macOS
 * Dictation writes through one, so this is also "the user is dictating".
 */
export function isImeCompositionActive(): boolean {
	return compositionActive;
}

function compositionActiveOrJustEnded(): boolean {
	return (
		compositionActive || performance.now() - compositionEndedAt <= IME_COMPOSITION_END_GRACE_MS
	);
}

/**
 * Whether the key belongs to an active IME composition. `isComposing` alone
 * misses macOS Safari, which fires the Enter that confirms a candidate after
 * `compositionend` (so `isComposing` is false) but still reports keyCode 229.
 *
 * keyCode 229 alone is not proof of a composition: iPadOS Safari reports 229 for
 * plain hardware-keyboard keys it routes through autocorrect and predictive
 * text, with no composition events at all. Treating every 229 as IME made plain
 * Enter insert a newline instead of sending on iPad. So 229 counts only while a
 * composition is in progress or within `IME_COMPOSITION_END_GRACE_MS` of its end.
 *
 * Accepts either a React synthetic KeyboardEvent or a native DOM KeyboardEvent.
 */
export function isImeComposing(e: React.KeyboardEvent | KeyboardEvent): boolean {
	const isComposing = 'nativeEvent' in e ? e.nativeEvent?.isComposing : e.isComposing;
	return isComposing === true || (e.keyCode === 229 && compositionActiveOrJustEnded());
}
