/** The fields of a Claude Agent SDK `result` message this rule reads. */
export interface ClaudeSdkResultFields {
	subtype: string;
	is_error: boolean;
	result?: string;
	stop_reason?: string | null;
	terminal_reason?: string;
	api_error_status?: number | null;
	permission_denials?: readonly unknown[];
}

/**
 * Whether a result flagged `is_error` is really a finished answer.
 *
 * When auto mode cannot check a tool call, Claude Code refuses the call, lets
 * the model answer, then flags that answer `is_error: true` and exits 1. The SDK
 * turns the exit into `Claude Code returned an error result: <the answer>`. The
 * turn itself ended normally and `permission_denials` lists the refused calls.
 *
 * An API failure also arrives as `subtype: 'success'` with `is_error: true`, so
 * every field has to agree. A real one (2.1.345, unknown model) carries
 * `stop_reason: 'stop_sequence'`, `terminal_reason: 'api_error'` and
 * `api_error_status: 404`.
 */
export function isAnswerFlaggedForDenial(result: ClaudeSdkResultFields): boolean {
	return (
		result.is_error &&
		result.subtype === 'success' &&
		Boolean(result.result?.trim()) &&
		result.stop_reason === 'end_turn' &&
		(result.terminal_reason === undefined || result.terminal_reason === 'completed') &&
		(result.api_error_status === undefined || result.api_error_status === null) &&
		(result.permission_denials?.length ?? 0) > 0
	);
}

/** The result with the denial flag cleared, so output parsers read it as the answer it is. */
export function clearDenialErrorFlag<T extends ClaudeSdkResultFields>(result: T): T {
	return isAnswerFlaggedForDenial(result) ? { ...result, is_error: false } : result;
}
