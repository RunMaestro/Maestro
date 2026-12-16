/**
 * Tests for Cmd+D / Cmd+Shift+D in native text fields
 * (services/textFieldMultiSelection.ts). jsdom has no `beforeinput` from real
 * typing, so edits are driven by dispatching the `beforeinput` events Chromium
 * would send. The platform is pinned to linux, so the chords are Ctrl+D and
 * Ctrl+Shift+D.
 */

import {
	describe,
	it,
	expect,
	vi,
	beforeAll,
	afterAll,
	beforeEach,
	afterEach,
	type Mock,
} from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

const trackShortcutUsage = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/utils/shortcutTracking', () => ({ trackShortcutUsage }));

import {
	asMultiSelectField,
	installTextFieldMultiSelection,
} from '../../../renderer/services/textFieldMultiSelection';

const proc = (globalThis as unknown as { process: { platform: string } }).process;
const originalPlatform = proc.platform;
beforeAll(() => {
	Object.defineProperty(proc, 'platform', { value: 'linux', configurable: true });
});
afterAll(() => {
	Object.defineProperty(proc, 'platform', { value: originalPlatform, configurable: true });
});

let uninstall: () => void;
let field: HTMLTextAreaElement;
let reachedWindow: Mock<(event: Event) => void>;
let inputEvents: Mock<(event: Event) => void>;

beforeEach(() => {
	uninstall = installTextFieldMultiSelection(window);
	field = document.createElement('textarea');
	document.body.appendChild(field);
	reachedWindow = vi.fn<(event: Event) => void>();
	window.addEventListener('keydown', reachedWindow);
	inputEvents = vi.fn<(event: Event) => void>();
	field.addEventListener('input', inputEvents);
	trackShortcutUsage.mockClear();
});

afterEach(() => {
	window.removeEventListener('keydown', reachedWindow);
	uninstall();
	document.body.replaceChildren();
});

function setUp(value: string, from: number, to = from): void {
	field.value = value;
	field.focus();
	field.setSelectionRange(from, to);
}

function key(
	key: string,
	init: KeyboardEventInit = {},
	target: EventTarget = field
): KeyboardEvent {
	const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
	target.dispatchEvent(event);
	return event;
}

const next = () => key('d', { ctrlKey: true });
const previous = () => key('D', { ctrlKey: true, shiftKey: true });

function beforeInput(inputType: string, data: string | null = null): InputEvent {
	const event = new InputEvent('beforeinput', {
		inputType,
		data,
		bubbles: true,
		cancelable: true,
	});
	field.dispatchEvent(event);
	return event;
}

function clipboard(
	type: 'copy' | 'cut' | 'paste',
	text = ''
): { event: Event; data: Map<string, string> } {
	const data = new Map<string, string>([['text/plain', text]]);
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, 'clipboardData', {
		value: {
			getData: (format: string) => data.get(format) ?? '',
			setData: (format: string, value: string) => data.set(format, value),
		},
	});
	field.dispatchEvent(event);
	return { event, data };
}

const selection = () => [field.selectionStart, field.selectionEnd];

describe('asMultiSelectField', () => {
	it('accepts textareas and text-like inputs, never passwords or read-only fields', () => {
		const input = (type?: string) => {
			const el = document.createElement('input');
			if (type) el.setAttribute('type', type);
			return el;
		};
		expect(asMultiSelectField(document.createElement('textarea'))).not.toBeNull();
		expect(asMultiSelectField(input())).not.toBeNull();
		expect(asMultiSelectField(input('search'))).not.toBeNull();
		expect(asMultiSelectField(input('password'))).toBeNull();
		expect(asMultiSelectField(input('number'))).toBeNull();
		const readOnly = document.createElement('textarea');
		readOnly.readOnly = true;
		expect(asMultiSelectField(readOnly)).toBeNull();
		expect(asMultiSelectField(document.createElement('div'))).toBeNull();
	});
});

describe('Ctrl+D', () => {
	it('selects the word under a bare caret first', () => {
		setUp('foo bar foo', 1);
		const event = next();
		expect(event.defaultPrevented).toBe(true);
		expect(reachedWindow).not.toHaveBeenCalled();
		expect(selection()).toEqual([0, 3]);
	});

	it('adds the next occurrence and moves the native selection onto it', () => {
		setUp('foo bar foo', 0, 3);
		next();
		expect(selection()).toEqual([8, 11]);
		expect(trackShortcutUsage).toHaveBeenCalledWith('editorSelectNextOccurrence');
	});

	it('then replaces every occurrence with one typed edit', () => {
		setUp('foo bar foo', 0, 3);
		next();

		const event = beforeInput('insertText', 'q');

		expect(event.defaultPrevented).toBe(true);
		expect(field.value).toBe('q bar q');
		expect(selection()).toEqual([7, 7]);
		expect(inputEvents).toHaveBeenCalledTimes(1);

		beforeInput('insertText', 'x');
		expect(field.value).toBe('qx bar qx');
	});

	it('Backspace and forward delete act at every caret', () => {
		setUp('foo bar foo', 0, 3);
		next();
		beforeInput('insertText', 'ab');
		beforeInput('deleteContentBackward');
		expect(field.value).toBe('a bar a');
		beforeInput('insertText', 'c');
		expect(field.value).toBe('ac bar ac');
	});

	it('Left and Right move every caret', () => {
		setUp('foo bar foo', 0, 3);
		next();
		const event = key('ArrowLeft');
		expect(event.defaultPrevented).toBe(true);
		beforeInput('insertText', '_');
		expect(field.value).toBe('_foo bar _foo');
	});

	it('leaves password fields alone', () => {
		const password = document.createElement('input');
		password.type = 'password';
		document.body.appendChild(password);
		password.focus();
		const event = key('d', { ctrlKey: true }, password);
		expect(event.defaultPrevented).toBe(false);
		expect(reachedWindow).toHaveBeenCalledTimes(1);
	});
});

