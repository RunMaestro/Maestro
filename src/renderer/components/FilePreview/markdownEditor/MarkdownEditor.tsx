import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { EditorState, EditorSelection, Compartment, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { buildEditorTheme } from '../giantPreview/themeAdapter';
import { DictationButton } from '../../ui/DictationButton';
import { editorViewDictationTarget } from '../../../utils/dictationTargets';
import { loadLanguageExtension, hasLanguageSupport } from '../giantPreview/languageLoader';
import { buildEditorExtensions, mainSelectionDetails } from './extensions';
import { problemMarkExtension, setProblemRangeEffect } from './problemMark';
import { searchHighlightExtension, setSearchMatchesEffect } from './searchHighlight';
import { commentSlotsExtension, setCommentSlots } from './commentSlots';
import type { MarkdownEditorHandle, MarkdownEditorProps } from './types';
import { editorScrollFractions } from '../../../utils/searchScrollMarkers';

/**
 * Writable CodeMirror 6 editor for the markdown / text edit mode in
 * FilePreview. Replaces the textarea + syntax-overlay implementation.
 *
 * Why CM6 instead of a textarea: CM6 lays out each logical line as its own
 * block element, so the line-number gutter stays aligned with the text
 * regardless of soft-wrap. The previous fixed-row gutter drifted as soon as
 * a line wrapped - which made markdown tables (one row per line, but each
 * row is wider than the viewport) look unreadable.
 *
 * Reuses the Giant tier's `themeAdapter` (palette → CM6 theme) and
 * `languageLoader` (lazy `@codemirror/lang-*` dynamic import). The base
 * extension set lives in `./extensions` and the search highlight plugin
 * (host-driven, not CM6's panel) in `./searchHighlight`.
 *
 * Lifecycle:
 *   - The view is created once on mount and torn down on unmount.
 *   - `value` changes from the parent are diffed and applied as transactions
 *     so the cursor / scroll / undo history are preserved during external
 *     reformatting (e.g. autosave write-through, undo via the host).
 *   - Toggle-able extensions (wrap, line numbers, spellcheck, theme,
 *     language) are wrapped in CM6 `Compartment`s so we can `reconfigure`
 *     in place instead of remounting.
 *
 * Imperative handle (see `./types`) is the only abstraction the host uses;
 * the underlying CM6 view is intentionally not exposed.
 */

/**
 * The single change that turns `current` into `next`, trimmed to the span
 * between their common prefix and common suffix.
 */
export function minimalReplacement(
	current: string,
	next: string
): { from: number; to: number; insert: string } {
	const maxPrefix = Math.min(current.length, next.length);
	let prefix = 0;
	while (prefix < maxPrefix && current.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
	const maxSuffix = maxPrefix - prefix;
	let suffix = 0;
	while (
		suffix < maxSuffix &&
		current.charCodeAt(current.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
	) {
		suffix++;
	}
	return {
		from: prefix,
		to: current.length - suffix,
		insert: next.slice(prefix, next.length - suffix),
	};
}

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(
	function MarkdownEditor(
		{
			value,
			onChange,
			language,
			languageExtension,
			theme,
			spellCheck = false,
			readOnly = false,
			wrap = true,
			showLineNumbers = true,
			onLineNumberContextMenu,
			onKeyDown,
			onPaste,
			placeholder,
			fontScale = 1,
			fontFamily,
			baseFontPx,
			codeEditing = false,
			completion = 'typing',
			vimMode = false,
			onShortcutUsed,
			onSelectionContextMenu,
			onLineContextMenu,
			commentSlots,
			onCommentSlotElement,
			problemRange = null,
			onContentHeightChange,
			className,
		},
		ref
	) {
		const hostRef = useRef<HTMLDivElement | null>(null);
		const viewRef = useRef<EditorView | null>(null);

		// Refs to the latest callbacks so the long-lived CM6 view always sees
		// fresh closures without us reconfiguring on every prop change.
		const onChangeRef = useRef(onChange);
		const onKeyDownRef = useRef(onKeyDown);
		const onPasteRef = useRef(onPaste);
		const onGutterContextRef = useRef(onLineNumberContextMenu);
		const onShortcutUsedRef = useRef(onShortcutUsed);
		const onSelectionContextMenuRef = useRef(onSelectionContextMenu);
		onShortcutUsedRef.current = onShortcutUsed;
		onSelectionContextMenuRef.current = onSelectionContextMenu;
		const onLineContextMenuRef = useRef(onLineContextMenu);
		onLineContextMenuRef.current = onLineContextMenu;
		const onCommentSlotElementRef = useRef(onCommentSlotElement);
		onCommentSlotElementRef.current = onCommentSlotElement;
		const onContentHeightRef = useRef(onContentHeightChange);
		onContentHeightRef.current = onContentHeightChange;
		// Only whether a menu exists changes the extension set; the handlers
		// themselves are read through the refs.
		const hasSelectionContextMenu = Boolean(onSelectionContextMenu);
		const hasLineContextMenu = Boolean(onLineContextMenu);
		useEffect(() => {
			onChangeRef.current = onChange;
		}, [onChange]);
		useEffect(() => {
			onKeyDownRef.current = onKeyDown;
		}, [onKeyDown]);
		useEffect(() => {
			onPasteRef.current = onPaste;
		}, [onPaste]);
		useEffect(() => {
			onGutterContextRef.current = onLineNumberContextMenu;
		}, [onLineNumberContextMenu]);

		// Suppress the next-update onChange when we apply external value changes
		// via dispatch - otherwise the controlled-input feedback loop would fire
		// onChange with the value the parent just gave us, which is harmless but
		// confusing in devtools.
		const applyingExternalRef = useRef(false);

		// Compartments let us swap individual extension subtrees without
		// rebuilding the whole state. One per prop that can change at runtime.
		const compartments = useMemo(
			() => ({
				theme: new Compartment(),
				language: new Compartment(),
				base: new Compartment(),
				vim: new Compartment(),
			}),
			[]
		);

		// One builder for the mount and every reconfigure, so the two can never
		// disagree about what the base set contains.
		const buildBase = (): Extension =>
			buildEditorExtensions({
				wrap,
				showLineNumbers,
				spellCheck,
				readOnly,
				onGutterContextMenu: (lineNumber, event) => onGutterContextRef.current?.(lineNumber, event),
				onKeyDown: (event) => onKeyDownRef.current?.(event),
				onPaste: (event) => onPasteRef.current?.(event),
				placeholder,
				codeEditing:
					codeEditing && !readOnly
						? { completion, onShortcutUsed: (id) => onShortcutUsedRef.current?.(id) }
						: undefined,
				onSelectionContextMenu: hasSelectionContextMenu
					? (selection, event) => onSelectionContextMenuRef.current?.(selection, event)
					: undefined,
				onLineContextMenu: hasLineContextMenu
					? (lineNumber, event) => onLineContextMenuRef.current?.(lineNumber, event)
					: undefined,
			});

		// Mount once. All subsequent prop changes flow through dispatch or
		// reconfigure below.
		useEffect(() => {
			const host = hostRef.current;
			if (!host) return;

			const baseExt: Extension = buildBase();

			const updateListener = EditorView.updateListener.of((update) => {
				if (update.heightChanged || update.geometryChanged) {
					onContentHeightRef.current?.(update.view.contentHeight);
				}
				if (!update.docChanged) return;
				if (applyingExternalRef.current) return;
				onChangeRef.current?.(update.state.doc.toString());
			});

			const state = EditorState.create({
				doc: value,
				extensions: [
					// First, so Vim's key handling sits ahead of every other keymap
					// at the same precedence (what @replit/codemirror-vim asks for).
					compartments.vim.of([]),
					compartments.base.of(baseExt),
					compartments.theme.of(buildEditorTheme(theme, fontScale, fontFamily, baseFontPx)),
					compartments.language.of([]),
					searchHighlightExtension(),
					commentSlotsExtension((id, el, previous) =>
						onCommentSlotElementRef.current?.(id, el, previous)
					),
					problemMarkExtension(),
					updateListener,
				],
			});

			const view = new EditorView({ state, parent: host });
			viewRef.current = view;
			onContentHeightRef.current?.(view.contentHeight);

			// Async language load. A host-built grammar (`languageExtension`)
			// arrives through the language effect below instead.
			let cancelled = false;
			if (!languageExtension && hasLanguageSupport(language)) {
				void loadLanguageExtension(language).then((langExt) => {
					if (cancelled || !langExt || !viewRef.current) return;
					viewRef.current.dispatch({
						effects: compartments.language.reconfigure(langExt),
					});
				});
			}

			return () => {
				cancelled = true;
				view.destroy();
				viewRef.current = null;
			};
			// Mount-only: prop changes are handled by the dedicated effects below.
		}, []);

		// External `value` → editor doc. Replace only the span that differs:
		// swapping the whole document maps the caret to one end of it, so an
		// agent ticking one box would throw the user's cursor to the top.
		useEffect(() => {
			const view = viewRef.current;
			if (!view) return;
			const current = view.state.doc.toString();
			if (current === value) return;
			// Diff in CM coordinates so a CRLF does not insert a second line break.
			const next = view.state.toText(value).toString();
			if (current === next) return;
			applyingExternalRef.current = true;
			try {
				view.dispatch({ changes: minimalReplacement(current, next) });
			} finally {
				applyingExternalRef.current = false;
			}
		}, [value]);

		// Theme, font-zoom, or surface-font change → reconfigure the theme
		// compartment. Font size and family both ride in the theme (see
		// themeAdapter) so either re-measures line heights the same way a theme
		// swap does; leaving fontFamily out of the deps would apply a new face
		// only on the next unrelated theme change.
		useEffect(() => {
			const view = viewRef.current;
			if (!view) return;
			view.dispatch({
				effects: compartments.theme.reconfigure(
					buildEditorTheme(theme, fontScale, fontFamily, baseFontPx)
				),
			});
		}, [theme, fontScale, fontFamily, baseFontPx, compartments.theme]);

		// Language change → reload + reconfigure. Plain-text falls through to
		// an empty extension so the previously loaded grammar is cleared. A
		// host-built grammar replaces the loader outright.
		useEffect(() => {
			const view = viewRef.current;
			if (!view) return;
			if (languageExtension) {
				view.dispatch({ effects: compartments.language.reconfigure(languageExtension) });
				return;
			}
			let cancelled = false;
			if (!hasLanguageSupport(language)) {
				view.dispatch({ effects: compartments.language.reconfigure([]) });
				return;
			}
			void loadLanguageExtension(language).then((langExt) => {
				if (cancelled || !langExt || !viewRef.current) return;
				viewRef.current.dispatch({
					effects: compartments.language.reconfigure(langExt),
				});
			});
			return () => {
				cancelled = true;
			};
		}, [language, languageExtension, compartments.language]);

		// Host-flagged problem span → repaint it. Keyed on the span's numbers so
		// a host that rebuilds an equal object every render dispatches nothing.
		const problemFrom = problemRange?.from ?? null;
		const problemTo = problemRange?.to ?? null;
		const problemMessage = problemRange?.message;
		useEffect(() => {
			const view = viewRef.current;
			if (!view) return;
			view.dispatch({
				effects: setProblemRangeEffect.of(
					problemFrom === null || problemTo === null
						? null
						: { from: problemFrom, to: problemTo, message: problemMessage }
				),
			});
		}, [problemFrom, problemTo, problemMessage]);

		// Toggle-able base options → reconfigure the base compartment.
		useEffect(() => {
			const view = viewRef.current;
			if (!view) return;
			view.dispatch({ effects: compartments.base.reconfigure(buildBase()) });
			// buildBase reads exactly these values; the callbacks ride in refs.
		}, [
			wrap,
			showLineNumbers,
			spellCheck,
			readOnly,
			placeholder,
			codeEditing,
			completion,
			hasSelectionContextMenu,
			hasLineContextMenu,
			compartments.base,
		]);

		// Review comment slots, rebuilt whenever the host's list changes. Declared
		// after the `value` effect, so a commit that changes both places the
		// slots against the new text.
		useEffect(() => {
			const view = viewRef.current;
			if (!view) return;
			view.dispatch({
				effects: setCommentSlots.of(commentSlots ?? { slots: [], lineColor: 'transparent' }),
			});
		}, [commentSlots]);

		// Vim keybindings, loaded on first use so the package never enters the
		// bundle path of anyone who leaves the setting off.
		const vimEnabled = codeEditing && vimMode && !readOnly;
		useEffect(() => {
			const view = viewRef.current;
			if (!view) return;
			if (!vimEnabled) {
				view.dispatch({ effects: compartments.vim.reconfigure([]) });
				return;
			}
			let cancelled = false;
			void import('@replit/codemirror-vim').then(({ vim }) => {
				if (cancelled || !viewRef.current) return;
				viewRef.current.dispatch({
					effects: compartments.vim.reconfigure(vim({ status: true })),
				});
			});
			return () => {
				cancelled = true;
			};
		}, [vimEnabled, compartments.vim]);

		// Where a dictated transcript lands: one transaction at the selection,
		// reported to the host through the same update listener as a keystroke.
		const dictationTarget = useMemo(
			() =>
				editorViewDictationTarget({
					getElement: () => hostRef.current,
					getView: () => viewRef.current,
				}),
			[]
		);

		useImperativeHandle(
			ref,
			() => ({
				focus() {
					// Focus the contentDOM element directly rather than CM6's
					// view.focus(). On a view mounted in the same frame (which is
					// exactly the enter-edit-mode case), view.focus() silently
					// no-ops and focus falls to <body>, breaking the Cmd+E toggle
					// until the user clicks in. A plain contentDOM.focus() sticks.
					const view = viewRef.current;
					if (!view) return;
					view.contentDOM.focus({ preventScroll: true });
				},
				scrollToLine(line: number, opts?: { select?: boolean }) {
					const view = viewRef.current;
					if (!view) return;
					const totalLines = view.state.doc.lines;
					const targetLine = Math.min(Math.max(1, Math.floor(line)), totalLines);
					const lineInfo = view.state.doc.line(targetLine);
					const select = opts?.select ?? true;
					view.dispatch({
						selection: select ? EditorSelection.single(lineInfo.from) : undefined,
						effects: EditorView.scrollIntoView(lineInfo.from, {
							y: 'start',
							yMargin: select ? 80 : 0,
						}),
					});
				},
				getTopLine() {
					const view = viewRef.current;
					if (!view) return 1;
					const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop);
					return view.state.doc.lineAt(block.from).number;
				},
				getScrollPercent() {
					const view = viewRef.current;
					if (!view) return 0;
					const el = view.scrollDOM;
					const max = el.scrollHeight - el.clientHeight;
					return max > 0 ? el.scrollTop / max : 0;
				},
				setScrollPercent(percent: number) {
					const view = viewRef.current;
					if (!view) return;
					const el = view.scrollDOM;
					const max = el.scrollHeight - el.clientHeight;
					const clamped = Math.max(0, Math.min(1, percent));
					el.scrollTop = Math.round(clamped * max);
				},
				setSelection(from: number, to: number, scrollIntoView = false) {
					const view = viewRef.current;
					if (!view) return;
					const docLen = view.state.doc.length;
					const clampedFrom = Math.max(0, Math.min(from, docLen));
					const clampedTo = Math.max(clampedFrom, Math.min(to, docLen));
					view.dispatch({
						selection: EditorSelection.single(clampedFrom, clampedTo),
						effects: scrollIntoView
							? EditorView.scrollIntoView(clampedFrom, { y: 'center' })
							: undefined,
					});
				},
				getCaret() {
					const view = viewRef.current;
					if (!view) return 0;
					return view.state.selection.main.head;
				},
				getSelectionRange() {
					const view = viewRef.current;
					if (!view) return { from: 0, to: 0 };
					const { from, to } = view.state.selection.main;
					return { from, to };
				},
				getScrollTop() {
					const view = viewRef.current;
					if (!view) return 0;
					return view.scrollDOM.scrollTop;
				},
				setScrollTop(px: number) {
					const view = viewRef.current;
					if (!view) return;
					view.scrollDOM.scrollTop = Math.max(0, px);
				},
				coordsAtPos(pos: number) {
					const view = viewRef.current;
					const host = hostRef.current;
					if (!view || !host) return null;
					const docLen = view.state.doc.length;
					const coords = view.coordsAtPos(Math.max(0, Math.min(pos, docLen)));
					if (!coords) return null;
					// Viewport coordinates, rebased onto the host so a popup can be
					// positioned with plain `absolute` inside it.
					const hostRect = host.getBoundingClientRect();
					return {
						top: coords.bottom - hostRect.top + 4,
						left: coords.left - hostRect.left,
					};
				},
				replaceRange(from: number, to: number, text: string) {
					const view = viewRef.current;
					if (!view) return;
					const docLen = view.state.doc.length;
					const clampedFrom = Math.max(0, Math.min(from, docLen));
					const clampedTo = Math.max(clampedFrom, Math.min(to, docLen));
					view.dispatch({
						changes: { from: clampedFrom, to: clampedTo, insert: text },
						selection: EditorSelection.single(clampedFrom + text.length),
					});
					view.contentDOM.focus({ preventScroll: true });
				},
				replaceRanges(changes) {
					const view = viewRef.current;
					if (!view || changes.length === 0) return;
					const docLen = view.state.doc.length;
					const clamped = changes
						.map((c) => {
							const from = Math.max(0, Math.min(c.from, docLen));
							const to = Math.max(from, Math.min(c.to, docLen));
							return { from, to, insert: c.insert };
						})
						.sort((a, b) => a.from - b.from);
					view.dispatch({ changes: clamped, userEvent: 'input.replace' });
				},
				getSelectionDetails() {
					const view = viewRef.current;
					if (!view) return null;
					return mainSelectionDetails(view.state);
				},
				setSearchMatches(matches, currentIndex) {
					const view = viewRef.current;
					if (!view) return;
					view.dispatch({
						effects: setSearchMatchesEffect.of({ matches, currentIndex }),
					});
				},
				getContentEl() {
					const host = hostRef.current;
					if (!host) return null;
					return host.querySelector('.cm-content') as HTMLElement | null;
				},
				getScrollEl() {
					return viewRef.current?.scrollDOM ?? null;
				},
				getScrollFractions(positions) {
					const view = viewRef.current;
					return view ? editorScrollFractions(view, positions) : [];
				},
			}),
			[]
		);

		return (
			<div
				data-testid="markdown-editor-root"
				className={`relative w-full h-full ${className ?? ''}`}
				style={{ overflow: 'hidden' }}
			>
				{/* CodeMirror mounts into this node and owns everything inside it,
				    which is why the dictation button is a sibling and not a child. */}
				<div ref={hostRef} className="w-full h-full" />
				{/* Every editable editor in the app (file editor, Auto Run, memory,
				    prompts) gets dictation from here, so no host wires it up. It
				    draws nothing unless the dictation task is on. */}
				{!readOnly && (
					<DictationButton
						theme={theme}
						target={dictationTarget}
						variant="floating"
						testId="markdown-editor-dictation-button"
					/>
				)}
			</div>
		);
	}
);

export default MarkdownEditor;
