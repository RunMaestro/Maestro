/**
 * Cmd+D / Cmd+Shift+D in every native text field: select the next (previous)
 * occurrence of the selection as well, then type once to change them all.
 *
 * A `<textarea>` or `<input>` holds exactly one selection, so the extra ones
 * are simulated. The field keeps its single native selection on the most
 * recently added occurrence (the "primary"), the rest live here and are
 * painted by an overlay, and every edit is replayed at all of them as ONE
 * contiguous `execCommand('insertText')`. That keeps the native undo stack (one
 * Cmd+Z undoes the whole edit) and fires the ordinary `input` event, so a
 * React-controlled field updates exactly as if the user had typed.
 *
 * Scope rules:
 * - Cmd+D always belongs to a focused text field (a caret selects its word).
 * - Cmd+Shift+D belongs to a field only while it has selected text. With a
 *   bare caret it falls through to Git: View Diff, the chord's app-wide owner.
 * - Typing, Backspace, Delete, paste, cut, and Left / Right act on every
 *   range. Anything else (a click, Up / Down, Cmd+A, undo, IME composition,
 *   blur) drops back to the single native selection.
 * - Escape with several ranges collapses them to one and goes no further, so
 *   it cannot also close the modal the field sits in. The same holds for a
 *   CodeMirror editor holding several selections.
 *
 * The CodeMirror editors run the same chords through their own selection model
 * (`components/FilePreview/markdownEditor/occurrenceKeymap.ts`); both share the
 * pure engine in `utils/occurrenceSelection.ts`.
 */

import { EditorView } from '@codemirror/view';
import { matchesModChord } from '../utils/modChord';
import {
	OCCURRENCE_CHORDS,
	OCCURRENCE_SHORTCUT_IDS,
	findOccurrence,
	isWholeWord,
	moveRangesHorizontally,
	normalizeRanges,
	planMultiRangeEdit,
	wordRangeAt,
	type MultiRangeEditKind,
	type OccurrenceDirection,
	type TextRange,
} from '../utils/occurrenceSelection';
import { measureFieldRanges, type TextField } from '../utils/textFieldMirror';
import { insertTextIntoField } from '../utils/pasteText';
import { trackShortcutUsage } from '../utils/shortcutTracking';

/** `<input>` types whose selection can be read and set (`setSelectionRange`). */
const SELECTABLE_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel']);

/** Keys that move the caret in ways the simulated ranges cannot follow. */
const NAVIGATION_KEYS = new Set([
	'ArrowUp',
	'ArrowDown',
	'ArrowLeft',
	'ArrowRight',
	'Home',
	'End',
	'PageUp',
	'PageDown',
]);

/** Cmd/Ctrl chords that rewrite the field or its selection wholesale. */
const SELECTION_RESET_CHORD_KEYS = new Set(['a', 'z', 'y']);

const OVERLAY_Z_INDEX = '2147483000';
const RANGE_FILL = 'color-mix(in srgb, var(--accent-color, #9146ff) 35%, transparent)';

/** The field a keystroke or edit lands in, when multi-selection can work there. */
export function asMultiSelectField(target: EventTarget | null): TextField | null {
	if (target instanceof HTMLTextAreaElement) {
		return target.readOnly || target.disabled ? null : target;
	}
	if (target instanceof HTMLInputElement) {
		const type = (target.getAttribute('type') || 'text').toLowerCase();
		if (!SELECTABLE_INPUT_TYPES.has(type)) return null;
		return target.readOnly || target.disabled ? null : target;
	}
	return null;
}

/** The input a `beforeinput` event asks for, as a multi-range edit, or null when unsupported. */
function editForInput(event: InputEvent): MultiRangeEditKind | null {
	if (event.isComposing) return null;
	switch (event.inputType) {
		case 'insertText':
			return { kind: 'insert', text: event.data ?? '' };
		case 'insertLineBreak':
		case 'insertParagraph':
			return { kind: 'insert', text: '\n' };
		case 'deleteContentBackward':
			return { kind: 'deleteBackward' };
		case 'deleteContentForward':
			return { kind: 'deleteForward' };
		default:
			// Spellcheck replacements, word / line deletes, drops, undo, IME:
			// none of these map onto every range, so they collapse to one.
			return null;
	}
}