describe('Ctrl+Shift+D', () => {
	it('adds the previous occurrence while text is selected, and keeps it from the window', () => {
		setUp('foo bar foo baz foo', 16, 19);
		const event = previous();
		expect(event.defaultPrevented).toBe(true);
		expect(reachedWindow).not.toHaveBeenCalled();
		expect(selection()).toEqual([8, 11]);
		expect(trackShortcutUsage).toHaveBeenCalledWith('editorSelectPreviousOccurrence');

		beforeInput('insertText', 'z');
		expect(field.value).toBe('foo bar z baz z');
	});

	it('stays Git: View Diff with a bare caret', () => {
		setUp('foo bar foo', 1);
		const event = previous();
		expect(event.defaultPrevented).toBe(false);
		expect(reachedWindow).toHaveBeenCalledTimes(1);
		expect(selection()).toEqual([1, 1]);
	});
});

describe('leaving multi-selection', () => {
	it('Escape collapses to one selection and does not reach the window (or a modal)', () => {
		setUp('foo bar foo', 0, 3);
		next();
		const escape = key('Escape');
		expect(escape.defaultPrevented).toBe(true);
		expect(reachedWindow).not.toHaveBeenCalled();

		const typed = beforeInput('insertText', 'q');
		expect(typed.defaultPrevented).toBe(false);
	});

	it('Escape never reaches a window capture listener added later (the layer stack)', () => {
		const layerStack = vi.fn<(event: Event) => void>();
		window.addEventListener('keydown', layerStack, { capture: true });
		setUp('foo bar foo', 0, 3);
		next();
		key('Escape');
		window.removeEventListener('keydown', layerStack, { capture: true });
		expect(layerStack).not.toHaveBeenCalled();
	});

	it('Escape with no multi-selection passes through', () => {
		setUp('foo bar foo', 0, 3);
		const escape = key('Escape');
		expect(escape.defaultPrevented).toBe(false);
		expect(reachedWindow).toHaveBeenCalledTimes(1);
	});

	it('a click, Up/Down, or Ctrl+A drops back to the native selection', () => {
		for (const leave of [
			() => window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
			() => key('ArrowDown'),
			() => key('a', { ctrlKey: true }),
		]) {
			setUp('foo bar foo', 0, 3);
			next();
			leave();
			expect(beforeInput('insertText', 'q').defaultPrevented).toBe(false);
		}
	});

	it('an input it cannot replay at every range (a word delete, IME) collapses instead', () => {
		setUp('foo bar foo', 0, 3);
		next();
		expect(beforeInput('deleteWordBackward').defaultPrevented).toBe(false);
		expect(beforeInput('insertText', 'q').defaultPrevented).toBe(false);
	});

	it('a value changed underneath (the composer sent) ends the session', () => {
		setUp('foo bar foo', 0, 3);
		next();
		field.value = '';
		expect(beforeInput('insertText', 'q').defaultPrevented).toBe(false);
	});
});

describe('clipboard', () => {
	it('copy puts one occurrence per line on the clipboard', () => {
		setUp('foo bar foo', 0, 3);
		next();
		const { event, data } = clipboard('copy');
		expect(event.defaultPrevented).toBe(true);
		expect(data.get('text/plain')).toBe('foo\nfoo');
	});

	it('cut copies and deletes every occurrence', () => {
		setUp('foo bar foo', 0, 3);
		next();
		const { data } = clipboard('cut');
		expect(data.get('text/plain')).toBe('foo\nfoo');
		expect(field.value).toBe(' bar ');
	});

	it('paste puts the same text everywhere, or one line each when the counts match', () => {
		setUp('foo bar foo', 0, 3);
		next();
		clipboard('paste', 'x');
		expect(field.value).toBe('x bar x');

		setUp('foo bar foo', 0, 3);
		next();
		clipboard('paste', 'one\ntwo');
		expect(field.value).toBe('one bar two');
	});

	it('leaves an image paste (no text) to the field', () => {
		setUp('foo bar foo', 0, 3);
		next();
		expect(clipboard('paste', '').event.defaultPrevented).toBe(false);
	});
});

describe('CodeMirror Escape', () => {
	it('collapses several selections before the layer stack can close a modal', () => {
		const parent = document.createElement('div');
		document.body.appendChild(parent);
		const view = new EditorView({
			parent,
			state: EditorState.create({
				doc: 'foo foo',
				selection: EditorSelection.create([
					EditorSelection.range(0, 3),
					EditorSelection.range(4, 7),
				]),
				extensions: EditorState.allowMultipleSelections.of(true),
			}),
		});

		const escape = key('Escape', {}, view.contentDOM);

		expect(escape.defaultPrevented).toBe(true);
		expect(reachedWindow).not.toHaveBeenCalled();
		expect(view.state.selection.ranges).toHaveLength(1);
		view.destroy();
	});
});
