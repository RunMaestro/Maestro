// Standardized process exit codes for maestro-cli.
//
// Scripts and CI can branch on these instead of treating every failure as a
// generic non-zero. Keep the set small and stable - each value names a class of
// failure, not a specific message. New code should prefer these over a bare
// `process.exit(1)`; existing call sites are migrated opportunistically.

import {
	CommandTimeoutError,
	MaestroNotRunningError,
	UnsupportedCommandError,
} from './services/maestro-bridge-errors';
import { ExitCode } from './exit-status';
import type {
	CuePolicyBlockedCliPayload,
	CuePolicyErrorCode,
	CuePolicyEvaluation,
	CuePolicyViolation,
} from '../shared/cue/policy-contracts';

// The codes themselves live in a leaf module (`exit-status.ts`), so the CLI
// entry can use them without loading the bridge error classes this module maps.
export { ExitCode, NEGATIVE_ANSWER_EXIT_CODE, exitWith } from './exit-status';

const POLICY_BLOCKED_ERROR_CODES: ReadonlySet<string> = new Set<CuePolicyErrorCode>([
	'CUE_POLICY_BLOCKED',
	'CUE_SAFETY_FLOOR_VIOLATION',
	'CUE_MANAGED_CEILING_EXCEEDED',
	'CUE_ANCHOR_UNAVAILABLE',
	'CUE_WAIVER_INVALID',
	'CUE_REMOTE_ACTOR_FORBIDDEN',
]);

/** Structured error thrown when a CLI action is blocked by Cue boundary policy. */
export class PolicyBlockedError extends Error {
	readonly code: CuePolicyErrorCode;
	readonly payload?: CuePolicyBlockedCliPayload;
	readonly violation?: CuePolicyViolation;
	readonly evaluation?: CuePolicyEvaluation;

	constructor(
		message: string,
		options: {
			code?: CuePolicyErrorCode;
			payload?: CuePolicyBlockedCliPayload;
			violation?: CuePolicyViolation;
			evaluation?: CuePolicyEvaluation;
		} = {}
	) {
		super(message);
		this.name = 'PolicyBlockedError';
		this.code = options.code ?? options.payload?.code ?? 'CUE_POLICY_BLOCKED';
		this.payload = options.payload;
		this.violation = options.violation;
		this.evaluation = options.evaluation;
	}
}

/** Whether an unknown error represents a Cue policy block (`ExitCode.PolicyBlocked`). */
export function isPolicyBlockedError(error: unknown): boolean {
	if (error instanceof PolicyBlockedError) return true;
	if (error && typeof error === 'object') {
		const code = (error as { code?: unknown }).code;
		if (typeof code === 'string' && POLICY_BLOCKED_ERROR_CODES.has(code)) {
			return true;
		}
	}
	return false;
}

/**
 * Map a failure from a bridge call to its exit code, so a script can tell an
 * absent app (`NotRunning`), an old app build (`Unsupported`), a hung
 * renderer (`Timeout`), or a Cue policy block (`PolicyBlocked`) from an
 * ordinary error without parsing the message.
 */
export function exitCodeForError(error: unknown): ExitCode {
	if (isPolicyBlockedError(error)) return ExitCode.PolicyBlocked;
	if (error instanceof MaestroNotRunningError) return ExitCode.NotRunning;
	if (error instanceof UnsupportedCommandError) return ExitCode.Unsupported;
	if (error instanceof CommandTimeoutError) return ExitCode.Timeout;
	return ExitCode.GeneralError;
}
