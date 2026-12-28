import type React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	IME_COMPOSITION_END_GRACE_MS,
	isImeComposing,
	resetImeCompositionTracking,
} from '../../../renderer/utils/ime';
import { beginImeComposition, endImeComposition } from '../../helpers/ime';

const CHROMIUM_COMPOSING = { nativeEvent: { isComposing: true } };
const SAFARI_229 = { keyCode: 229 };

function keyEvent(props: {
	key: string;
	keyCode?: number;
	nativeEvent?: { isComposing?: boolean };
}): React.KeyboardEvent {
	return {
		key: props.key,
		keyCode: props.keyCode ?? 0,
		nativeEvent: props.nativeEvent as unknown as KeyboardEvent,
	} as unknown as React.KeyboardEvent;
}

describe('isImeComposing', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		// Composition state is module-global. A test that ends a composition at a
		// mocked clock time (9000ms) must not leak it: once the real clock is back,
		// a run that happens to be ~9s in would read "just ended" in the next test.
		resetImeCompositionTracking();
	});

	it('trusts isComposing with or without a tracked composition', () => {
		expect(isImeComposing(keyEvent({ key: 'Enter', ...CHROMIUM_COMPOSING }))).toBe(true);
		expect(isImeComposing(keyEvent({ key: 'Escape', ...CHROMIUM_COMPOSING }))).toBe(true);
		expect(isImeComposing(keyEvent({ key: 'Enter', keyCode: 13 }))).toBe(false);
		expect(isImeComposing(keyEvent({ key: 'Enter' }))).toBe(false);
		expect(isImeComposing(keyEvent({ key: 'Escape', keyCode: 27 }))).toBe(false);
	});

	it('does not treat keyCode 229 as IME when no composition is in progress (iPadOS hardware keyboard)', () => {
		expect(isImeComposing(keyEvent({ key: 'Enter', ...SAFARI_229 }))).toBe(false);
		expect(isImeComposing(keyEvent({ key: 'Escape', ...SAFARI_229 }))).toBe(false);
	});

	it('treats keyCode 229 as IME while a composition is in progress', () => {
		beginImeComposition();
		expect(isImeComposing(keyEvent({ key: 'Enter', ...SAFARI_229 }))).toBe(true);
		expect(isImeComposing(keyEvent({ key: 'Escape', ...SAFARI_229 }))).toBe(true);
	});

	it('treats keyCode 229 as IME only within the grace window after compositionend (macOS Safari)', () => {
		const now = vi.spyOn(performance, 'now').mockReturnValue(5000);
		beginImeComposition();
		endImeComposition();

		now.mockReturnValue(5000 + IME_COMPOSITION_END_GRACE_MS);
		expect(isImeComposing(keyEvent({ key: 'Enter', ...SAFARI_229 }))).toBe(true);

		now.mockReturnValue(5000 + IME_COMPOSITION_END_GRACE_MS + 1);
		expect(isImeComposing(keyEvent({ key: 'Enter', ...SAFARI_229 }))).toBe(false);
	});

	it('tracks real composition events dispatched anywhere in the document', () => {
		const input = document.createElement('input');
		document.body.appendChild(input);
		try {
			input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
			expect(isImeComposing(keyEvent({ key: 'Enter', ...SAFARI_229 }))).toBe(true);

			const now = vi.spyOn(performance, 'now').mockReturnValue(9000);
			input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
			now.mockReturnValue(9000 + IME_COMPOSITION_END_GRACE_MS + 1);
			expect(isImeComposing(keyEvent({ key: 'Enter', ...SAFARI_229 }))).toBe(false);
		} finally {
			input.remove();
		}
	});

	it('supports native DOM KeyboardEvents as well', () => {
		const nativeComposing = new KeyboardEvent('keydown', { key: 'Escape' });
		Object.defineProperty(nativeComposing, 'isComposing', { value: true, configurable: true });
		expect(isImeComposing(nativeComposing)).toBe(true);

		const native229 = new KeyboardEvent('keydown', {
			key: 'Escape',
			keyCode: 229,
		} as KeyboardEventInit);
		expect(isImeComposing(native229)).toBe(false);
		beginImeComposition();
		expect(isImeComposing(native229)).toBe(true);

		const nativePlain = new KeyboardEvent('keydown', { key: 'Escape' });
		expect(isImeComposing(nativePlain)).toBe(false);
	});
});
