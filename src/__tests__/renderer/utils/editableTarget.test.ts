import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	isEditingTextTarget,
	isMacTextEditingChord,
	isTextEditingKey,
} from '../../../renderer/utils/editableTarget';

type Mods = Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>>;

function press(target: EventTarget, key: string, mods: Mods = {}) {
	return {
		key,
		ctrlKey: false,
		metaKey: false,
		altKey: false,
		shiftKey: false,
		...mods,
		target,
	};
}

describe('editableTarget', () => {
	const bridge = window.maestro as unknown as { platform: string };
	const originalPlatform = bridge.platform;
	const originalProcessPlatform = process.platform;
	const field = document.createElement('textarea');
	const plain = document.createElement('div');
	const editable = document.createElement('div');
	// jsdom does not implement isContentEditable; every browser returns a boolean.
	Object.defineProperty(plain, 'isContentEditable', { value: false });
	Object.defineProperty(editable, 'isContentEditable', { value: true });

	function setPlatform(platform: string) {
		bridge.platform = platform;
		Object.defineProperty(process, 'platform', { value: platform, configurable: true });
	}

	beforeEach(() => setPlatform('darwin'));
	afterEach(() => {
		bridge.platform = originalPlatform;
		Object.defineProperty(process, 'platform', {
			value: originalProcessPlatform,
			configurable: true,
		});
	});

	it('tells a text field from a plain element', () => {
		expect(isEditingTextTarget(field)).toBe(true);
		expect(isEditingTextTarget(editable)).toBe(true);
		expect(isEditingTextTarget(plain)).toBe(false);
		expect(isEditingTextTarget(null)).toBe(false);
	});

	it.each<[string, Mods]>([
		['ArrowUp', {}],
		['ArrowUp', { metaKey: true }],
		['ArrowDown', { altKey: true, shiftKey: true }],
		['ArrowLeft', { metaKey: true }],
		['ArrowRight', { metaKey: true, shiftKey: true }],
		['Backspace', { metaKey: true }],
		['Backspace', { altKey: true }],
		['Delete', {}],
		['Home', {}],
		['PageDown', {}],
	])('gives %s with %o to a focused field and to nothing else', (key, mods) => {
		expect(isTextEditingKey(press(field, key, mods))).toBe(true);
		expect(isTextEditingKey(press(plain, key, mods))).toBe(false);
	});

	it.each(['a', 'e', 'f', 'k', 'E'])(
		'treats Ctrl+%s in a field as editing on macOS only',
		(key) => {
			expect(isMacTextEditingChord(press(field, key, { ctrlKey: true }))).toBe(true);
			expect(isTextEditingKey(press(field, key, { ctrlKey: true }))).toBe(true);
			expect(isMacTextEditingChord(press(plain, key, { ctrlKey: true }))).toBe(false);

			setPlatform('linux');
			expect(isMacTextEditingChord(press(field, key, { ctrlKey: true }))).toBe(false);
		}
	);

	it('extends the selection with Ctrl+Shift only on the caret-movement letters', () => {
		const mods = { ctrlKey: true, shiftKey: true };
		expect(isMacTextEditingChord(press(field, 'E', mods))).toBe(true);
		expect(isMacTextEditingChord(press(field, 'K', mods))).toBe(false);
	});

	it.each<[string, Mods]>([
		['s', { metaKey: true }],
		['f', { metaKey: true }],
		['k', { metaKey: true }],
		['f', { ctrlKey: true, metaKey: true }],
		['r', { ctrlKey: true }],
	])('leaves the app chord %s with %o alone', (key, mods) => {
		expect(isTextEditingKey(press(field, key, mods))).toBe(false);
	});
});
