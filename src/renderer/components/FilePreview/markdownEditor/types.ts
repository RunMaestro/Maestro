import type { Extension } from '@codemirror/state';
import type { Theme } from '../../../constants/themes';
import type { CompletionActivation, CodeEditorShortcutId } from './codeEditing';
import type { CommentSlotElementCallback, CommentSlotsPayload } from './commentSlots';
import type { ProblemRange } from './problemMark';

/** The main selection, with its 1-based line span. */
export interface EditorSelectionDetails {
	text: string;
	from: number;
	to: number;
	startLine: number;
	endLine: number;
}

/** One replacement, in document offsets of the text BEFORE any of them apply. */
export interface EditorTextChange {
	from: number;
	to: number;
	insert: string;
}

/**
 * Imperative handle exposed by `MarkdownEditor`.
 *
 * The shape is dictated by what FilePreview used to do directly against the
 * raw `<textarea>` it replaces: focus, scroll-percent sync between preview
 * and edit modes, deep-link "jump to line N", and search-driven selection.
 * Everything below is what those call sites need to keep working - there's
 * no extra surface area for hypothetical future consumers.
 */
export interface MarkdownEditorHandle {
	focus(): void;
	/**
	 * Logical-line based jump used by `maestro://file/...#L<n>` deep links and
	 * the preview ⇄ edit toggle. By default the target line is also selected
	 * (deep-link behavior); pass `{ select: false }` to scroll the line to the
	 * top without disturbing the cursor (used when syncing from the preview).
	 */
	scrollToLine(line: number, opts?: { select?: boolean }): void;
	/** 1-based source line currently at the top of the editor viewport. */
	getTopLine(): number;
	/** Vertical scroll percent (0..1) of the editor's scroller. */
	getScrollPercent(): number;
	setScrollPercent(percent: number): void;
	/** Set the editor selection to [from, to) and optionally reveal it. */
	setSelection(from: number, to: number, scrollIntoView?: boolean): void;
	/** Character offset of the cursor (the selection head). */
	getCaret(): number;
	/**
	 * The main selection as character offsets. `from === to` when there is only
	 * a caret. This is the CM6 answer to `selectionStart` / `selectionEnd` for
	 * hosts that rewrite a range (tab insert, list continuation, paste).
	 */
	getSelectionRange(): { from: number; to: number };
	/** Raw scroll offset of the editor's scroller, in px. */
	getScrollTop(): number;
	setScrollTop(px: number): void;
	/**
	 * Where `pos` sits on screen, in the coordinate space of the editor's own
	 * host element. `top` is the BOTTOM of that line plus a small gap, so a
	 * popup placed there hangs under the caret instead of over it.
	 *
	 * Null before mount, or when the position is scrolled out of view and CM6
	 * therefore has no coordinates for it.
	 */
	coordsAtPos(pos: number): { top: number; left: number } | null;
	/** Replace [from, to) with `text` and leave the cursor after the insert. */
	replaceRange(from: number, to: number, text: string): void;
	/**
	 * Apply several replacements as ONE transaction, so a single undo reverts
	 * them all (find-and-replace "Replace All"). Offsets refer to the document
	 * before the change; they must not overlap. The selection maps through the
	 * change instead of jumping, and focus does not move.
	 */
	replaceRanges(changes: EditorTextChange[]): void;
	/** The main selection, or null when there is only a caret. */
	getSelectionDetails(): EditorSelectionDetails | null;
	/**
	 * Replace the painted search-match decorations. `currentIndex` paints the
	 * one "active" match in a stronger color. Pass an empty array to clear.
	 */
	setSearchMatches(matches: { from: number; to: number }[], currentIndex: number): void;
	/** The CM6 `.cm-content` element - needed by the deep-link tooling that
	 *  walks the rendered DOM. May be `null` before mount. */
	getContentEl(): HTMLElement | null;
	/** The CM6 scroller (`.cm-scroller`), for chrome drawn over its scrollbar. `null` before mount. */
	getScrollEl(): HTMLElement | null;
	/**
	 * Each document offset's place along the scroller, as a fraction (0-1) of its
	 * content height, for `<SearchScrollMarkers>`. Works for offsets outside the
	 * rendered viewport. Empty before mount.
	 */
	getScrollFractions(positions: readonly number[]): number[];
}

