/**
 * Multi-occurrence selection over plain text: the pure half of Cmd+D ("add the
 * next occurrence to the selection") and Cmd+Shift+D ("add the previous one").
 *
 * Two callers share it so the chords behave the same everywhere:
 * - `services/textFieldMultiSelection.ts` simulates several selections on a
 *   native `<textarea>` / `<input>`, which can only hold one.
 * - the CodeMirror editors (`markdownEditor/occurrenceKeymap.ts`), for the
 *   previous-occurrence command CodeMirror does not ship.
 *
 * Every function here is DOM-free. Ranges are half-open `[from, to)` UTF-16
 * offsets, the same units as `selectionStart` / `selectionEnd`.
 */

export interface TextRange {
	from: number;
	to: number;
}

export type OccurrenceDirection = 'next' | 'previous';

const WORD_CHAR = /[\p{L}\p{N}_]/u;

function isWordCharAt(text: string, index: number): boolean {
	return index >= 0 && index < text.length && WORD_CHAR.test(text[index]);
}

/** The word around `pos` (touching it on either side), or null when there is none. */
export function wordRangeAt(text: string, pos: number): TextRange | null {
	let from = pos;
	let to = pos;
	while (isWordCharAt(text, from - 1)) from--;
	while (isWordCharAt(text, to)) to++;
	return from === to ? null : { from, to };
}

/**
 * Whether `range` is exactly one whole word. A selection that is a whole word
 * matches only whole words, the way CodeMirror and VS Code do it: Cmd+D on
 * `id` skips the `id` inside `width`.
 */
export function isWholeWord(text: string, range: TextRange): boolean {
	const word = wordRangeAt(text, range.from);
	return word !== null && word.from === range.from && word.to === range.to;
}

function overlapsAny(from: number, to: number, taken: readonly TextRange[]): boolean {
	return taken.some((r) => from < r.to && to > r.from);
}

/**
 * The occurrence of `query` to add after (or before) `anchor`, wrapping around
 * the end (or start) of the text. Matches that overlap a range already in
 * `taken` are skipped, so once every occurrence is selected this returns null.
 */
export function findOccurrence(
	text: string,
	query: string,
	anchor: TextRange,
	taken: readonly TextRange[],
	direction: OccurrenceDirection,
	wholeWord: boolean
): TextRange | null {
	if (query === '') return null;
	const accept = (from: number): boolean => {
		const to = from + query.length;
		if (overlapsAny(from, to, taken)) return false;
		if (!wholeWord) return true;
		return !isWordCharAt(text, from - 1) && !isWordCharAt(text, to);
	};

	if (direction === 'next') {
		// Forward from the anchor to the end, then wrap from the start.
		for (const [start, limit] of [
			[anchor.to, text.length],
			[0, anchor.to],
		] as const) {
			let index = text.indexOf(query, start);
			while (index !== -1 && index < limit) {
				if (accept(index)) return { from: index, to: index + query.length };
				index = text.indexOf(query, index + 1);
			}
		}
		return null;
	}

	// Backward from the anchor to the start, then wrap from the end.
	for (const [start, floor] of [
		[anchor.from - query.length, 0],
		[text.length - query.length, anchor.from],
	] as const) {
		let pos = start;
		while (pos >= floor) {
			const index = text.lastIndexOf(query, pos);
			if (index < floor) break;
			if (accept(index)) return { from: index, to: index + query.length };
			pos = index - 1;
		}
	}
	return null;
}

/** Ranges sorted by position with duplicates dropped. */
export function normalizeRanges(ranges: readonly TextRange[]): TextRange[] {
	const sorted = [...ranges].sort((a, b) => a.from - b.from || a.to - b.to);
	return sorted.filter(
		(r, i) => i === 0 || r.from !== sorted[i - 1].from || r.to !== sorted[i - 1].to
	);
}

/** An edit applied at every range at once. */
export type MultiRangeEditKind =
	/** Replace each range with text: one string for all, or one per range (in position order). */
	| { kind: 'insert'; text: string | readonly string[] }
	/** Backspace: delete each selection, or the character before each caret. */
	| { kind: 'deleteBackward' }
	/** Forward delete: delete each selection, or the character after each caret. */
	| { kind: 'deleteForward' };

