/**
 * Cmd+D / Cmd+Shift+D in every writable CodeMirror editor (File Preview, Auto
 * Run, Memory, the prompt editors): add the next / previous occurrence of the
 * selection as another selection, then type once to change them all.
 *
 * The native text fields get the same chords from
 * `services/textFieldMultiSelection.ts`; both share the pure engine in
 * `utils/occurrenceSelection.ts`, and the same rule for Cmd+Shift+D: it is the
 * editor's only while text is selected, and Git: View Diff's otherwise.
 */

import { EditorSelection, EditorState, Prec, type Extension } from '@codemirror/state';
import { EditorView, keymap, type Command } from '@codemirror/view';
import { selectNextOccurrence } from '@codemirror/search';
import {
	OCCURRENCE_CHORDS,
	OCCURRENCE_SHORTCUT_IDS,
	findOccurrence,
	isWholeWord,
	type OccurrenceShortcutId,
} from '../../../utils/occurrenceSelection';
import { matchesModChord } from '../../../utils/modChord';

/**
 * Add the previous occurrence of the selected text as another selection,
 * wrapping around the start of the document. The mirror of CodeMirror's own
 * `selectNextOccurrence`, which has no backward twin: it searches back from
 * the first selection, and a selection that is exactly one word matches only
 * whole words. With a bare caret it does nothing and returns false.
 */
export const selectPreviousOccurrence: Command = (view) => {
	const { state } = view;
	const { ranges, main } = state.selection;
	if (ranges.some((r) => r.empty)) return false;
	const query = state.sliceDoc(ranges[0].from, ranges[0].to);
	if (ranges.some((r) => state.sliceDoc(r.from, r.to) !== query)) return false;
	const text = state.doc.toString();
	const found = findOccurrence(
		text,
		query,
		ranges[0],
		ranges,
		'previous',
		isWholeWord(text, { from: main.from, to: main.to })
	);
	if (!found) return false;
	view.dispatch({
		selection: state.selection.addRange(EditorSelection.range(found.from, found.to), false),
		effects: EditorView.scrollIntoView(found.from),
	});
	return true;
};

/**
 * Multiple selections plus the two occurrence chords. `onShortcutUsed` gets
 * the `FIXED_SHORTCUTS` id after a chord ran.
 */
export function buildOccurrenceSelectionExtensions(
	onShortcutUsed?: (id: OccurrenceShortcutId) => void
): Extension {
	const tracked =
		(id: OccurrenceShortcutId, command: Command): Command =>
		(view) => {
			const ran = command(view);
			if (ran) onShortcutUsed?.(id);
			return ran;
		};
	return [
		EditorState.allowMultipleSelections.of(true),
		// Multiple selections must not turn Cmd/Ctrl-click into "add a cursor" in
		// the prose editors, where it never did that. Lowest precedence, so the
		// code editor's own rule (`./codeEditing`) still wins there.
		Prec.lowest(EditorView.clickAddsSelectionRange.of(() => false)),
		// Above the base keymap so these win over any default for the same chords.
		Prec.high(
			keymap.of([
				{
					key: OCCURRENCE_CHORDS.next,
					run: tracked(OCCURRENCE_SHORTCUT_IDS.next, selectNextOccurrence),
					preventDefault: true,
				},
				{
					key: OCCURRENCE_CHORDS.previous,
					run: tracked(OCCURRENCE_SHORTCUT_IDS.previous, selectPreviousOccurrence),
				},
			])
		),
		// Cmd+Shift+D is Git: View Diff at the window level, and that handler does
		// not check defaultPrevented. While text is selected the chord is the
		// editor's, so it must not bubble there; with a bare caret it does.
		Prec.highest(
			EditorView.domEventHandlers({
				keydown(event, view) {
					if (
						matchesModChord(event, OCCURRENCE_CHORDS.previous) &&
						!view.state.selection.main.empty
					) {
						event.stopPropagation();
					}
					return false;
				},
			})
		),
	];
}
