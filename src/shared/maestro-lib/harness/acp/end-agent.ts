/**
 * Ending an `acp` agent that answered. The desktop's one-shot turns and `maestro-cli` start
 * one process for each turn, and the answer alone does not end it.
 */

import type { TurnHandle } from '../../run/start-turn';

/** How long an agent may take to end by itself. It can still be saving the conversation. */
export const ACP_EXIT_GRACE_MS = 2_000;

/**
 * Close the agent's input, which tells it to end, and call `stop` when it is still there
 * after the grace. An agent can be any program, and not each one ends with its input.
 */
export function endAcpAgent({ child, done }: Pick<TurnHandle, 'child' | 'done'>, stop: () => void) {
	child.stdin?.end();
	const timer = setTimeout(() => {
		stop();
		if (child.exitCode === null && child.signalCode === null) return;
		// It ended, and a program it started still holds its pipes. There is nothing left to
		// read, and `done` waits for them.
		child.stdout?.destroy();
		child.stderr?.destroy();
	}, ACP_EXIT_GRACE_MS);
	void done.then(() => clearTimeout(timer));
}
