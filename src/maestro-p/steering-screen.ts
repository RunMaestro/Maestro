// The screen predicates that decide what a key press into claude's TUI goes to
// right now: every Enter maestro-p presses is gated on readKeyboardOwner(), and so
// is chat steering (see src/shared/chatSteering.ts for its wire protocol).
//
// maestro-p's own business rather than shared/: these read a replayed terminal
// grid, which only this process ever has.

import { readAddDirDialog } from './add-dir-prompt';
import { readAccountSwitchDialog } from './account-switch-prompt';
import { readWorkspaceTrustDialog } from './workspace-trust-prompt';

// The input editor renders as a full-width rule, a line opening with the prompt
// glyph, and another full-width rule. Claude uses `❯` and has used `>`; both are
// accepted so a glyph change does not silently disable steering.
const EDITOR_PROMPT_RE = /^[›❯>]/;
const RULE_RE = /^[─-]{40,}$/;
// The box's TOP border can carry one label: claude writes the conversation
// title, and on a resumed fork "(Branch N)", into it (2.1.341, observed on a
// session carried to another account). Still an allowlist: a run of `─`, one
// label, and a closing run of `─`, nothing else. The label holds no `─`, no box
// side and no prompt or selector glyph, and the row is as wide as the box's
// bottom rule (a long title leaves few dashes) or the `─` outnumber the label's
// characters, so a dialog row or a transcript line never reads as a border.
const LABELED_RULE_RE = /^(─{4,}) +([^─│›❯>\s](?:[^─│›❯>]*[^─│›❯>\s])?) +(─+)$/u;
const RULE_MIN_WIDTH = 40;
// The top border of a composer scrolled past its first rows (fullscreen renderer,
// 2.1.358): `─── ↑ 70 more ───…`, with the conversation's label after it when it
// has one. The prompt glyph is out of view then, so this border stands in for it.
const SCROLLED_RULE_RE = /^─+ ↑ \d+ more ─/u;

// A row the composer can draw: blank, opening with the prompt glyph, or indented
// by two cells. claude indents everything typed, so a rule or a dialog quoted in
// a prompt never starts at the left edge, where the box's own borders start.
const COMPOSER_ROW_RE = /^(?:$|[›❯>](?:\s|$)|\s{2})/;

// No dialog is taller than the pane it must fit in. A composer whose top border
// is off the screen is told from a dialog by being taller than this.
const TALLER_THAN_A_DIALOG_ROWS = 60;

function isPlainRule(line: string): boolean {
	return RULE_RE.test(line);
}

/**
 * A plain rule, or the top border with claude's one embedded label, of a box
 * whose bottom rule is `boxWidth` cells wide.
 */
function isTopBorder(line: string, boxWidth: number): boolean {
	if (isPlainRule(line)) return true;
	const width = [...line].length;
	if (width < RULE_MIN_WIDTH) return false;
	if (SCROLLED_RULE_RE.test(line)) return true;
	const match = LABELED_RULE_RE.exec(line);
	if (!match) return false;
	if (width === boxWidth) return true;
	const dashes = match[1].length + match[3].length;
	return dashes > [...match[2]].length;
}

/** `screen` as rows without trailing blanks. Indentation is kept: it is evidence. */
function screenRows(screen: string): string[] {
	return screen.split('\n').map((row) => row.trimEnd());
}

/** The input editor box in `rows`: its content rows, and the index of its bottom rule. */
function findEditorBox(rows: string[]): { content: string[]; bottom: number } | null {
	let bottom = rows.length - 1;
	while (bottom >= 0 && !isPlainRule(rows[bottom])) bottom -= 1;
	if (bottom < 1) return null;
	const boxWidth = rows[bottom].length;
	let top = bottom - 1;
	while (top >= 0 && !isTopBorder(rows[top], boxWidth)) {
		if (!COMPOSER_ROW_RE.test(rows[top])) return null;
		top -= 1;
	}
	const content = rows.slice(top + 1, bottom);
	if (content.length === 0) return null;
	const isComposer =
		top < 0
			? content.length > TALLER_THAN_A_DIALOG_ROWS
			: EDITOR_PROMPT_RE.test(content[0]) || SCROLLED_RULE_RE.test(rows[top]);
	return isComposer ? { content, bottom } : null;
}

