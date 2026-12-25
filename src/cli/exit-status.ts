// Standardized process exit codes for maestro-cli: the values and the one exit
// call. A leaf module with no imports, so the CLI entry (`src/cli/index.ts`) and
// the light registration modules can use them without pulling the bridge error
// classes into the startup graph. `exit-codes.ts` re-exports all of it and adds
// the mapping from a failure to its code.

export enum ExitCode {
	/** Command succeeded. */
	Success = 0,
	/** Generic / uncategorized failure (the historical `process.exit(1)`). */
	GeneralError = 1,
	/** Bad invocation: unknown flag, missing/invalid argument, nothing to do. */
	InvalidUsage = 2,
	/** The Maestro desktop app is not running or not reachable. */
	NotRunning = 3,
	/** The running app does not support the requested command (older build). */
	Unsupported = 4,
	/** The app was reachable but did not respond in time. */
	Timeout = 5,
	/**
	 * The app declined the request by a switch or a budget (System One is off,
	 * or today's budget is spent). Asking again will not help; go on without it.
	 */
	Refused = 8,
	/**
	 * The request was sent to what answers it and some or all of it has no
	 * answer: the engine failed, or a long job is incomplete.
	 */
	NoAnswer = 7,
	/** The operator interrupted the run (SIGINT, 128 + 2: the shell convention). */
	Interrupted = 130,
	/** Blocked by a Maestro Cue boundary policy rule or safety floor. */
	PolicyBlocked = 6,
}

/**
 * What a verb that answers a question exits with for "no" (`s1 yes`), or for an
 * answer under the confidence the caller asked for (`s1 pick`, `s1 rate`), so
 * the verb can sit in a shell `if`. It is the number `GeneralError` has, so
 * such a verb never reports a failure with it: its failures are 2 or more.
 */
export const NEGATIVE_ANSWER_EXIT_CODE = ExitCode.GeneralError;

/** Exit the process with a typed code. Never returns. */
export function exitWith(code: ExitCode): never {
	return process.exit(code);
}
