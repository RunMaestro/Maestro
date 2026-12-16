/**
 * Tests for Cmd+D / Cmd+Shift+D in the CodeMirror editors
 * (markdownEditor/occurrenceKeymap.ts), wired into every writable editor by
 * `buildEditorExtensions`. jsdom gives CodeMirror an empty
 * `navigator.platform`, so CM treats `Mod` as Ctrl; the platform is pinned to
 * linux so Maestro's own `isMacOS()` agrees with it.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

const trackShortcutUsage = vi.hoisted(() => vi.fn());
vi.mock('../../../../renderer/utils/shortcutTracking', () => ({ trackShortcutUsage }));

import { buildEditorExtensions } from '../../../../renderer/components/FilePreview/markdownEditor/extensions';
import { selectPreviousOccurrence } from '../../../../renderer/components/FilePreview/markdownEditor/occurrenceKeymap';
import { FIXED_SHORTCUTS } from '../../../../renderer/constants/shortcuts';
import { OCCURRENCE_SHORTCUT_IDS } from '../../../../renderer/utils/occurrenceSelection';

const proc = (globalThis as unknown as { process: { platform: string } }).process;
const originalPlatform = proc.platform;
beforeAll(() => {
	Object.defineProperty(proc, 'platform', { value: 'linux', configurable: true });
});
afterAll(() => {
	Object.defineProperty(proc, 'platform', { value: originalPlatform, configurable: true });
});

/** A prose editor: no code-editing set, so this is what Auto Run and Memory get. */
function mount(doc: string, from: number, to: number): EditorView {
	const parent = document.createElement('div');
	document.body.appendChild(parent);
	const state = EditorState.create({
		doc,
		selection: EditorSelection.single(from, to),
		extensions: buildEditorExtensions({ wrap: true, showLineNumbers: false, spellCheck: false }),
	});
	return new EditorView({ state, parent });
}

function press(view: EditorView, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
	const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
	view.contentDOM.dispatchEvent(event);
	return event;
}

const rangesOf = (view: EditorView) => view.state.selection.ranges.map((r) => [r.from, r.to]);

describe('occurrence chords in a prose editor', () => {
	it('Ctrl+D selects the word under a caret, then adds the next occurrence', () => {
		const view = mount('foo bar foo', 1, 1);

		press(view, 'd', { ctrlKey: true });
		expect(rangesOf(view)).toEqual([[0, 3]]);

		press(view, 'd', { ctrlKey: true });
		expect(rangesOf(view)).toEqual([
			[0, 3],
			[8, 11],
		]);
		expect(trackShortcutUsage).toHaveBeenCalledWith(OCCURRENCE_SHORTCUT_IDS.next);
		view.destroy();
	});

	it('Ctrl+Shift+D adds the previous occurrence and keeps the chord from the window', () => {
		const view = mount('foo bar foo baz foo', 16, 19);
		const reachedWindow = vi.fn();
		window.addEventListener('keydown', reachedWindow);

		press(view, 'D', { ctrlKey: true, shiftKey: true, keyCode: 68 });

		window.removeEventListener('keydown', reachedWindow);
		expect(rangesOf(view)).toEqual([
			[8, 11],
			[16, 19],
		]);
		expect(reachedWindow).not.toHaveBeenCalled();
		expect(trackShortcutUsage).toHaveBeenCalledWith(OCCURRENCE_SHORTCUT_IDS.previous);
		view.destroy();
	});

	it('Ctrl+Shift+D with a bare caret reaches the window (Git: View Diff)', () => {
		const view = mount('foo bar foo', 1, 1);
		const reachedWindow = vi.fn();
		window.addEventListener('keydown', reachedWindow);

		press(view, 'D', { ctrlKey: true, shiftKey: true, keyCode: 68 });

		window.removeEventListener('keydown', reachedWindow);
		expect(rangesOf(view)).toEqual([[1, 1]]);
		expect(reachedWindow).toHaveBeenCalledTimes(1);
		view.destroy();
	});

	it('typing replaces every selected occurrence at once', () => {
		const view = mount('foo bar foo', 0, 3);
		press(view, 'd', { ctrlKey: true });

		view.dispatch(view.state.replaceSelection('qux'));

		expect(view.state.doc.toString()).toBe('qux bar qux');
		view.destroy();
	});
});

describe('selectPreviousOccurrence', () => {
	it('matches whole words when the selection is exactly one word', () => {
		const view = mount('id width id', 9, 11);
		expect(selectPreviousOccurrence(view)).toBe(true);
		expect(rangesOf(view)).toEqual([
			[0, 2],
			[9, 11],
		]);
		view.destroy();
	});

	it('returns false with a bare caret or when every occurrence is selected', () => {
		const caret = mount('foo foo', 1, 1);
		expect(selectPreviousOccurrence(caret)).toBe(false);
		caret.destroy();

		const view = mount('foo foo', 4, 7);
		expect(selectPreviousOccurrence(view)).toBe(true);
		expect(selectPreviousOccurrence(view)).toBe(false);
		view.destroy();
	});
});

describe('shortcut registry', () => {
	it('lists both occurrence chords as FIXED shortcuts, for keyboard mastery', () => {
		for (const id of Object.values(OCCURRENCE_SHORTCUT_IDS)) {
			expect(FIXED_SHORTCUTS[id], `${id} missing from FIXED_SHORTCUTS`).toBeDefined();
		}
		expect(FIXED_SHORTCUTS[OCCURRENCE_SHORTCUT_IDS.previous].keys).toEqual(['Meta', 'Shift', 'd']);
	});
});
