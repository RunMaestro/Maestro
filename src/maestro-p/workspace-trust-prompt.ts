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

import { builtInHarnessRule } from '../shared/harness-rules/builtInRules';
import { readDialogShape } from './dialog-shape';

// The built-in `workspace-trust` harness rule (src/shared/harness-rules/builtInRules.ts).
const WORKSPACE_TRUST_DIALOG_SHAPE = builtInHarnessRule('workspace-trust').shape;

/**
 * What `screen` (a replayed grid) shows of claude's workspace-trust dialog, read
 * by its shape (see dialog-shape.ts).
 */
export function readWorkspaceTrustDialog(screen: string): 'none' | 'painting' | 'shown' {
	return readDialogShape(screen, WORKSPACE_TRUST_DIALOG_SHAPE).kind;
}