/**
 * One contiguous replacement that performs a multi-range edit, so the caller
 * can apply it in a single `execCommand('insertText')` (one undo step, one
 * `input` event). `carets` are where each range's caret lands afterwards, in
 * position order.
 */
export interface MultiRangeEditPlan {
	from: number;
	to: number;
	insert: string;
	carets: number[];
}

/** Length of the character that ends at `pos` (2 for a surrogate pair). */
function charLengthBefore(text: string, pos: number): number {
	if (pos <= 0) return 0;
	const low = text.charCodeAt(pos - 1);
	const high = pos >= 2 ? text.charCodeAt(pos - 2) : 0;
	return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? 2 : 1;
}

/** Length of the character that starts at `pos` (2 for a surrogate pair). */
function charLengthAfter(text: string, pos: number): number {
	if (pos >= text.length) return 0;
	const high = text.charCodeAt(pos);
	const low = text.charCodeAt(pos + 1);
	return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? 2 : 1;
}

/**
 * Plan `edit` at every range of `ranges` (sorted, non-overlapping). Returns
 * null when the edit changes nothing (Backspace with every caret at the start).
 */
export function planMultiRangeEdit(
	text: string,
	ranges: readonly TextRange[],
	edit: MultiRangeEditKind
): MultiRangeEditPlan | null {
	if (ranges.length === 0) return null;
	const spans = ranges.map((r, i) => {
		if (edit.kind === 'insert') {
			const insert = typeof edit.text === 'string' ? edit.text : (edit.text[i] ?? '');
			return { from: r.from, to: r.to, insert };
		}
		if (r.from !== r.to) return { from: r.from, to: r.to, insert: '' };
		if (edit.kind === 'deleteBackward') {
			return { from: r.from - charLengthBefore(text, r.from), to: r.to, insert: '' };
		}
		return { from: r.from, to: r.to + charLengthAfter(text, r.to), insert: '' };
	});

	// Adjacent carets can reach into each other (Backspace at 3 and 4); clamp
	// each span so it starts no earlier than the previous one ended.
	for (let i = 1; i < spans.length; i++) {
		if (spans[i].from < spans[i - 1].to) spans[i].from = spans[i - 1].to;
	}

	if (spans.every((s) => s.from === s.to && s.insert === '')) return null;

	const from = spans[0].from;
	const to = spans[spans.length - 1].to;
	let insert = '';
	const carets: number[] = [];
	let cursor = from;
	for (const span of spans) {
		insert += text.slice(cursor, span.from) + span.insert;
		carets.push(from + insert.length);
		cursor = span.to;
	}
	return { from, to, insert, carets };
}

/**
 * Arrow Left / Right at every range: a selection collapses to its start (Left)
 * or end (Right), a caret moves one character. Returns one caret per input
 * range, in the same order; carets that land together are NOT merged, so the
 * caller can still find where its primary went before normalizing.
 */
export function moveRangesHorizontally(
	text: string,
	ranges: readonly TextRange[],
	direction: 'left' | 'right'
): TextRange[] {
	return ranges.map((r) => {
		let pos: number;
		if (r.from !== r.to) pos = direction === 'left' ? r.from : r.to;
		else if (direction === 'left') pos = r.from - charLengthBefore(text, r.from);
		else pos = r.to + charLengthAfter(text, r.to);
		return { from: pos, to: pos };
	});
}

/**
 * The chords, in CodeMirror notation (`Mod` = Cmd on macOS, Ctrl elsewhere),
 * and the `FIXED_SHORTCUTS` ids they are tracked under for keyboard mastery.
 * One source for the native text fields and the CodeMirror editors.
 */
export const OCCURRENCE_CHORDS = {
	next: 'Mod-d',
	previous: 'Shift-Mod-d',
} as const;

export const OCCURRENCE_SHORTCUT_IDS = {
	next: 'editorSelectNextOccurrence',
	previous: 'editorSelectPreviousOccurrence',
} as const;

export type OccurrenceShortcutId = (typeof OCCURRENCE_SHORTCUT_IDS)[OccurrenceDirection];
