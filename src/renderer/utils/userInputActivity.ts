/**
 * "Is the user typing or dictating right now?"
 *
 * Something that opens on its own (a finished Auto Run's review) must not land
 * while the user is mid-sentence: the next keystroke goes to the new surface,
 * and the thought is gone. `userInputHold()` answers whether to wait, and for
 * how long before asking again.
 *
 * The user is busy when any of these holds:
 * - **typing**: a key, an edit, or a paste in the last `quietMs`. A dictation
 *   app that pastes its text (or a push-to-talk key held down) counts here too.
 * - **composing**: an IME composition is open. macOS Dictation writes through
 *   one, so this covers system dictation while it is still listening.
 * - **dictating**: Maestro's own voice input is listening
 *   (`setVoiceDictationActive()`, from `useVoiceInput`). Its text arrives
 *   without input events, so it reports itself.
 * - **draft**: focus is in a text field that holds unsent text. A pause to
 *   think is still the middle of a message; the hold lifts when it is sent,
 *   cleared, or the user clicks away.
 *
 * One tracker serves the whole window: capture listeners on `document`, set up
 * once when the module loads (the same way `ime.ts` tracks compositions).
 */

import { isImeCompositionActive } from './ime';
import { isEditingTextTarget } from './editableTarget';

/** How long after the last keystroke the user counts as typing. */
export const DEFAULT_INPUT_QUIET_MS = 4000;

/** How soon to ask again while a hold has no known end (a draft, dictation). */
export const INPUT_HOLD_RECHECK_MS = 1000;

export type UserInputHoldReason = 'typing' | 'composing' | 'dictating' | 'draft';

export interface UserInputHold {
	reason: UserInputHoldReason;
	/** When to ask again. */
	retryInMs: number;
}

let lastInputAt = Number.NEGATIVE_INFINITY;
const dictationSources = new Set<object>();

/** Record a keystroke, edit or paste. The document listeners call it. */
export function noteUserInput(at: number = performance.now()): void {
	lastInputAt = at;
}

/** Report that a voice input started (`true`) or stopped listening. */
export function setVoiceDictationActive(source: object, active: boolean): void {
	if (active) dictationSources.add(source);
	else dictationSources.delete(source);
}

/** Forget all tracked input. Tests call it between cases. */
export function resetUserInputActivity(): void {
	lastInputAt = Number.NEGATIVE_INFINITY;
	dictationSources.clear();
}

/** Whether the focused element is a text field with unsent text in it. */
export function focusedFieldHoldsText(active: Element | null): boolean {
	if (!isEditingTextTarget(active)) return false;
	if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
		return active.value.trim().length > 0;
	}
	return (active as HTMLElement).textContent?.trim().length ? true : false;
}

/**
 * Whether to hold off a surface that would open by itself, and why. `null`
 * means the user is not typing, dictating or mid-message: open it now.
 */
export function userInputHold(
	options: { quietMs?: number; now?: number; activeElement?: Element | null } = {}
): UserInputHold | null {
	const quietMs = options.quietMs ?? DEFAULT_INPUT_QUIET_MS;
	const now = options.now ?? performance.now();
	if (dictationSources.size > 0) return { reason: 'dictating', retryInMs: INPUT_HOLD_RECHECK_MS };
	if (isImeCompositionActive()) return { reason: 'composing', retryInMs: INPUT_HOLD_RECHECK_MS };
	const sinceInput = now - lastInputAt;
	if (sinceInput < quietMs) return { reason: 'typing', retryInMs: Math.ceil(quietMs - sinceInput) };
	const active =
		options.activeElement !== undefined
			? options.activeElement
			: typeof document !== 'undefined'
				? document.activeElement
				: null;
	if (focusedFieldHoldsText(active)) return { reason: 'draft', retryInMs: INPUT_HOLD_RECHECK_MS };
	return null;
}

if (typeof document !== 'undefined') {
	const onInput = () => noteUserInput();
	for (const type of ['keydown', 'beforeinput', 'input', 'paste', 'compositionupdate']) {
		document.addEventListener(type, onInput, true);
	}
}
