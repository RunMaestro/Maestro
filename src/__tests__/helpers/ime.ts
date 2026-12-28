import { noteCompositionEvent } from '../../renderer/utils/ime';

/**
 * Drive the IME composition tracker in `src/renderer/utils/ime.ts`. A keyCode-229
 * key counts as IME input only while a composition is open or just ended, so a
 * test that presses one as Safari would mid-composition opens a composition
 * first. Records the event directly, so it works in `node-renderer` suites with
 * no `document`. The shared renderer setup resets the tracker after every test.
 */
export function beginImeComposition(): void {
	noteCompositionEvent('compositionstart');
}

export function endImeComposition(): void {
	noteCompositionEvent('compositionend');
}
