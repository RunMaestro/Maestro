/**
 * The variables another computer sent with a `!command` for this desktop to run. They can hold
 * secrets, and the command is started by a window, which has no need to see them: they wait here by
 * run id, from the request (`chatShellCommand` in `tabCallbacks.ts`) until main starts that run
 * (`process:runCommand`) or passes it on to the host the agent is on (`PeerMirrorService`).
 */

/** Long enough for a window that has to open the agent's tab first. */
const HOLD_MS = 5 * 60_000;
const MAX_HELD = 100;

const held = new Map<string, { env: Record<string, string>; at: number }>();

function dropExpired(): void {
	const oldest = Date.now() - HOLD_MS;
	for (const [runId, { at }] of held) if (at < oldest) held.delete(runId);
}

/** Keep `env` for the run `runId`. */
export function holdShellRunEnv(runId: string, env: Record<string, string>): void {
	dropExpired();
	held.delete(runId);
	held.set(runId, { env, at: Date.now() });
	const [first] = held.keys();
	if (held.size > MAX_HELD) held.delete(first);
}

/** The variables of the run `runId`, once. */
export function takeShellRunEnv(runId: string | undefined): Record<string, string> | undefined {
	dropExpired();
	const env = runId === undefined ? undefined : held.get(runId)?.env;
	if (runId !== undefined) held.delete(runId);
	return env;
}
