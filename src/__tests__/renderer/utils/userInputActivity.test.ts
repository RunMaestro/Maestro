import { afterEach, describe, expect, it } from 'vitest';
import {
	DEFAULT_INPUT_QUIET_MS,
	INPUT_HOLD_RECHECK_MS,
	resetUserInputActivity,
	setVoiceDictationActive,
	userInputHold,
} from '../../../renderer/utils/userInputActivity';
import { beginImeComposition, endImeComposition } from '../../helpers/ime';

afterEach(() => {
	resetUserInputActivity();
	endImeComposition();
	document.body.innerHTML = '';
});

function keystrokeAt(): number {
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
	return performance.now();
}

describe('userInputHold', () => {
	it('is free when nothing has been typed and focus holds no text', () => {
		expect(userInputHold()).toBeNull();
	});

	it('holds while a keystroke is recent, until the quiet time since it has passed', () => {
		const at = keystrokeAt();
		const hold = userInputHold({ now: at + 1000 });
		expect(hold?.reason).toBe('typing');
		expect(hold?.retryInMs).toBe(DEFAULT_INPUT_QUIET_MS - 1000);
		expect(userInputHold({ now: at + DEFAULT_INPUT_QUIET_MS, activeElement: null })).toBeNull();
	});

	it('counts a paste as typing (dictation apps paste their text)', () => {
		document.dispatchEvent(new Event('paste'));
		expect(userInputHold()?.reason).toBe('typing');
	});

	it('holds while an IME composition is open (macOS Dictation writes through one)', () => {
		beginImeComposition();
		expect(userInputHold()?.reason).toBe('composing');
		endImeComposition();
		expect(userInputHold()).toBeNull();
	});

	it("holds while Maestro's voice input listens, for as long as any source still does", () => {
		const first = {};
		const second = {};
		setVoiceDictationActive(first, true);
		setVoiceDictationActive(second, true);
		expect(userInputHold()).toEqual({ reason: 'dictating', retryInMs: INPUT_HOLD_RECHECK_MS });
		setVoiceDictationActive(first, false);
		expect(userInputHold()?.reason).toBe('dictating');
		setVoiceDictationActive(second, false);
		expect(userInputHold()).toBeNull();
	});

	it('holds while focus sits in a field with unsent text, through a long pause, and lifts once it is sent', () => {
		const field = document.createElement('textarea');
		document.body.appendChild(field);
		field.focus();
		field.value = 'half a thought';
		const later = performance.now() + 10 * 60_000;
		expect(userInputHold({ now: later })?.reason).toBe('draft');

		field.value = '   ';
		expect(userInputHold({ now: later })).toBeNull();
	});

	it('does not hold for unsent text in a field the user left', () => {
		const field = document.createElement('input');
		field.value = 'parked draft';
		document.body.appendChild(field);
		expect(userInputHold()).toBeNull();
	});
});
