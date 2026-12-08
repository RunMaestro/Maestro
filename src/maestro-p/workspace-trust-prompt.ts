// claude asks whether to trust a folder it has not worked in before, painted
// before the input editor (claude 2.1.339, home and temp dirs default to "No"):
//
//   Accessing workspace:
//
//   /Users/me/Projects/new
//
//   Quick safety check: Is this a project you created or one you trust? ...
//
//   Claude Code'll be able to read, edit, and execute files here.
//
//   Security guide
//
//   ❯ No, exit
//     Yes, I trust this folder
//
//   Enter to confirm · Esc to cancel
//
// Older builds number the options and highlight "Yes" first. Either way
// `--dangerously-skip-permissions` does not skip it, and Maestro always answers
// a directory-trust question "Yes".
//
// The dialog is read by its shape on a replayed grid (see dialog-shape.ts), never
// by its wording alone: a resumed conversation that discussed this dialog quotes
// "Yes, I trust this folder" on the startup screen, and answering that quote
// held `ready` until every turn failed as ready_timeout.

import { readDialogShape, type DialogShape } from './dialog-shape';

/**
 * Wording of the dialog, in raw or ANSI-stripped-without-padding output. Only the
 * cheap check that decides whether to replay the screen and read its shape.
 */
export const WORKSPACE_TRUST_PROMPT_REGEX =
	/Accessing\s*workspace|Quick\s*safety\s*check|trust\s*this\s*folder|Yes,?\s*I\s*trust/i;

/** The confirming option under the `❯` selector. */
export const WORKSPACE_TRUST_SELECTOR_YES_REGEX = /❯\s*(?:\d+\.\s*)?Yes,?\s*I\s*trust/gi;

/** The refusing option under the `❯` selector. */
export const WORKSPACE_TRUST_SELECTOR_NO_REGEX = /❯\s*(?:\d+\.\s*)?No,?\s*exit/gi;

const WORKSPACE_TRUST_DIALOG_SHAPE: DialogShape = {
	heading: /^[\s│]*(?:Accessing\s*workspace|Quick\s*safety\s*check)/i,
	option:
		/^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?(?:Yes,?\s*I\s*trust\s*this\s*folder|No,?\s*exit)[\s│]*$/i,
	target: /^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?Yes,?\s*I\s*trust\s*this\s*folder[\s│]*$/i,
};

/**
 * What `screen` (a replayed grid) shows of claude's workspace-trust dialog, read
 * by its shape (see dialog-shape.ts).
 */
export function readWorkspaceTrustDialog(screen: string): 'none' | 'painting' | 'shown' {
	return readDialogShape(screen, WORKSPACE_TRUST_DIALOG_SHAPE).kind;
}
