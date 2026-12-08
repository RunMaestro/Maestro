// claude added an account check to `--resume` (first seen 2026-12-08): a session
// started under one login and resumed under another stops on this dialog before
// the input editor:
//
//   This session belongs to another account
//
//   Started as    another account
//   Logged in as  me@example.com
//
//   ❯ Exit Claude Code
//     Change login
//     Copy to me@example.com and continue
//
//   Enter to confirm · Esc to exit
//
// "Exit Claude Code" is the default, so the driver's blind startup Enter (or no
// answer at all) quit claude and the turn failed as "Claude Code quit before
// the turn finished". Maestro switches an agent's provider account on purpose
// (provider profiles, account failover), so the conversation must follow it:
// the driver always answers "Copy to <email> and continue". The email varies,
// so the option is matched by its row text, never by its position.

import { readDialogShape, type DialogShape } from './dialog-shape';

/** The dialog's heading, in raw or ANSI-stripped-without-padding output. */
export const ACCOUNT_SWITCH_PROMPT_REGEX = /This\s*session\s*belongs\s*to\s*another\s*account/i;

/** The option the driver answers with, under the `❯` selector. */
export const ACCOUNT_SWITCH_SELECTOR_COPY_REGEX =
	/❯\s*(?:\d+\.\s*)?Copy\s*to[^\n❯]*?and\s*continue/gi;

/** Either option above it under the `❯` selector: the quitting default or "Change login". */
export const ACCOUNT_SWITCH_SELECTOR_OTHER_REGEX =
	/❯\s*(?:\d+\.\s*)?(?:Exit\s*Claude\s*Code|Change\s*login)/gi;

const ACCOUNT_SWITCH_DIALOG_SHAPE: DialogShape = {
	heading: /^[\s│]*This session belongs to another account/i,
	option:
		/^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?(?:Exit\s+Claude\s+Code|Change\s+login|Copy\s+to\s+.+\s+and\s+continue)[\s│]*$/i,
	target: /^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?Copy\s+to\s+.+\s+and\s+continue[\s│]*$/i,
};

/**
 * What `screen` (a replayed grid) shows of claude's account-switch dialog, read
 * by its shape (see dialog-shape.ts), so a resumed conversation that quotes the
 * dialog's wording is never answered.
 */
export function readAccountSwitchDialog(screen: string): 'none' | 'painting' | 'shown' {
	return readDialogShape(screen, ACCOUNT_SWITCH_DIALOG_SHAPE).kind;
}
