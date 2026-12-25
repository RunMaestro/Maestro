// Stderr reports for run-mode failures that leave claude parked on screen.
//
// A timeout is the one failure where maestro-p itself knows nothing about the
// cause: claude simply stopped writing to its transcript. The TUI screen is
// the only evidence of why (a tool-permission prompt, a modal, a hung tool or
// API call each look different), and it is gone the moment finalize() quits
// the TUI. So every timeout path writes the last screenful to stderr before
// finalizing, which makes the failure diagnosable from the caller's log alone.
// A startup dialog that blocks the run and a TUI that exits early report the
// same way. All of them share this one format so a log scraper matches a
// single header, which names no cause: most of these are not timeouts.

/**
 * Build a stderr report: the failure message, then the ANSI-stripped screen
 * tail under a fixed header. Output is newline-terminated.
 */
export function formatScreenTailReport(message: string, screenTail: string): string {
	return (
		`maestro-p: ${message}\n` + `maestro-p: last screen (ANSI-stripped tail):\n${screenTail}\n`
	);
}

/**
 * The message for an idle-watchdog trip: transcript output stopped for longer
 * than `--max-wait`, typically mid-turn after a tool call.
 */
export function idleTimeoutMessage(idleMs: number, maxWaitSeconds: number): string {
	const idleSeconds = Math.round(idleMs / 1000);
	return `no transcript output for ${idleSeconds}s (--max-wait ${maxWaitSeconds}s) - claude stopped writing to its transcript, likely parked on a permission prompt, a modal, or a hung tool or API call. Failing with timeout.`;
}

/**
 * The message for a dialog maestro-p does not know, left unanswered because an
 * Enter would confirm whatever it has highlighted. `option` is that option when a
 * startup dialog has one that quits or refuses; null for a dialog that took the
 * keyboard from the input editor before the turn started.
 */
export function startupDialogBlockedMessage(option: string | null): string {
	if (option === null) {
		return `claude opened a dialog maestro-p does not know before the turn started, and pressing Enter would confirm its highlighted option, so it was left unanswered. The prompt was not submitted. Answer the dialog once by running claude in this folder with the same flags. Failing with startup_dialog_blocked.`;
	}
	return `claude is showing a startup prompt maestro-p does not know, and its highlighted option is "${option}", so pressing Enter would end the run. Nothing was sent to the model. Answer the prompt once by running claude in this folder with the same flags. Failing with startup_dialog_blocked.`;
}

/**
 * The message for a ready-timeout: the TUI never painted its input prompt, so
 * the turn never started and nothing reached the model.
 */
export function readyTimeoutMessage(readyTimeoutSeconds: number): string {
	return `claude TUI did not reach its input prompt within ${readyTimeoutSeconds}s (--ready-timeout) - it is still booting (a loaded host, slow MCP servers or plugins) or parked on a startup modal. Nothing was sent to the model. Failing with ready_timeout.`;
}