/**
 * Escape on a CodeMirror editor that holds several selections: collapse them
 * to the main one (what CodeMirror's own Escape does) and report that the key
 * was used, so the layer stack does not also close the surrounding modal.
 */
function collapseCodeMirrorSelections(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	const view = EditorView.findFromDOM(target);
	if (!view || view.state.selection.ranges.length < 2) return false;
	view.dispatch({ selection: view.state.selection.asSingle(), scrollIntoView: true });
	return true;
}

/**
 * Claim `event`. `stopImmediatePropagation`, not `stopPropagation`: the layer
 * stack's Escape handler and several modals listen on `window` in the capture
 * phase too, and only the immediate form keeps later listeners on the SAME
 * target from running.
 */
function consume(event: Event): void {
	event.preventDefault();
	event.stopImmediatePropagation();
}

interface MultiSelection {
	field: TextField;
	/** Sorted and non-overlapping. */
	ranges: TextRange[];
	/** Index of the range the field's native selection holds. */
	primary: number;
	/** Match whole words only (the first selection was exactly one word). */
	wholeWord: boolean;
	/** The field's value as of the last edit this controller made. */
	value: string;
}

/**
 * Install the controller on `win`. Call once, before React mounts: its
 * capture-phase keydown listener must be registered ahead of the layer stack's
 * Escape handler. Returns the uninstaller.
 */