/**
 * The rows INSIDE the input editor box, or null when no box is drawn. The box is
 * a full-width rule, a row opening with the prompt glyph, any number of
 * continuation rows (a multi-line or soft-wrapped draft), and another full-width
 * rule. The top rule may carry one label (see LABELED_RULE_RE), and a draft taller
 * than the composer shows its last rows under a scrolled border (see
 * SCROLLED_RULE_RE). Only the LOWEST rule-delimited region is considered: claude
 * draws the live editor at the bottom, and anything above it is scrollback. If
 * that region is not the editor (a dialog framed below stale editor rows), the
 * answer is null rather than a search upward, which would find the stale box
 * and let an Enter land on the dialog.
 */
export function findEditorRegion(screen: string): string[] | null {
	const box = findEditorBox(screenRows(screen));
	return box ? box.content.map((row) => row.trim()) : null;
}

// The rows of a select dialog, read by structure and never by wording: claude
// ships about thirty consent questions, and a list of them is always one short.
const SELECTOR_ROW_RE = /^[\s│]*[›❯]\s*\S/;
const NUMBERED_OPTION_RE = /^[\s│]*(?:[›❯]\s*)?\d+\.\s*\S/;
// The hint row that names Enter as the confirming key: "Enter to confirm · Esc to
// cancel", "↑/↓ to navigate · enter to save", "Press Enter to continue".
const ENTER_HINT_RE = /(?:^|·)[\s│]*(?:press\s+)?enter\s*to\s*[a-z]/i;
/** How far from the end of the screen a dialog's hint row can be. */
const HINT_MAX_ROWS_FROM_END = 3;

function showsSelectDialog(rows: string[]): boolean {
	const drawn = rows.filter((row) => row !== '');
	if (drawn.slice(-HINT_MAX_ROWS_FROM_END).some((row) => ENTER_HINT_RE.test(row))) return true;
	let selector = drawn.length - 1;
	while (selector >= 0 && !SELECTOR_ROW_RE.test(drawn[selector])) selector -= 1;
	if (selector < 0 || !NUMBERED_OPTION_RE.test(drawn[selector])) return false;
	return [drawn[selector - 1], drawn[selector + 1]].some(
		(row) => row !== undefined && NUMBERED_OPTION_RE.test(row)
	);
}

/**
 * What a key press on this screen goes to:
 * - `editor`: the input editor box is drawn and nothing is drawn over it.
 * - `dialog`: a select dialog, or a screen that names Enter as its confirming key.
 * - `unknown`: neither. A boot, a panel, a half-painted frame, or a dialog of a
 *   shape nobody has seen.
 */
export type KeyboardOwner = 'editor' | 'dialog' | 'unknown';

/**
 * Who owns the keyboard on `screen` (a rendered grid). The gate in front of every
 * Enter maestro-p presses into claude, except the one a dialog's own rule presses.
 *
 * Only `editor` is safe to press Enter on, and that is an ALLOWLIST on purpose: a
 * blocklist of dialogs has to know every dialog claude will ever ship, and the
 * cost of one miss is an Enter landing on an approval prompt. Every blocking
 * dialog observed REPLACES the editor box rather than drawing beside it, so
 * requiring the box refuses an unknown future dialog by construction. `dialog` is
 * told apart from `unknown` only to fail a run early and by name.
 *
 * Verified against claude 2.1.358 in both of its renderers (rendered grids, not a
 * naive ANSI strip, which mashes rows together and cannot see this structure): the
 * box is present on the idle editor, through a streaming turn, with a prompt taller
 * than the pane, and with a prompt that quotes a whole dialog; it is absent under a
 * permission prompt, the `/model` picker and the `/usage` panel.
 *
 * A dialog drawn UNDER a box still on screen counts as a dialog. The command menu
 * is drawn there too and is not one: its rows are not numbered and carry no hint.
 */
