/**
 * Drive the IME composition tracker in `src/renderer/utils/ime.ts` through real
 * composition events on `document`. A keyCode-229 key counts as IME input only
 * while a composition is open or just ended, so a test that presses one as
 * Safari would mid-composition opens a composition first. The shared renderer
 * setup resets the tracker after every test.
 */
export function beginImeComposition(): void {
	document.dispatchEvent(new CompositionEvent('compositionstart'));
}

export function endImeComposition(): void {
	document.dispatchEvent(new CompositionEvent('compositionend'));
}
