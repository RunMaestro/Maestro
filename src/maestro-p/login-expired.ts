// Whether claude's TUI says its login has ended.
//
// claude (2.1.358) opens normally on such an account, says so where the plan name
// goes in its startup header, and accepts a prompt:
//
//    ▐▛███▛█   Claude Code v2.1.358
//   ▝▜██████▀  Haiku 5.5 · Login expired
//
// On Enter it either writes an `authentication_failed` row (see api-error-row.ts)
// or opens its login dialog in place of the editor. The dialog writes nothing to
// the transcript, so a turn that waited for its first row spent the whole
// first-byte budget and failed as a timeout, which the desktop then retried.

import { readDialogShape, type DialogShape } from './dialog-shape';

/**
 * claude's own wording for this state, and the `error` of the failed result. The
 * desktop's error patterns already read it as `auth_expired`, because it is the
 * text of the row claude writes when it opens no dialog.
 */
export const LOGIN_EXPIRED_ERROR = 'Login expired · Please run /login';

/** The stderr line for a turn or a probe that stopped on an ended login. */
export function loginExpiredMessage(configDir: string): string {
	return `claude's login in ${configDir} has expired. Nothing was sent to the model. Please run /login or sign in again from Maestro.`;
}

// The first row of the startup header, beside the logo or in the top border of the
// boxed layout. Anchored to the left edge: a conversation that quotes a header is
// repainted by `--resume` indented, below the real one.
const HEADER_TITLE_RE = /^(?: ?▐\S*\s+|╭.*)Claude\s*Code\s*v\d/;
const BOX_BOTTOM_RE = /^╰/;
/** Rows below the title that belong to the header when it has no box. */
const COMPACT_HEADER_ROWS = 2;
const LOGIN_EXPIRED_RE = /·\s*Login\s*expired\s*(?:$|[·│])/i;

/** True when the startup header at the top of `screen` (a replayed grid) says so. */
export function showsLoginExpiredHeader(screen: string): boolean {
	const rows = screen.split('\n');
	const title = rows.findIndex((row) => HEADER_TITLE_RE.test(row));
	if (title < 0) return false;
	const below = rows.slice(title + 1);
	const boxBottom = rows[title].startsWith('╭')
		? below.findIndex((row) => BOX_BOTTOM_RE.test(row))
		: COMPACT_HEADER_ROWS;
	return below.slice(0, Math.max(boxBottom, 0)).some((row) => LOGIN_EXPIRED_RE.test(row));
}

// Read by shape, like the dialogs the driver answers: this one is never answered,
// but a resumed conversation can quote it above the input editor.
const LOGIN_DIALOG_SHAPE: DialogShape = {
	heading: /^[\s│]*Select\s*login\s*method:/i,
	option: /^[\s│]*(?:[›❯]\s*)?\d+\.\s*\S/,
	target: /^[\s│]*(?:[›❯]\s*)?\d+\.\s*Claude\s*account\s*with\s*subscription/i,
};

/** True when claude's login dialog is the last thing on `screen` (a replayed grid). */
export function showsLoginDialog(screen: string): boolean {
	return readDialogShape(screen, LOGIN_DIALOG_SHAPE).kind === 'shown';
}
