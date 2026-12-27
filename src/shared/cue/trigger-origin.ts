/**
 * Whether a `maestro-cli cue trigger` came from a Cue run or from a person.
 *
 * Cue stamps `MAESTRO_QUERY_SOURCE=cue` on every command and agent turn it
 * starts, and `CUE_RUN_ID` on a command. The CLI inherits both, so it can say
 * who fired the trigger. That matters on battery: a person's trigger runs at
 * once, and one a Cue run fired is Cue's own work, which can wait for power
 * (see `battery-hold.ts`).
 *
 * A caller can leave the origin out, and is then taken for a person. Nothing is
 * granted by it: claiming it can only make a run wait.
 */

import { QUERY_SOURCE_ENV_VAR } from '../querySource';

/** The run id Cue puts in a command's environment (`buildCueEnvVars`). */
const CUE_RUN_ID_ENV_VAR = 'CUE_RUN_ID';

/** Sent beside a trigger that a Cue run fired. */
export interface CueTriggerOrigin {
	/** The run that fired it. Absent for an agent turn, which carries no run id. */
	runId?: string;
}

/** What the engine records on the event: the run, and the subscription it belongs to. */
export interface CueTriggerStartedBy extends CueTriggerOrigin {
	sessionId?: string;
	subscriptionName?: string;
}

/** What a trigger request did. */
export interface CueTriggerOutcome {
	success: boolean;
	/** At least one of its runs waits for power instead of starting now. */
	waitingForPower?: boolean;
}

/** The origin of a trigger sent from a process with this environment, or undefined for a person. */
export function cueTriggerOriginFromEnv(
	env: Record<string, string | undefined>
): CueTriggerOrigin | undefined {
	if (env[QUERY_SOURCE_ENV_VAR] !== 'cue') return undefined;
	const runId = env[CUE_RUN_ID_ENV_VAR]?.trim();
	return runId ? { runId } : {};
}

/** Read an origin off the wire. Anything that is not one is a person's trigger. */
export function parseCueTriggerOrigin(value: unknown): CueTriggerOrigin | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const { runId } = value as { runId?: unknown };
	return typeof runId === 'string' && runId ? { runId } : {};
}