export interface MarkdownEditorProps {
	value: string;
	onChange: (value: string) => void;
	/** Syntax-highlight language hint from `getLanguageFromFilename()`. */
	language: string;
	/**
	 * A grammar the host built itself, used instead of the one `language`
	 * would load. For a language configured per document, such as SQL with
	 * the open database's tables and columns for completion. Keep the value
	 * stable (memoize it): a new one reconfigures the editor.
	 */
	languageExtension?: Extension;
	theme: Theme;
	/** Native browser spellcheck (red squiggles on prose). */
	spellCheck?: boolean;
	/** Show the document without allowing edits (comparison / reference views). */
	readOnly?: boolean;
	/** When true, lines soft-wrap at whitespace; when false, scrolls horizontally. */
	wrap?: boolean;
	/** Render a line-number gutter on the left. */
	showLineNumbers?: boolean;
	/** Right-click on a gutter line number - receives 1-based line and event. */
	onLineNumberContextMenu?: (lineNumber: number, event: MouseEvent) => void;
	/**
	 * Forwarded to the editor's content element so Cmd+S etc. still fire. Runs
	 * before CodeMirror's own keymap; return `true` to swallow the key (used by
	 * a host-owned autocomplete popup that needs the arrow keys).
	 */
	onKeyDown?: (event: KeyboardEvent) => boolean | void;
	/**
	 * Forwarded to the editor's content element ahead of CodeMirror's own paste
	 * handling; return `true` to swallow the paste (host rewrites it itself).
	 */
	onPaste?: (event: ClipboardEvent) => boolean | void;
	/** Hint text shown while the document is empty. */
	placeholder?: string;
	/** Reader font zoom (1 = unzoomed), applied to the CM6 theme. */
	fontScale?: number;
	/**
	 * Resolved File Editor font. CM6 owns `.cm-scroller`'s font, so it cannot
	 * inherit the pane's. Undefined keeps the built-in monospace stack.
	 */
	fontFamily?: string;
	/** File Editor size setting in px, before the pane's own zoom. */
	baseFontPx?: number;
	/**
	 * Code-editor mode: completion, auto-closing brackets, quotes and tags,
	 * multiple cursors, and the editing chords (see `./codeEditing`). Off by
	 * default so prose editors (Auto Run, Memory, prompts) are unchanged.
	 */
	codeEditing?: boolean;
	/** When the completion popup opens, in code-editor mode. Defaults to `typing`. */
	completion?: CompletionActivation;
	/** Vim keybindings, in code-editor mode. Loaded on first use. */
	vimMode?: boolean;
	/** Reports a tracked editing chord (keyboard mastery). */
	onShortcutUsed?: (id: CodeEditorShortcutId) => void;
	/** Right-click on selected text (see `BuildEditorExtensionsOptions`). */
	onSelectionContextMenu?: (selection: EditorSelectionDetails, event: MouseEvent) => void;
	/** Right-click on a line's text, off the selection (see `BuildEditorExtensionsOptions`). */
	onLineContextMenu?: (lineNumber: number, event: MouseEvent) => void;
	/**
	 * Review comments drawn under their lines (see `./commentSlots`). The editor
	 * reserves an element under each slot's last line and hands it to
	 * `onCommentSlotElement`; the host renders into it with a portal.
	 */
	commentSlots?: CommentSlotsPayload;
	onCommentSlotElement?: CommentSlotElementCallback;
	/**
	 * One span the host flags as wrong (the token a SQL error points at),
	 * painted with a wavy underline in the error color, `message` as its
	 * tooltip. Offsets are into `value`; null or omitted clears it.
	 */
	problemRange?: ProblemRange | null;
	/**
	 * Reports the height the document needs, in pixels (CodeMirror's
	 * `contentHeight`: every line plus the content padding), on mount and
	 * whenever it changes. A host that sizes the editor to its text (the
	 * SQLite query box) sets its own height from this; the editor still fills
	 * whatever box it is given.
	 */
	onContentHeightChange?: (heightPx: number) => void;
	className?: string;
}