export function installTextFieldMultiSelection(win: Window = window): () => void {
	const doc = win.document;
	let session: MultiSelection | null = null;
	let applying = false;
	let overlay: HTMLDivElement | null = null;
	let resizeObserver: ResizeObserver | null = null;
	let paintFrame = 0;
	let checkFrame = 0;

	const primaryOf = (s: MultiSelection): TextRange => s.ranges[s.primary];

	/** The session still describes what is on screen. */
	const isLive = (s: MultiSelection): boolean => {
		const primary = primaryOf(s);
		return (
			s.field.isConnected &&
			doc.activeElement === s.field &&
			s.field.value === s.value &&
			s.field.selectionStart === primary.from &&
			s.field.selectionEnd === primary.to
		);
	};

	const clear = (): void => {
		session = null;
		overlay?.remove();
		overlay = null;
		resizeObserver?.disconnect();
		resizeObserver = null;
		win.cancelAnimationFrame(paintFrame);
		win.cancelAnimationFrame(checkFrame);
	};

	const paint = (): void => {
		const s = session;
		if (!s || s.ranges.length < 2) {
			overlay?.remove();
			overlay = null;
			return;
		}
		const { field } = s;
		const rects = measureFieldRanges(field, s.ranges);
		const box = field.getBoundingClientRect();
		if (!overlay) {
			overlay = doc.createElement('div');
			overlay.setAttribute('aria-hidden', 'true');
			overlay.dataset.textFieldMultiSelection = '';
			Object.assign(overlay.style, {
				position: 'fixed',
				pointerEvents: 'none',
				overflow: 'hidden',
				zIndex: OVERLAY_Z_INDEX,
			});
			doc.body.appendChild(overlay);
		}
		Object.assign(overlay.style, {
			left: `${box.left + field.clientLeft}px`,
			top: `${box.top + field.clientTop}px`,
			width: `${field.clientWidth}px`,
			height: `${field.clientHeight}px`,
		});
		const caretColor = win.getComputedStyle(field).color;
		const marks: HTMLDivElement[] = [];
		rects.forEach((list, index) => {
			// The browser already draws the primary range.
			if (index === s.primary) return;
			for (const rect of list) {
				const mark = doc.createElement('div');
				const isCaret = rect.width === 0;
				Object.assign(mark.style, {
					position: 'absolute',
					left: `${rect.left - field.scrollLeft - (isCaret ? 1 : 0)}px`,
					top: `${rect.top - field.scrollTop}px`,
					width: isCaret ? '2px' : `${rect.width}px`,
					height: `${rect.height}px`,
					background: isCaret ? caretColor : RANGE_FILL,
					borderRadius: isCaret ? '1px' : '2px',
				});
				marks.push(mark);
			}
		});
		overlay.replaceChildren(...marks);
	};

	const schedulePaint = (): void => {
		win.cancelAnimationFrame(paintFrame);
		paintFrame = win.requestAnimationFrame(paint);
	};

	/**
	 * After a key the controller did not handle, confirm the field still holds
	 * what the session thinks (Enter may have sent and emptied the composer, a
	 * modal may have closed under it); drop the session when it does not.
	 */
	const scheduleCheck = (): void => {
		win.cancelAnimationFrame(checkFrame);
		checkFrame = win.requestAnimationFrame(() => {
			if (session && !isLive(session)) clear();
		});
	};

	/** Scroll the field so the primary range is visible. */
	const revealPrimary = (s: MultiSelection): void => {
		const [rect] = measureFieldRanges(s.field, [primaryOf(s)])[0] ?? [];
		if (!rect) return;
		const { field } = s;
		if (rect.top < field.scrollTop) field.scrollTop = rect.top;
		else if (rect.top + rect.height > field.scrollTop + field.clientHeight) {
			field.scrollTop = rect.top + rect.height - field.clientHeight;
		}
		if (rect.left < field.scrollLeft) field.scrollLeft = rect.left;
		else if (rect.left + rect.width > field.scrollLeft + field.clientWidth) {
			field.scrollLeft = rect.left + rect.width - field.clientWidth;
		}
	};

	/** Make `s` the session and put the field's native selection on its primary. */
	const commit = (s: MultiSelection): void => {
		if (session?.field !== s.field) {
			resizeObserver?.disconnect();
			resizeObserver = null;
			if (typeof ResizeObserver !== 'undefined') {
				resizeObserver = new ResizeObserver(schedulePaint);
				resizeObserver.observe(s.field);
			}
		}
		session = s;
		const primary = primaryOf(s);
		s.field.setSelectionRange(primary.from, primary.to);
		revealPrimary(s);
		paint();
	};

	const addOccurrence = (field: TextField, direction: OccurrenceDirection): void => {
		const value = field.value;
		let s = session && session.field === field && isLive(session) ? session : null;
		if (!s) {
			const from = field.selectionStart ?? 0;
			const to = field.selectionEnd ?? from;
			if (from === to) {
				// A bare caret: the first press selects the word under it.
				const word = wordRangeAt(value, from);
				if (word) field.setSelectionRange(word.from, word.to);
				return;
			}
			s = {
				field,
				ranges: [{ from, to }],
				primary: 0,
				wholeWord: isWholeWord(value, { from, to }),
				value,
			};
		}
		const query = value.slice(s.ranges[0].from, s.ranges[0].to);
		const found = findOccurrence(value, query, primaryOf(s), s.ranges, direction, s.wholeWord);
		if (!found) return;
		const ranges = normalizeRanges([...s.ranges, found]);
		commit({
			...s,
			ranges,
			primary: ranges.findIndex((r) => r.from === found.from && r.to === found.to),
		});
	};

	/** Apply `edit` at every range of the live session. */
	const applyEdit = (s: MultiSelection, edit: MultiRangeEditKind): void => {
		const plan = planMultiRangeEdit(s.value, s.ranges, edit);
		if (!plan) return;
		const expected = s.value.slice(0, plan.from) + plan.insert + s.value.slice(plan.to);
		const primaryCaret = plan.carets[s.primary];
		applying = true;
		try {
			s.field.setSelectionRange(plan.from, plan.to);
			insertTextIntoField(s.field, plan.insert);
		} finally {
			applying = false;
		}
		// The field rewrote the input (maxlength, a newline in an <input>): the
		// planned carets no longer line up, so fall back to its own selection.
		if (s.field.value !== expected) {
			clear();
			return;
		}
		const ranges = normalizeRanges(plan.carets.map((pos) => ({ from: pos, to: pos })));
		commit({
			...s,
			ranges,
			primary: ranges.findIndex((r) => r.from === primaryCaret),
			value: expected,
		});
	};

	/** The live session on `target`, or null (dropping a stale one). */
	const liveSessionFor = (target: EventTarget | null): MultiSelection | null => {
		if (!session || target !== session.field) return null;
		if (!isLive(session)) {
			clear();
			return null;
		}
		return session;
	};

	const onKeyDown = (event: KeyboardEvent): void => {
		if (event.key === 'Escape' && collapseCodeMirrorSelections(event.target)) {
			consume(event);
			return;
		}
		const field = asMultiSelectField(event.target);
		if (!field) return;

		for (const direction of ['next', 'previous'] as const) {
			if (!matchesModChord(event, OCCURRENCE_CHORDS[direction])) continue;
			// With nothing selected, Cmd+Shift+D stays Git: View Diff.
			if (direction === 'previous' && field.selectionStart === field.selectionEnd) return;
			consume(event);
			addOccurrence(field, direction);
			trackShortcutUsage(OCCURRENCE_SHORTCUT_IDS[direction]);
			return;
		}

		const s = liveSessionFor(field);
		if (!s) return;
		const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
		if (event.isComposing) {
			clear();
		} else if (event.key === 'Escape' && plain) {
			// The native selection is already the primary; drop the rest. A lone
			// caret left by Left / Right merging lets Escape through to its owner.
			if (s.ranges.length > 1) consume(event);
			clear();
		} else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && plain) {
			consume(event);
			const moved = moveRangesHorizontally(
				s.value,
				s.ranges,
				event.key === 'ArrowLeft' ? 'left' : 'right'
			);
			const primaryCaret = moved[s.primary].from;
			const ranges = normalizeRanges(moved);
			commit({ ...s, ranges, primary: ranges.findIndex((r) => r.from === primaryCaret) });
		} else if (
			NAVIGATION_KEYS.has(event.key) ||
			((event.metaKey || event.ctrlKey) && SELECTION_RESET_CHORD_KEYS.has(event.key.toLowerCase()))
		) {
			clear();
		} else {
			scheduleCheck();
		}
	};

	const onBeforeInput = (event: Event): void => {
		if (applying) return;
		const s = liveSessionFor(event.target);
		if (!s) return;
		const edit = editForInput(event as InputEvent);
		if (!edit) {
			clear();
			return;
		}
		event.preventDefault();
		applyEdit(s, edit);
	};

	const selectedTexts = (s: MultiSelection): string[] =>
		s.ranges.map((r) => s.value.slice(r.from, r.to));

	const onCopy = (event: ClipboardEvent): void => {
		const s = liveSessionFor(event.target);
		if (!s || !event.clipboardData || s.ranges.every((r) => r.from === r.to)) return;
		event.clipboardData.setData('text/plain', selectedTexts(s).join('\n'));
		event.preventDefault();
	};

	const onCut = (event: ClipboardEvent): void => {
		const s = liveSessionFor(event.target);
		if (!s || !event.clipboardData || s.ranges.every((r) => r.from === r.to)) return;
		event.clipboardData.setData('text/plain', selectedTexts(s).join('\n'));
		event.preventDefault();
		applyEdit(s, { kind: 'insert', text: '' });
	};

	const onPaste = (event: ClipboardEvent): void => {
		const s = liveSessionFor(event.target);
		const text = event.clipboardData?.getData('text/plain');
		// No text (an image paste): leave it to the field's own handler.
		if (!s || !text) return;
		consume(event);
		// One line per range, as a multi-range cut produces, pastes one each.
		const lines = text.split(/\r?\n/);
		applyEdit(s, {
			kind: 'insert',
			text: lines.length === s.ranges.length ? lines : text,
		});
	};

	const onPointerDown = (): void => {
		if (session) clear();
	};

	const onFocusOut = (event: FocusEvent): void => {
		if (session && event.target === session.field) clear();
	};

	const onSelectionChange = (): void => {
		if (session && !applying && !isLive(session)) clear();
	};

	const onScroll = (event: Event): void => {
		if (session && event.target === session.field) schedulePaint();
	};

	const onResize = (): void => {
		if (session) schedulePaint();
	};

	const listeners: Array<[EventTarget, string, EventListener, AddEventListenerOptions]> = [
		[win, 'keydown', onKeyDown as EventListener, { capture: true }],
		[win, 'beforeinput', onBeforeInput, { capture: true }],
		[win, 'copy', onCopy as EventListener, { capture: true }],
		[win, 'cut', onCut as EventListener, { capture: true }],
		[win, 'paste', onPaste as EventListener, { capture: true }],
		[win, 'mousedown', onPointerDown, { capture: true }],
		[win, 'focusout', onFocusOut as EventListener, { capture: true }],
		[win, 'scroll', onScroll, { capture: true, passive: true }],
		[win, 'resize', onResize, { passive: true }],
		[doc, 'selectionchange', onSelectionChange, {}],
	];
	for (const [target, type, listener, options] of listeners) {
		target.addEventListener(type, listener, options);
	}
	return () => {
		clear();
		for (const [target, type, listener, options] of listeners) {
			target.removeEventListener(type, listener, options);
		}
	};
}
