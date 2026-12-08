// claude 2.1.326 added a trust dialog for every `--add-dir` directory a session
// has not worked in, painted before the input editor, one dialog per directory:
//
//   Adding a new directory:
//
//   /Users/me/Projects/other
//
//   This session hasn't worked here before. Is this a directory you created or
//   one you trust? ...
//
//   ❯ No, exit
//     Yes, add it
//
// "No, exit" is the default, and `--dangerously-skip-permissions` does not skip
// it. The driver's blind startup Enter therefore confirmed "No, exit" and claude
// quit, so every TUI turn of an agent with extra directories failed as
// `tui_exited` with nothing on screen to explain it.
//
// claude 2.1.336 renamed the default to "No, start without it" (a fresh start
// without the directory, no longer a quit). A driver that knew only "No, exit"
// could not tell which option was highlighted, never moved the selector, and
// failed every turn with `ready_timeout`.
//
// Maestro's rule is that a directory-trust question is always answered "Yes",
// so the driver answers "Yes, add it" for any directory the dialog names,
// whether it came from `--add-dir` or from a project's settings. The reading
// here only has to tell the real dialog apart from its wording quoted in a
// resumed conversation, and wait until the dialog is fully painted.

import { readDialogShape, type DialogShape } from './dialog-shape';

/** The dialog's heading, in raw or ANSI-stripped-without-padding output. */
export const ADD_DIR_PROMPT_REGEX = /Adding\s*a\s*new\s*directory/i;

/** The dialog's confirming option under the `❯` selector. */
export const ADD_DIR_SELECTOR_YES_REGEX = /❯\s*(?:\d+\.\s*)?Yes,?\s*add\s*it/gi;

/** The dialog's refusing default under the `❯` selector, in either claude's wording. */
export const ADD_DIR_SELECTOR_NO_REGEX = /❯\s*(?:\d+\.\s*)?No,?\s*(?:exit|start\s*without\s*it)/gi;

const HEADING_ROW_REGEX = /Adding a new directory:?/i;

// The dialog draws its heading at the start of a row. Text that merely quotes
// it (a resumed conversation about this very dialog, a code comment, a bullet)
// has something in front of it.
const HEADING_AT_ROW_START_REGEX = /^[\s│]*Adding a new directory:?/i;
const ADD_DIR_DIALOG_SHAPE: DialogShape = {
	heading: HEADING_AT_ROW_START_REGEX,
	option:
		/^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?(?:No,?\s*(?:exit|start\s*without\s*it)|Yes,?\s*add\s*it)[\s│]*$/i,
	target: /^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?Yes,?\s*add\s*it[\s│]*$/i,
};

/**
 * The directory the newest add-dir dialog on `screen` (a replayed grid, see
 * screen-replay.ts) asks about. A path claude wrapped across rows comes back in
 * both possible spellings: joined as is, and with the break read as a space.
 * Null while the path is not fully painted yet, which a blank row after it
 * proves.
 */
export function addDirPromptPaths(screen: string): string[] | null {
	const rows = screen.split('\n');
	let heading = -1;
	for (let i = rows.length - 1; i >= 0; i -= 1) {
		if (HEADING_ROW_REGEX.test(rows[i])) {
			heading = i;
			break;
		}
	}
	if (heading < 0) return null;
	const sameRow = rows[heading].replace(/^.*?Adding a new directory:?/i, '').trim();
	if (sameRow.length > 0) return [sameRow];
	let i = heading + 1;
	while (i < rows.length && rows[i].trim() === '') i += 1;
	const parts: string[] = [];
	while (i < rows.length && rows[i].trim() !== '') {
		parts.push(rows[i].trim());
		i += 1;
	}
	if (parts.length === 0 || i >= rows.length) return null;
	return parts.length === 1 ? parts : [parts.join(''), parts.join(' ')];
}

/**
 * What `screen` (a replayed grid) shows of claude's add-dir dialog, read by its
 * shape (see dialog-shape.ts). `painting` also covers a dialog whose options are
 * drawn but whose path is not.
 */
export type AddDirDialogRead =
	| { kind: 'none' }
	| { kind: 'painting' }
	| { kind: 'shown'; paths: string[] };

export function readAddDirDialog(screen: string): AddDirDialogRead {
	const read = readDialogShape(screen, ADD_DIR_DIALOG_SHAPE);
	if (read.kind !== 'shown') return read;
	const paths = addDirPromptPaths(read.rows.join('\n'));
	return paths ? { kind: 'shown', paths } : { kind: 'painting' };
}