export function readKeyboardOwner(screen: string): KeyboardOwner {
	const rows = screenRows(screen);
	const box = findEditorBox(rows);
	if (showsSelectDialog(box ? rows.slice(box.bottom + 1) : rows)) return 'dialog';
	return box ? 'editor' : 'unknown';
}

/** True when keystrokes will land in the input editor. See readKeyboardOwner. */
export function editorIsAcceptingInput(screen: string): boolean {
	return readKeyboardOwner(screen) === 'editor';
}

// Named dialogs, used ONLY to explain a refusal the allowlist above already
// made. Never to decide one: if this list is the gate, a dialog missing from it
// gets an Enter.
//
// The workspace-trust, add-dir and account-switch dialogs are read structurally
// (see dialog-shape.ts), not by their wording: the conversation on screen can
// quote that wording, and a regex would then name the wrong dialog in front of a
// real one further down the list.
const DIALOG_PATTERNS: ReadonlyArray<readonly [(screen: string) => boolean, string]> = [
	[(screen) => readWorkspaceTrustDialog(screen) === 'shown', 'a workspace-trust prompt'],
	[(screen) => readAddDirDialog(screen).kind === 'shown', 'an add-directory prompt'],
	[(screen) => readAccountSwitchDialog(screen) === 'shown', 'an account-switch prompt'],
	[matches(/Bypass\s*Permissions\s*mode/i), 'the bypass-permissions gate'],
	[matches(/Do you want to/i), 'a permission prompt'],
	[matches(/Would you like to proceed|Ready to code\?/i), 'a plan-approval prompt'],
	[matches(/Esc to cancel\s*·\s*Tab to amend/i), 'a confirmation prompt'],
];

function matches(re: RegExp): (screen: string) => boolean {
	return (screen) => re.test(screen);
}

/** Name the dialog on screen, for a refusal message. Null when none is recognized. */
export function describeBlockingDialog(screen: string): string | null {
	for (const [shows, label] of DIALOG_PATTERNS) {
		if (shows(screen)) return label;
	}
	return null;
}

/**
 * Whether `text` visibly landed in the editor.
 *
 * Compared with all whitespace removed, because the editor soft-wraps at the
 * pane width and the rendered grid trims trailing blanks, so a multi-line steer
 * is never one contiguous run of characters on screen.
 *
 * Either END matching is enough, and BOTH are checked for a reason: the composer
 * scrolls. A steer longer than the editor is tall shows its TAIL with the opening
 * words scrolled out of view, so a prefix-only check reports "never landed" for
 * text that landed perfectly - and that false negative is expensive, because it
 * leaves the user's words sitting in the composer unsent. A short steer is
 * matched in full by both ends.
 *
 * The failure being screened for is "the keystrokes went somewhere else
 * entirely", not "one character was dropped"; the paced chunking covers the
 * latter and the prompt-echo check covers it for real prompts.
 */
export function screenShowsTypedText(screen: string, text: string): boolean {
	const squash = (s: string) => s.replace(/\s+/g, '');
	const flat = squash(text);
	if (flat.length === 0) return true;
	const haystack = squash(screen);
	const head = flat.slice(0, ECHO_MATCH_CHARS);
	const tail = flat.slice(-ECHO_MATCH_CHARS);
	return haystack.includes(head) || haystack.includes(tail);
}

/**
 * Whether `text` visibly landed IN THE EDITOR, the check inject() makes before its
 * Enter.
 *
 * Scoped to the rows inside the editor box rather than the whole screen: the
 * replayed grid also holds the transcript, so a short steer ("yes", "stop") is
 * almost always somewhere in the scrollback already, and a whole-screen search
 * would call it landed while a dialog owns the keyboard. False when no editor box
 * is drawn at all.
 */
export function editorShowsTypedText(screen: string, text: string): boolean {
	const region = findEditorRegion(screen);
	if (!region) return false;
	return screenShowsTypedText(region.join('\n'), text);
}

/**
 * How much of the typed text must be visible at one end. Long enough not to
 * match some incidental fragment of chrome, short enough to survive a narrow
 * pane that wraps and elides.
 */
export const ECHO_MATCH_CHARS = 24;
