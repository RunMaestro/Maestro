import { describe, expect, it } from 'vitest';
import { previewHistoryStep } from '../../../../renderer/components/DocumentGraph/previewHistoryKeys';

const press = (key: string, modifiers: Partial<KeyboardEventInit> = {}) =>
	previewHistoryStep({ key, altKey: false, shiftKey: false, ...modifiers });

describe('previewHistoryStep', () => {
	it.each([
		['bare', {}],
		['Cmd', { metaKey: true }],
		['Ctrl', { ctrlKey: true }],
	])('walks the history on %s + Left/Right', (_label, modifiers) => {
		expect(press('ArrowLeft', modifiers)).toBe('back');
		expect(press('ArrowRight', modifiers)).toBe('forward');
	});

	it('leaves Alt and Shift chords alone', () => {
		expect(press('ArrowLeft', { altKey: true })).toBeNull();
		expect(press('ArrowRight', { shiftKey: true })).toBeNull();
		expect(press('ArrowLeft', { metaKey: true, shiftKey: true })).toBeNull();
	});

	it('ignores every other key', () => {
		expect(press('ArrowUp')).toBeNull();
		expect(press('[', { altKey: true })).toBeNull();
	});
});
