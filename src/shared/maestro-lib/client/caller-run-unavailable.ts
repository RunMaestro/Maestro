/**
 * The one "caller run proof is unavailable or rejected" outcome: the
 * `MAESTRO_CALLER_RUN_PROOF_FILE` env var is set (when a CLI secret is present
 * in discovery, no `MAESTRO_CLI_HOST` override is set, and no explicit
 * `endpoint` is passed) and the file is missing or malformed, or the host
 * closed the WebSocket with code 1008 `CallerRunUnavailable`. Thrown by the
 * bridge connection (`bridge-connection.ts`) and classified by `maestro-cli`
 * with `instanceof`, never by reading the message.
 * `src/cli/services/caller-run-unavailable.ts` re-exports it for the CLI.
 */

/** The error message kept for compatibility with existing callers and tests. */
export const CALLER_RUN_UNAVAILABLE_MESSAGE = 'CallerRunUnavailable';

/** The JSON `code` emitted when a caller run proof cannot be used. */
export const CALLER_RUN_UNAVAILABLE_CODE = 'CALLER_RUN_UNAVAILABLE';

/** Actionable stderr hint. Never includes the proof path, contents, or OS error. */
export const CALLER_RUN_UNAVAILABLE_HINT =
	'The agent run this command belongs to has ended. Run it from a current agent turn, or from a shell that does not carry MAESTRO_CALLER_RUN_PROOF_FILE.';

/** WebSocket close code used by the host for a rejected caller run proof. */
export const CALLER_RUN_UNAVAILABLE_CLOSE_CODE = 1008;

/** Whether a WebSocket close frame represents a host-rejected caller run proof. */
export function isCallerRunUnavailableClose(code?: number, reason?: string): boolean {
	return code === CALLER_RUN_UNAVAILABLE_CLOSE_CODE && reason === CALLER_RUN_UNAVAILABLE_MESSAGE;
}

/**
 * Thrown when `MAESTRO_CALLER_RUN_PROOF_FILE` is set (with a CLI secret in
 * discovery, no `MAESTRO_CLI_HOST` override, and no explicit `endpoint`), cannot
 * be read or validated, and something is listening on the discovered port; or when
 * the host closes the connection with code 1008 `CallerRunUnavailable`. With
 * nothing listening on that port the app is not running: `MaestroNotRunningError`.
 *
 * Intentionally carries no path, file contents, or OS error details.
 */
export class CallerRunUnavailableError extends Error {
	readonly code = CALLER_RUN_UNAVAILABLE_CODE;
	readonly hint = CALLER_RUN_UNAVAILABLE_HINT;
	readonly closeCode?: number;

	constructor(options: { closeCode?: number } = {}) {
		super(CALLER_RUN_UNAVAILABLE_MESSAGE);
		this.name = 'CallerRunUnavailableError';
		this.closeCode = options.closeCode;
	}
}
