// The `--yes` rule every irreversible CLI verb shares, over the terminal question
// in `confirm.ts`.

import { ExitCode } from '../exit-codes';
import { failCommand } from '../services/session-command';
import { canPrompt, confirmOnTerminal } from './confirm';

export interface ConfirmOption {
	json?: boolean;
	yes?: boolean;
}

/** Ask before a write the CLI cannot undo. A script passes `--yes`. */
export async function confirmOrFail(question: string, options: ConfirmOption): Promise<void> {
	if (options.yes) return;
	if (!canPrompt() || options.json) {
		failCommand(`${question} Pass --yes to confirm.`, options.json, ExitCode.InvalidUsage);
	}
	if (!(await confirmOnTerminal(question))) failCommand('Cancelled.', options.json);
}
